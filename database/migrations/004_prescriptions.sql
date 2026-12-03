-- 004: prescription rules (Backend 2)

-- A pharmacy answers a prescription once. Two clicks at the same moment
-- can't both get in: the second one hits this index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_prescription_response_per_pharmacy
  ON prescription_responses (prescription_id, pharmacy_id);

-- Sending a patient to yourself makes no sense.
DO $$ BEGIN
  ALTER TABLE prescription_responses
    ADD CONSTRAINT referral_not_self CHECK (referred_pharmacy_id IS NULL OR referred_pharmacy_id <> pharmacy_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- The pharmacist inbox: open prescriptions of one wilaya, newest first.
-- (idx_prescriptions_wilaya_status from 001 only covers 'uploaded'; the inbox also shows 'answered'.)
CREATE INDEX IF NOT EXISTS idx_prescriptions_open_by_wilaya
  ON prescriptions (wilaya, created_at DESC)
  WHERE status <> 'closed';
