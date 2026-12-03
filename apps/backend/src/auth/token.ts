import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The session token is a JWT signed with HMAC-SHA256 (HS256). It only says
 * which user it is and when it runs out; the user's row is still read on every
 * request, so a deleted account loses access at once.
 */
export interface TokenClaims {
  sub: string; // users.id
  iat: number; // issued at, in seconds
  exp: number; // expires at, in seconds
}

const HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

const hmac = (data: string, secret: Buffer) => createHmac("sha256", secret).update(data).digest();

export function signToken(userId: string, secret: Buffer, ttlSeconds: number, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const payload = Buffer.from(JSON.stringify({ sub: userId, iat, exp: iat + ttlSeconds })).toString("base64url");
  return `${HEADER}.${payload}.${hmac(`${HEADER}.${payload}`, secret).toString("base64url")}`;
}

/** The claims of a valid token that hasn't run out; null for anything else. */
export function verifyToken(token: string, secret: Buffer, now = Date.now()): TokenClaims | null {
  const parts = token.split(".");
  // Only our exact header is accepted, so tokens claiming "alg": "none" or another algorithm are refused.
  if (parts.length !== 3 || parts[0] !== HEADER) return null;

  const expected = hmac(`${parts[0]}.${parts[1]}`, secret);
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof claims !== "object" || claims === null) return null;
  const { sub, iat, exp } = claims as Record<string, unknown>;
  if (typeof sub !== "string" || typeof iat !== "number" || typeof exp !== "number") return null;
  if (exp * 1000 <= now) return null;
  return { sub, iat, exp };
}

let devSecret: Buffer | undefined;

/**
 * SESSION_SECRET signs the tokens and must be at least 32 characters. In
 * production the server refuses to start without it. In development a random
 * one is used instead, so everyone is signed out when the server restarts.
 */
export function sessionSecret(env: NodeJS.ProcessEnv = process.env): Buffer {
  const value = env.SESSION_SECRET;
  if (value && value.length >= 32) return Buffer.from(value, "utf8");
  if (env.NODE_ENV === "production") throw new Error("SESSION_SECRET must be set to at least 32 characters");

  if (!devSecret) {
    devSecret = randomBytes(32);
    console.warn(
      value
        ? "SESSION_SECRET is shorter than 32 characters; using a random one for this run"
        : "SESSION_SECRET is not set; using a random one, so sessions end when the server restarts",
    );
  }
  return devSecret;
}
