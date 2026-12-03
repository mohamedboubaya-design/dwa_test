/**
 * Integration tests for patient search (GET /search, POST /search/log),
 * generic equivalents fallback, CORS preflight, and pharmacist demand
 * analytics (GET /analytics/demand*).
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { createApp } from "../src/app";
import { createPool } from "../src/db";
import { memoryStore, startServer, testAccounts, type TestServer } from "./helpers";

const pool = createPool();
const accounts = testAccounts("search");
let server: TestServer;

const fx = {
  cookie: "",
  pharmacyId: "",
  primaryMedId: "",
  primaryMedName: `BRANDALPHA${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
  equivMedId: "",
  equivMedName: `GENOMEGA${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
  unmetMedId: "",
  unmetMedName: `UNMETBETA${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
  beforeMaxLogId: 0,
};

before(async () => {
  const maxRes = await pool.query<{ max_id: string }>("SELECT COALESCE(MAX(id), 0) AS max_id FROM search_logs");
  fx.beforeMaxLogId = Number(maxRes.rows[0].max_id);

  server = await startServer(pool);

  // Create a pharmacist + pharmacy in Alger
  const signup = await server.api("POST", "/auth/sign-up", {
    body: accounts.signUpBody({
      pharmacy: {
        name: "Pharmacie Search Test",
        wilaya: "Alger",
        commune: "Hydra",
        address: "10 Rue Search Test",
        phone: "+213 23 70 38 92",
        location: { lat: 36.745, lng: 3.045 },
        opening_hours: { mon_fri: "08:00-20:00", sat: "08:00-18:00", sun: "closed" },
      },
    }),
  });
  assert.equal(signup.status, 201);
  fx.cookie = signup.cookie ?? "";
  fx.pharmacyId = signup.body.pharmacies[0].id;

  // Insert temporary medicines for equivalents fallback and unmet demand tests
  const rnd = () => `6138${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
  const m1 = await pool.query<{ id: string }>(
    `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
     VALUES ($1, 'TEST_DCI_EQUIV', '500mg', 'Comprime', $2) RETURNING id`,
    [fx.primaryMedName, rnd()],
  );
  fx.primaryMedId = m1.rows[0].id;

  const m2 = await pool.query<{ id: string }>(
    `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
     VALUES ($1, 'TEST_DCI_EQUIV', '500mg', 'Comprime', $2) RETURNING id`,
    [fx.equivMedName, rnd()],
  );
  fx.equivMedId = m2.rows[0].id;

  const m3 = await pool.query<{ id: string }>(
    `INSERT INTO medicines (commercial_name, generic_dci_name, strength, dosage_form, barcode_ean)
     VALUES ($1, 'TEST_DCI_UNMET', '100mg', 'Gelule', $2) RETURNING id`,
    [fx.unmetMedName, rnd()],
  );
  fx.unmetMedId = m3.rows[0].id;

  // Link primary -> equiv as exact_generic
  await pool.query(
    `INSERT INTO medicine_equivalents (medicine_id, equivalent_id, equivalence_type)
     VALUES ($1, $2, 'exact_generic')`,
    [fx.primaryMedId, fx.equivMedId],
  );

  // Put equiv in stock (primary stays completely out of stock / unstocked)
  await pool.query(
    `INSERT INTO pharmacy_stock (pharmacy_id, medicine_id, batch_barcode, expiry_date, total_quantity, price_dzd, low_stock_threshold)
     VALUES ($1, $2, 'LOT-EQ-1', CURRENT_DATE + 180, 12, 320, 3)`,
    [fx.pharmacyId, fx.equivMedId],
  );
});

after(async () => {
  await server?.close();
  await pool.query("DELETE FROM search_logs WHERE id > $1", [fx.beforeMaxLogId]);
  const medIds = [fx.primaryMedId, fx.equivMedId, fx.unmetMedId].filter(Boolean);
  if (medIds.length > 0) {
    await pool.query("DELETE FROM medicine_equivalents WHERE medicine_id = ANY($1) OR equivalent_id = ANY($1)", [medIds]);
  }
  await accounts.cleanup(pool);
  if (medIds.length > 0) {
    await pool.query("DELETE FROM medicines WHERE id = ANY($1)", [medIds]);
  }
  await pool.end();
});

describe("GET /search & POST /search/log", () => {
  test("GET /search?q=Doliprane&lat=36.75&lng=3.05 returns 200 and logs into search_logs", async () => {
    const beforeLog = await pool.query<{ max_id: string }>("SELECT COALESCE(MAX(id), 0) AS max_id FROM search_logs");
    const minId = Number(beforeLog.rows[0].max_id);

    const res = await server.api("GET", "/search?q=Doliprane&lat=36.75&lng=3.05");
    assert.equal(res.status, 200);
    assert.equal(res.body.query, "Doliprane");
    assert.ok(Array.isArray(res.body.matched_medicines));
    assert.ok(res.body.matched_medicines.length >= 1);
    assert.equal(typeof res.body.used_equivalents, "boolean");
    assert.ok(Array.isArray(res.body.results));
    assert.equal(res.body.total_count, res.body.results.length);

    if (res.body.results.length > 0) {
      const first = res.body.results[0];
      assert.equal(typeof first.medicine_id, "string");
      assert.equal(typeof first.pharmacy_id, "string");
      assert.equal(typeof first.distance_meters, "number");
      assert.ok(first.distance_meters <= 50_000);
    }

    const logRes = await pool.query<{ id: string; raw_query: string }>(
      "SELECT id, raw_query FROM search_logs WHERE id > $1 AND raw_query = 'Doliprane' ORDER BY id DESC LIMIT 1",
      [minId],
    );
    assert.equal(logRes.rows.length, 1);
    assert.equal(logRes.rows[0].raw_query, "Doliprane");
  });

  test("GET /search?q=Paracetamol&on_duty=true returns 200 without errors", async () => {
    const res = await server.api("GET", "/search?q=Paracetamol&on_duty=true");
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.results));
    for (const r of res.body.results) {
      assert.equal(r.is_on_duty_now, true);
    }
  });

  test("generic equivalent fallback returns used_equivalents=true when primary has no stock", async () => {
    const res = await server.api("GET", `/search?q=${encodeURIComponent(fx.primaryMedName)}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.used_equivalents, true);
    assert.ok(res.body.results.length >= 1);
    const hit = res.body.results.find((r: any) => r.pharmacy_id === fx.pharmacyId);
    assert.ok(hit, "expected test pharmacy stocking equivalent medicine");
    assert.equal(hit.medicine_id, fx.equivMedId);
    assert.equal(hit.is_equivalent, true);
    assert.equal(hit.equivalent_to_medicine_id, fx.primaryMedId);
    assert.equal(hit.total_available, 12);
  });

  test("POST /search/log validates payload and writes to search_logs", async () => {
    const bad = await server.api("GET", "/search?q=Doliprane&lat=36.75");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "validation_failed");

    const logRes = await server.api("POST", "/search/log", {
      body: {
        raw_query: fx.unmetMedName,
        wilaya: "Alger",
        medicine_id: fx.unmetMedId,
        lat: 36.75,
        lng: 3.05,
        results_count: 0,
        found_in_stock: false,
      },
    });
    assert.equal(logRes.status, 201);
    assert.equal(typeof logRes.body.id, "number");
    assert.ok(logRes.body.searched_at);
  });
});

describe("GET /analytics/demand & CORS", () => {
  test("GET /analytics/demand returns 401 when signed out and 200 when signed in as pharmacist", async () => {
    const anonDemand = await server.api("GET", "/analytics/demand");
    assert.equal(anonDemand.status, 401);
    assert.equal(anonDemand.body.error, "unauthorized");

    const anonSummary = await server.api("GET", "/analytics/demand/summary");
    assert.equal(anonSummary.status, 401);

    const anonTrends = await server.api("GET", "/analytics/demand/trends");
    assert.equal(anonTrends.status, 401);

    // Ensure an unmet search row exists in Alger
    await server.api("GET", `/search?q=${encodeURIComponent(fx.unmetMedName)}&wilaya=Alger`);

    const demand = await server.api("GET", `/analytics/demand?wilaya=Alger&medicine_id=${fx.unmetMedId}`, {
      cookie: fx.cookie,
    });
    assert.equal(demand.status, 200);
    assert.ok(Array.isArray(demand.body));
    assert.ok(demand.body.length >= 1);
    assert.equal(demand.body[0].medicine_id, fx.unmetMedId);
    assert.ok(demand.body[0].search_count >= 1);

    const summary = await server.api("GET", "/analytics/demand/summary", { cookie: fx.cookie });
    assert.equal(summary.status, 200);
    assert.ok(Array.isArray(summary.body));
    assert.ok(summary.body.some((w: any) => w.wilaya === "Alger"));

    const trends = await server.api("GET", "/analytics/demand/trends?days=30&wilaya=Alger", { cookie: fx.cookie });
    assert.equal(trends.status, 200);
    assert.ok(Array.isArray(trends.body));
    assert.ok(trends.body.length >= 1);
  });

  test("CORS headers and OPTIONS preflight respond cleanly", async () => {
    const app = createApp(pool, { licenceStore: memoryStore(), frontendUrl: "http://localhost:3000" });
    const rawServer = app.listen(0, "127.0.0.1");
    await once(rawServer, "listening");
    const url = `http://127.0.0.1:${(rawServer.address() as AddressInfo).port}`;
    try {
      const preflight = await fetch(`${url}/search`, {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:3000" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:3000");
      assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
      assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /GET,POST,PATCH,DELETE,OPTIONS/);
    } finally {
      rawServer.closeAllConnections();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });
});
