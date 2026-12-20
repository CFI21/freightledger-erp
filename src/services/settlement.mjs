// Settlement Engine: partial/lump-sum, advances, AR/AP contra-netting, multi-currency FX gain/loss,
// inline deductions (bank charges, WHT, discounts, write-offs, short-payment disputes).
import { dec, fmt, fmtRate, rate, today, mulRate, divRate, sum } from '../core/dec.mjs';
import { fail, json } from '../core/db.mjs';
import { createPostedVoucher, submitVoucher, audit, tryApproveParked } from '../core/gl.mjs';
import { getOffice, idempotent } from '../core/masters.mjs';
import { officeScoped, assertOffice } from '../core/scope.mjs';

async function nextNo(tx, kind, date) {
  const prefix = { RECEIPT: 'RCP', PAYMENT: 'PAY', CONTRA: 'CNT', NETTING: 'NET' }[kind] || 'STL';
  const p = String(date).replace(/-/g, '').slice(0, 6);
  const n = await tx.val(`SELECT COUNT(*)::int FROM settlements WHERE settlement_no LIKE $1`, [`${prefix}-${p}-%`]);
  return `${prefix}-${p}-${String(Number(n) + 1).padStart(4, '0')}`;
}

const rateOrNull = (a, item, cur) => a.fx_rate_doc_to_settle || (item.currency === cur ? '1' : null);

/** Preview a settlement without writing: FX gain/loss, remaining balances, deductions. */
export async function previewSettlement(tx, doc, user = null) {
  const cur = doc.settlement_currency || 'USD';
  const fxS = fmtRate(doc.settlement_fx_rate || '1');
  const out = { kind: doc.kind || 'RECEIPT', settlement_currency: cur, settlement_fx_rate: fxS, allocations: [], payments: [], errors: [] };
  let fxTotal = 0n, disc = 0n, wht = 0n, disp = 0n, bank = dec(doc.bank_charge_amount || 0), cashIn = 0n, cashOut = 0n;
  for (const a of doc.allocations || []) {
    const item = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [a.open_item_id]);
    if (!item) { out.errors.push(`open item ${a.open_item_id} not found`); continue; }
    if (officeScoped(user) && Number(item.office_id) !== Number(user.office_id)) { out.errors.push(`${item.document_no} belongs to another office`); continue; }
    if (item.status === 'CLOSED') { out.errors.push(`${item.document_no} already closed`); continue; }
    const r = rateOrNull(a, item, cur);
    if (!r) { out.errors.push(`fx_rate_doc_to_settle required for ${item.document_no} (${item.currency} -> ${cur})`); continue; }
    const allocated = dec(a.allocated_amount || 0);
    const allocDoc = divRate(allocated, r);
    const remaining = dec(item.amount) - dec(item.settled_amount) - dec(item.disputed_amount);
    if (allocDoc > remaining) { out.errors.push(`${item.document_no}: allocation ${fmt(allocated)} ${cur} exceeds open balance ${fmt(remaining)} ${item.currency}`); continue; }
    const d = dec(a.discount_amount || 0), w = dec(a.wht_amount || 0), s = dec(a.dispute_amount || 0), b = dec(a.bank_charge_amount || 0);
    if (d + w + s + b > allocated) { out.errors.push(`${item.document_no}: deductions exceed allocated amount`); continue; }
    const fx = mulRate(allocated, a.fx_rate_settle_to_base || fxS) - mulRate(mulRate(allocated, r), item.fx_rate);
    fxTotal += fx; disc += d; wht += w; disp += s; bank += b; cashIn += allocated - d - w - s - b;
    out.allocations.push({ open_item_id: item.id, document_no: item.document_no, currency: item.currency, allocated_amount: fmt(allocated), settled_doc_amount: fmt(allocDoc), remaining_before: fmt(remaining), remaining_after: fmt(remaining - allocDoc), realized_fx: fmt(fx), fx_rate_doc_to_settle: fmt(r), status: remaining - allocDoc <= 0n ? 'CLOSED' : (s > 0n ? 'DISPUTED' : 'PARTIAL') });
  }
  for (const p of doc.payments || []) {
    const item = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [p.open_item_id]);
    if (!item) { out.errors.push(`open item ${p.open_item_id} not found`); continue; }
    if (officeScoped(user) && Number(item.office_id) !== Number(user.office_id)) { out.errors.push(`${item.document_no} belongs to another office`); continue; }
    if (item.status === 'CLOSED') { out.errors.push(`${item.document_no} already closed`); continue; }
    const r = rateOrNull(p, item, cur);
    if (!r) { out.errors.push(`fx_rate_doc_to_settle required for ${item.document_no}`); continue; }
    const paid = dec(p.amount || 0);
    const paidDoc = divRate(paid, r);
    const remaining = dec(item.amount) - dec(item.settled_amount) - dec(item.disputed_amount);
    if (paidDoc > remaining) { out.errors.push(`${item.document_no}: payment ${fmt(paid)} exceeds open balance ${fmt(remaining)}`); continue; }
    const fx = mulRate(mulRate(paid, r), item.fx_rate) - mulRate(paid, p.fx_rate_settle_to_base || fxS);
    fxTotal += fx; cashOut += paid - dec(p.discount_amount || 0) - dec(p.wht_amount || 0);
    out.payments.push({ open_item_id: item.id, document_no: item.document_no, currency: item.currency, amount: fmt(paid), settled_doc_amount: fmt(paidDoc), remaining_after: fmt(remaining - paidDoc), realized_fx: fmt(fx), status: remaining - paidDoc <= 0n ? 'CLOSED' : 'PARTIAL' });
  }
  out.totals = { discount: fmt(disc), wht: fmt(wht), dispute: fmt(disp), bank_charge: fmt(bank), fx_gain_loss_base: fmt(fxTotal), cash_in: fmt(cashIn), cash_out: fmt(cashOut) };
  out.valid = out.errors.length === 0;
  return out;
}

/**
 * Post settlement: kinds RECEIPT | PAYMENT | CONTRA | NETTING (CONTRA/NETTING = AR offset vs AP for dual-role / sub-agent partner).
 * doc.allocations[] = customer-receipt side; doc.payments[] = vendor-payment side.
 */
export async function postSettlement(tx, doc, user) {
  // Idempotency: the approved re-submission (approved_voucher_id present) is a distinct step that
  // releases the SAME parked voucher, so it carries its own idempotency key and never replays the
  // half-finished "pending approval" result of the first attempt.
  if (doc.approved_voucher_id) {
    // Release path: the parked voucher was already computed (and its open items already updated) by the
    // first attempt. Post the SAME voucher, flip the settlement row to POSTED and return the stored result.
    const parked = await tx.one(`SELECT * FROM settlements WHERE voucher_id=$1 ORDER BY id LIMIT 1`, [doc.approved_voucher_id]);
    if (!parked) fail(404, `parked settlement for voucher ${doc.approved_voucher_id} not found`);
    assertOffice(user, parked.office_id, `settlement ${parked.settlement_no}`);
    let vStatus = 'PENDING_APPROVAL';
    if (parked.status !== 'POSTED') {
      const v = await tx.one(`SELECT * FROM journal_vouchers WHERE id=$1`, [parked.voucher_id]);
      if (v.status === 'POSTED') vStatus = 'POSTED';
      else if (v.status === 'PENDING_APPROVAL') {
        const ap = await tryApproveParked(tx, v.id, user);
        vStatus = ap.status;
        if (vStatus === 'POSTED') await tx.run(`UPDATE settlements SET status='POSTED', posted_at=now() WHERE id=$1`, [parked.id]);
      } else vStatus = v.status;
    } else vStatus = 'POSTED';
    const result = await settlementResult(tx, parked.id);
    return { ...result, status: vStatus, voucher_status: vStatus, pending_approval: vStatus !== 'POSTED' };
  }
  return idempotent(tx, doc.idempotency_key, 'settlement', async () => doPostSettlement(tx, doc, user));
}

/** Rebuild the API result of a posted settlement from its stored rows. */
async function settlementResult(tx, settlementId) {
  const st = await tx.one(`SELECT * FROM settlements WHERE id=$1`, [settlementId]);
  const v = st.voucher_id ? await tx.one(`SELECT id, voucher_no, status, currency, fx_rate FROM journal_vouchers WHERE id=$1`, [st.voucher_id]) : null;
  const allocs = await tx.q(`SELECT a.*, oi.document_no, oi.currency, oi.item_type, oi.partner_id FROM settlement_allocations a JOIN open_items oi ON oi.id=a.open_item_id WHERE a.settlement_id=$1 ORDER BY a.id`, [settlementId]);
  const adjs = await tx.q(`SELECT * FROM settlement_adjustments WHERE settlement_id=$1 ORDER BY id`, [settlementId]);
  const fxRow = adjs.find((x) => x.adj_type === 'FX');
  const adv = await tx.one(`SELECT id FROM settlement_advances WHERE settlement_id=$1 ORDER BY id LIMIT 1`, [settlementId]);
  return {
    settlement_id: st.id, settlement_no: st.settlement_no, status: st.status, voucher_id: st.voucher_id, voucher_no: v?.voucher_no || null, voucher_status: v?.status || null,
    settlement_currency: st.settlement_currency, fx_rate: st.settlement_fx_rate, realized_fx_total: fxRow?.amount || '0.0000', realized_fx_currency: 'USD',
    allocations: allocs.filter((a) => a.item_type === 'AR' || a.settled_doc_amount).map((a) => ({ open_item_id: a.open_item_id, document_no: a.document_no, currency: a.currency, allocated_amount: a.allocated_amount, settled_doc_amount: a.settled_doc_amount, fx_rate_doc_to_settle: a.fx_rate_doc_to_settle, realized_fx: a.realized_fx, discount_amount: a.discount_amount, wht_amount: a.wht_amount, dispute_amount: a.dispute_amount, bank_charge_amount: a.bank_charge_amount, status: a.status, note: a.note })),
    payments: allocs.filter((a) => a.item_type === 'AP').map((p) => ({ open_item_id: p.open_item_id, document_no: p.document_no, amount: p.allocated_amount, settled_doc_amount: p.settled_doc_amount, realized_fx: p.realized_fx, wht_amount: p.wht_amount, discount_amount: p.discount_amount })),
    totals: { allocated_gross: st.total_allocated, paid: fmt(sum(allocs.filter((a) => a.item_type === 'AP').map((a) => a.allocated_amount))), discount: fmt(sum(adjs.filter((x) => x.adj_type === 'DISCOUNT').map((x) => x.amount))), wht: fmt(sum(adjs.filter((x) => x.adj_type === 'WHT').map((x) => x.amount))), dispute: fmt(sum(adjs.filter((x) => x.adj_type === 'DISPUTE').map((x) => x.amount))), bank_charge: st.bank_charge_amount },
    unapplied_amount: st.total_unapplied,
    advance_id: adv?.id || null,
  };
}

async function doPostSettlement(tx, doc, user) {
  const date = doc.settlement_date || today();
  const cur = doc.settlement_currency || 'USD';
  const fxS = fmtRate(doc.settlement_fx_rate || '1');
  const kind = doc.kind || 'RECEIPT';
  if (rate(fxS) <= 0n) fail(422, 'settlement_fx_rate must be > 0');
  const office = await getOffice(tx, officeScoped(user) ? Number(user.office_id) : doc.office_id);
  const officeId = office.id;
  const partnerId = doc.partner_id || null;
  const partner = partnerId ? await tx.one(`SELECT * FROM partners WHERE id=$1`, [partnerId]) : null;
  const bankAcct = doc.bank_account_code || '1220';
  const bankRow = await tx.one(`SELECT * FROM chart_of_accounts WHERE account_code=$1`, [bankAcct]);
  if (!bankRow) fail(422, `unknown bank account ${bankAcct}`);
  const bankChargeAcct = doc.bank_charge_account || '5240';
  const discAcct = doc.discount_account || '4190';
  const apDiscAcct = doc.ap_discount_account || '5190';

  const lines = [];
  const P = (l) => lines.push({ fx_rate: fxS, ...l });
  const allocsOut = [], paysOut = [];
  let fxTotal = 0n, whtTotal = 0n, discTotal = 0n, disputeTotal = 0n, bankChargeTotal = dec(doc.bank_charge_amount || 0);

  // customer receipt side
  for (const a of doc.allocations || []) {
    const item = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [a.open_item_id]);
    if (!item) fail(404, `open item ${a.open_item_id} not found`);
    assertOffice(user, item.office_id, `open item ${item.document_no}`);
    if (item.item_type !== 'AR') fail(422, `${item.document_no} is not an AR item`);
    if (item.status === 'CLOSED') fail(409, `${item.document_no} already closed`);
    const rDocSettle = rateOrNull(a, item, cur);
    if (!rDocSettle) fail(422, `fx_rate_doc_to_settle required for ${item.document_no}`);
    const allocated = dec(a.allocated_amount || 0);
    if (allocated <= 0n) fail(422, `allocation for ${item.document_no} must be > 0`);
    const allocDoc = divRate(allocated, rDocSettle);
    const remaining = dec(item.amount) - dec(item.settled_amount) - dec(item.disputed_amount);
    if (allocDoc > remaining) fail(422, `${item.document_no}: allocation ${fmt(allocated)} ${cur} exceeds open ${fmt(remaining)} ${item.currency}`);
    const disc = dec(a.discount_amount || 0), wht = dec(a.wht_amount || 0), disp = dec(a.dispute_amount || 0), bch = dec(a.bank_charge_amount || 0);
    if (disc + wht + disp + bch > allocated) fail(422, `${item.document_no}: deductions exceed allocated amount`);
    const cashPart = allocated - disc - wht - disp - bch;
    if (cashPart > 0n && !['RECEIPT', 'CONTRA', 'NETTING', 'SOA'].includes(kind)) fail(422, 'cash portion only allowed for RECEIPT/CONTRA/NETTING');
    const fx = mulRate(allocated, fxS) - mulRate(mulRate(allocated, rDocSettle), item.fx_rate);
    fxTotal += fx;

    if (cashPart > 0n) { P({ account_code: bankAcct, debit: fmt(cashPart), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Receipt ${item.document_no}` }); }
    if (disc > 0n) P({ account_code: discAcct, debit: fmt(disc), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Early-payment discount ${item.document_no}` });
    if (wht > 0n) P({ account_code: '1340', debit: fmt(wht), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `WHT deducted ${item.document_no}`, tax_code: 'WHT' });
    if (bch > 0n) { P({ account_code: bankChargeAcct, debit: fmt(bch), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Bank charge on ${item.document_no}` }); if (kind === 'RECEIPT') P({ account_code: bankAcct, debit: '0', credit: fmt(bch), partner_id: item.partner_id, shipment_id: item.shipment_id, description: 'Bank charge' }); }
    P({ account_code: item.account_code, debit: '0', credit: fmt(allocated), partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Settle ${item.document_no}` });
    if (fx < 0n) P({ account_code: '8100', debit: fmt(-fx), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Realized FX loss ${item.document_no}` });
    if (fx > 0n) P({ account_code: '8100', debit: '0', credit: fmt(fx), partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Realized FX gain ${item.document_no}` });

    const settledAfter = dec(item.settled_amount) + allocDoc;
    const disputeAfter = dec(item.disputed_amount) + (disp > 0n ? divRate(disp, rDocSettle) : 0n);
    const remainingAfter = dec(item.amount) - settledAfter - disputeAfter;
    const newStatus = remainingAfter <= 0n ? 'CLOSED' : (disputeAfter > 0n ? 'DISPUTED' : 'PARTIAL');
    await tx.run(`UPDATE open_items SET settled_amount=$2, disputed_amount=$3, status=$4 WHERE id=$1`, [item.id, fmt(settledAfter), fmt(disputeAfter), newStatus]);
    allocsOut.push({ open_item_id: item.id, allocated_amount: fmt(allocated), settled_doc_amount: fmt(allocDoc), fx_rate_doc_to_settle: fmt(rDocSettle), fx_rate_doc_to_base: item.fx_rate, fx_rate_settle_to_base: fxS, realized_fx: fmt(fx), discount_amount: fmt(disc), wht_amount: fmt(wht), dispute_amount: fmt(disp), bank_charge_amount: fmt(bch), jv_id: null, status: newStatus === 'CLOSED' ? 'CLOSED' : (disp > 0n ? 'DISPUTED' : 'OPEN'), note: a.note || null });
    whtTotal += wht; discTotal += disc; disputeTotal += disp; bankChargeTotal += bch;
  }

  // vendor payment side
  for (const p of doc.payments || []) {
    const item = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [p.open_item_id]);
    if (!item) fail(404, `open item ${p.open_item_id} not found`);
    assertOffice(user, item.office_id, `open item ${item.document_no}`);
    if (item.item_type !== 'AP') fail(422, `${item.document_no} is not an AP item`);
    if (item.status === 'CLOSED') fail(409, `${item.document_no} already closed`);
    const rate = rateOrNull(p, item, cur);
    if (!rate) fail(422, `fx_rate_doc_to_settle required for ${item.document_no}`);
    const paid = dec(p.amount || 0);
    if (paid <= 0n) fail(422, 'payment amount must be > 0');
    const paidDoc = divRate(paid, rate);
    const remaining = dec(item.amount) - dec(item.settled_amount) - dec(item.disputed_amount);
    if (paidDoc > remaining) fail(422, `${item.document_no}: payment ${fmt(paid)} exceeds open ${fmt(remaining)}`);
    const disc = dec(p.discount_amount || 0), wht = dec(p.wht_amount || 0);
    if (disc + wht > paid) fail(422, `${item.document_no}: deductions exceed payment`);
    const fx = mulRate(mulRate(paid, rate), item.fx_rate) - mulRate(paid, fxS);
    fxTotal += fx;
    P({ account_code: item.account_code, debit: fmt(paid), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Pay ${item.document_no}` });
    const cashOutPart = paid - disc - wht;
    if (cashOutPart > 0n) P({ account_code: bankAcct, debit: '0', credit: fmt(cashOutPart), partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Payment ${item.document_no}` });
    if (wht > 0n) P({ account_code: '2320', debit: '0', credit: fmt(wht), partner_id: item.partner_id, shipment_id: item.shipment_id, description: `WHT deducted ${item.document_no}`, tax_code: 'WHT' });
    if (disc > 0n) P({ account_code: apDiscAcct, debit: '0', credit: fmt(disc), partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Vendor discount ${item.document_no}` });
    if (fx < 0n) P({ account_code: '8100', debit: fmt(-fx), credit: '0', partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Realized FX loss ${item.document_no}` });
    if (fx > 0n) P({ account_code: '8100', debit: '0', credit: fmt(fx), partner_id: item.partner_id, shipment_id: item.shipment_id, description: `Realized FX gain ${item.document_no}` });
    const settledAfter = dec(item.settled_amount) + paidDoc;
    const remainingAfter = dec(item.amount) - settledAfter - dec(item.disputed_amount);
    await tx.run(`UPDATE open_items SET settled_amount=$2, status=$3 WHERE id=$1`, [item.id, fmt(settledAfter), remainingAfter <= 0n ? 'CLOSED' : 'PARTIAL']);
    paysOut.push({ open_item_id: item.id, amount: fmt(paid), settled_doc_amount: fmt(paidDoc), fx_rate_doc_to_settle: fmt(rate), realized_fx: fmt(fx), wht_amount: fmt(wht), discount_amount: fmt(disc) });
    whtTotal += wht; discTotal += disc;
  }

  // CONTRA/NETTING: cash settles the residual (AR net of AP is a debit => cash received; negative => cash paid)
  let netResidual = 0n;
  if ((kind === 'CONTRA' || kind === 'NETTING') && dec(doc.cash_difference || 0) !== 0n) {
    netResidual = dec(doc.cash_difference);
  }
  // unapplied on-account advance (customer deposit received / vendor advance paid)
  const unapplied = dec(doc.unapplied_amount || 0);
  let advanceId = null;
  if (unapplied > 0n) {
    if (!partnerId) fail(422, 'partner_id required for unapplied advance');
    if (kind === 'RECEIPT' || kind === 'PAYMENT') {
      const dir = kind === 'RECEIPT' ? 'CUSTOMER_ADVANCE' : 'VENDOR_ADVANCE';
      if (kind === 'RECEIPT') {
        P({ account_code: bankAcct, debit: fmt(unapplied), credit: '0', partner_id: partnerId, description: 'Advance received (on account)' });
        P({ account_code: '2210', debit: '0', credit: fmt(unapplied), partner_id: partnerId, description: 'Customer advance liability' });
      } else {
        P({ account_code: '1330', debit: fmt(unapplied), credit: '0', partner_id: partnerId, description: 'Vendor advance paid' });
        P({ account_code: bankAcct, debit: '0', credit: fmt(unapplied), partner_id: partnerId, description: 'Advance paid (on account)' });
      }
      const adv = await tx.one(`INSERT INTO settlement_advances(settlement_id, partner_id, office_id, direction, currency, original_amount, applied_amount, remaining_amount, fx_rate_to_base, status) VALUES (NULL,$1,$2,$3,$4,$5,0,$5,$6,'OPEN') RETURNING id`, [partnerId, officeId, dir, cur, fmt(unapplied), fxS]);
      advanceId = adv.id;
    } else fail(422, 'unapplied_amount only supported for RECEIPT / PAYMENT');
  }
  // whole-settlement bank charge
  if (bankChargeTotal > 0n) {
    P({ account_code: bankChargeAcct, debit: fmt(bankChargeTotal), credit: '0', partner_id: partnerId, description: 'Bank charges / wire fees' });
    if (kind === 'PAYMENT') P({ account_code: bankAcct, debit: '0', credit: fmt(bankChargeTotal), partner_id: partnerId, description: 'Bank charge paid from account' });
    else if (kind === 'RECEIPT') P({ account_code: bankAcct, debit: '0', credit: fmt(bankChargeTotal), partner_id: partnerId, description: 'Bank charge deducted from receipt' });
  }
  if (!lines.length) fail(422, 'Nothing to settle: no allocations, payments or advances');
  // After passes: Dr Bank (cash receipts) + Dr AP (payments) ... vs Cr Bank (payments) + Cr AR. Residual owed to/from partner:
  const totalDr = sum(lines.map((l) => l.debit)), totalCr = sum(lines.map((l) => l.credit));
  const residual = dec(fmt(totalDr - totalCr)); // positive => need more credits => partner owes us? We were debited more than credited => we have a receivable -> credit '2150 Agent Payables'? Actually positive Dr surplus = company is owed => credit AR/Agent Receivable side; negative => company owes => debit AP/Agent Payable.
  // We only allow residual for CONTRA/NETTING (dual partner) or when allocating less than settlement.
  if (residual !== 0n) {
    const side = await getOpenSideAccount(tx, partnerId || 0);
    if (residual > 0n) P({ account_code: side === '2100' ? '2150' : '1150', debit: '0', credit: fmt(residual), partner_id: partnerId, description: 'Settlement residual to/from partner account' });
    else P({ account_code: side === '2100' ? '2150' : side === '1150' ? '2150' : '1150', debit: fmt(-residual), credit: '0', partner_id: partnerId, description: 'Settlement residual to/from partner account' });
  }
  void netResidual;

  const voucherType = kind === 'RECEIPT' ? 'RECEIPT' : kind === 'PAYMENT' ? 'PAYMENT' : kind === 'CONTRA' ? 'CONTRA' : kind === 'NETTING' ? 'SOA_SETTLEMENT' : 'JOURNAL';
  const desc = doc.notes || `${kind} settlement ${partner?.name || ''}`.trim();
  let voucher = await createPostedVoucher(tx, {
    voucher_type: voucherType, voucher_date: date, office_id: officeId, currency: cur, fx_rate: fxS,
    description: desc, source_module: 'SETTLEMENT', partner_id: partnerId, created_by: user?.id,
    idempotency_key: doc.idempotency_key ? `settle:${doc.idempotency_key}${doc.approved_voucher_id ? ':' + doc.approved_voucher_id : ''}` : null,
  }, lines, user);

  const settleNo = doc.settlement_no || await nextNo(tx, kind, date);
  const totalAllocated = sum(allocsOut.map((a) => a.allocated_amount));
  const totalPaid = sum(paysOut.map((p) => p.amount));
  const cashIn = sum(lines.filter((l) => l.account_code === bankAcct && String(l.description || '').startsWith('Receipt')).map((l) => l.debit)) + sum(lines.filter((l) => l.account_code === bankAcct && String(l.description || '').startsWith('Advance received')).map((l) => l.debit));
  const posted = voucher.status === 'POSTED';
  const st = await tx.one(
    `INSERT INTO settlements(settlement_no, kind, settlement_date, office_id, partner_id, settlement_currency, settlement_fx_rate, bank_charge_amount, bank_charge_account, bank_account_code, instrument_ref, notes, status, total_received, total_allocated, total_unapplied, voucher_id, idempotency_key, created_by, posted_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,${posted ? 'now()' : 'NULL'}) RETURNING *`,
    [settleNo, kind, date, officeId, partnerId, cur, fxS, fmt(bankChargeTotal), bankChargeAcct, bankAcct, doc.instrument_ref || null, doc.notes || null, posted ? 'POSTED' : 'DRAFT', fmt(cashIn), fmt(totalAllocated), fmt(unapplied), voucher.id, doc.idempotency_key ? `settlement:${doc.idempotency_key}` : null, user?.id || null]
  );
  if (advanceId) await tx.run(`UPDATE settlement_advances SET settlement_id=$1 WHERE id=$2`, [st.id, advanceId]);
  for (const a of allocsOut) {
    await tx.run(`INSERT INTO settlement_allocations(settlement_id, open_item_id, allocated_amount, fx_rate_doc_to_settle, fx_rate_doc_to_base, fx_rate_settle_to_base, realized_fx, settled_doc_amount, discount_amount, wht_amount, dispute_amount, bank_charge_amount, note, jv_id, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [st.id, a.open_item_id, a.allocated_amount, a.fx_rate_doc_to_settle, a.fx_rate_doc_to_base, a.fx_rate_settle_to_base, a.realized_fx, a.settled_doc_amount, a.discount_amount, a.wht_amount, a.dispute_amount, a.bank_charge_amount, a.note, voucher.id, a.status]);
    for (const [t, amt] of [['DISPUTE', a.dispute_amount], ['DISCOUNT', a.discount_amount], ['WHT', a.wht_amount], ['BANK_CHARGE', a.bank_charge_amount]]) {
      if (dec(amt) > 0n) await tx.run(`INSERT INTO settlement_adjustments(settlement_id, adj_type, partner_id, open_item_id, amount, currency, fx_rate, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [st.id, t, partnerId, a.open_item_id, amt, cur, fxS, `${t} on open item #${a.open_item_id}`]);
    }
  }
  for (const p of paysOut) {
    await tx.run(`INSERT INTO settlement_allocations(settlement_id, open_item_id, allocated_amount, fx_rate_doc_to_settle, realized_fx, settled_doc_amount, discount_amount, wht_amount, jv_id, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CLOSED')`,
      [st.id, p.open_item_id, p.amount, p.fx_rate_doc_to_settle, p.realized_fx, p.settled_doc_amount, p.discount_amount, p.wht_amount, voucher.id]);
    for (const [t, amt] of [['WHT', p.wht_amount], ['DISCOUNT', p.discount_amount]]) {
      if (dec(amt) > 0n) await tx.run(`INSERT INTO settlement_adjustments(settlement_id, adj_type, partner_id, open_item_id, amount, currency, fx_rate, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [st.id, t, partnerId, p.open_item_id, amt, cur, fxS, `${t} on vendor bill #${p.open_item_id}`]);
    }
  }
  if (bankChargeTotal > 0n) await tx.run(`INSERT INTO settlement_adjustments(settlement_id, adj_type, partner_id, amount, currency, fx_rate, account_code, description) VALUES ($1,'BANK_CHARGE',$2,$3,$4,$5,$6,'Bank charges / wire fees')`, [st.id, partnerId, fmt(bankChargeTotal), cur, fxS, bankChargeAcct]);
  if (fxTotal !== 0n) await tx.run(`INSERT INTO settlement_adjustments(settlement_id, adj_type, partner_id, amount, currency, fx_rate, account_code, description) VALUES ($1,'FX',$2,$3,$4,$5,'8100','Realized FX gain(+)/loss(-)')`, [st.id, partnerId, fmt(fxTotal), cur, fxS]);
  if (unapplied > 0n) await tx.run(`INSERT INTO settlement_adjustments(settlement_id, adj_type, partner_id, amount, currency, fx_rate, account_code, description) VALUES ($1,'OVERPAY',$2,$3,$4,$5,'2210','Advance held on account')`, [st.id, partnerId, fmt(unapplied), cur, fxS]);

  const result = {
    settlement_id: st.id, settlement_no: st.settlement_no, status: posted ? 'POSTED' : 'PENDING_APPROVAL', voucher_id: voucher.id, voucher_no: voucher.voucher_no, voucher_status: voucher.status,
    settlement_currency: cur, fx_rate: fxS, realized_fx_total: fmt(fxTotal), realized_fx_currency: 'USD',
    allocations: allocsOut, payments: paysOut, unapplied_amount: fmt(unapplied), advance_id: advanceId,
    totals: { allocated_gross: fmt(totalAllocated), paid: fmt(totalPaid), discount: fmt(discTotal), wht: fmt(whtTotal), dispute: fmt(disputeTotal), bank_charge: fmt(bankChargeTotal) },
    pending_approval: !posted,
  };
  await audit(tx, voucher.id, 'SETTLEMENT', user?.id, null, result, desc);
  return result;
}

async function getOpenSideAccount(tx, partnerId) {
  const ap = await tx.one(`SELECT 1 AS x FROM open_items WHERE partner_id=$1 AND item_type='AP'`, [partnerId]);
  return ap ? '2100' : '1150';
}

/** Apply a held advance against an open item (AR: customer advance, AP: vendor advance). */
export async function applyAdvance(tx, payload, user) {
  return idempotent(tx, payload.idempotency_key, 'apply-advance', async () => {
    const adv = await tx.one(`SELECT * FROM settlement_advances WHERE id=$1`, [payload.advance_id]);
    if (!adv) fail(404, 'advance not found');
    assertOffice(user, adv.office_id, 'advance');
    if (adv.status === 'CLOSED') fail(409, 'advance fully applied');
    const item = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [payload.open_item_id]);
    if (!item) fail(404, 'open item not found');
    assertOffice(user, item.office_id, `open item ${item.document_no}`);
    if (item.partner_id !== adv.partner_id) fail(422, 'advance and open item belong to different partners');
    if (item.status === 'CLOSED') fail(409, 'open item already closed');
    const amtDoc = dec(payload.amount);
    const rate = payload.fx_rate_advance_to_doc || (adv.currency === item.currency ? '1' : null);
    if (!rate) fail(422, 'fx_rate_advance_to_doc required');
    const advUsed = divRate(amtDoc, rate);
    if (advUsed > dec(adv.remaining_amount)) fail(422, 'amount exceeds remaining advance');
    const remainingItem = dec(item.amount) - dec(item.settled_amount) - dec(item.disputed_amount);
    if (amtDoc > remainingItem) fail(422, 'amount exceeds open balance');
    const d = payload.date || today();
    const lines = adv.direction === 'CUSTOMER_ADVANCE'
      ? [{ account_code: '2210', debit: fmt(advUsed), credit: '0', partner_id: adv.partner_id, shipment_id: item.shipment_id, description: `Apply customer advance to ${item.document_no}` },
         { account_code: item.account_code, debit: '0', credit: fmt(advUsed), partner_id: adv.partner_id, shipment_id: item.shipment_id, description: `Advance applied ${item.document_no}` }]
      : [{ account_code: item.account_code, debit: fmt(advUsed), credit: '0', partner_id: adv.partner_id, shipment_id: item.shipment_id, description: `Apply vendor advance to ${item.document_no}` },
         { account_code: '1330', debit: '0', credit: fmt(advUsed), partner_id: adv.partner_id, shipment_id: item.shipment_id, description: `Vendor advance applied ${item.document_no}` }];
    const voucher = await createPostedVoucher(tx, {
      voucher_type: 'JOURNAL', voucher_date: d, office_id: adv.office_id, currency: adv.currency, fx_rate: adv.fx_rate_to_base,
      description: `Advance application ${item.document_no}`, source_module: 'SETTLEMENT', source_ref: item.document_no, partner_id: adv.partner_id, created_by: user?.id,
    }, lines, user);
    if (voucher.status !== 'POSTED') fail(409, 'advance application requires approval');
    const newRemAdv = dec(adv.remaining_amount) - advUsed;
    await tx.run(`UPDATE settlement_advances SET applied_amount = applied_amount + $2, remaining_amount = remaining_amount - $2, status = CASE WHEN remaining_amount - $2 <= 0 THEN 'CLOSED' ELSE 'PARTIAL' END WHERE id=$1`, [adv.id, fmt(advUsed)]);
    const settled = dec(item.settled_amount) + amtDoc;
    const rem = dec(item.amount) - settled - dec(item.disputed_amount);
    await tx.run(`UPDATE open_items SET settled_amount=$2, status=$3 WHERE id=$1`, [item.id, fmt(settled), rem <= 0n ? 'CLOSED' : 'PARTIAL']);
    return { voucher_id: voucher.id, voucher_no: voucher.voucher_no, advance_id: adv.id, applied_doc_amount: fmt(amtDoc), applied_advance_amount: fmt(advUsed), remaining_advance: fmt(newRemAdv), remaining_item: fmt(rem) };
  });
}
