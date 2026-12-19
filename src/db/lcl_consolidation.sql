-- Phase 4: LCL consolidation (co-load) — house jobs consolidated into one master container job.
--
--   lcl_consol_jobs   : header of one consolidation (MBL, container type, capacity, carrier, route).
--   lcl_consol_houses : link table — an OCEAN_LCL house job (shipment) assigned to a consolidation,
--                        with its cargo measure (packages, gross weight, volume) and cargo description.
--   lcl_consol_cost_alloc : one row per allocated cost line of the consolidation, split over the
--                        houses pro-rata by W/M factor (max of 1 CBM, 1000 kg) — the LCL industry basis.
--
-- Additive migration: IF NOT EXISTS / column defaults only, existing databases are never rebuilt or wiped.

CREATE TABLE IF NOT EXISTS lcl_consol_jobs (
  id               BIGSERIAL PRIMARY KEY,
  consol_no        TEXT NOT NULL UNIQUE,
  title            TEXT,
  office_id        INTEGER NOT NULL REFERENCES offices(id),
  carrier_id       INTEGER REFERENCES partners(id),
  vessel_flight    TEXT,
  voyage           TEXT,
  mbl_no           TEXT,
  pol              TEXT,
  pod              TEXT,
  container_type   TEXT NOT NULL DEFAULT '40HC' CHECK (container_type IN ('20GP','40GP','40HC','45HC','OTHER')),
  capacity_cbm     NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (capacity_cbm >= 0),   -- 0 = no cap check
  max_weight_kg    NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (max_weight_kg >= 0),
  etd              DATE,
  eta              DATE,
  currency         TEXT NOT NULL DEFAULT 'USD',
  fx_rate          NUMERIC(18,8) NOT NULL DEFAULT 1,
  status           TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','CANCELLED')),
  -- master container job of the consolidation (one FCL shipment holding the carrier-side carry costs)
  master_shipment_id INTEGER REFERENCES shipments(id),
  master_job_no    TEXT,
  close_summary    JSONB,
  notes            TEXT,
  created_by       INTEGER REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at        TIMESTAMPTZ,
  closed_by        INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_jobs_status ON lcl_consol_jobs(status);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_jobs_lane ON lcl_consol_jobs(pol, pod);

CREATE TABLE IF NOT EXISTS lcl_consol_houses (
  id           BIGSERIAL PRIMARY KEY,
  consol_id    BIGINT NOT NULL REFERENCES lcl_consol_jobs(id) ON DELETE CASCADE,
  shipment_id  INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  hbl_no       TEXT,
  packages     INTEGER NOT NULL DEFAULT 0 CHECK (packages >= 0),
  gross_weight NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (gross_weight >= 0),   -- kg
  volume_cbm   NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (volume_cbm >= 0),
  wm           NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (wm >= 0),            -- W/M factor = max(volume CBM, weight kg / 1000)
  cargo_desc   TEXT,
  notes        TEXT,
  added_by     INTEGER REFERENCES users(id),
  added_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (consol_id, shipment_id)
);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_houses_consol ON lcl_consol_houses(consol_id);
-- one house job can only be consolidated into one consolidation
CREATE UNIQUE INDEX IF NOT EXISTS ux_lcl_consol_houses_shipment ON lcl_consol_houses(shipment_id);

-- One allocated cost line of a consolidation: total_amount in consol currency split over the linked
-- houses by W/M share. Source line = consolidated job COST estimate (+ revenue posting) or consol-level
-- recharges (destination CFS, deconsolidation). status: ALLOCATED -> POSTED (lines booked on houses) -> REVERSED.
CREATE TABLE IF NOT EXISTS lcl_consol_cost_alloc (
  id            BIGSERIAL PRIMARY KEY,
  consol_id     BIGINT NOT NULL REFERENCES lcl_consol_jobs(id) ON DELETE CASCADE,
  charge_code   TEXT NOT NULL REFERENCES charge_codes(code),
  layer         TEXT NOT NULL DEFAULT 'COST' CHECK (layer IN ('COST','SELL')),
  description   TEXT,
  vendor_id     INTEGER REFERENCES partners(id),
  currency      TEXT NOT NULL DEFAULT 'USD',
  total_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,
  basis         TEXT NOT NULL DEFAULT 'W_M' CHECK (basis IN ('W_M','CBM','KG','EQUAL')),
  total_wm      NUMERIC(18,4) NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'ALLOCATED' CHECK (status IN ('ALLOCATED','POSTED','REVERSED')),
  source_ref    TEXT,                                    -- e.g. CONSOL:<consol_no>:<charge_code>:<layer> or manual tag
  posted_at     TIMESTAMPTZ,
  posted_by     INTEGER REFERENCES users(id),
  reversed_at   TIMESTAMPTZ,
  reversed_by   INTEGER REFERENCES users(id),
  created_by    INTEGER REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_cost_consol ON lcl_consol_cost_alloc(consol_id);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_cost_status ON lcl_consol_cost_alloc(status);

-- Per-house allocation of each postable cost line (written when the line is posted).
CREATE TABLE IF NOT EXISTS lcl_consol_alloc_lines (
  id            BIGSERIAL PRIMARY KEY,
  alloc_id      BIGINT NOT NULL REFERENCES lcl_consol_cost_alloc(id) ON DELETE CASCADE,
  consol_id     BIGINT NOT NULL REFERENCES lcl_consol_jobs(id) ON DELETE CASCADE,
  shipment_id   INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  basis_qty     NUMERIC(18,4) NOT NULL DEFAULT 0,        -- the house's measure on the allocation basis
  share_pct     NUMERIC(9,4) NOT NULL DEFAULT 0,
  amount        NUMERIC(18,4) NOT NULL DEFAULT 0,        -- consol currency
  charge_id     BIGINT REFERENCES shipment_charges(id) ON DELETE SET NULL,
  voucher_id    INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_alloc_lines_alloc ON lcl_consol_alloc_lines(alloc_id);
CREATE INDEX IF NOT EXISTS idx_lcl_consol_alloc_lines_ship ON lcl_consol_alloc_lines(shipment_id);

-- Source type tag so allocated lines are traceable back to the consolidation allocation row.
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
    CHECK (source_type IN ('MANUAL','AI_OCR','WMS','FLEET','CUSTOMS','NL_COPILOT','SOA','ADJUSTMENT','EVENT_ENGINE','PASSTHROUGH','RATE_CARD','CONSOL'));
END $$;
