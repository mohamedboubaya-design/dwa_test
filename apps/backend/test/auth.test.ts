/**
 * Integration tests for pharmacist sign-up, sign-in and the session cookie.
 * Like the reservation tests, they need DATABASE_URL to point at a database
 * with the migrations applied. Every account they create is removed at the end.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { hashPassword } from "../src/auth/password";
import { createPool } from "../src/db";
import { ApiError } from "../src/errors";
import { dataUrl, memoryStore, PASSWORD, startServer, testAccounts, type TestServer } from "./helpers";

const pool = createPool();
const accounts = testAccounts("auth");
const licences = memoryStore();
let server: TestServer;

const signUp = (body: unknown) => server.api("POST", "/auth/sign-up", { body });
const signIn = (email: string, password: string) => server.api("POST", "/auth/sign-in", { body: { email, password } });
const me = (cookie: string | null) => server.api("GET", "/auth/me", { cookie });

before(async () => {
  server = await startServer(pool, licences);
});

after(async () => {
  await server?.close();
  await accounts.cleanup(pool);
  await pool.end();
});

describe("POST /auth/sign-up", () => {
  test("creates the account, its licence check and its pharmacy, and signs in", async () => {
    const body = accounts.signUpBody();
    const res = await signUp({ ...body, email: body.email.toUpperCase() });

    assert.equal(res.status, 201);
    assert.ok(res.cookie, "sets the session cookie");
    assert.match(res.setCookie ?? "", /HttpOnly/i);
    assert.match(res.setCookie ?? "", /SameSite=Lax/i);

    assert.equal(res.body.user.email, body.email, "email stored in lowercase");
    assert.equal(res.body.user.role, "pharmacist");
    assert.equal(res.body.user.phone, "+213550123456");
    assert.equal("password_hash" in res.body.user, false);
    assert.equal(res.body.verification.status, "pending");
    assert.equal(res.body.verification.license_number, body.license_number);

    assert.equal(res.body.pharmacies.length, 1);
    const [pharmacy] = res.body.pharmacies;
    assert.equal(pharmacy.owner_id, res.body.user.id);
    assert.equal(pharmacy.name, "Pharmacie Test");
    assert.deepEqual(pharmacy.location, { lat: 36.74, lng: 3.03 });
    assert.deepEqual(pharmacy.opening_hours, { mon_fri: "08:00-20:00", sat: "08:00-18:00", sun: "closed" });

    const { rows } = await pool.query("SELECT password_hash, law_18_07_consent_at FROM users WHERE id = $1", [res.body.user.id]);
    assert.match(rows[0].password_hash, /^scrypt\$/);
    assert.ok(!rows[0].password_hash.includes(PASSWORD), "the password itself is never stored");
    assert.ok(rows[0].law_18_07_consent_at, "consent time recorded");
  });

  test("stores the licence document and records where it is", async () => {
    const res = await signUp(accounts.signUpBody());
    const { rows } = await pool.query("SELECT document_storage_path FROM pharmacist_verifications WHERE user_id = $1", [res.body.user.id]);
    const path = rows[0].document_storage_path;

    assert.equal(path, `licences/${res.body.user.id}/licence.pdf`);
    assert.equal(licences.files.get(path)?.type, "application/pdf");
  });

  test("a photo of the licence is accepted too", async () => {
    const jpeg = dataUrl("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]));
    const res = await signUp(accounts.signUpBody({ license_file: jpeg }));

    assert.equal(res.status, 201);
    assert.equal(licences.files.get(`licences/${res.body.user.id}/licence.jpg`)?.type, "image/jpeg");
  });

  test("refuses a missing, fake or too big licence document", async () => {
    const base = accounts.signUpBody();
    const cases = {
      missing: undefined,
      "not a data URL": "licence.pdf",
      "text pretending to be a PDF": dataUrl("application/pdf", "just some text"),
      "over 5 MB": dataUrl("application/pdf", Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(5 * 1024 * 1024)])),
    };
    for (const [name, license_file] of Object.entries(cases)) {
      const res = await signUp({ ...base, license_file });
      assert.equal(res.status, 400, name);
      assert.equal(res.body.error, "validation_failed", name);
    }
    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE email = $1", [base.email]);
    assert.equal(rowCount, 0);
  });

  test("a body over 8 MB is refused before it is read", async () => {
    const res = await signUp({ ...accounts.signUpBody(), license_file: "x".repeat(9 * 1024 * 1024) });
    assert.equal(res.status, 413);
    assert.equal(res.body.error, "too_large");
  });

  test("if the document can't be stored, no account is created", async () => {
    const broken = await startServer(pool, {
      ...memoryStore(),
      put: async () => {
        throw new ApiError(502, "storage_error", "Storage could not be reached");
      },
    });
    try {
      const body = accounts.signUpBody();
      const res = await broken.api("POST", "/auth/sign-up", { body });

      assert.equal(res.status, 502);
      assert.equal(res.body.error, "storage_error");
      const { rowCount } = await pool.query("SELECT 1 FROM users WHERE email = $1", [body.email]);
      assert.equal(rowCount, 0);
    } finally {
      await broken.close();
    }
  });

  test("an email can only be used once, whatever its case", async () => {
    const first = accounts.signUpBody();
    assert.equal((await signUp(first)).status, 201);

    const again = await signUp({ ...accounts.signUpBody(), email: first.email.toUpperCase() });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "email_taken");
  });

  test("a licence number can only be registered once, and nothing is left half-made", async () => {
    const first = accounts.signUpBody();
    assert.equal((await signUp(first)).status, 201);

    const filesBefore = licences.files.size;
    const second = accounts.signUpBody({ license_number: first.license_number });
    const res = await signUp(second);
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "unique_violation");

    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE email = $1", [second.email]);
    assert.equal(rowCount, 0, "the user row was rolled back with the rest");
    assert.equal(licences.files.size, filesBefore, "no document left behind");
  });

  test("refuses invalid sign-ups", async () => {
    const base = accounts.signUpBody();
    const cases = [
      { password: "short" },
      { email: "not-an-email" },
      { phone: "0212345678" }, // the pharmacist's own phone must be a mobile
      { license_number: "x" },
      { pharmacy: { ...base.pharmacy, name: "" } },
      { pharmacy: { ...base.pharmacy, opening_hours: { mon_fri: "8h-20h" } } },
      { pharmacy: { ...base.pharmacy, opening_hours: { monday: "08:00-20:00" } } },
      { pharmacy: { ...base.pharmacy, location: { lat: 136, lng: 3 } } },
    ];
    for (const overrides of cases) {
      const res = await signUp({ ...base, ...overrides });
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.body.error, "validation_failed");
    }
  });
});

describe("POST /auth/sign-in", () => {
  const account = accounts.signUpBody();

  before(async () => {
    assert.equal((await signUp(account)).status, 201);
  });

  test("signs in with the right password, whatever the email's case", async () => {
    const res = await signIn(` ${account.email.toUpperCase()} `, PASSWORD);

    assert.equal(res.status, 200);
    assert.ok(res.cookie);
    assert.equal(res.body.user.email, account.email);
    assert.equal(res.body.pharmacies.length, 1);
  });

  test("a wrong password and an unknown email get the same answer", async () => {
    const wrongPassword = await signIn(account.email, "not-the-password");
    const unknownEmail = await signIn(accounts.email("nobody"), PASSWORD);

    for (const res of [wrongPassword, unknownEmail]) {
      assert.equal(res.status, 401);
      assert.equal(res.body.error, "invalid_credentials");
      assert.equal(res.cookie, null);
    }
    assert.equal(wrongPassword.body.message, unknownEmail.body.message);
  });

  test("patients can't sign in, even with a password", async () => {
    const email = accounts.email("patient");
    await pool.query(
      "INSERT INTO users (email, password_hash, role, full_name) VALUES ($1, $2, 'patient', 'Test Patient')",
      [email, await hashPassword(PASSWORD)],
    );

    const res = await signIn(email, PASSWORD);
    assert.equal(res.status, 401);
    assert.equal(res.body.error, "invalid_credentials");
  });
});

describe("the session cookie", () => {
  test("GET /auth/me returns the account behind the cookie", async () => {
    const { body, cookie } = await signUp(accounts.signUpBody());
    const res = await me(cookie);

    assert.equal(res.status, 200);
    assert.equal(res.body.user.id, body.user.id);
    assert.equal(res.body.pharmacies[0].id, body.pharmacies[0].id);
  });

  test("requests without a valid cookie are refused", async () => {
    const { cookie } = await signUp(accounts.signUpBody());
    const [name, token] = (cookie ?? "").split("=");
    const [header, payload, signature] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const otherUser = Buffer.from(JSON.stringify({ ...claims, sub: "00000000-0000-4000-8000-000000000000" })).toString("base64url");

    for (const bad of [null, "dwa_session=not-a-token", `${name}=${header}.${otherUser}.${signature}`]) {
      const res = await me(bad);
      assert.equal(res.status, 401, String(bad));
      assert.equal(res.body.error, "unauthorized");
    }
  });

  test("signing out clears the cookie", async () => {
    const res = await server.api("POST", "/auth/sign-out");

    assert.equal(res.status, 204);
    assert.match(res.setCookie ?? "", /^dwa_session=;/);
    assert.match(res.setCookie ?? "", /Expires=Thu, 01 Jan 1970/i);
  });

  test("a deleted account's cookie stops working", async () => {
    const { body, cookie } = await signUp(accounts.signUpBody());
    await pool.query("DELETE FROM pharmacies WHERE owner_id = $1", [body.user.id]);
    await pool.query("DELETE FROM users WHERE id = $1", [body.user.id]);

    assert.equal((await me(cookie)).status, 401);
  });
});
