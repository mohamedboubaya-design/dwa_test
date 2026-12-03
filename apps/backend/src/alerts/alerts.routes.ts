import { Router } from "express";
import { z } from "zod";
import { isAlgerianMobile, normalizePhone } from "../phone";
import type { AlertService } from "./alerts.service";

const phone = z.string().refine(isAlgerianMobile, "must be an Algerian mobile number").transform(normalizePhone);
const idParam = z.object({ id: z.uuid() });

const base = {
  medicine_id: z.uuid(),
  phone,
  full_name: z.string().trim().min(2).max(100).optional(),
};

const createBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("back_in_stock"), ...base, pharmacy_id: z.uuid().optional() }),
  z.object({
    type: z.literal("refill_reminder"),
    ...base,
    refill_interval_days: z.int().min(1).max(365), // how long one box lasts
    days_left: z.int().min(0).max(365), // how long the current box still lasts
  }),
]);

const phoneOnly = z.object({ phone });
const refilledBody = z.object({ phone, refilled: z.literal(true) });

export function alertsRouter(service: AlertService): Router {
  const router = Router();

  router.post("/alerts", async (req, res) => {
    const body = createBody.parse(req.body);
    const { alert, created } = await service.create(
      body.type === "back_in_stock"
        ? { type: body.type, medicineId: body.medicine_id, phone: body.phone, fullName: body.full_name, pharmacyId: body.pharmacy_id }
        : {
            type: body.type,
            medicineId: body.medicine_id,
            phone: body.phone,
            fullName: body.full_name,
            refillIntervalDays: body.refill_interval_days,
            daysLeft: body.days_left,
          },
    );
    res.status(created ? 201 : 200).json(alert);
  });

  // The phone goes in the query here because GET has no body.
  router.get("/alerts/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const query = phoneOnly.parse(req.query);
    res.json(await service.get(id, query.phone));
  });

  router.patch("/alerts/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const body = refilledBody.parse(req.body);
    res.json(await service.markRefilled(id, body.phone));
  });

  router.delete("/alerts/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const body = phoneOnly.parse(req.body);
    res.json(await service.stop(id, body.phone));
  });

  return router;
}
