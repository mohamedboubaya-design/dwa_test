import type { Pool } from "pg";
import { ApiError } from "../errors";

export interface Rating {
  id: string;
  reservation_id: string;
  pharmacy_id: string;
  rating: number;
  comment: string | null;
  created_at: Date;
}

/** How many comments the pharmacy page shows. */
export const REVIEWS_SHOWN = 20;

export class RatingService {
  constructor(private readonly pool: Pool) {}

  /**
   * The database already guards the important rules (trg_check_rating_completed,
   * UNIQUE reservation_id, rating 1..5, average recomputed by a trigger).
   * We check them here too, first, only to give a clear answer instead of a
   * database error.
   */
  async rate(reservationId: string, phone: string, rating: number, comment?: string): Promise<Rating> {
    const reservation = await this.owned(reservationId, phone);
    if (reservation.status !== "completed") {
      throw new ApiError(409, "illegal_transition", "You can rate a pharmacy once you've picked up your boxes");
    }

    // patient and pharmacy come from the reservation, never from the request
    const { rows } = await this.pool.query<Rating>(
      `INSERT INTO pharmacy_ratings (patient_id, pharmacy_id, reservation_id, rating, comment)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, reservation_id, pharmacy_id, rating, comment, created_at`,
      [reservation.patient_id, reservation.pharmacy_id, reservationId, rating, comment || null],
    );
    return rows[0];
  }

  async forReservation(reservationId: string, phone: string): Promise<Rating> {
    await this.owned(reservationId, phone);
    const { rows } = await this.pool.query<Rating>(
      "SELECT id, reservation_id, pharmacy_id, rating, comment, created_at FROM pharmacy_ratings WHERE reservation_id = $1",
      [reservationId],
    );
    if (rows.length === 0) throw new ApiError(404, "not_found", "This reservation hasn't been rated yet");
    return rows[0];
  }

  /** Public: the average, how many ratings, and the latest comments. Nothing about who wrote them. */
  async forPharmacy(pharmacyId: string) {
    const pharmacy = await this.pool.query<{ rating_avg: string | null; count: number }>(
      `SELECT p.rating_avg, (SELECT count(*)::int FROM pharmacy_ratings r WHERE r.pharmacy_id = p.id) AS count
         FROM pharmacies p WHERE p.id = $1`,
      [pharmacyId],
    );
    if (pharmacy.rowCount === 0) throw new ApiError(404, "not_found", `Pharmacy ${pharmacyId} not found`);

    const reviews = await this.pool.query<{ rating: number; comment: string; created_at: Date }>(
      `SELECT rating, comment, created_at FROM pharmacy_ratings
        WHERE pharmacy_id = $1 AND comment IS NOT NULL
        ORDER BY created_at DESC
        LIMIT $2`,
      [pharmacyId, REVIEWS_SHOWN],
    );
    const { rating_avg, count } = pharmacy.rows[0];
    return { rating_avg: rating_avg === null ? null : Number(rating_avg), count, reviews: reviews.rows };
  }

  // Same rule as everywhere: a wrong phone looks exactly like a wrong id.
  private async owned(reservationId: string, phone: string) {
    const { rows } = await this.pool.query<{ status: string; patient_id: string; pharmacy_id: string; phone: string | null }>(
      `SELECT r.status, r.patient_id, r.pharmacy_id, u.phone
         FROM reservations r JOIN users u ON u.id = r.patient_id
        WHERE r.id = $1`,
      [reservationId],
    );
    if (!rows[0] || rows[0].phone !== phone) throw new ApiError(404, "not_found", `Reservation ${reservationId} not found`);
    return rows[0];
  }
}
