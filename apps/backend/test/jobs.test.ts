// Job queue, back-in-stock trigger, handlers and worker, on a real database.
// Queue tests use their own job types, so they never touch real jobs on a shared database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { createPool } from "../src/db";
import { makeHandlers, type Sender } from "../src/jobs/handlers";
import { enqueue, type Job, JobQueue, PermanentError } from "../src/jobs/queue";
import { scheduleTick } from "../src/jobs/scheduler";
import { Worker } from "../src/jobs/worker";

const pool = createPool();
const queue = new JobQueue(pool);

class FakeSms implements Sender {
  sent: { phone: string; message: string }[] = [];
  failNext = 0;
  async send(phone: string, message: string) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("SMS provider timeout");
    }
    this.sent.push({ phone, message });
  }
}
const sms = new FakeSms();
const handlers = makeHandlers(pool, queue, sms);

const fx = { ownerId: "", pharmacyA: "", pharmacyB: "", medicine: "", other: "", batchA: "", batchB: "", amina: "", karim: "" };
const AMINA = "+213770000001";
const KARIM = "+213770000002";
const TEST_DAY = "2099-01-01"; // scheduler test date, far from any real one

// a job type nobody else uses, for the queue tests
const testType = () => `test_${randomUUID()}`;

async function job(id: string | null) {
  const { rows } = await pool.query("SELECT * FROM jobs WHERE id = $1", [id]);
  return rows[0];
}

async function setStock(batch: string, total: number, reserved = 0) {
  await pool.query("UPDATE pharmacy_stock SET total_quantity = $2, reserved_quantity = $3 WHERE id = $1", [batch, total, reserved]);
}

async function backInStockJobs(pharmacyId: string) {
  const { rows } = await pool.query(
    "SELECT * FROM jobs WHERE type = 'back_in_stock' AND payload->>'pharmacy_id' = $1 ORDER BY id",
    [pharmacyId],
  );
  return rows;
}

async function alert(userId: string, kind: "back_in_stock" | "refill_reminder", extra: Record<string, unknown> = {}) {
  const { rows } = await pool.query(
    `INSERT INTO stock_alerts_reminders (user_id, medicine_id, alert_type, pharmacy_id, refill_interval_days, next_trigger_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [userId, extra.medicine ?? fx.medicine, kind, extra.pharmacy ?? null, extra.interval ?? null, extra.next ?? null],
  );
  return rows[0];
}

async function alertRow(id: string) {
  const { rows } = await pool.query("SELECT * FROM stock_alerts_reminders WHERE id = $1", [id]);
  return rows[0];
}

// only our two patients: on a shared database the worker may also pick up real jobs
const ours = () => sms.sent.filter((s) => s.phone === AMINA || s.phone === KARIM);

const fakeJob = (type: string, payload: Record<string, unknown> = {}): Job => ({ id: "0", type, payload, attempts: 1, max_attempts: 5 });

/** Run every queued job of these types until none is left (what the worker does). */
async function drain(types: string[]) {
  const worker = new Worker({ id: "test-worker", queue, handlers, types });
  for (let i = 0; i < 50; i++) {
    const next = await queue.claim("test-worker", 60, types);
    if (!next) return;
    await worker.runOne(next);
  }
  throw new Error("queue never drained");
}

/** Notify jobs created for our two patients. */
async function notifyJobs() {
  const { rows } = await pool.query(
    "SELECT * FROM jobs WHERE type = 'notify' AND payload->>'user_id' = ANY($1) ORDER BY id",
    [[fx.amina, fx.karim]],
  );
  return rows;
}

before(async () => {
  const owner = await pool.query(
    `INSERT INTO users (email, password_hash, role, full_name) VALUES ('jobs-test-owner@dwa.test', '!', 'pharmacist', 'Owner') RETURNING id`,
  );
  fx.ownerId = owner.rows[0].id;
  const pharmacy = async (name: string) =>
    (
      await pool.query(
        `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, location)
         VALUES ($1, $2, 'Alger', 'Bab Ezzouar', '3 Rue Test', ST_SetSRID(ST_MakePoint(3.18, 36.72), 4326)::geography) RETURNING id`,
        [fx.ownerId, name],
      )
    ).rows[0].id;
  fx.pharmacyA = await pharmacy("Pharmacie Test Jobs A");
  fx.pharmacyB = await pharmacy("Pharmacie Test Jobs B");

  const medicine = async (name: string, ean: string) =>
    (
      await pool.query(
        `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
         VALUES ($1, 'SALBUTAMOL', '100µg', 'Inhalateur', $2) RETURNING id`,
        [name, ean],
      )
    ).rows[0].id;
  fx.medicine = await medicine("JOBS TEST VENTOLINE", "6139999990003");
  fx.other = await medicine("JOBS TEST OTHER", "6139999990004");

  const batch = async (pharmacyId: string, code: string) =>
    (
      await pool.query(
        `INSERT INTO pharmacy_stock (pharmacy_id, medicine_id, batch_barcode, expiry_date, total_quantity, price_dzd)
         VALUES ($1, $2, $3, CURRENT_DATE + 200, 0, 300) RETURNING id`,
        [pharmacyId, fx.medicine, code],
      )
    ).rows[0].id;
  fx.batchA = await batch(fx.pharmacyA, "JOBS-A");
  fx.batchB = await batch(fx.pharmacyB, "JOBS-B");

  const patient = async (phone: string, n: number) =>
    (
      await pool.query(
        `INSERT INTO users (email, password_hash, role, full_name, phone) VALUES ($1, '!', 'patient', 'Patient', $2) RETURNING id`,
        [`jobs-test-${n}@dwa.test`, phone],
      )
    ).rows[0].id;
  fx.amina = await patient(AMINA, 1);
  fx.karim = await patient(KARIM, 2);
});

beforeEach(async () => {
  await pool.query("DELETE FROM jobs WHERE type = 'notify' AND payload->>'user_id' = ANY($1)", [[fx.amina, fx.karim]]);
  await pool.query("DELETE FROM jobs WHERE payload->>'pharmacy_id' = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM stock_alerts_reminders WHERE user_id = ANY($1)", [[fx.amina, fx.karim]]);
  await setStock(fx.batchA, 0);
  await setStock(fx.batchB, 0);
  // setStock(0) on a batch that had boxes queues nothing, but clear anyway
  await pool.query("DELETE FROM jobs WHERE payload->>'pharmacy_id' = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  sms.sent = [];
  sms.failNext = 0;
});

after(async () => {
  await pool.query("DELETE FROM jobs WHERE type LIKE 'test\\_%' OR payload->>'pharmacy_id' = ANY($1) OR payload->>'user_id' = ANY($2)", [
    [fx.pharmacyA, fx.pharmacyB],
    [fx.amina, fx.karim],
  ]);
  await pool.query("DELETE FROM jobs WHERE dedup_key LIKE $1", [`%:${TEST_DAY}`]);
  await pool.query("DELETE FROM reservations WHERE pharmacy_id = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM stock_alerts_reminders WHERE user_id = ANY($1)", [[fx.amina, fx.karim]]);
  await pool.query("DELETE FROM pharmacy_stock WHERE pharmacy_id = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM pharmacies WHERE id = ANY($1)", [[fx.pharmacyA, fx.pharmacyB]]);
  await pool.query("DELETE FROM medicines WHERE id = ANY($1)", [[fx.medicine, fx.other]]);
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [[fx.ownerId, fx.amina, fx.karim]]);
  await pool.end();
});

describe("the queue", () => {
  test("the same dedup key twice makes one job", async () => {
    const type = testType();
    const first = await enqueue(pool, type, {}, { dedupKey: `${type}:once` });
    const second = await enqueue(pool, type, {}, { dedupKey: `${type}:once` });

    assert.ok(first);
    assert.equal(second, null);
  });

  test("claim takes the oldest ready job, leases it, and leaves future jobs alone", async () => {
    const type = testType();
    const later = await enqueue(pool, type, { n: "later" }, { runAt: new Date(Date.now() + 3_600_000) });
    const ready = await enqueue(pool, type, { n: "ready" });

    const claimed = await queue.claim("w1", 60, [type]);
    assert.equal(claimed?.id, ready);
    assert.equal(claimed?.attempts, 1);
    const row = await job(ready);
    assert.equal(row.status, "running");
    assert.equal(row.locked_by, "w1");
    assert.ok(row.locked_until > new Date());

    assert.equal(await queue.claim("w1", 60, [type]), null, "the future job is not ready");
    assert.equal((await job(later)).status, "queued");
  });

  test("two claims never get the same job", async () => {
    const type = testType();
    await enqueue(pool, type, {});
    await enqueue(pool, type, {});

    const [a, b] = await Promise.all([queue.claim("w1", 60, [type]), queue.claim("w2", 60, [type])]);
    assert.ok(a && b);
    assert.notEqual(a.id, b.id);
    assert.equal(await queue.claim("w3", 60, [type]), null);
  });

  test("only the worker holding the job can complete it", async () => {
    const type = testType();
    await enqueue(pool, type, {});
    const claimed = (await queue.claim("w1", 60, [type]))!;

    assert.equal(await queue.complete(claimed, "someone-else"), false);
    assert.equal(await queue.complete(claimed, "w1"), true);
    assert.equal((await job(claimed.id)).status, "done");
  });

  test("a failed job comes back later, and is dead after its last attempt", async () => {
    const type = testType();
    const id = await enqueue(pool, type, {}, { maxAttempts: 2 });

    const first = (await queue.claim("w1", 60, [type]))!;
    assert.equal(await queue.fail(first, "w1", new Error("SMS provider timeout")), "queued");
    const afterFirst = await job(id);
    assert.equal(afterFirst.last_error, "SMS provider timeout");
    assert.ok(afterFirst.run_at <= new Date(Date.now() + 21_000), "first retry within 2 × 10 s");

    await pool.query("UPDATE jobs SET run_at = now() WHERE id = $1", [id]); // skip the wait
    const second = (await queue.claim("w1", 60, [type]))!;
    assert.equal(second.attempts, 2);
    assert.equal(await queue.fail(second, "w1", new Error("still down")), "dead");
    assert.ok((await job(id)).finished_at);
  });

  test("a PermanentError is not retried", async () => {
    const type = testType();
    const id = await enqueue(pool, type, {});
    const claimed = (await queue.claim("w1", 60, [type]))!;

    assert.equal(await queue.fail(claimed, "w1", new PermanentError("no phone number")), "dead");
    assert.equal((await job(id)).attempts, 1);
  });

  test("a job whose worker died goes back in the queue when its lease runs out", async () => {
    const type = testType();
    const id = await enqueue(pool, type, {});
    const claimed = (await queue.claim("crashed-worker", 60, [type]))!;
    await pool.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);

    assert.ok((await queue.reapExpiredLeases()) >= 1);
    const row = await job(id);
    assert.equal(row.status, "queued");
    assert.equal(row.locked_by, null);
    assert.equal(await queue.complete(claimed, "crashed-worker"), false, "the dead worker can't finish it anymore");
  });

  test("cleanup removes old finished jobs and nothing else", async () => {
    const type = testType();
    const old = await enqueue(pool, type, {});
    const recent = await enqueue(pool, type, {});
    const waiting = await enqueue(pool, type, {}, { runAt: new Date(Date.now() + 3_600_000) });
    await pool.query("UPDATE jobs SET status = 'done', finished_at = now() - interval '8 days' WHERE id = $1", [old]);
    await pool.query("UPDATE jobs SET status = 'done', finished_at = now() WHERE id = $1", [recent]);

    await queue.cleanupFinished(7);
    assert.equal(await job(old), undefined);
    assert.ok(await job(recent));
    assert.ok(await job(waiting));
  });
});

describe("the back-in-stock trigger", () => {
  test("a batch going from empty to available queues one job", async () => {
    await setStock(fx.batchA, 5);

    const jobs = await backInStockJobs(fx.pharmacyA);
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0].payload, { medicine_id: fx.medicine, pharmacy_id: fx.pharmacyA });
  });

  test("more boxes on a batch that already had some queue nothing", async () => {
    await setStock(fx.batchA, 5);
    await pool.query("DELETE FROM jobs WHERE payload->>'pharmacy_id' = $1", [fx.pharmacyA]);
    await setStock(fx.batchA, 9);

    assert.equal((await backInStockJobs(fx.pharmacyA)).length, 0);
  });

  test("an expired batch never counts as back in stock", async () => {
    await pool.query("UPDATE pharmacy_stock SET expiry_date = CURRENT_DATE - 1 WHERE id = $1", [fx.batchA]);
    try {
      await setStock(fx.batchA, 5);
      assert.equal((await backInStockJobs(fx.pharmacyA)).length, 0);
    } finally {
      await setStock(fx.batchA, 0);
      await pool.query("UPDATE pharmacy_stock SET expiry_date = CURRENT_DATE + 200 WHERE id = $1", [fx.batchA]);
    }
  });

  test("the last box coming back from a cancelled reservation counts", async () => {
    await setStock(fx.batchA, 1);
    const { rows } = await pool.query("SELECT fn_create_reservation($1, $2, $3, 1, 2::smallint) AS id", [fx.amina, fx.batchA, fx.pharmacyA]);
    await pool.query("DELETE FROM jobs WHERE payload->>'pharmacy_id' = $1", [fx.pharmacyA]);

    await pool.query("SELECT fn_close_reservation($1, 'cancelled')", [rows[0].id]);
    assert.equal((await backInStockJobs(fx.pharmacyA)).length, 1);
  });
});

describe("handlers", () => {
  test("back_in_stock tells every matching alert once, then stops them", async () => {
    const anywhere = await alert(fx.amina, "back_in_stock");
    const atA = await alert(fx.karim, "back_in_stock", { pharmacy: fx.pharmacyA });
    const atB = await alert(fx.karim, "back_in_stock", { pharmacy: fx.pharmacyB, medicine: fx.other });
    await setStock(fx.batchA, 3);

    await handlers.back_in_stock(fakeJob("back_in_stock", { medicine_id: fx.medicine, pharmacy_id: fx.pharmacyA }));

    const jobs = await notifyJobs();
    assert.deepEqual(jobs.map((j) => j.payload.user_id).sort(), [fx.amina, fx.karim].sort());
    assert.match(jobs[0].payload.message, /JOBS TEST VENTOLINE est de nouveau disponible à Pharmacie Test Jobs A/);
    assert.equal((await alertRow(anywhere.id)).is_active, false);
    assert.equal((await alertRow(atA.id)).is_active, false);
    assert.equal((await alertRow(atB.id)).is_active, true, "another medicine: untouched");
  });

  test("an alert for another pharmacy is not told", async () => {
    const atB = await alert(fx.amina, "back_in_stock", { pharmacy: fx.pharmacyB });
    await setStock(fx.batchA, 3);

    await handlers.back_in_stock(fakeJob("back_in_stock", { medicine_id: fx.medicine, pharmacy_id: fx.pharmacyA }));

    assert.equal((await notifyJobs()).length, 0);
    assert.equal((await alertRow(atB.id)).is_active, true);
  });

  test("running back_in_stock twice sends nothing more", async () => {
    await alert(fx.amina, "back_in_stock");
    await setStock(fx.batchA, 3);
    const payload = { medicine_id: fx.medicine, pharmacy_id: fx.pharmacyA };

    await handlers.back_in_stock(fakeJob("back_in_stock", payload));
    await handlers.back_in_stock(fakeJob("back_in_stock", payload));
    assert.equal((await notifyJobs()).length, 1);
  });

  test("if the boxes are gone again when the job runs, nobody is told", async () => {
    const a = await alert(fx.amina, "back_in_stock");
    await setStock(fx.batchA, 1, 1); // the only box is already reserved

    await handlers.back_in_stock(fakeJob("back_in_stock", { medicine_id: fx.medicine, pharmacy_id: fx.pharmacyA }));
    assert.equal((await notifyJobs()).length, 0);
    assert.equal((await alertRow(a.id)).is_active, true, "still waiting");
  });

  test("refill_reminders: a due reminder gets one SMS and moves to the next cycle", async () => {
    const due = await alert(fx.amina, "refill_reminder", { interval: 30, next: new Date(Date.now() - 60_000) });
    const notYet = await alert(fx.karim, "refill_reminder", { interval: 30, next: new Date(Date.now() + 86_400_000) });

    await handlers.refill_reminders(fakeJob("refill_reminders"));

    const jobs = await notifyJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].payload.user_id, fx.amina);
    assert.match(jobs[0].payload.message, /JOBS TEST VENTOLINE sera bientôt terminé/);
    const moved = await alertRow(due.id);
    const days = (moved.next_trigger_at - due.next_trigger_at) / 86_400_000;
    assert.equal(Math.round(days), 30);
    assert.deepEqual((await alertRow(notYet.id)).next_trigger_at, notYet.next_trigger_at);
  });

  test("refill_reminders run twice on the same day: still one SMS", async () => {
    await alert(fx.amina, "refill_reminder", { interval: 30, next: new Date(Date.now() - 60_000) });

    await handlers.refill_reminders(fakeJob("refill_reminders"));
    await handlers.refill_reminders(fakeJob("refill_reminders"));
    assert.equal((await notifyJobs()).length, 1);
  });

  test("after weeks without a worker: one SMS, and the next date is in the future", async () => {
    const late = await alert(fx.amina, "refill_reminder", { interval: 7, next: new Date(Date.now() - 30 * 86_400_000) });

    await handlers.refill_reminders(fakeJob("refill_reminders"));

    assert.equal((await notifyJobs()).length, 1);
    const next = (await alertRow(late.id)).next_trigger_at as Date;
    assert.ok(next > new Date(), "in the future");
    assert.ok(next < new Date(Date.now() + 7 * 86_400_000 + 60_000), "and within one cycle");
  });

  test("notify sends to the patient's phone", async () => {
    await handlers.notify(fakeJob("notify", { user_id: fx.amina, message: "bonjour" }));
    assert.deepEqual(sms.sent, [{ phone: AMINA, message: "bonjour" }]);
  });

  test("notify without a phone number is not retried", async () => {
    await assert.rejects(handlers.notify(fakeJob("notify", { user_id: fx.ownerId, message: "x" })), PermanentError);
    await assert.rejects(handlers.notify(fakeJob("notify", {})), PermanentError);
  });
});

describe("the worker", () => {
  test("end to end: stock arrives, the patient gets an SMS", async () => {
    await alert(fx.amina, "back_in_stock");
    await setStock(fx.batchA, 2);

    await drain(["back_in_stock", "notify"]);

    assert.equal(ours().length, 1);
    assert.equal(ours()[0].phone, AMINA);
    const jobs = await backInStockJobs(fx.pharmacyA);
    assert.equal(jobs[0].status, "done");
  });

  test("a failing SMS is retried on its own, the alert work isn't redone", async () => {
    await alert(fx.amina, "back_in_stock");
    await setStock(fx.batchA, 2);
    sms.failNext = 1;

    await drain(["back_in_stock", "notify"]);
    const [notify] = await notifyJobs();
    assert.equal(notify.status, "queued", "waiting for its retry");
    assert.equal(notify.last_error, "SMS provider timeout");
    assert.equal(ours().length, 0);

    await pool.query("UPDATE jobs SET run_at = now() WHERE id = $1", [notify.id]);
    await drain(["back_in_stock", "notify"]);
    assert.equal(ours().length, 1);
    assert.equal((await notifyJobs()).length, 1, "still one notify job");
  });

  test("a job type with no handler fails instead of stopping the worker", async () => {
    const type = testType();
    const id = await enqueue(pool, type, {});
    const worker = new Worker({ id: "w1", queue, handlers });

    await worker.runOne((await queue.claim("w1", 60, [type]))!);
    const row = await job(id);
    assert.equal(row.status, "queued");
    assert.match(row.last_error, /no handler/);
  });

  test("the scheduler creates each daily job once, however many workers call it", async () => {
    const now = new Date(`${TEST_DAY}T10:00:00Z`);
    await Promise.all([scheduleTick(pool, now), scheduleTick(pool, now), scheduleTick(pool, now)]);

    const { rows } = await pool.query("SELECT type, run_at FROM jobs WHERE dedup_key LIKE $1 ORDER BY type", [`%:${TEST_DAY}`]);
    assert.deepEqual(rows.map((r) => r.type), ["cleanup_jobs", "refill_reminders"]);
    assert.equal(rows[1].run_at.toISOString(), `${TEST_DAY}T08:00:00.000Z`);
  });
});
