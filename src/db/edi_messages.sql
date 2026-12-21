-- Carrier / agent EDI (Phase 5 "Carrier & agent EDI & imports"): container-movement messages and endpoint registry.
-- Additive migration: uses IF NOT EXISTS, so existing databases are never rebuilt or wiped.

-- Configured carrier message endpoints. Each endpoint has a slug URL the carrier / agent calls to post one message:
--   POST :base/api/edi/in/:slug?commit=1    body = the raw message (EDIFACT CODECO or JSON); key in X-EDI-Key or ?key=
--   GET  :base/api/edi/in/:slug             connection info (format, last call, last status)
-- Every call is parsed and validated. The message is imported (committed) only when the endpoint is active, auto_post
-- is on and the key matches; otherwise it is a preview. The key is returned once on create / rotate and never listed.
CREATE TABLE IF NOT EXISTS edi_endpoints (
  id           SERIAL PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  format       TEXT NOT NULL DEFAULT 'auto' CHECK (format IN ('auto','edifact','json')),
  carrier_id   INTEGER REFERENCES partners(id),
  office_id    INTEGER REFERENCES offices(id),
  auto_post    BOOLEAN NOT NULL DEFAULT TRUE,
  api_key      TEXT,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  notes        TEXT,
  last_call_at TIMESTAMPTZ,
  last_status  TEXT,
  last_message TEXT,
  created_by   INTEGER REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every message received through an endpoint, with the outcome (separate from voucher_audit_log so the trailing
-- records are cheap to show on the endpoint). result_json holds the import result rows.
CREATE TABLE IF NOT EXISTS edi_messages (
  id             BIGSERIAL PRIMARY KEY,
  endpoint_id    INTEGER REFERENCES edi_endpoints(id) ON DELETE SET NULL,
  direction      TEXT NOT NULL DEFAULT 'IN' CHECK (direction IN ('IN','OUT')),
  format         TEXT NOT NULL DEFAULT 'auto' CHECK (format IN ('auto','edifact','json')),
  message_ref    TEXT,
  carrier        TEXT,
  vessel         TEXT,
  voyage         TEXT,
  kind           TEXT,
  status         TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PREVIEWED','PROCESSED','PARTIAL','ERROR','REJECTED')),
  dry_run        BOOLEAN NOT NULL DEFAULT TRUE,
  http_status    INTEGER,
  summary        TEXT,
  result_json    JSONB,
  raw            TEXT,
  bytes          INTEGER NOT NULL DEFAULT 0,
  created_by     INTEGER REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_edi_messages_endpoint ON edi_messages(endpoint_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_edi_messages_ref ON edi_messages(message_ref);

-- Container holds raised by a carrier message. 8249 status 5 (import clearance given) opens an ARRIVAL hold and applies
-- the import-side DEM/DET tariff at arrival (billed to the owner); 1..4 / 7 (refused) opens a CUSTOMS or CARRIER hold;
-- 6 / 9 (release) and 8 (empty return) close every open hold. The register keeps the latest hold in its hold_* columns,
-- cntr_holds keeps the full SET -> RELEASED history linked to the message that raised it.
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS hold_type TEXT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS hold_since DATE;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS hold_reason TEXT;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS hold_released_at TIMESTAMPTZ;
-- ETA / free-time and job attached from the carrier arrival / release message (data the carrier provides).
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS eta DATE;
ALTER TABLE cntr_containers ADD COLUMN IF NOT EXISTS telex_release BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS cntr_holds (
  id           BIGSERIAL PRIMARY KEY,
  container_id BIGINT NOT NULL REFERENCES cntr_containers(id),
  hold_type    TEXT NOT NULL CHECK (hold_type IN ('CUSTOMS','INSPECTION','CARRIER','ARRIVAL','OTHER')),
  status       TEXT NOT NULL DEFAULT 'SET' CHECK (status IN ('SET','RELEASED')),
  set_date     DATE,
  released_at  TIMESTAMPTZ,
  reason       TEXT,
  message_id   BIGINT REFERENCES edi_messages(id) ON DELETE SET NULL,
  message_ref  TEXT,
  created_by   INTEGER REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_holds_container ON cntr_holds(container_id, status);
