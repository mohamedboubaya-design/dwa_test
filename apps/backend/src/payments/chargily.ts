import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ApiError } from "../errors";

// Chargily gives this back to us in the webhook
export interface CheckoutMetadata {
  purpose: "reservation_deposit";
  reservation_id: string;
  payment_id: string;
}

export interface CheckoutRequest {
  amount: number; // DZD
  description: string;
  successUrl: string;
  failureUrl: string;
  metadata: CheckoutMetadata;
}

export interface Checkout {
  id: string;
  checkoutUrl: string;
}

// Chargily for real, the demo page when there's no key, a fake in the tests
export interface PaymentProvider {
  readonly mode: "live" | "test" | "demo";
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  getCheckout(id: string, request: CheckoutRequest): Promise<Checkout>;
}

// docs: https://dev.chargily.com/pay-v2/introduction
export class ChargilyProvider implements PaymentProvider {
  readonly mode: "live" | "test";
  private readonly api: string;

  constructor(
    private readonly secretKey: string,
    live: boolean,
  ) {
    this.mode = live ? "live" : "test";
    this.api = live ? "https://pay.chargily.net/api/v2" : "https://pay.chargily.net/test/api/v2";
  }

  createCheckout(request: CheckoutRequest): Promise<Checkout> {
    return this.call("POST", "/checkouts", {
      amount: request.amount,
      currency: "dzd",
      description: request.description,
      success_url: request.successUrl,
      failure_url: request.failureUrl,
      locale: "fr",
      metadata: request.metadata,
    });
  }

  getCheckout(id: string): Promise<Checkout> {
    return this.call("GET", `/checkouts/${encodeURIComponent(id)}`);
  }

  private async call(method: string, path: string, body?: unknown): Promise<Checkout> {
    let res: Response;
    try {
      res = await fetch(this.api + path, {
        method,
        headers: { Authorization: `Bearer ${this.secretKey}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(502, "payment_provider_error", "Chargily could not be reached");
    }
    // don't pass their error body on to the client
    if (!res.ok) throw new ApiError(502, "payment_provider_error", `Chargily answered ${res.status}`);

    const data = (await res.json().catch(() => ({}))) as { id?: string; checkout_url?: string };
    if (!data.id || !data.checkout_url) {
      throw new ApiError(502, "payment_provider_error", "Chargily returned no checkout");
    }
    return { id: data.id, checkoutUrl: data.checkout_url };
  }
}

// sends the patient to the frontend test page (/pay/demo), no real money
export class DemoProvider implements PaymentProvider {
  readonly mode = "demo";

  constructor(private readonly frontendUrl: string) {}

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    return this.getCheckout(`demo_${randomUUID()}`, request);
  }

  async getCheckout(id: string, request: CheckoutRequest): Promise<Checkout> {
    const url = new URL("/pay/demo", this.frontendUrl);
    url.search = new URLSearchParams({ ...request.metadata }).toString();
    return { id, checkoutUrl: url.toString() };
  }
}

export function providerFromEnv(frontendUrl: string, env = process.env): PaymentProvider {
  const secret = env.CHARGILY_SECRET_KEY;
  if (!secret) return new DemoProvider(frontendUrl);
  return new ChargilyProvider(secret, env.CHARGILY_MODE === "live");
}

// Chargily signs the raw body with HMAC-SHA256 and our secret key.
// timingSafeEqual instead of === so the time taken doesn't leak anything.
export function isValidSignature(rawBody: Buffer, signature: string | undefined, secretKey: string): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secretKey).update(rawBody).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
