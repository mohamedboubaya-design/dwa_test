# Payments: test report

Test files: `apps/backend/test/payments.test.ts` (integration tests through
HTTP against a real database) and `apps/backend/test/chargily.test.ts`
(unit tests, no database, no network).
Requirements: see `docs/architecture/payments.md`.

Chargily itself is never called. The integration tests use a fake provider
that can also pretend to be down, and the unit tests replace `fetch`. The
webhooks in the tests are signed for real, with the same HMAC Chargily
uses, so the signature check is tested and not bypassed.

## Traceability

| Requirement | Test(s) |
|-------------|---------|
| PAY-01 start a payment | creates a pending payment and returns the Chargily page; creates a checkout on the test API with the server's amount |
| PAY-02 same phone only | another phone number gets 404, the same as an unknown reservation; rejects a bad body |
| PAY-03 only payable reservations | a reservation made without a deposit can't be paid; a hold that has run out can't be paid; a deposit that is already paid is refused |
| PAY-04 no second payment | a second click reuses the same payment and the same Chargily page; two clicks at the same moment still make one payment; Chargily down: 502, and the next click works |
| PAY-05 signed webhook only | a wrong signature is refused and changes nothing; a missing signature is refused; 503 when no Chargily key is configured; all 5 `isValidSignature` unit tests |
| PAY-06 paid confirms the hold | checkout.paid marks the payment paid and confirms the hold |
| PAY-07 idempotent webhook | the same event delivered twice changes nothing the second time; the same event delivered twice at once is applied once; a late 'failed' can't undo a payment |
| PAY-08 retry after failure | checkout.failed marks the payment failed and keeps the hold; after a failed payment, the next click starts a new one |
| PAY-09 late money kept | paid after the hold ran out: recorded, flagged for refund, hold not revived |
| PAY-10 demo mode | the demo page settles the payment but never marks it verified; demo-settle doesn't exist when Chargily is configured; no key means the demo page, never real money; points to the frontend test page with the ids it needs |
| PAY-11 server sets the amount | creates a pending payment and returns the Chargily page; creates a checkout on the test API with the server's amount |
| Chargily errors | the four "→ 502 payment_provider_error" tests; Chargily's error text is not passed on |
| Config is safe by default | a key without CHARGILY_MODE uses Chargily's test environment; live only when asked for explicitly |
| Odd webhooks | an unknown checkout id gets 404, so Chargily retries; other event types are acknowledged and ignored |

## How to run

```bash
npm run db:migrate          # once, at the repo root
cd apps/backend
npm install
npm test                    # reservations + payments + chargily
```

The payment tests make their own pharmacy, medicine, batch and phone
number (different from the reservation tests), and delete it all at the
end, so they're safe on the shared database.

## Results (2026-12-01)

Integration (`payments.test.ts`):

```
  ✔ creates a pending payment and returns the Chargily page
  ✔ a second click reuses the same payment and the same Chargily page
  ✔ two clicks at the same moment still make one payment
  ✔ another phone number gets 404, the same as an unknown reservation
  ✔ a reservation made without a deposit can't be paid
  ✔ a hold that has run out can't be paid
  ✔ after a failed payment, the next click starts a new one
  ✔ a deposit that is already paid is refused
  ✔ Chargily down: 502, and the next click works
  ✔ rejects a bad body
✔ POST /payments/checkout
  ✔ checkout.paid marks the payment paid and confirms the hold
  ✔ the same event delivered twice changes nothing the second time
  ✔ the same event delivered twice at once is applied once
  ✔ a late 'failed' can't undo a payment
  ✔ checkout.failed marks the payment failed and keeps the hold
  ✔ paid after the hold ran out: recorded, flagged for refund, hold not revived
  ✔ a wrong signature is refused and changes nothing
  ✔ a missing signature is refused
  ✔ an unknown checkout id gets 404, so Chargily retries
  ✔ other event types are acknowledged and ignored
  ✔ 503 when no Chargily key is configured
✔ POST /payments/webhook
  ✔ the demo page settles the payment but never marks it verified
  ✔ demo-settle doesn't exist when Chargily is configured
✔ demo payments
```

Unit (`chargily.test.ts`):

```
  ✔ accepts the signature Chargily would send
  ✔ refuses a body changed by one character
  ✔ refuses a signature made with another key
  ✔ refuses a missing, empty or garbage signature without throwing
  ✔ the same JSON with different spacing is a different body
✔ isValidSignature
  ✔ no key means the demo page, never real money
  ✔ a key without CHARGILY_MODE uses Chargily's test environment
  ✔ live only when asked for explicitly
✔ providerFromEnv
  ✔ points to the frontend test page with the ids it needs
✔ DemoProvider
  ✔ creates a checkout on the test API with the server's amount
  ✔ live keys go to the live API
  ✔ Chargily unreachable → 502 payment_provider_error
  ✔ Chargily answers 401 → 502 payment_provider_error
  ✔ Chargily answers without a checkout url → 502 payment_provider_error
  ✔ Chargily answers with something that isn't JSON → 502 payment_provider_error
  ✔ Chargily's error text is not passed on
✔ ChargilyProvider
```

Whole backend, one file after the other:
**56 tests, 56 pass, 0 fail** (17 reservations, 23 payments, 16 Chargily).
Typecheck (`npm run typecheck`): no errors.

## Do the tests actually catch bugs?

A test that never fails proves nothing, so each important rule was broken
on purpose, the tests were run, and the code was put back.

| What was broken | Tests that failed |
|-----------------|-------------------|
| Removed the "only change a pending payment" line (idempotency) | 3 |
| Webhook signature no longer checked | 2 |
| Phone number no longer compared | 1 |
| Reservation confirmed even after the hold ended | 1 |
| Signature check replaced by "any non-empty signature" | 5 |
| Deposit check removed (2-hour reservations payable) | 1 |

Every change was caught. After undoing them, all 56 pass again.

## Environment and limits

- The run used PostgreSQL 19 (PGlite 0.6.1, embedded) with PostGIS 3.7 and
  pg_trgm 1.6 and both migrations applied, on a laptop. Not on Supabase yet. Someone
  should run `npm test` once on the team database before merging.
- That local database takes one connection at a time, so the files were run
  one after the other (`--test-concurrency=1`). Plain `npm test` runs them
  in parallel, which the local database can't handle but Supabase can.
- With one connection (`DATABASE_POOL_MAX=1`), the two "at the same moment"
  tests reach the database one after the other. They check the outcome
  (one payment, one `paid` + one `duplicate`), not the row lock itself. The
  locks (`FOR UPDATE`) are what keep that true when requests really overlap.
- Real Chargily was not called. A manual test with a Chargily test key and
  a tunnel for the webhook is still to do once the frontend is wired.
