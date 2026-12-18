-- Container owner register, owner charge ledger, refunds/settlements and owner stock.
-- Additive migration: existing databases are never rebuilt or wiped.
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS owner_stock_since DATE;

CREATE TABLE IF NOT EXISTS cntr_owners (
  id                SERIAL PRIMARY KEY,
  partner_id        INTEGER NOT NULL UNIQUE REFERENCES partners(id),
  owner_code        TEXT NOT NULL UNIQUE,
  payment_terms     INTEGER NOT NULL DEFAULT 30,
  currency          TEXT NOT NULL DEFAULT 'USD',
  daily_lease_rate  NUMERIC(18,4) NOT NULL DEFAULT 0,
  deposit_required  NUMERIC(18,4) NOT NULL DEFAULT 0,
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  notes             TEXT,
  created_by        INTEGER REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cntr_owner_charges (
  id              BIGSERIAL PRIMARY KEY,
  owner_id        INTEGER NOT NULL REFERENCES cntr_owners(id),
  container_id    BIGINT REFERENCES cntr_containers(id),
  shipment_id     INTEGER REFERENCES shipments(id),
  office_id       INTEGER REFERENCES offices(id),
  charge_type     TEXT NOT NULL CHECK (charge_type IN ('LEASE_RENT','DETENTION','DEMURRAGE','DAMAGE','REPAIR','CLEANING','LOST_SEAL','STORAGE','HANDLING','DEPOSIT','REFUND','OTHER')),
  direction       TEXT NOT NULL CHECK (direction IN ('TO_OWNER','FROM_OWNER')),
  amount          NUMERIC(18,4) NOT NULL CHECK (amount >= 0),
  currency        TEXT NOT NULL DEFAULT 'USD',
  fx_rate         NUMERIC(18,8) NOT NULL DEFAULT 1,
  charge_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  due_date        DATE,
  reference_no    TEXT,
  status          TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PARTIAL','SETTLED','CANCELLED')),
  settled_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,
  settlement_ref  TEXT,
  charge_id       BIGINT,
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_owner_charges_owner   ON cntr_owner_charges(owner_id);
CREATE INDEX IF NOT EXISTS idx_cntr_owner_charges_status  ON cntr_owner_charges(status);
CREATE INDEX IF NOT EXISTS idx_cntr_owner_charges_dir     ON cntr_owner_charges(direction);

CREATE TABLE IF NOT EXISTS cntr_owner_settlements (
  id              BIGSERIAL PRIMARY KEY,
  settlement_no   TEXT NOT NULL UNIQUE,
  owner_id        INTEGER NOT NULL REFERENCES cntr_owners(id),
  office_id       INTEGER REFERENCES offices(id),
  settlement_date DATE NOT NULL DEFAULT CURRENT_DATE,
  direction       TEXT NOT NULL CHECK (direction IN ('TO_OWNER','FROM_OWNER')),
  amount          NUMERIC(18,4) NOT NULL CHECK (amount > 0),
  currency        TEXT NOT NULL DEFAULT 'USD',
  fx_rate         NUMERIC(18,8) NOT NULL DEFAULT 1,
  reference_no    TEXT,
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_owner_settlements_owner ON cntr_owner_settlements(owner_id);

CREATE TABLE IF NOT EXISTS cntr_owner_settlement_lines (
  id            BIGSERIAL PRIMARY KEY,
  settlement_id BIGINT NOT NULL REFERENCES cntr_owner_settlements(id),
  charge_id     BIGINT NOT NULL REFERENCES cntr_owner_charges(id),
  amount        NUMERIC(18,4) NOT NULL CHECK (amount > 0),
  UNIQUE (settlement_id, charge_id)
);
