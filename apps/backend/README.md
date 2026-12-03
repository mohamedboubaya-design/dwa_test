# DWA backend

Express + TypeScript API on top of the PostgreSQL schema in `database/`.

## Running

```bash
cd apps/backend
npm install
npm run dev        # http://localhost:4000
npm run worker     # background jobs (alerts, reminders), in a second terminal
```

It reads `DATABASE_URL` from the `.env` at the repo root. Other settings:

| Variable            | Default | Notes                                        |
|---------------------|---------|----------------------------------------------|
| `PORT`              | 4000    |                                              |
| `DATABASE_SSL`      | on      | set to `false` for a local Postgres          |
| `DATABASE_POOL_MAX` | 10      |                                              |
| `WORKER_CONCURRENCY` | 2      | jobs one worker runs at the same time        |
| `CHARGILY_SECRET_KEY` | none  | without it, payments use the demo page       |
| `CHARGILY_MODE`     | test    | `live` only with live keys                   |
| `FRONTEND_URL`      | http://localhost:3000 | where Chargily sends the patient back |
| `SUPABASE_SERVICE_ROLE_KEY` | none | with `SUPABASE_URL`: images go to Supabase Storage |
| `PRESCRIPTIONS_BUCKET` | prescriptions | a private bucket                     |
| `FILES_SECRET`      | random  | signs local image links (no Supabase)        |
| `UPLOADS_DIR`       | `.uploads/` | where local images go                    |

## Tests

```bash
npm test
```

Most tests are integration tests: they need a database with the migrations
applied (`npm run db:migrate` at the root). They create their own pharmacy,
medicine and batches and delete them at the end. `test/chargily.test.ts` is
unit tests only (no database, no network).

## Reservations

Stock locking and the status rules live in the database
(`fn_create_reservation`, `fn_close_reservation`, `trg_reservation_state_machine`);
the API validates input, picks the batch and maps database errors to HTTP codes.

| Method | Path                               | Body                                                                  |
|--------|------------------------------------|-----------------------------------------------------------------------|
| POST   | `/reservations`                    | `pharmacy_id, medicine_id, quantity (1-5), full_name, phone, with_deposit` |
| GET    | `/reservations/:id`                | reservation with pharmacy, medicine and batch                         |
| GET    | `/pharmacies/:id/reservations`     | `?status=a,b` (defaults to the three active statuses)                 |
| PATCH  | `/reservations/:id`                | `status: confirmed_held \| ready_for_pickup`                          |
| POST   | `/reservations/:id/close`          | `status: completed \| cancelled`                                      |

Status flow:

```
pending_payment -> confirmed_held -> ready_for_pickup -> completed
       \                 \                  \
        +-----------------+------------------+--> cancelled | expired
```

A deposit gives a 4-hour hold, otherwise 2 hours. Every 60 seconds the server
calls `fn_expire_due_reservations()` (`src/reservations/expiry.ts`), which
expires holds that ran out and gives their boxes back.

Design and diagrams: `docs/architecture/reservations.md`.
Test report: `docs/testing/reservations-test-report.md`.

Errors come back as `{ "error": code, "message": text }`:

| Status | `error`                                    |
|--------|--------------------------------------------|
| 400    | `validation_failed`                        |
| 404    | `not_found`                                |
| 409    | `insufficient_stock`, `expired_batch`, `illegal_transition` |

## Pharmacist accounts

Only pharmacists have accounts; patients stay guests. Code: `src/auth/`.

| Method | Path              | Body                                                                 |
|--------|-------------------|----------------------------------------------------------------------|
| POST   | `/auth/sign-up`   | `full_name, email, phone, password, license_number, license_file, pharmacy: { name, wilaya, commune, address, phone, location: { lat, lng }, opening_hours }` |
| POST   | `/auth/sign-in`   | `email, password`                                                    |
| POST   | `/auth/sign-out`  |                                                                      |
| GET    | `/auth/me`        | the signed-in account                                                |

Sign-up creates the `users` row (role `pharmacist`), the `pharmacist_verifications`
row (`pending` until an admin reviews it) and the pharmacy it owns, in one
transaction, then signs the pharmacist in. Sign-up, sign-in and `/auth/me` all
return `{ user, pharmacies, verification }`.

**Licence document.** `license_file` is the file as a data URL, what
`FileReader.readAsDataURL(file)` gives (`"data:application/pdf;base64,…"`).
PDF, JPEG, PNG or WebP, at most 5 MB, the same limit as the sign-up form; the
type is checked from the file's bytes, not its name. It goes through the same
store as prescription images (`src/storage/images.ts`), in its own private
bucket, `LICENCES_BUCKET` (default `licences`; create it in Supabase with
"Public" off), or in `.uploads/` without Supabase keys. Its key,
`licences/<user id>/licence.<ext>`, is saved in
`pharmacist_verifications.document_storage_path`. If sign-up fails after the
upload, the file is deleted; if the upload fails, no account is created
(`502 storage_error`). Sign-up accepts bodies up to 8 MB; every other route
keeps the 100 kB default.

The session is a JWT (HS256) in an httpOnly, `SameSite=Lax` cookie named
`dwa_session` that lasts 12 hours. Passwords are hashed with scrypt. Both use
`node:crypto`, so there are no extra packages.

| Variable         | Notes                                                                 |
|------------------|-----------------------------------------------------------------------|
| `SESSION_SECRET` | at least 32 characters; required in production. Without it, development uses a random one and everyone is signed out when the server restarts. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `LICENCES_BUCKET` | default `licences`: the private bucket for licence documents (Supabase settings as for prescriptions) |

To protect a route, add the `signedIn` middleware from `app.ts` to it, then
call `assertOwnsPharmacy(pool, signedInUser(req), pharmacyId)` from
`src/auth/session.ts` before touching a pharmacy's data.

The demo pharmacists from the database seed have placeholder passwords and
can't sign in; create an account with `/auth/sign-up` instead.

## Pharmacy stock (dashboard)

Every route needs a signed-in pharmacist who owns the pharmacy or batch.
Stock is per batch (`pharmacy_stock`): each row has its own expiry date and
quantity. Code: `src/stock/`.

| Method | Path                     | Body                                                                          |
|--------|--------------------------|-------------------------------------------------------------------------------|
| GET    | `/pharmacies/:id/stock`  | the pharmacy's batches with medicine name, available boxes and `stock_status` |
| POST   | `/pharmacies/:id/stock`  | `medicine_id, batch_barcode, production_date, expiry_date, total_quantity, price_dzd, low_stock_threshold` |
| PATCH  | `/stock/:id`             | `total_quantity` (the + / − buttons)                                          |
| DELETE | `/stock/:id`             | returns the deleted batch                                                     |
| GET    | `/medicines?q=…`         | search the national catalogue by name, active ingredient or barcode (for the "add a batch" picker) |

| Status | `error`                  | When                                                        |
|--------|--------------------------|-------------------------------------------------------------|
| 401    | `unauthorized`           | no valid session cookie                                     |
| 401    | `invalid_credentials`    | wrong email or password (the same for both)                 |
| 403    | `forbidden`              | the pharmacy belongs to another account                     |
| 409    | `email_taken`            | sign-up with an email that already has an account           |
| 409    | `unique_violation`       | licence number already registered, or the same batch twice  |
| 409    | `check_violation`        | total set below the boxes reservations are holding          |
| 409    | `foreign_key_violation`  | deleting a batch that reservations point at                 |
| 413    | `too_large`              | body over the limit (8 MB for sign-up, 100 kB elsewhere)    |
| 502    | `storage_error`          | the licence document couldn't be stored; nothing was created |

Tests: `test/auth.test.ts` and `test/stock.test.ts` need the database, like the
reservation tests; they keep licence documents in memory, never in the real
bucket. `test/auth-crypto.test.ts` and `test/licence.test.ts` need neither:
`npx tsx --test test/auth-crypto.test.ts test/licence.test.ts`.

## Alerts and background jobs

Patients can ask to be told when a medicine is back in stock, or to be
reminded before their treatment runs out. The SMS go out from a separate
process, the worker (`npm run worker`), through the `jobs` table
(`database/migrations/003_jobs_and_alerts.sql`).

| Method | Path          | Body                                                                 |
|--------|---------------|----------------------------------------------------------------------|
| POST   | `/alerts`     | `type: back_in_stock`, `medicine_id, phone`, optional `pharmacy_id, full_name` |
| POST   | `/alerts`     | `type: refill_reminder`, `medicine_id, phone, refill_interval_days, days_left` |
| GET    | `/alerts/:id` | `?phone=`                                                            |
| PATCH  | `/alerts/:id` | `phone, refilled: true` (a new box was bought)                       |
| DELETE | `/alerts/:id` | `phone`                                                              |

How it fits together:

```
stock comes back  -> trigger queues 'back_in_stock'  -> worker finds the alerts -> 'notify' job per patient -> SMS
every day 09:00   -> scheduler queues 'refill_reminders' -> due reminders        -> 'notify' job per patient -> SMS
```

- A wrong phone gets the same 404 as an unknown alert.
- Back-in-stock alerts are used once; reminders repeat every `refill_interval_days`.
- Several workers can run at once: jobs are taken with `FOR UPDATE SKIP LOCKED`,
  a job whose worker dies comes back when its lease ends, and failed jobs are
  retried with a growing wait, up to 5 times.
- No SMS provider yet: the worker prints the messages (number partly hidden).

Design: `docs/architecture/alerts-and-jobs.md`.
Test report: `docs/testing/alerts-and-jobs-test-report.md`.

## Payments (reservation deposit)

A reservation made with `with_deposit: true` gets a 4-hour hold and waits in
`pending_payment` until its 100 DZD deposit is paid through Chargily.

| Method | Path                         | Body / notes                                                     |
|--------|------------------------------|------------------------------------------------------------------|
| POST   | `/payments/checkout`         | `reservation_id, phone` → `{ payment_id, checkout_url, mode }`   |
| POST   | `/payments/webhook`          | called by Chargily, signed (`signature` header, HMAC-SHA256)    |
| GET    | `/payments/:id`              | the payments row, for the page that waits for confirmation      |
| POST   | `/payments/:id/demo-settle`  | `outcome: paid \| failed`; only without `CHARGILY_SECRET_KEY`   |

```
patient clicks "pay"  -> POST /payments/checkout -> payments row 'pending' -> Chargily page
Chargily              -> POST /payments/webhook  -> payment 'paid' + reservation 'confirmed_held'
```

- The webhook is the only thing that marks a deposit paid. The browser coming
  back on the success URL proves nothing.
- The phone number must match the reservation's; otherwise the answer is 404.
- A second click reuses the pending payment and the same Chargily page.
- The webhook is idempotent: the payment row is locked and only a `pending`
  payment changes, so a repeated delivery returns `duplicate` and does nothing.
- If the money arrives after the hold ran out, the payment is still recorded
  as `paid`, the reservation is not revived and the outcome is
  `paid_needs_refund` (refund by hand, then set the row to `refunded`).
- Set the webhook URL in the Chargily dashboard to `<api>/payments/webhook`.

Design and diagrams: `docs/architecture/payments.md`.
Test report: `docs/testing/payments-test-report.md`.

Payment errors: 409 `not_payable` (no deposit, hold over, not pending),
409 `already_paid`, 403 `bad_signature`, 502 `payment_provider_error`,
503 when the webhook has no key.

## Prescriptions

A patient sends a photo of their prescription; the pharmacies of their
wilaya answer whether they have it, have part of it, or don't, and can
refer them to another pharmacy.

| Method | Path                            | Body / notes                                                        |
|--------|---------------------------------|---------------------------------------------------------------------|
| POST   | `/prescriptions`                | `phone, wilaya, image` (data URL, JPEG/PNG/WebP, 5 MB), optional `notes, full_name` |
| GET    | `/prescriptions/:id`            | `?phone=`; the prescription, an image link, every answer          |
| PATCH  | `/prescriptions/:id`            | `phone, status: closed`                                             |
| GET    | `/pharmacies/:id/prescriptions` | the pharmacist's inbox: open, same wilaya, last 7 days              |
| POST   | `/prescriptions/:id/responses`  | `pharmacy_id, pharmacist_id, availability_status, response_notes?, referred_pharmacy_id?` |

Status: `uploaded` → `answered` (first answer) → `closed` (by the patient).

- Images are health data: they're never public. The API only gives out
  links that expire after 5 minutes (Supabase signed URLs, or `/files/...`
  links signed with HMAC when running without Supabase).
- The file type is read from the image's first bytes, not from its label.
- The pharmacist inbox has no patient name or phone.
- A pharmacy answers once (`uq_prescription_response_per_pharmacy`,
  migration 004), only for its own wilaya, and only its pharmacist can.

Design: `docs/architecture/prescriptions.md`.
Test report: `docs/testing/prescriptions-test-report.md`.

## Ratings

Once a reservation is completed (the boxes were picked up), the patient can
rate the pharmacy from 1 to 5 stars, with an optional comment.

| Method | Path                         | Body / notes                                  |
|--------|------------------------------|-----------------------------------------------|
| POST   | `/reservations/:id/rating`   | `phone, rating (1-5), comment?` (500 chars)   |
| GET    | `/reservations/:id/rating`   | `?phone=`                                      |
| GET    | `/pharmacies/:id/ratings`    | `rating_avg, count, reviews` (20 latest comments) |

- One rating per reservation, only after pickup. The database already
  enforces both (`trg_check_rating_completed`, UNIQUE `reservation_id`) and
  recomputes `pharmacies.rating_avg`; the API checks first to give clear errors.
- The pharmacy and the patient come from the reservation, never from the request.
- Public reviews show stars, comment and date, nothing about who wrote them.

Design: `docs/architecture/ratings.md`.
Test report: `docs/testing/ratings-test-report.md`.

## Medicine search

Public endpoints backed by `pg_trgm` fuzzy matching, PostGIS spatial proximity
(`ST_DWithin` / `ST_Distance`), active stock views, exact generic equivalents
fallback, and search logging into `search_logs`. Code: `src/search/`.

| Method | Path          | Query / Body |
|--------|---------------|--------------|
| GET    | `/search`     | `?q=<name>` (required), optional `lat` & `lng` (must be paired), `radius_m` (default `50000`), `wilaya`, `commune`, `in_stock`, `on_duty`, `chifa`, `prescription_only`, `allow_equivalents` (default `true`), `limit` (`1..100`), `offset` |
| POST   | `/search/log` | `{ raw_query, wilaya?, medicine_id?, lat?, lng?, results_count, found_in_stock }` |

## Unmet demand analytics

Pharmacist-only endpoints (require `dwa_session` cookie) powered by
`v_unmet_demand` and `search_logs`. Code: `src/analytics/`.

| Method | Path                         | Query params |
|--------|------------------------------|--------------|
| GET    | `/analytics/demand`          | optional `wilaya`, `medicine_id`, `min_searches` (default `1`), `limit` (`1..200`, default `50`), `offset` |
| GET    | `/analytics/demand/summary`  | — (wilaya-level unmet demand breakdown) |
| GET    | `/analytics/demand/trends`   | optional `days` (`1..365`, default `30`), `wilaya` |

## CORS

All routes emit CORS headers (`Access-Control-Allow-Origin: FRONTEND_URL`,
`Access-Control-Allow-Credentials: true`, `GET,POST,PATCH,DELETE,OPTIONS`,
`Content-Type`) and answer `OPTIONS` preflight requests with `204`.
