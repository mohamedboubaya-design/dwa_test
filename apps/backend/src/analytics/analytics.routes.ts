import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { AnalyticsService } from "./analytics.service";

const optionalText = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().min(1).max(100).optional());

const demandQuery = z.object({
  wilaya: optionalText,
  medicine_id: z.uuid().optional(),
  min_searches: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const trendsQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  wilaya: optionalText,
});

/**
 * Pharmacist unmet demand analytics. Every route requires a signed-in pharmacist.
 */
export function analyticsRouter(service: AnalyticsService, signedIn: RequestHandler): Router {
  const router = Router();

  router.get("/analytics/demand", signedIn, async (req, res) => {
    const q = demandQuery.parse(req.query);
    res.json(await service.getUnmetDemand(q));
  });

  router.get("/analytics/demand/summary", signedIn, async (_req, res) => {
    res.json(await service.getWilayaSummary());
  });

  router.get("/analytics/demand/trends", signedIn, async (req, res) => {
    const q = trendsQuery.parse(req.query);
    res.json(await service.getTrends(q.days, q.wilaya));
  });

  return router;
}
