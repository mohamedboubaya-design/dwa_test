/**
 * Shared by the pharmacist account and stock tests.
 *
 * The test database is shared by the team and test files run in parallel, so
 * every account a file creates has an email ending in `-<tag>@auth-test.dwa.test`,
 * where the tag is unique to that file and run. cleanup() deletes only those.
 */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { createApp } from "../src/app";
import { SESSION_COOKIE } from "../src/auth/session";
import type { ImageStore, StoredType } from "../src/storage/images";

export const PASSWORD = "a-long-password";
const DOMAIN = "auth-test.dwa.test";

/** A data URL like the one the browser makes from a file. */
export const dataUrl = (type: string, content: string | Buffer) =>
  `data:${type};base64,${Buffer.from(content).toString("base64")}`;

/** A tiny but real PDF, as the licence document. */
export const LICENCE_PDF = dataUrl("application/pdf", "%PDF-1.4\n% DWA test licence\n%%EOF\n");

export interface ApiResponse {
  status: number;
  // Response bodies are JSON checked field by field in each test, so `any` is fine here.
  body: any;
  /** "dwa_session=…" when the response set a session cookie, ready to send back. */
  cookie: string | null;
  /** The raw Set-Cookie header for the session cookie, to check its attributes. */
  setCookie: string | undefined;
}

export interface TestServer {
  api(method: string, path: string, options?: { body?: unknown; cookie?: string | null }): Promise<ApiResponse>;
  close(): Promise<void>;
}

/** An ImageStore kept in a Map, so a test can see what was stored without touching disk or Supabase. */
export function memoryStore(): ImageStore & { files: Map<string, { bytes: Buffer; type: StoredType }> } {
  const files = new Map<string, { bytes: Buffer; type: StoredType }>();
  return {
    files,
    async put(key, bytes, type) {
      files.set(key, { bytes, type });
    },
    async signedUrl(key) {
      return `memory://${key}`;
    },
    async remove(key) {
      files.delete(key);
    },
  };
}

/**
 * Starts the API on a free port. Licence documents go to the given store,
 * in memory by default, so tests never upload to the real bucket.
 */
export async function startServer(pool: Pool, licenceStore: ImageStore = memoryStore()): Promise<TestServer> {
  const server = createApp(pool, { licenceStore }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    async api(method, path, { body, cookie } = {}) {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["content-type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const res = await fetch(baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      const setCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
      const cleared = setCookie !== undefined && /Expires=Thu, 01 Jan 1970/i.test(setCookie);
      const text = await res.text();
      return {
        status: res.status,
        body: text ? JSON.parse(text) : null,
        cookie: setCookie && !cleared ? setCookie.split(";")[0] : null,
        setCookie,
      };
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function testAccounts(file: string) {
  const tag = `${file}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let count = 0;

  function email(name: string): string {
    return `${name}-${tag}@${DOMAIN}`;
  }

  return {
    tag,
    email,

    /** A valid POST /auth/sign-up body with a fresh email and licence number. */
    signUpBody(overrides: Record<string, unknown> = {}) {
      count += 1;
      return {
        full_name: "Test Pharmacist",
        email: email(`pharmacist${count}`),
        phone: "0550 12 34 56",
        password: PASSWORD,
        license_number: `TEST-${tag}-${count}`,
        license_file: LICENCE_PDF,
        pharmacy: {
          name: "Pharmacie Test",
          wilaya: "Alger",
          commune: "Hydra",
          address: "1 Rue Test",
          phone: "+213 23 70 38 91",
          location: { lat: 36.74, lng: 3.03 },
          opening_hours: { mon_fri: "08:00-20:00", sat: "08:00-18:00", sun: "closed" },
        },
        ...overrides,
      };
    },

    /** Deletes this file's accounts and everything hanging off them, children first. */
    async cleanup(pool: Pool): Promise<void> {
      const pattern = `%-${tag}@${DOMAIN}`;
      const users = "SELECT id FROM users WHERE email LIKE $1";
      const pharmacies = `SELECT id FROM pharmacies WHERE owner_id IN (${users})`;
      await pool.query(`DELETE FROM reservations WHERE pharmacy_id IN (${pharmacies}) OR patient_id IN (${users})`, [pattern]);
      await pool.query(`DELETE FROM pharmacy_stock WHERE pharmacy_id IN (${pharmacies})`, [pattern]);
      await pool.query(`DELETE FROM pharmacies WHERE owner_id IN (${users})`, [pattern]);
      // pharmacist_verifications go with their user (ON DELETE CASCADE).
      await pool.query("DELETE FROM users WHERE email LIKE $1", [pattern]);
    },
  };
}
