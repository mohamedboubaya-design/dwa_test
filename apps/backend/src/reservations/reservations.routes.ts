import { Router } from "express";
import { z } from "zod";
import { isAlgerianMobile, normalizePhone } from "../phone";
import { ACTIVE_STATUSES, ReservationService, type ReservationStatus } from "./reservations.service";

const MAX_BOXES = 5;

const idParam = z.object({ id: z.uuid() });

const createBody = z.object({
  pharmacy_id: z.uuid(),
  medicine_id: z.uuid(),
  quantity: z.int().min(1).max(MAX_BOXES),
  full_name: z.string().trim().min(2).max(100),
  phone: z.string().refine(isAlgerianMobile, "must be an Algerian mobile number"),
  with_deposit: z.boolean().default(false),
});

const advanceBody = z.object({ status: z.enum(["confirmed_held", "ready_for_pickup"]) });
const closeBody = z.object({ status: z.enum(["completed", "cancelled"]) });

const statusList = z
  .string()
  .optional()
  .transform((value, ctx): ReservationStatus[] => {
    if (!value) return ACTIVE_STATUSES;
    const all: ReservationStatus[] = [...ACTIVE_STATUSES, "completed", "expired", "cancelled"];
    const picked = value.split(",");
    const unknown = picked.filter((s) => !all.includes(s as ReservationStatus));
    if (unknown.length) ctx.addIssue({ code: "custom", message: `unknown status: ${unknown.join(", ")}` });
    return picked as ReservationStatus[];
  });

export function reservationsRouter(service: ReservationService): Router {
  const router = Router();

  router.post("/reservations", async (req, res) => {
    const body = createBody.parse(req.body);
    const reservation = await service.create({
      pharmacyId: body.pharmacy_id,
      medicineId: body.medicine_id,
      quantity: body.quantity,
      fullName: body.full_name,
      phone: normalizePhone(body.phone),
      withDeposit: body.with_deposit,
    });
    res.status(201).json(reservation);
  });

  router.get("/reservations/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.get(id));
  });

  // TODO: restrict to the pharmacy's owner once Backend 1's auth middleware is merged.
  router.get("/pharmacies/:id/reservations", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const statuses = statusList.parse(req.query.status);
    res.json(await service.listForPharmacy(id, statuses));
  });

  router.patch("/reservations/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { status } = advanceBody.parse(req.body);
    res.json(await service.advance(id, status));
  });

  router.post("/reservations/:id/close", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { status } = closeBody.parse(req.body);
    res.json(await service.close(id, status));
  });

  return router;
}
