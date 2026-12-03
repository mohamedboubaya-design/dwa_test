import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { signedInUser } from "../auth/session";
import type { StockService } from "./stock.service";

const MAX_BOXES = 100_000;

const idParam = z.object({ id: z.uuid() });

/** Today in Algeria, as YYYY-MM-DD. */
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Algiers" }).format(new Date());

const date = z.iso.date();

// Same checks as the frontend's "add a batch" dialog.
const newBatchBody = z
  .object({
    medicine_id: z.uuid(),
    batch_barcode: z.string().trim().min(1).max(64),
    production_date: date.nullable().default(null),
    expiry_date: date,
    total_quantity: z.int().min(0).max(MAX_BOXES),
    price_dzd: z.number().min(0).max(10_000_000).nullable().default(null),
    low_stock_threshold: z.int().min(0).max(MAX_BOXES).default(5),
  })
  .refine((b) => b.expiry_date >= today(), { path: ["expiry_date"], message: "this batch has already expired" })
  .refine((b) => b.production_date === null || b.production_date <= b.expiry_date, {
    path: ["production_date"],
    message: "must be on or before the expiry date",
  });

const totalBody = z.object({ total_quantity: z.int().min(0).max(MAX_BOXES) });

const catalogueQuery = z.object({
  q: z.string().trim().min(2).max(100),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/**
 * The pharmacist dashboard's stock. Every route needs a signed-in pharmacist,
 * and the service checks that the pharmacy or batch belongs to them.
 */
export function stockRouter(service: StockService, signedIn: RequestHandler): Router {
  const router = Router();

  router.get("/pharmacies/:id/stock", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.list(signedInUser(req), id));
  });

  router.post("/pharmacies/:id/stock", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    const batch = newBatchBody.parse(req.body);
    res.status(201).json(await service.add(signedInUser(req), id, batch));
  });

  router.patch("/stock/:id", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { total_quantity } = totalBody.parse(req.body);
    res.json(await service.setTotal(signedInUser(req), id, total_quantity));
  });

  router.delete("/stock/:id", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.remove(signedInUser(req), id));
  });

  router.get("/medicines", signedIn, async (req, res) => {
    const { q, limit } = catalogueQuery.parse(req.query);
    res.json(await service.searchCatalogue(q, limit));
  });

  return router;
}
