import type { Pool } from "pg";
import { enqueue } from "./queue";

/**
 * Every worker calls this every 30 s. The day in the dedup key means each daily
 * job is created once, however many workers are running.
 *
 * Hold expiry isn't here: the API already runs it every minute
 * (reservations/expiry.ts) and that's safe on several servers too.
 */
export async function scheduleTick(pool: Pool, now = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10); // "2026-12-01"

  await enqueue(pool, "refill_reminders", {}, {
    dedupKey: `refill_reminders:${day}`,
    runAt: new Date(`${day}T08:00:00Z`), // 09:00 in Algiers, nobody gets an SMS at night
  });
  await enqueue(pool, "cleanup_jobs", {}, { dedupKey: `cleanup_jobs:${day}` });
}
