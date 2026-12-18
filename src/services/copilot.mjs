// Ops corrections + AI copilot orchestration (wraps ai_extract)
import { dec, fmt, today, mulRate } from '../core/dec.mjs';
import { fail, json } from '../core/db.mjs';
import { emitEvent } from './events.mjs';
import { nlParse } from './ai_extract.mjs';
import { findPartnerByQuery } from './ai_extract.mjs';

export async function fixBestOpenItems(amount, sign, items, desc) {
  return [];
}

/** Natural-language command bar -> draft voucher (does not post). */
export async function copilot(tx, text, user) {
  const nl = await nlParse(text);
  if (nl.action === 'SOA') {
    const name = (text.match(/(?:for|of)\s+(.*?)(?:\s+partner|\s+and\b|$)/i) || [])[1] || text;
    const p = await findPartnerByQuery(tx, name);
    if (!p) fail(422, `Could not resolve partner from: ${name}`);
    const soa = await (await import('./interoffice.mjs')).subAgentSoa(tx, p.id, today());
    return { intent: 'SOA', params: nl, drafted: false, soa, message: `SOA for ${p.name}: partner owes us ${soa.totals_usd.due_to_us}, we owe partner ${soa.totals_usd.due_from_us}; net offsettable ${soa.totals_usd.net_offsettable} (${soa.totals_usd.net_direction}). Use "Post netting" to settle both sides in one voucher.`, netting_plan: soa.netting_plan };
  }
  const s = await tx.one(`SELECT * FROM shipments WHERE job_no=$1`, [nl.job_no]);
  if (!s) fail(422, `Shipment ${nl.job_no || '(missing)'} not found`);
  const vendor = nl.vendor_query ? await findPartnerByQuery(tx, nl.vendor_query) : null;
  const office = nl.office ? await tx.one(`SELECT * FROM offices WHERE LOWER(name) LIKE $1 OR LOWER(code)=LOWER($2)`, [`%${nl.office.toLowerCase()}%`, nl.office]) : null;
  const amount = fmt(dec(nl.amount || 0));
  if (dec(amount) <= 0n) fail(422, 'Could not parse an amount');
  const draft = { kind: 'VENDOR_BILL', vendor_id: vendor?.id || null, vendor_name: vendor?.name || null, bill_no: `NL-${Date.now().toString().slice(-6)}`, bill_date: today(), currency: nl.currency, fx_rate: '1', job_no: s.job_no, shipment_id: s.id, office_id: office?.id || s.office_id, office_name: office?.name || null, lines: [{ charge_code: nl.charge_hint, description: `${nl.charge_hint} freight per instruction`, amount: Number(amount) }], reverse_accrual: nl.reverse_accrual };
  return { intent: 'DRAFT_VENDOR_BILL', params: nl, drafted: true, resolved: { shipment: s.job_no, vendor: vendor?.name || null, office: office?.name || null }, draft, confidence: vendor && s ? 0.94 : 0.62, message: `Drafted: ${nl.currency} ${amount} ${nl.charge_hint} bill from ${vendor?.name || 'UNRESOLVED VENDOR'} for ${s.job_no}${office ? ' under ' + office.name : ''}${nl.reverse_accrual ? ' — will auto-reverse accrual' : ''}. Review and confirm to post.` };
}

export async function copilotConfirm(tx, draft, user) {
  if (!draft?.vendor_id || !draft?.shipment_id) fail(422, 'draft requires vendor_id and shipment_id');
  if (draft.office_id) await tx.run(`UPDATE shipments SET office_id=$2 WHERE id=$1`, [draft.shipment_id, draft.office_id]);
  const result = await emitEvent(tx, { event_type: 'VENDOR_BILL', shipment_id: draft.shipment_id, office_id: draft.office_id, payload: { vendor_id: draft.vendor_id, bill_no: draft.bill_no, bill_date: draft.bill_date, currency: draft.currency, fx_rate: draft.fx_rate || '1', lines: draft.lines }, user });
  return result;
}
