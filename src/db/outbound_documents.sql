-- Outbound documents stored as generated PDFs: House Bill of Lading, Arrival Notice, Delivery Order,
-- Debit Note and Credit Note.
-- Additive migration: existing databases and demo data are never rebuilt.
CREATE TABLE IF NOT EXISTS outbound_documents (
  id             BIGSERIAL PRIMARY KEY,
  doc_type       TEXT NOT NULL CHECK (doc_type IN ('HOUSE_BL','ARRIVAL_NOTICE','DELIVERY_ORDER','DEBIT_NOTE','CREDIT_NOTE')),
  doc_no         TEXT NOT NULL UNIQUE,
  shipment_id    BIGINT NOT NULL REFERENCES shipments(id),
  office_id      INTEGER NOT NULL REFERENCES offices(id),
  partner_id     INTEGER REFERENCES partners(id),
  currency       TEXT NOT NULL DEFAULT 'USD',
  total_amount   NUMERIC(18,4) NOT NULL DEFAULT 0,
  total_base     NUMERIC(18,4) NOT NULL DEFAULT 0,
  payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
  pdf            BYTEA NOT NULL,
  pdf_size       INTEGER NOT NULL DEFAULT 0,
  filename       TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED','CANCELLED')),
  notes          TEXT,
  created_by     INTEGER REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at   TIMESTAMPTZ,
  cancelled_by   INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_outbound_documents_shipment ON outbound_documents(shipment_id);
CREATE INDEX IF NOT EXISTS idx_outbound_documents_office ON outbound_documents(office_id);
CREATE INDEX IF NOT EXISTS idx_outbound_documents_type ON outbound_documents(doc_type);
