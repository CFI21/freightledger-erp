-- Phase 4: Rate cards & tariff agreements.
-- Buy / sell rate cards per carrier or agent, trade lane (POL -> POD), container type and charge code,
-- valid for a date window. Used to prefill booking estimates (and shown live on the Create Job form).
-- Additive migration: IF NOT EXISTS, existing databases are never rebuilt or wiped.

CREATE TABLE IF NOT EXISTS rate_cards (
  id              BIGSERIAL PRIMARY KEY,
  card_no         TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('SEA','AIR','LOGISTICS','WM','CUSTOMS')),
  service_type    TEXT NOT NULL CHECK (service_type IN ('OCEAN_FCL','OCEAN_LCL','AIR','ROAD','WAREHOUSE','CUSTOMS')),
  direction       TEXT NOT NULL DEFAULT 'ANY' CHECK (direction IN ('EXPORT','IMPORT','ANY')),
  layer           TEXT NOT NULL CHECK (layer IN ('SELL','COST')),
  partner_id      INTEGER REFERENCES partners(id),        -- carrier / agent / vendor the rate is agreed with (blank = generic market rate)
  pol             TEXT,                                   -- blank / NULL = any origin port
  pod             TEXT,                                   -- blank / NULL = any destination port
  container_type  TEXT,                                   -- NULL = any; 'LCL' / 'W/M' / 'KG' / 'BL' = weight-basis pricing
  charge_code     TEXT NOT NULL REFERENCES charge_codes(code),
  description     TEXT NOT NULL,
  pricing_basis   TEXT NOT NULL DEFAULT 'UNIT' CHECK (pricing_basis IN ('UNIT','W_M','KG','BL')),
  qty             NUMERIC(18,4) NOT NULL DEFAULT 1 CHECK (qty > 0),      -- units covered by unit_rate (e.g. 1 container, 1 CBM)
  unit_rate       NUMERIC(18,4) NOT NULL CHECK (unit_rate >= 0),        -- rate per pricing unit, in currency
  currency        TEXT NOT NULL DEFAULT 'USD',
  min_charge      NUMERIC(18,4) NOT NULL DEFAULT 0,
  valid_from      DATE NOT NULL DEFAULT CURRENT_DATE,
  valid_to        DATE,
  status          TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','CANCELLED')),
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX IF NOT EXISTS idx_rate_cards_mode ON rate_cards(mode, service_type, layer);
CREATE INDEX IF NOT EXISTS idx_rate_cards_partner ON rate_cards(partner_id);
CREATE INDEX IF NOT EXISTS idx_rate_cards_lane ON rate_cards(pol, pod);
CREATE INDEX IF NOT EXISTS idx_rate_cards_validity ON rate_cards(valid_from, valid_to);
CREATE INDEX IF NOT EXISTS idx_rate_cards_status ON rate_cards(status);

-- Estimated charge lines booked from a rate card are tagged so the prefill is traceable:
-- source_type = 'RATE_CARD', source_ref = 'RATE_CARD:<card_no>:<SELL|COST>' (legacy DBs lack the value, so the column is widened).
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'shipment_charges'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%source_type%'
  LOOP
    EXECUTE format('ALTER TABLE shipment_charges DROP CONSTRAINT %I', c.conname);
  END LOOP;
  ALTER TABLE shipment_charges ADD CONSTRAINT shipment_charges_source_type_check
    CHECK (source_type IN ('MANUAL','AI_OCR','WMS','FLEET','CUSTOMS','NL_COPILOT','SOA','ADJUSTMENT','EVENT_ENGINE','PASSTHROUGH','RATE_CARD'));
END $$;
