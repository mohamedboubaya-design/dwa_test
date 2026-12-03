/**
 * Integration tests for the reservation endpoints. They need DATABASE_URL to
 * point at a database with the migrations applied; every row they create is
 * removed in the `after` hook.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { createApp } from "../src/app";
import { createPool } from "../src/db";
import { expireDueReservations } from "../src/reservations/expiry";

const pool = createPool();
let server: Server;
let baseUrl: string;

const fx = { ownerId: "", pharmacyId: "", medicineId: "", batchSoon: "", batchLater: "" };
const PHONE = "0661 23 45 67";
const PHONE_STORED = "+213661234567";

// Response bodies are JSON checked field by field in each test, so `any` is fine here.
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(baseUrl + path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function reserve(overrides: Record<string, unknown> = {}) {
  return api("POST", "/reservations", {
    pharmacy_id: fx.pharmacyId,
    medicine_id: fx.medicineId,
    quantity: 1,
    full_name: "Amina Test",
    phone: PHONE,
    ...overrides,
  });
}

async function setStock(id: string, total: number, reserved = 0) {
  await pool.query("UPDATE pharmacy_stock SET total_quantity = $2, reserved_quantity = $3 WHERE id = $1", [id, total, reserved]);
}

async function stock(id: string) {
  const { rows } = await pool.query("SELECT total_quantity, reserved_quantity FROM pharmacy_stock WHERE id = $1", [id]);
  return rows[0] as { total_quantity: number; reserved_quantity: number };
}

before(async () => {
  const owner = await pool.query(
    `INSERT INTO users (email, password_hash, role, full_name)
     VALUES ('reservations-test-owner@dwa.test', '!', 'pharmacist', 'Test Owner') RETURNING id`,
  );
  fx.ownerId = owner.rows[0].id;

  const pharmacy = await pool.query(
    `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, location)
     VALUES ($1, 'Pharmacie Test Reservations', 'Alger', 'Hydra', '1 Rue Test',
             ST_SetSRID(ST_MakePoint(3.03, 36.74), 4326)::geography)
     RETURNING id`,
    [fx.ownerId],
  );
  fx.pharmacyId = pharmacy.rows[0].id;

  const medicine = await pool.query(
    `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
     VALUES ('RESERVATION TEST 500MG', 'PARACETAMOL', '500mg', 'Comprimé', '6139999990001')
     RETURNING id`,
  );
  fx.medicineId = medicine.rows[0].id;

  const batch = (code: string, expiresInDays: number) =>
    pool.query(
      `INSERT INTO pharmacy_stock (pharmacy_id, medicine_id, batch_barcode, expiry_date, total_quantity, price_dzd)
       VALUES ($1, $2, $3, CURRENT_DATE + $4::int, 0, 150) RETURNING id`,
      [fx.pharmacyId, fx.medicineId, code, expiresInDays],
    );
  fx.batchSoon = (await batch("RES-TEST-SOON", 30)).rows[0].id;
  fx.batchLater = (await batch("RES-TEST-LATER", 300)).rows[0].id;

  server = createApp(pool).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await setStock(fx.batchSoon, 3);
  await setStock(fx.batchLater, 3);
});

after(async () => {
  server?.close();
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM pharmacy_stock WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM jobs WHERE payload->>'pharmacy_id' = $1", [fx.pharmacyId]); // queued by trg_queue_back_in_stock
  await pool.query("DELETE FROM pharmacies WHERE id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM medicines WHERE id = $1", [fx.medicineId]);
  await pool.query("DELETE FROM users WHERE id = $1 OR phone LIKE $2", [fx.ownerId, `${PHONE_STORED.slice(0, 9)}%`]);
  await pool.end();
});

describe("POST /reservations", () => {
  test("holds the boxes on the batch that expires first", async () => {
    const res = await reserve({ quantity: 2 });

    assert.equal(res.status, 201);
    assert.equal(res.body.status, "pending_payment");
    assert.equal(res.body.stock_id, fx.batchSoon);
    assert.equal(res.body.hold_duration_hours, 2);
    assert.match(res.body.pickup_code, /^\d{6}$/);
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 3, reserved_quantity: 2 });
  });

  test("a deposit gives a 4-hour hold", async () => {
    const res = await reserve({ with_deposit: true });

    assert.equal(res.status, 201);
    assert.equal(res.body.hold_duration_hours, 4);
    const hours = (Date.parse(res.body.hold_expires_at) - Date.parse(res.body.created_at)) / 3_600_000;
    assert.ok(Math.abs(hours - 4) < 0.01, `hold is ${hours}h`);
  });

  test("moves to the next batch when the first one is short", async () => {
    await setStock(fx.batchSoon, 3, 2);
    const res = await reserve({ quantity: 2 });

    assert.equal(res.status, 201);
    assert.equal(res.body.stock_id, fx.batchLater);
  });

  test("skips expired batches", async () => {
    await pool.query("UPDATE pharmacy_stock SET expiry_date = CURRENT_DATE - 1 WHERE id = $1", [fx.batchSoon]);
    try {
      const res = await reserve();
      assert.equal(res.body.stock_id, fx.batchLater);
    } finally {
      await pool.query("UPDATE pharmacy_stock SET expiry_date = CURRENT_DATE + 30 WHERE id = $1", [fx.batchSoon]);
    }
  });

  test("returns 409 when no single batch has enough boxes", async () => {
    const res = await reserve({ quantity: 4 });

    assert.equal(res.status, 409);
    assert.equal(res.body.error, "insufficient_stock");
  });

  test("the same phone number is the same patient, whatever the format", async () => {
    const first = await reserve({ phone: "0661234567" });
    const second = await reserve({ phone: "+213 661-23-45-67", full_name: "Amina B." });

    assert.equal(first.body.patient_id, second.body.patient_id);
    const { rows } = await pool.query("SELECT full_name FROM users WHERE id = $1", [first.body.patient_id]);
    assert.equal(rows[0].full_name, "Amina B.");
  });

  test("only one of several simultaneous requests gets the last box", async () => {
    await setStock(fx.batchSoon, 1);
    await setStock(fx.batchLater, 0);

    // Different patients, so the requests race on the stock row and not on the patient row.
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserve({ phone: `066123450${i}` })));
    const statuses = results.map((r) => r.status).sort();

    assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409, 409, 409]);
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 1, reserved_quantity: 1 });
  });

  test("rejects invalid input", async () => {
    const cases = [
      { phone: "0212345678" }, // landline
      { quantity: 0 },
      { quantity: 6 },
      { quantity: 1.5 },
      { full_name: " " },
      { pharmacy_id: "not-a-uuid" },
    ];
    for (const overrides of cases) {
      const res = await reserve(overrides);
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.body.error, "validation_failed");
    }
  });
});

describe("reservation lifecycle", () => {
  test("pending → confirmed → ready → completed takes the boxes out of stock", async () => {
    const { body: created } = await reserve({ quantity: 2 });

    const confirmed = await api("PATCH", `/reservations/${created.id}`, { status: "confirmed_held" });
    assert.equal(confirmed.body.status, "confirmed_held");

    const ready = await api("PATCH", `/reservations/${created.id}`, { status: "ready_for_pickup" });
    assert.equal(ready.body.status, "ready_for_pickup");

    const completed = await api("POST", `/reservations/${created.id}/close`, { status: "completed" });
    assert.equal(completed.status, 200);
    assert.equal(completed.body.status, "completed");
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 1, reserved_quantity: 0 });
  });

  test("cancelling gives the boxes back", async () => {
    const { body: created } = await reserve({ quantity: 2 });
    const res = await api("POST", `/reservations/${created.id}/close`, { status: "cancelled" });

    assert.equal(res.body.status, "cancelled");
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 3, reserved_quantity: 0 });
  });

  test("illegal transitions return 409 and change nothing", async () => {
    const { body: created } = await reserve();

    const skip = await api("PATCH", `/reservations/${created.id}`, { status: "ready_for_pickup" });
    assert.equal(skip.status, 409);
    assert.equal(skip.body.error, "illegal_transition");

    const early = await api("POST", `/reservations/${created.id}/close`, { status: "completed" });
    assert.equal(early.status, 409);
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 3, reserved_quantity: 1 });

    await api("POST", `/reservations/${created.id}/close`, { status: "cancelled" });
    const again = await api("POST", `/reservations/${created.id}/close`, { status: "cancelled" });
    assert.equal(again.status, 409);
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 3, reserved_quantity: 0 });
  });

  test("PATCH only accepts the two forward steps", async () => {
    const { body: created } = await reserve();
    const res = await api("PATCH", `/reservations/${created.id}`, { status: "completed" });
    assert.equal(res.status, 400);
  });

  test("holds that ran out expire and give their boxes back", async () => {
    const { body: late } = await reserve({ quantity: 2 });
    const { body: onTime } = await reserve();
    await pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [late.id]);

    assert.equal(await expireDueReservations(pool), 1);

    assert.equal((await api("GET", `/reservations/${late.id}`)).body.status, "expired");
    assert.equal((await api("GET", `/reservations/${onTime.id}`)).body.status, "pending_payment");
    assert.deepEqual(await stock(fx.batchSoon), { total_quantity: 3, reserved_quantity: 1 });
  });

  test("an expired reservation can no longer be picked up", async () => {
    const { body: created } = await reserve();
    await pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [created.id]);
    await expireDueReservations(pool);

    const res = await api("POST", `/reservations/${created.id}/close`, { status: "completed" });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "illegal_transition");
  });

  test("unknown reservations are 404", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    assert.equal((await api("GET", `/reservations/${id}`)).status, 404);
    assert.equal((await api("PATCH", `/reservations/${id}`, { status: "confirmed_held" })).status, 404);
    assert.equal((await api("POST", `/reservations/${id}/close`, { status: "cancelled" })).status, 404);
  });
});

describe("reading reservations", () => {
  test("GET /reservations/:id includes the pharmacy and medicine", async () => {
    const { body: created } = await reserve();
    const res = await api("GET", `/reservations/${created.id}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.pharmacy_name, "Pharmacie Test Reservations");
    assert.equal(res.body.medicine_name, "RESERVATION TEST 500MG");
    assert.equal(res.body.batch_barcode, "RES-TEST-SOON");
  });

  test("the pharmacy inbox lists active reservations by default", async () => {
    const { body: kept } = await reserve();
    const { body: dropped } = await reserve();
    await api("POST", `/reservations/${dropped.id}/close`, { status: "cancelled" });

    const active = await api("GET", `/pharmacies/${fx.pharmacyId}/reservations`);
    assert.deepEqual(active.body.map((r: { id: string }) => r.id), [kept.id]);

    const cancelled = await api("GET", `/pharmacies/${fx.pharmacyId}/reservations?status=cancelled`);
    assert.deepEqual(cancelled.body.map((r: { id: string }) => r.id), [dropped.id]);

    const bad = await api("GET", `/pharmacies/${fx.pharmacyId}/reservations?status=lost`);
    assert.equal(bad.status, 400);
  });
});
