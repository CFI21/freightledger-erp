-- Partner changes caused by container movements, plus a live owner-container register view.
-- Additive migration: existing databases are never rebuilt or wiped.
CREATE TABLE IF NOT EXISTS cntr_partner_history (
  id               BIGSERIAL PRIMARY KEY,
  container_id     BIGINT NOT NULL REFERENCES cntr_containers(id),
  movement_id      BIGINT REFERENCES cntr_movements(id),
  role             TEXT NOT NULL CHECK (role IN ('OWNER','AGENT')),
  from_partner_id  INTEGER REFERENCES partners(id),
  to_partner_id    INTEGER REFERENCES partners(id),
  changed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes            TEXT
);
CREATE INDEX IF NOT EXISTS idx_cntr_partner_history_container ON cntr_partner_history(container_id);
CREATE INDEX IF NOT EXISTS idx_cntr_partner_history_role     ON cntr_partner_history(role);

CREATE OR REPLACE VIEW v_owner_containers AS
SELECT c.id,
       c.container_no,
       c.container_type,
       c.status,
       c.owner_type,
       c.owner_partner_id,
       COALESCE(ow.owner_code, op.code) owner_code,
       op.code owner_partner_code,
       op.name owner_name,
       c.current_agent_id,
       ap.code agent_code,
       ap.name agent_name,
       c.current_office_id,
       o.code office_code,
       o.name office_name,
       c.current_depot_id,
       d.code depot_code,
       d.name depot_name,
       c.shipment_id,
       s.job_no,
       c.owner_stock_since,
       c.last_location,
       c.updated_at,
       lm.movement_type last_movement,
       lm.move_date last_movement_at
  FROM cntr_containers c
  LEFT JOIN partners op ON op.id=c.owner_partner_id
  LEFT JOIN cntr_owners ow ON ow.partner_id=c.owner_partner_id
  LEFT JOIN partners ap ON ap.id=c.current_agent_id
  LEFT JOIN offices o ON o.id=c.current_office_id
  LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
  LEFT JOIN shipments s ON s.id=c.shipment_id
  LEFT JOIN LATERAL (
    SELECT m.movement_type, m.move_date
      FROM cntr_movements m WHERE m.container_id=c.id ORDER BY m.id DESC LIMIT 1
  ) lm ON TRUE;
