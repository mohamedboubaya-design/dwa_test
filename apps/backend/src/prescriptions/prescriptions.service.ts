import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withTransaction } from "../db";
import { ApiError } from "../errors";
import { findOrCreatePatient } from "../patients";
import { decodeImage, EXTENSION, type ImageStore } from "../storage/images";

export type PrescriptionStatus = "uploaded" | "answered" | "closed";
export type Availability = "available" | "partial" | "unavailable";

/** How long an image link works. Long enough to open it, too short to pass around. */
export const IMAGE_LINK_SECONDS = 300;
/** The pharmacist inbox only shows recent prescriptions. */
export const INBOX_DAYS = 7;

export interface Prescription {
  id: string;
  patient_id: string;
  image_storage_path: string;
  wilaya: string;
  patient_notes: string | null;
  status: PrescriptionStatus;
  created_at: Date;
}

export interface ResponseForPatient {
  id: string;
  availability_status: Availability;
  response_notes: string | null;
  responded_at: Date;
  pharmacy: { id: string; name: string; address: string; commune: string; phone: string | null };
  referred_pharmacy: { id: string; name: string; address: string; commune: string; phone: string | null } | null;
}

export interface NewPrescription {
  phone: string; // normalized
  fullName?: string;
  wilaya: string;
  notes?: string;
  image: string; // data URL
}

export interface NewResponse {
  prescriptionId: string;
  pharmacyId: string;
  pharmacistId: string;
  status: Availability;
  notes?: string;
  referredPharmacyId?: string;
}

export class PrescriptionService {
  constructor(
    private readonly pool: Pool,
    private readonly images: ImageStore,
  ) {}

  /**
   * Image first, then the row. If saving the row fails, the image is deleted
   * again, so we never keep a prescription photo nobody can reach.
   */
  async create(input: NewPrescription): Promise<Prescription> {
    const { bytes, type } = decodeImage(input.image);
    const id = randomUUID();
    const key = `prescriptions/${id}.${EXTENSION[type]}`;

    await this.images.put(key, bytes, type);
    try {
      return await withTransaction(this.pool, async (client) => {
        const patientId = await findOrCreatePatient(client, input.phone, input.fullName);
        const { rows } = await client.query<Prescription>(
          `INSERT INTO prescriptions (id, patient_id, image_storage_path, wilaya, patient_notes)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING *`,
          [id, patientId, key, input.wilaya, input.notes || null],
        );
        return rows[0];
      });
    } catch (err) {
      await this.images.remove(key).catch((e) => console.error(`could not remove orphan image ${key}:`, e));
      throw err;
    }
  }

  /** What the patient sees: their prescription, a short-lived image link, and every answer. */
  async getForPatient(id: string, phone: string) {
    const rx = await this.owned(id, phone);
    const { rows } = await this.pool.query<ResponseForPatient>(
      `SELECT r.id, r.availability_status, r.response_notes, r.responded_at,
              json_build_object('id', p.id, 'name', p.name, 'address', p.address, 'commune', p.commune, 'phone', p.phone) AS pharmacy,
              CASE WHEN ref.id IS NULL THEN NULL
                   ELSE json_build_object('id', ref.id, 'name', ref.name, 'address', ref.address, 'commune', ref.commune, 'phone', ref.phone)
              END AS referred_pharmacy
         FROM prescription_responses r
         JOIN pharmacies p ON p.id = r.pharmacy_id
         LEFT JOIN pharmacies ref ON ref.id = r.referred_pharmacy_id
        WHERE r.prescription_id = $1
        ORDER BY r.responded_at`,
      [id],
    );
    return {
      ...this.publicFields(rx),
      image_url: await this.images.signedUrl(rx.image_storage_path, IMAGE_LINK_SECONDS),
      responses: rows,
    };
  }

  /** The patient has what they need. Closing twice is fine. */
  async close(id: string, phone: string) {
    await this.owned(id, phone);
    const { rows } = await this.pool.query<Prescription>(
      "UPDATE prescriptions SET status = 'closed' WHERE id = $1 RETURNING *",
      [id],
    );
    return this.publicFields(rows[0]);
  }

  /**
   * The pharmacist's inbox: open prescriptions from the pharmacy's wilaya.
   * No patient phone or name in it: the pharmacist answers through dwa, and
   * the patient decides whether to go.
   */
  async inbox(pharmacyId: string) {
    const pharmacy = await this.pool.query<{ wilaya: string }>("SELECT wilaya FROM pharmacies WHERE id = $1", [pharmacyId]);
    if (pharmacy.rowCount === 0) throw new ApiError(404, "not_found", `Pharmacy ${pharmacyId} not found`);

    const { rows } = await this.pool.query<Prescription & { answered_by_us: boolean; responses_count: number }>(
      `SELECT rx.*,
              EXISTS (SELECT 1 FROM prescription_responses r WHERE r.prescription_id = rx.id AND r.pharmacy_id = $1) AS answered_by_us,
              (SELECT count(*)::int FROM prescription_responses r WHERE r.prescription_id = rx.id) AS responses_count
         FROM prescriptions rx
        WHERE lower(rx.wilaya) = lower($2)
          AND rx.status <> 'closed'
          AND rx.created_at > now() - make_interval(days => $3)
        ORDER BY rx.created_at DESC`,
      [pharmacyId, pharmacy.rows[0].wilaya, INBOX_DAYS],
    );
    return Promise.all(
      rows.map(async (rx) => ({
        id: rx.id,
        wilaya: rx.wilaya,
        patient_notes: rx.patient_notes,
        status: rx.status,
        created_at: rx.created_at,
        answered_by_us: rx.answered_by_us,
        responses_count: rx.responses_count,
        image_url: await this.images.signedUrl(rx.image_storage_path, IMAGE_LINK_SECONDS),
      })),
    );
  }

  async respond(input: NewResponse) {
    if (input.referredPharmacyId && input.status === "available") {
      throw new ApiError(400, "validation_failed", "A pharmacy that has everything doesn't refer the patient elsewhere");
    }
    if (input.referredPharmacyId === input.pharmacyId) {
      throw new ApiError(400, "validation_failed", "A pharmacy can't refer a patient to itself");
    }

    return withTransaction(this.pool, async (client) => {
      // lock the prescription so a patient closing it and a pharmacist answering can't cross
      const rx = await client.query<{ wilaya: string; status: PrescriptionStatus }>(
        "SELECT wilaya, status FROM prescriptions WHERE id = $1 FOR UPDATE",
        [input.prescriptionId],
      );
      if (rx.rowCount === 0) throw new ApiError(404, "not_found", `Prescription ${input.prescriptionId} not found`);
      if (rx.rows[0].status === "closed") throw new ApiError(409, "illegal_transition", "The patient has closed this prescription");

      const pharmacy = await client.query<{ wilaya: string; owner_id: string }>(
        "SELECT wilaya, owner_id FROM pharmacies WHERE id = $1",
        [input.pharmacyId],
      );
      if (pharmacy.rowCount === 0) throw new ApiError(404, "not_found", `Pharmacy ${input.pharmacyId} not found`);
      // TODO: take the pharmacist from the login once Backend 1's auth middleware is merged.
      if (pharmacy.rows[0].owner_id !== input.pharmacistId) {
        throw new ApiError(403, "forbidden", "Only the pharmacy's pharmacist can answer for it");
      }
      if (pharmacy.rows[0].wilaya.toLowerCase() !== rx.rows[0].wilaya.toLowerCase()) {
        throw new ApiError(403, "forbidden", "This prescription was sent to another wilaya");
      }

      if (input.referredPharmacyId) {
        const ref = await client.query("SELECT 1 FROM pharmacies WHERE id = $1", [input.referredPharmacyId]);
        if (ref.rowCount === 0) throw new ApiError(404, "not_found", `Pharmacy ${input.referredPharmacyId} not found`);
      }

      const { rows } = await client.query(
        `INSERT INTO prescription_responses
           (prescription_id, pharmacy_id, pharmacist_id, availability_status, response_notes, referred_pharmacy_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [input.prescriptionId, input.pharmacyId, input.pharmacistId, input.status, input.notes || null, input.referredPharmacyId ?? null],
      );
      await client.query("UPDATE prescriptions SET status = 'answered' WHERE id = $1 AND status = 'uploaded'", [input.prescriptionId]);
      return rows[0];
    });
  }

  // Same rule as payments and alerts: a wrong phone looks exactly like a wrong id.
  private async owned(id: string, phone: string): Promise<Prescription> {
    const { rows } = await this.pool.query<Prescription & { phone: string | null }>(
      "SELECT rx.*, u.phone FROM prescriptions rx JOIN users u ON u.id = rx.patient_id WHERE rx.id = $1",
      [id],
    );
    if (!rows[0] || rows[0].phone !== phone) throw new ApiError(404, "not_found", `Prescription ${id} not found`);
    return rows[0];
  }

  // the storage path and patient id stay inside the backend
  private publicFields(rx: Prescription) {
    return { id: rx.id, wilaya: rx.wilaya, patient_notes: rx.patient_notes, status: rx.status, created_at: rx.created_at };
  }
}
