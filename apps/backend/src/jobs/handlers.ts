import type { Pool } from "pg";
import { withTransaction } from "../db";
import { enqueue, type Job, type JobQueue, PermanentError } from "./queue";

export type Handler = (job: Job) => Promise<void>;

/** How a message leaves the system. No SMS provider is chosen yet; tests pass a fake. */
export interface Sender {
  send(phone: string, message: string): Promise<void>;
}

/** Until there's an SMS provider: print it, with most of the number hidden. */
export const logSender: Sender = {
  async send(phone, message) {
    console.log(`[sms] to ${phone.slice(0, 6)}****${phone.slice(-2)}: ${message}`);
  },
};

/** Same value as REFILL_LEAD_DAYS in the frontend: reminders go out this many days before the box runs out. */
export const REFILL_LEAD_DAYS = 5;

export function makeHandlers(pool: Pool, queue: JobQueue, sender: Sender): Record<string, Handler> {
  return {
    // Send one SMS. Kept as its own job so a failing SMS is retried alone,
    // without redoing the work that decided to send it.
    async notify(job) {
      const { user_id, message } = job.payload as { user_id?: string; message?: string };
      if (!user_id || !message) throw new PermanentError("notify: user_id or message missing");

      const { rows } = await pool.query<{ phone: string | null }>("SELECT phone FROM users WHERE id = $1", [user_id]);
      if (!rows[0]?.phone) throw new PermanentError(`notify: no phone for user ${user_id}`);
      await sender.send(rows[0].phone, message);
    },

    // Queued by the trg_queue_back_in_stock trigger when a batch becomes available.
    async back_in_stock(job) {
      const { medicine_id, pharmacy_id } = job.payload as { medicine_id?: string; pharmacy_id?: string };
      if (!medicine_id || !pharmacy_id) throw new PermanentError("back_in_stock: medicine_id or pharmacy_id missing");

      await withTransaction(pool, async (client) => {
        // The job may run a while after the trigger; the boxes could be gone again.
        const stock = await client.query<{ medicine: string; pharmacy: string; address: string }>(
          `SELECT m.commercial_name AS medicine, p.name AS pharmacy, p.address
             FROM pharmacy_stock s
             JOIN medicines m ON m.id = s.medicine_id
             JOIN pharmacies p ON p.id = s.pharmacy_id
            WHERE s.pharmacy_id = $1 AND s.medicine_id = $2
              AND s.expiry_date >= CURRENT_DATE
              AND s.total_quantity - s.reserved_quantity > 0
            LIMIT 1`,
          [pharmacy_id, medicine_id],
        );
        if (stock.rowCount === 0) return;
        const { medicine, pharmacy, address } = stock.rows[0];

        // SKIP LOCKED: if another worker is handling the same alerts, leave them to it.
        const alerts = await client.query<{ id: string; user_id: string }>(
          `SELECT id, user_id FROM stock_alerts_reminders
            WHERE alert_type = 'back_in_stock' AND is_active
              AND medicine_id = $1
              AND (pharmacy_id IS NULL OR pharmacy_id = $2)
            FOR UPDATE SKIP LOCKED`,
          [medicine_id, pharmacy_id],
        );

        for (const alert of alerts.rows) {
          await enqueue(
            client,
            "notify",
            { user_id: alert.user_id, message: `dwa : ${medicine} est de nouveau disponible à ${pharmacy}, ${address}.` },
            { dedupKey: `back_in_stock:${alert.id}` },
          );
        }

        // A back-in-stock alert is used once. The patient can ask again if they miss it.
        await client.query(
          "UPDATE stock_alerts_reminders SET is_active = false, last_notified_at = now() WHERE id = ANY($1::uuid[])",
          [alerts.rows.map((a) => a.id)],
        );
      });
    },

    // Once a day (see scheduler.ts): a notify job for each reminder that is due.
    async refill_reminders() {
      await withTransaction(pool, async (client) => {
        const due = await client.query<{ id: string; user_id: string; next_trigger_at: Date; medicine: string }>(
          `SELECT a.id, a.user_id, a.next_trigger_at, m.commercial_name AS medicine
             FROM stock_alerts_reminders a
             JOIN medicines m ON m.id = a.medicine_id
            WHERE a.alert_type = 'refill_reminder' AND a.is_active
              AND a.next_trigger_at <= now()
            FOR UPDATE OF a SKIP LOCKED`,
        );

        for (const r of due.rows) {
          // the date in the key: one SMS per reminder per cycle, even if this job runs twice
          await enqueue(
            client,
            "notify",
            {
              user_id: r.user_id,
              message: `dwa : votre ${r.medicine} sera bientôt terminé (dans environ ${REFILL_LEAD_DAYS} jours). Pensez à le renouveler.`,
            },
            { dedupKey: `refill:${r.id}:${r.next_trigger_at.toISOString()}` },
          );
        }

        // Next cycle. If the worker was down for a while, jump straight to the
        // next date in the future instead of sending one late SMS per missed cycle.
        await client.query(
          `UPDATE stock_alerts_reminders
              SET last_notified_at = now(),
                  next_trigger_at = next_trigger_at + make_interval(days =>
                    refill_interval_days * (floor(extract(epoch FROM now() - next_trigger_at) / (refill_interval_days * 86400))::int + 1))
            WHERE id = ANY($1::uuid[])`,
          [due.rows.map((r) => r.id)],
        );
      });
    },

    async cleanup_jobs() {
      await queue.cleanupFinished(7);
    },
  };
}
