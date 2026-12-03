import type { Pool } from "pg";
import { withTransaction } from "../db";
import { ApiError } from "../errors";
import { REFILL_LEAD_DAYS } from "../jobs/handlers";
import { findOrCreatePatient } from "../patients";

export interface Alert {
  id: string;
  user_id: string;
  medicine_id: string;
  pharmacy_id: string | null;
  alert_type: "back_in_stock" | "refill_reminder";
  refill_interval_days: number | null;
  next_trigger_at: Date | null;
  last_notified_at: Date | null;
  is_active: boolean;
  created_at: Date;
}

interface Base {
  medicineId: string;
  phone: string; // normalized
  fullName?: string;
}
export type NewAlert =
  | (Base & { type: "back_in_stock"; pharmacyId?: string })
  | (Base & { type: "refill_reminder"; refillIntervalDays: number; daysLeft: number });

export class AlertService {
  constructor(private readonly pool: Pool) {}

  async create(input: NewAlert): Promise<{ alert: Alert; created: boolean }> {
    return withTransaction(this.pool, async (client) => {
      const medicine = await client.query("SELECT 1 FROM medicines WHERE id = $1", [input.medicineId]);
      if (medicine.rowCount === 0) throw new ApiError(404, "not_found", `Medicine ${input.medicineId} not found`);

      const userId = await findOrCreatePatient(client, input.phone, input.fullName);

      if (input.type === "refill_reminder") {
        // remind REFILL_LEAD_DAYS before the box runs out, or at the next run if that's already passed
        const { rows } = await client.query<Alert>(
          `INSERT INTO stock_alerts_reminders (user_id, medicine_id, alert_type, refill_interval_days, next_trigger_at)
           VALUES ($1, $2, 'refill_reminder', $3, now() + make_interval(days => greatest($4::int - $5::int, 0)))
           RETURNING *`,
          [userId, input.medicineId, input.refillIntervalDays, input.daysLeft, REFILL_LEAD_DAYS],
        );
        return { alert: rows[0], created: true };
      }

      // An alert for something you can already reserve would never fire.
      const available = await client.query(
        `SELECT 1 FROM pharmacy_stock
          WHERE medicine_id = $1 AND ($2::uuid IS NULL OR pharmacy_id = $2)
            AND expiry_date >= CURRENT_DATE AND total_quantity - reserved_quantity > 0
          LIMIT 1`,
        [input.medicineId, input.pharmacyId ?? null],
      );
      if (available.rowCount) throw new ApiError(409, "already_in_stock", "This medicine is available, you can reserve it now");

      // Asking twice keeps the first alert (uq_active_back_in_stock).
      const inserted = await client.query<Alert>(
        `INSERT INTO stock_alerts_reminders (user_id, medicine_id, pharmacy_id, alert_type)
         VALUES ($1, $2, $3, 'back_in_stock')
         ON CONFLICT (user_id, medicine_id) WHERE alert_type = 'back_in_stock' AND is_active DO NOTHING
         RETURNING *`,
        [userId, input.medicineId, input.pharmacyId ?? null],
      );
      if (inserted.rowCount) return { alert: inserted.rows[0], created: true };

      const existing = await client.query<Alert>(
        `SELECT * FROM stock_alerts_reminders
          WHERE user_id = $1 AND medicine_id = $2 AND alert_type = 'back_in_stock' AND is_active`,
        [userId, input.medicineId],
      );
      return { alert: existing.rows[0], created: false };
    });
  }

  async get(id: string, phone: string): Promise<Alert> {
    return this.owned(id, phone);
  }

  /** The patient bought a new box: the next reminder moves one cycle later (same rule as the frontend). */
  async markRefilled(id: string, phone: string): Promise<Alert> {
    const alert = await this.owned(id, phone);
    if (alert.alert_type !== "refill_reminder" || !alert.is_active) {
      throw new ApiError(409, "illegal_transition", "Only an active refill reminder can be marked as refilled");
    }
    const { rows } = await this.pool.query<Alert>(
      `UPDATE stock_alerts_reminders
          SET next_trigger_at = greatest(now() - make_interval(days => $2::int), next_trigger_at)
                                + make_interval(days => refill_interval_days)
        WHERE id = $1
        RETURNING *`,
      [id, REFILL_LEAD_DAYS],
    );
    return rows[0];
  }

  /** Stopping twice is fine: the alert just stays stopped. */
  async stop(id: string, phone: string): Promise<Alert> {
    await this.owned(id, phone);
    const { rows } = await this.pool.query<Alert>(
      "UPDATE stock_alerts_reminders SET is_active = false WHERE id = $1 RETURNING *",
      [id],
    );
    return rows[0];
  }

  // Same rule as payments: a wrong phone looks exactly like a wrong id.
  private async owned(id: string, phone: string): Promise<Alert> {
    const { rows } = await this.pool.query<Alert & { phone: string | null }>(
      `SELECT a.*, u.phone FROM stock_alerts_reminders a JOIN users u ON u.id = a.user_id WHERE a.id = $1`,
      [id],
    );
    if (!rows[0] || rows[0].phone !== phone) throw new ApiError(404, "not_found", `Alert ${id} not found`);
    const { phone: _phone, ...alert } = rows[0];
    return alert;
  }
}
