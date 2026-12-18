CREATE SCHEMA IF NOT EXISTS app;
-- =====================================================================
-- DB-LEVEL DOUBLE-ENTRY ENFORCEMENT (deferred constraint triggers)
-- =====================================================================
CREATE OR REPLACE FUNCTION app.check_voucher_balanced() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_id BIGINT; v_status TEXT; d NUMERIC; c NUMERIC; db NUMERIC; cb NUMERIC; td NUMERIC; tc NUMERIC; n INT;
BEGIN
  IF TG_TABLE_NAME = 'journal_lines' THEN
    v_id := COALESCE(NEW.voucher_id, OLD.voucher_id);
  ELSE
    v_id := COALESCE(NEW.id, OLD.id);
    IF OLD.status = 'POSTED' AND NEW.reversed_by_voucher_id IS DISTINCT FROM OLD.reversed_by_voucher_id THEN
      -- reversal flow: a posted voucher is never flipped; instead a one-time back-link is stamped
      -- and must point at a balanced, posted mirror reversal voucher.
      SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0), COALESCE(SUM(debit_base),0), COALESCE(SUM(credit_base),0), COUNT(*) INTO d,c,db,cb,n FROM journal_lines WHERE voucher_id = NEW.reversed_by_voucher_id AND account_code <> '';
      IF NEW.reversed_by_voucher_id IS NULL OR n < 2 OR d <> c OR db <> cb THEN
        RAISE EXCEPTION 'Voucher % cannot be linked to an unbalanced reversal voucher', OLD.voucher_no;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM journal_vouchers rv WHERE rv.id = NEW.reversed_by_voucher_id AND rv.reverses_voucher_id = OLD.id AND rv.status = 'POSTED') THEN
        RAISE EXCEPTION 'Voucher % can only be linked to a POSTED reversal voucher that reverses it', OLD.voucher_no;
      END IF;
      RETURN NULL;
    END IF;
  END IF;
  SELECT status INTO v_status FROM journal_vouchers WHERE id = v_id;
  IF v_status IN ('POSTED','REVERSED') THEN
    SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0),
           COALESCE(SUM(debit_base),0), COALESCE(SUM(credit_base),0),
           COALESCE(SUM(txn_debit),0), COALESCE(SUM(txn_credit),0), COUNT(*)
      INTO d,c,db,cb,td,tc,n FROM journal_lines WHERE voucher_id = v_id;
    IF n < 2 OR d <> c THEN
      RAISE EXCEPTION 'DB double-entry violation on voucher % : SUM(debits)=% SUM(credits)=%', v_id, d, c;
    END IF;
    IF db <> cb THEN
      RAISE EXCEPTION 'DB base-currency imbalance on voucher % : SUM(debit_base)=% SUM(credit_base)=%', v_id, db, cb;
    END IF;
    IF td <> tc THEN
      RAISE EXCEPTION 'DB transaction-currency imbalance on voucher % : SUM(txn_debit)=% SUM(txn_credit)=%', v_id, td, tc;
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER trg_voucher_balanced_on_status
  AFTER UPDATE ON journal_vouchers DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_voucher_balanced();
CREATE CONSTRAINT TRIGGER trg_voucher_balanced_on_lines
  AFTER INSERT OR UPDATE OR DELETE ON journal_lines DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_voucher_balanced();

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
CREATE CONSTRAINT TRIGGER trg_shipment_charge_margin
  AFTER INSERT ON shipment_charges DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.check_shipment_charge_margin();

