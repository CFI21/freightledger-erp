-- Phase 3.7: optional manager approval before posting damage / repair costs above a threshold.
-- Every damage record carries an approval state; records whose cost (or recharge) in USD-equivalent
-- is at or above the configured threshold (app_settings, default 1000 USD) must be approved by a
-- manager (maker-checker: the requester cannot approve their own record) before postDamageRepair runs.
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED';
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_amount_usd NUMERIC(18,4) NOT NULL DEFAULT 0;
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_threshold NUMERIC(18,4);
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_requested_by INTEGER REFERENCES users(id);
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_requested_at TIMESTAMPTZ;
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_decided_by INTEGER REFERENCES users(id);
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_decided_at TIMESTAMPTZ;
ALTER TABLE cntr_damage_repairs ADD COLUMN IF NOT EXISTS approval_note TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cntr_damage_repairs_approval_status_chk') THEN
    ALTER TABLE cntr_damage_repairs ADD CONSTRAINT cntr_damage_repairs_approval_status_chk
      CHECK (approval_status IN ('NOT_REQUIRED','PENDING','APPROVED','REJECTED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_cntr_damage_repairs_approval ON cntr_damage_repairs(approval_status);
CREATE INDEX IF NOT EXISTS idx_cntr_damage_repairs_approval_requested_by ON cntr_damage_repairs(approval_requested_by);

-- Default threshold (USD-equivalent, inclusive). Change with:
--   INSERT INTO app_settings(key, value) VALUES ('damage_approval_threshold_usd', '2500')
--   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
-- A threshold of 0 disables the gate.
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO app_settings(key, value) VALUES ('damage_approval_threshold_usd', '1000')
  ON CONFLICT (key) DO NOTHING;
