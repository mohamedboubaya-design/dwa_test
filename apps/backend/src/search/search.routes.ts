import { Router } from "express";
import { z } from "zod";
import type { SearchService } from "./search.service";

const queryBoolean = z.preprocess((v) => {
  if (v === undefined || v === "") return undefined;
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const lower = v.trim().toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
  }
  return v;
}, z.boolean().optional());

const optionalText = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().min(1).max(100).optional());

const searchQuery = z
  .object({
    q: z.string().trim().min(1).max(200),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    radius_m: z.coerce.number().int().min(1).max(500_000).default(50_000),
    wilaya: optionalText,
    commune: optionalText,
    in_stock: queryBoolean.transform((v) => v ?? false),
    on_duty: queryBoolean.transform((v) => v ?? false),
    chifa: queryBoolean,
    prescription_only: queryBoolean,
    allow_equivalents: queryBoolean.transform((v) => v ?? true),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), {
    path: ["lat"],
    message: "lat and lng must be provided together",
  });

const logBody = z
  .object({
    raw_query: z.string().trim().min(1).max(200),
    wilaya: z.string().trim().min(1).max(100).nullable().optional(),
    medicine_id: z.uuid().nullable().optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    results_count: z.int().min(0),
    found_in_stock: z.boolean(),
  })
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), {
    path: ["lat"],
    message: "lat and lng must be provided together",
  });

export function searchRouter(service: SearchService): Router {
  const router = Router();

  router.get("/search", async (req, res) => {
    const parsed = searchQuery.parse(req.query);
    res.json(
      await service.search({
        query: parsed.q,
        lat: parsed.lat,
        lng: parsed.lng,
        radius_m: parsed.radius_m,
        wilaya: parsed.wilaya,
        commune: parsed.commune,
        in_stock: parsed.in_stock,
        on_duty: parsed.on_duty,
        chifa: parsed.chifa,
        prescription_only: parsed.prescription_only,
        allow_equivalents: parsed.allow_equivalents,
        limit: parsed.limit,
        offset: parsed.offset,
      }),
    );
  });

  router.post("/search/log", async (req, res) => {
    const body = logBody.parse(req.body);
    res.status(201).json(await service.logSearch(body));
  });

  return router;
}
