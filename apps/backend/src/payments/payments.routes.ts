import express, { Router } from "express";
import { z } from "zod";
import { ApiError } from "../errors";
import { isAlgerianMobile, normalizePhone } from "../phone";
import { isValidSignature } from "./chargily";
import type { ChargilyEvent, PaymentService } from "./payments.service";

const idParam = z.object({ id: z.uuid() });

const checkoutBody = z.object({
  reservation_id: z.uuid(),
  phone: z.string().refine(isAlgerianMobile, "must be an Algerian mobile number"),
});

const demoBody = z.object({ outcome: z.enum(["paid", "failed"]) });

export function paymentsRouter(service: PaymentService): Router {
  const router = Router();

  router.post("/payments/checkout", async (req, res) => {
    const body = checkoutBody.parse(req.body);
    res.status(201).json(await service.startDeposit(body.reservation_id, normalizePhone(body.phone)));
  });

  // the reservation page checks this to know when it's paid
  router.get("/payments/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.get(id));
  });

  router.post("/payments/:id/demo-settle", async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { outcome } = demoBody.parse(req.body);
    res.json({ outcome: await service.settleDemo(id, outcome) });
  });

  return router;
}

// Mount this before express.json(): the signature is checked on the raw bytes.
export function chargilyWebhookRouter(service: PaymentService, secretKey: string | undefined): Router {
  const router = Router();

  router.post("/payments/webhook", express.raw({ type: "*/*" }), async (req, res) => {
    if (!secretKey) throw new ApiError(503, "payment_provider_error", "Webhook not configured");

    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!isValidSignature(raw, req.get("signature"), secretKey)) {
      throw new ApiError(403, "bad_signature", "Bad signature");
    }

    let event: ChargilyEvent;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new ApiError(400, "validation_failed", "Body is not JSON");
    }

    res.json({ outcome: await service.applyWebhook(event) });
  });

  return router;
}
