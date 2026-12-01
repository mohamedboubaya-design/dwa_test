import path from "node:path";
import dotenv from "dotenv";
import { Pool, PoolClient } from "pg";

dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export function createPool(connectionString = process.env.DATABASE_URL): Pool {
  if (!connectionString) throw new Error("DATABASE_URL is not set");

  // Supabase needs SSL; a local Postgres usually does not have it enabled.
  const ssl = process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false };
  const max = Number(process.env.DATABASE_POOL_MAX ?? 10);
  return new Pool({ connectionString, ssl, max });
}

/** Runs fn inside BEGIN/COMMIT and rolls back if it throws. */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
