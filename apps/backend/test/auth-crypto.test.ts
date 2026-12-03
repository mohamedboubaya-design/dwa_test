/**
 * Unit tests for password hashing and session tokens. No database needed:
 *   npx tsx --test test/auth-crypto.test.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hashPassword, verifyPassword } from "../src/auth/password";
import { sessionSecret, signToken, verifyToken } from "../src/auth/token";

const secret = Buffer.from("a".repeat(32));
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("passwords", () => {
  test("a hash matches its own password and nothing else", async () => {
    const hash = await hashPassword("correct horse battery");

    assert.match(hash, /^scrypt\$\d+\$\d+\$\d+\$[^$]+\$[^$]+$/);
    assert.ok(!hash.includes("correct horse battery"));
    assert.equal(await verifyPassword("correct horse battery", hash), true);
    assert.equal(await verifyPassword("correct horse batterY", hash), false);
    assert.equal(await verifyPassword("", hash), false);
  });

  test("the same password gets a different hash every time", async () => {
    assert.notEqual(await hashPassword("same password"), await hashPassword("same password"));
  });

  test("hashes that aren't ours never match", async () => {
    const notOurs = [
      "!", // guests
      "$2b$10$placeholder_pharmacist_hash", // the database seed's pharmacists
      "",
      "scrypt$32768$8$1$$",
      "scrypt$abc$8$1$c2FsdA==$aGFzaA==",
      "scrypt$99999999999$8$1$c2FsdA==$aGFzaA==",
    ];
    for (const stored of notOurs) {
      assert.equal(await verifyPassword("anything", stored), false, stored);
    }
  });
});

describe("session tokens", () => {
  test("a token gives back the user it was made for", () => {
    const claims = verifyToken(signToken("user-1", secret, 60), secret);
    assert.equal(claims?.sub, "user-1");
  });

  test("an expired token is refused", () => {
    const token = signToken("user-1", secret, 60, Date.now() - 61_000);
    assert.equal(verifyToken(token, secret), null);
  });

  test("a token signed with another secret is refused", () => {
    const token = signToken("user-1", Buffer.from("b".repeat(32)), 60);
    assert.equal(verifyToken(token, secret), null);
  });

  test("changing the user inside a token breaks it", () => {
    const [header, payload, signature] = signToken("user-1", secret, 60).split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const forged = `${header}.${b64({ ...claims, sub: "admin" })}.${signature}`;
    assert.equal(verifyToken(forged, secret), null);
  });

  test('"alg": "none" tokens are refused', () => {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "user-1", iat: now, exp: now + 60 })}.`;
    assert.equal(verifyToken(unsigned, secret), null);
  });

  test("garbage is refused", () => {
    for (const token of ["", "abc", "a.b", "a.b.c", "a.b.c.d", "...."]) {
      assert.equal(verifyToken(token, secret), null, token);
    }
  });

  test("production won't start without a long enough SESSION_SECRET", () => {
    assert.throws(() => sessionSecret({ NODE_ENV: "production" }));
    assert.throws(() => sessionSecret({ NODE_ENV: "production", SESSION_SECRET: "too-short" }));
    assert.equal(sessionSecret({ NODE_ENV: "production", SESSION_SECRET: "s".repeat(32) }).length, 32);
  });
});
