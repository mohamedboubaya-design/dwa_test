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
  // stock_quantity_check: the last guard if two holds slip past each other.
  if (code === "23514") return new ApiError(409, "insufficient_stock", message);
  return null;
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const apiError =
    err instanceof ApiError
      ? err
      : err instanceof ZodError
        ? new ApiError(400, "validation_failed", err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
        : fromPostgres(err);

  if (apiError) {
    res.status(apiError.status).json({ error: apiError.code, message: apiError.message });
    return;
  }

  console.error(err);
  res.status(500).json({ error: "internal", message: "Something went wrong" });
};
