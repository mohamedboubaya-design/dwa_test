import { DatabaseError, type Pool } from "pg";
import { ApiError } from "../errors";
import { assertOwnsPharmacy, type SessionUser } from "../auth/session";

/**
 * One row of a pharmacy's stock. Stock is kept per batch (pharmacy_stock): the
 * same medicine with two expiry dates is two rows, each with its own quantity.
 */
export interface StockBatch {
  id: string;
  pharmacy_id: string;
  medicine_id: string;
  batch_barcode: string;
  production_date: string | null; // YYYY-MM-DD
  expiry_date: string; // YYYY-MM-DD
  total_quantity: number;
  reserved_quantity: number; // boxes held by reservations, can't be removed
  available_quantity: number; // total - reserved
  low_stock_threshold: number;
  price_dzd: number | null;
  stock_status: "in_stock" | "low_stock" | "out_of_stock";
  is_expired: boolean;
  updated_at: Date;
  medicine_name: string;
  generic_dci_name: string;
  strength: string | null;
  dosage_form: string | null;
  barcode_ean: string | null;
}

/** The body of POST /pharmacies/:id/stock, after validation. */
export interface NewBatch {
  medicine_id: string;
  batch_barcode: string;
  production_date: string | null;
  expiry_date: string;
  total_quantity: number;
  price_dzd: number | null;
  low_stock_threshold: number;
}

export interface CatalogueMedicine {
  id: string;
  commercial_name: string;
  generic_dci_name: string;
  strength: string | null;
  dosage_form: string | null;
  barcode_ean: string | null;
  is_prescription_only: boolean;
  chifa_reimbursable: boolean;
}

// Dates go out as text: node-pg would turn a DATE into a JS Date at local
// midnight, which JSON then shifts to the day before in UTC.
// Status uses fn_stock_status, the same rule as v_pharmacy_stock_status.
const BATCH_COLUMNS = `
  s.id, s.pharmacy_id, s.medicine_id, s.batch_barcode,
  to_char(s.production_date, 'YYYY-MM-DD') AS production_date,
  to_char(s.expiry_date, 'YYYY-MM-DD')     AS expiry_date,
  s.total_quantity, s.reserved_quantity,
  s.total_quantity - s.reserved_quantity   AS available_quantity,
  s.low_stock_threshold,
  s.price_dzd::float8                      AS price_dzd,
  fn_stock_status(s.total_quantity - s.reserved_quantity, s.low_stock_threshold) AS stock_status,
  s.expiry_date < CURRENT_DATE             AS is_expired,
  s.updated_at,
  m.commercial_name AS medicine_name, m.generic_dci_name, m.strength, m.dosage_form, m.barcode_ean`;

export class StockService {
  constructor(private readonly pool: Pool) {}

  /** The pharmacy's stock, by medicine name and then soonest expiry. */
  async list(user: SessionUser, pharmacyId: string): Promise<StockBatch[]> {
    await assertOwnsPharmacy(this.pool, user, pharmacyId);
    const { rows } = await this.pool.query<StockBatch>(
      `SELECT ${BATCH_COLUMNS}
       FROM pharmacy_stock s
       JOIN medicines m ON m.id = s.medicine_id
       WHERE s.pharmacy_id = $1
       ORDER BY m.commercial_name, s.expiry_date`,
      [pharmacyId],
    );
    return rows;
  }

  /** Adds a batch of a medicine from the national catalogue (a delivery). */
  async add(user: SessionUser, pharmacyId: string, batch: NewBatch): Promise<StockBatch> {
    await assertOwnsPharmacy(this.pool, user, pharmacyId);
    try {
      const { rows } = await this.pool.query<StockBatch>(
        `WITH s AS (
           INSERT INTO pharmacy_stock
             (pharmacy_id, medicine_id, batch_barcode, production_date, expiry_date, total_quantity, price_dzd, low_stock_threshold)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *
         )
         SELECT ${BATCH_COLUMNS} FROM s JOIN medicines m ON m.id = s.medicine_id`,
        [
          pharmacyId,
          batch.medicine_id,
          batch.batch_barcode,
          batch.production_date,
          batch.expiry_date,
          batch.total_quantity,
          batch.price_dzd,
          batch.low_stock_threshold,
        ],
      );
      return rows[0];
    } catch (err) {
      if (err instanceof DatabaseError && err.code === "23505") {
        throw new ApiError(409, "unique_violation", "This pharmacy already has a batch with this barcode for this medicine");
      }
      if (err instanceof DatabaseError && err.code === "23503") {
        throw new ApiError(404, "not_found", `Medicine ${batch.medicine_id} not found`);
      }
      throw err;
    }
  }

  /**
   * Sets how many boxes of a batch are on the shelf: the dashboard's + and -
   * buttons, or a count after a stock check. The database refuses to go below
   * the boxes reservations are holding (stock_quantity_check).
   */
  async setTotal(user: SessionUser, stockId: string, total: number): Promise<StockBatch> {
    await this.assertOwnsBatch(user, stockId);
    try {
      const { rows } = await this.pool.query<StockBatch>(
        `WITH s AS (
           UPDATE pharmacy_stock SET total_quantity = $2 WHERE id = $1 RETURNING *
         )
         SELECT ${BATCH_COLUMNS} FROM s JOIN medicines m ON m.id = s.medicine_id`,
        [stockId, total],
      );
      if (rows.length === 0) throw new ApiError(404, "not_found", `Batch ${stockId} not found`);
      return rows[0];
    } catch (err) {
      // errors.ts reports this constraint as insufficient_stock, which is right for
      // reservations; here the frontend expects check_violation.
      if (err instanceof DatabaseError && err.code === "23514") {
        throw new ApiError(409, "check_violation", "The total can't be lower than the boxes reservations are holding");
      }
      throw err;
    }
  }

  /** Removes a batch entered by mistake. Returns it, so the dashboard can offer an undo. */
  async remove(user: SessionUser, stockId: string): Promise<StockBatch> {
    await this.assertOwnsBatch(user, stockId);
    try {
      const { rows } = await this.pool.query<StockBatch>(
        `WITH s AS (DELETE FROM pharmacy_stock WHERE id = $1 RETURNING *)
         SELECT ${BATCH_COLUMNS} FROM s JOIN medicines m ON m.id = s.medicine_id`,
        [stockId],
      );
      if (rows.length === 0) throw new ApiError(404, "not_found", `Batch ${stockId} not found`);
      return rows[0];
    } catch (err) {
      // reservations.stock_id has no ON DELETE, so a batch that was ever reserved stays.
      if (err instanceof DatabaseError && err.code === "23503") {
        throw new ApiError(409, "foreign_key_violation", "Reservations point at this batch; set its quantity to 0 instead");
      }
      throw err;
    }
  }

  /**
   * Finds medicines in the national catalogue for the "add a batch" picker:
   * by brand or active ingredient (typos allowed, pg_trgm), or by EAN barcode.
   */
  async searchCatalogue(query: string, limit: number): Promise<CatalogueMedicine[]> {
    const contains = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    const { rows } = await this.pool.query<CatalogueMedicine>(
      `SELECT id, commercial_name, generic_dci_name, strength, dosage_form, barcode_ean,
              is_prescription_only, chifa_reimbursable
       FROM medicines
       WHERE barcode_ean = $1
          OR commercial_name ILIKE $2 OR generic_dci_name ILIKE $2
          OR commercial_name % $1 OR generic_dci_name % $1
       ORDER BY barcode_ean = $1 DESC NULLS LAST,
                GREATEST(similarity(commercial_name, $1), similarity(generic_dci_name, $1)) DESC,
                commercial_name
       LIMIT $3`,
      [query, contains, limit],
    );
    return rows;
  }

  private async assertOwnsBatch(user: SessionUser, stockId: string): Promise<void> {
    const { rows } = await this.pool.query<{ pharmacy_id: string }>("SELECT pharmacy_id FROM pharmacy_stock WHERE id = $1", [stockId]);
    if (rows.length === 0) throw new ApiError(404, "not_found", `Batch ${stockId} not found`);
    await assertOwnsPharmacy(this.pool, user, rows[0].pharmacy_id);
  }
}
