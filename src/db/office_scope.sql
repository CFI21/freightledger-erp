-- Phase 5: per-office data scoping.
-- Rate cards can be office-specific (office_id set) or shared group-wide (office_id NULL, created by ADMIN).
-- Additive migration: IF NOT EXISTS, existing databases are never rebuilt or wiped.
ALTER TABLE rate_cards ADD COLUMN IF NOT EXISTS office_id INTEGER REFERENCES offices(id);
CREATE INDEX IF NOT EXISTS idx_rate_cards_office ON rate_cards(office_id);
