import { Router, type RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { isAlgerianMobile, normalizePhone } from "../phone";
import { AuthService } from "./auth.service";
import type { ImageStore } from "../storage/images";
import { MAX_LICENCE_DATA_URL_LENGTH, parseLicenceFile } from "./licence-file";
import { clearSessionCookie, setSessionCookie, signedInUser } from "./session";

// The licence document, as a data URL ("data:application/pdf;base64,…").
const licenceFile = z
  .string()
  .max(MAX_LICENCE_DATA_URL_LENGTH, "must be under 5 MB")
  .transform((value, ctx) => {
    const parsed = parseLicenceFile(value);
    if ("error" in parsed) {
      ctx.addIssue({ code: "custom", message: parsed.error });
      return z.NEVER;
    }
    return parsed.file;
  });

// Same limits as the frontend's sign-up form, so both refuse the same input.
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

const hours = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(closed|\d{2}:\d{2}-\d{2}:\d{2})$/, 'use "HH:MM-HH:MM" or "closed"');

// Same shape as the seed: { mon_fri, sat, sun }, and per-day keys are allowed too.
const openingHours = z.strictObject({
  mon_fri: hours.optional(),
  mon: hours.optional(),
  tue: hours.optional(),
  wed: hours.optional(),
  thu: hours.optional(),
  fri: hours.optional(),
  sat: hours.optional(),
  sun: hours.optional(),
});

const signUpBody = z.object({
  full_name: z.string().trim().min(2).max(100),
  email,
  phone: z
    .string()
    .refine(isAlgerianMobile, "must be an Algerian mobile number")
    .transform(normalizePhone)
    .nullable()
    .default(null),
  password: z.string().min(8).max(200),
  license_number: z.string().trim().min(3).max(50),
  license_file: licenceFile,
  pharmacy: z.object({
    name: z.string().trim().min(2).max(120),
    wilaya: z.string().trim().min(2).max(60),
    commune: z.string().trim().min(2).max(80),
    address: z.string().trim().min(3).max(250),
    // A landline is fine here ("+213 23 70 38 91").
    phone: z.string().trim().regex(/^\+?[\d\s.\-()]{6,30}$/, "not a phone number").nullable().default(null),
    location: z
      .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
      .nullable()
      .default(null),
    opening_hours: openingHours.default({}),
  }),
});

const signInBody = z.object({
  email: z.string().trim().toLowerCase().max(254),
  password: z.string().min(1).max(200),
});

export function authRouter(pool: Pool, secret: Buffer, signedIn: RequestHandler, licences: ImageStore): Router {
  const service = new AuthService(pool, licences);
  const router = Router();

  // Creates the account and signs it in straight away, like the frontend does.
  router.post("/auth/sign-up", async (req, res) => {
    const body = signUpBody.parse(req.body);
    const userId = await service.signUp(body);
    setSessionCookie(res, userId, secret);
    res.status(201).json(await service.session(userId));
  });

  router.post("/auth/sign-in", async (req, res) => {
    const { email, password } = signInBody.parse(req.body);
    const userId = await service.signIn(email, password);
    setSessionCookie(res, userId, secret);
    res.json(await service.session(userId));
  });

  router.post("/auth/sign-out", (_req, res) => {
    clearSessionCookie(res);
    res.status(204).end();
  });

  router.get("/auth/me", signedIn, async (req, res) => {
    res.json(await service.session(signedInUser(req).id));
  });

  return router;
}
