# Prescriptions: test report

Test files: `apps/backend/test/prescriptions.test.ts` (the API through HTTP,
real database, images in a temporary folder) and
`apps/backend/test/storage.test.ts` (unit tests, no database, no network).
Requirements: see `docs/architecture/prescriptions.md`.

## Traceability

| Requirement | Test(s) |
|-------------|---------|
| RX-01 send a prescription | 201, the image is stored, the row says 'uploaded'; missing wilaya or bad phone → 400 |
| RX-02 real images, 5 MB | a file that isn't a photo is refused, and nothing is stored; a photo over the limit gets 413, not a crash; recognises JPEG, PNG and WebP from their first bytes; anything else is refused, whatever the label says; the real type wins over the label; more than 5 MB is refused with 413; not a data URL at all |
| RX-03 pharmacist inbox | shows open prescriptions of its own wilaya, without the patient's contact; the wilaya match ignores upper/lower case; tells the pharmacy which ones it has already answered |
| RX-04 answer and refer | 201, and the prescription becomes 'answered'; referral rules: not to yourself, not when you have everything, not to a pharmacy that doesn't exist |
| RX-05 once, own wilaya, own pharmacist | several pharmacies can answer, each one once; two answers from the same pharmacy at the same moment: one gets in; a pharmacy in another wilaya can't answer; only the pharmacy's own pharmacist can answer for it; an unknown prescription is 404 |
| RX-06 patient sees answers | shows the answers with each pharmacy, and a working image link; another phone gets 404 |
| RX-07 close | closed, closing twice is fine, and another phone can't; a closed prescription can't be answered |
| RX-08 private images | a tampered image link gets 403; a fresh signed link gives the file back; an expired link gives nothing; changing the expiry or the file name breaks the signature; a key can't climb out of the folder; upload goes to the private bucket with the service key; a signed link asks for a short expiry and comes back absolute; storage down or refusing → 502 |
| RX-09 no orphan images | the image already uploaded is deleted again; a file that isn't a photo is refused, and nothing is stored |
| Body limits | a photo over the limit gets 413, not a crash; other routes still refuse big bodies |

## How to run

```bash
npm run db:migrate          # applies 004_prescriptions.sql
cd apps/backend
npm install
npm test
```

The API tests make three pharmacies (two in Alger, one in Oran) with their
pharmacists, and delete everything at the end, images included.

## Results (2026-12-02)

`prescriptions.test.ts`:

```
  ✔ 201, the image is stored, the row says 'uploaded'
  ✔ a file that isn't a photo is refused, and nothing is stored
  ✔ a photo over the limit gets 413, not a crash
  ✔ missing wilaya or bad phone → 400
  ✔ other routes still refuse big bodies
✔ the patient sends a prescription
  ✔ shows the answers with each pharmacy, and a working image link
  ✔ another phone gets 404
  ✔ a tampered image link gets 403
✔ the patient's view
  ✔ shows open prescriptions of its own wilaya, without the patient's contact
  ✔ the wilaya match ignores upper/lower case
  ✔ tells the pharmacy which ones it has already answered
✔ the pharmacist's inbox
  ✔ 201, and the prescription becomes 'answered'
  ✔ several pharmacies can answer, each one once
  ✔ two answers from the same pharmacy at the same moment: one gets in
  ✔ a pharmacy in another wilaya can't answer
  ✔ only the pharmacy's own pharmacist can answer for it
  ✔ referral rules: not to yourself, not when you have everything, not to a pharmacy that doesn't exist
  ✔ a closed prescription can't be answered
  ✔ an unknown prescription is 404
✔ the pharmacist answers
  ✔ closed, closing twice is fine, and another phone can't
✔ the patient closes it
```

`storage.test.ts`:

```
  ✔ recognises JPEG, PNG and WebP from their first bytes
  ✔ anything else is refused, whatever the label says
  ✔ the real type wins over the label
  ✔ more than 5 MB is refused with 413
  ✔ not a data URL at all
✔ what kind of file is it
  ✔ a fresh signed link gives the file back
  ✔ an expired link gives nothing
  ✔ changing the expiry or the file name breaks the signature
  ✔ a key can't climb out of the folder
✔ LocalImageStore
  ✔ upload goes to the private bucket with the service key
  ✔ a signed link asks for a short expiry and comes back absolute
  ✔ storage down or refusing → 502
✔ SupabaseImageStore
  ✔ the image already uploaded is deleted again
✔ saving a prescription fails halfway
```

Whole backend, one file after the other: **50 tests, 50 pass, 0 fail**
(17 reservations, 20 prescriptions, 13 storage). Typecheck: no errors.

## Do the tests catch bugs?

Each rule was broken on purpose, the tests run, and the change undone.

| What was broken | Tests that failed |
|-----------------|-------------------|
| File type taken from the browser's label instead of the bytes | 3 |
| Wilaya not checked when answering | 1 |
| Any pharmacist can answer for any pharmacy | 1 |
| A closed prescription can still be answered | 1 |
| Image not deleted when saving the row fails | 1 |
| Image link signature doesn't cover the expiry | 2 |
| Patient's phone not checked | 2 |
| Inbox shows every wilaya | 1 |
| Referral to yourself allowed (API check removed) | **0** |
| 8 MB body limit for every route | 1 |

9 of 10 caught. The self-referral one wasn't, and that's expected: with the
API check removed, the database `CHECK` from migration 004 refuses it and the
API answers the same 400. That rule has two locks; the tests see one.
(Running this check found a real bug: that database error used to come back
as `409 insufficient_stock`. It now maps to `400 validation_failed`.)

## Environment and limits

- PostgreSQL 19 (PGlite 0.6.1, embedded) with PostGIS 3.7 and pg_trgm 1.6,
  started fresh with migrations 001, 002 and 004 only (this branch doesn't
  have 003 from the alerts PR). **Not yet on Supabase.**
- One connection, files one after the other. "Two answers at the same moment"
  therefore checks the result; the unique index is what decides when they
  truly overlap.
- **Supabase Storage itself was not called**: those tests check our requests
  and our handling of its answers with a fake `fetch`. A manual upload with
  the team's service key and a private bucket is still to do.
