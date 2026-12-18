-- =====================================================================
-- FreightLedger ERP  |  Step 1: Unified PostgreSQL Schema
--   ERP Operations + Job Costing Spine + Double-Entry GL + Payments
--   Money: NUMERIC(18,4)   FX rates: NUMERIC(18,8)
--   Target engine: PostgreSQL (PGlite embedded runtime compatible)
-- =====================================================================

CREATE SCHEMA IF NOT EXISTS app;

-- ---------------------------------------------------------------------
-- 1. ORGANISATION & IDENTITY
-- ---------------------------------------------------------------------
CREATE TABLE offices (
  id               SERIAL PRIMARY KEY,
  code             TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'BRANCH' CHECK (kind IN ('HQ','BRANCH')),
  parent_office_id INTEGER REFERENCES offices(id),
  country          TEXT NOT NULL DEFAULT 'AE',
  city             TEXT,
  base_currency    TEXT NOT NULL DEFAULT 'AED',
  timezone         TEXT NOT NULL DEFAULT 'Asia/Dubai',
  vat_rate         NUMERIC(6,4) NOT NULL DEFAULT 0,
  wht_rate         NUMERIC(6,4) NOT NULL DEFAULT 0,
  address          TEXT,
  trn              TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id          SERIAL PRIMARY KEY,
  username    TEXT NOT NULL UNIQUE,
  full_name   TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('ADMIN','MANAGER','ACCOUNTANT','OPERATOR','VIEWER')),
  office_id   INTEGER REFERENCES offices(id),
  active      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE cost_centers (
  id         SERIAL PRIMARY KEY,
  office_id  INTEGER NOT NULL REFERENCES offices(id),
  code       TEXT NOT NULL,
  name       TEXT NOT NULL,
  UNIQUE (office_id, code)
);

-- ---------------------------------------------------------------------
-- 2. BUSINESS PARTNERS (customers / vendors / sub-agents / dual-role)
-- ---------------------------------------------------------------------
CREATE TABLE partners (
  id              SERIAL PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  partner_type    TEXT NOT NULL CHECK (partner_type IN ('CUSTOMER','VENDOR','SUB_AGENT','OVERSEAS_PARTNER')),
  is_dual_role    BOOLEAN NOT NULL DEFAULT FALSE,
  country         TEXT,
  city            TEXT,
  email           TEXT,
  trn             TEXT,
  currency        TEXT NOT NULL DEFAULT 'AED',
  credit_limit    NUMERIC(18,4) NOT NULL DEFAULT 0,
  credit_hold     BOOLEAN NOT NULL DEFAULT FALSE,
  payment_terms   INTEGER NOT NULL DEFAULT 30,
  profit_share_pct NUMERIC(6,2) NOT NULL DEFAULT 0,   -- sub-agent share of job profit
  office_id       INTEGER REFERENCES offices(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 3. CHART OF ACCOUNTS & APPROVED RATE CARDS
-- ---------------------------------------------------------------------
CREATE TABLE chart_of_accounts (
  id             SERIAL PRIMARY KEY,
  account_code   TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  account_type   TEXT NOT NULL CHECK (account_type IN ('ASSET','LIABILITY','EQUITY','REVENUE','COGS','EXPENSE')),
  normal_side    TEXT NOT NULL CHECK (normal_side IN ('D','C')),
  fs_group       TEXT NOT NULL,        -- BALANCE_SHEET | PROFIT_AND_LOSS
  control_account TEXT NOT NULL DEFAULT 'NONE' CHECK (control_account IN
                   ('NONE','ACTIVE','CUSTOMER_CLEARING','VENDOR_CLEARING','CASH_POOL','RETAINED_EARNINGS','VAT','WHT','DISCOUNT')),
  is_interoffice BOOLEAN NOT NULL DEFAULT FALSE,
  description    TEXT
);

CREATE TABLE fx_rates (
  id            SERIAL PRIMARY KEY,
  from_currency TEXT NOT NULL,
  to_currency   TEXT NOT NULL,
  rate          NUMERIC(18,8) NOT NULL CHECK (rate > 0),
  effective_date DATE NOT NULL,
  UNIQUE (from_currency, to_currency, effective_date)
);

CREATE TABLE approved_rates (
  id            SERIAL PRIMARY KEY,
  service_type  TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT 'SPOT' CHECK (scope IN ('SPOT','CONTRACT')),
  partner_id    INTEGER REFERENCES partners(id),   -- buy rates are usually tied to a vendor
  buy_rate      NUMERIC(18,4) NOT NULL DEFAULT 0,
  sell_rate     NUMERIC(18,4) NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'USD',
  valid_from    DATE NOT NULL DEFAULT CURRENT_DATE,
  valid_to      DATE
);

-- ---------------------------------------------------------------------
-- 4. SHIPMENT / JOB — THE CENTRAL SPINE
--    Every Quote, Booking, Container, AWB, Receipt, Trip links to a Job
-- ---------------------------------------------------------------------
CREATE TABLE shipments (
  id                 SERIAL PRIMARY KEY,
  job_no             TEXT NOT NULL UNIQUE,
  office_id          INTEGER NOT NULL REFERENCES offices(id),
  customer_id        INTEGER NOT NULL REFERENCES partners(id),
  service_type       TEXT NOT NULL CHECK (service_type IN ('OCEAN_FCL','OCEAN_LCL','AIR','ROAD','CUSTOMS','WAREHOUSE')),
  status             TEXT NOT NULL DEFAULT 'QUOTE' CHECK (status IN
                     ('QUOTE','BOOKED','DEPARTED','ARRIVED','CUSTOMS_CLEARED','POD','CLOSED','CANCELLED')),
  origin             TEXT,
  destination        TEXT,
  mbl_no             TEXT,            -- Master BL / MAWB
  hbl_no             TEXT,            -- House BL / HAWB
  container_no       TEXT,
  container_type     TEXT,
  awb_no             TEXT,
  vessel             TEXT,
  pol                TEXT,
  pod                TEXT,
  etd                DATE,
  eta                DATE,
  incoterm           TEXT,
  currency           TEXT NOT NULL DEFAULT 'USD',
  fx_rate            NUMERIC(18,8) NOT NULL DEFAULT 3.6725,   -- settlement currency -> job currency
  exchange_rate_cust NUMERIC(18,8) NOT NULL DEFAULT 3.6725,   -- job currency -> customer currency (USD base)
  buy_est_total      NUMERIC(18,4) NOT NULL DEFAULT 0,
  sell_est_total     NUMERIC(18,4) NOT NULL DEFAULT 0,
  booking_blocked    BOOLEAN NOT NULL DEFAULT FALSE,
  block_reason       TEXT,
  credit_override_by INTEGER REFERENCES users(id),
  credit_override_at TIMESTAMPTZ,
  departed_at        TIMESTAMPTZ,
  created_by         INTEGER REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE quotes (
  id            SERIAL PRIMARY KEY,
  quote_no      TEXT NOT NULL UNIQUE,
  shipment_id   INTEGER REFERENCES shipments(id),
  customer_id   INTEGER NOT NULL REFERENCES partners(id),
  office_id     INTEGER NOT NULL REFERENCES offices(id),
  service_type  TEXT NOT NULL,
  cargo_desc    TEXT,
  est_sell      NUMERIC(18,4) NOT NULL DEFAULT 0,
  est_buy       NUMERIC(18,4) NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'USD',
  fx_rate       NUMERIC(18,8) NOT NULL DEFAULT 3.6725,
  status        TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SENT','ACCEPTED','REJECTED','EXPIRED')),
  credit_checked BOOLEAN NOT NULL DEFAULT FALSE,
  credit_ok      BOOLEAN,
  credit_check   JSONB,
  created_by    INTEGER REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 5. FREIGHT FORWARDING OPERATIONS
-- ---------------------------------------------------------------------
CREATE TABLE bookings (
  id             SERIAL PRIMARY KEY,
  booking_no     TEXT NOT NULL UNIQUE,
  shipment_id    INTEGER NOT NULL REFERENCES shipments(id),
  carrier_id     INTEGER REFERENCES partners(id),
  booking_date   DATE NOT NULL DEFAULT CURRENT_DATE,
  mbl_no         TEXT,
  container_no   TEXT,
  goods_desc     TEXT,
  gross_weight   NUMERIC(18,3),
  volume_cbm     NUMERIC(18,3),
  status         TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','REQUESTED','CONFIRMED','CANCELLED')),
  credit_check   JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE shipment_milestones (
  id          SERIAL PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  code        TEXT NOT NULL CHECK (code IN
              ('BOOKING','VESSEL_DEPARTURE','AIR_UPLIFT','ARRIVAL','CUSTOMS_CLEARED','DO_RELEASE','POD','CLOSED')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes       TEXT,
  created_by  INTEGER REFERENCES users(id)
);

-- ---------------------------------------------------------------------
-- 6. WAREHOUSE / CONTAINER YARD
-- ---------------------------------------------------------------------
CREATE TABLE wh_receipts (
  id            SERIAL PRIMARY KEY,
  receipt_no    TEXT NOT NULL UNIQUE,
  shipment_id   INTEGER NOT NULL REFERENCES shipments(id),
  warehouse     TEXT NOT NULL DEFAULT 'JEBEL_ALI_CFS',
  goods_desc    TEXT,
  pallets       INTEGER NOT NULL DEFAULT 0,
  cbm           NUMERIC(18,3) NOT NULL DEFAULT 0,
  weight_kg     NUMERIC(18,3) NOT NULL DEFAULT 0,
  qty_pieces    INTEGER NOT NULL DEFAULT 0,
  received_at   DATE NOT NULL DEFAULT CURRENT_DATE,
  free_days     INTEGER NOT NULL DEFAULT 7,
  storage_rate  NUMERIC(18,4) NOT NULL DEFAULT 0,   -- per CBM per day after free time
  status        TEXT NOT NULL DEFAULT 'IN_STORE' CHECK (status IN ('IN_STORE','PARTIAL_RELEASE','RELEASED')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE wh_operations (
  id               SERIAL PRIMARY KEY,
  shipment_id      INTEGER NOT NULL REFERENCES shipments(id),
  receipt_id       INTEGER REFERENCES wh_receipts(id),
  op_type          TEXT NOT NULL CHECK (op_type IN ('STUFFING','DESTUFFING')),
  containers       INTEGER NOT NULL DEFAULT 1,
  rate_per_container NUMERIC(18,4) NOT NULL DEFAULT 0,
  executed_at      DATE NOT NULL DEFAULT CURRENT_DATE,
  amount           NUMERIC(18,4) GENERATED ALWAYS AS (containers * rate_per_container) STORED,
  billed           BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE free_time_slabs (
  id          SERIAL PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  applies_to  TEXT NOT NULL CHECK (applies_to IN ('STORAGE','DEMURRAGE','DETENTION')),
  from_day    INTEGER NOT NULL,
  to_day      INTEGER,               -- NULL = open-ended
  daily_rate  NUMERIC(18,4) NOT NULL,
  per_unit    TEXT NOT NULL DEFAULT 'DAY',
  currency    TEXT NOT NULL DEFAULT 'USD'
);

-- ---------------------------------------------------------------------
-- 7. FLEET & HR
-- ---------------------------------------------------------------------
CREATE TABLE fleet_trips (
  id           SERIAL PRIMARY KEY,
  trip_no      TEXT NOT NULL UNIQUE,
  shipment_id  INTEGER REFERENCES shipments(id),
  office_id    INTEGER NOT NULL REFERENCES offices(id),
  driver_name  TEXT NOT NULL,
  vehicle_plate TEXT NOT NULL,
  origin       TEXT,
  destination  TEXT,
  trip_date    DATE NOT NULL DEFAULT CURRENT_DATE,
  fuel_cost    NUMERIC(18,4) NOT NULL DEFAULT 0,
  toll_cost    NUMERIC(18,4) NOT NULL DEFAULT 0,
  per_diem     NUMERIC(18,4) NOT NULL DEFAULT 0,
  other_cost   NUMERIC(18,4) NOT NULL DEFAULT 0,
  revenue      NUMERIC(18,4) NOT NULL DEFAULT 0,
  currency     TEXT NOT NULL DEFAULT 'AED',
  status       TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('PLANNED','COMPLETED','BILLED')),
  posted_jv_id INTEGER,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE payroll_runs (
  id           SERIAL PRIMARY KEY,
  office_id    INTEGER NOT NULL REFERENCES offices(id),
  period       TEXT NOT NULL,          -- YYYY-MM
  headcount    INTEGER NOT NULL DEFAULT 0,
  gross_salary NUMERIC(18,4) NOT NULL DEFAULT 0,
  allowances   NUMERIC(18,4) NOT NULL DEFAULT 0,
  deductions   NUMERIC(18,4) NOT NULL DEFAULT 0,
  net_pay      NUMERIC(18,4) NOT NULL DEFAULT 0,
  currency     TEXT NOT NULL DEFAULT 'AED',
  status       TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED')),
  posted_jv_id INTEGER,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (office_id, period)
);

-- ---------------------------------------------------------------------
-- 8. TARIFFS & SHIPMENT CHARGES (WIP / COST / SELL LEDGER AT LINE LEVEL)
-- ---------------------------------------------------------------------
CREATE TABLE charge_codes (
  id           SERIAL PRIMARY KEY,
  code         TEXT NOT NULL UNIQUE,
  description  TEXT NOT NULL,
  category     TEXT NOT NULL CHECK (category IN ('REVENUE','COST')),
  rev_account  TEXT REFERENCES chart_of_accounts(account_code),
  cost_account TEXT REFERENCES chart_of_accounts(account_code),
  is_pass_through BOOLEAN NOT NULL DEFAULT FALSE,
  is_taxable   BOOLEAN NOT NULL DEFAULT TRUE,
  default_currency TEXT NOT NULL DEFAULT 'USD'
);

CREATE TABLE shipment_charges (
  id               SERIAL PRIMARY KEY,
  shipment_id      INTEGER NOT NULL REFERENCES shipments(id),
  charge_code      TEXT NOT NULL REFERENCES charge_codes(code),
  description      TEXT NOT NULL,
  layer            TEXT NOT NULL DEFAULT 'SELL' CHECK (layer IN ('SELL','COST')),
  charge_type      TEXT NOT NULL CHECK (charge_type IN ('ESTIMATED','ACCRUED','ACTUAL','ACCRUAL_REVERSAL')),
  source_type      TEXT NOT NULL DEFAULT 'MANUAL'
                   CHECK (source_type IN ('MANUAL','AI_OCR','WMS','FLEET','CUSTOMS','NL_COPILOT','SOA','ADJUSTMENT','EVENT_ENGINE','PASSTHROUGH')),
  source_ref       TEXT,
  vendor_id        INTEGER REFERENCES partners(id),
  account_code     TEXT NOT NULL REFERENCES chart_of_accounts(account_code),
  qty              NUMERIC(18,4) NOT NULL DEFAULT 1,
  unit_rate        NUMERIC(18,4) NOT NULL,
  amount           NUMERIC(18,4) NOT NULL,            -- in job currency (shipments.currency)
  amount_ccy       NUMERIC(18,4) NOT NULL,            -- in document currency
  doc_currency     TEXT NOT NULL DEFAULT 'USD',
  doc_fx_rate      NUMERIC(18,8) NOT NULL DEFAULT 1,  -- doc_currency -> job currency
  amount_base      NUMERIC(18,4) NOT NULL,            -- job currency -> customer currency (USD)
  base_fx_rate     NUMERIC(18,8) NOT NULL DEFAULT 1,
  status           TEXT NOT NULL DEFAULT 'WIP'
                   CHECK (status IN ('WIP','ACCRUED','ACCRUED_PENDING','ACCRUAL_RELEASED','INVOICED','PAID','DISPUTED','CANCELLED')),
  reverses_charge_id INTEGER REFERENCES shipment_charges(id),
  accrual_charge_id  INTEGER REFERENCES shipment_charges(id),
  jv_id            INTEGER,
  document_id      INTEGER,
  invoice_id       INTEGER,
  occurred_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by       INTEGER REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_shipment_charges_ship ON shipment_charges(shipment_id);
CREATE INDEX idx_shipment_charges_status ON shipment_charges(status);

-- ---------------------------------------------------------------------
-- 9. GENERAL LEDGER CORE
-- ---------------------------------------------------------------------
CREATE TABLE fiscal_periods (
  id         SERIAL PRIMARY KEY,
  period     TEXT NOT NULL UNIQUE,     -- YYYY-MM
  status     TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  closed_by  INTEGER REFERENCES users(id),
  closed_at  TIMESTAMPTZ
);

CREATE TABLE currencies (
  code   TEXT PRIMARY KEY,
  name   TEXT NOT NULL,
  symbol TEXT NOT NULL DEFAULT ''
);
INSERT INTO currencies(code,name,symbol) VALUES
 ('USD','US Dollar','$'),('AED','UAE Dirham','د.إ'),('EUR','Euro','€'),('GBP','Pound Sterling','£'),
 ('CNY','Chinese Yuan','¥'),('INR','Indian Rupee','₹'),('SAR','Saudi Riyal','﷼'),('SGD','Singapore Dollar','S$');

CREATE TABLE journal_vouchers (
  id                   BIGSERIAL PRIMARY KEY,
  voucher_no           TEXT NOT NULL UNIQUE,
  voucher_type         TEXT NOT NULL CHECK (voucher_type IN
                       ('AR_INVOICE','AP_BILL','CREDIT_NOTE','DEBIT_NOTE','RECEIPT','PAYMENT','JOURNAL','CONTRA',
                        'ACCRUAL','ACCRUAL_REVERSAL','WIP','INTEROFFICE','PAYROLL','FLEET','FX_REVALUATION','SOA_SETTLEMENT')),
  voucher_date         DATE NOT NULL DEFAULT CURRENT_DATE,
  period               TEXT NOT NULL,
  office_id            INTEGER NOT NULL REFERENCES offices(id),
  currency             TEXT NOT NULL,               -- transaction currency (numeraire)
  fx_rate              NUMERIC(18,8) NOT NULL DEFAULT 1,  -- txn currency -> USD base reporting currency
  description          TEXT NOT NULL,
  source_module        TEXT NOT NULL DEFAULT 'GL',
  source_ref           TEXT,
  shipment_id          INTEGER REFERENCES shipments(id),
  partner_id           INTEGER REFERENCES partners(id),
  counterpart_office_id INTEGER REFERENCES offices(id),
  counterpart_voucher_id BIGINT REFERENCES journal_vouchers(id),
  reverses_voucher_id  BIGINT REFERENCES journal_vouchers(id),
  supersedes_voucher_id BIGINT REFERENCES journal_vouchers(id),
  status               TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PENDING_APPROVAL','POSTED','REVERSED','REJECTED')),
  idempotency_key      TEXT UNIQUE,
  created_by           INTEGER REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_by         INTEGER REFERENCES users(id),
  submitted_at         TIMESTAMPTZ,
  approved_by          INTEGER REFERENCES users(id),
  approved_at          TIMESTAMPTZ,
  posted_by            INTEGER REFERENCES users(id),
  posted_at            TIMESTAMPTZ,
  reversed_by_voucher_id BIGINT REFERENCES journal_vouchers(id),
  rejection_reason     TEXT,
  metadata             JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- Immutability trigger: no field of a POSTED voucher may ever change.
-- Only exception: the single reverse-link pointer reversed_by_voucher_id (set once, by a reversal voucher).
CREATE OR REPLACE FUNCTION app.guard_posted_voucher() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'POSTED' THEN
    -- The only legal mutation: stamp the one-time reversal back-link pointer.
    -- Everything else on a POSTED voucher (including its status) is immutable;
    -- the immutable ledger row keeps status POSTED forever and the pointer marks it reversed.
    IF NEW.status = OLD.status
       AND NEW.voucher_no = OLD.voucher_no AND NEW.voucher_type = OLD.voucher_type AND NEW.voucher_date = OLD.voucher_date
       AND NEW.period = OLD.period AND NEW.office_id = OLD.office_id AND NEW.currency = OLD.currency
       AND NEW.fx_rate = OLD.fx_rate AND NEW.description = OLD.description AND NEW.shipment_id IS NOT DISTINCT FROM OLD.shipment_id
       AND NEW.partner_id IS NOT DISTINCT FROM OLD.partner_id AND NEW.metadata = OLD.metadata AND NEW.idempotency_key IS NOT DISTINCT FROM OLD.idempotency_key
       AND OLD.reversed_by_voucher_id IS NULL AND NEW.reversed_by_voucher_id IS NOT NULL THEN
      RETURN NEW;  -- allow setting the reversal back-link exactly once
    END IF;
    RAISE EXCEPTION 'Voucher % is POSTED and immutable. Use a reversal voucher or credit/debit note.', OLD.voucher_no;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_guard_posted_voucher BEFORE UPDATE ON journal_vouchers
  FOR EACH ROW EXECUTE FUNCTION app.guard_posted_voucher();

CREATE TABLE journal_lines (
  id             BIGSERIAL PRIMARY KEY,
  voucher_id     BIGINT NOT NULL REFERENCES journal_vouchers(id) ON DELETE CASCADE,
  line_no        INTEGER NOT NULL,
  account_code   TEXT NOT NULL REFERENCES chart_of_accounts(account_code),
  office_id      INTEGER NOT NULL REFERENCES offices(id),
  description    TEXT,
  partner_id     INTEGER REFERENCES partners(id),
  shipment_id    INTEGER REFERENCES shipments(id),
  cost_center_id INTEGER REFERENCES cost_centers(id),
  debit          NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit         NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  debit_base     NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (debit_base >= 0),
  credit_base    NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (credit_base >= 0),
  fx_rate        NUMERIC(18,8) NOT NULL DEFAULT 1,
  txn_debit      NUMERIC(18,4) NOT NULL DEFAULT 0,
  txn_credit     NUMERIC(18,4) NOT NULL DEFAULT 0,
  txn_fx_rate    NUMERIC(18,8) NOT NULL DEFAULT 1,
  txn_currency   TEXT,
  tax_code       TEXT,
  CONSTRAINT line_one_side CHECK ((debit = 0) OR (credit = 0))
);

CREATE OR REPLACE FUNCTION app.guard_posted_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status TEXT;
BEGIN
  SELECT status INTO v_status FROM journal_vouchers WHERE id = COALESCE(OLD.voucher_id, NEW.voucher_id);
  IF TG_OP <> 'INSERT' AND v_status = 'POSTED' THEN
    RAISE EXCEPTION 'Lines of POSTED voucher % cannot be modified', OLD.voucher_id;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Lines of voucher % cannot be deleted', OLD.voucher_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_guard_posted_line BEFORE INSERT OR UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.guard_posted_line();

CREATE TABLE voucher_audit_log (
  id          BIGSERIAL PRIMARY KEY,
  voucher_id  BIGINT REFERENCES journal_vouchers(id),
  action      TEXT NOT NULL,
  user_id     INTEGER REFERENCES users(id),
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  before_json JSONB,
  after_json  JSONB,
  note        TEXT
);

CREATE TABLE open_items (
  id               SERIAL PRIMARY KEY,
  voucher_id       BIGINT NOT NULL REFERENCES journal_vouchers(id),
  voucher_line_id  BIGINT NOT NULL REFERENCES journal_lines(id),
  office_id        INTEGER NOT NULL REFERENCES offices(id),
  partner_id       INTEGER REFERENCES partners(id),
  account_code     TEXT NOT NULL REFERENCES chart_of_accounts(account_code),
  item_type        TEXT NOT NULL CHECK (item_type IN ('AR','AP')),
  document_no      TEXT NOT NULL,
  shipment_id      INTEGER REFERENCES shipments(id),
  currency         TEXT NOT NULL,
  fx_rate          NUMERIC(18,8) NOT NULL DEFAULT 1,   -- doc currency -> USD base
  amount           NUMERIC(18,4) NOT NULL,              -- original document amount
  settled_amount   NUMERIC(18,4) NOT NULL DEFAULT 0,
  disputed_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,
  due_date         DATE NOT NULL,
  status           TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PARTIAL','CLOSED','DISPUTED')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 10. ALL-OPTION PAYMENT ADJUSTMENT & SETTLEMENT ENGINE
-- ---------------------------------------------------------------------
CREATE TABLE settlements (
  id               SERIAL PRIMARY KEY,
  settlement_no    TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL CHECK (kind IN ('RECEIPT','PAYMENT','CONTRA','NETTING','SOA')),
  settlement_date  DATE NOT NULL DEFAULT CURRENT_DATE,
  office_id        INTEGER NOT NULL REFERENCES offices(id),
  partner_id       INTEGER REFERENCES partners(id),
  counterpart_office_id INTEGER REFERENCES offices(id),
  settlement_currency TEXT NOT NULL,
  settlement_fx_rate NUMERIC(18,8) NOT NULL DEFAULT 1,   -- settlement currency -> USD base
  bank_charge_amount NUMERIC(18,4) NOT NULL DEFAULT 0,   -- in settlement currency
  bank_charge_account TEXT REFERENCES chart_of_accounts(account_code),
  bank_account_code TEXT,
  instrument_ref   TEXT,
  notes            TEXT,
  status           TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED','REVERSED')),
  total_received   NUMERIC(18,4) NOT NULL DEFAULT 0,     -- settlement currency
  total_allocated  NUMERIC(18,4) NOT NULL DEFAULT 0,
  total_unapplied  NUMERIC(18,4) NOT NULL DEFAULT 0,     -- advance held
  max_overpay_pct  NUMERIC(6,3) NOT NULL DEFAULT 10,
  voucher_id       BIGINT REFERENCES journal_vouchers(id),
  idempotency_key  TEXT UNIQUE,
  created_by       INTEGER REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at        TIMESTAMPTZ
);

CREATE TABLE settlement_allocations (
  id                  SERIAL PRIMARY KEY,
  settlement_id       INTEGER NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
  open_item_id        INTEGER NOT NULL REFERENCES open_items(id),
  allocated_amount    NUMERIC(18,4) NOT NULL DEFAULT 0,      -- in settlement currency, gross applied to document
  fx_rate_doc_to_settle NUMERIC(18,8) NOT NULL DEFAULT 1,    -- doc currency -> settlement currency
  fx_rate_doc_to_base NUMERIC(18,8) NOT NULL DEFAULT 1,
  fx_rate_settle_to_base NUMERIC(18,8) NOT NULL DEFAULT 1,
  realized_fx         NUMERIC(18,4) NOT NULL DEFAULT 0,      -- USD base gain(+)/loss(-)
  settled_doc_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,      -- amount credited to the open item (in doc currency)
  discount_amount     NUMERIC(18,4) NOT NULL DEFAULT 0,      -- early payment / write-off (in settlement currency)
  wht_amount          NUMERIC(18,4) NOT NULL DEFAULT 0,      -- withholding tax deducted (settlement currency)
  dispute_amount      NUMERIC(18,4) NOT NULL DEFAULT 0,      -- short payment kept open (settlement currency)
  bank_charge_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,
  adjustment_code     TEXT,
  note                TEXT,
  jv_id               BIGINT REFERENCES journal_vouchers(id),
  status              TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DISPUTED','CLOSED'))
);

CREATE TABLE settlement_advances (
  id                  SERIAL PRIMARY KEY,
  settlement_id       INTEGER REFERENCES settlements(id) ON DELETE CASCADE,   -- NULL until the posting settlement row is bound
  partner_id          INTEGER NOT NULL REFERENCES partners(id),
  office_id           INTEGER NOT NULL REFERENCES offices(id),
  direction           TEXT NOT NULL CHECK (direction IN ('CUSTOMER_ADVANCE','VENDOR_ADVANCE')),
  currency            TEXT NOT NULL,
  original_amount     NUMERIC(18,4) NOT NULL,
  applied_amount      NUMERIC(18,4) NOT NULL DEFAULT 0,
  remaining_amount    NUMERIC(18,4) NOT NULL,
  fx_rate_to_base     NUMERIC(18,8) NOT NULL DEFAULT 1,
  status              TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PARTIAL','CLOSED')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE settlement_adjustments (
  id             SERIAL PRIMARY KEY,
  settlement_id  INTEGER NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
  adj_type       TEXT NOT NULL CHECK (adj_type IN ('BANK_CHARGE','WHT','DISCOUNT','WRITE_OFF','DISPUTE','FX','OVERPAY','APPLY_ADVANCE')),
  partner_id     INTEGER REFERENCES partners(id),
  open_item_id   INTEGER REFERENCES open_items(id),
  amount         NUMERIC(18,4) NOT NULL,
  currency       TEXT NOT NULL,
  fx_rate        NUMERIC(18,8) NOT NULL DEFAULT 1,
  account_code   TEXT,
  tax_code       TEXT,
  description    TEXT
);

-- ---------------------------------------------------------------------
-- 11. EVENT-OUTBOX (atomic operational action <-> GL posting)
-- ---------------------------------------------------------------------
CREATE TABLE event_outbox (
  id              BIGSERIAL PRIMARY KEY,
  event_type      TEXT NOT NULL,
  shipment_id     INTEGER REFERENCES shipments(id),
  office_id       INTEGER REFERENCES offices(id),
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT UNIQUE,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSED','FAILED')),
  result          JSONB,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ
);

-- ---------------------------------------------------------------------
-- 12. AI DOCUMENT INGESTION & BANK RECONCILIATION
-- ---------------------------------------------------------------------
CREATE TABLE ai_documents (
  id              SERIAL PRIMARY KEY,
  filename        TEXT NOT NULL,
  mime_type       TEXT,
  doc_type        TEXT NOT NULL CHECK (doc_type IN ('VENDOR_BILL','CARRIER_BILL','BL','CUSTOMS_RECEIPT','BANK_ADVICE','BANK_STATEMENT','CREDIT_NOTE','OTHER')),
  status          TEXT NOT NULL DEFAULT 'UPLOADED' CHECK (status IN ('UPLOADED','EXTRACTED','DRAFTED','POSTED','DISMISSED')),
  extracted_json  JSONB,
  unified_json    JSONB,
  confidence      NUMERIC(5,4),
  voucher_id      BIGINT REFERENCES journal_vouchers(id),
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai_extractions (
  id             SERIAL PRIMARY KEY,
  document_id    INTEGER NOT NULL REFERENCES ai_documents(id) ON DELETE CASCADE,
  field_key      TEXT NOT NULL,
  field_label    TEXT NOT NULL,
  value          TEXT,
  confidence     NUMERIC(5,4) NOT NULL DEFAULT 0,
  mapping_json   JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE bank_statements (
  id            SERIAL PRIMARY KEY,
  statement_no  TEXT NOT NULL UNIQUE,
  office_id     INTEGER NOT NULL REFERENCES offices(id),
  bank_account_code TEXT NOT NULL,
  account_number TEXT,
  currency      TEXT NOT NULL,
  opening_balance NUMERIC(18,4) NOT NULL DEFAULT 0,
  closing_balance NUMERIC(18,4) NOT NULL DEFAULT 0,
  statement_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status        TEXT NOT NULL DEFAULT 'IMPORTED' CHECK (status IN ('IMPORTED','RECONCILING','RECONCILED')),
  created_by    INTEGER REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE bank_statement_lines (
  id              SERIAL PRIMARY KEY,
  statement_id    INTEGER NOT NULL REFERENCES bank_statements(id) ON DELETE CASCADE,
  line_date       DATE NOT NULL,
  description     TEXT NOT NULL,
  reference       TEXT,
  debit           NUMERIC(18,4) NOT NULL DEFAULT 0,
  credit          NUMERIC(18,4) NOT NULL DEFAULT 0,
  balance         NUMERIC(18,4),
  status          TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED','PROPOSED','MATCHED','ADJUSTED','IGNORED')),
  match_json      JSONB,
  settlement_id   INTEGER REFERENCES settlements(id)
);

-- ---------------------------------------------------------------------
-- 13. GOVERNANCE: approval matrix is data-driven
-- ---------------------------------------------------------------------
CREATE TABLE shipment_documents (
  id          SERIAL PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  doc_type    TEXT NOT NULL DEFAULT 'BL',
  doc_no      TEXT,
  filename    TEXT,
  content_type TEXT,
  content     BYTEA,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE shipment_events (
  id          BIGSERIAL PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by  INTEGER REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE approval_rules (
  id            SERIAL PRIMARY KEY,
  voucher_type  TEXT,                -- NULL = any
  office_id     INTEGER REFERENCES offices(id),
  threshold_base NUMERIC(18,4) NOT NULL DEFAULT 0,
  enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  description   TEXT
);

CREATE TABLE idempotency_keys (
  key        TEXT PRIMARY KEY,
  scope      TEXT NOT NULL,
  response   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
