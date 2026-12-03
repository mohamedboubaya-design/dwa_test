-- 003: job queue + back-in-stock trigger (Backend 2)
--
-- The worker (apps/backend/src/worker.ts) takes jobs from this table.
-- FOR UPDATE SKIP LOCKED lets several workers share it without taking the same job.

CREATE TABLE IF NOT EXISTS jobs (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type          TEXT        NOT NULL,
  payload       JSONB       NOT NULL DEFAULT '{}',
  dedup_key     TEXT        UNIQUE,            -- same key twice = one job
  status        TEXT        NOT NULL DEFAULT 'queued'
                CONSTRAINT valid_job_status CHECK (status IN ('queued', 'running', 'done', 'dead')),
  run_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts      INT         NOT NULL DEFAULT 0,
  max_attempts  INT         NOT NULL DEFAULT 5,
  locked_by     TEXT,
  locked_until  TIMESTAMPTZ,                   -- lease: if the worker dies, the job comes back after this
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs (run_at, id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_jobs_lease ON jobs (locked_until) WHERE status = 'running';

-- One active back-in-stock alert per patient and medicine (asking twice keeps the first one).
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_back_in_stock
  ON stock_alerts_reminders (user_id, medicine_id)
  WHERE alert_type = 'back_in_stock' AND is_active;

CREATE INDEX IF NOT EXISTS idx_alerts_back_in_stock
  ON stock_alerts_reminders (medicine_id)
  WHERE alert_type = 'back_in_stock' AND is_active;

CREATE INDEX IF NOT EXISTS idx_alerts_refill_due
  ON stock_alerts_reminders (next_trigger_at)
  WHERE alert_type = 'refill_reminder' AND is_active;

-- When a batch goes from "nothing to sell" to "something to sell", queue a back_in_stock job.
-- Doing it in a trigger catches every way stock comes back: a delivery, a cancelled
-- reservation, an expired hold. And the job is only created if the stock change commits.
CREATE OR REPLACE FUNCTION fn_queue_back_in_stock()
RETURNS TRIGGER AS $$
DECLARE
  was_available BOOLEAN := false;
BEGIN
  IF NEW.total_quantity - NEW.reserved_quantity <= 0 OR NEW.expiry_date < CURRENT_DATE THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    was_available := OLD.total_quantity - OLD.reserved_quantity > 0 AND OLD.expiry_date >= CURRENT_DATE;
  END IF;

  IF NOT was_available THEN
    -- the minute in the key folds a burst of updates into one job
    INSERT INTO jobs (type, payload, dedup_key)
    VALUES ('back_in_stock',
            jsonb_build_object('medicine_id', NEW.medicine_id, 'pharmacy_id', NEW.pharmacy_id),
            format('back_in_stock:%s:%s:%s', NEW.pharmacy_id, NEW.medicine_id,
                   to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI')))
    ON CONFLICT (dedup_key) DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_queue_back_in_stock ON pharmacy_stock;
CREATE TRIGGER trg_queue_back_in_stock
  AFTER INSERT OR UPDATE OF total_quantity, reserved_quantity, expiry_date ON pharmacy_stock
  FOR EACH ROW EXECUTE FUNCTION fn_queue_back_in_stock();
