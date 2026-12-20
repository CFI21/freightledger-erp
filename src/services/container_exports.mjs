// Container register exports: owner charge statement (printable HTML + CSV) and CSV downloads of the
// container registers (containers, owner containers, movements, owner charges, partner history).
// Everything is built from the same services that feed the screens, so an export never disagrees with the UI.
import { dec, fmt } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { ownerStatement, listOwnerCharges } from './container_owners.mjs';
import { listContainers, listMovements, listPartnerHistory, listOwnerContainers } from './containers.mjs';

// ---------------------------------------------------------------- CSV / escaping primitives
/** RFC 4180 field: quote when it contains a comma, quote or line break; double embedded quotes. */
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v);
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`; // spreadsheet formula-injection guard
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** Rows of arrays -> CRLF-delimited CSV text (UTF-8 BOM added when opened by spreadsheet apps). */
export function toCsv(rows, { bom = true } = {}) {
  return (bom ? '\uFEFF' : '') + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
/** Accepts either column definitions [key, label] or plain labels. */
function table(columns, rows) {
  const defs = columns.map((c) => (Array.isArray(c) ? { key: c[0], label: c[1] } : { key: c, label: c }));
  return { columns: defs.map((c) => c.label), rows: rows.map((r) => defs.map((c) => r[c.key])) };
}

const isoDate = (v) => (v ? String(v).slice(0, 10) : '');
const isoDateTime = (v) => (v ? String(v).slice(0, 19).replace('T', ' ') : '');
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => Number(v || 0);
const amt = (v) => fmt(dec(v || 0));
const slug = (s) => String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'export';

/** Attachment filename safe for Content-Disposition (ASCII). */
export const attachmentName = (base, ext) => `${slug(base)}${ext}`;
export const todayIso = () => new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------- statement assembly
async function ownerStatementData(tx, p) {
  const st = await ownerStatement(tx, p);
  const owner = st.owner;
  const officeId = p.office_id === undefined || p.office_id === null || p.office_id === '' ? null : Number(p.office_id);
  const charges = await listOwnerCharges(tx, { owner_id: owner.id, limit: 5000, office_id: officeId });
  const settlements = await tx.q(`SELECT * FROM cntr_owner_settlements WHERE owner_id=$1 AND ($2::int IS NULL OR office_id=$2) ORDER BY settlement_date DESC, id DESC`, [owner.id, officeId]);
  const containers = await tx.q(
    `SELECT container_no, container_type, status, current_office_id,
            (SELECT code FROM offices o WHERE o.id=c.current_office_id) office_code,
            free_until, owner_stock_since, last_location,
            (SELECT job_no FROM shipments s WHERE s.id=c.shipment_id) job_no
       FROM cntr_containers c
      WHERE owner_partner_id=$1 AND ($2::int IS NULL OR current_office_id=$2)
      ORDER BY container_no`,
    [owner.partner_id, officeId]
  );
  // Manual settlements recorded on a single charge (charge.settlement_ref) when no settlement header exists.
  const manualSettled = charges.filter((c) => num(c.settled_amount) > 0).length;
  return { st, owner, charges, settlements, containers, manualSettled };
}

/** Statement lines as rows (used by both CSV and HTML). Direction TO_OWNER = we pay the owner; FROM_OWNER = owner refunds us. */
function statementSections(data) {
  const { st, owner, charges, settlements, containers } = data;
  const lease = st.lease_accrued_vs_charged || null;

  const balances = Object.entries(st.open_balances || {}).map(([k, v]) => {
    // Keys are "<DIRECTION>_<STATUS>" e.g. TO_OWNER_OPEN / FROM_OWNER_PARTIAL; the direction itself contains an underscore.
    const m = /^(TO_OWNER|FROM_OWNER)_(.+)$/.exec(k);
    const direction = m ? m[1] : k;
    const status = m ? m[2] : '';
    return { direction, status, count: v.count, amount: v.amount };
  });
  const payableOpen = balances.filter((b) => b.direction === 'TO_OWNER').reduce((a, b) => a + num(b.amount), 0);
  const refundableOpen = balances.filter((b) => b.direction === 'FROM_OWNER').reduce((a, b) => a + num(b.amount), 0);
  // Net position: positive = we owe the owner; negative = the owner owes us (refundable to us).
  const netPosition = payableOpen - refundableOpen;

  const toOwnerTotal = charges.filter((c) => c.direction === 'TO_OWNER').reduce((a, c) => a + num(c.amount), 0);
  const fromOwnerTotal = charges.filter((c) => c.direction === 'FROM_OWNER').reduce((a, c) => a + num(c.amount), 0);
  const settledTotal = charges.reduce((a, c) => a + num(c.settled_amount), 0);
  const settledToOwner = charges.filter((c) => c.direction === 'TO_OWNER').reduce((a, c) => a + num(c.settled_amount), 0);
  const settledFromOwner = charges.filter((c) => c.direction === 'FROM_OWNER').reduce((a, c) => a + num(c.settled_amount), 0);

  const chargeCols = [
    ['charge_date', 'Charge date'], ['charge_type', 'Type'], ['direction', 'Direction'],
    ['container_no', 'Container'], ['job_no', 'Job'], ['office_code', 'Branch'],
    ['amount', 'Amount'], ['currency', 'Currency'], ['settled_amount', 'Settled'], ['extra_amount', 'Outstanding'],
    ['status', 'Status'], ['due_date', 'Due date'], ['reference_no', 'Reference'], ['notes', 'Notes'],
  ];
  const chargeRows = charges.map((c) => ({
    charge_date: isoDate(c.charge_date), charge_type: String(c.charge_type || '').replace(/_/g, ' '), direction: c.direction,
    container_no: c.container_no || '', job_no: c.job_no || '', office_code: c.office_code || '',
    amount: amt(c.amount), currency: c.currency, settled_amount: amt(c.settled_amount),
    extra_amount: amt(num(c.amount) - num(c.settled_amount)), status: c.status,
    due_date: isoDate(c.due_date), reference_no: c.reference_no || '', notes: c.notes || '',
  }));

  const settlementCols = [
    ['settlement_date', 'Settlement date'], ['settlement_no', 'Settlement no'], ['direction', 'Direction'],
    ['amount', 'Amount'], ['currency', 'Currency'], ['reference_no', 'Reference'], ['notes', 'Notes'],
  ];
  const settlementRows = settlements.map((s) => ({
    settlement_date: isoDate(s.settlement_date), settlement_no: s.settlement_no, direction: s.direction,
    amount: amt(s.amount), currency: s.currency, reference_no: s.reference_no || '', notes: s.notes || '',
  }));

  const containerCols = [
    ['container_no', 'Container'], ['container_type', 'Type'], ['status', 'Status'], ['office_code', 'Branch'],
    ['job_no', 'Job'], ['free_until', 'Free until'], ['last_location', 'Location'], ['owner_stock_since', 'Owner stock since'],
  ];
  const containerRows = containers.map((c) => ({
    container_no: c.container_no, container_type: c.container_type, status: c.status, office_code: c.office_code || '',
    job_no: c.job_no || '', free_until: isoDate(c.free_until), last_location: c.last_location || '', owner_stock_since: isoDate(c.owner_stock_since),
  }));

  const leaseRows = lease && Array.isArray(lease.by_period)
    ? lease.by_period.map((x) => ({ period: x.period, days: x.days, containers: x.containers, amount: amt(x.amount) }))
    : [];

  const stockRows = Object.entries(st.stock?.by_status || {}).map(([status, count]) => ({ status: status.replace(/_/g, ' '), count }));

  return {
    lease, balances, payableOpen, refundableOpen, netPosition,
    toOwnerTotal, fromOwnerTotal, settledTotal, settledToOwner, settledFromOwner,
    chargeTable: table(chargeCols, chargeRows), settlementTable: table(settlementCols, settlementRows),
    containerTable: table(containerCols, containerRows), leaseTable: table(['Period', 'Days', 'Containers', 'Accrued'], leaseRows),
    stockTable: table(['Status', 'Containers'], stockRows), stockRows,
    chargeRows, settlementRows, containerRows,
  };
}

// ---------------------------------------------------------------- CSV: owner statement (one download, sections separated by blank line)
export async function ownerStatementCsv(tx, p) {
  const data = await ownerStatementData(tx, p);
  const s = statementSections(data);
  const o = data.owner;
  const lines = [];
  const push = (label, t) => { lines.push([label]); lines.push(t.columns); lines.push(...t.rows); lines.push([]); };
  lines.push(['Owner statement', o.owner_code, isoDate(new Date().toISOString())]);
  lines.push(['Owner', o.owner_code, 'Payment terms (days)', o.payment_terms || '', 'Currency', o.currency || '', 'Daily lease rate', amt(o.daily_lease_rate), 'Deposit required', amt(o.deposit_required)]);
  lines.push([]);
  lines.push(['SUMMARY']);
  lines.push(['Payable to owner (open)', amt(s.payableOpen), 'Refundable from owner (open)', amt(s.refundableOpen), 'Net position (positive = we owe owner)', amt(s.netPosition)]);
  lines.push(['Charges to owner (total)', amt(s.toOwnerTotal), 'Charges from owner (total)', amt(s.fromOwnerTotal), 'Settled total', amt(s.settledTotal)]);
  lines.push(['Containers in register', data.st.stock.total, 'Status', JSON.stringify(data.st.stock.by_status || {})]);
  if (s.lease) lines.push(['Lease accrued', amt(s.lease.accrued), 'Lease outstanding', amt(s.lease.outstanding), 'Lease paid', amt(s.lease.paid), 'Manual lease charges', amt(s.lease.charged_manually)]);
  lines.push([]);
  push('STOCK BY STATUS', s.stockTable);
  push('OPEN BALANCES', table(['Direction', 'Status', 'Count', 'Amount'], s.balances.map((b) => ({ direction: b.direction, status: b.status, count: b.count, amount: amt(b.amount) }))));
  if (s.lease) push('LEASE ACCRUED VS CHARGED', s.leaseTable);
  push('CHARGES', s.chargeTable);
  push('SETTLEMENTS', s.settlementTable);
  push('CONTAINERS', s.containerTable);
  return {
    filename: attachmentName(`owner-statement-${o.owner_code}-${todayIso()}`, '.csv'),
    csv: toCsv(lines),
  };
}

// ---------------------------------------------------------------- printable HTML (also what prints to PDF from the browser)
export async function ownerStatementHtml(tx, p) {
  const data = await ownerStatementData(tx, p);
  const s = statementSections(data);
  const o = data.owner;
  const generatedAt = new Date().toISOString();
  const H = [escHtml][0];
  const nrm = (v) => (v instanceof Date ? isoDateTime(v.toISOString()) : v);
  const tbl = (t, cls = '') => `<table class="${cls}"><thead><tr>${t.columns.map((c, i) => `<th${i === 0 ? '' : ' class="num"'}>${H(c)}</th>`).join('')}</tr></thead><tbody>${
    t.rows.map((r) => `<tr>${r.map((v, i) => `<td${i === 0 ? '' : ' class="num"'}>${H(nrm(v))}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${t.columns.length}" class="muted">None</td></tr>`
  }</tbody></table>`;
  const kv = (k, v) => `<div class="kv"><span>${H(k)}</span><b>${H(v)}</b></div>`;

  const leaseBlock = s.lease ? `
    <h2>Lease accrual — accrued vs charged</h2>
    <div class="totals">
      ${kv('Accrued', amt(s.lease.accrued))}${kv('Outstanding', amt(s.lease.outstanding))}${kv('Paid', amt(s.lease.paid))}${kv('Manual lease charges', amt(s.lease.charged_manually))}${kv('Manual outstanding', amt(s.lease.manual_outstanding))}
    </div>
    ${s.leaseTable.rows.length ? tbl(s.leaseTable) : '<p class="muted">No lease accruals for this owner yet.</p>'}` : '';

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Owner statement — ${H(o.owner_code)}</title>
<style>
  @page { size: A4; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  body { font: 12px/1.45 -apple-system, Segoe UI, Roboto, Arial, sans-serif; color: #1b2733; margin: 0; padding: 22px 26px; background: #fff; }
  h1 { font-size: 20px; margin: 0; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: #35546b; border-bottom: 2px solid #1e4f7a; padding-bottom: 3px; margin: 22px 0 8px; }
  .head { display: flex; justify-content: space-between; gap: 16px; border-bottom: 3px solid #1e4f7a; padding-bottom: 10px; }
  .brand { font-weight: 700; color: #1e4f7a; }
  .sub { color: #5b6b7c; font-size: 11px; }
  .owner { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px 14px; margin-top: 12px; }
  .owner div { padding: 7px 9px; background: #f3f6f9; border-radius: 6px; }
  .owner span { display: block; font-size: 10px; color: #5b6b7c; text-transform: uppercase; letter-spacing: .04em; }
  .owner b { font-size: 12px; }
  .totals { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .kv { display: flex; justify-content: space-between; gap: 10px; padding: 7px 9px; background: #f3f6f9; border-radius: 6px; }
  .kv span { color: #5b6b7c; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; page-break-inside: auto; }
  th { text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #35546b; background: #eef3f7; padding: 5px 6px; border-bottom: 1px solid #cfdae4; }
  td { padding: 4px 6px; border-bottom: 1px solid #e3e9ef; vertical-align: top; }
  .num { text-align: right; white-space: nowrap; }
  .muted { color: #7b8a99; }
  .pos { color: #9a1b1b; font-weight: 700; }
  .neg { color: #0f6b3d; font-weight: 700; }
  .foot { margin-top: 26px; font-size: 10px; color: #7b8a99; border-top: 1px solid #cfdae4; padding-top: 8px; display: flex; justify-content: space-between; gap: 12px; }
  tr { page-break-inside: avoid; }
  @media print { body { padding: 0; } .no-print { display: none !important; } }
  .toolbar { display: flex; gap: 8px; margin-bottom: 14px; }
  .toolbar button { font: inherit; padding: 7px 14px; border-radius: 8px; border: 1px solid #1e4f7a; background: #1e4f7a; color: #fff; cursor: pointer; }
  .toolbar button.quiet { background: #fff; color: #1e4f7a; }
</style></head><body>
  <div class="toolbar no-print"><button onclick="window.print()">Print / Save as PDF</button><button class="quiet" onclick="window.close()">Close</button></div>
  <div class="head">
    <div><div class="brand">FreightLedger ERP</div><div class="sub">NVOCC container owner statement</div></div>
    <div style="text-align:right"><h1>Statement of account</h1><div class="sub">Owner ${H(o.owner_code)} · ${H(o.partner_name || '')}</div><div class="sub">Generated ${H(isoDateTime(generatedAt))} UTC</div></div>
  </div>
  <div class="owner">
    <div><span>Owner code</span><b>${H(o.owner_code)}</b></div>
    <div><span>Partner</span><b>${H(o.partner_code || '')} — ${H(o.partner_name || '')}</b></div>
    <div><span>Currency · terms</span><b>${H(o.currency || '')} · ${H(o.payment_terms ?? '')} days</b></div>
    <div><span>Daily lease rate</span><b>${H(amt(o.daily_lease_rate))}</b></div>
  </div>

  <h2>Account summary</h2>
  <div class="totals">
    ${kv('Payable to owner (open)', amt(s.payableOpen))}
    ${kv('Refundable from owner (open)', amt(s.refundableOpen))}
    ${kv('Net position', amt(s.netPosition))}
    ${kv('Charges to owner (total)', amt(s.toOwnerTotal))}
    ${kv('Charges from owner (total)', amt(s.fromOwnerTotal))}
    ${kv('Settled total', amt(s.settledTotal))}
    ${kv('Containers in register', String(data.st.stock.total))}
    ${kv('Open charge lines', String(s.balances.reduce((a, b) => a + Number(b.count || 0), 0)))}
    ${kv('Net position meaning', s.netPosition >= 0 ? 'We owe the owner' : 'Owner owes us (refundable)')}
  </div>

  <h2>Stock by status</h2>
  ${s.stockTable.rows.length ? tbl(s.stockTable) : '<p class="muted">No containers registered to this owner.</p>'}

  <h2>Open balances (unsettled charges)</h2>
  ${s.balances.length ? `<table><thead><tr><th>Direction</th><th>Status</th><th class="num">Lines</th><th class="num">Open amount</th></tr></thead><tbody>${
    s.balances.map((b) => `<tr><td>${H(b.direction === 'TO_OWNER' ? 'Payable TO owner' : 'Refundable FROM owner')}</td><td>${H(b.status)}</td><td class="num">${H(b.count)}</td><td class="num">${H(amt(b.amount))}</td></tr>`).join('')
  }</tbody></table>` : '<p class="muted">No open balances — all owner charges are settled.</p>'}

  ${leaseBlock}

  <h2>Charges (${data.charges.length})</h2>
  ${tbl(s.chargeTable)}

  <h2>Settlements (${data.settlements.length})</h2>
  ${tbl(s.settlementTable)}

  <h2>Containers in owner register (${data.containers.length})</h2>
  ${tbl(s.containerTable)}

  <div class="foot"><span>${H(o.owner_code)} · ${H(o.partner_name || '')} · generated by FreightLedger ERP</span><span>Amounts in ${H(o.currency || 'USD')} unless a row says otherwise</span></div>
</body></html>`;
  return { filename: attachmentName(`owner-statement-${o.owner_code}-${todayIso()}`, '.html'), html };
}

// ---------------------------------------------------------------- CSV: container registers
export const CONTAINER_REGISTERS = ['containers', 'owner-containers', 'movements', 'owner-charges', 'partner-history'];

export async function containerRegisterCsv(tx, p) {
  const register = String(p.register || 'containers').toLowerCase();
  if (!CONTAINER_REGISTERS.includes(register)) fail(422, `register must be one of ${CONTAINER_REGISTERS.join(', ')}`);
  const limit = Math.min(Math.max(Number(p.limit) || 5000, 1), 20000);
  let t;
  switch (register) {
    case 'containers': {
      const rows = await listContainers(tx, { office_id: p.office_id, status: p.status, job_no: p.job_no, limit });
      t = table(['container_no', 'container_type', 'status', 'owner_type', 'owner_code', 'owner_name', 'office_code', 'depot_code', 'agent_code', 'job_no', 'last_location', 'free_until', 'seal_no', 'notes'], rows.map((r) => ({ ...r, last_location: r.last_location || '' })));
      break;
    }
    case 'owner-containers': {
      const rows = await listOwnerContainers(tx, { owner_partner_id: p.owner_partner_id, status: p.status, office_id: p.office_id, limit });
      t = table(['container_no', 'container_type', 'status', 'owner_type', 'owner_code', 'owner_name', 'agent_code', 'office_code', 'depot_code', 'job_no', 'owner_stock_since', 'last_movement', 'last_movement_at'], rows);
      break;
    }
    case 'movements': {
      const rows = await listMovements(tx, { container_id: p.container_id, office_id: p.office_id, limit });
      t = table(['move_date', 'container_no', 'movement_type', 'from_office_code', 'to_office_code', 'from_depot_code', 'to_depot_code', 'from_agent_code', 'to_agent_code', 'job_no', 'reference_no', 'notes'], rows);
      break;
    }
    case 'owner-charges': {
      const rows = await listOwnerCharges(tx, { owner_id: p.owner_id, direction: p.direction, status: p.status, office_id: p.office_id, limit });
      t = table(['charge_date', 'owner_code', 'partner_name', 'container_no', 'job_no', 'office_code', 'charge_type', 'direction', 'amount', 'currency', 'settled_amount', 'status', 'due_date', 'reference_no', 'notes'], rows);
      break;
    }
    default: {
      const rows = await listPartnerHistory(tx, { container_id: p.container_id, role: p.role, office_id: p.office_id, limit });
      t = table(['changed_at', 'container_no', 'role', 'from_partner_code', 'to_partner_code', 'movement_type', 'movement_ref', 'notes'], rows);
      break;
    }
  }
  return {
    register, rows: t.rows.length,
    filename: attachmentName(`${register}-${todayIso()}`, '.csv'),
    csv: toCsv([t.columns, ...t.rows.map((r) => r.map((v) => (v instanceof Date ? isoDateTime(v.toISOString()) : v)))]),
  };
}
