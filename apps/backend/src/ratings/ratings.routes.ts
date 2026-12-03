import { Router } from "express";
import { z } from "zod";
import { isAlgerianMobile, normalizePhone } from "../phone";
import type { RatingService } from "./ratings.service";

const phone = z.string().refine(isAlgerianMobile, "must be an Algerian mobile number").transform(normalizePhone);
const idParam = z.object({ id: z.uuid() });

const rateBody = z.object({
  phone,
  rating: z.int().min(1).max(5),
  comment: z.string().trim().max(500).optional(),
});

export function ratingsRouter(service: RatingService): Router {
  const router = Router();

  router.post("/reservations/:id/rating", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const body = rateBody.parse(req.body);
    res.status(201).json(await service.rate(id, body.phone, body.rating, body.comment));
  });

  router.get("/reservations/:id/rating", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const query = z.object({ phone }).parse(req.query);
    res.json(await service.forReservation(id, query.phone));
  });

  router.get("/pharmacies/:id/ratings", async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.forPharmacy(id));
  });

  return router;
}
