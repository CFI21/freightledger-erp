-- Container management: depot network, container master, movement ledger and agent tasks.
-- Additive migration: uses IF NOT EXISTS, so existing databases are never rebuilt or wiped.

CREATE TABLE IF NOT EXISTS cntr_depots (
  id          SERIAL PRIMARY KEY,
  office_id   INTEGER NOT NULL REFERENCES offices(id),
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  address     TEXT,
  contact     TEXT,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cntr_containers (
  id                BIGSERIAL PRIMARY KEY,
  container_no      TEXT NOT NULL UNIQUE,
  container_type    TEXT NOT NULL DEFAULT '40GP' CHECK (container_type IN ('20GP','40GP','40HC','45HC','20RF','40RF','LCL','OTHER')),
  owner_type        TEXT NOT NULL DEFAULT 'LEASED' CHECK (owner_type IN ('OWNED','LEASED','CUSTOMER')),
  owner_partner_id  INTEGER REFERENCES partners(id),
  status            TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','AT_DEPOT','GATED_OUT','IN_TRANSIT','AT_CUSTOMS','AT_FACILITY','EMPTY_RETURNED','HOLD','DAMAGED','RETIRED')),
  current_office_id INTEGER REFERENCES offices(id),
  current_depot_id  INTEGER REFERENCES cntr_depots(id),
  current_agent_id  INTEGER REFERENCES partners(id),
  shipment_id       INTEGER REFERENCES shipments(id),
  last_location     TEXT,
  seal_no           TEXT,
  free_until        DATE,
  notes             TEXT,
  created_by        INTEGER REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_containers_office  ON cntr_containers(current_office_id);
CREATE INDEX IF NOT EXISTS idx_cntr_containers_status  ON cntr_containers(status);
CREATE INDEX IF NOT EXISTS idx_cntr_containers_shipment ON cntr_containers(shipment_id);

CREATE TABLE IF NOT EXISTS cntr_movements (
  id              BIGSERIAL PRIMARY KEY,
  container_id    BIGINT NOT NULL REFERENCES cntr_containers(id),
  movement_type   TEXT NOT NULL CHECK (movement_type IN ('GATE_IN','GATE_OUT','LOADING','DISCHARGE','TRANSFER','DEPOT_IN','DEPOT_OUT','AGENT_HANDOVER','EMPTY_RETURN','CUSTOMS_HOLD','RELEASE','INSPECTION')),
  move_date       TIMESTAMP NOT NULL DEFAULT now(),
  from_office_id  INTEGER REFERENCES offices(id),
  to_office_id    INTEGER REFERENCES offices(id),
  from_depot_id   INTEGER REFERENCES cntr_depots(id),
  to_depot_id     INTEGER REFERENCES cntr_depots(id),
  from_agent_id   INTEGER REFERENCES partners(id),
  to_agent_id     INTEGER REFERENCES partners(id),
  shipment_id     INTEGER REFERENCES shipments(id),
  reference_no    TEXT,
  seal_no         TEXT,
  charge_code     TEXT,
  fee_amount      NUMERIC(18,4) NOT NULL DEFAULT 0,
  charge_id       BIGINT,
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_movements_container ON cntr_movements(container_id);
CREATE INDEX IF NOT EXISTS idx_cntr_movements_date     ON cntr_movements(move_date DESC);

CREATE TABLE IF NOT EXISTS cntr_agent_tasks (
  id            BIGSERIAL PRIMARY KEY,
  task_no       TEXT NOT NULL UNIQUE,
  container_id  BIGINT NOT NULL REFERENCES cntr_containers(id),
  office_id     INTEGER NOT NULL REFERENCES offices(id),
  agent_id      INTEGER NOT NULL REFERENCES partners(id),
  task_type     TEXT NOT NULL CHECK (task_type IN ('PICKUP','DELIVERY','STUFFING','DESTUFFING','CUSTOMS_CLEARANCE','EMPTY_RETURN','INSPECTION','REPAIR','DOCUMENTATION')),
  status        TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ASSIGNED','IN_PROGRESS','DONE','BLOCKED','CANCELLED')),
  due_date      DATE,
  completed_at  TIMESTAMPTZ,
  shipment_id   INTEGER REFERENCES shipments(id),
  reference_no  TEXT,
  charge_code   TEXT,
  fee_amount    NUMERIC(18,4) NOT NULL DEFAULT 0,
  charge_id     BIGINT,
  notes         TEXT,
  created_by    INTEGER REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_tasks_office  ON cntr_agent_tasks(office_id);
CREATE INDEX IF NOT EXISTS idx_cntr_tasks_status  ON cntr_agent_tasks(status);
CREATE INDEX IF NOT EXISTS idx_cntr_tasks_agent   ON cntr_agent_tasks(agent_id);
