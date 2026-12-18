-- Lease accrual automation: monthly lease rent accrued per leased container from the owner's
-- daily_lease_rate and the period the container was held, idempotent per container / period.
-- Additive migration: existing data is never dropped.
ALTER TABLE cntr_owners ADD COLUMN IF NOT EXISTS lease_start_date DATE;

CREATE TABLE IF NOT EXISTS cntr_lease_accruals (
  id              BIGSERIAL PRIMARY KEY,
  period          TEXT NOT NULL,                                   -- YYYY-MM
  owner_id        INTEGER NOT NULL REFERENCES cntr_owners(id),
  container_id    BIGINT NOT NULL REFERENCES cntr_containers(id),
  shipment_id     INTEGER REFERENCES shipments(id),
  agent_partner_id INTEGER REFERENCES partners(id),
  office_id       INTEGER REFERENCES offices(id),
  holding_start   DATE NOT NULL,
  holding_end     DATE NOT NULL,
  days            INTEGER NOT NULL CHECK (days > 0),
  daily_rate      NUMERIC(18,4) NOT NULL,
  amount          NUMERIC(18,4) NOT NULL CHECK (amount >= 0),
  currency        TEXT NOT NULL DEFAULT 'USD',
  charge_id       BIGINT REFERENCES cntr_owner_charges(id),
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (period, container_id)
);
CREATE INDEX IF NOT EXISTS idx_cntr_lease_accruals_owner ON cntr_lease_accruals(owner_id);
CREATE INDEX IF NOT EXISTS idx_cntr_lease_accruals_charge ON cntr_lease_accruals(charge_id);
