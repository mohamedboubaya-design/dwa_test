# Alerts, reminders and the job queue: design

Owner: Backend 2. Code: `apps/backend/src/alerts/` (API) and
`apps/backend/src/jobs/` + `src/worker.ts` (worker). Database:
`database/migrations/003_jobs_and_alerts.sql`, on top of the existing
`stock_alerts_reminders` table.

This covers task 3 of Backend 2 (back-in-stock alerts and refill reminders
through a job queue and workers) and most of task 7 (the queue is safe on
two servers, each job runs once). Prescription image storage, the other
half of task 7, comes with the prescriptions task.

## Requirements covered

| ID     | Requirement |
|--------|-------------|
| ALR-01 | A patient (guest, by phone) can ask to be told when a medicine is back, at any pharmacy or at one pharmacy. |
| ALR-02 | Asking twice for the same medicine doesn't make two alerts; asking for something already available is refused. |
| ALR-03 | When stock comes back, every matching alert gets one SMS and is then closed. |
| ALR-04 | Stock "comes back" however it happens: a delivery, a cancelled reservation, an expired hold. |
| ALR-05 | A patient can set a refill reminder; it fires 5 days before the box runs out and then every cycle. |
| ALR-06 | Marking a reminder "refilled" moves the next one a full cycle later. |
| ALR-07 | A patient can stop an alert; only the phone that made it can see or change it. |
| JOB-01 | Each job runs once, even with several workers. |
| JOB-02 | A job whose worker crashes is picked up again. |
| JOB-03 | A failed job is retried with a growing wait, and given up after 5 tries (or at once if retrying can't help). |
| JOB-04 | A failed SMS is retried alone, without redoing the work that decided to send it. |
| JOB-05 | Daily jobs are created once per day however many workers run. |
| JOB-06 | No SMS at night, and no flood of late SMS after the worker was down. |

## The pieces

```
                 API (npm run dev)                      Worker (npm run worker, 1..n copies)
POST /alerts ──▶ stock_alerts_reminders                  ┌──────────────────────────────┐
                                                         │ loop: claim → run → complete │
pharmacy_stock ──trigger──▶ jobs: back_in_stock ───────▶ │       (or fail → retry/dead) │
scheduler (every 30 s) ───▶ jobs: refill_reminders ────▶ │ every 30 s: scheduler +      │
                                                         │   give back expired leases   │
       back_in_stock / refill_reminders ──▶ jobs: notify └──────────────────────────────┘
                                                notify ──▶ SMS (printed for now)
```

The worker is its own process so a slow SMS provider never slows the API,
and so it can be restarted or scaled on its own.

## Job states

```mermaid
stateDiagram-v2
    [*] --> queued: enqueue
    queued --> running: claim (FOR UPDATE SKIP LOCKED, lease)
    running --> done: handler ok
    running --> queued: handler failed, tries left (wait 0..min(1h, 10s × 2^tries))
    running --> dead: 5th failure, or PermanentError
    running --> queued: lease ran out (worker died), reaper
    done --> [*]: deleted after 7 days
    dead --> [*]: deleted after 7 days
```

## Stock comes back

```mermaid
sequenceDiagram
    participant P as Pharmacist / reservation
    participant DB as PostgreSQL
    participant W as Worker
    participant S as SMS

    P->>DB: UPDATE pharmacy_stock (0 → 3 available)
    Note over DB: trg_queue_back_in_stock:<br/>INSERT jobs back_in_stock<br/>(same transaction)
    W->>DB: claim back_in_stock
    W->>DB: BEGIN; still available? (else stop, alerts stay)
    W->>DB: matching alerts FOR UPDATE SKIP LOCKED
    W->>DB: one notify job per alert (dedup key = alert id)
    W->>DB: close those alerts; COMMIT
    W->>DB: claim notify
    W->>S: send SMS
    W->>DB: notify done
```

## Design decisions

1. **The queue is a PostgreSQL table, not Redis or RabbitMQ.** We already have
   Postgres. A job can be created in the same transaction as the change that
   causes it, so there's never a stock change without its job, or a job for a
   change that rolled back. At our volume (hundreds of jobs a day) a table is
   plenty.
2. **`FOR UPDATE SKIP LOCKED` to take a job.** Two workers asking at the same
   moment get two different jobs; neither waits for the other.
3. **Leases.** A taken job belongs to its worker until `locked_until` (5 min).
   If the worker dies, the next housekeeping round puts the job back. A worker
   that comes back late can't mark it done anymore (`locked_by` check). The
   handler is cut off at 80% of the lease so this almost never happens.
4. **At-least-once, made safe.** A job can run twice (crash after the SMS,
   before "done"). Every handler is written so running twice does no harm:
   dedup keys on the jobs it creates, alerts closed in the same transaction,
   reminder dates moved in the same transaction.
5. **A trigger finds "back in stock".** Stock changes in several places
   (Backend 1's stock API, `fn_close_reservation`, `fn_expire_due_reservations`).
   One trigger on `pharmacy_stock` covers all of them. It only fires when a
   batch goes from nothing to sell to something to sell, and the minute in its
   dedup key folds a burst of updates into one job.
6. **One `notify` job per SMS.** If the provider fails for one patient, only
   that SMS is retried. The decision ("who to tell") isn't made again.
7. **Back-in-stock alerts are used once.** After the SMS the alert closes, so a
   medicine going in and out of stock all day doesn't text the same person
   ten times. They can ask again.
8. **Reminders at 09:00 Algiers time, and no catch-up flood.** The daily job is
   scheduled for 08:00 UTC. If the worker was down for weeks, each overdue
   reminder sends one SMS and jumps to its next future date.
9. **Hold expiry stays in the API.** `reservations/expiry.ts` already runs
   every minute and is safe on several servers (`SKIP LOCKED` inside
   `fn_expire_due_reservations`). Moving it to the worker would change nothing
   for now.
10. **Same guest rules as reservations.** The phone ties alerts to a patient;
    a wrong phone gets the same 404 as an unknown id. `findOrCreatePatient`
    moved to `src/patients.ts` so both modules share it.

## Configuration

| Variable             | Default | Notes |
|----------------------|---------|-------|
| `WORKER_CONCURRENCY` | 2       | jobs one worker process runs at once |
| `DATABASE_POOL_MAX`  | 10      | keep it ≥ `WORKER_CONCURRENCY` + 1 |

To run more workers, start more processes (`npm run worker`); nothing else
changes.

## Known gaps

- **No SMS provider yet.** Messages are printed with the number partly hidden.
  Plugging one in is one object (`Sender` in `jobs/handlers.ts`).
- **Back-in-stock ignores distance.** An "any pharmacy" alert fires for the
  first pharmacy anywhere. The table has no location for the patient; using
  their wilaya would need a column (database).
- **The frontend still uses its mock** for alerts (`subscribeBackInStock`,
  `addRefillReminder`, `markRefilled`, `stopAlert`). The endpoints match those
  calls; the switch is on the frontend side.
- **No list endpoint.** The frontend keeps the ids of a guest's alerts; there's
  no "all alerts for this phone" on purpose, since anyone could type a number
  and see someone's medicines.
- **Dead jobs are only visible in the database** (`status = 'dead'`,
  `last_error`). A small admin view would help.
- Running the tests on the shared database also runs any real refill
  reminders that are due at that moment (one handler test runs the daily job).
  Harmless with demo data, but worth knowing.
