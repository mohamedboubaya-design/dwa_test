# Prescriptions: design

Owner: Backend 2. Code: `apps/backend/src/prescriptions/` and
`apps/backend/src/storage/images.ts`. Database: the `prescriptions` and
`prescription_responses` tables from 001, plus
`database/migrations/004_prescriptions.sql`.

This covers task 4 of Backend 2 (prescription upload, pharmacist answer,
referrals) and the storage half of task 7 (prescription images in file
storage).

## Requirements covered

| ID     | Requirement |
|--------|-------------|
| RX-01  | A patient (guest, by phone) sends a photo of a prescription with their wilaya and an optional note. |
| RX-02  | Only real images are accepted (JPEG, PNG, WebP), up to 5 MB. |
| RX-03  | Pharmacists see the open prescriptions of their wilaya from the last 7 days, without the patient's name or phone. |
| RX-04  | A pharmacist answers: available, partial or unavailable, with a note, and can refer the patient to another pharmacy. |
| RX-05  | A pharmacy answers a prescription once, only for its own wilaya, and only its own pharmacist can. |
| RX-06  | The patient sees every answer with the pharmacy's name, address and phone. |
| RX-07  | The patient closes the prescription; after that nobody can answer it. |
| RX-08  | Images are never public: only links that expire after 5 minutes, given to the patient and to pharmacists of the wilaya. |
| RX-09  | No image is kept without its prescription row (no orphans). |

## Status

```mermaid
stateDiagram-v2
    [*] --> uploaded: POST /prescriptions
    uploaded --> answered: first pharmacy answers
    answered --> answered: more pharmacies answer
    uploaded --> closed: PATCH (patient)
    answered --> closed: PATCH (patient)
    closed --> [*]
```

## Sending a prescription

```mermaid
sequenceDiagram
    participant F as Patient app
    participant A as API
    participant St as Image storage
    participant DB as PostgreSQL

    F->>A: POST /prescriptions {phone, wilaya, notes, image as data URL}
    A->>A: zod check, decode base64, read the first bytes (JPEG/PNG/WebP?), ≤ 5 MB
    A->>St: put prescriptions/<new id>.<ext>
    A->>DB: BEGIN; find or create the guest; INSERT prescription; COMMIT
    alt the INSERT fails
        A->>St: delete the image again
    end
    A-->>F: 201 {id, status: uploaded}
```

## A pharmacist answers

```mermaid
sequenceDiagram
    participant Ph as Pharmacist dashboard
    participant A as API
    participant DB as PostgreSQL

    Ph->>A: GET /pharmacies/:id/prescriptions
    A-->>Ph: open prescriptions of the wilaya + 5-minute image links
    Ph->>A: POST /prescriptions/:id/responses {status, note, referral?}
    A->>DB: BEGIN; SELECT prescription FOR UPDATE
    Note over A,DB: 404 unknown · 409 closed ·<br/>403 not your pharmacy / other wilaya ·<br/>400 bad referral
    A->>DB: INSERT response (unique per pharmacy)
    A->>DB: uploaded → answered
    A->>DB: COMMIT
    A-->>Ph: 201
```

## Design decisions

1. **Images are private, always.** Prescriptions are health data (Law 18-07).
   The bucket is private and the database only keeps the storage path. Each
   time someone is allowed to see an image, the API makes a link that works
   for 5 minutes. A link that leaks stops working quickly.
2. **Two stores behind one interface.** `SupabaseImageStore` (the team's
   project, private bucket, service role key on the server only) and
   `LocalImageStore` (a folder, for laptops and tests, with links signed by
   HMAC, the same idea as the Chargily webhook). The service doesn't know
   which one it has.
3. **The file type comes from the bytes.** The `image/jpeg` in a data URL is
   text anyone can write. We read the file's first bytes (its "magic
   number"), and the type we save and serve is that one. An HTML page with an
   image label is refused, so we can never serve a script from our domain.
4. **Image first, row second, clean up on failure.** Storage and database
   can't share a transaction. Uploading first and deleting the image if the
   row fails means the worst case is a short-lived orphan that we remove,
   never a prescription row without its image.
5. **Bigger body limit on one route only.** A photo as base64 is several MB;
   the rest of the API keeps the 100 kB default. The upload router is mounted
   before `express.json()` with its own 8 MB limit. Body errors now answer
   413 / 400 instead of 500 for every route.
6. **The pharmacist never sees who the patient is.** The inbox has the image,
   the note and the wilaya. The patient sees the pharmacies' contact details
   and chooses whether to go. Less personal data moves around.
7. **One answer per pharmacy, enforced by the database.** A unique index
   (migration 004), so two clicks at the same moment can't both get in; the
   API turns the second one into 409 `already_answered`. Answering also locks
   the prescription row so it can't cross with the patient closing it.
8. **Referral rules.** Only when the pharmacy doesn't have everything, never
   to itself (also a `CHECK` in the database), and only to a pharmacy that
   exists. It can be in another wilaya: a neighbour across the border may be
   the closest one.
9. **Same guest rules as the rest.** The phone proves the prescription is
   yours; a wrong phone gets the same 404 as an unknown id.

## Configuration

| Variable                    | Notes |
|-----------------------------|-------|
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | both set → Supabase Storage. The service role key bypasses every access rule: server only, never in the frontend or in git. |
| `PRESCRIPTIONS_BUCKET`      | default `prescriptions`. Create it in Supabase → Storage, with **Public** off. |
| `FILES_SECRET`              | without Supabase: signs local links. If empty, a random one is made at start, so links die on restart. |
| `UPLOADS_DIR`               | without Supabase: default `apps/backend/.uploads/` (in `.gitignore`). |

## Known gaps

- **No real auth for pharmacists yet.** The inbox takes the pharmacy id from
  the URL, and an answer checks that `pharmacist_id` owns the pharmacy, but
  nothing proves the caller *is* that pharmacist. Both must use Backend 1's
  login once it's merged (TODOs in the code). Until then the inbox should not
  be deployed publicly.
- **No SMS when a pharmacy answers.** The job queue is in the alerts PR (#5);
  once both are merged, answering should queue a `notify` job.
- **Images are kept forever.** A daily job should delete images of
  prescriptions closed more than N days ago (also after #5).
- **Supabase Storage was not tried for real.** The calls follow its REST API
  and are unit-tested with a fake `fetch`; one manual upload with the team's
  keys is still to do.
- The frontend still uses its mock (`submitPrescription`,
  `respondToPrescription`, `closePrescription`, `prescriptionImageUrl`); the
  endpoints match those calls. Local image links are relative (`/files/...`),
  so the frontend prefixes them with `NEXT_PUBLIC_API_URL`.
