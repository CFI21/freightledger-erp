// Financial & ERP Reports (Trial Balance, P&L, Balance Sheet, Cash Flow, Shipment Profitability,
// AR/AP Aging, Sub-Agent SOA, Inter-Office Reconciliation, Tax/VAT Register)
import { dec, fmt, today, mulRate, sum } from '../core/dec.mjs';
import { interOfficeReconciliation, subAgentSoa } from './interoffice.mjs';

const iso = (d) => d || today();

export async function trialBalance(tx, f = {}) {
  const from = f.from || '1900-01-01', to = f.to || today();
  const officeId = f.office_id ? Number(f.office_id) : null;
  const rows = await tx.q(
    `SELECT l.account_code, c.name AS account_name, c.account_type, c.normal_side,
            SUM(l.debit_base) AS total_debit, SUM(l.credit_base) AS total_credit
       FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN chart_of_accounts c ON c.account_code=l.account_code
      WHERE v.status='POSTED' AND v.voucher_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR v.office_id=$3)
      GROUP BY 1,2,3,4 ORDER BY 1`, [from, to, officeId]
  );
  let td = 0n, tc = 0n;
  const lines = rows.map((r) => {
    const d = dec(r.total_debit), c = dec(r.total_credit), net = d - c;
    td += d; tc += c;
    return { account_code: r.account_code, account_name: r.account_name, account_type: r.account_type, normal_side: r.normal_side, debit: fmt(d > c ? net : 0n), credit: fmt(c > d ? -net : 0n), total_debit: fmt(d), total_credit: fmt(c), net_base: fmt(net) };
  }).filter((l) => dec(l.net_base) !== 0n);
  return { report: 'Trial Balance', basis: 'USD', from, to, office_id: officeId, accounts: lines, totals: { debit: fmt(td), credit: fmt(tc), balanced: td === tc } };
}

export async function profitAndLoss(tx, f = {}) {
  const from = f.from || '1900-01-01', to = f.to || today();
  const officeId = f.office_id ? Number(f.office_id) : null;
  const shipmentId = f.shipment_id ? Number(f.shipment_id) : null;
  const rows = await tx.q(
    `SELECT l.account_code, c.name, c.account_type, c.fs_group, SUM(l.debit_base - l.credit_base) AS net
       FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN chart_of_accounts c ON c.account_code=l.account_code
      WHERE v.status='POSTED' AND v.voucher_date BETWEEN $1 AND $2 AND c.fs_group='PROFIT_AND_LOSS'
        AND ($3::int IS NULL OR v.office_id=$3) AND ($4::int IS NULL OR l.shipment_id=$4)
      GROUP BY 1,2,3,4 ORDER BY 1`, [from, to, officeId, shipmentId]
  );
  const rev = [], cogs = [], opex = [], fx = [];
  let revTotal = 0n, cogsTotal = 0n, opexTotal = 0n, fxTotal = 0n;
  for (const r of rows) {
    // SQL net is debit-positive. Contribution to profit = -net (credits add, debits subtract).
    const contribution = -dec(r.net);
    const isRevenue = r.account_type === 'REVENUE' && r.account_code !== '5190';
    const isFx = r.account_code === '8100' || r.account_code === '8110';
    const isCogs = r.account_type === 'COGS' || r.account_code === '5190';
    if (isRevenue) { revTotal += contribution; rev.push({ account_code: r.account_code, name: r.name, amount: fmt(contribution) }); }
    else if (isFx) { fxTotal += contribution; fx.push({ account_code: r.account_code, name: r.name, amount: fmt(contribution), gain: contribution > 0n }); }
    else if (isCogs) { const expense = -contribution; cogsTotal += expense; cogs.push({ account_code: r.account_code, name: r.name, amount: fmt(expense > 0n ? expense : -expense), contribution: fmt(contribution) }); }
    else { const expense = -contribution; opexTotal += expense; opex.push({ account_code: r.account_code, name: r.name, amount: fmt(expense > 0n ? expense : -expense), contribution: fmt(contribution) }); }
  }
  const gross = revTotal - cogsTotal;
  const net = gross - opexTotal + fxTotal;
  return { report: 'Profit & Loss', basis: 'USD', from, to, office_id: officeId, shipment_id: shipmentId, revenue: rev, cogs, gross_profit: fmt(gross), opex, fx, net_profit: fmt(net), totals: { revenue: fmt(revTotal), cogs: fmt(cogsTotal), gross_profit: fmt(gross), opex: fmt(opexTotal), fx: fmt(fxTotal), net_profit: fmt(net) } };
}

export async function balanceSheet(tx, f = {}) {
  const to = f.to || today();
  const officeId = f.office_id ? Number(f.office_id) : null;
  const rows = await tx.q(
    `SELECT c.account_code, c.name, c.account_type, c.fs_group, c.normal_side, SUM(l.debit_base - l.credit_base) AS net
       FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN chart_of_accounts c ON c.account_code=l.account_code
      WHERE v.status='POSTED' AND v.voucher_date <= $1 AND ($2::int IS NULL OR v.office_id=$2)
      GROUP BY 1,2,3,4,5 ORDER BY 1`, [to, officeId]
  );
  let assets = 0n, liab = 0n, equity = 0n, pnl = 0n;
  const A = [], L = [], E = [];
  for (const r of rows) {
    if (r.fs_group === 'PROFIT_AND_LOSS') { pnl += -(dec(r.net)); continue; }
    if (r.account_type === 'ASSET') { const v = dec(r.net); assets += v; if (v !== 0n) A.push({ account_code: r.account_code, name: r.name, amount: fmt(v) }); }
    else if (r.account_type === 'LIABILITY') { const v = -dec(r.net); liab += v; if (v !== 0n) L.push({ account_code: r.account_code, name: r.name, amount: fmt(v) }); }
    else { const v = -dec(r.net); equity += v; if (v !== 0n) E.push({ account_code: r.account_code, name: r.name, amount: fmt(v) }); }
  }
  equity += pnl; // retained earnings incl current-period profit
  return { report: 'Balance Sheet', basis: 'USD', to, office_id: officeId, assets: A, liabilities: L, equity: E, totals: { assets: fmt(assets), liabilities: fmt(liab), equity: fmt(equity), liabilities_and_equity: fmt(liab + equity), balanced: assets === liab + equity, retained_profit_current: fmt(pnl) } };
}

export async function cashFlow(tx, f = {}) {
  const from = f.from || '1900-01-01', to = f.to || today();
  const officeId = f.office_id ? Number(f.office_id) : null;
  const rows = await tx.q(
    `SELECT v.voucher_type, l.account_code, c.name, SUM(l.debit_base - l.credit_base) AS net
       FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN chart_of_accounts c ON c.account_code=l.account_code
      WHERE v.status='POSTED' AND v.voucher_date BETWEEN $1 AND $2 AND l.account_code IN ('1210','1220','1230','1240','1250') AND ($3::int IS NULL OR v.office_id=$3)
      GROUP BY 1,2,3 ORDER BY 1,2`, [from, to, officeId]
  );
  const buckets = { OPERATING: 0n, FINANCING: 0n, OTHER: 0n };
  const lines = rows.map((r) => {
    const n = dec(r.net);
    const cls = ['RECEIPT', 'PAYMENT', 'AR_INVOICE', 'AP_BILL', 'RECEIPT', 'PAYMENT', 'ACCRUAL', 'WIP', 'PAYROLL', 'FLEET'].includes(r.voucher_type) ? 'OPERATING' : (r.voucher_type === 'INTEROFFICE' ? 'FINANCING' : 'OTHER');
    buckets[cls] += n;
    return { voucher_type: r.voucher_type, account: r.account_code, account_name: r.name, cash_in: fmt(n > 0n ? n : 0n), cash_out: fmt(n < 0n ? -n : 0n), net: fmt(n) };
  });
  const total = buckets.OPERATING + buckets.FINANCING + buckets.OTHER;
  return { report: 'Cash Flow (direct, from bank/cash legs)', basis: 'USD', from, to, lines, totals: { operating: fmt(buckets.OPERATING), financing: fmt(buckets.FINANCING), other: fmt(buckets.OTHER), net_change: fmt(total), closing_cash: fmt(total) } };
}

export async function shipmentProfitability(tx, f = {}) {
  const officeId = f.office_id ? Number(f.office_id) : null;
  const cur = f.currency || null;
  const s = await tx.q(`SELECT s.*, p.name AS customer_name, o.code AS office_code FROM shipments s JOIN partners p ON p.id=s.customer_id JOIN offices o ON o.id=s.office_id
    WHERE ($1::int IS NULL OR s.office_id=$1) AND ($2::text IS NULL OR s.currency=$2) AND s.status <> 'CANCELLED' ORDER BY s.job_no`, [officeId, cur]);
  const out = [];
  for (const x of s) {
    const { getJobCosting } = await import('./events.mjs');
    const c = await getJobCosting(tx, x.id);
    const fx = x.exchange_rate_cust;
    out.push({ shipment_id: x.id, job_no: x.job_no, customer: x.customer_name, office: x.office_code, service_type: x.service_type, status: x.status, currency: x.currency,
      revenue_est: c.sell_estimated, revenue_actual: c.sell_actual, cost_est: c.cost_estimated, cost_accrued: c.cost_accrued, cost_actual: c.cost_actual,
      cost_total: c.cost_total, margin: c.margin, margin_pct: c.margin_pct, margin_usd: fmt(mulRate(c.margin, fx)), unfavourable: c.unfavourable });
  }
  return { report: 'Shipment Profitability', generated: today(), shipments: out, totals_usd: { margin_usd: fmt(sum(out.map((o) => o.margin_usd))) } };
}

export async function arApAging(tx, f = {}) {
  const officeId = f.office_id ? Number(f.office_id) : null;
  const type = f.type || 'AR';
  const cur = f.currency || null;
  const rows = await tx.q(
    `SELECT o.*, p.name AS partner_name, s.job_no, (CURRENT_DATE - o.due_date) AS days_overdue
       FROM open_items o JOIN partners p ON p.id=o.partner_id LEFT JOIN shipments s ON s.id=o.shipment_id
      WHERE o.item_type=$1 AND o.status <> 'CLOSED' AND ($2::int IS NULL OR o.office_id=$2) AND ($3::text IS NULL OR o.currency=$3)
      ORDER BY o.due_date`, [type, officeId, cur]
  );
  const buckets = { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, d91_120: 0n, d120_plus: 0n };
  const items = rows.map((r) => {
    const out = dec(r.amount) - dec(r.settled_amount) - dec(r.disputed_amount);
    const base = mulRate(out, r.fx_rate);
    const d = Number(r.days_overdue);
    let b = 'current';
    if (d > 120) b = 'd120_plus'; else if (d > 90) b = 'd91_120'; else if (d > 60) b = 'd61_90'; else if (d > 30) b = 'd31_60'; else if (d > 0) b = 'd1_30';
    buckets[b] += base;
    return { open_item_id: r.id, partner: r.partner_name, document_no: r.document_no, job_no: r.job_no, currency: r.currency, outstanding: fmt(out), outstanding_usd: fmt(base), due_date: r.due_date, days_overdue: d, bucket: b, status: r.status, disputed: fmt(r.disputed_amount) };
  });
  const total = Object.values(buckets).reduce((a, b) => a + b, 0n);
  return { report: type === 'AR' ? 'AR Aging' : 'AP Aging', basis: 'USD', type, office_id: officeId, items, buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, fmt(v)])), total_usd: fmt(total) };
}

export async function taxVatRegister(tx, f = {}) {
  const from = f.from || '1900-01-01', to = f.to || today();
  const officeId = f.office_id ? Number(f.office_id) : null;
  const rows = await tx.q(
    `SELECT l.tax_code, l.account_code, c.name, v.voucher_type, v.voucher_no, v.voucher_date, v.currency, l.office_id, o.code AS office_code, l.debit_base, l.credit_base
       FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN chart_of_accounts c ON c.account_code=l.account_code JOIN offices o ON o.id=l.office_id
      WHERE v.status='POSTED' AND v.voucher_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR v.office_id=$3)
        AND (l.tax_code IS NOT NULL OR l.account_code IN ('2310','2320','1340')) ORDER BY v.voucher_date, v.id`, [from, to, officeId]
  );
  let outputVat = 0n, inputVat = 0n, whtRecv = 0n, whtPay = 0n;
  const lines = rows.map((r) => {
    const d = dec(r.debit_base), c = dec(r.credit_base);
    if (r.account_code === '2310' || r.tax_code === 'OUTPUT_VAT') outputVat += c - d;
    if (r.account_code === '2320' || r.tax_code === 'WHT_PAYABLE') whtPay += c - d;
    if (r.account_code === '1340' || r.tax_code === 'WHT') whtRecv += d - c;
    void inputVat;
    return { date: r.voucher_date, voucher_no: r.voucher_no, office: r.office_code, voucher_type: r.voucher_type, account: r.account_code, account_name: r.name, tax_code: r.tax_code, debit_base: fmt(d), credit_base: fmt(c) };
  });
  return { report: 'Tax / VAT & WHT Register', basis: 'USD', from, to, lines, totals: { output_vat_payable: fmt(outputVat), wht_payable: fmt(whtPay), wht_receivable: fmt(whtRecv), net_vat_due: fmt(outputVat - inputVat) } };
}

/** HQ consolidation: aggregates every office trial balance; inter-office accounts MUST net to zero. */
export async function consolidation(tx, f = {}) {
  const to = f.to || today();
  const tb = await trialBalance(tx, { to, office_id: null });
  const pl = await profitAndLoss(tx, { from: f.from, to });
  const bs = await balanceSheet(tx, { to });
  const io = tb.accounts.filter((a) => a.account_code === '1160' || a.account_code === '2160');
  const ioNet = io.reduce((a, b) => a + dec(b.net_base), 0n);
  return { report: 'HQ Consolidated Financials', basis: 'USD', to, trial_balance: tb, profit_and_loss: pl, balance_sheet: bs, intercompany_elimination: { accounts: io, net_after_elimination: fmt(ioNet), eliminated: ioNet === 0n } };
}
