# Alerts, reminders and the job queue: test report

Test files: `apps/backend/test/jobs.test.ts` (queue, trigger, handlers,
worker) and `apps/backend/test/alerts.test.ts` (the API through HTTP). Both
run against a real database with the three migrations applied.
Requirements: see `docs/architecture/alerts-and-jobs.md`.

SMS are faked: the handlers get a fake sender that records messages and can
fail on purpose. The queue tests use made-up job types, so on the shared
database they never take a real job.

## Traceability

| Requirement | Test(s) |
|-------------|---------|
| ALR-01 ask as a guest | a guest can ask to be told when a medicine is back; an alert for one pharmacy is fine when another one has it |
| ALR-02 no duplicates, nothing pointless | asking twice gives back the same alert; 409 when the medicine can already be reserved; an unknown medicine is 404 |
| ALR-03 one SMS per alert, then closed | back_in_stock tells every matching alert once, then stops them; an alert for another pharmacy is not told; running back_in_stock twice sends nothing more; if the boxes are gone again when the job runs, nobody is told; end to end: stock arrives, the patient gets an SMS |
| ALR-04 every way stock comes back | a batch going from empty to available queues one job; the last box coming back from a cancelled reservation counts; more boxes on a batch that already had some queue nothing; an expired batch never counts as back in stock |
| ALR-05 refill reminders | reminds 5 days before the box runs out; less than 5 days left: due at the next run; refill_reminders: a due reminder gets one SMS and moves to the next cycle; rejects impossible numbers |
| ALR-06 refilled | PATCH refilled moves the next reminder one cycle later; PATCH on a reminder that was overdue counts from today; PATCH refilled on a back-in-stock alert is refused |
| ALR-07 stop, and only the owner | DELETE stops it, and stopping twice is fine; GET shows it to the right phone only; a wrong phone can't change someone else's alert |
| JOB-01 each job once | two claims never get the same job; only the worker holding the job can complete it; the same dedup key twice makes one job |
| JOB-02 crashed worker | a job whose worker died goes back in the queue when its lease runs out |
| JOB-03 retries | a failed job comes back later, and is dead after its last attempt; a PermanentError is not retried; notify without a phone number is not retried; a job type with no handler fails instead of stopping the worker |
| JOB-04 SMS retried alone | a failing SMS is retried on its own, the alert work isn't redone |
| JOB-05 daily jobs once | the scheduler creates each daily job once, however many workers call it; refill_reminders run twice on the same day: still one SMS |
| JOB-06 no night SMS, no flood | the scheduler test (run at 08:00 UTC); after weeks without a worker: one SMS, and the next date is in the future |
| housekeeping | claim takes the oldest ready job, leases it, and leaves future jobs alone; cleanup removes old finished jobs and nothing else; notify sends to the patient's phone |

## How to run

```bash
npm run db:migrate          # applies 003_jobs_and_alerts.sql
cd apps/backend
npm install
npm test
```

## Results (2026-12-01)

`alerts.test.ts`:

```
  ✔ a guest can ask to be told when a medicine is back
  ✔ asking twice gives back the same alert
  ✔ 409 when the medicine can already be reserved
  ✔ an alert for one pharmacy is fine when another one has it
  ✔ an unknown medicine is 404
✔ POST /alerts back_in_stock
  ✔ reminds 5 days before the box runs out
  ✔ less than 5 days left: due at the next run
  ✔ rejects impossible numbers
✔ POST /alerts refill_reminder
  ✔ GET shows it to the right phone only
  ✔ PATCH refilled moves the next reminder one cycle later
  ✔ PATCH on a reminder that was overdue counts from today
  ✔ PATCH refilled on a back-in-stock alert is refused
  ✔ DELETE stops it, and stopping twice is fine
  ✔ a wrong phone can't change someone else's alert
✔ one alert
```

`jobs.test.ts`:

```
  ✔ the same dedup key twice makes one job
  ✔ claim takes the oldest ready job, leases it, and leaves future jobs alone
  ✔ two claims never get the same job
  ✔ only the worker holding the job can complete it
  ✔ a failed job comes back later, and is dead after its last attempt
  ✔ a PermanentError is not retried
  ✔ a job whose worker died goes back in the queue when its lease runs out
  ✔ cleanup removes old finished jobs and nothing else
✔ the queue
  ✔ a batch going from empty to available queues one job
  ✔ more boxes on a batch that already had some queue nothing
  ✔ an expired batch never counts as back in stock
  ✔ the last box coming back from a cancelled reservation counts
✔ the back-in-stock trigger
  ✔ back_in_stock tells every matching alert once, then stops them
  ✔ an alert for another pharmacy is not told
  ✔ running back_in_stock twice sends nothing more
  ✔ if the boxes are gone again when the job runs, nobody is told
  ✔ refill_reminders: a due reminder gets one SMS and moves to the next cycle
  ✔ refill_reminders run twice on the same day: still one SMS
  ✔ after weeks without a worker: one SMS, and the next date is in the future
  ✔ notify sends to the patient's phone
  ✔ notify without a phone number is not retried
✔ handlers
  ✔ end to end: stock arrives, the patient gets an SMS
  ✔ a failing SMS is retried on its own, the alert work isn't redone
  ✔ a job type with no handler fails instead of stopping the worker
  ✔ the scheduler creates each daily job once, however many workers call it
✔ the worker
```

Whole backend, one file after the other: **56 tests, 56 pass, 0 fail**
(17 reservations, 13 alerts, 26 jobs). The reservation tests didn't change,
apart from also deleting the jobs the new trigger creates for their test
pharmacy. Typecheck: no errors.

The worker was also started for real (`npm run worker`) for a few seconds:
it created that day's `refill_reminders` and `cleanup_jobs` once, ran both
(`done`, first try), and stopped cleanly on Ctrl+C (exit code 0). With the
database refusing connections it logged the errors and kept running instead
of crashing.

## Do the tests catch bugs?

Each rule was broken on purpose, the tests run, and the change undone.

| What was broken | Tests that failed |
|-----------------|-------------------|
| `complete` no longer checks which worker holds the job | 2 |
| Back-in-stock alerts not closed after the SMS | 1 |
| Stock not re-checked before telling patients | 1 |
| Failed jobs retried forever (never `dead`) | 1 |
| Wrong phone allowed on an alert | 2 |
| Pharmacy of the alert ignored | 1 |
| Late reminders not jumping to a future date | 1 |
| Trigger firing on every stock update | 1 |
| Dedup key removed from refill SMS | **0** |

The last one survived because a second guard already stops double
reminders: the reminder's next date is moved in the same transaction as the
SMS job is created, so a second run finds nothing due. The dedup key is a
backup for that guard, so no test can see it on its own. We kept it anyway.

## Environment and limits

- PostgreSQL 19 (PGlite 0.6.1, embedded) with PostGIS 3.7 and pg_trgm 1.6, the
  three migrations applied, on a laptop. **Not yet on Supabase.**
- That database takes one connection at a time, so the files ran one after
  the other and with `DATABASE_POOL_MAX=1`. "Two claims never get the same
  job" therefore checks the result, not two truly simultaneous claims; that
  part is `SKIP LOCKED`'s job, and is worth one run on Supabase with two
  workers.
- One handler test runs the real daily refill job, so on the shared database
  it would also send (print) any real reminders due at that moment.
