-- Container damage & repair register with explicit payer (who bears the cost) and
-- collector (who receives the recharge) roles, plus a REP charge code for Job ID posting.
-- Additive migration: existing databases are never rebuilt or wiped.
CREATE TABLE IF NOT EXISTS cntr_damage_repairs (
  id                   BIGSERIAL PRIMARY KEY,
  record_no            TEXT NOT NULL UNIQUE,
  container_id         BIGINT NOT NULL REFERENCES cntr_containers(id),
  owner_id             INTEGER REFERENCES cntr_owners(id),
  agent_partner_id     INTEGER REFERENCES partners(id),
  shipment_id          INTEGER REFERENCES shipments(id),
  office_id            INTEGER REFERENCES offices(id),
  report_date          DATE NOT NULL DEFAULT CURRENT_DATE,
  damage_type          TEXT NOT NULL CHECK (damage_type IN ('DENT','CRACK','HOLE','CORROSION','LEAK','BROKEN_DOOR','BROKEN_LOCK','FLOOR_DAMAGE','CLEANING','LOST_SEAL','OTHER')),
  severity             TEXT NOT NULL DEFAULT 'MINOR' CHECK (severity IN ('MINOR','MAJOR','TOTAL_LOSS')),
  description          TEXT NOT NULL,
  location             TEXT,
  status               TEXT NOT NULL DEFAULT 'REPORTED' CHECK (status IN ('REPORTED','ASSESSED','APPROVED','IN_REPAIR','REPAIRED','SETTLED','WAIVED')),
  repair_vendor        TEXT,
  repaired_at          DATE,
  currency             TEXT NOT NULL DEFAULT 'USD',
  cost_amount          NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (cost_amount >= 0),
  revenue_amount       NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (revenue_amount >= 0),
  -- Payer = who bears / pays the repair cost: OWNER | AGENT | COMPANY (us)
  payer_role           TEXT NOT NULL CHECK (payer_role IN ('OWNER','AGENT','COMPANY')),
  -- Collector = who receives the recharge / revenue: OWNER | AGENT | COMPANY (us)
  collector_role       TEXT NOT NULL CHECK (collector_role IN ('OWNER','AGENT','COMPANY')),
  payer_partner_id     INTEGER REFERENCES partners(id),
  collector_partner_id INTEGER REFERENCES partners(id),
  cost_charge_id       BIGINT REFERENCES cntr_owner_charges(id),
  revenue_charge_id    BIGINT REFERENCES cntr_owner_charges(id),
  job_cost_charge_id   INTEGER REFERENCES shipment_charges(id),
  job_revenue_charge_id INTEGER REFERENCES shipment_charges(id),
  posted_at            TIMESTAMPTZ,
  notes                TEXT,
  created_by           INTEGER,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_damage_container ON cntr_damage_repairs(container_id);
CREATE INDEX IF NOT EXISTS idx_cntr_damage_owner     ON cntr_damage_repairs(owner_id);
CREATE INDEX IF NOT EXISTS idx_cntr_damage_agent     ON cntr_damage_repairs(agent_partner_id);
CREATE INDEX IF NOT EXISTS idx_cntr_damage_status    ON cntr_damage_repairs(status);

-- Damage & repair need a charge code with both REVENUE and COST accounts so the
-- Job ID can carry the recharge (SELL) and the repair cost (COST) lines.
INSERT INTO charge_codes (code, description, category, rev_account, cost_account, is_pass_through, is_taxable)
VALUES ('REP','Container Damage & Repair','REVENUE','4140','5160',FALSE,TRUE)
ON CONFLICT (code) DO NOTHING;
