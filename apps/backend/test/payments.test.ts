// Payment tests. Chargily is faked (no account or internet needed), but the
// webhooks are signed for real. Needs DATABASE_URL like reservations.test.ts.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { createApp } from "../src/app";
import { createPool } from "../src/db";
import { ApiError } from "../src/errors";
import type { Checkout, CheckoutRequest, PaymentProvider } from "../src/payments/chargily";
import { DEPOSIT_DZD } from "../src/payments/payments.service";

class FakeProvider implements PaymentProvider {
  readonly mode = "test";
  created: CheckoutRequest[] = [];
  fetched: string[] = [];
  down = false;

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    if (this.down) throw new ApiError(502, "payment_provider_error", "Chargily could not be reached");
    this.created.push(request);
    const id = `chk_${randomUUID()}`;
    return { id, checkoutUrl: `https://pay.test/${id}` };
  }

  async getCheckout(id: string): Promise<Checkout> {
    this.fetched.push(id);
    return { id, checkoutUrl: `https://pay.test/${id}` };
  }
}

const SECRET = "test_sk_payments";
const PHONE = "0770 11 22 33";
const PHONE_STORED = "+213770112233";

const pool = createPool();
const chargily = new FakeProvider();
let server: Server;
let baseUrl: string;
const fx = { ownerId: "", pharmacyId: "", medicineId: "", batchId: "" };

// Response bodies are JSON checked field by field in each test, so `any` is fine here.
async function api(method: string, path: string, body?: unknown, url = baseUrl): Promise<{ status: number; body: any }> {
  const res = await fetch(url + path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// signed the same way Chargily does it
async function webhook(event: unknown, { secret = SECRET, url = baseUrl } = {}): Promise<{ status: number; body: any }> {
  const raw = JSON.stringify(event);
  const signature = createHmac("sha256", secret).update(raw).digest("hex");
  const res = await fetch(`${url}/payments/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", signature },
    body: raw,
  });
  return { status: res.status, body: await res.json() };
}

const paidEvent = (checkoutId: string) => ({ type: "checkout.paid", data: { id: checkoutId, amount: DEPOSIT_DZD } });
const failedEvent = (checkoutId: string) => ({ type: "checkout.failed", data: { id: checkoutId } });

async function reserve(withDeposit = true): Promise<string> {
  const res = await api("POST", "/reservations", {
    pharmacy_id: fx.pharmacyId,
    medicine_id: fx.medicineId,
    quantity: 1,
    full_name: "Karim Test",
    phone: PHONE,
    with_deposit: withDeposit,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
}

async function startedCheckout() {
  const reservationId = await reserve();
  const res = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { reservationId, paymentId: res.body.payment_id as string, checkoutId: await checkoutIdOf(res.body.payment_id) };
}

async function payment(id: string) {
  const { rows } = await pool.query("SELECT * FROM payments WHERE id = $1", [id]);
  return rows[0];
}

async function checkoutIdOf(paymentId: string): Promise<string> {
  return (await payment(paymentId)).chargily_checkout_id;
}

async function reservationStatus(id: string): Promise<string> {
  const { rows } = await pool.query("SELECT status FROM reservations WHERE id = $1", [id]);
  return rows[0].status;
}

// pretend the hold ran out
async function runOutHold(reservationId: string) {
  await pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [reservationId]);
}

before(async () => {
  const owner = await pool.query(
    `INSERT INTO users (email, password_hash, role, full_name)
     VALUES ('payments-test-owner@dwa.test', '!', 'pharmacist', 'Test Owner') RETURNING id`,
  );
  fx.ownerId = owner.rows[0].id;

  const pharmacy = await pool.query(
    `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, location)
     VALUES ($1, 'Pharmacie Test Paiements', 'Alger', 'Kouba', '2 Rue Test',
             ST_SetSRID(ST_MakePoint(3.08, 36.72), 4326)::geography)
     RETURNING id`,
    [fx.ownerId],
  );
  fx.pharmacyId = pharmacy.rows[0].id;

  const medicine = await pool.query(
    `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
     VALUES ('PAYMENT TEST 1G', 'PARACETAMOL', '1g', 'Comprimé', '6139999990002')
     RETURNING id`,
  );
  fx.medicineId = medicine.rows[0].id;

  const batch = await pool.query(
    `INSERT INTO pharmacy_stock (pharmacy_id, medicine_id, batch_barcode, expiry_date, total_quantity, price_dzd)
     VALUES ($1, $2, 'PAY-TEST', CURRENT_DATE + 90, 10, 200) RETURNING id`,
    [fx.pharmacyId, fx.medicineId],
  );
  fx.batchId = batch.rows[0].id;

  server = createApp(pool, { paymentProvider: chargily, chargilySecret: SECRET }).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await pool.query("DELETE FROM payments WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("UPDATE pharmacy_stock SET total_quantity = 10, reserved_quantity = 0 WHERE id = $1", [fx.batchId]);
  chargily.created = [];
  chargily.fetched = [];
  chargily.down = false;
});

after(async () => {
  server?.close();
  await pool.query("DELETE FROM payments WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM pharmacy_stock WHERE pharmacy_id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM pharmacies WHERE id = $1", [fx.pharmacyId]);
  await pool.query("DELETE FROM medicines WHERE id = $1", [fx.medicineId]);
  await pool.query("DELETE FROM users WHERE id = $1 OR phone = $2", [fx.ownerId, PHONE_STORED]);
  await pool.end();
});

describe("POST /payments/checkout", () => {
  test("creates a pending payment and returns the Chargily page", async () => {
    const reservationId = await reserve();
    const res = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });

    assert.equal(res.status, 201);
    assert.equal(res.body.mode, "test");
    assert.match(res.body.checkout_url, /^https:\/\/pay\.test\/chk_/);

    const row = await payment(res.body.payment_id);
    assert.equal(row.status, "pending");
    assert.equal(row.payment_purpose, "reservation_deposit");
    assert.equal(row.reservation_id, reservationId);
    assert.equal(Number(row.amount_dzd), DEPOSIT_DZD);
    assert.equal(row.webhook_verified, false);
    assert.equal(res.body.checkout_url, `https://pay.test/${row.chargily_checkout_id}`);

    // amount comes from the server, ids go to Chargily as metadata
    assert.equal(chargily.created.length, 1);
    assert.equal(chargily.created[0].amount, DEPOSIT_DZD);
    assert.deepEqual(chargily.created[0].metadata, {
      purpose: "reservation_deposit",
      reservation_id: reservationId,
      payment_id: res.body.payment_id,
    });
  });

  test("a second click reuses the same payment and the same Chargily page", async () => {
    const { reservationId, paymentId, checkoutId } = await startedCheckout();
    const again = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });

    assert.equal(again.status, 201);
    assert.equal(again.body.payment_id, paymentId);
    assert.equal(again.body.checkout_url, `https://pay.test/${checkoutId}`);
    assert.equal(chargily.created.length, 1, "no second checkout at Chargily");
    assert.deepEqual(chargily.fetched, [checkoutId]);
  });

  test("two clicks at the same moment still make one payment", async () => {
    const reservationId = await reserve();
    const body = { reservation_id: reservationId, phone: PHONE };
    const [a, b] = await Promise.all([api("POST", "/payments/checkout", body), api("POST", "/payments/checkout", body)]);

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.payment_id, b.body.payment_id);
    assert.equal(a.body.checkout_url, b.body.checkout_url);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1", [reservationId]);
    assert.equal(rows[0].n, 1);
  });

  test("another phone number gets 404, the same as an unknown reservation", async () => {
    const reservationId = await reserve();
    const wrongPhone = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: "0550 00 00 00" });
    const unknown = await api("POST", "/payments/checkout", { reservation_id: randomUUID(), phone: PHONE });

    assert.equal(wrongPhone.status, 404);
    assert.equal(unknown.status, 404);
    assert.equal(wrongPhone.body.message.replace(reservationId, "ID"), unknown.body.message.replace(/[0-9a-f-]{36}/, "ID"));
    assert.equal(chargily.created.length, 0);
  });

  test("a reservation made without a deposit can't be paid", async () => {
    const reservationId = await reserve(false);
    const res = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });

    assert.equal(res.status, 409);
    assert.equal(res.body.error, "not_payable");
  });

  test("a hold that has run out can't be paid", async () => {
    const reservationId = await reserve();
    await runOutHold(reservationId);
    const res = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });

    assert.equal(res.status, 409);
    assert.equal(res.body.error, "not_payable");
  });

  test("after a failed payment, the next click starts a new one", async () => {
    const { reservationId, paymentId, checkoutId } = await startedCheckout();
    await webhook(failedEvent(checkoutId));

    const retry = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });
    assert.equal(retry.status, 201);
    assert.notEqual(retry.body.payment_id, paymentId);
    assert.equal(chargily.created.length, 2);
  });

  test("a deposit that is already paid is refused", async () => {
    const { reservationId, checkoutId } = await startedCheckout();
    await webhook(paidEvent(checkoutId));

    const res = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "already_paid");
  });

  test("Chargily down: 502, and the next click works", async () => {
    const reservationId = await reserve();
    chargily.down = true;
    const res = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });
    assert.equal(res.status, 502);
    assert.equal(res.body.error, "payment_provider_error");

    chargily.down = false;
    const retry = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE });
    assert.equal(retry.status, 201);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1", [reservationId]);
    assert.equal(rows[0].n, 1, "the pending row from the failed attempt is reused");
  });

  test("rejects a bad body", async () => {
    const res = await api("POST", "/payments/checkout", { reservation_id: "nope", phone: "123" });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "validation_failed");
  });
});

describe("POST /payments/webhook", () => {
  test("checkout.paid marks the payment paid and confirms the hold", async () => {
    const { reservationId, paymentId, checkoutId } = await startedCheckout();
    const res = await webhook(paidEvent(checkoutId));

    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, "paid");
    const row = await payment(paymentId);
    assert.equal(row.status, "paid");
    assert.equal(row.webhook_verified, true);
    assert.ok(row.paid_at);
    assert.equal(await reservationStatus(reservationId), "confirmed_held");
  });

  test("the same event delivered twice changes nothing the second time", async () => {
    const { paymentId, checkoutId } = await startedCheckout();
    await webhook(paidEvent(checkoutId));
    const before = await payment(paymentId);

    const again = await webhook(paidEvent(checkoutId));
    assert.equal(again.status, 200);
    assert.equal(again.body.outcome, "duplicate");
    assert.deepEqual(await payment(paymentId), before);
  });

  test("the same event delivered twice at once is applied once", async () => {
    const { checkoutId } = await startedCheckout();
    const outcomes = (await Promise.all([webhook(paidEvent(checkoutId)), webhook(paidEvent(checkoutId))]))
      .map((r) => r.body.outcome)
      .sort();

    assert.deepEqual(outcomes, ["duplicate", "paid"]);
  });

  test("a late 'failed' can't undo a payment", async () => {
    const { paymentId, checkoutId } = await startedCheckout();
    await webhook(paidEvent(checkoutId));
    const res = await webhook(failedEvent(checkoutId));

    assert.equal(res.body.outcome, "duplicate");
    assert.equal((await payment(paymentId)).status, "paid");
  });

  test("checkout.failed marks the payment failed and keeps the hold", async () => {
    const { reservationId, paymentId, checkoutId } = await startedCheckout();
    const res = await webhook(failedEvent(checkoutId));

    assert.equal(res.body.outcome, "failed");
    const row = await payment(paymentId);
    assert.equal(row.status, "failed");
    assert.equal(row.paid_at, null);
    assert.equal(await reservationStatus(reservationId), "pending_payment");
  });

  test("paid after the hold ran out: recorded, flagged for refund, hold not revived", async () => {
    const { reservationId, paymentId, checkoutId } = await startedCheckout();
    await runOutHold(reservationId);
    const res = await webhook(paidEvent(checkoutId));

    assert.equal(res.body.outcome, "paid_needs_refund");
    assert.equal((await payment(paymentId)).status, "paid");
    assert.equal(await reservationStatus(reservationId), "pending_payment");
  });

  test("a wrong signature is refused and changes nothing", async () => {
    const { reservationId, paymentId, checkoutId } = await startedCheckout();
    const res = await webhook(paidEvent(checkoutId), { secret: "someone_elses_key" });

    assert.equal(res.status, 403);
    assert.equal(res.body.error, "bad_signature");
    assert.equal((await payment(paymentId)).status, "pending");
    assert.equal(await reservationStatus(reservationId), "pending_payment");
  });

  test("a missing signature is refused", async () => {
    const res = await fetch(`${baseUrl}/payments/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(paidEvent("chk_x")),
    });
    assert.equal(res.status, 403);
  });

  test("an unknown checkout id gets 404, so Chargily retries", async () => {
    const res = await webhook(paidEvent(`chk_${randomUUID()}`));
    assert.equal(res.status, 404);
  });

  test("other event types are acknowledged and ignored", async () => {
    const res = await webhook({ type: "checkout.expired", data: { id: "chk_x" } });
    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, "ignored");
  });

  test("503 when no Chargily key is configured", async () => {
    const noKey = createApp(pool, { paymentProvider: chargily, chargilySecret: "" }).listen(0);
    try {
      const url = `http://127.0.0.1:${(noKey.address() as AddressInfo).port}`;
      const res = await webhook(paidEvent("chk_x"), { url });
      assert.equal(res.status, 503);
    } finally {
      noKey.close();
    }
  });
});

describe("demo payments", () => {
  test("the demo page settles the payment but never marks it verified", async () => {
    const demo = createApp(pool, { chargilySecret: "", frontendUrl: "http://front.test" }).listen(0);
    try {
      const url = `http://127.0.0.1:${(demo.address() as AddressInfo).port}`;
      const reservationId = await reserve();
      const started = await api("POST", "/payments/checkout", { reservation_id: reservationId, phone: PHONE }, url);
      assert.equal(started.body.mode, "demo");
      assert.match(started.body.checkout_url, /^http:\/\/front\.test\/pay\/demo\?/);

      const settled = await api("POST", `/payments/${started.body.payment_id}/demo-settle`, { outcome: "paid" }, url);
      assert.equal(settled.body.outcome, "paid");
      const row = await payment(started.body.payment_id);
      assert.equal(row.status, "paid");
      assert.equal(row.webhook_verified, false);
      assert.equal(await reservationStatus(reservationId), "confirmed_held");
    } finally {
      demo.close();
    }
  });

  test("demo-settle doesn't exist when Chargily is configured", async () => {
    const { paymentId } = await startedCheckout();
    const res = await api("POST", `/payments/${paymentId}/demo-settle`, { outcome: "paid" });

    assert.equal(res.status, 404);
    assert.equal((await payment(paymentId)).status, "pending");
  });
});
