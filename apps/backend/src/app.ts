import express from "express";
import type { Pool } from "pg";
import { authRouter } from "./auth/auth.routes";
import { requirePharmacist } from "./auth/session";
import { sessionSecret } from "./auth/token";
import { alertsRouter } from "./alerts/alerts.routes";
import { AlertService } from "./alerts/alerts.service";
import { ApiError, errorHandler } from "./errors";
import { type PaymentProvider, providerFromEnv } from "./payments/chargily";
import { chargilyWebhookRouter, paymentsRouter } from "./payments/payments.routes";
import { PaymentService } from "./payments/payments.service";
import { localFilesRouter, prescriptionsRouter, prescriptionUploadRouter } from "./prescriptions/prescriptions.routes";
import { PrescriptionService } from "./prescriptions/prescriptions.service";
import { ratingsRouter } from "./ratings/ratings.routes";
import { RatingService } from "./ratings/ratings.service";
import { reservationsRouter } from "./reservations/reservations.routes";
import { ReservationService } from "./reservations/reservations.service";
import { stockRouter } from "./stock/stock.routes";
import { StockService } from "./stock/stock.service";
import { type ImageStore, imageStoreFromEnv, LocalImageStore } from "./storage/images";

// the tests pass these; the real server takes them from .env
export interface AppOptions {
  imageStore?: ImageStore; // tests pass a temporary folder; otherwise Supabase or .uploads/
  licenceStore?: ImageStore; // pharmacists' licence documents: the LICENCES_BUCKET bucket, or .uploads/
  paymentProvider?: PaymentProvider;
  chargilySecret?: string;
  frontendUrl?: string;
}

export function createApp(pool: Pool, options: AppOptions = {}) {
  const app = express();

  const images = options.imageStore ?? imageStoreFromEnv();
  const prescriptions = new PrescriptionService(pool, images);
  // before express.json(), it needs a bigger size limit
  app.use(prescriptionUploadRouter(prescriptions));

  const frontendUrl = options.frontendUrl ?? process.env.FRONTEND_URL ?? "http://localhost:3000";
  const payments = new PaymentService(pool, options.paymentProvider ?? providerFromEnv(frontendUrl), frontendUrl);
  // before express.json(), the webhook needs the raw body
  app.use(chargilyWebhookRouter(payments, options.chargilySecret ?? process.env.CHARGILY_SECRET_KEY));

  // before express.json(): sign-up carries the licence document (5 MB, about 7 MB as base64)
  app.use("/auth/sign-up", express.json({ limit: "8mb" }));
  const licences = options.licenceStore ?? imageStoreFromEnv(process.env, process.env.LICENCES_BUCKET ?? "licences");

  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(reservationsRouter(new ReservationService(pool)));
  app.use(alertsRouter(new AlertService(pool)));
  app.use(paymentsRouter(payments));
  app.use(ratingsRouter(new RatingService(pool)));
  app.use(prescriptionsRouter(prescriptions));
  if (images instanceof LocalImageStore) app.use(localFilesRouter(images));

  // Pharmacist accounts and the dashboard's stock. `signedIn` is the check to
  // add to any route that only a pharmacist may call.
  const secret = sessionSecret();
  const signedIn = requirePharmacist(pool, secret);
  app.use(authRouter(pool, secret, signedIn, licences));
  app.use(stockRouter(new StockService(pool), signedIn));

  app.use((req) => {
    throw new ApiError(404, "not_found", `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
