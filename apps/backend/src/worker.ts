// The background worker, a separate process from the API: `npm run worker`.
// Run as many as you like; they share the jobs table safely.
import os from "node:os";
import { createPool } from "./db";
import { logSender, makeHandlers } from "./jobs/handlers";
import { JobQueue } from "./jobs/queue";
import { scheduleTick } from "./jobs/scheduler";
import { Worker } from "./jobs/worker";

const pool = createPool();
// a dropped idle connection would otherwise crash the whole process
pool.on("error", (err) => console.error("[db] idle connection lost:", err.message));

const queue = new JobQueue(pool);
const worker = new Worker({
  id: `${os.hostname()}:${process.pid}`,
  queue,
  handlers: makeHandlers(pool, queue, logSender),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 2),
});

async function housekeeping(): Promise<void> {
  try {
    await scheduleTick(pool);
    const reaped = await queue.reapExpiredLeases();
    if (reaped > 0) console.warn(`[worker] put back ${reaped} job(s) whose worker died`);
  } catch (err) {
    console.error("[worker] housekeeping failed", err);
  }
}

worker.start();
void housekeeping();
const timer = setInterval(housekeeping, 30_000);
console.log("[worker] started");

async function shutdown(signal: string): Promise<void> {
  console.log(`[worker] ${signal}: finishing the current jobs...`);
  clearInterval(timer);
  await worker.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
