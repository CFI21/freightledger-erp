// Inter-Office Due-To / Due-From engine + Sub-Agent SOA netting + profit share
import { dec, fmt, today, mulRate, sum } from '../core/dec.mjs';
import { fail, json } from '../core/db.mjs';
import { createPostedVoucher } from '../core/gl.mjs';
import { getOffice, getPartner } from '../core/masters.mjs';
import { officeScoped, assertOffice } from '../core/scope.mjs';

/**
 * One branch bills / pays on behalf of another.
 * Billing office (officeId) is the arranging office; performing office is `performingOfficeId`.
 * Example: HQ invoices a customer for a shipment operated in the Jebel Ali branch (KHI) ->
 *   Dr AR 1100 (in HQ books) / Cr Inter-Office Due-To 2160 (HQ owes branch), and in branch books
 *   Dr Inter-Office Due-From 1160 / Cr Revenue.
 * Two mirrored vouchers are posted atomically and linked via counterpart_voucher_id.
 */
export async function interOfficeCharge(tx, doc, user) {
  const date = doc.date || today();
  const ccy = doc.currency || 'USD';
  const fx = doc.fx_rate || '1';
  const billing = await getOffice(tx, doc.billing_office);
  const performing = await getOffice(tx, doc.performing_office);
  if (billing.id === performing.id) fail(422, 'billing and performing office must differ');
  // Per-office scoping: a user booked to an office cannot invoice on behalf of another branch pair.
  if (officeScoped(user) && ![billing.id, performing.id].map(Number).includes(Number(user.office_id))) {
    fail(403, `OFFICE_SCOPE: inter-office charge must involve your office ${user.office_id}`);
  }
  const amount = dec(doc.amount);
  if (amount <= 0n) fail(422, 'amount must be > 0');
  // Two-pass: the counterpart id is a FK to the other voucher, so insert vA (no counterpart), then vB pointing at vA.
  // Trying to UPDATE a POSTED voucher afterwards is forbidden by the immutability guard; keeping it in the insert is clean.
  let vA = await createPostedVoucher(tx, {
    voucher_type: 'INTEROFFICE', voucher_date: date, office_id: billing.id, currency: ccy, fx_rate: fx,
    description: `Inter-office: ${doc.description || 'charge'} (performed by ${performing.code})`, source_module: 'INTEROFFICE', source_ref: doc.ref || null,
    shipment_id: doc.shipment_id || null, partner_id: doc.customer_id || null, counterpart_office_id: performing.id, created_by: user?.id,
    metadata: { direction: 'BILLING_OFFICE', performing_office: performing.code, settlement_currency: doc.settlement_currency || ccy },
  }, [
    { account_code: doc.ar_account || '1100', debit: fmt(amount), credit: '0', partner_id: doc.customer_id || null, shipment_id: doc.shipment_id || null, description: `Receivable from customer - ${doc.description || ''}` },
    { account_code: '2160', debit: '0', credit: fmt(amount), partner_id: null, shipment_id: doc.shipment_id || null, description: `Due to ${performing.code} (inter-office)` },
  ], user);
  const vB = await createPostedVoucher(tx, {
    voucher_type: 'INTEROFFICE', voucher_date: date, office_id: performing.id, currency: ccy, fx_rate: fx,
    description: `Inter-office: ${doc.description || 'charge'} (billed by ${billing.code})`, source_module: 'INTEROFFICE', source_ref: doc.ref || null,
    shipment_id: doc.shipment_id || null, partner_id: doc.customer_id || null, counterpart_office_id: billing.id, counterpart_voucher_id: vA.id, created_by: user?.id,
    metadata: { direction: 'PERFORMING_OFFICE', billing_office: billing.code, counterpart_voucher_no: vA.voucher_no },
  }, [
    { account_code: '1160', debit: fmt(amount), credit: '0', partner_id: null, shipment_id: doc.shipment_id || null, description: `Due from ${billing.code} (inter-office)` },
    { account_code: doc.revenue_account || '4140', debit: '0', credit: fmt(amount), partner_id: doc.customer_id || null, shipment_id: doc.shipment_id || null, description: `Revenue - ${doc.description || ''}` },
  ], user);
  // Link the billing voucher back to its counterpart while it is still DRAFT is not possible (already POSTED),
  // so counterpart links are resolved via counterpart_voucher_id on the performing side + counterpart_office_id on both.
  return { billing_voucher_id: vA.id, billing_voucher_no: vA.voucher_no, billing_status: vA.status, performing_voucher_id: vB.id, performing_voucher_no: vB.voucher_no, performing_status: vB.status, amount: fmt(amount), currency: ccy };
}

/** Inter-office reconciliation: net due-to / due-from per office pair incl. settlement vouchers. */
export async function interOfficeReconciliation(tx, filter = {}) {
  const fOffice = filter.office_id === undefined || filter.office_id === null || filter.office_id === '' ? null : Number(filter.office_id);
  const rows = await tx.q(
    `SELECT v.office_id AS office_id, o.code AS office_code, o.name AS office_name, v.counterpart_office_id AS counterpart_id,
            SUM(l.debit_base - l.credit_base) AS net_due_from_base
       FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id JOIN offices o ON o.id=v.office_id
      WHERE v.status='POSTED' AND l.account_code IN ('1160','2160') AND v.counterpart_office_id IS NOT NULL
        AND ($1::int IS NULL OR v.office_id=$1 OR v.counterpart_office_id=$1)
      GROUP BY 1,2,3,4 ORDER BY 1,4`,
    [fOffice]
  );
  const out = [];
  for (const r of rows) {
    const cp = await tx.one(`SELECT code, name FROM offices WHERE id=$1`, [r.counterpart_id]);
    // net_due_from positive => counterpart owes THIS office; 2160 credit side => this office owes counterpart
    const amtDueFrom = dec(r.net_due_from_base);
    out.push({ office: r.office_code, office_name: r.office_name, counterpart: cp?.code, counterpart_name: cp?.name, net_due_from_usd: fmt(amtDueFrom), interpretation: amtDueFrom > 0n ? `${cp?.code} owes ${r.office_code}` : amtDueFrom < 0n ? `${r.office_code} owes ${cp?.code}` : 'settled' });
  }
  return out;
}

/** Settle an inter-office balance: paying office Dr Due-To 2160 / Cr Due-From 1160? No: bilateral matching entry */
export async function interOfficeSettle(tx, doc, user) {
  const paying = await getOffice(tx, doc.paying_office);
  const receiving = await getOffice(tx, doc.receiving_office);
  if (officeScoped(user) && ![paying.id, receiving.id].map(Number).includes(Number(user.office_id))) {
    fail(403, `OFFICE_SCOPE: inter-office settlement must involve your office ${user.office_id}`);
  }
  const amount = dec(doc.amount);
  if (amount <= 0n) fail(422, 'amount > 0 required');
  const date = doc.date || today();
  const ccy = doc.currency || 'USD'; const fx = doc.fx_rate || '1';
  // paying office: Dr Due-To 2160 (reduces what it owes)/ Cr Bank; receiving: Dr Bank / Cr Due-From 1160
  const vA = await createPostedVoucher(tx, {
    voucher_type: 'CONTRA', voucher_date: date, office_id: paying.id, currency: ccy, fx_rate: fx, description: `Inter-office settlement to ${receiving.code}`, source_module: 'INTEROFFICE', counterpart_office_id: receiving.id, created_by: user?.id,
  }, [
    { account_code: '2160', debit: fmt(amount), credit: '0', description: `Reduce due to ${receiving.code}` },
    { account_code: doc.bank_account_code || '1220', debit: '0', credit: fmt(amount), description: `Payment to ${receiving.code}` },
  ], user);
  const vB = await createPostedVoucher(tx, {
    voucher_type: 'CONTRA', voucher_date: date, office_id: receiving.id, currency: ccy, fx_rate: fx, description: `Inter-office settlement from ${paying.code}`, source_module: 'INTEROFFICE', counterpart_office_id: paying.id, counterpart_voucher_id: vA.id, created_by: user?.id,
    metadata: { counterpart_voucher_no: vA.voucher_no },
  }, [
    { account_code: doc.bank_account_code || '1220', debit: fmt(amount), credit: '0', description: `Receipt from ${paying.code}` },
    { account_code: '1160', debit: '0', credit: fmt(amount), description: `Reduce due from ${paying.code}` },
  ], user);
  return { paying_voucher_no: vA.voucher_no, receiving_voucher_no: vB.voucher_no, amount: fmt(amount) };
}

// ---------------------------------------------------------------------------------------------
// SUB-AGENT STATEMENT OF ACCOUNT (SOA)
// ---------------------------------------------------------------------------------------------
export async function subAgentSoa(tx, partnerIdOrCode, asOf, officeId = null) {
  const p = await getPartner(tx, partnerIdOrCode);
  const date = asOf || today();
  const fOffice = officeId === undefined || officeId === null || officeId === '' ? null : Number(officeId);
  const items = await tx.q(
    `SELECT oi.*, v.voucher_no, v.voucher_date, s.job_no FROM open_items oi JOIN journal_vouchers v ON v.id=oi.voucher_id LEFT JOIN shipments s ON s.id=oi.shipment_id
      WHERE oi.partner_id=$1 AND oi.status <> 'CLOSED' AND ($2::int IS NULL OR oi.office_id=$2) ORDER BY v.voucher_date, oi.id`, [p.id, fOffice]
  );
  const receivable = items.filter((i) => i.item_type === 'AR').map((i) => ({ id: i.id, type: 'AR', document_no: i.document_no, voucher_no: i.voucher_no, date: i.voucher_date, currency: i.currency, amount: fmt(i.amount), settled: fmt(i.settled_amount), outstanding: fmt(dec(i.amount) - dec(i.settled_amount) - dec(i.disputed_amount)), fx_rate_usd: i.fx_rate, job_no: i.job_no }));
  const payable = items.filter((i) => i.item_type === 'AP').map((i) => ({ id: i.id, type: 'AP', document_no: i.document_no, voucher_no: i.voucher_no, date: i.voucher_date, currency: i.currency, amount: fmt(i.amount), settled: fmt(i.settled_amount), outstanding: fmt(dec(i.amount) - dec(i.settled_amount) - dec(i.disputed_amount)), fx_rate_usd: i.fx_rate, job_no: i.job_no }));
  const dueToUs = sum(receivable.map((r) => mulRate(r.outstanding, r.fx_rate_usd)));
  const dueFromUs = sum(payable.map((r) => mulRate(r.outstanding, r.fx_rate_usd)));
  const net = dueToUs - dueFromUs;
  const adv = await tx.q(`SELECT direction, currency, remaining_amount, fx_rate_to_base FROM settlement_advances WHERE partner_id=$1 AND status <> 'CLOSED' AND ($2::int IS NULL OR office_id=$2)`, [p.id, fOffice]);
  return {
    partner: { id: p.id, code: p.code, name: p.name, type: p.partner_type, is_dual_role: p.is_dual_role, country: p.country, profit_share_pct: Number(p.profit_share_pct) },
    as_of: date, receivable_items: receivable, payable_items: payable,
    totals_usd: { due_to_us: fmt(dueToUs), due_from_us: fmt(dueFromUs), net_offsettable: fmt(net), net_direction: net > 0n ? 'PARTNER_OWES_US' : net < 0n ? 'WE_OWE_PARTNER' : 'NIL' },
    advances: adv.map((a) => ({ direction: a.direction, currency: a.currency, remaining: fmt(a.remaining_amount) })),
    netting_plan: { ar_open_item_ids: receivable.map((r) => r.id), ap_open_item_ids: payable.map((r) => r.id), suggested_net_usd: fmt(net) },
  };
}

/** Profit share split for a shipment with a sub-agent: e.g. 50/50 origin/destination. */
export async function profitShare(tx, shipmentId, partnerId, user = null) {
  const { getJobCosting } = await import('./events.mjs');
  const c = await getJobCosting(tx, shipmentId);
  if (user) {
    const job = await tx.one(`SELECT job_no, office_id FROM shipments WHERE id=$1`, [Number(c.shipment_id)]);
    assertOffice(user, job?.office_id, `job ${job?.job_no || shipmentId}`);
  }
  const p = await getPartner(tx, partnerId);
  const margin = dec(c.margin);
  const partnerShare = (margin * dec(p.profit_share_pct)) / 100n;
  return { shipment_id: c.shipment_id, job_no: c.job_no, margin: c.margin, currency: c.currency, partner: p.code, profit_share_pct: Number(p.profit_share_pct), partner_share: fmt(partnerShare), our_share: fmt(margin - partnerShare) };
}

/** Generate a Sub-Agent SOA settlement: net open AR vs AP in one voucher (dual-role partner). */
export async function netSubAgentSoa(tx, partnerIdOrCode, user, opts = {}) {
  const p = await getPartner(tx, partnerIdOrCode);
  const scopeOffice = officeScoped(user) ? Number(user.office_id) : (opts.office_id === undefined || opts.office_id === null || opts.office_id === '' ? null : Number(opts.office_id));
  if (scopeOffice != null) await getOffice(tx, scopeOffice);
  const items = await tx.q(`SELECT * FROM open_items WHERE partner_id=$1 AND status NOT IN ('CLOSED') AND ($2::int IS NULL OR office_id=$2) ORDER BY id`, [p.id, scopeOffice]);
  const ar = items.filter((i) => i.item_type === 'AR' && i.currency === (opts.currency || i.currency));
  const cc = opts.currency || (ar[0]?.currency) || (items[0]?.currency) || 'USD';
  const arItems = items.filter((i) => i.item_type === 'AR' && i.currency === cc);
  const apItems = items.filter((i) => i.item_type === 'AP' && i.currency === cc);
  if (!arItems.length && !apItems.length) fail(422, 'No open items in ' + cc);
  const allocations = arItems.map((i) => ({ open_item_id: i.id, allocated_amount: fmt(dec(i.amount) - dec(i.settled_amount) - dec(i.disputed_amount)), fx_rate_doc_to_settle: '1' }));
  const payments = apItems.map((i) => ({ open_item_id: i.id, amount: fmt(dec(i.amount) - dec(i.settled_amount) - dec(i.disputed_amount)), fx_rate_doc_to_settle: '1' }));
  const { postSettlement } = await import('./settlement.mjs');
  return postSettlement(tx, { kind: 'NETTING', settlement_date: opts.date || today(), office_id: scopeOffice || p.office_id || 1, partner_id: p.id, settlement_currency: cc, settlement_fx_rate: opts.fx_rate || '1', allocations, payments, notes: `Sub-agent SOA netting - ${p.name}`, idempotency_key: opts.idempotency_key }, user);
}
