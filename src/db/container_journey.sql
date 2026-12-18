-- Container journey: every container enters the fleet by purchase, exchange, lease or one-way lease.
-- Additive migration: existing databases are never rebuilt or wiped.
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_type TEXT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_date DATE;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquired_from_partner_id INTEGER REFERENCES partners(id);
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_location TEXT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_ref TEXT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_cost NUMERIC(18,4) NOT NULL DEFAULT 0;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS acquisition_currency TEXT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS return_office_id INTEGER REFERENCES offices(id);
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS journey_started_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_cntr_containers_acq ON cntr_containers(acquisition_type);
