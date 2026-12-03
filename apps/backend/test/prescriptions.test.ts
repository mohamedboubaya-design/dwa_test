// The prescriptions API through HTTP, on a real database, with images in a temporary folder.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { createApp } from "../src/app";
import { createPool } from "../src/db";
import { LocalImageStore } from "../src/storage/images";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const IMAGE = `data:image/png;base64,${PNG_1PX.toString("base64")}`;
const PHONE = "0772 11 22 33";
const PHONE_STORED = "+213772112233";
const OTHER_PHONE = "0552 00 00 00";

const pool = createPool();
let server: Server;
let baseUrl: string;
let dir: string;
// three pharmacies: two in Alger (A, B), one in Oran (C), each with its own pharmacist
const fx = { owners: [] as string[], A: "", B: "", C: "" };

async function api(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(baseUrl + route, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const upload = (extra: Record<string, unknown> = {}) =>
  api("POST", "/prescriptions", { phone: PHONE, wilaya: "Alger", notes: "Augmentin 1g, 2 boîtes", image: IMAGE, ...extra });

async function uploaded(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await upload(extra);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
}

const answer = (rxId: string, pharmacy: "A" | "B" | "C", extra: Record<string, unknown> = {}) =>
  api("POST", `/prescriptions/${rxId}/responses`, {
    pharmacy_id: fx[pharmacy],
    pharmacist_id: fx.owners[["A", "B", "C"].indexOf(pharmacy)],
    availability_status: "available",
    ...extra,
  });

const patientView = (rxId: string, phone = PHONE) => api("GET", `/prescriptions/${rxId}?phone=${encodeURIComponent(phone)}`);

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "dwa-rx-"));
  for (const [i, wilaya] of ["Alger", "Alger", "Oran"].entries()) {
    const owner = await pool.query(
      `INSERT INTO users (email, password_hash, role, full_name) VALUES ($1, '!', 'pharmacist', 'Pharmacien') RETURNING id`,
      [`rx-test-owner-${i}@dwa.test`],
    );
    fx.owners.push(owner.rows[0].id);
    const pharmacy = await pool.query(
      `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, phone, location)
       VALUES ($1, $2, $3, 'Centre', '5 Rue Test', '021000000', ST_SetSRID(ST_MakePoint(3.0, 36.7), 4326)::geography) RETURNING id`,
      [owner.rows[0].id, `Pharmacie Test Ordonnances ${"ABC"[i]}`, wilaya],
    );
    fx["ABC"[i] as "A" | "B" | "C"] = pharmacy.rows[0].id;
  }
  server = createApp(pool, { imageStore: new LocalImageStore(dir, "test-secret") }).listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await pool.query("DELETE FROM prescriptions WHERE patient_id IN (SELECT id FROM users WHERE phone = ANY($1))", [
    [PHONE_STORED, "+213552000000"],
  ]);
});

after(async () => {
  server?.close();
  await pool.query("DELETE FROM prescriptions WHERE patient_id IN (SELECT id FROM users WHERE phone = ANY($1))", [
    [PHONE_STORED, "+213552000000"],
  ]);
  await pool.query("DELETE FROM pharmacies WHERE id = ANY($1)", [[fx.A, fx.B, fx.C]]);
  await pool.query("DELETE FROM users WHERE id = ANY($1) OR phone = ANY($2)", [fx.owners, [PHONE_STORED, "+213552000000"]]);
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});

describe("the patient sends a prescription", () => {
  test("201, the image is stored, the row says 'uploaded'", async () => {
    const res = await upload({ full_name: "Samia Test" });

    assert.equal(res.status, 201);
    assert.equal(res.body.status, "uploaded");
    assert.equal(res.body.wilaya, "Alger");
    assert.equal(res.body.image_storage_path, undefined, "the storage path stays inside the backend");
    const { rows } = await pool.query("SELECT image_storage_path FROM prescriptions WHERE id = $1", [res.body.id]);
    assert.equal(rows[0].image_storage_path, `prescriptions/${res.body.id}.png`);
    assert.ok((await readdir(path.join(dir, "prescriptions"))).includes(`${res.body.id}.png`));
  });

  test("a file that isn't a photo is refused, and nothing is stored", async () => {
    const before = await readdir(path.join(dir, "prescriptions")).catch(() => []);
    const fake = `data:image/jpeg;base64,${Buffer.from("<html>not a photo</html>").toString("base64")}`;
    const res = await upload({ image: fake });

    assert.equal(res.status, 400);
    assert.deepEqual(await readdir(path.join(dir, "prescriptions")).catch(() => []), before);
  });

  test("a photo over the limit gets 413, not a crash", async () => {
    const huge = `data:image/jpeg;base64,${Buffer.alloc(9 * 1024 * 1024, 1).toString("base64")}`;
    const res = await upload({ image: huge });

    assert.equal(res.status, 413);
    assert.equal(res.body.error, "too_large");
  });

  test("missing wilaya or bad phone → 400", async () => {
    assert.equal((await upload({ wilaya: "" })).status, 400);
    assert.equal((await upload({ phone: "123" })).status, 400);
  });

  test("other routes still refuse big bodies", async () => {
    const res = await api("PATCH", `/prescriptions/${randomUUID()}`, { phone: PHONE, status: "closed", pad: "x".repeat(200_000) });
    assert.equal(res.status, 413);
  });
});

describe("the patient's view", () => {
  test("shows the answers with each pharmacy, and a working image link", async () => {
    const id = await uploaded();
    await answer(id, "A", { availability_status: "partial", response_notes: "1 boîte sur 2", referred_pharmacy_id: fx.B });

    const res = await patientView(id);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "answered");
    assert.equal(res.body.responses.length, 1);
    const [r] = res.body.responses;
    assert.equal(r.availability_status, "partial");
    assert.equal(r.pharmacy.name, "Pharmacie Test Ordonnances A");
    assert.equal(r.referred_pharmacy.name, "Pharmacie Test Ordonnances B");

    const image = await fetch(baseUrl + res.body.image_url);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG_1PX);
  });

  test("another phone gets 404", async () => {
    const id = await uploaded();
    assert.equal((await patientView(id, OTHER_PHONE)).status, 404);
  });

  test("a tampered image link gets 403", async () => {
    const id = await uploaded();
    const { body } = await patientView(id);
    const url = new URL(body.image_url, baseUrl);
    url.searchParams.set("expires", String(Number(url.searchParams.get("expires")) + 86_400));

    assert.equal((await fetch(url)).status, 403);
  });
});

describe("the pharmacist's inbox", () => {
  test("shows open prescriptions of its own wilaya, without the patient's contact", async () => {
    const algiers = await uploaded();
    const oran = await uploaded({ wilaya: "Oran" });
    const closed = await uploaded();
    await api("PATCH", `/prescriptions/${closed}`, { phone: PHONE, status: "closed" });

    const res = await api("GET", `/pharmacies/${fx.A}/prescriptions`);
    const ids = res.body.map((rx: { id: string }) => rx.id);
    assert.ok(ids.includes(algiers));
    assert.ok(!ids.includes(oran), "another wilaya");
    assert.ok(!ids.includes(closed), "closed");

    const rx = res.body.find((p: { id: string }) => p.id === algiers);
    assert.equal(rx.patient_notes, "Augmentin 1g, 2 boîtes");
    assert.ok(rx.image_url.startsWith("/files/prescriptions/"));
    assert.equal(JSON.stringify(rx).includes(PHONE_STORED), false, "no phone");
    assert.equal(rx.patient_id, undefined);
  });

  test("the wilaya match ignores upper/lower case", async () => {
    const id = await uploaded({ wilaya: "ALGER" });
    const res = await api("GET", `/pharmacies/${fx.B}/prescriptions`);
    assert.ok(res.body.some((rx: { id: string }) => rx.id === id));
  });

  test("tells the pharmacy which ones it has already answered", async () => {
    const id = await uploaded();
    await answer(id, "A");

    const forA = (await api("GET", `/pharmacies/${fx.A}/prescriptions`)).body.find((rx: { id: string }) => rx.id === id);
    const forB = (await api("GET", `/pharmacies/${fx.B}/prescriptions`)).body.find((rx: { id: string }) => rx.id === id);
    assert.equal(forA.answered_by_us, true);
    assert.equal(forB.answered_by_us, false);
    assert.equal(forB.responses_count, 1);
  });
});

describe("the pharmacist answers", () => {
  test("201, and the prescription becomes 'answered'", async () => {
    const id = await uploaded();
    const res = await answer(id, "A", { availability_status: "unavailable", referred_pharmacy_id: fx.B });

    assert.equal(res.status, 201);
    assert.equal(res.body.referred_pharmacy_id, fx.B);
    const { rows } = await pool.query("SELECT status FROM prescriptions WHERE id = $1", [id]);
    assert.equal(rows[0].status, "answered");
  });

  test("several pharmacies can answer, each one once", async () => {
    const id = await uploaded();
    assert.equal((await answer(id, "A")).status, 201);
    assert.equal((await answer(id, "B")).status, 201);

    const again = await answer(id, "A", { availability_status: "partial" });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "already_answered");
  });

  test("two answers from the same pharmacy at the same moment: one gets in", async () => {
    const id = await uploaded();
    const results = (await Promise.all([answer(id, "A"), answer(id, "A")])).map((r) => r.status).sort();
    assert.deepEqual(results, [201, 409]);
  });

  test("a pharmacy in another wilaya can't answer", async () => {
    const id = await uploaded();
    const res = await answer(id, "C");
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "forbidden");
  });

  test("only the pharmacy's own pharmacist can answer for it", async () => {
    const id = await uploaded();
    const res = await api("POST", `/prescriptions/${id}/responses`, {
      pharmacy_id: fx.A,
      pharmacist_id: fx.owners[1],
      availability_status: "available",
    });
    assert.equal(res.status, 403);
  });

  test("referral rules: not to yourself, not when you have everything, not to a pharmacy that doesn't exist", async () => {
    const id = await uploaded();
    assert.equal((await answer(id, "A", { availability_status: "unavailable", referred_pharmacy_id: fx.A })).status, 400);
    assert.equal((await answer(id, "A", { availability_status: "available", referred_pharmacy_id: fx.B })).status, 400);
    assert.equal((await answer(id, "A", { availability_status: "unavailable", referred_pharmacy_id: randomUUID() })).status, 404);
    assert.equal((await answer(id, "A", { availability_status: "unavailable" })).status, 201, "none of the above was saved");
  });

  test("a closed prescription can't be answered", async () => {
    const id = await uploaded();
    await api("PATCH", `/prescriptions/${id}`, { phone: PHONE, status: "closed" });

    const res = await answer(id, "A");
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "illegal_transition");
  });

  test("an unknown prescription is 404", async () => {
    assert.equal((await answer(randomUUID(), "A")).status, 404);
  });
});

describe("the patient closes it", () => {
  test("closed, closing twice is fine, and another phone can't", async () => {
    const id = await uploaded();
    assert.equal((await api("PATCH", `/prescriptions/${id}`, { phone: OTHER_PHONE, status: "closed" })).status, 404);

    const first = await api("PATCH", `/prescriptions/${id}`, { phone: PHONE, status: "closed" });
    const second = await api("PATCH", `/prescriptions/${id}`, { phone: PHONE, status: "closed" });
    assert.equal(first.body.status, "closed");
    assert.equal(second.status, 200);
  });
});
