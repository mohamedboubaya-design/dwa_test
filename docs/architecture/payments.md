# Payments: design

Owner: Backend 2. Code: `apps/backend/src/payments/`. Database: the
`payments` table in `database/migrations/001_initial_schema.sql`, no
migration needed.

This covers the reservation deposit only: 100 DZD paid through Chargily,
which turns a 2-hour hold into a confirmed 4-hour hold. The Pro plan
payment (`payment_purpose = 'pro_plan'`) is a separate task.

## Requirements covered

| ID     | Requirement |
|--------|-------------|
| PAY-01 | A patient with a deposit reservation can start a 100 DZD payment and is sent to the payment page. |
| PAY-02 | Only the person who made the reservation (same phone number) can start its payment. |
| PAY-03 | A payment can only start while the reservation is `pending_payment`, made with a deposit, and its hold hasn't run out. |
| PAY-04 | Clicking "pay" again, even twice at the same moment, never creates a second payment or a second checkout. |
| PAY-05 | A deposit is marked paid only by a webhook carrying a valid Chargily signature. |
| PAY-06 | A paid deposit moves the reservation to `confirmed_held`. |
| PAY-07 | The same webhook received more than once has the effect of receiving it once. |
| PAY-08 | After a failed payment the patient can try again while the hold lasts. |
| PAY-09 | Money that arrives after the hold ended is kept on record and flagged for refund; the hold is not brought back. |
| PAY-10 | Without a Chargily key, the whole flow works on the frontend's test page, and those payments are never marked verified. |
| PAY-11 | The amount is set by the server, never by the browser. |

Same as for reservations, these IDs are local to the module until the
requirements document gives them FR numbers.

## Payment states

```mermaid
stateDiagram-v2
    [*] --> pending: POST /payments/checkout
    pending --> paid: webhook checkout.paid
    pending --> failed: webhook checkout.failed
    paid --> refunded: refund done by hand
    failed --> [*]: next click creates a new payment
    paid --> [*]
    refunded --> [*]
```

Only `pending` payments ever change. That one rule is what makes repeated
webhooks harmless, and why a late `failed` can't undo a `paid`.

Effect on the reservation:

| Webhook        | Hold still alive                         | Hold already over |
|----------------|------------------------------------------|-------------------|
| checkout.paid  | `pending_payment` → `confirmed_held`     | nothing; payment flagged `paid_needs_refund` |
| checkout.failed| stays `pending_payment`, patient can retry | nothing |

The `pending_payment` → `confirmed_held` move was already allowed by
`trg_reservation_state_machine`, so the database rules didn't change.

## Starting a payment

```mermaid
sequenceDiagram
    participant F as Frontend
    participant A as API
    participant S as PaymentService
    participant DB as PostgreSQL
    participant C as Chargily

    F->>A: POST /payments/checkout {reservation_id, phone}
    A->>S: startDeposit(id, normalized phone)
    S->>DB: BEGIN
    S->>DB: reservation + patient phone, FOR UPDATE OF reservation
    Note over S,DB: 404 if missing or wrong phone,<br/>409 if no deposit / not pending / hold over / already paid
    S->>DB: reuse the pending payment, or INSERT a new one
    S->>DB: COMMIT
    alt payment already has a checkout
        S->>C: GET /checkouts/:id
    else first time
        S->>C: POST /checkouts {amount, urls, metadata}
        S->>DB: save checkout id (only if still empty)
    end
    S-->>A: {payment_id, checkout_url, mode}
    A-->>F: 201
```

## Receiving the webhook

```mermaid
sequenceDiagram
    participant C as Chargily
    participant A as API (raw body)
    participant S as PaymentService
    participant DB as PostgreSQL

    C->>A: POST /payments/webhook + signature header
    A->>A: HMAC-SHA256(raw body, secret) == signature ? else 403
    A->>S: applyWebhook(event)
    S->>DB: BEGIN
    S->>DB: SELECT payment by checkout id FOR UPDATE
    Note over S,DB: 404 if unknown (Chargily retries)
    alt payment is pending
        S->>DB: payment -> paid / failed
        S->>DB: reservation -> confirmed_held (if hold alive)
    else already settled
        Note over S: "duplicate", change nothing
    end
    S->>DB: COMMIT
    A-->>C: 200 {outcome}
```

## Design decisions

1. **The webhook is the only proof of payment.** The patient coming back on
   the success URL means nothing; anyone can open that URL. This was
   already the rule in the frontend's notes and we kept it.
2. **Signature checked on the raw body, before parsing.** The HMAC is over
   the exact bytes Chargily sent. Turning JSON into an object and back can
   change spacing or key order, so the webhook router is mounted before
   `express.json()` and reads the body with `express.raw()`. The comparison
   uses `timingSafeEqual`.
3. **Idempotency from a row lock plus one rule.** The webhook locks the
   payment row (`FOR UPDATE`) and only changes a `pending` payment. The key
   is `chargily_checkout_id`, which is `UNIQUE` in the schema. Two copies
   of the same event, even at the same moment, end up as one `paid` and one
   `duplicate`.
4. **No network call inside a transaction.** Checkout locks the reservation,
   decides, writes the payment and commits; only then does it call
   Chargily. A slow Chargily can't keep rows locked.
5. **Two clicks at once.** The reservation lock stops a second payment row.
   Both requests may still create a checkout at Chargily, so the checkout
   id is saved with `WHERE chargily_checkout_id IS NULL`: the first one
   wins, the second returns the winner's page. Nobody is ever shown a
   checkout we don't know about.
6. **Ownership by phone.** Patients are guests (see reservations). They prove
   a reservation is theirs with the phone they reserved with. A wrong phone
   gets the same 404 as an unknown id, so ids can't be probed.
7. **Unknown checkout id → 404, other event types → 200.** A non-2xx answer
   makes Chargily retry, which covers a webhook arriving before the
   checkout id was saved. Events we don't handle are acknowledged so
   Chargily stops sending them.
8. **Late money is never lost.** If the hold ended before the payment
   arrived, the payment is still saved as `paid` and logged for refund.
   Reviving the hold could give away boxes already released to someone else.
9. **Provider behind an interface.** `PaymentProvider` has three versions:
   real Chargily, the demo page (no key set) and a fake in the tests. With
   no settings at all the backend runs in demo mode, and `live` has to be
   asked for explicitly, so a missing setting can't charge real cards.

## Configuration

In the root `.env` (see `.env.example`):

| Variable              | Default                 | Notes |
|-----------------------|-------------------------|-------|
| `CHARGILY_SECRET_KEY` | empty → demo mode       | also verifies webhook signatures |
| `CHARGILY_MODE`       | test                    | `live` only with live keys |
| `FRONTEND_URL`        | `http://localhost:3000` | where the patient comes back after paying |

In the Chargily dashboard the webhook URL is `<backend>/payments/webhook`.
Chargily can't reach `localhost`, so testing real webhooks from a laptop
needs a tunnel (ngrok or similar).

## Known gaps

- **The frontend isn't wired to this yet.** The pay button still goes
  through the frontend's mock data and its own `/api/checkout`. It should
  call `POST /payments/checkout`, then poll `GET /payments/:id` on the
  return page. To agree with the frontend.
- **Two webhook endpoints exist.** The frontend has `/api/chargily/webhook`
  (signature check only, a TODO for the rest). Chargily takes one URL; it
  should be this one, and the Next.js route removed. Team decision.
- **Refunds are manual.** `paid_needs_refund` is only logged. Someone
  refunds from the Chargily dashboard and sets the row to `refunded`.
- **`GET /payments/:id` has no access check**, like the reservation reads.
  Payment ids are random UUIDs and the row holds no personal data, but it
  should go behind auth once Backend 1's middleware exists.
- The webhook doesn't compare the amount Chargily reports with
  `amount_dzd`. The amount is fixed by us when the checkout is created and
  the event is signed, so this would only be an extra check.
- No rate limit on `/payments/checkout` (none on the API yet).
