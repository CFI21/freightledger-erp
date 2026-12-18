// Credit Control Gate: (Live Open AR + Unbilled WIP + New Quote) > Approved Credit Limit -> block / override
import { dec, fmt, num, mulRate } from './dec.mjs';
import { fail, json } from './db.mjs';

/**
 * @param exposureUsd optional USD (customer currency) exposure already committed but not yet in GL
 *                     (e.g. accepted quotes / un-invoiced booking value) — added to live exposure.
 */
export async function computeCreditExposure(tx, partnerId, exposureUsd = '0') {
  const p = await tx.one(`SELECT * FROM partners WHERE id = $1`, [partnerId]);
  if (!p) fail(404, 'partner not found');
  const customerCcy = p.currency || 'USD';

  // --- 1. Live open AR (in each document's currency, converted to customer currency) ---
  const ar = await tx.q(`SELECT currency, amount, settled_amount, disputed_amount, due_date, shipment_id, document_no FROM open_items WHERE partner_id = $1 AND item_type = 'AR' AND status <> 'CLOSED'`, [partnerId]);
  let openAr = 0n;
  const arDetail = [];
  for (const r of ar) {
    const out = dec(r.amount) - dec(r.settled_amount) - dec(r.disputed_amount);
    if (out <= 0n) continue;
    const rate = await rateToCustomer(tx, r.currency, customerCcy);
    const v = mulRate(out, rate);
    openAr += v;
    arDetail.push({ document_no: r.document_no, currency: r.currency, outstanding: fmt(out), in_customer_ccy: fmt(v), due_date: r.due_date, shipment_id: r.shipment_id });
  }
  // unallocated customer advances reduce the exposure
  const advRows = await tx.q(`SELECT currency, remaining_amount FROM settlement_advances WHERE partner_id = $1 AND direction = 'CUSTOMER_ADVANCE' AND status <> 'CLOSED'`, [partnerId]);
  let advances = 0n;
  for (const r of advRows) advances += mulRate(dec(r.remaining_amount), await rateToCustomer(tx, r.currency, customerCcy));

  // --- 2. Unbilled WIP: SELL estimated charges not yet consumed by an invoice (WIP, DISPUTED) ---
  const wip = await tx.q(
    `SELECT sc.amount_base, sc.status, sc.description, sc.shipment_id, s.job_no FROM shipment_charges sc JOIN shipments s ON s.id = sc.shipment_id
      WHERE s.customer_id = $1 AND sc.layer = 'SELL' AND sc.status IN ('WIP','DISPUTED')`, [partnerId]
  );
  let unbilledWip = 0n;
  for (const r of wip) unbilledWip += dec(r.amount_base); // amount_base is already in customer currency

  const newQuote = dec(exposureUsd);
  const limit = dec(p.credit_limit);
  // values in customer currency == USD for our reporting (customer currency is USD)
  const total = openAr + unbilledWip + newQuote - advances;
  const headroom = limit - (openAr + unbilledWip) - newQuote + advances;
  const exceeded = p.credit_hold || total > limit;
  return {
    partner_id: p.id, partner_code: p.code, partner_name: p.name, customer_currency: customerCcy,
    credit_limit: fmt(limit), credit_hold: p.credit_hold,
    live_open_ar: fmt(openAr), unbilled_wip: fmt(unbilledWip), new_exposure: fmt(newQuote), advances: fmt(advances),
    total_exposure: fmt(total), headroom: fmt(headroom),
    utilization_pct: limit > 0n ? Number((total * 10000n) / limit) / 100 : (total > 0n ? 999 : 0),
    exceeded, status: exceeded ? 'BLOCKED' : 'OK',
    ar_detail: arDetail, wip_detail: wip.map((w) => ({ job_no: w.job_no, description: w.description, amount: fmt(w.amount_base), status: w.status })),
  };
}
async function rateToCustomer(tx, from, to) {
  if (from === to) return '1';
  const r = await tx.one(`SELECT rate FROM fx_rates WHERE from_currency=$1 AND to_currency=$2 ORDER BY effective_date DESC LIMIT 1`, [from, to]);
  if (r) return r.rate;
  const inv = await tx.one(`SELECT rate FROM fx_rates WHERE from_currency=$1 AND to_currency=$2 ORDER BY effective_date DESC LIMIT 1`, [to, from]);
  if (inv) { const r8 = BigInt(Math.round((1 / Number(inv.rate)) * 1e8)); return (r8 / 100000000n).toString() + '.' + String(r8 % 100000000n).padStart(8, '0'); }
  return '1';
}

export async function checkCredit(tx, partnerId, exposureUsd) {
  return computeCreditExposure(tx, partnerId, exposureUsd);
}

export function assertCreditOk(exposure, override) {
  if (!exposure.exceeded) return;
  if (override && override.authorized) return;
  fail(403, `CREDIT_BLOCK: ${exposure.partner_name} exposure ${exposure.total_exposure} ${exposure.customer_currency} exceeds credit limit ${exposure.credit_limit} (headroom ${exposure.headroom}). Manager override required.`, { credit: exposure, code: 'CREDIT_BLOCK' });
}

export async function recordOverride(tx, shipmentId, user, note) {
  if (!user || !['MANAGER', 'ADMIN'].includes(user.role)) fail(403, 'Only MANAGER or ADMIN can override credit control');
  await tx.run(`UPDATE shipments SET booking_blocked=FALSE, block_reason=NULL, credit_override_by=$2, credit_override_at=now() WHERE id=$1`, [shipmentId, user.id]);
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CREDIT_OVERRIDE',$2,$3)`, [shipmentId, json({ note: note || '', by: user.username }), user.id]);
}
