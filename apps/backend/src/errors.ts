import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";

/**
 * Error codes match DbErrorCode in the frontend (apps/frontend/src/lib/db/errors.ts)
 * so the UI can show the same messages it shows with the mock data layer.
 */
export type ErrorCode =
  | "validation_failed"
  | "not_found"
  | "insufficient_stock"
  | "expired_batch"
  | "illegal_transition"
  | "unauthorized"
  | "forbidden"
  | "invalid_credentials"
  | "email_taken"
  | "unique_violation"
  | "check_violation"
  | "foreign_key_violation"
  | "already_in_stock"
  | "already_rated"
  | "already_answered"
  | "too_large"
  | "storage_error"
  // payments
  | "not_payable"
  | "already_paid"
  | "bad_signature"
  | "payment_provider_error"
  | "internal";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/**
 * The reservation functions in the migrations report failures with
 * RAISE EXCEPTION (SQLSTATE P0001), so the only thing that tells them apart
 * is the message text. Keep these in sync with 001/002 migrations.
 */
const RAISED: Array<[prefix: string, status: number, code: ErrorCode]> = [
  ["Insufficient stock", 409, "insufficient_stock"],
  ["Cannot reserve expired medication batch", 409, "expired_batch"],
  ["Illegal reservation transition", 409, "illegal_transition"],
  ["Cannot rate", 409, "illegal_transition"], // trg_check_rating_completed
  ["Stock item", 404, "not_found"],
  ["Reservation", 404, "not_found"],
];

export function fromPostgres(err: unknown): ApiError | null {
  if (typeof err !== "object" || err === null || !("code" in err)) return null;
  const { code, message } = err as { code: string; message: string };

  if (code === "P0001") {
    const match = RAISED.find(([prefix]) => message.startsWith(prefix));
    return match ? new ApiError(match[1], match[2], message) : null;
  }
  if (code === "23514" && message.includes("referral_not_self")) {
    return new ApiError(400, "validation_failed", "A pharmacy can't refer a patient to itself");
  }
  if (code === "23514" && message.includes("valid_rating")) {
    return new ApiError(400, "validation_failed", "rating: a whole number from 1 to 5");
  }
  // stock_quantity_check: the last guard if two holds slip past each other.
  if (code === "23514") return new ApiError(409, "insufficient_stock", message);
  // two answers from the same pharmacy at the same moment: the second one lands here
  if (code === "23505" && message.includes("uq_prescription_response_per_pharmacy")) {
    return new ApiError(409, "already_answered", "This pharmacy has already answered");
  }
  // pharmacy_ratings.reservation_id is UNIQUE: a second rating (or two at once) lands here
  if (code === "23505" && message.includes("pharmacy_ratings_reservation_id")) {
    return new ApiError(409, "already_rated", "This reservation has already been rated");
  }
  return null;
}

/** Errors from express.json() itself: a body too big, or not JSON. */
function fromBodyParser(err: unknown): ApiError | null {
  const type = (err as { type?: string } | null)?.type;
  if (type === "entity.too.large") return new ApiError(413, "too_large", "Request body is too large");
  if (type === "entity.parse.failed") return new ApiError(400, "validation_failed", "Request body is not valid JSON");
  return null;
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const apiError =
    err instanceof ApiError
      ? err
      : err instanceof ZodError
        ? new ApiError(400, "validation_failed", err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
        : (fromBodyParser(err) ?? fromPostgres(err));

  if (apiError) {
    res.status(apiError.status).json({ error: apiError.code, message: apiError.message });
    return;
  }

  console.error(err);
  res.status(500).json({ error: "internal", message: "Something went wrong" });
};
