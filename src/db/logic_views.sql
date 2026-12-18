-- Reporting views (created after base schema; re-runnable)
CREATE OR REPLACE VIEW v_trial_balance AS
SELECT v.office_id, v.period, l.account_code, c.name AS account_name, c.account_type, c.fs_group, c.normal_side,
       l.office_id AS line_office_id,
       SUM(l.debit_base - l.credit_base) AS net_base,
       SUM(CASE WHEN l.debit_base > 0 THEN l.debit_base ELSE 0 END) AS total_debit_base,
       SUM(CASE WHEN l.credit_base > 0 THEN l.credit_base ELSE 0 END) AS total_credit_base
FROM journal_lines l JOIN journal_vouchers v ON v.id = l.voucher_id JOIN chart_of_accounts c ON c.account_code = l.account_code
WHERE v.status = 'POSTED'
GROUP BY 1,2,3,4,5,6,7,8;

CREATE OR REPLACE VIEW v_shipment_charges_rollup AS
SELECT shipment_id, layer,
  SUM(CASE WHEN charge_type IN ('ESTIMATED') THEN amount ELSE 0 END) AS estimated,
  SUM(CASE WHEN charge_type = 'ACCRUED' THEN amount ELSE 0 END) AS accrued,
  SUM(CASE WHEN charge_type = 'ACCRUAL_REVERSAL' THEN amount ELSE 0 END) AS accrual_reversed,
  SUM(CASE WHEN charge_type = 'ACTUAL' THEN amount ELSE 0 END) AS actual,
  SUM(CASE WHEN status NOT IN ('CANCELLED','ACCRUAL_RELEASED') AND charge_type <> 'ESTIMATED' THEN amount ELSE 0 END) AS open_ledger
FROM shipment_charges
GROUP BY shipment_id, layer;

CREATE OR REPLACE VIEW v_open_ar_aging AS
SELECT o.id AS open_item_id, o.office_id, o.partner_id, p.name AS partner_name, o.document_no, o.currency, o.amount, o.settled_amount, o.disputed_amount,
  (o.amount - o.settled_amount - o.disputed_amount) AS outstanding,
  o.due_date, (CURRENT_DATE - o.due_date) AS days_overdue, o.shipment_id, s.job_no, o.status,
  CASE WHEN (o.amount - o.settled_amount - o.disputed_amount) <= 0 THEN 0
       WHEN (CURRENT_DATE - o.due_date) <= 30 THEN 0
       WHEN (CURRENT_DATE - o.due_date) <= 60 THEN 1
       WHEN (CURRENT_DATE - o.due_date) <= 90 THEN 2
       WHEN (CURRENT_DATE - o.due_date) <= 120 THEN 3 ELSE 4 END AS bucket
FROM open_items o JOIN partners p ON p.id = o.partner_id LEFT JOIN shipments s ON s.id = o.shipment_id
WHERE o.item_type = 'AR' AND o.status <> 'CLOSED';
