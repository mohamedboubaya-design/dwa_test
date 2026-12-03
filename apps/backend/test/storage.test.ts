// Unit tests for storage/images.ts: no database, no network.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { ApiError } from "../src/errors";
import { decodeImage, LocalImageStore, sniffImage, SupabaseImageStore } from "../src/storage/images";
import type { Pool } from "pg";
import { PrescriptionService } from "../src/prescriptions/prescriptions.service";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(20)]);
const dataUrl = (bytes: Buffer, label = "image/jpeg") => `data:${label};base64,${bytes.toString("base64")}`;

describe("what kind of file is it", () => {
  test("recognises JPEG, PNG and WebP from their first bytes", () => {
    assert.equal(sniffImage(JPEG), "image/jpeg");
    assert.equal(sniffImage(PNG_1PX), "image/png");
    assert.equal(sniffImage(WEBP), "image/webp");
  });

  test("anything else is refused, whatever the label says", () => {
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    const gif = Buffer.from("GIF89a....");
    for (const bytes of [html, gif, Buffer.alloc(0)]) {
      assert.throws(() => decodeImage(dataUrl(bytes, "image/jpeg")), (e: ApiError) => e.status === 400);
    }
  });

  test("the real type wins over the label", () => {
    assert.equal(decodeImage(dataUrl(PNG_1PX, "image/jpeg")).type, "image/png");
  });

  test("more than 5 MB is refused with 413", () => {
    const big = Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]);
    assert.throws(() => decodeImage(dataUrl(big)), (e: ApiError) => e.status === 413 && e.code === "too_large");
  });

  test("not a data URL at all", () => {
    assert.throws(() => decodeImage("https://example.com/x.jpg"), (e: ApiError) => e.status === 400);
  });
});

describe("LocalImageStore", () => {
  let dir: string;
  let store: LocalImageStore;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dwa-images-"));
    store = new LocalImageStore(dir, "test-secret");
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const parse = (url: string) => {
    const u = new URL(url, "http://x");
    return { key: u.pathname.replace("/files/", ""), expires: Number(u.searchParams.get("expires")), sig: u.searchParams.get("sig")! };
  };

  test("a fresh signed link gives the file back", async () => {
    await store.put("prescriptions/a.png", PNG_1PX);
    const { key, expires, sig } = parse(await store.signedUrl("prescriptions/a.png", 60));
    assert.deepEqual(await store.read(key, expires, sig), PNG_1PX);
  });

  test("an expired link gives nothing", async () => {
    await store.put("prescriptions/b.png", PNG_1PX);
    const { key, expires, sig } = parse(await store.signedUrl("prescriptions/b.png", -1));
    assert.equal(await store.read(key, expires, sig), null);
  });

  test("changing the expiry or the file name breaks the signature", async () => {
    await store.put("prescriptions/c.png", PNG_1PX);
    await store.put("prescriptions/d.png", PNG_1PX);
    const { key, expires, sig } = parse(await store.signedUrl("prescriptions/c.png", 60));
    assert.equal(await store.read(key, expires + 3600, sig), null, "longer expiry");
    assert.equal(await store.read("prescriptions/d.png", expires, sig), null, "other file");
  });

  test("a key can't climb out of the folder", async () => {
    await assert.rejects(store.put("../../etc/x", PNG_1PX));
  });
});

describe("SupabaseImageStore", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  function fakeFetch(respond: () => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return respond();
    }) as typeof fetch;
    return calls;
  }
  const store = new SupabaseImageStore("https://proj.supabase.co", "service-key", "prescriptions");

  test("upload goes to the private bucket with the service key", async () => {
    const calls = fakeFetch(() => Response.json({ Key: "x" }));
    await store.put("prescriptions/a.jpg", JPEG, "image/jpeg");

    assert.equal(calls[0].url, "https://proj.supabase.co/storage/v1/object/prescriptions/prescriptions/a.jpg");
    assert.equal(calls[0].init.method, "POST");
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer service-key");
    assert.equal(headers["Content-Type"], "image/jpeg");
  });

  test("a signed link asks for a short expiry and comes back absolute", async () => {
    const calls = fakeFetch(() => Response.json({ signedURL: "/object/sign/prescriptions/prescriptions/a.jpg?token=abc" }));
    const url = await store.signedUrl("prescriptions/a.jpg", 300);

    assert.equal(url, "https://proj.supabase.co/storage/v1/object/sign/prescriptions/prescriptions/a.jpg?token=abc");
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { expiresIn: 300 });
  });

  test("storage down or refusing → 502", async () => {
    for (const respond of [() => Promise.reject(new TypeError("fetch failed")), () => new Response("no", { status: 403 })]) {
      fakeFetch(respond);
      await assert.rejects(store.put("prescriptions/a.jpg", JPEG, "image/jpeg"), (e: ApiError) => e.status === 502);
    }
  });
});

describe("saving a prescription fails halfway", () => {
  test("the image already uploaded is deleted again", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dwa-images-"));
    try {
      // a database that accepts everything except the prescription row
      const client = {
        async query(sql: string) {
          if (sql.includes("INSERT INTO prescriptions")) throw new Error("database went away");
          if (sql.includes("users")) return { rowCount: 1, rows: [{ id: "patient" }] };
          return { rowCount: 0, rows: [] };
        },
        release() {},
      };
      const pool = { connect: async () => client } as unknown as Pool;
      const service = new PrescriptionService(pool, new LocalImageStore(dir, "s"));

      await assert.rejects(
        service.create({ phone: "+213770000000", wilaya: "Alger", image: dataUrl(JPEG) }),
        /database went away/,
      );
      assert.deepEqual(await readdir(path.join(dir, "prescriptions")), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
