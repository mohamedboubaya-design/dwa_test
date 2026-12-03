import express, { Router } from "express";
import { z } from "zod";
import { ApiError } from "../errors";
import { isAlgerianMobile, normalizePhone } from "../phone";
import type { LocalImageStore } from "../storage/images";
import type { PrescriptionService } from "./prescriptions.service";

const phone = z.string().refine(isAlgerianMobile, "must be an Algerian mobile number").transform(normalizePhone);
const idParam = z.object({ id: z.uuid() });

const uploadBody = z.object({
  phone,
  full_name: z.string().trim().min(2).max(100).optional(),
  wilaya: z.string().trim().min(2).max(50),
  notes: z.string().trim().max(500).optional(),
  image: z.string().startsWith("data:"),
});

const responseBody = z.object({
  pharmacy_id: z.uuid(),
  pharmacist_id: z.uuid(),
  availability_status: z.enum(["available", "partial", "unavailable"]),
  response_notes: z.string().trim().max(500).optional(),
  referred_pharmacy_id: z.uuid().nullish(),
});

const closeBody = z.object({ phone, status: z.literal("closed") });

/**
 * Mounted before express.json(): a photo is far bigger than the 100 kB the
 * rest of the API accepts, so only this route gets 8 MB (5 MB once decoded).
 */
export function prescriptionUploadRouter(service: PrescriptionService): Router {
  const router = Router();
  router.post("/prescriptions", express.json({ limit: "8mb" }), async (req, res) => {
    const body = uploadBody.parse(req.body);
    const rx = await service.create({ phone: body.phone, fullName: body.full_name, wilaya: body.wilaya, notes: body.notes, image: body.image });
    res.status(201).json({ id: rx.id, wilaya: rx.wilaya, patient_notes: rx.patient_notes, status: rx.status, created_at: rx.created_at });
  });
  return router;
}

export function prescriptionsRouter(service: PrescriptionService): Router {
  const router = Router();

  // GET has no body, so the phone comes in the query, like for alerts
  router.get("/prescriptions/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const query = z.object({ phone }).parse(req.query);
    res.json(await service.getForPatient(id, query.phone));
  });

  router.patch("/prescriptions/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const body = closeBody.parse(req.body);
    res.json(await service.close(id, body.phone));
  });

  // TODO: only the pharmacy's own pharmacist, once Backend 1's auth middleware is merged.
  router.get("/pharmacies/:id/prescriptions", async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.inbox(id));
  });

  router.post("/prescriptions/:id/responses", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const body = responseBody.parse(req.body);
    const response = await service.respond({
      prescriptionId: id,
      pharmacyId: body.pharmacy_id,
      pharmacistId: body.pharmacist_id,
      status: body.availability_status,
      notes: body.response_notes,
      referredPharmacyId: body.referred_pharmacy_id ?? undefined,
    });
    res.status(201).json(response);
  });

  return router;
}

/** Serves local images behind their signed links. Not used with Supabase, which serves its own. */
export function localFilesRouter(store: LocalImageStore): Router {
  const router = Router();
  router.get("/files/prescriptions/:name", async (req, res) => {
    const { name } = z.object({ name: z.string().regex(/^[0-9a-f-]{36}\.(jpg|png|webp)$/) }).parse(req.params);
    const query = z.object({ expires: z.coerce.number().int(), sig: z.string().regex(/^[0-9a-f]{64}$/) }).parse(req.query);

    const bytes = await store.read(`prescriptions/${name}`, query.expires, query.sig);
    if (!bytes) throw new ApiError(403, "forbidden", "This link is wrong or has expired");

    const type = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" }[name.split(".")[1] as "jpg" | "png" | "webp"];
    res.set({ "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }).send(bytes);
  });
  return router;
}
