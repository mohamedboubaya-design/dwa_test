# Ratings: design

Owner: Backend 2. Code: `apps/backend/src/ratings/`. Database: the
`pharmacy_ratings` table and its two triggers from 001/002. No migration.

This is the ratings half of task 5 (the Pro plan is not part of this
project).

## Requirements covered

| ID     | Requirement |
|--------|-------------|
| RAT-01 | A patient rates a pharmacy 1 to 5 stars, with an optional comment, after a reservation there. |
| RAT-02 | Only once the reservation is completed (boxes picked up), and once per reservation. |
| RAT-03 | Only the patient who made the reservation (same phone) can rate it. |
| RAT-04 | The pharmacy's average updates with every rating. |
| RAT-05 | Anyone can see a pharmacy's average, number of ratings and latest comments, without knowing who wrote them. |
| RAT-06 | A patient can see the rating they gave. |

## Rating a reservation

```mermaid
sequenceDiagram
    participant F as Patient app
    participant A as API
    participant DB as PostgreSQL

    F->>A: POST /reservations/:id/rating {phone, rating, comment}
    A->>A: zod: rating is a whole number 1..5, comment ≤ 500
    A->>DB: reservation + patient phone
    Note over A,DB: 404 unknown or wrong phone ·<br/>409 not completed yet
    A->>DB: INSERT pharmacy_ratings (patient + pharmacy from the reservation)
    Note over DB: trg_check_rating_completed (again) ·<br/>UNIQUE reservation_id → 409 already_rated ·<br/>trg_refresh_pharmacy_rating → rating_avg
    A-->>F: 201
```

## Design decisions

1. **Two locks on every rule.** Mohamed's database already refuses a rating
   for a reservation that isn't completed, a second rating, and stars outside
   1..5. The API checks the same things first, only to give clear errors
   (409 `illegal_transition`, 409 `already_rated`, 400). If one check is ever
   removed, the other still holds; the test report shows it.
2. **Database errors mapped to clear answers.** The trigger's "Cannot rate"
   becomes 409, the unique violation becomes 409 `already_rated`, the range
   CHECK becomes 400. Before, the range CHECK would have come back as
   `insufficient_stock` (found while testing, fixed).
3. **Nothing from the request decides who or where.** The patient and the
   pharmacy are read from the reservation. A request can't rate another
   pharmacy or speak for another patient.
4. **Whole stars only.** The `rating` column is `SMALLINT`: Postgres would
   silently round 3.5 to 4. The API refuses anything that isn't a whole number.
5. **Anonymous reviews.** The public list has stars, comment and date only,
   like the frontend's mock. Ratings without a comment count in the average
   but aren't listed.
6. **No editing or deleting** for now: the frontend doesn't offer it, and a
   rating tied to one real pickup is harder to game when it can't be redone.

## Known gaps

- No moderation: a comment is shown as written (trimmed, 500 characters max).
  The pharmacist or an admin can't hide one yet.
- The frontend still uses its mock (`ratePharmacy`, `ratingCount`); the
  endpoints match it.
