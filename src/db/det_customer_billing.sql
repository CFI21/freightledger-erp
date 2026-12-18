-- Customer-side DEM/DET billing on tariff applications.
-- One tariff application can bill the container owner (cost), the customer (SELL on the Job ID)
-- or both. Additive migration: existing databases are never rebuilt or wiped.
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS bill_to TEXT NOT NULL DEFAULT 'OWNER';
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES partners(id);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_charge_id BIGINT REFERENCES shipment_charges(id);
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_amount NUMERIC(18,4) NOT NULL DEFAULT 0;
ALTER TABLE cntr_det_applications ADD COLUMN IF NOT EXISTS customer_currency TEXT;

CREATE INDEX IF NOT EXISTS idx_cntr_det_app_customer ON cntr_det_applications(customer_id);
CREATE INDEX IF NOT EXISTS idx_cntr_det_app_customer_charge ON cntr_det_applications(customer_charge_id);
