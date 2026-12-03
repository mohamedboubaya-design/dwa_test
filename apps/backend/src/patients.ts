import type { PoolClient } from "pg";

/**
 * Patients have no accounts: the phone number (already normalized to +213...)
 * is what ties their reservations and alerts together. The name is optional
 * for alerts, so an existing name is only replaced when a new one is given.
 */
export async function findOrCreatePatient(client: PoolClient, phone: string, fullName?: string): Promise<string> {
  const existing = await client.query<{ id: string }>(
    `UPDATE users
     SET full_name = COALESCE($2, full_name), law_18_07_consent_at = now()
     WHERE id = (
       SELECT id FROM users
       WHERE role = 'patient' AND phone = $1
       ORDER BY created_at
       LIMIT 1
     )
     RETURNING id`,
    [phone, fullName ?? null],
  );
  if (existing.rowCount) return existing.rows[0].id;

  // users.email is NOT NULL UNIQUE, so guests get a placeholder address that
  // can never sign in. Deriving it from the phone also makes this insert safe
  // when two first requests from the same number arrive at once.
  const email = `guest-${phone.replace(/\D/g, "")}@guest.dwa.invalid`;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, full_name, phone, law_18_07_consent_at)
     VALUES ($1, '!', 'patient', COALESCE($2, 'Patient'), $3, now())
     ON CONFLICT (email) DO UPDATE SET full_name = COALESCE($2, users.full_name)
     RETURNING id`,
    [email, fullName ?? null, phone],
  );
  return inserted.rows[0].id;
}
