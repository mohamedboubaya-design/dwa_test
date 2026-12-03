# Ratings: test report

Test file: `apps/backend/test/ratings.test.ts`, through HTTP against a real
database. Each test makes its reservations with the real API and walks them
through the real lifecycle (confirm, ready, pick up) before rating.
Requirements: see `docs/architecture/ratings.md`.

## Traceability

| Requirement | Test(s) |
|-------------|---------|
| RAT-01 rate 1–5 with a comment | a patient rates a reservation they picked up; stars must be a whole number from 1 to 5, comments 500 characters at most |
| RAT-02 only after pickup, once | not before the boxes are picked up; one rating per reservation; two ratings at the same moment: one gets in |
| RAT-03 only the patient | someone else's phone can't rate it; an unknown reservation is 404; the pharmacy is taken from the reservation, not from the request |
| RAT-04 average updates | a patient rates a reservation they picked up; the pharmacy's average follows every rating |
| RAT-05 public, anonymous | average, count, and the latest comments, newest first, with nothing about who wrote them; a pharmacy nobody has rated yet; an unknown pharmacy is 404 |
| RAT-06 see my rating | the patient sees their rating; 404 when not rated yet, or for another phone |

## How to run

```bash
cd apps/backend
npm install
npm test
```

No new migration. The tests make their own pharmacies, medicine, batch and
patient, and delete everything at the end.

## Results (2026-12-02)

```
  ✔ a patient rates a reservation they picked up
  ✔ the pharmacy's average follows every rating
  ✔ not before the boxes are picked up
  ✔ one rating per reservation
  ✔ two ratings at the same moment: one gets in
  ✔ someone else's phone can't rate it
  ✔ an unknown reservation is 404
  ✔ stars must be a whole number from 1 to 5, comments 500 characters at most
  ✔ the pharmacy is taken from the reservation, not from the request
✔ POST /reservations/:id/rating
  ✔ the patient sees their rating
  ✔ 404 when not rated yet, or for another phone
✔ GET /reservations/:id/rating
  ✔ average, count, and the latest comments, newest first, with nothing about who wrote them
  ✔ a pharmacy nobody has rated yet
  ✔ an unknown pharmacy is 404
✔ GET /pharmacies/:id/ratings
```

Whole backend, one file after the other: **31 tests, 31 pass, 0 fail**
(17 reservations, 14 ratings). Typecheck: no errors.

## Do the tests catch bugs?

| What was broken | Tests that failed |
|-----------------|-------------------|
| Patient's phone not checked | 2 |
| "Already rated" no longer turned into 409 | 2 |
| Public reviews include the patient's id | 1 |
| Ratings without a comment listed in the reviews | 1 |
| Average sent as text instead of a number | 1 |
| API "whole number 1–5" check removed | 1 |
| API "completed" check removed | **0** |
| Database "Cannot rate" message not mapped | **0** |
| Both of the two above together | 1 |

The two zeros are expected: "only after pickup" has two locks, the API check
and the database trigger, and each one alone gives the same 409. With both
removed, the tests fail. Removing the API star check also showed that the
database rounds 3.5 to 4 by itself, so the API check is the only thing
stopping half stars; the test catches that.

Testing found one real bug, now fixed: the database's star-range error came
back as `409 insufficient_stock`. It's now `400 validation_failed`.

## Environment and limits

PostgreSQL 19 (PGlite 0.6.1, embedded) with PostGIS 3.7 and pg_trgm 1.6,
migrations 001 and 002, one connection, files one after the other. **Not
yet on Supabase.** With one connection, "two ratings at the same moment"
checks the result; the UNIQUE index decides when they really overlap.
