// Transactional outbox / event bus: operational milestone <-> GL posting handled atomically.
import { dec, fmt, fmtRate, today, periodOf, mulRate, sum } from '../core/dec.mjs';
import { fail, json } from '../core/db.mjs';
import { createPostedVoucher, createDraftVoucher, submitVoucher, tryApproveParked } from '../core/gl.mjs';
import { getOffice, getShipment } from '../core/masters.mjs';
import { assertOffice } from '../core/scope.mjs';

/** Emit an event inside the current DB transaction; it is processed immediately (atomic outbox). */
export async function emitEvent(tx, event) {
  const row = await tx.one(
    `INSERT INTO event_outbox(event_type, shipment_id, office_id, payload, idempotency_key) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (idempotency_key) DO UPDATE SET event_type = EXCLUDED.event_type RETURNING *`,
    [event.event_type, event.shipment_id || null, event.office_id || null, json(event.payload || {}), event.idempotency_key || null]
  );
  if (event.idempotency_key) {
    const meta = await tx.one(`SELECT status, result FROM event_outbox WHERE idempotency_key = $1`, [event.idempotency_key]);
    if (meta.status === 'PROCESSED') return meta.result;
  }
  try {
    const result = await HANDLERS[event.event_type](tx, row, event.user);
    await tx.run(`UPDATE event_outbox SET status='PROCESSED', result=$2, processed_at=now() WHERE id=$1`, [row.id, json(result)]);
    return result;
  } catch (e) {
    // NOTE: must not issue further SQL here — a failed statement aborts the whole atomic transaction.
    e.event_type = event.event_type;
    e.event_id = row.id;
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// MILESTONE HANDLERS
// ---------------------------------------------------------------------------------------------
async function onBooked(tx, row, user) {
  const s = await getShipment(tx, row.shipment_id);
  await tx.run(`UPDATE shipments SET status='BOOKED', updated_at=now() WHERE id=$1`, [s.id]);
  await recordMilestone(tx, s.id, 'BOOKING', user?.id, row.payload?.notes);
  return { shipment_id: s.id, status: 'BOOKED' };
}

/** Vessel Departure / Air Uplift:
 *   - SELL estimated lines -> WIP (Dr Accrued Unbilled Revenue / Cr Revenue)
 *   - COST estimated lines -> ACCRUED (Dr COGS / Cr Accrued Job Costs)  */
async function onDeparture(tx, row, user) {
  const s = await getShipment(tx, row.shipment_id);
  const date = row.payload?.date || today();
  const code = s.service_type === 'AIR' ? 'AIR_UPLIFT' : 'VESSEL_DEPARTURE';
  if (s.departed_at) fail(409, `Shipment ${s.job_no} already departed`);
  if (['CLOSED', 'CANCELLED'].includes(s.status)) fail(409, `Shipment ${s.job_no} is ${s.status}`);

  const fx = fmtRate(s.exchange_rate_cust); // job currency -> USD base
  const estSell = await tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND layer='SELL' AND charge_type='ESTIMATED' AND status='WIP'`, [s.id]);
  const estCost = await tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND charge_type='ESTIMATED' AND status NOT IN ('CANCELLED','ACCRUAL_RELEASED','ACCRUED')`, [s.id]);
  const idem = (x) => `departure:${s.id}:${x}`;

  // (a) WIP for unbilled revenue
  let wipVoucher = null;
  const sellTotal = sum(estSell.map((c) => c.amount));
  if (estSell.length) {
    const lines = [];
    for (const c of estSell) {
      lines.push({ account_code: '1180', debit: c.amount, credit: '0', partner_id: s.customer_id, shipment_id: s.id, description: `WIP - ${c.description}` });
      lines.push({ account_code: c.account_code, debit: '0', credit: c.amount, partner_id: s.customer_id, shipment_id: s.id, description: `Unbilled revenue - ${c.description}` });
    }
    wipVoucher = await createPostedVoucher(tx, {
      voucher_type: 'WIP', voucher_date: date, office_id: s.office_id, currency: s.currency, fx_rate: fx,
      description: `Unbilled revenue recognition - ${s.job_no} (${code})`, source_module: 'EVENT_ENGINE', source_ref: code,
      shipment_id: s.id, partner_id: s.customer_id, created_by: user?.id, idempotency_key: idem('wip'),
    }, lines, user);
    for (const c of estSell) await tx.run(`UPDATE shipment_charges SET status='WIP' WHERE id=$1`, [c.id]);
    // keep status WIP (revenue recognised, awaiting invoice). occurred_at marks when WIP became unbilled
  }

  // (b) Cost accruals: Dr COGS / Cr Accrued Job Costs per estimated cost line
  let accrualVoucher = null;
  if (estCost.length) {
    const lines = estCost.flatMap((c) => ([
      { account_code: c.account_code, debit: c.amount, credit: '0', partner_id: c.vendor_id, shipment_id: s.id, description: `Accrual - ${c.description}` },
      { account_code: '2180', debit: '0', credit: c.amount, partner_id: c.vendor_id, shipment_id: s.id, description: `Accrued job cost - ${c.description}` },
    ]));
    accrualVoucher = await createPostedVoucher(tx, {
      voucher_type: 'ACCRUAL', voucher_date: date, office_id: s.office_id, currency: s.currency, fx_rate: fx,
      description: `Estimated buy-rate accrual - ${s.job_no} (${code})`, source_module: 'EVENT_ENGINE', source_ref: code,
      shipment_id: s.id, partner_id: s.customer_id, created_by: user?.id, idempotency_key: idem('accrual'),
    }, lines, user);
    for (const c of estCost) {
      const acc = await tx.one(
        `INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, vendor_id, account_code,
            qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, accrual_charge_id, jv_id, created_by)
         VALUES ($1,$2,$3,'COST','ACCRUED','EVENT_ENGINE',$4,$5,$6,$7,$8,$9,$9,$10,1,$11,$12,'ACCRUED',$13,$14,$15) RETURNING *`,
        [s.id, c.charge_code, c.description, code, c.vendor_id, c.account_code, c.qty, c.unit_rate, c.amount, s.currency, c.amount_base, fx, c.id, accrualVoucher.id, user?.id || null]
      );
      await tx.run(`UPDATE shipment_charges SET status='ACCRUED' WHERE id=$1`, [c.id]);
    }
  }

  await tx.run(`UPDATE shipments SET status='DEPARTED', departed_at=now(), updated_at=now() WHERE id=$1`, [s.id]);
  await recordMilestone(tx, s.id, code, user?.id, row.payload?.notes);
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,$2,$3,$4)`, [s.id, code, json({ date, wip_voucher_id: wipVoucher?.id, accrual_voucher_id: accrualVoucher?.id }), user?.id || null]);
  return { shipment_id: s.id, status: 'DEPARTED', wip_voucher_id: wipVoucher?.id || null, accrual_voucher_id: accrualVoucher?.id || null, accrued_total: fmt(sum(estCost.map((c) => c.amount))), wip_total: fmt(sellTotal) };
}

/** AP bill arrival: auto-reverse exact accrual, post actual + variance. Variance > 5% needs approval (via approval matrix). */
async function onVendorBill(tx, row, user) {
  const s = await getShipment(tx, row.shipment_id);
  const p = row.payload; // { vendor_id, bill_no, bill_date, currency, fx_rate(doc->job), lines:[{charge_code, description, amount, account_code?}] }
  const date = p.bill_date || today();
  if (!p.vendor_id) fail(422, 'vendor_id required');
  if (!p.lines?.length) fail(422, 'lines required');
  const docCcy = p.currency || s.currency;
  const docFx = p.fx_rate || '1';               // doc -> job currency
  const jobFx = fmtRate(s.exchange_rate_cust);   // job -> USD base

  // duplicate bill guard: same vendor + bill_no, or same vendor + MBL/container already billed
  const dupNo = await tx.one(`SELECT id FROM shipment_charges WHERE source_type='AI_OCR' AND source_ref=$1 AND vendor_id=$2 AND charge_type='ACTUAL'`, [p.bill_no || '', p.vendor_id]);
  if (p.bill_no && dupNo) fail(409, `DUPLICATE_BILL: bill ${p.bill_no} from this vendor already posted`);
  const identifiers = [s.mbl_no, s.awb_no, s.container_no].filter(Boolean);
  if (identifiers.length) {
    const dup = await tx.one(
      `SELECT sc.id, sc.source_ref FROM shipment_charges sc JOIN shipments sh ON sh.id=sc.shipment_id
       WHERE sc.vendor_id=$1 AND sc.charge_type='ACTUAL' AND sc.layer='COST' AND sc.id <> COALESCE($2,0)
         AND (sh.mbl_no = ANY($3::text[]) OR sh.container_no = ANY($3::text[]) OR sh.awb_no = ANY($3::text[]))
       LIMIT 1`, [p.vendor_id, null, identifiers]
    );
    if (dup) fail(409, `DUPLICATE_BILL: vendor ${p.vendor_id} is already billed on the same MBL/Container (${identifiers.join(', ')}) — anomaly guard`);
  }

  // accrued lines for this shipment (+vendor match when possible)
  const accrued = await tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND charge_type='ACCRUED' AND status='ACCRUED' ORDER BY id`, [s.id]);
  const docToJob = async (amt) => fmt(mulRate(amt, docFx));
  const toBase = (jobAmt) => fmt(mulRate(jobAmt, jobFx));

  const billLines = [];
  const logLines = [];
  let totalDoc = 0n, totalJob = 0n, varianceJob = 0n, reversedJob = 0n;
  let reversedIds = [];
  for (const l of p.lines) {
    const amountDoc = dec(l.amount);
    const amountJob = docFx === '1' ? amountDoc : mulRate(amountDoc, docFx);
    totalDoc += amountDoc; totalJob += amountJob;
    billLines.push(l);
  }

  // Build the AP bill voucher AS ACTUAL
  const apLines = [];
  const chargeMeta = [];
  let billVoucherId = null;
  for (const l of billLines) {
    const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [l.charge_code || 'OFR']);
    const account = l.account_code || cc?.cost_account || '5100';
    const amountJob = docFx === '1' ? dec(l.amount) : mulRate(dec(l.amount), docFx);
    apLines.push({ account_code: account, debit: fmt(amountJob), credit: '0', partner_id: p.vendor_id, shipment_id: s.id, description: `${l.description || cc?.description}` });
    apLines.push({ account_code: '2100', debit: '0', credit: fmt(amountJob), partner_id: p.vendor_id, shipment_id: s.id, description: `AP - ${p.bill_no || ''}` });
    chargeMeta.push({ ...l, amountJob: fmt(amountJob) });
  }
  // credit the AP control in job currency; AP open item tracked in doc currency
  const totalBase = toBase(fmt(totalJob));
  // AP bill voucher
  const billLinesFinal = apLines.map((x) => x);
  billVoucherId = (await createPostedVoucher(tx, {
    voucher_type: 'AP_BILL', voucher_date: date, office_id: s.office_id, currency: docCcy, fx_rate: fmtRate(mulRate(docFx, jobFx)),
    description: `Vendor bill ${p.bill_no || ''} - ${s.job_no}`, source_module: 'EVENT_ENGINE', source_ref: p.bill_no || null,
    shipment_id: s.id, partner_id: p.vendor_id, created_by: user?.id,
  }, billLinesFinal.map((x) => ({ ...x, debit: docFx === '1' ? x.debit : x.debit, credit: docFx === '1' ? x.credit : x.credit })), user)).id;

  // AP open item (doc currency)
  const bill = await tx.one(`SELECT * FROM journal_vouchers WHERE id=$1`, [billVoucherId]);
  const dueDate = p.due_date || addDaysLocal(date, 30);
  if (bill.status === 'POSTED') {
    const apLine = await tx.one(`SELECT * FROM journal_lines WHERE voucher_id=$1 AND account_code='2100' LIMIT 1`, [billVoucherId]);
    await tx.run(
      `INSERT INTO open_items(voucher_id, voucher_line_id, office_id, partner_id, account_code, item_type, document_no, shipment_id, currency, fx_rate, amount, due_date)
       VALUES ($1,$2,$3,$4,'2100','AP',$5,$6,$7,$8,$9,$10)`,
      [billVoucherId, apLine.id, s.office_id, p.vendor_id, p.bill_no || `AP-${billVoucherId}`, s.id, docCcy, fmt(mulRate(docFx, jobFx)), fmt(totalDoc), dueDate]
    );
  }

  // Actual charge lines
  for (const m of chargeMeta) {
    const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [m.charge_code || 'OFR']);
    const account = m.account_code || cc?.cost_account || '5100';
    const amountBase = toBase(m.amountJob);
    await tx.run(
      `INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, vendor_id, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, jv_id, created_by)
       VALUES ($1,$2,$3,'COST','ACTUAL','AI_OCR',$4,$5,$6,1,$7,$7,$8,$9,$10,$11,$12,'ACCRUED_PENDING',$13,$14)`,
      [s.id, m.charge_code || 'OFR', m.description || cc?.description, p.bill_no || null, p.vendor_id, account, m.amountJob, m.amount, docCcy, docFx, amountBase, jobFx, billVoucherId, user?.id || null]
    );
  }

  // Reverse accruals: exact mirror of accrual voucher lines tagged to this shipment
  let reversalVoucher = null;
  const accrualVouchers = await tx.val(`SELECT id FROM journal_vouchers WHERE shipment_id=$1 AND voucher_type='ACCRUAL' AND status='POSTED' ORDER BY id LIMIT 1`, [s.id]);
  if (accrualVouchers) {
    // reverse only the COST accrual voucher for this shipment
    const accV = await tx.one(`SELECT * FROM journal_vouchers WHERE shipment_id=$1 AND voucher_type='ACCRUAL' AND status='POSTED' AND reversed_by_voucher_id IS NULL ORDER BY id LIMIT 1`, [s.id]);
    const accLines = await tx.q(`SELECT * FROM journal_lines WHERE voucher_id=$1 ORDER BY line_no`, [accV.id]);
    const mirror = accLines.map((l) => ({
      account_code: l.account_code, office_id: l.office_id, description: `Reversal of accrual: ${l.description || ''}`.trim(), partner_id: l.partner_id, shipment_id: l.shipment_id,
      debit: l.credit, credit: l.debit, fx_rate: l.fx_rate,
    }));
    reversalVoucher = await createPostedVoucher(tx, {
      voucher_type: 'ACCRUAL_REVERSAL', voucher_date: date, office_id: s.office_id, currency: accV.currency, fx_rate: accV.fx_rate,
      description: `Reversal of ${accV.voucher_no} on actual vendor bill ${p.bill_no || ''}`, source_module: 'EVENT_ENGINE', source_ref: p.bill_no || null,
      shipment_id: s.id, partner_id: accV.partner_id, reverses_voucher_id: accV.id, created_by: user?.id, idempotency_key: `apbill-rev:${s.id}:${p.bill_no || ''}`,
    }, mirror, user);
    await tx.run(`UPDATE journal_vouchers SET reversed_by_voucher_id=$2 WHERE id=$1`, [accV.id, reversalVoucher.id]);
    reversedIds = accrued.map((c) => c.id);
    reversedJob = sum(accrued.map((c) => c.amount));
    await tx.run(`UPDATE shipment_charges SET status='ACCRUAL_RELEASED' WHERE id = ANY($1::int[])`, [reversedIds.length ? reversedIds : [0]]);
    // accrual-reversal ledger rows
    for (const c of accrued) {
      await tx.run(
        `INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, reverses_charge_id, jv_id, created_by)
         VALUES ($1,$2,$3,'COST','ACCRUAL_REVERSAL','EVENT_ENGINE',$4,$5,1,$6,$6,$6,$7,1,$8,$9,'ACCRUAL_RELEASED',$10,$11,$12)`,
        [s.id, c.charge_code, `Reverse accrual - ${c.description}`, p.bill_no || null, c.account_code, fmt(-dec(c.amount)), s.currency, fmt(-dec(c.amount_base)), fmtRate(s.exchange_rate_cust), c.id, reversalVoucher.id, user?.id || null]
      );
    }
  }
  // mark actuals as live
  await tx.run(`UPDATE shipment_charges SET status='ACCRUED' WHERE shipment_id=$1 AND charge_type='ACTUAL' AND status='ACCRUED_PENDING'`, [s.id]);

  varianceJob = dec(totalJob) - reversedJob;
  const variancePct = reversedJob !== 0n ? Number((varianceJob * 10000n) / (reversedJob < 0n ? -reversedJob : reversedJob)) / 100 : 0;
  const varianceFlag = Math.abs(variancePct) > 5 ? 'RATE_VARIANCE_REQUIRES_APPROVAL' : 'OK';
  const result = { ap_voucher_id: billVoucherId, ap_voucher_no: bill.voucher_no, ap_status: bill.status, reversal_voucher_id: reversalVoucher?.id || null, reversed_accrual_total: fmt(reversedJob), actual_total: fmt(totalJob), variance: fmt(varianceJob), variance_pct: variancePct, variance_flag: varianceFlag, total_base: totalBase };
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'VENDOR_BILL',$2,$3)`, [s.id, json(result), user?.id || null]);
  return result;
}

function addDaysLocal(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

async function recordMilestone(tx, shipmentId, code, userId, notes) {
  await tx.run(`INSERT INTO shipment_milestones(shipment_id, code, notes, created_by) VALUES ($1,$2,$3,$4)`, [shipmentId, code, notes || null, userId || null]);
}

const HANDLERS = {
  BOOKING: onBooked,
  VESSEL_DEPARTURE: onDeparture,
  AIR_UPLIFT: onDeparture,
  VENDOR_BILL: onVendorBill,
};

// ---------------------------------------------------------------------------------------------
// EVENT-DRIVEN BILLING: Customer AR invoice from unbilled charges + pass-through outlays + WMS
// ---------------------------------------------------------------------------------------------
export async function invoiceShipment(tx, shipmentIdOrJob, user, opts = {}) {
  const s = await getShipment(tx, shipmentIdOrJob);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const date = opts.invoice_date || today();
  const fx = fmtRate(s.exchange_rate_cust);
  const customer = await tx.one(`SELECT * FROM partners WHERE id=$1`, [s.customer_id]);
  if (customer.credit_hold) fail(403, `CREDIT_BLOCK: ${customer.name} is on credit hold`);
  const chargeIds = opts.charge_ids || null;
  // Pass-through outlays (customs duty paid on behalf, port charges, WMS/fleet costs recorded as COST ACTUAL):
  // auto-push onto the shipment as billable SELL lines so they are invoiced in one click.
  const pushIds = opts.push_outlay_ids && opts.push_outlay_ids.length ? opts.push_outlay_ids : null;
  const outlays = opts.skip_outlays ? [] : await tx.q(
    `SELECT sc.*, cc.description AS cc_desc FROM shipment_charges sc LEFT JOIN charge_codes cc ON cc.code = sc.charge_code
      WHERE sc.shipment_id=$1 AND sc.layer='COST' AND sc.charge_type='ACTUAL' AND sc.status <> 'CANCELLED'
        AND (sc.charge_code IN ('DUTY','PORT','DEM','DET','STOR','THC') OR sc.source_type IN ('WMS','FLEET','CUSTOMS'))
        AND NOT EXISTS (SELECT 1 FROM shipment_charges x WHERE x.accrual_charge_id = sc.id AND x.layer='SELL')
        ${pushIds ? 'AND sc.id = ANY($2::int[])' : ''} ORDER BY sc.id`, pushIds ? [s.id, pushIds] : [s.id]
  );
  let pushed = [];
  for (const o of outlays) {
    const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [o.charge_code]);
    const revAcct = cc?.rev_account || '4140';
    const markup = dec(opts.pass_through_markup || '0');
    const sellAmt = o.amount + mulRate(o.amount, fmt(markup));
    const desc = `${cc?.is_pass_through ? 'Pass-through: ' : ''}${o.description}`;
    const row = await tx.one(
      `INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, vendor_id, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, accrual_charge_id, created_by)
       VALUES ($1,$2,$3,'SELL',${opts.outlay_invoice_date ? `'ACTUAL'` : `'ESTIMATED'`},'PASSTHROUGH',$4,$5,$6,1,$7,$7,$7,$8,1,$9,$10,'WIP',$11,$12) RETURNING *`,
      [s.id, o.charge_code, desc, o.source_ref || o.description, o.vendor_id, revAcct, fmt(sellAmt), s.currency, fmt(mulRate(sellAmt, fx)), fx, o.id, user?.id || null]
    );
    pushed.push(row);
  }
  if (opts.only_outlays && pushed.length === 0) { /* nothing else */ }

  // Only charges that are live and unbilled: an ESTIMATED charge is billable only when explicitly requested
  // or once it is in WIP/DISPUTED (after departure/air-uplift recognition); ACTUAL charges (pass-through
  // outlays, credit notes) are always billable.
  const sell = await tx.q(
    `SELECT sc.* FROM shipment_charges sc WHERE sc.shipment_id=$1 AND sc.layer='SELL'
       AND ((sc.charge_type='ESTIMATED' AND (${chargeIds ? 'sc.id = ANY($2::int[])' : `sc.status IN ('WIP','DISPUTED')`}))
         OR (sc.charge_type='ACTUAL' AND sc.status NOT IN ('INVOICED','CANCELLED')${chargeIds ? ' AND sc.id = ANY($2::int[])' : ''}))
       ORDER BY sc.id`,
    chargeIds ? [s.id, chargeIds] : [s.id]
  );
  if (!sell.length) fail(422, `Nothing to invoice on ${s.job_no}: no unbilled sell charges`);

  // Margin guard: block negative-margin shipments prior to billing (unless manager override)
  const estimate = await getJobCosting(tx, s.id);
  if (dec(estimate.revenue_total) < dec(estimate.cost_total) && !(opts.override && ['MANAGER', 'ADMIN'].includes(user?.role))) {
    fail(422, `MARGIN_GUARD: shipment ${s.job_no} has negative margin (revenue ${estimate.revenue_total} vs cost ${estimate.cost_total}). Manager override required.`, { code: 'MARGIN_GUARD', costing: estimate });
  }

  const office = await tx.one(`SELECT * FROM offices WHERE id=$1`, [s.office_id]);
  const vatRate = dec(office.vat_rate || 0); // e.g. 0.05
  const baseSum = sum(sell.map((c) => c.amount));
  // VAT only on taxable charge codes
  let taxableSum = 0n;
  for (const c of sell) {
    const cc = await tx.one(`SELECT is_taxable FROM charge_codes WHERE code=$1`, [c.charge_code]);
    if (cc?.is_taxable !== false) taxableSum += dec(c.amount);
  }
  const vat = mulRate(taxableSum, fmt(vatRate));
  const gross = baseSum + vat;
  const lines = [];
  for (const c of sell) {
    lines.push({ account_code: '1100', debit: c.amount, credit: '0', partner_id: s.customer_id, shipment_id: s.id, description: c.description });
    lines.push({ account_code: c.account_code, debit: '0', credit: c.amount, partner_id: s.customer_id, shipment_id: s.id, description: `${c.charge_code} - ${c.description}` });
  }
  if (vat > 0n) {
    lines.push({ account_code: '1100', debit: fmt(vat), credit: '0', partner_id: s.customer_id, shipment_id: s.id, description: `VAT ${Number(vatRate) * 100}%`, tax_code: 'OUTPUT_VAT' });
    lines.push({ account_code: '2310', debit: '0', credit: fmt(vat), partner_id: s.customer_id, shipment_id: s.id, description: `Output VAT ${Number(vatRate) * 100}%`, tax_code: 'OUTPUT_VAT' });
  }
  const voucher = await createPostedVoucher(tx, {
    voucher_type: 'AR_INVOICE', voucher_date: date, office_id: s.office_id, currency: s.currency, fx_rate: fx,
    description: `Invoice ${s.job_no} - ${customer.name}`, source_module: 'EVENT_ENGINE', source_ref: s.job_no,
    shipment_id: s.id, partner_id: s.customer_id, created_by: user?.id,
    idempotency_key: opts.idempotency_key ? `inv:${s.id}:${opts.idempotency_key}` : null,
  }, lines, user, { skipApproval: !!opts.skipApproval });
  if (opts.approved_voucher_id) {
    // Manager approved the parked invoice and asked for it to be issued: post that same voucher (same number).
    const ap = await tryApproveParked(tx, opts.approved_voucher_id, user);
    if (ap.status === 'POSTED') {
      await tx.run(`UPDATE journal_vouchers SET source_ref=$2 WHERE id=$1 AND source_ref IS NULL`, [ap.id, s.job_no]);
      Object.assign(voucher, { status: ap.status, voucher_no: ap.voucher_no });
    }
  }
  if (voucher.status !== 'POSTED') {
    // Routed to the maker-checker queue: propagate the approval request to the caller so it can be approved
    // (and the invoice re-issued idempotently). No AR open item is raised for an unposted invoice.
    fail(409, `Invoice ${voucher.voucher_no} requires approval (status ${voucher.status})`, {
      code: 'APPROVAL_REQUIRED', voucher_id: voucher.id, voucher_no: voucher.voucher_no, status: voucher.status,
      shipment_id: s.id, job_no: s.job_no,
    });
  }
  const arLine = await tx.one(`SELECT * FROM journal_lines WHERE voucher_id=$1 AND account_code='1100' ORDER BY line_no LIMIT 1`, [voucher.id]);
  const dueDate = addDaysLocal(date, customer.payment_terms || 30);
  const item = await tx.one(
    `INSERT INTO open_items(voucher_id, voucher_line_id, office_id, partner_id, account_code, item_type, document_no, shipment_id, currency, fx_rate, amount, due_date)
     VALUES ($1,$2,$3,$4,'1100','AR',$5,$6,$7,$8,$9,$10) RETURNING *`,
    [voucher.id, arLine.id, s.office_id, s.customer_id, voucher.voucher_no, s.id, s.currency, fx, fmt(gross), dueDate]
  );
  await tx.run(`UPDATE shipment_charges SET status='INVOICED', invoice_id=$1 WHERE id = ANY($2::int[])`, [voucher.id, sell.map((c) => c.id)]);
  // NOTE: do not mutate voucher.source_ref after posting (POSTED vouchers are immutable); it already carries job_no.
  return { voucher_id: voucher.id, voucher_no: voucher.voucher_no, invoice_total: fmt(gross), vat: fmt(vat), subtotal: fmt(baseSum), currency: s.currency, open_item_id: item.id, due_date: dueDate };
}

/** Live job costing: Estimated vs Accrued vs Actual for Revenue & Cost + margin */
export async function getJobCosting(tx, shipmentId) {
  const s = await tx.one(`SELECT * FROM shipments WHERE id=$1`, [shipmentId]);
  const ch = await tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND status <> 'CANCELLED'`, [shipmentId]);
  const sumUsd = (rows, sign = 1) => {
    let acc = 0n;
    for (const c of rows) acc += dec(c.amount_base) * BigInt(sign);
    return acc;
  };
  // ---- Sell side (USD) ----
  const sellEst = sumUsd(ch.filter((c) => c.layer === 'SELL' && c.charge_type === 'ESTIMATED'));
  const sellAct = sumUsd(ch.filter((c) => c.layer === 'SELL' && c.charge_type === 'ACTUAL'));
  const sellBilled = sumUsd(ch.filter((c) => c.layer === 'SELL' && c.status === 'INVOICED'));
  const sellWip = sumUsd(ch.filter((c) => c.layer === 'SELL' && ['WIP', 'DISPUTED'].includes(c.status)));
  // ---- Cost side: estimate baseline is superseded per charge-code once an accrual or actual exists ----
  // Live cost = unbooked estimates (codes with no accrual/actual yet) + live accruals + actuals.
  // Released accrual rows and their reversal mirrors are bookkeeping only (status ACCRUAL_RELEASED) and are excluded.
  const costEst = sumUsd(ch.filter((c) => c.layer === 'COST' && c.charge_type === 'ESTIMATED'));
  const costAccrLive = sumUsd(ch.filter((c) => c.layer === 'COST' && c.charge_type === 'ACCRUED' && ['ACCRUED', 'ACCRUED_PENDING'].includes(c.status)));
  const costAct = sumUsd(ch.filter((c) => c.layer === 'COST' && c.charge_type === 'ACTUAL'));
  const recognisedCodes = new Set(
    ch.filter((c) => c.layer === 'COST' && ((c.charge_type === 'ACCRUED' && ['ACCRUED', 'ACCRUED_PENDING'].includes(c.status)) || c.charge_type === 'ACTUAL'))
      .map((c) => c.charge_code)
  );
  const costEstUnbooked = sumUsd(ch.filter((c) => c.layer === 'COST' && c.charge_type === 'ESTIMATED' && !recognisedCodes.has(c.charge_code)));
  const revenueForMargin = sellEst + sellAct; // contract + billable outlays recognised as revenue
  const costTotal = costEstUnbooked + costAccrLive + costAct;
  const revTotal = sellBilled + sellWip > 0n ? sellBilled + sellWip : revenueForMargin;
  const margin = revenueForMargin - costTotal;
  return {
    shipment_id: s.id, job_no: s.job_no, currency: 'USD', status: s.status,
    sell_estimated: fmt(sellEst), sell_actual: fmt(sellAct), sell_billed: fmt(sellBilled), sell_wip: fmt(sellWip), sell_live: fmt(sellBilled),
    revenue_total: fmt(revenueForMargin), revenue_recognised: fmt(revTotal),
    cost_estimated: fmt(costEst), cost_accrued: fmt(costAccrLive), cost_actual: fmt(costAct), cost_total: fmt(costTotal),
    margin: fmt(margin),
    margin_pct: revenueForMargin !== 0n ? Number((margin * 10000n) / (revenueForMargin < 0n ? -revenueForMargin : revenueForMargin)) / 100 : 0,
    unfavourable: costTotal > revenueForMargin,
  };
}
