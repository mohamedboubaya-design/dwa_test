/**
 * Integration tests for the pharmacist dashboard's stock endpoints. They need
 * DATABASE_URL to point at a database with the migrations applied. They sign
 * up two pharmacists and add one test medicine, and remove all of it at the end.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createPool } from "../src/db";
import { startServer, testAccounts, type TestServer } from "./helpers";

const pool = createPool();
const accounts = testAccounts("stock");
let server: TestServer;

const MEDICINE_NAME = `STOCK TEST ${accounts.tag.toUpperCase()}`;
const BARCODE = `6139${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

const fx = { owner: "", other: "", pharmacyId: "", otherPharmacyId: "", medicineId: "", patientId: "" };

/** A date `days` from today, as YYYY-MM-DD. */
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

let lot = 0;
function addBatch(overrides: Record<string, unknown> = {}, cookie = fx.owner) {
  lot += 1;
  return server.api("POST", `/pharmacies/${fx.pharmacyId}/stock`, {
    cookie,
    body: {
      medicine_id: fx.medicineId,
      batch_barcode: `LOT-${lot}`,
      expiry_date: inDays(200),
      total_quantity: 10,
      price_dzd: 250,
      low_stock_threshold: 3,
      ...overrides,
    },
  });
}

const setTotal = (id: string, total: unknown, cookie = fx.owner) =>
  server.api("PATCH", `/stock/${id}`, { cookie, body: { total_quantity: total } });

const listStock = async () => (await server.api("GET", `/pharmacies/${fx.pharmacyId}/stock`, { cookie: fx.owner })).body as { id: string }[];

const reserve = (stockId: string, quantity: number) =>
  pool.query("SELECT fn_create_reservation($1, $2, $3, $4, 2::smallint)", [fx.patientId, stockId, fx.pharmacyId, quantity]);

before(async () => {
  server = await startServer(pool);

  const owner = await server.api("POST", "/auth/sign-up", { body: accounts.signUpBody() });
  const other = await server.api("POST", "/auth/sign-up", { body: accounts.signUpBody() });
  assert.equal(owner.status, 201);
  assert.equal(other.status, 201);
  fx.owner = owner.cookie ?? "";
  fx.other = other.cookie ?? "";
  fx.pharmacyId = owner.body.pharmacies[0].id;
  fx.otherPharmacyId = other.body.pharmacies[0].id;

  const medicine = await pool.query(
    `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
     VALUES ($1, 'PARACETAMOL', '500mg', 'Comprimé', $2) RETURNING id`,
    [MEDICINE_NAME, BARCODE],
  );
  fx.medicineId = medicine.rows[0].id;

  const patient = await pool.query(
    "INSERT INTO users (email, password_hash, role, full_name) VALUES ($1, '!', 'patient', 'Test Patient') RETURNING id",
    [accounts.email("patient")],
  );
  fx.patientId = patient.rows[0].id;
});

after(async () => {
  await server?.close();
  await accounts.cleanup(pool);
  if (fx.medicineId) await pool.query("DELETE FROM medicines WHERE id = $1", [fx.medicineId]);
  await pool.end();
});

describe("a pharmacy's stock", () => {
  test("a new pharmacy has no stock", async () => {
    const res = await server.api("GET", `/pharmacies/${fx.otherPharmacyId}/stock`, { cookie: fx.other });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });

  test("adds a batch and lists it", async () => {
    const res = await addBatch({ batch_barcode: "LOT-A1", production_date: inDays(-30) });

    assert.equal(res.status, 201);
    assert.equal(res.body.pharmacy_id, fx.pharmacyId);
    assert.equal(res.body.medicine_id, fx.medicineId);
    assert.equal(res.body.medicine_name, MEDICINE_NAME);
    assert.equal(res.body.batch_barcode, "LOT-A1");
    assert.equal(res.body.production_date, inDays(-30));
    assert.equal(res.body.expiry_date, inDays(200));
    assert.equal(res.body.total_quantity, 10);
    assert.equal(res.body.reserved_quantity, 0);
    assert.equal(res.body.available_quantity, 10);
    assert.equal(res.body.price_dzd, 250);
    assert.equal(res.body.stock_status, "in_stock");
    assert.equal(res.body.is_expired, false);

    assert.ok((await listStock()).some((b) => b.id === res.body.id));
  });

  test("+ and - change the total, and the status follows the threshold", async () => {
    const { body: batch } = await addBatch(); // 10 boxes, low at 3 or fewer

    const more = await setTotal(batch.id, 11);
    assert.equal(more.status, 200);
    assert.equal(more.body.total_quantity, 11);
    assert.equal(more.body.stock_status, "in_stock");

    assert.equal((await setTotal(batch.id, 3)).body.stock_status, "low_stock");

    const empty = await setTotal(batch.id, 0);
    assert.equal(empty.body.available_quantity, 0);
    assert.equal(empty.body.stock_status, "out_of_stock");
  });

  test("the total can't go below the boxes reservations are holding", async () => {
    const { body: batch } = await addBatch({ total_quantity: 5 });
    await reserve(batch.id, 3);

    const below = await setTotal(batch.id, 2);
    assert.equal(below.status, 409);
    assert.equal(below.body.error, "check_violation");
    const { rows } = await pool.query("SELECT total_quantity FROM pharmacy_stock WHERE id = $1", [batch.id]);
    assert.equal(rows[0].total_quantity, 5, "unchanged");

    const exact = await setTotal(batch.id, 3);
    assert.equal(exact.status, 200);
    assert.equal(exact.body.reserved_quantity, 3);
    assert.equal(exact.body.available_quantity, 0);
  });

  test("deletes a batch and returns it", async () => {
    const { body: batch } = await addBatch();

    const res = await server.api("DELETE", `/stock/${batch.id}`, { cookie: fx.owner });
    assert.equal(res.status, 200);
    assert.equal(res.body.id, batch.id);
    assert.ok(!(await listStock()).some((b) => b.id === batch.id));

    assert.equal((await server.api("DELETE", `/stock/${batch.id}`, { cookie: fx.owner })).status, 404);
  });

  test("a batch that was reserved can't be deleted", async () => {
    const { body: batch } = await addBatch();
    await reserve(batch.id, 1);

    const res = await server.api("DELETE", `/stock/${batch.id}`, { cookie: fx.owner });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "foreign_key_violation");
    assert.ok((await listStock()).some((b) => b.id === batch.id));
  });

  test("the same lot of a medicine can't be added twice", async () => {
    assert.equal((await addBatch({ batch_barcode: "LOT-DUP" })).status, 201);

    const again = await addBatch({ batch_barcode: "LOT-DUP" });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "unique_violation");
  });

  test("refuses expired or invalid batches", async () => {
    const cases = [
      { expiry_date: inDays(-2) },
      { production_date: inDays(300), expiry_date: inDays(200) },
      { expiry_date: "31/12/2030" },
      { total_quantity: -1 },
      { total_quantity: 2.5 },
      { batch_barcode: "  " },
      { price_dzd: -5 },
      { medicine_id: "not-a-uuid" },
    ];
    for (const overrides of cases) {
      const res = await addBatch(overrides);
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.body.error, "validation_failed");
    }

    const unknownMedicine = await addBatch({ medicine_id: UNKNOWN_ID });
    assert.equal(unknownMedicine.status, 404);

    const { body: batch } = await addBatch();
    assert.equal((await setTotal(batch.id, -1)).status, 400);
    assert.equal((await setTotal(batch.id, "12")).status, 400);
  });
});

describe("who can touch the stock", () => {
  test("another pharmacist can't see or change it", async () => {
    const { body: batch } = await addBatch();

    const attempts = [
      await server.api("GET", `/pharmacies/${fx.pharmacyId}/stock`, { cookie: fx.other }),
      await addBatch({}, fx.other),
      await setTotal(batch.id, 0, fx.other),
      await server.api("DELETE", `/stock/${batch.id}`, { cookie: fx.other }),
    ];
    for (const res of attempts) {
      assert.equal(res.status, 403);
      assert.equal(res.body.error, "forbidden");
    }
    const { rows } = await pool.query("SELECT total_quantity FROM pharmacy_stock WHERE id = $1", [batch.id]);
    assert.equal(rows[0].total_quantity, 10, "unchanged");
  });

  test("signed-out requests are refused", async () => {
    const { body: batch } = await addBatch();

    const attempts = [
      await server.api("GET", `/pharmacies/${fx.pharmacyId}/stock`),
      await addBatch({}, ""),
      await setTotal(batch.id, 0, ""),
      await server.api("DELETE", `/stock/${batch.id}`),
      await server.api("GET", "/medicines?q=paracetamol"),
    ];
    for (const res of attempts) {
      assert.equal(res.status, 401);
      assert.equal(res.body.error, "unauthorized");
    }
  });

  test("unknown pharmacies and batches are 404", async () => {
    assert.equal((await server.api("GET", `/pharmacies/${UNKNOWN_ID}/stock`, { cookie: fx.owner })).status, 404);
    assert.equal((await setTotal(UNKNOWN_ID, 1)).status, 404);
  });
});

describe("GET /medicines", () => {
  test("finds a catalogue medicine by name or by barcode", async () => {
    const byName = await server.api("GET", `/medicines?q=${encodeURIComponent(accounts.tag)}`, { cookie: fx.owner });
    assert.equal(byName.status, 200);
    assert.ok(byName.body.some((m: { id: string }) => m.id === fx.medicineId));

    const byBarcode = await server.api("GET", `/medicines?q=${BARCODE}`, { cookie: fx.owner });
    assert.equal(byBarcode.body[0].id, fx.medicineId);

    assert.equal((await server.api("GET", "/medicines?q=a", { cookie: fx.owner })).status, 400);
  });
});
