-- Widen booking modes from SEA/AIR to the full logistics job-mode set.
-- Additive migration: never rebuilds or wipes an existing database.
ALTER TABLE shipment_booking_details DROP CONSTRAINT IF EXISTS shipment_booking_details_mode_check;
ALTER TABLE shipment_booking_details ADD CONSTRAINT shipment_booking_details_mode_check
  CHECK (mode IN ('SEA','AIR','LOGISTICS','WM','ROAD','CUSTOMS'));
