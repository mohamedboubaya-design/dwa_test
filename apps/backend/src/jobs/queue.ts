import type { Pool, PoolClient } from "pg";

export interface Job<P = Record<string, unknown>> {
  id: string;
  type: string;
  payload: P;
  attempts: number;
  max_attempts: number;
}

export interface EnqueueOptions {
  runAt?: Date;
  dedupKey?: string; // a second job with the same key is ignored
  maxAttempts?: number;
}

// Thrown by a handler when trying again can't help (missing row, bad data).
export class PermanentError extends Error {}

// Retry after a random wait between 0 and min(1 h, 10 s × 2^attempts).
// The randomness stops a hundred failed jobs from all retrying at the same second.
const BACKOFF_BASE_SECONDS = 10;
const BACKOFF_CAP_SECONDS = 3600;

type Db = Pool | PoolClient;

/**
 * Add a job. Pass the client of an open transaction to make the job part of it:
 * if the transaction rolls back, the job never existed.
 * Returns null when a job with the same dedupKey already exists.
 */
export async function enqueue(db: Db, type: string, payload: object, opts: EnqueueOptions = {}): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, dedup_key, max_attempts)
     VALUES ($1, $2, COALESCE($3::timestamptz, now()), $4, $5)
     ON CONFLICT (dedup_key) DO NOTHING
     RETURNING id`,
    [type, JSON.stringify(payload), opts.runAt ?? null, opts.dedupKey ?? null, opts.maxAttempts ?? 5],
  );
  return rows[0]?.id ?? null;
}

export class JobQueue {
  constructor(private readonly pool: Pool) {}

  /**
   * Take the next ready job, or null. SKIP LOCKED means two workers asking at
   * the same moment get two different jobs instead of waiting for each other.
   * `types` limits it to some job types (a worker that only sends SMS, or a test).
   */
  async claim(workerId: string, leaseSeconds: number, types?: string[]): Promise<Job | null> {
    const { rows } = await this.pool.query<Job>(
      `UPDATE jobs
          SET status = 'running',
              attempts = attempts + 1,
              locked_by = $1,
              locked_until = now() + make_interval(secs => $2::float8)
        WHERE id = (
              SELECT id FROM jobs
               WHERE status = 'queued' AND run_at <= now()
                 AND ($3::text[] IS NULL OR type = ANY($3))
               ORDER BY run_at, id
               FOR UPDATE SKIP LOCKED
               LIMIT 1)
        RETURNING id, type, payload, attempts, max_attempts`,
      [workerId, leaseSeconds, types ?? null],
    );
    return rows[0] ?? null;
  }

  /** False if the job isn't ours anymore (our lease ran out and someone else took it). */
  async complete(job: Job, workerId: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE jobs
          SET status = 'done', finished_at = now(), locked_by = NULL, locked_until = NULL
        WHERE id = $1 AND status = 'running' AND locked_by = $2`,
      [job.id, workerId],
    );
    return res.rowCount === 1;
  }

  /** Put the job back for a later retry, or give up on it ('dead'). */
  async fail(job: Job, workerId: string, error: unknown): Promise<"queued" | "dead" | "lost"> {
    const message = error instanceof Error ? error.message : String(error);
    const giveUp = error instanceof PermanentError;
    const { rows } = await this.pool.query<{ status: "queued" | "dead" }>(
      `UPDATE jobs
          SET status = CASE WHEN $4 OR attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
              run_at = CASE WHEN $4 OR attempts >= max_attempts THEN run_at
                            ELSE now() + make_interval(secs => random() * least($5::float8, $6::float8 * 2 ^ attempts))
                       END,
              finished_at = CASE WHEN $4 OR attempts >= max_attempts THEN now() END,
              last_error = $3,
              locked_by = NULL,
              locked_until = NULL
        WHERE id = $1 AND status = 'running' AND locked_by = $2
        RETURNING status`,
      [job.id, workerId, message.slice(0, 1000), giveUp, BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS],
    );
    return rows[0]?.status ?? "lost";
  }

  /** Jobs whose worker crashed: their lease ran out, so they go back in the queue. */
  async reapExpiredLeases(): Promise<number> {
    const res = await this.pool.query(
      `UPDATE jobs
          SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
              finished_at = CASE WHEN attempts >= max_attempts THEN now() END,
              last_error = 'lease expired: the worker crashed or was too slow',
              locked_by = NULL,
              locked_until = NULL
        WHERE status = 'running' AND locked_until < now()`,
    );
    return res.rowCount ?? 0;
  }

  /** Forget finished jobs after a while so the table doesn't grow forever. */
  async cleanupFinished(days: number): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM jobs
        WHERE status IN ('done', 'dead') AND finished_at < now() - make_interval(days => $1::int)`,
      [days],
    );
    return res.rowCount ?? 0;
  }
}
