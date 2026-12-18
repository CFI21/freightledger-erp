-- Trade / logistics documents attached to a Job ID.
-- Additive migration: existing databases and demo data are never rebuilt.
CREATE TABLE IF NOT EXISTS logistics_trade_documents (
  id             BIGSERIAL PRIMARY KEY,
  shipment_id    BIGINT NOT NULL REFERENCES shipments(id),
  doc_type       TEXT NOT NULL CHECK (doc_type IN ('CUSTOMS_DECLARATION','PACKING_LIST','MANIFEST','DELIVERY_ORDER')),
  doc_no         TEXT NOT NULL,
  issue_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  status         TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('DRAFT','ISSUED','SURRENDERED','CLEARED','CANCELLED')),
  port           TEXT,
  reference_no   TEXT,
  vessel_flight  TEXT,
  voyage         TEXT,
  container_no   TEXT,
  consignee      TEXT,
  packages       INTEGER,
  gross_weight   NUMERIC(18,4),
  volume_cbm     NUMERIC(18,4),
  entry_type     TEXT,
  customs_code   TEXT,
  packing_marks  TEXT,
  bl_count       INTEGER,
  release_date   DATE,
  cargo_desc     TEXT,
  fee_amount     NUMERIC(18,4) NOT NULL DEFAULT 0,
  charge_id      BIGINT,
  notes          TEXT,
  created_by     BIGINT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, doc_type, doc_no)
);
CREATE INDEX IF NOT EXISTS idx_logistics_trade_documents_shipment
  ON logistics_trade_documents(shipment_id);
