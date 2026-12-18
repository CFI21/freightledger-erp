-- Freight booking metadata extension.
-- Kept outside schema.sql so the core schema signature is unchanged and existing
-- demo/production databases are upgraded in place without a rebuild.
CREATE TABLE IF NOT EXISTS shipment_booking_details (
  shipment_id        INTEGER PRIMARY KEY REFERENCES shipments(id) ON DELETE CASCADE,
  mode               TEXT NOT NULL CHECK (mode IN ('SEA','AIR')),
  direction          TEXT NOT NULL CHECK (direction IN ('IMPORT','EXPORT')),
  shipper            TEXT,
  consignee          TEXT,
  notify_party       TEXT,
  carrier_id         INTEGER REFERENCES partners(id),
  vessel_flight      TEXT,
  voyage             TEXT,
  mbl_no             TEXT,
  hbl_no             TEXT,
  awb_no             TEXT,
  hawb_no            TEXT,
  container_no       TEXT,
  container_type     TEXT,
  packages           INTEGER,
  gross_weight       NUMERIC(18,3),
  chargeable_weight  NUMERIC(18,3),
  volume_cbm         NUMERIC(18,3),
  pickup_place       TEXT,
  delivery_place     TEXT,
  cargo_desc         TEXT,
  booking_date       DATE,
  etd                DATE,
  eta                DATE,
  incoterm           TEXT,
  notes              TEXT,
  created_by         INTEGER REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shipment_booking_details_mode ON shipment_booking_details(mode, direction);
