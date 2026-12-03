import type { Handler } from "./handlers";
import type { Job, JobQueue } from "./queue";

export interface WorkerOptions {
  id: string; // unique per process, e.g. "hostname:pid"
  queue: JobQueue;
  handlers: Record<string, Handler>;
  types?: string[]; // only take these job types (default: all)
  concurrency?: number;
  leaseSeconds?: number;
  pollMs?: number; // how long to wait when the queue is empty
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Worker {
  private running = false;
  private loops: Promise<void>[] = [];
  private readonly concurrency: number;
  private readonly leaseSeconds: number;
  private readonly pollMs: number;

  constructor(private readonly opts: WorkerOptions) {
    this.concurrency = opts.concurrency ?? 2;
    this.leaseSeconds = opts.leaseSeconds ?? 300;
    this.pollMs = opts.pollMs ?? 2000;
  }

  start(): void {
    this.running = true;
    for (let i = 0; i < this.concurrency; i++) this.loops.push(this.loop());
  }

  /** Stop taking jobs, and wait for the ones already started. */
  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let job: Job | null = null;
      try {
        job = await this.opts.queue.claim(this.opts.id, this.leaseSeconds, this.opts.types);
      } catch (err) {
        console.error("[worker] could not reach the database", err);
      }
      if (job) await this.runOne(job);
      else await sleep(this.pollMs);
    }
  }

  async runOne(job: Job): Promise<void> {
    const handler = this.opts.handlers[job.type];
    try {
      if (!handler) throw new Error(`no handler for job type "${job.type}"`);
      // give up before the lease ends, so no other worker starts the same job meanwhile
      await withTimeout(handler(job), this.leaseSeconds * 800);
      if (!(await this.opts.queue.complete(job, this.opts.id))) {
        console.warn(`[worker] job ${job.id} finished after its lease ran out`);
      }
    } catch (err) {
      const outcome = await this.opts.queue.fail(job, this.opts.id, err).catch(() => "lost");
      console.error(`[worker] job ${job.id} (${job.type}) failed, now ${outcome}:`, err instanceof Error ? err.message : err);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
