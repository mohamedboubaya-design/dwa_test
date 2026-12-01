# Reservations: test report

Test file: `apps/backend/test/reservations.test.ts` (Node test runner,
integration tests through HTTP against a real database).
Requirements: see `docs/architecture/reservations.md`.

## Traceability

| Requirement | Test(s) |
|-------------|---------|
| RES-01 reserve as a guest | holds the boxes on the batch that expires first; the same phone number is the same patient, whatever the format |
| RES-02 single, non-expired, soonest batch | holds the boxes on the batch that expires first; moves to the next batch when the first one is short; skips expired batches; returns 409 when no single batch has enough boxes |
| RES-03 2 h / 4 h hold | holds the boxes on the batch that expires first (2 h); a deposit gives a 4-hour hold |
| RES-04 last box never reserved twice | only one of several simultaneous requests gets the last box (+ `npm run db:test`, test 2) |
| RES-05 6-digit pickup code | holds the boxes on the batch that expires first |
| RES-06 lifecycle | pending → confirmed → ready → completed; illegal transitions return 409 and change nothing; PATCH only accepts the two forward steps; an expired reservation can no longer be picked up |
| RES-07 stock follows the status | pending → … → completed takes the boxes out of stock; cancelling gives the boxes back; holds that ran out expire and give their boxes back |
| RES-08 automatic expiry | holds that ran out expire and give their boxes back |
| RES-09 pharmacy inbox | the pharmacy inbox lists active reservations by default |
| RES-10 input validation | rejects invalid input; PATCH only accepts the two forward steps; unknown reservations are 404 |

## How to run

```bash
npm run db:migrate          # once, at the repo root
cd apps/backend
npm install
npm test
```

The tests create their own pharmacy, medicine and two batches, and delete
everything at the end, so they can run on a shared database.

## Results (2026-11-29)

```
✔ POST /reservations
  ✔ holds the boxes on the batch that expires first
  ✔ a deposit gives a 4-hour hold
  ✔ moves to the next batch when the first one is short
  ✔ skips expired batches
  ✔ returns 409 when no single batch has enough boxes
  ✔ the same phone number is the same patient, whatever the format
  ✔ only one of several simultaneous requests gets the last box
  ✔ rejects invalid input
✔ reservation lifecycle
  ✔ pending → confirmed → ready → completed takes the boxes out of stock
  ✔ cancelling gives the boxes back
  ✔ illegal transitions return 409 and change nothing
  ✔ PATCH only accepts the two forward steps
  ✔ holds that ran out expire and give their boxes back
  ✔ an expired reservation can no longer be picked up
  ✔ unknown reservations are 404
✔ reading reservations
  ✔ GET /reservations/:id includes the pharmacy and medicine
  ✔ the pharmacy inbox lists active reservations by default
tests 17, pass 17, fail 0
```

Typecheck (`npm run typecheck`): no errors.

To check that the tests can fail, the batch order was reversed on purpose
(`ORDER BY expiry_date DESC`): 5 tests failed, then the change was undone.

## Environment and limits

The run above used PostgreSQL 19 (PGlite 0.6, embedded) with PostGIS 3.7 and pg_trgm and both
migrations applied, with one database connection. With one connection the
"last box" requests are handled one after the other, so this run checks the
result (1 success, 7 refused, stock correct) but not the row lock itself.
The row lock is covered by `npm run db:test` (10 concurrent calls to
`fn_create_reservation`). The tests should be run again on the team's
PostgreSQL / Supabase database, and in CI once it is set up.
