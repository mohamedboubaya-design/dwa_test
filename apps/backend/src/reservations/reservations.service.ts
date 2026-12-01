import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../db";
import { ApiError } from "../errors";

export type ReservationStatus =
  | "pending_payment"
  | "confirmed_held"
  | "ready_for_pickup"
  | "completed"
  | "expired"
  | "cancelled";

export const ACTIVE_STATUSES: ReservationStatus[] = ["pending_payment", "confirmed_held", "ready_for_pickup"];

export interface Reservation {
  id: string;
  patient_id: string;
  pharmacy_id: string;
  stock_id: string;
  quantity: number;
  status: ReservationStatus;
  hold_duration_hours: 2 | 4;
  hold_expires_at: Date | null;
  pickup_code: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ReservationDetails extends Reservation {
  pharmacy_name: string;
  pharmacy_address: string;
  pharmacy_phone: string | null;
  medicine_id: string;
  medicine_name: string;
  medicine_strength: string | null;
  batch_barcode: string;
  price_dzd: string | null;
}

export interface CreateReservationInput {
  pharmacyId: string;
  medicineId: string;
  quantity: number;
  fullName: string;
  phone: string; // already normalized to +213XXXXXXXXX
  withDeposit: boolean;
}

const DETAILS_SELECT = `
  SELECT r.*,
         p.name           AS pharmacy_name,
         p.address        AS pharmacy_address,
         p.phone          AS pharmacy_phone,
         m.id             AS medicine_id,
         m.commercial_name AS medicine_name,
         m.strength       AS medicine_strength,
         s.batch_barcode,
         s.price_dzd
  FROM reservations r
  JOIN pharmacies p     ON p.id = r.pharmacy_id
  JOIN pharmacy_stock s ON s.id = r.stock_id
  JOIN medicines m      ON m.id = s.medicine_id`;

export class ReservationService {
  constructor(private readonly pool: Pool) {}

  /**
   * Patients don't have accounts: they reserve with a name and a phone number,
   * and the phone is what links their reservations together.
   *
   * The batch is chosen here (soonest expiry first), but the actual hold is
   * fn_create_reservation, which locks the stock row and re-checks the quantity.
   * If someone else takes the boxes in between, it raises and we return 409.
   */
  async create(input: CreateReservationInput): Promise<Reservation> {
    return withTransaction(this.pool, async (client) => {
      const patientId = await this.findOrCreatePatient(client, input.fullName, input.phone);

      const batch = await client.query<{ id: string }>(
        `SELECT id
         FROM pharmacy_stock
         WHERE pharmacy_id = $1
           AND medicine_id = $2
           AND expiry_date >= CURRENT_DATE
           AND total_quantity - reserved_quantity >= $3
         ORDER BY expiry_date
         LIMIT 1`,
        [input.pharmacyId, input.medicineId, input.quantity],
      );
      if (batch.rowCount === 0) {
        throw new ApiError(409, "insufficient_stock", "No batch has enough boxes for this reservation");
      }

      const holdHours = input.withDeposit ? 4 : 2;
      const created = await client.query<{ id: string }>(
        "SELECT fn_create_reservation($1, $2, $3, $4, $5::smallint) AS id",
        [patientId, batch.rows[0].id, input.pharmacyId, input.quantity, holdHours],
      );

      const row = await client.query<Reservation>("SELECT * FROM reservations WHERE id = $1", [created.rows[0].id]);
      return row.rows[0];
    });
  }

  async get(id: string): Promise<ReservationDetails> {
    const { rows } = await this.pool.query<ReservationDetails>(`${DETAILS_SELECT} WHERE r.id = $1`, [id]);
    if (rows.length === 0) throw new ApiError(404, "not_found", `Reservation ${id} not found`);
    return rows[0];
  }

  /** The pharmacy's inbox, oldest first so the earliest holds are handled first. */
  async listForPharmacy(pharmacyId: string, statuses: ReservationStatus[]): Promise<ReservationDetails[]> {
    const { rows } = await this.pool.query<ReservationDetails>(
      `${DETAILS_SELECT}
       WHERE r.pharmacy_id = $1 AND r.status = ANY($2::reservation_status[])
       ORDER BY r.created_at`,
      [pharmacyId, statuses],
    );
    return rows;
  }

  /**
   * Moves a reservation forward without touching stock (confirming it, or
   * marking it ready). trg_reservation_state_machine rejects illegal moves.
   */
  async advance(id: string, to: "confirmed_held" | "ready_for_pickup"): Promise<Reservation> {
    const { rows } = await this.pool.query<Reservation>(
      "UPDATE reservations SET status = $2 WHERE id = $1 RETURNING *",
      [id, to],
    );
    if (rows.length === 0) throw new ApiError(404, "not_found", `Reservation ${id} not found`);
    return rows[0];
  }

  /**
   * Ends a reservation. fn_close_reservation updates the stock in the same
   * transaction: 'completed' removes the boxes from total_quantity,
   * 'cancelled' gives them back.
   */
  async close(id: string, to: "completed" | "cancelled"): Promise<Reservation> {
    return withTransaction(this.pool, async (client) => {
      await client.query("SELECT fn_close_reservation($1, $2::reservation_status)", [id, to]);
      const { rows } = await client.query<Reservation>("SELECT * FROM reservations WHERE id = $1", [id]);
      return rows[0];
    });
  }

  private async findOrCreatePatient(client: PoolClient, fullName: string, phone: string): Promise<string> {
    const existing = await client.query<{ id: string }>(
      `UPDATE users
       SET full_name = $2, law_18_07_consent_at = now()
       WHERE id = (
         SELECT id FROM users
         WHERE role = 'patient' AND phone = $1
         ORDER BY created_at
         LIMIT 1
       )
       RETURNING id`,
      [phone, fullName],
    );
    if (existing.rowCount) return existing.rows[0].id;

    // users.email is NOT NULL UNIQUE, so guests get a placeholder address that
    // can never sign in. Deriving it from the phone also makes this insert safe
    // when two first reservations from the same number arrive at once.
    const email = `guest-${phone.replace(/\D/g, "")}@guest.dwa.invalid`;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role, full_name, phone, law_18_07_consent_at)
       VALUES ($1, '!', 'patient', $2, $3, now())
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
       RETURNING id`,
      [email, fullName, phone],
    );
    return inserted.rows[0].id;
  }
}
