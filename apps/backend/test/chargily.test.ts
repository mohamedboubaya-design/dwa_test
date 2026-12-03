// Unit tests for chargily.ts. No database and no network: fetch is replaced.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import { ApiError } from "../src/errors";
import { ChargilyProvider, DemoProvider, isValidSignature, providerFromEnv } from "../src/payments/chargily";

const KEY = "test_sk_unit";
const sign = (body: string, key = KEY) => createHmac("sha256", key).update(body).digest("hex");

const request = {
  amount: 100,
  description: "deposit",
  successUrl: "http://front.test/ok",
  failureUrl: "http://front.test/ko",
  metadata: { purpose: "reservation_deposit" as const, reservation_id: "r1", payment_id: "p1" },
};

describe("isValidSignature", () => {
  const body = '{"type":"checkout.paid","data":{"id":"chk_1"}}';

  test("accepts the signature Chargily would send", () => {
    assert.equal(isValidSignature(Buffer.from(body), sign(body), KEY), true);
  });

  test("refuses a body changed by one character", () => {
    const changed = body.replace("chk_1", "chk_2");
    assert.equal(isValidSignature(Buffer.from(changed), sign(body), KEY), false);
  });

  test("refuses a signature made with another key", () => {
    assert.equal(isValidSignature(Buffer.from(body), sign(body, "other_key"), KEY), false);
  });

  test("refuses a missing, empty or garbage signature without throwing", () => {
    for (const bad of [undefined, "", "abc", "zz".repeat(32), sign(body).slice(0, 63)]) {
      assert.equal(isValidSignature(Buffer.from(body), bad, KEY), false, String(bad));
    }
  });

  test("the same JSON with different spacing is a different body", () => {
    // why the webhook must check the raw bytes, not re-serialised JSON
    const spaced = JSON.stringify(JSON.parse(body), null, 1);
    assert.equal(isValidSignature(Buffer.from(spaced), sign(body), KEY), false);
  });
});

describe("providerFromEnv", () => {
  test("no key means the demo page, never real money", () => {
    assert.equal(providerFromEnv("http://front.test", {}).mode, "demo");
  });

  test("a key without CHARGILY_MODE uses Chargily's test environment", () => {
    assert.equal(providerFromEnv("http://front.test", { CHARGILY_SECRET_KEY: KEY }).mode, "test");
  });

  test("live only when asked for explicitly", () => {
    assert.equal(providerFromEnv("http://front.test", { CHARGILY_SECRET_KEY: KEY, CHARGILY_MODE: "live" }).mode, "live");
    assert.equal(providerFromEnv("http://front.test", { CHARGILY_SECRET_KEY: KEY, CHARGILY_MODE: "LIVE" }).mode, "test");
  });
});

describe("DemoProvider", () => {
  test("points to the frontend test page with the ids it needs", async () => {
    const checkout = await new DemoProvider("http://front.test").createCheckout(request);
    const url = new URL(checkout.checkoutUrl);

    assert.equal(url.origin + url.pathname, "http://front.test/pay/demo");
    assert.equal(url.searchParams.get("reservation_id"), "r1");
    assert.equal(url.searchParams.get("payment_id"), "p1");
    assert.match(checkout.id, /^demo_/);
  });
});

describe("ChargilyProvider", () => {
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

  test("creates a checkout on the test API with the server's amount", async () => {
    const calls = fakeFetch(() => Response.json({ id: "chk_9", checkout_url: "https://pay.chargily.net/x" }));
    const checkout = await new ChargilyProvider(KEY, false).createCheckout(request);

    assert.deepEqual(checkout, { id: "chk_9", checkoutUrl: "https://pay.chargily.net/x" });
    assert.equal(calls[0].url, "https://pay.chargily.net/test/api/v2/checkouts");
    assert.equal(calls[0].init.method, "POST");
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
    const sent = JSON.parse(String(calls[0].init.body));
    assert.equal(sent.amount, 100);
    assert.equal(sent.currency, "dzd");
    assert.equal(sent.success_url, "http://front.test/ok");
    assert.deepEqual(sent.metadata, request.metadata);
  });

  test("live keys go to the live API", async () => {
    const calls = fakeFetch(() => Response.json({ id: "chk_9", checkout_url: "https://pay.chargily.net/x" }));
    await new ChargilyProvider(KEY, true).getCheckout("chk_9");
    assert.equal(calls[0].url, "https://pay.chargily.net/api/v2/checkouts/chk_9");
    assert.equal(calls[0].init.method, "GET");
  });

  for (const [name, respond] of [
    ["Chargily unreachable", () => Promise.reject(new TypeError("fetch failed"))],
    ["Chargily answers 401", () => Response.json({ message: "Unauthenticated" }, { status: 401 })],
    ["Chargily answers without a checkout url", () => Response.json({ id: "chk_9" })],
    ["Chargily answers with something that isn't JSON", () => new Response("<html>oops</html>")],
  ] as const) {
    test(`${name} → 502 payment_provider_error`, async () => {
      fakeFetch(respond);
      await assert.rejects(new ChargilyProvider(KEY, false).createCheckout(request), (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "payment_provider_error");
        return true;
      });
    });
  }

  test("Chargily's error text is not passed on", async () => {
    fakeFetch(() => Response.json({ message: "card 4111 1111 declined for amina@x.dz" }, { status: 422 }));
    await assert.rejects(new ChargilyProvider(KEY, false).createCheckout(request), (err: Error) => {
      assert.doesNotMatch(err.message, /4111|amina/);
      return true;
    });
  });
});
