// Ratings through HTTP on a real database. Reservations are made and picked up through the real API first.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { createApp } from "../src/app";
import { createPool } from "../src/db";

const pool = createPool();
let server: Server;
let baseUrl: string;
const fx = { ownerId: "", pharmacyId: "", emptyPharmacyId: "", medicineId: "", batchId: "" };
const PHONE = "0773 44 55 66";
const PHONE_STORED = "+213773445566";

async function api(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(baseUrl + route, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** A reservation moved through the real lifecycle up to `until`. */
async function reservation(until: "pending_payment" | "confirmed_held" | "ready_for_pickup" | "completed" | "cancelled" = "completed") {
  const res = await api("POST", "/reservations", {
    pharmacy_id: fx.pharmacyId,
    medicine_id: fx.medicineId,
    quantity: 1,
    full_name: "Yacine Test",
    phone: PHONE,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.id as string;
  if (until === "cancelled") {
    await api("POST", `/reservations/${id}/close`, { status: "cancelled" });
    return id;
  }
  for (const step of ["confirmed_held", "ready_for_pickup"] as const) {
    if (until === "pending_payment" || (until === "confirmed_held" && step === "ready_for_pickup")) break;
    await api("PATCH", `/reservations/${id}`, { status: step });
  }
  if (until === "completed") await api("POST", `/reservations/${id}/close`, { status: "completed" });
  return id;
}

const rate = (id: string, extra: Record<string, unknown> = {}) =>
  api("POST", `/reservations/${id}/rating`, { phone: PHONE, rating: 5, ...extra });

before(async () => {
  fx.ownerId = (
    await pool.query(`INSERT INTO users (email, password_hash, role, full_name) VALUES ('ratings-test-owner@dwa.test', '!', 'pharmacist', 'Owner') RETURNING id`)
  ).rows[0].id;
  const pharmacy = async (name: string) =>
    (
      await pool.query(
        `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, location)
         VALUES ($1, $2, 'Alger', 'Cheraga', '6 Rue Test', ST_SetSRID(ST_MakePoint(2.96, 36.76), 4326)::geography) RETURNING id`,
        [fx.ownerId, name],
      )
    ).rows[0].id;
  fx.pharmacyId = await pharmacy("Pharmacie Test Avis");
  fx.emptyPharmacyId = await pharmacy("Pharmacie Test Sans Avis");
  fx.medicineId = (
    await pool.query(
      `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
       VALUES ('RATINGS TEST DOLIPRANE', 'PARACETAMOL', '1g', 'Comprimé', '6139999990006') RETURNING id`,
    )
  ).rows[0].id;
  fx.batchId = (
    await pool.query(
      `INSERT INTO pharmacy_stock (pharmacy_id, medicine_id, batch_barcode, expiry_date, total_quantity, price_dzd)
       VALUES ($1, $2, 'RATINGS-1', CURRENT_DATE + 100, 100, 250) RETURNING id`,
      [fx.pharmacyId, fx.medicineId],
    )
  ).rows[0].id;
  server = createApp(pool).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await pool.query("DELETE FROM pharmacy_ratings WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("UPDATE pharmacy_stock SET total_quantity = 100, reserved_quantity = 0 WHERE id = $1", [fx.batchId]);
});

after(async () => {
  server?.close();
  await pool.query("DELETE FROM pharmacy_ratings WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM pharmacy_stock WHERE id = $1", [fx.batchId]);
  await pool.query("DELETE FROM pharmacies WHERE id = ANY($1)", [[fx.pharmacyId, fx.emptyPharmacyId]]);
  await pool.query("DELETE FROM medicines WHERE id = $1", [fx.medicineId]);
  await pool.query("DELETE FROM users WHERE id = $1 OR phone = $2", [fx.ownerId, PHONE_STORED]);
  await pool.end();
});

async function pharmacyAverage() {
  const { rows } = await pool.query("SELECT rating_avg FROM pharmacies WHERE id = $1", [fx.pharmacyId]);
  return rows[0].rating_avg === null ? null : Number(rows[0].rating_avg);
}

describe("POST /reservations/:id/rating", () => {
  test("a patient rates a reservation they picked up", async () => {
    const id = await reservation("completed");
    const res = await rate(id, { rating: 4, comment: "  Accueil rapide, merci  " });

    assert.equal(res.status, 201);
    assert.equal(res.body.rating, 4);
    assert.equal(res.body.comment, "Accueil rapide, merci");
    assert.equal(res.body.pharmacy_id, fx.pharmacyId);
    assert.equal(res.body.patient_id, undefined, "who rated stays private");
    assert.equal(await pharmacyAverage(), 4);
  });

  test("the pharmacy's average follows every rating", async () => {
    for (const stars of [5, 4, 2]) await rate(await reservation(), { rating: stars });
    assert.equal(await pharmacyAverage(), 3.67);
  });

  test("not before the boxes are picked up", async () => {
    for (const status of ["pending_payment", "confirmed_held", "ready_for_pickup", "cancelled"] as const) {
      const res = await rate(await reservation(status));
      assert.equal(res.status, 409, status);
      assert.equal(res.body.error, "illegal_transition");
    }
    assert.equal(await pharmacyAverage(), null);
  });

  test("one rating per reservation", async () => {
    const id = await reservation();
    await rate(id, { rating: 5 });
    const again = await rate(id, { rating: 1 });

    assert.equal(again.status, 409);
    assert.equal(again.body.error, "already_rated");
    assert.equal(await pharmacyAverage(), 5, "the second one changed nothing");
  });

  test("two ratings at the same moment: one gets in", async () => {
    const id = await reservation();
    const statuses = (await Promise.all([rate(id, { rating: 5 }), rate(id, { rating: 1 })])).map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409]);
  });

  test("someone else's phone can't rate it", async () => {
    const id = await reservation();
    const res = await rate(id, { phone: "0550 11 11 11" });

    assert.equal(res.status, 404);
    assert.equal(await pharmacyAverage(), null);
  });

  test("an unknown reservation is 404", async () => {
    assert.equal((await rate(randomUUID())).status, 404);
  });

  test("stars must be a whole number from 1 to 5, comments 500 characters at most", async () => {
    const id = await reservation();
    for (const bad of [{ rating: 0 }, { rating: 6 }, { rating: 3.5 }, { rating: "5" }, { rating: undefined }, { comment: "x".repeat(501) }]) {
      const res = await rate(id, bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    assert.equal((await rate(id, { rating: 3 })).status, 201, "none of the bad ones was saved");
  });

  test("the pharmacy is taken from the reservation, not from the request", async () => {
    const id = await reservation();
    const res = await rate(id, { pharmacy_id: fx.emptyPharmacyId });

    assert.equal(res.status, 201);
    assert.equal(res.body.pharmacy_id, fx.pharmacyId);
  });
});

describe("GET /reservations/:id/rating", () => {
  test("the patient sees their rating", async () => {
    const id = await reservation();
    await rate(id, { rating: 4, comment: "bien" });
    const res = await api("GET", `/reservations/${id}/rating?phone=${encodeURIComponent(PHONE)}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.rating, 4);
  });

  test("404 when not rated yet, or for another phone", async () => {
    const id = await reservation();
    assert.equal((await api("GET", `/reservations/${id}/rating?phone=${encodeURIComponent(PHONE)}`)).status, 404);
    await rate(id);
    assert.equal((await api("GET", `/reservations/${id}/rating?phone=0550111111`)).status, 404);
  });
});

describe("GET /pharmacies/:id/ratings", () => {
  test("average, count, and the latest comments, newest first, with nothing about who wrote them", async () => {
    await rate(await reservation(), { rating: 5, comment: "première" });
    await rate(await reservation(), { rating: 3 }); // no comment: counted, not listed
    await rate(await reservation(), { rating: 4, comment: "dernière" });

    const res = await api("GET", `/pharmacies/${fx.pharmacyId}/ratings`);
    assert.equal(res.status, 200);
    assert.equal(res.body.rating_avg, 4);
    assert.equal(res.body.count, 3);
    assert.deepEqual(res.body.reviews.map((r: { comment: string }) => r.comment), ["dernière", "première"]);
    assert.deepEqual(Object.keys(res.body.reviews[0]).sort(), ["comment", "created_at", "rating"]);
  });

  test("a pharmacy nobody has rated yet", async () => {
    const res = await api("GET", `/pharmacies/${fx.emptyPharmacyId}/ratings`);
    assert.deepEqual(res.body, { rating_avg: null, count: 0, reviews: [] });
  });

  test("an unknown pharmacy is 404", async () => {
    assert.equal((await api("GET", `/pharmacies/${randomUUID()}/ratings`)).status, 404);
  });
});
