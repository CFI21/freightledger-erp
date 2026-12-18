-- Applied demurrage/detention tariff register.
-- Links each container to the country/port slab tariff that was applied (with the slab
-- breakdown and the resulting owner charge), so the tariff is traceable per container.
-- Additive migration: existing databases are never rebuilt or wiped.
ALTER TABLE cntr_det_slabs ADD COLUMN IF NOT EXISTS unlocode TEXT;
UPDATE cntr_det_slabs SET unlocode='AEJEA' WHERE port_code='JEA' AND unlocode IS NULL;
UPDATE cntr_det_slabs SET unlocode='NLRTM' WHERE port_code='ROT' AND unlocode IS NULL;
UPDATE cntr_det_slabs SET unlocode='SGSIN' WHERE port_code='SIN' AND unlocode IS NULL;
UPDATE cntr_det_slabs SET unlocode='USLAX' WHERE port_code='LAX' AND unlocode IS NULL;

CREATE TABLE IF NOT EXISTS cntr_det_applications (
  id              BIGSERIAL PRIMARY KEY,
  applied_no      TEXT NOT NULL UNIQUE,
  container_id    BIGINT NOT NULL REFERENCES cntr_containers(id),
  owner_id        INTEGER REFERENCES cntr_owners(id),
  shipment_id     INTEGER REFERENCES shipments(id),
  office_id       INTEGER REFERENCES offices(id),
  charge_type     TEXT NOT NULL CHECK (charge_type IN ('DEMURRAGE','DETENTION')),
  country_code    TEXT NOT NULL,
  port_code       TEXT NOT NULL,
  container_type  TEXT NOT NULL DEFAULT 'ALL',
  free_days       INTEGER NOT NULL DEFAULT 0,
  start_date      DATE NOT NULL,
  end_date        DATE NOT NULL,
  total_days      INTEGER NOT NULL,
  chargeable_days INTEGER NOT NULL,
  containers      INTEGER NOT NULL DEFAULT 1,
  currency        TEXT NOT NULL DEFAULT 'USD',
  total           NUMERIC(18,4) NOT NULL DEFAULT 0,
  slabs_used      JSONB NOT NULL DEFAULT '[]'::jsonb,
  charge_id       BIGINT REFERENCES cntr_owner_charges(id),
  status          TEXT NOT NULL DEFAULT 'QUOTED' CHECK (status IN ('QUOTED','POSTED','CANCELLED')),
  notes           TEXT,
  created_by      INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cntr_det_app_container ON cntr_det_applications(container_id);
CREATE INDEX IF NOT EXISTS idx_cntr_det_app_owner     ON cntr_det_applications(owner_id);
CREATE INDEX IF NOT EXISTS idx_cntr_det_app_status    ON cntr_det_applications(status);
