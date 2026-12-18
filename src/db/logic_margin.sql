-- DB-level margin guard: deferred constraint trigger (fires at COMMIT).
-- Base-currency (USD) comparison; a shipment cannot be booked/shipped with estimated cost > estimated sell.
CREATE OR REPLACE FUNCTION app.check_shipment_charge_margin() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE s RECORD; sell NUMERIC; buy NUMERIC;
BEGIN
  IF TG_OP <> 'INSERT' THEN RETURN NULL; END IF;
  SELECT * INTO s FROM shipments WHERE id = NEW.shipment_id;
  IF s IS NULL OR s.status IN ('QUOTE','CANCELLED','CLOSED') THEN RETURN NULL; END IF;
  SELECT COALESCE(SUM(amount_base),0) INTO sell FROM shipment_charges WHERE shipment_id = NEW.shipment_id AND layer = 'SELL' AND charge_type = 'ESTIMATED' AND amount_base > 0 AND status <> 'CANCELLED';
  SELECT COALESCE(SUM(amount_base),0) INTO buy  FROM shipment_charges WHERE shipment_id = NEW.shipment_id AND layer = 'COST' AND charge_type = 'ESTIMATED' AND amount_base > 0 AND status <> 'CANCELLED';
  IF sell > 0 AND buy > sell THEN
    RAISE EXCEPTION 'MARGIN_GUARD: estimated cost % exceeds estimated sell % for shipment %', buy, sell, s.job_no;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_shipment_charge_margin ON shipment_charges;
CREATE CONSTRAINT TRIGGER trg_shipment_charge_margin
  AFTER INSERT ON shipment_charges DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_shipment_charge_margin();
