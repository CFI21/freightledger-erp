-- Phase 3.7: DEM/DET waiver / reduction workflow (maker-checker).
-- An applied tariff application can be waived (full) or reduced (partial) with a manager decision.
-- Requesting never touches the posted charges; approving writes the reduction onto the owner charge
-- (and the customer SELL line while it is still WIP), posts an ADJUSTMENT voucher and records the audit trail.
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_status TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_mode TEXT;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_requested_amount NUMERIC(18,4);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_approved_amount NUMERIC(18,4);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_original_amount NUMERIC(18,4);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_reason TEXT;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_requested_by INTEGER REFERENCES users(id);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_requested_at TIMESTAMPTZ;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_decided_by INTEGER REFERENCES users(id);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_decided_at TIMESTAMPTZ;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_note TEXT;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_voucher_id BIGINT REFERENCES journal_vouchers(id);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS waiver_journal JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cntr_det_applications_waiver_status_chk') THEN
    ALTER TABLE cntr_det_applications ADD CONSTRAINT cntr_det_applications_waiver_status_chk
      CHECK (waiver_status IN ('NONE','REQUESTED','APPROVED','REJECTED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_cntr_det_applications_waiver ON cntr_det_applications(waiver_status);
CREATE INDEX IF NOT EXISTS idx_cntr_det_applications_waiver_req_by ON cntr_det_applications(waiver_requested_by);
