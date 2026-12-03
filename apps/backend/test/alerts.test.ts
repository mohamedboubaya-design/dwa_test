// The alerts API (POST/GET/PATCH/DELETE /alerts), through HTTP on a real database.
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
const fx = { ownerId: "", pharmacyA: "", pharmacyB: "", medicine: "", batchA: "" };
const PHONE = "0771 23 45 67";
const PHONE_STORED = "+213771234567";
const DAY = 86_400_000;

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(baseUrl + path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const backInStock = (extra: Record<string, unknown> = {}) =>
  api("POST", "/alerts", { type: "back_in_stock", medicine_id: fx.medicine, phone: PHONE, ...extra });

const refill = (extra: Record<string, unknown> = {}) =>
  api("POST", "/alerts", { type: "refill_reminder", medicine_id: fx.medicine, phone: PHONE, refill_interval_days: 30, days_left: 12, ...extra });

const daysFromNow = (iso: string) => (Date.parse(iso) - Date.now()) / DAY;

before(async () => {
  fx.ownerId = (
    await pool.query(`INSERT INTO users (email, password_hash, role, full_name) VALUES ('alerts-test-owner@dwa.test', '!', 'pharmacist', 'Owner') RETURNING id`)
  ).rows[0].id;
  const pharmacy = async (name: string) =>
    (
      await pool.query(
        `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, location)
         VALUES ($1, $2, 'Alger', 'El Biar', '4 Rue Test', ST_SetSRID(ST_MakePoint(3.03, 36.77), 4326)::geography) RETURNING id`,
        [fx.ownerId, name],
      )
    ).rows[0].id;
  fx.pharmacyA = await pharmacy("Pharmacie Test Alertes A");
  fx.pharmacyB = await pharmacy("Pharmacie Test Alertes B");
  fx.medicine = (
    await pool.query(
      `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
       VALUES ('ALERTS TEST INSULINE', 'INSULINE', '100UI/ml', 'Stylo', '6139999990005') RETURNING id`,
    )
  ).rows[0].id;
  fx.batchA = (
    await pool.query(
      `INSERT INTO pharmacy_stock (pharmacy_id, medicine_id, batch_barcode, expiry_date, total_quantity, price_dzd)
       VALUES ($1, $2, 'ALERTS-A', CURRENT_DATE + 100, 0, 900) RETURNING id`,
      [fx.pharmacyA, fx.medicine],
    )
  ).rows[0].id;

  server = createApp(pool).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await pool.query(
    "DELETE FROM stock_alerts_reminders WHERE user_id IN (SELECT id FROM users WHERE phone = $1)",
    [PHONE_STORED],
  );
  await pool.query("UPDATE pharmacy_stock SET total_quantity = 0, reserved_quantity = 0 WHERE id = $1", [fx.batchA]);
});

after(async () => {
  server?.close();
  await pool.query("DELETE FROM stock_alerts_reminders WHERE medicine_id = $1", [fx.medicine]);
  await pool.query("DELETE FROM jobs WHERE payload->>'pharmacy_id' = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM pharmacy_stock WHERE id = $1", [fx.batchA]);
  await pool.query("DELETE FROM pharmacies WHERE id = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM medicines WHERE id = $1", [fx.medicine]);
  await pool.query("DELETE FROM users WHERE id = $1 OR phone = $2", [fx.ownerId, PHONE_STORED]);
  await pool.end();
});

describe("POST /alerts back_in_stock", () => {
  test("a guest can ask to be told when a medicine is back", async () => {
    const res = await backInStock({ full_name: "Nadia Test" });

    assert.equal(res.status, 201);
    assert.equal(res.body.alert_type, "back_in_stock");
    assert.equal(res.body.is_active, true);
    assert.equal(res.body.pharmacy_id, null);
    const { rows } = await pool.query("SELECT phone, full_name FROM users WHERE id = $1", [res.body.user_id]);
    assert.deepEqual(rows[0], { phone: PHONE_STORED, full_name: "Nadia Test" });
  });

  test("asking twice gives back the same alert", async () => {
    const first = await backInStock();
    const second = await backInStock({ phone: "+213771234567" });

    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
  });

  test("409 when the medicine can already be reserved", async () => {
    await pool.query("UPDATE pharmacy_stock SET total_quantity = 2 WHERE id = $1", [fx.batchA]);
    const res = await backInStock();

    assert.equal(res.status, 409);
    assert.equal(res.body.error, "already_in_stock");
  });

  test("an alert for one pharmacy is fine when another one has it", async () => {
    await pool.query("UPDATE pharmacy_stock SET total_quantity = 2 WHERE id = $1", [fx.batchA]);
    const res = await backInStock({ pharmacy_id: fx.pharmacyB });

    assert.equal(res.status, 201);
    assert.equal(res.body.pharmacy_id, fx.pharmacyB);
  });

  test("an unknown medicine is 404", async () => {
    const res = await backInStock({ medicine_id: randomUUID() });
    assert.equal(res.status, 404);
  });
});

describe("POST /alerts refill_reminder", () => {
  test("reminds 5 days before the box runs out", async () => {
    const res = await refill({ days_left: 12 });

    assert.equal(res.status, 201);
    assert.equal(res.body.refill_interval_days, 30);
    assert.ok(Math.abs(daysFromNow(res.body.next_trigger_at) - 7) < 0.01, `in ${daysFromNow(res.body.next_trigger_at)} days`);
  });

  test("less than 5 days left: due at the next run", async () => {
    const res = await refill({ days_left: 2 });
    assert.ok(Math.abs(daysFromNow(res.body.next_trigger_at)) < 0.01);
  });

  test("rejects impossible numbers", async () => {
    for (const bad of [{ refill_interval_days: 0 }, { refill_interval_days: 400 }, { days_left: -1 }, { days_left: 1.5 }]) {
      const res = await refill(bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.body.error, "validation_failed");
    }
  });
});

describe("one alert", () => {
  test("GET shows it to the right phone only", async () => {
    const { body } = await refill();
    const mine = await api("GET", `/alerts/${body.id}?phone=${encodeURIComponent(PHONE)}`);
    const notMine = await api("GET", `/alerts/${body.id}?phone=0550000000`);

    assert.equal(mine.status, 200);
    assert.equal(mine.body.id, body.id);
    assert.equal(mine.body.phone, undefined, "the phone isn't echoed back");
    assert.equal(notMine.status, 404);
  });

  test("PATCH refilled moves the next reminder one cycle later", async () => {
    const { body } = await refill({ days_left: 12 }); // due in 7 days
    const res = await api("PATCH", `/alerts/${body.id}`, { phone: PHONE, refilled: true });

    assert.equal(res.status, 200);
    assert.ok(Math.abs(daysFromNow(res.body.next_trigger_at) - 37) < 0.01, `in ${daysFromNow(res.body.next_trigger_at)} days`);
  });

  test("PATCH on a reminder that was overdue counts from today", async () => {
    const { body } = await refill({ days_left: 0 }); // already due
    await pool.query("UPDATE stock_alerts_reminders SET next_trigger_at = now() - interval '20 days' WHERE id = $1", [body.id]);
    const res = await api("PATCH", `/alerts/${body.id}`, { phone: PHONE, refilled: true });

    // a new box today lasts 30 days, so remind in 30 − 5 = 25 days
    assert.ok(Math.abs(daysFromNow(res.body.next_trigger_at) - 25) < 0.01, `in ${daysFromNow(res.body.next_trigger_at)} days`);
  });

  test("PATCH refilled on a back-in-stock alert is refused", async () => {
    const { body } = await backInStock();
    const res = await api("PATCH", `/alerts/${body.id}`, { phone: PHONE, refilled: true });
    assert.equal(res.status, 409);
  });

  test("DELETE stops it, and stopping twice is fine", async () => {
    const { body } = await backInStock();
    const first = await api("DELETE", `/alerts/${body.id}`, { phone: PHONE });
    const second = await api("DELETE", `/alerts/${body.id}`, { phone: PHONE });

    assert.equal(first.status, 200);
    assert.equal(first.body.is_active, false);
    assert.equal(second.status, 200);

    const again = await backInStock();
    assert.equal(again.status, 201, "after stopping, a new alert can be made");
    assert.notEqual(again.body.id, body.id);
  });

  test("a wrong phone can't change someone else's alert", async () => {
    const { body } = await refill();
    const patch = await api("PATCH", `/alerts/${body.id}`, { phone: "0550000000", refilled: true });
    const del = await api("DELETE", `/alerts/${body.id}`, { phone: "0550000000" });

    assert.equal(patch.status, 404);
    assert.equal(del.status, 404);
    const { rows } = await pool.query("SELECT is_active, next_trigger_at FROM stock_alerts_reminders WHERE id = $1", [body.id]);
    assert.equal(rows[0].is_active, true);
    assert.equal(rows[0].next_trigger_at.toISOString(), body.next_trigger_at);
  });
});
