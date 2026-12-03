import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../db";
import { ApiError } from "../errors";
import type { CheckoutRequest, PaymentProvider } from "./chargily";

// must match PURPOSES.reservation_deposit in the frontend
export const DEPOSIT_DZD = 100;

export type PaymentStatus = "pending" | "paid" | "failed" | "refunded";

export interface Payment {
  id: string;
  chargily_checkout_id: string | null;
  payment_purpose: "reservation_deposit" | "pro_plan";
  reservation_id: string | null;
  pharmacy_id: string;
  amount_dzd: string; // pg returns NUMERIC as a string
  status: PaymentStatus;
  webhook_verified: boolean;
  paid_at: Date | null;
  created_at: Date;
}

export interface CheckoutResult {
  payment_id: string;
  checkout_url: string;
  mode: PaymentProvider["mode"];
}

// paid_needs_refund: the money came in after the hold was already gone
export type WebhookOutcome = "paid" | "failed" | "duplicate" | "paid_needs_refund" | "ignored";

export interface ChargilyEvent {
  type?: string;
  data?: { id?: string };
}

export class PaymentService {
  constructor(
    private readonly pool: Pool,
    private readonly provider: PaymentProvider,
    private readonly frontendUrl: string,
  ) {}

  // Guests have no account, so the phone proves the reservation is theirs.
  // Chargily is called after the commit: no network call while we hold the lock.
  async startDeposit(reservationId: string, phone: string): Promise<CheckoutResult> {
    const payment = await withTransaction(this.pool, (client) => this.pendingDeposit(client, reservationId, phone));

    const request: CheckoutRequest = {
      amount: DEPOSIT_DZD,
      description: "dwa reservation deposit (deducted at the counter)",
      // coming back on this URL doesn't mean paid, only the webhook decides that
      successUrl: `${this.frontendUrl}/reservation/${reservationId}?checkout=returned`,
      failureUrl: `${this.frontendUrl}/reservation/${reservationId}?checkout=cancelled`,
      metadata: { purpose: "reservation_deposit", reservation_id: reservationId, payment_id: payment.id },
    };

    // second click on "pay": same page again
    if (payment.chargily_checkout_id) {
      const checkout = await this.provider.getCheckout(payment.chargily_checkout_id, request);
      return { payment_id: payment.id, checkout_url: checkout.checkoutUrl, mode: this.provider.mode };
    }

    const checkout = await this.provider.createCheckout(request);

    // two clicks at once can both get here; only the first checkout id is kept
    const attached = await this.pool.query(
      "UPDATE payments SET chargily_checkout_id = $2 WHERE id = $1 AND chargily_checkout_id IS NULL",
      [payment.id, checkout.id],
    );
    if (attached.rowCount === 0) {
      const { rows } = await this.pool.query<{ chargily_checkout_id: string }>(
        "SELECT chargily_checkout_id FROM payments WHERE id = $1",
        [payment.id],
      );
      const winner = await this.provider.getCheckout(rows[0].chargily_checkout_id, request);
      return { payment_id: payment.id, checkout_url: winner.checkoutUrl, mode: this.provider.mode };
    }

    return { payment_id: payment.id, checkout_url: checkout.checkoutUrl, mode: this.provider.mode };
  }

  // The only place a deposit becomes paid. The row is locked and only a pending
  // payment changes, so getting the same event twice does nothing the 2nd time.
  async applyWebhook(event: ChargilyEvent): Promise<WebhookOutcome> {
    const outcome = event.type === "checkout.paid" ? "paid" : event.type === "checkout.failed" ? "failed" : null;
    if (!outcome) return "ignored";

    const checkoutId = event.data?.id;
    if (!checkoutId) throw new ApiError(400, "validation_failed", "Event has no checkout id");

    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query<Payment>(
        "SELECT * FROM payments WHERE chargily_checkout_id = $1 FOR UPDATE",
        [checkoutId],
      );
      // 404 so Chargily retries, in case the checkout id isn't saved yet
      if (rows.length === 0) throw new ApiError(404, "not_found", `No payment for checkout ${checkoutId}`);

      return this.settle(client, rows[0], outcome, true);
    });
  }

  // for the demo page when there's no Chargily key; never marked as verified
  async settleDemo(paymentId: string, outcome: "paid" | "failed"): Promise<WebhookOutcome> {
    if (this.provider.mode !== "demo") throw new ApiError(404, "not_found", "Demo payments are off");

    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query<Payment>("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [paymentId]);
      if (rows.length === 0) throw new ApiError(404, "not_found", `Payment ${paymentId} not found`);
      return this.settle(client, rows[0], outcome, false);
    });
  }

  async get(id: string): Promise<Payment> {
    const { rows } = await this.pool.query<Payment>("SELECT * FROM payments WHERE id = $1", [id]);
    if (rows.length === 0) throw new ApiError(404, "not_found", `Payment ${id} not found`);
    return rows[0];
  }

  private async pendingDeposit(client: PoolClient, reservationId: string, phone: string): Promise<Payment> {
    const { rows } = await client.query<{
      status: string;
      pharmacy_id: string;
      hold_duration_hours: number;
      still_held: boolean;
      phone: string | null;
    }>(
      `SELECT r.status, r.pharmacy_id, r.hold_duration_hours,
              r.hold_expires_at > now() AS still_held,
              u.phone
       FROM reservations r
       JOIN users u ON u.id = r.patient_id
       WHERE r.id = $1
       FOR UPDATE OF r`,
      [reservationId],
    );
    const r = rows[0];
    if (!r || r.phone !== phone) throw new ApiError(404, "not_found", `Reservation ${reservationId} not found`);

    // a 4h hold means it was reserved with a deposit
    if (r.hold_duration_hours !== 4) {
      throw new ApiError(409, "not_payable", "This reservation was made without a deposit");
    }

    const latest = await client.query<Payment>(
      `SELECT * FROM payments
       WHERE reservation_id = $1 AND payment_purpose = 'reservation_deposit'
       ORDER BY created_at DESC
       LIMIT 1`,
      [reservationId],
    );
    const last = latest.rows[0];
    if (last?.status === "paid") throw new ApiError(409, "already_paid", "The deposit is already paid");

    if (r.status !== "pending_payment") {
      throw new ApiError(409, "not_payable", `The reservation is ${r.status}`);
    }
    if (!r.still_held) throw new ApiError(409, "not_payable", "The hold has run out");

    if (last?.status === "pending") return last;

    const inserted = await client.query<Payment>(
      `INSERT INTO payments (payment_purpose, reservation_id, pharmacy_id, amount_dzd)
       VALUES ('reservation_deposit', $1, $2, $3)
       RETURNING *`,
      [reservationId, r.pharmacy_id, DEPOSIT_DZD],
    );
    return inserted.rows[0];
  }

  private async settle(
    client: PoolClient,
    payment: Payment,
    outcome: "paid" | "failed",
    verified: boolean,
  ): Promise<WebhookOutcome> {
    if (payment.status !== "pending") return "duplicate";

    if (outcome === "failed") {
      // the reservation stays pending, they can try again
      await client.query("UPDATE payments SET status = 'failed', webhook_verified = $2 WHERE id = $1", [
        payment.id,
        verified,
      ]);
      return "failed";
    }

    await client.query(
      "UPDATE payments SET status = 'paid', webhook_verified = $2, paid_at = now() WHERE id = $1",
      [payment.id, verified],
    );

    // only if the hold is still alive (the expiry sweep may have just taken it)
    const confirmed = await client.query(
      `UPDATE reservations SET status = 'confirmed_held'
       WHERE id = $1 AND status = 'pending_payment' AND hold_expires_at > now()`,
      [payment.reservation_id],
    );
    if (confirmed.rowCount === 0) {
      // the money is real, so keep it as paid; the refund is done by hand
      console.warn(`payment ${payment.id} was paid but reservation ${payment.reservation_id} is no longer held: refund it`);
      return "paid_needs_refund";
    }
    return "paid";
  }
}
