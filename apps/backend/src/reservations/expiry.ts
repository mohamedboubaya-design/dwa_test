import type { Pool } from "pg";

/**
 * Expires every hold whose time is up and gives its boxes back to the stock.
 * fn_expire_due_reservations locks rows with SKIP LOCKED, so two API servers
 * running this at the same time never expire the same reservation twice.
 */
export async function expireDueReservations(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ expired: number }>("SELECT fn_expire_due_reservations() AS expired");
  return rows[0].expired;
}

/** Runs expireDueReservations every intervalMs. Call the returned function to stop. */
export function startExpirySweep(pool: Pool, intervalMs = 60_000): () => void {
  let running = false;

  const timer = setInterval(async () => {
    if (running) return; // the previous sweep is still going
    running = true;
    try {
      const expired = await expireDueReservations(pool);
      if (expired > 0) console.log(`expired ${expired} reservation(s)`);
    } catch (err) {
      console.error("expiry sweep failed:", err);
    } finally {
      running = false;
    }
  }, intervalMs);

  return () => clearInterval(timer);
}
