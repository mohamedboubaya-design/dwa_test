# Reservations: design

Owner: Backend 2. Code: `apps/backend/src/reservations/`. Database objects:
`database/migrations/001_initial_schema.sql` and `002_fixes.sql`.

## Requirements covered

| ID     | Requirement |
|--------|-------------|
| RES-01 | A patient reserves 1 to 5 boxes of a medicine at a pharmacy with a name and an Algerian mobile number, without an account. |
| RES-02 | The boxes are taken from a single, non-expired batch, the one that expires first. |
| RES-03 | The hold lasts 2 hours, or 4 hours when the patient pays a deposit. |
| RES-04 | The last box can never be reserved twice, even when requests arrive at the same moment. |
| RES-05 | Each reservation gets a 6-digit pickup code. |
| RES-06 | A reservation follows the 6-state lifecycle below; any other move is refused. |
| RES-07 | Completing a reservation removes the boxes from stock; cancelling or expiring gives them back. |
| RES-08 | Holds that run out expire automatically. |
| RES-09 | The pharmacist sees the active reservations of their pharmacy. |
| RES-10 | Invalid input is refused with a clear error and never reaches the database. |

These IDs are local to this module. When the requirements document is
written, map them to its FR numbers.

## State machine

```mermaid
stateDiagram-v2
    [*] --> pending_payment: POST /reservations
    pending_payment --> confirmed_held: PATCH (pharmacist confirms)
    confirmed_held --> ready_for_pickup: PATCH (boxes prepared)
    ready_for_pickup --> completed: POST /close (patient collected)

    pending_payment --> cancelled: POST /close
    confirmed_held --> cancelled: POST /close
    ready_for_pickup --> cancelled: POST /close

    pending_payment --> expired: expiry sweep
    confirmed_held --> expired: expiry sweep

    completed --> [*]
    cancelled --> [*]
    expired --> [*]
```

The rules are enforced by the trigger `trg_reservation_state_machine`, not
by the API, so no client (or manual SQL) can break them.

Stock effect of each state change:

| Change                   | `total_quantity` | `reserved_quantity` |
|--------------------------|------------------|---------------------|
| created                  | –                | + quantity          |
| confirmed / ready        | –                | –                   |
| completed                | − quantity       | − quantity          |
| cancelled / expired      | –                | − quantity          |

## Creating a reservation

```mermaid
sequenceDiagram
    participant F as Frontend
    participant A as API (routes)
    participant S as ReservationService
    participant DB as PostgreSQL

    F->>A: POST /reservations {pharmacy, medicine, quantity, name, phone, deposit}
    A->>A: validate with zod (400 if invalid)
    A->>S: create(input)
    S->>DB: BEGIN
    S->>DB: find patient by phone, or insert a guest user
    S->>DB: pick batch: not expired, enough boxes, soonest expiry
    S->>DB: fn_create_reservation(...)
    Note over DB: SELECT ... FOR UPDATE on the batch,<br/>re-check expiry and quantity,<br/>reserved_quantity += n,<br/>insert reservation + pickup code
    S->>DB: COMMIT
    S-->>A: reservation row
    A-->>F: 201 reservation
```

If another request takes the boxes between "pick batch" and
`fn_create_reservation`, the function sees the new quantity under the row
lock and raises `Insufficient stock`; the API answers 409 and the
transaction is rolled back.

## Design decisions

1. **Concurrency stays in the database.** `fn_create_reservation` locks the
   batch row (`FOR UPDATE`) and `stock_quantity_check` is a last guard. The
   API never reads a quantity and writes it back, so there is no window
   where two requests can both see "1 left".
2. **Two endpoints for status changes.** `PATCH` only moves forward
   (confirmed, ready) and never touches stock. Ending a reservation goes
   through `POST /close`, which calls `fn_close_reservation` so the status
   and the stock change in one transaction. This matches the calls the
   frontend already makes (`advanceReservation`, `closeReservation`).
3. **Guest patients by phone.** Patients have no accounts. The phone,
   normalized to `+213XXXXXXXXX`, identifies them. A guest user gets a
   placeholder email derived from the phone, so two first reservations
   from the same number cannot create two users (`ON CONFLICT (email)`).
4. **Expiry sweep in the API process.** Every 60 s the API calls
   `fn_expire_due_reservations`, which uses `SKIP LOCKED`, so running the
   API on two servers is safe. It can move to the job worker later without
   changing the function.
5. **Ready reservations don't expire.** Once the pharmacist has prepared
   the boxes (`ready_for_pickup`), the hold no longer runs out on its own:
   the boxes stay aside until the patient collects them or the pharmacist
   cancels from the inbox. This is the rule in both
   `fn_expire_due_reservations` (database) and the frontend's mock, and
   the API keeps it.
6. **Error format.** `{ "error": code, "message": text }`, with the same
   codes as the frontend's `DbErrorCode`.

## Known gaps

- `GET /pharmacies/:id/reservations` has no access check yet; it returns
  pickup codes. It must be limited to the pharmacy owner once the auth
  middleware (Backend 1) exists.
- Completing a reservation does not ask for the pickup code yet. The
  frontend does not send it today.
- The pickup code uses `random()`, which is not cryptographically secure.
  `gen_random_bytes` from `pgcrypto` would be stronger (database migration).
