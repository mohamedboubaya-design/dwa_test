import type { CookieOptions, Request, RequestHandler, Response } from "express";
import type { Pool, PoolClient } from "pg";
import { ApiError } from "../errors";
import { signToken, verifyToken } from "./token";

export const SESSION_COOKIE = "dwa_session";
/** A pharmacist signs in again after 12 hours (a working day plus margin), as in the frontend. */
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

/** The signed-in account, as requirePharmacist puts it on req.user. */
export interface SessionUser {
  id: string;
  email: string;
  role: "pharmacist" | "admin";
  full_name: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true, // scripts in the page can't read it
    sameSite: "lax", // the browser doesn't send it on POST/PATCH/DELETE coming from other sites
    secure: process.env.NODE_ENV === "production", // HTTPS only, except on localhost
    path: "/",
  };
}

export function setSessionCookie(res: Response, userId: string, secret: Buffer): void {
  res.cookie(SESSION_COOKIE, signToken(userId, secret, SESSION_TTL_SECONDS), {
    ...cookieOptions(),
    maxAge: SESSION_TTL_SECONDS * 1000,
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions());
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

const signInFirst = () => new ApiError(401, "unauthorized", "Sign in as a pharmacist first");

/**
 * Lets a request through only with a valid session cookie belonging to a
 * pharmacist (or admin) account that still exists, and puts that account on
 * req.user. Add it to each route that needs it, not with router.use(), or it
 * would also run for every route registered after that router.
 */
export function requirePharmacist(pool: Pool, secret: Buffer): RequestHandler {
  return async (req, _res, next) => {
    const token = readCookie(req, SESSION_COOKIE);
    const claims = token ? verifyToken(token, secret) : null;
    if (!claims) throw signInFirst();

    const { rows } = await pool.query<SessionUser>(
      "SELECT id, email, role, full_name FROM users WHERE id = $1 AND role IN ('pharmacist', 'admin')",
      [claims.sub],
    );
    if (rows.length === 0) throw signInFirst();

    req.user = rows[0];
    next();
  };
}

/** req.user, for handlers that run after requirePharmacist. */
export function signedInUser(req: Request): SessionUser {
  if (!req.user) throw signInFirst();
  return req.user;
}

/** 404 when the pharmacy doesn't exist, 403 when it belongs to another account. */
export async function assertOwnsPharmacy(db: Pool | PoolClient, user: SessionUser, pharmacyId: string): Promise<void> {
  const { rows } = await db.query<{ owner_id: string }>("SELECT owner_id FROM pharmacies WHERE id = $1", [pharmacyId]);
  if (rows.length === 0) throw new ApiError(404, "not_found", `Pharmacy ${pharmacyId} not found`);
  if (rows[0].owner_id !== user.id) throw new ApiError(403, "forbidden", "This pharmacy belongs to another account");
}
