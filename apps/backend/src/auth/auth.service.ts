import { DatabaseError, type Pool } from "pg";
import { withTransaction } from "../db";
import { ApiError } from "../errors";
import type { ImageStore } from "../storage/images";
import type { LicenceFile } from "./licence-file";
import { hashPassword, spendPasswordCheck, verifyPassword } from "./password";

export type OpeningHours = Partial<Record<"mon_fri" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun", string>>;
export interface GeoPoint {
  lat: number;
  lng: number;
}

/** The body of POST /auth/sign-up, after validation (email lowercased, phone normalized). */
export interface SignUpInput {
  full_name: string;
  email: string;
  phone: string | null;
  password: string;
  license_number: string;
  license_file: LicenceFile;
  pharmacy: {
    name: string;
    wilaya: string;
    commune: string;
    address: string;
    phone: string | null;
    location: GeoPoint | null;
    opening_hours: OpeningHours;
  };
}

export interface Pharmacy {
  id: string;
  owner_id: string;
  name: string;
  wilaya: string;
  commune: string;
  address: string;
  phone: string | null;
  location: GeoPoint | null;
  opening_hours: OpeningHours;
  pro_plan_until: Date | null;
  rating_avg: number | null;
  created_at: Date;
  updated_at: Date;
}

/** What sign-up, sign-in and GET /auth/me return: the frontend's Session, plus the licence check. */
export interface Session {
  user: {
    id: string;
    email: string;
    role: "pharmacist" | "admin";
    full_name: string;
    phone: string | null;
    law_18_07_consent_at: Date | null;
    created_at: Date;
  };
  pharmacies: Pharmacy[];
  verification: {
    license_number: string;
    status: "pending" | "verified" | "rejected";
    rejection_reason: string | null;
    created_at: Date;
    reviewed_at: Date | null;
  } | null;
}

// location is stored as a PostGIS geography; the frontend wants { lat, lng }.
const PHARMACY_COLUMNS = `
  id, owner_id, name, wilaya, commune, address, phone,
  CASE WHEN location IS NULL THEN NULL
       ELSE json_build_object('lat', ST_Y(location::geometry), 'lng', ST_X(location::geometry))
  END AS location,
  opening_hours, pro_plan_until, rating_avg::float8 AS rating_avg, created_at, updated_at`;

const invalidCredentials = () => new ApiError(401, "invalid_credentials", "Wrong email or password");
const licenceTaken = () => new ApiError(409, "unique_violation", "This licence number is already registered");

export class AuthService {
  constructor(
    private readonly pool: Pool,
    private readonly licences: ImageStore,
  ) {}

  /**
   * Creates the account (users, role pharmacist), its licence check
   * (pharmacist_verifications, pending until an admin reviews it, with the
   * licence document in storage) and the pharmacy it owns, in one
   * transaction: either all of it exists or none. Returns the new user's id.
   */
  async signUp(input: SignUpInput): Promise<string> {
    // Hash before opening the transaction, so the slow part doesn't hold a connection.
    const passwordHash = await hashPassword(input.password);
    const uploaded: { path?: string } = {};

    try {
      return await withTransaction(this.pool, async (client) => {
        const user = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, role, full_name, phone, law_18_07_consent_at)
           VALUES ($1, $2, 'pharmacist', $3, $4, now())
           RETURNING id`,
          [input.email, passwordHash, input.full_name, input.phone],
        );
        const userId = user.rows[0].id;

        // Check the licence number before uploading, so a taken one doesn't
        // cost an upload. The UNIQUE constraint below still decides a race.
        const taken = await client.query("SELECT 1 FROM pharmacist_verifications WHERE license_number = $1", [input.license_number]);
        if (taken.rowCount) throw licenceTaken();

        // The key is built here, never from the file's name (same layout as prescriptions/<id>.jpg).
        const key = `licences/${userId}/licence.${input.license_file.extension}`;
        await this.licences.put(key, input.license_file.bytes, input.license_file.type);
        uploaded.path = key;
        await client.query(
          `INSERT INTO pharmacist_verifications (user_id, license_number, document_storage_path)
           VALUES ($1, $2, $3)`,
          [userId, input.license_number, uploaded.path],
        );

        const p = input.pharmacy;
        await client.query(
          `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, phone, location, opening_hours)
           VALUES ($1, $2, $3, $4, $5, $6,
                   CASE WHEN $7::float8 IS NULL THEN NULL
                        ELSE ST_SetSRID(ST_MakePoint($8::float8, $7::float8), 4326)::geography END,
                   $9::jsonb)`,
          [userId, p.name, p.wilaya, p.commune, p.address, p.phone, p.location?.lat ?? null, p.location?.lng ?? null, JSON.stringify(p.opening_hours)],
        );

        return userId;
      });
    } catch (err) {
      // The account wasn't created, so its document mustn't stay behind.
      if (uploaded.path) {
        await this.licences.remove(uploaded.path).catch((e) => console.error(`couldn't remove ${uploaded.path} after a failed sign-up:`, e));
      }
      // The UNIQUE constraints decide, so two sign-ups racing with the same email can't both win.
      if (err instanceof DatabaseError && err.code === "23505") {
        if (err.constraint?.includes("email")) throw new ApiError(409, "email_taken", "An account already uses this email");
        if (err.constraint?.includes("license")) throw licenceTaken();
      }
      throw err;
    }
  }

  /**
   * Returns the user's id when the email and password match a pharmacist (or
   * admin) account. Unknown email and wrong password give the same error, so
   * nobody can find out which emails have an account.
   */
  async signIn(email: string, password: string): Promise<string> {
    const { rows } = await this.pool.query<{ id: string; password_hash: string }>(
      "SELECT id, password_hash FROM users WHERE email = $1 AND role IN ('pharmacist', 'admin')",
      [email],
    );
    if (rows.length === 0) {
      await spendPasswordCheck(password);
      throw invalidCredentials();
    }
    if (!(await verifyPassword(password, rows[0].password_hash))) throw invalidCredentials();
    return rows[0].id;
  }

  async session(userId: string): Promise<Session> {
    const [user, pharmacies, verification] = await Promise.all([
      this.pool.query<Session["user"]>(
        "SELECT id, email, role, full_name, phone, law_18_07_consent_at, created_at FROM users WHERE id = $1",
        [userId],
      ),
      this.pool.query<Pharmacy>(`SELECT ${PHARMACY_COLUMNS} FROM pharmacies WHERE owner_id = $1 ORDER BY created_at`, [userId]),
      this.pool.query<NonNullable<Session["verification"]>>(
        `SELECT license_number, status, rejection_reason, created_at, reviewed_at
         FROM pharmacist_verifications
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [userId],
      ),
    ]);
    if (user.rows.length === 0) throw new ApiError(404, "not_found", `User ${userId} not found`);
    return { user: user.rows[0], pharmacies: pharmacies.rows, verification: verification.rows[0] ?? null };
  }
}
