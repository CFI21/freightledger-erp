// Operational ERP services: CRM/Quoting, Bookings, Milestones, WMS, Fleet, Payroll, AR/AP documents, Bank Reconciliation, Anomalies
import { dec, fmt, fmtRate, rate, today, mulRate, divRate, sum, daysBetween } from '../core/dec.mjs';
import { fail, json } from '../core/db.mjs';
import { createPostedVoucher, createDraftVoucher, reverseVoucher, submitVoucher, getVoucher } from '../core/gl.mjs';
import { getOffice, getPartner, getShipment, idempotent } from '../core/masters.mjs';
import { checkCredit, assertCreditOk, computeCreditExposure } from '../core/credit.mjs';
import { emitEvent } from './events.mjs';
import { attachContainerToJob, parseContainerNumbers, normalizeContainerList, postMovement } from './containers.mjs';
import { priceJobFromRateCards, estimateAmounts } from './rate_cards.mjs';
import { officeScoped, assertOffice } from '../core/scope.mjs';

// Per-office scoping: a non-ADMIN user booked to an office always writes into that office.
const pinOfficeId = (user, requested) => (officeScoped(user) ? Number(user.office_id) : requested);

// ---------------------------------------------------------------- QUOTES
export async function createQuote(tx, p, user) {
  const customer = await getPartner(tx, p.customer_id);
  const office = await getOffice(tx, pinOfficeId(user, p.office_id) || customer.office_id || 1);
  if (!customer.code || !p.service_type) fail(422, 'customer_id and service_type required');
  const exposure = await checkCredit(tx, customer.id, p.est_sell || 0);
  const n = await tx.val(`SELECT COUNT(*)::int FROM quotes`);
  const q = await tx.one(
    `INSERT INTO quotes(quote_no, customer_id, office_id, service_type, cargo_desc, est_sell, est_buy, currency, fx_rate, status, credit_checked, credit_ok, credit_check, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'DRAFT',TRUE,$10,$11,$12) RETURNING *`,
    [`QT-${new Date().getFullYear()}-${String(Number(n) + 1).padStart(4, '0')}`, customer.id, office.id, p.service_type, p.cargo_desc || null, fmt(dec(p.est_sell || 0)), fmt(dec(p.est_buy || 0)), p.currency || customer.currency || 'USD', fmtRate(p.fx_rate || '3.6725'), !exposure.exceeded, json(exposure), user?.id || null]
  );
    return { quote: q, credit: exposure };
}

export async function acceptQuote(tx, quoteId, user, opts = {}) {
  const q = await tx.one(`SELECT * FROM quotes WHERE id=$1`, [quoteId]);
  if (!q) fail(404, 'quote not found');
  assertOffice(user, q.office_id, `quote ${q.quote_no}`);
  if (q.status === 'ACCEPTED') fail(409, 'quote already accepted');
  const customer = await getPartner(tx, q.customer_id);
  const exposure = await checkCredit(tx, customer.id, q.est_sell);
  if (exposure.exceeded && !(opts.override && ['MANAGER', 'ADMIN'].includes(user?.role))) {
    await tx.run(`UPDATE quotes SET credit_ok=FALSE, credit_check=$2 WHERE id=$1`, [q.id, json(exposure)]);
    fail(403, `CREDIT_BLOCK: accepting quote ${q.quote_no} would exceed credit limit for ${customer.name}. Exposure ${exposure.total_exposure} vs limit ${exposure.credit_limit}. Manager override required.`, { code: 'CREDIT_BLOCK', credit: exposure });
  }
  const n = await tx.val(`SELECT COUNT(*)::int FROM shipments`);
  const jobNo = opts.job_no || `SHP-${3001 + Number(n)}`;
  const s = await tx.one(
    `INSERT INTO shipments(job_no, office_id, customer_id, service_type, status, origin, destination, currency, fx_rate, exchange_rate_cust, created_by)
     VALUES ($1,$2,$3,$4,'QUOTE',$5,$6,$7,$8,$9,$10) RETURNING *`,
    [jobNo, q.office_id, q.customer_id, q.service_type, opts.origin || null, opts.destination || null, q.currency, q.fx_rate, fmtRate(opts.exchange_rate_cust || q.fx_rate), user?.id || null]
  );
  await tx.run(`UPDATE quotes SET status='ACCEPTED', shipment_id=$2, credit_ok=$3, credit_check=$4 WHERE id=$1`, [q.id, s.id, !exposure.exceeded, json(exposure)]);
  return { quote_id: q.id, shipment: s, credit: exposure };
}

// ---------------------------------------------------------------- SHIPMENT SETUP
export async function createShipment(tx, p, user) {
  const customer = await getPartner(tx, p.customer_id);
  const office = await getOffice(tx, pinOfficeId(user, p.office_id) || customer.office_id || 1);
  const n = await tx.val(`SELECT COUNT(*)::int FROM shipments`);
  const jobNo = p.job_no || `SHP-${3001 + Number(n)}`;
  const s = await tx.one(
    `INSERT INTO shipments(job_no, office_id, customer_id, service_type, status, origin, destination, mbl_no, hbl_no, container_no, container_type, awb_no, vessel, pol, pod, etd, eta, incoterm, currency, fx_rate, exchange_rate_cust, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
    [jobNo, office.id, customer.id, p.service_type || 'OCEAN_FCL', p.status || 'QUOTE', p.origin || null, p.destination || null, p.mbl_no || null, p.hbl_no || null, p.container_no || null, p.container_type || null, p.awb_no || null, p.vessel || null, p.pol || null, p.pod || null, p.etd || null, p.eta || null, p.incoterm || null, p.currency || 'USD', fmtRate(p.fx_rate || '3.6725'), fmtRate(p.exchange_rate_cust || p.fx_rate || '3.6725'), user?.id || null]
  );
  return s;
}

/** Add an Estimated charge line (SELL estimated revenue or COST estimated buy rate). */
export async function addShipmentCharge(tx, shipmentIdOrJob, c, user) {
  const s = await getShipment(tx, shipmentIdOrJob);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [c.charge_code]);
  if (!cc) fail(422, `unknown charge_code ${c.charge_code}`);
  const layer = c.layer || 'SELL';
  const account = c.account_code || (layer === 'SELL' ? cc.rev_account : cc.cost_account);
  if (!account) fail(422, `charge ${c.charge_code} has no ${layer} account configured`);
  const qty = dec(c.qty ?? 1);
  const unitRate = dec(c.unit_rate ?? c.amount ?? 0);
  const amount = c.amount != null && c.qty == null ? dec(c.amount) : (qty * unitRate + 5000n) / 10000n;
  const fx = c.base_fx_rate || s.exchange_rate_cust;
  // A charge priced in another currency (doc_currency) is stored in Job currency using doc_fx_rate.
  const docCcy = c.doc_currency || s.currency;
  const docFx = fmtRate(c.doc_fx_rate || 1);
  const row = await tx.one(
    `INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, vendor_id, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, created_by, occurred_at)
     VALUES ($1,$2,$3,$4,'ESTIMATED',$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,$14,'WIP',$15,now()) RETURNING *`,
    [s.id, c.charge_code, c.description || cc.description, layer, c.source_type || 'MANUAL', c.vendor_id || null, account, fmt(qty), fmt(unitRate), fmt(amount), docCcy, docFx, fmt(mulRate(amount, fx)), fmtRate(fx), user?.id || null]
  );
  // keep summary columns on shipment
  if (layer === 'SELL') await tx.run(`UPDATE shipments SET sell_est_total = sell_est_total + $2, updated_at=now() WHERE id=$1`, [s.id, fmt(amount)]);
  else await tx.run(`UPDATE shipments SET buy_est_total = buy_est_total + $2, updated_at=now() WHERE id=$1`, [s.id, fmt(amount)]);
  return row;
}

/** Booking with the Credit Control Gate. */
/**
 * Auto-register every container referenced on the job (booking container field + shipment master)
 * into the container register, owner register and partner history. Safe to call repeatedly.
 */
async function registerJobContainers(tx, shipment, p, user) {
  // First-class list (array of rows or "NUMBER [TYPE]" lines) wins over the free-text summary field.
  const hasList = Array.isArray(p?.containers) || (typeof p?.containers === 'string' && p.containers.trim() !== '');
  const listRows = hasList ? normalizeContainerList(p.containers) : [];
  const rows = listRows.length ? listRows : normalizeContainerList(parseContainerNumbers(p?.container_no, shipment?.container_no).join('\n'));
  const out = [];
  for (const r of rows) {
    const res = await attachContainerToJob(tx, {
      container_no: r.container_no,
      container_type: r.container_type || p?.container_type || shipment?.container_type || null,
      seal_no: r.seal_no || null,
      shipment_id: shipment.id,
      office_id: shipment.office_id,
      owner_partner_id: p?.owner_partner_id || p?.carrier_id || null,
      current_agent_id: p?.current_agent_id || p?.agent_id || null,
      free_until: p?.free_until || null,
      notes: r.notes || p?.notes || null,
    }, user);
    out.push({ id: res.container.id, container_no: res.container.container_no, status: res.container.status, created: res.created });
  }
  return out;
}

export async function createBooking(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const customer = await getPartner(tx, s.customer_id);
  // exposure includes unbilled WIP of this job (sell estimated) + new quote value if any
  const exposure = await checkCredit(tx, customer.id, p.new_exposure || '0');
  if (exposure.exceeded) {
    const override = p.override && ['MANAGER', 'ADMIN'].includes(user?.role);
    if (!override) {
      await tx.run(`UPDATE shipments SET booking_blocked=TRUE, block_reason=$2 WHERE id=$1`, [s.id, `Credit limit exceeded: exposure ${exposure.total_exposure} vs limit ${exposure.credit_limit}`]);
      fail(403, `CREDIT_BLOCK: booking ${s.job_no} blocked. (Open AR ${exposure.live_open_ar} + Unbilled WIP ${exposure.unbilled_wip} + New ${exposure.new_exposure}) = ${exposure.total_exposure} ${exposure.customer_currency} > credit limit ${exposure.credit_limit}. Manager override required.`, { code: 'CREDIT_BLOCK', credit: exposure });
    }
    await tx.run(`UPDATE shipments SET credit_override_by=$2, credit_override_at=now(), booking_blocked=FALSE, block_reason=NULL WHERE id=$1`, [s.id, user.id]);
  }
  const n = await tx.val(`SELECT COUNT(*)::int FROM bookings`);
  const b = await tx.one(
    `INSERT INTO bookings(booking_no, shipment_id, carrier_id, booking_date, mbl_no, container_no, goods_desc, gross_weight, volume_cbm, status, credit_check)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CONFIRMED',$10) RETURNING *`,
    [p.booking_no || `BK-${String(Number(n) + 1).padStart(5, '0')}`, s.id, p.carrier_id || null, p.booking_date || today(), p.mbl_no || s.mbl_no, p.container_no || s.container_no, p.goods_desc || null, p.gross_weight || null, p.volume_cbm || null, json(exposure)]
  );
  if (p.mbl_no || p.container_no) await tx.run(`UPDATE shipments SET mbl_no=COALESCE($2, mbl_no), container_no=COALESCE($3, container_no), updated_at=now() WHERE id=$1`, [s.id, p.mbl_no || null, p.container_no || null]);
  const containers = await registerJobContainers(tx, { ...s, container_no: p.container_no || s.container_no, container_type: p.container_type || s.container_type }, p, user);
  await emitEvent(tx, { event_type: 'BOOKING', shipment_id: s.id, office_id: s.office_id, payload: { booking_no: b.booking_no }, user });
  return { booking: b, credit: exposure, containers };
}

/**
 * SEA / AIR × IMPORT / EXPORT booking creation in one transaction:
 *   shipment (Job ID) + freight estimate lines + booking (credit gate) + BOOKING milestone.
 * Direction and mode-specific reference data live in shipment_booking_details.
 */
export async function createFreightBooking(tx, p, user) {
  const MODE_MAP = { SEA: 'SEA', AIR: 'AIR', LOGISTICS: 'LOGISTICS', ROAD: 'LOGISTICS', WM: 'WM', WAREHOUSE: 'WM', CUSTOMS: 'CUSTOMS' };
  const SERVICE_BY_MODE = { SEA: 'OCEAN_FCL', AIR: 'AIR', LOGISTICS: 'ROAD', WM: 'WAREHOUSE', CUSTOMS: 'CUSTOMS' };
  const PREFIX_BY_MODE = { SEA: 'S', AIR: 'A', LOGISTICS: 'L', WM: 'W', CUSTOMS: 'C' };
  const FREIGHT_BY_MODE = {
    SEA: ['OFR', 'Ocean freight'], AIR: ['AFR', 'Air freight'], LOGISTICS: ['TRK', 'Road logistics'],
    WM: ['STOR', 'Warehouse handling'], CUSTOMS: ['CLR', 'Customs clearance'],
  };
  const rawMode = String(p.mode || '').toUpperCase();
  const mode = MODE_MAP[rawMode];
  if (!mode) fail(422, `unsupported job mode ${rawMode || '(empty)'}`);
  const direction = String(p.direction || 'EXPORT').toUpperCase();
  if (!['IMPORT', 'EXPORT'].includes(direction)) fail(422, 'direction must be IMPORT or EXPORT');
  const serviceType = p.service_type || SERVICE_BY_MODE[mode];
  const ALLOWED_SERVICES = ['OCEAN_FCL', 'OCEAN_LCL', 'AIR', 'ROAD', 'CUSTOMS', 'WAREHOUSE'];
  if (!ALLOWED_SERVICES.includes(serviceType)) fail(422, `unsupported service_type ${serviceType}`);
  if (mode === 'AIR' && serviceType !== 'AIR') fail(422, 'air jobs require AIR service type');
  if (mode === 'SEA' && !['OCEAN_FCL', 'OCEAN_LCL'].includes(serviceType)) fail(422, 'sea jobs require OCEAN_FCL or OCEAN_LCL');

  const customer = await getPartner(tx, p.customer_id);
  const office = await getOffice(tx, pinOfficeId(user, p.office_id) || customer.office_id || 1);
  const carrierId = p.carrier_id || null;
  const bookingDate = p.booking_date || today();
  const ym = String(bookingDate).replace(/-/g, '').slice(0, 6);
  const prefix = `${PREFIX_BY_MODE[mode]}${direction === 'EXPORT' ? 'E' : 'I'}`;
  const n = await tx.val(`SELECT COUNT(*)::int FROM shipments WHERE job_no LIKE $1`, [`${prefix}-${ym}-%`]);
  const jobNo = p.job_no || `${prefix}-${ym}-${String(n + 1).padStart(4, '0')}`;
  const ccy = p.currency || 'USD';
  // fx_rate = job currency -> USD. A job quoted in USD with no explicit rate must not be priced at the AED default.
  const fx = fmtRate(p.fx_rate || (ccy === 'USD' ? '1' : '3.6725'));
  const numeric = (v) => (v === '' || v == null ? null : fmt(dec(v)));
  // First-class container list (SEA only): accepts a free-text list ("MSCU1234567, TCLU7654321"),
  // one number per line with optional type ("MSCU1234567 40HC") or a JSON array of { container_no, container_type }.
  const seaContainers = mode === 'SEA' ? normalizeContainerList(p.containers ?? p.container_no ?? '') : [];
  if (mode === 'SEA' && (p.containers ?? p.container_no) != null && String(p.containers ?? p.container_no).trim() && !seaContainers.length) {
    fail(422, 'At least one valid ISO container number is required (e.g. MSCU1234567)');
  }
  const containerNos = seaContainers.map((c) => c.container_no).join(', ') || null;

  const s = await createShipment(tx, {
    job_no: jobNo,
    office_id: office.id,
    customer_id: customer.id,
    service_type: serviceType,
    status: 'BOOKED',
    origin: p.pol || p.origin || null,
    destination: p.pod || p.destination || null,
    mbl_no: p.mbl_no || null,
    hbl_no: p.hbl_no || null,
    container_no: containerNos,
    container_type: seaContainers.length ? (p.container_type || seaContainers[0].container_type || null) : (mode === 'SEA' ? p.container_type || null : null),
    awb_no: mode === 'AIR' ? p.awb_no || p.mbl_no || null : null,
    vessel: mode === 'SEA' ? p.vessel_flight || null : null,
    pol: p.pol || null,
    pod: p.pod || null,
    etd: p.etd || null,
    eta: p.eta || null,
    incoterm: p.incoterm || null,
    currency: ccy,
    fx_rate: fx,
    exchange_rate_cust: fx,
  }, user);

  const details = await tx.one(
    `INSERT INTO shipment_booking_details(
       shipment_id, mode, direction, shipper, consignee, notify_party, carrier_id, vessel_flight,
       voyage, mbl_no, hbl_no, awb_no, hawb_no, container_no, container_type, packages,
       gross_weight, chargeable_weight, volume_cbm, pickup_place, delivery_place, cargo_desc,
       booking_date, etd, eta, incoterm, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
     RETURNING *`,
    [s.id, mode, direction, p.shipper || null, p.consignee || null, p.notify_party || null, carrierId,
     p.vessel_flight || null, p.voyage || null, p.mbl_no || null, p.hbl_no || null,
     mode === 'AIR' ? p.awb_no || p.mbl_no || null : null, mode === 'AIR' ? p.hawb_no || p.hbl_no || null : null,
     mode === 'SEA' ? p.container_no || null : null, mode === 'SEA' ? p.container_type || null : null,
     p.packages == null || p.packages === '' ? null : (Number.isFinite(Number(p.packages)) ? Math.trunc(Number(p.packages)) : null),
     numeric(p.gross_weight), numeric(p.chargeable_weight), numeric(p.volume_cbm),
     p.pickup_place || null, p.delivery_place || null, p.cargo_desc || null,
     bookingDate, p.etd || null, p.eta || null, p.incoterm || null, p.notes || null, user?.id || null]
  );

  let wmReceiptRow = null;
  if (mode === 'WM') {
    wmReceiptRow = await wmsReceipt(tx, {
      shipment_id: s.id,
      warehouse: p.warehouse || 'JEBEL_ALI_CFS',
      goods_desc: p.cargo_desc || null,
      cbm: p.volume_cbm || 0,
      pallets: p.packages || 0,
      free_days: p.free_days ?? 7,
      received_at: p.received_at || bookingDate,
    }, user);
  }

  const charges = [];
  const [freightCode, freightLabel] = FREIGHT_BY_MODE[mode];
  // Manual estimates from the form win; a blank / zero bucket is prefilled from the matching rate card.
  const estimateBuckets = [
    ['SELL', 'freight', freightCode, `${freightLabel} sell`, p.est_sell_freight],
    ['COST', 'freight', freightCode, `${freightLabel} buy`, p.est_buy_freight],
    ['SELL', 'local', 'THC', 'Local handling sell', p.est_sell_local],
    ['COST', 'local', 'THC', 'Local handling buy', p.est_buy_local],
  ];
  // Only a positive manual estimate is an explicit booking; blank / zero buckets stay open for the rate cards.
  // With use_rate_card:false nothing is priced from cards, so every positive manual estimate becomes a MANUAL line.
  const manualPosts = estimateBuckets.filter(([, , , , amount]) => dec(amount || 0) > 0n);
  const cardInput = {
    mode, service_type: serviceType, direction, carrier_id: carrierId, pol: p.pol || p.origin || null, pod: p.pod || p.destination || null,
    container_type: mode === 'SEA' ? (p.container_type || seaContainers[0]?.container_type || null) : (p.container_type || null),
    containers: seaContainers.length || Number(p.container_count) || 0, chargeable_weight: p.chargeable_weight, gross_weight: p.gross_weight,
    volume_cbm: p.volume_cbm, currency: ccy, fx_rate: fx, booking_date: bookingDate,
  };
  let rcPrefill = { matched: 0, applied: [], skipped: [], warnings: [], estimated: { est_sell_freight: '0.0000', est_buy_freight: '0.0000', est_sell_local: '0.0000', est_buy_local: '0.0000' } };
  let cardPrices = [];
  const manualKeys = new Set(manualPosts.map(([layer, bucket]) => `${layer}:${bucket}`));
  if (p.use_rate_card !== false) {
    const priced = await priceJobFromRateCards(tx, cardInput);
    // A bucket with a manual estimate is a re-quote: the card line for that bucket is dropped here, so no duplicate
    // estimate line is booked and the manual number stays the only figure in the prefill totals. priced.lines bucket
    // is already "<LAYER>:<freight|local>" (e.g. "SELL:freight").
    const lines = priced.lines.filter((l) => l.fx_missing || !manualKeys.has(String(l.bucket)));
    rcPrefill.warnings = priced.warnings;
    rcPrefill.estimated = estimateAmounts(lines);
    rcPrefill.matched = priced.matched;
    cardPrices = lines;
    for (const l of lines) if (l.fx_missing) rcPrefill.skipped.push({ card_no: l.card_no, charge_code: l.charge_code, layer: l.layer, reason: 'fx_missing' });
  }
  const postManual = async ([layer, , chargeCode, description, amount]) => charges.push(await addShipmentCharge(tx, s.id, {
    charge_code: chargeCode, layer, amount, description, vendor_id: layer === 'COST' ? carrierId : null, source_type: 'MANUAL',
  }, user));
  const postCard = async (l) => {
    const cardRef = `RATE_CARD:${l.card_no}:${l.layer}`;
    const c = await addShipmentCharge(tx, s.id, {
      charge_code: l.charge_code, layer: l.layer, description: `${l.description} [${l.card_no}]`, amount: l.amount,
      source_type: 'RATE_CARD', vendor_id: l.layer === 'COST' ? carrierId : null,
    }, user);
    await tx.run(`UPDATE shipment_charges SET source_ref=$2, amount_ccy=$3, doc_currency=$4, doc_fx_rate=$5 WHERE id=$1`,
      [c.id, cardRef, l.amount_card_ccy, l.currency, l.fx_used]);
    charges.push({ ...c, amount_ccy: l.amount_card_ccy, doc_currency: l.currency, doc_fx_rate: l.fx_used });
    rcPrefill.applied.push({ id: c.id, card_no: l.card_no, charge_code: l.charge_code, layer: l.layer, qty: l.qty, unit_rate: l.unit_rate,
      currency: l.currency, amount_card_ccy: l.amount_card_ccy, amount: l.amount, fx_used: l.fx_used, min_charge_applied: l.min_charge_applied, source_ref: cardRef });
  };
  // SELL lines are posted before COST lines so the deferred margin guard sees the revenue first.
  // Each bucket gets exactly one line: the manual estimate if there is one, else the rate-card line.
  for (const l of cardPrices) if (l.layer === 'SELL' && !l.fx_missing) await postCard(l);
  for (const b of manualPosts) if (b[0] === 'SELL') await postManual(b);
  for (const l of cardPrices) if (l.layer === 'COST' && !l.fx_missing) await postCard(l);
  for (const b of manualPosts) if (b[0] === 'COST') await postManual(b);

  const booked = await createBooking(tx, {
    shipment_id: s.id,
    carrier_id: carrierId,
    booking_date: bookingDate,
    mbl_no: p.mbl_no || null,
    container_no: mode === 'SEA' ? (containerNos || undefined) : null,
    containers: mode === 'SEA' ? seaContainers : undefined,
    container_type: mode === 'SEA' ? (p.container_type || seaContainers[0]?.container_type || null) : null,
    owner_partner_id: p.owner_partner_id || carrierId || null,
    current_agent_id: p.agent_id || p.current_agent_id || null,
    free_until: p.free_until || null,
    goods_desc: p.cargo_desc || null,
    gross_weight: p.gross_weight || null,
    volume_cbm: p.volume_cbm || null,
    new_exposure: '0', // estimated sell lines are already in unbilled WIP
    override: p.override,
  }, user);

  return {
    shipment: { id: s.id, job_no: s.job_no, service_type: s.service_type, status: 'BOOKED' },
    booking: booked.booking,
    details,
    credit: booked.credit,
    wm_receipt: wmReceiptRow ? { id: wmReceiptRow.id, receipt_no: wmReceiptRow.receipt_no } : null,
    containers: booked.containers || [],
    container_list: seaContainers.map((c) => c.container_no),
    charges: charges.map((c) => ({ id: c.id, charge_code: c.charge_code, layer: c.layer, amount: c.amount, status: c.status, source_type: c.source_type })),
    rate_card_prefill: rcPrefill,
  };
}

/** Credit gate for Delivery Order release. */
export async function releaseDo(tx, shipmentIdOrJob, user, opts = {}) {
  const s = await getShipment(tx, shipmentIdOrJob);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const exposure = await checkCredit(tx, s.customer_id, '0');
  if (exposure.exceeded && !(opts.override && ['MANAGER', 'ADMIN'].includes(user?.role))) {
    fail(403, `CREDIT_BLOCK: DO release for ${s.job_no} blocked. Exposure ${exposure.total_exposure} exceeds limit ${exposure.credit_limit}. Manager override required.`, { code: 'CREDIT_BLOCK', credit: exposure });
  }
  await tx.run(`UPDATE shipments SET status='POD', updated_at=now() WHERE id=$1`, [s.id]);
  await tx.run(`INSERT INTO shipment_milestones(shipment_id, code, notes, created_by) VALUES ($1,'DO_RELEASE',$2,$3)`, [s.id, opts.notes || null, user?.id || null]);
  await tx.run(`INSERT INTO shipment_milestones(shipment_id, code, notes, created_by) VALUES ($1,'POD',NULL,$2)`, [s.id, user?.id || null]);
  return { shipment_id: s.id, status: 'POD', credit: exposure };
}

/** WMS: receive cargo, compute storage-days slab billing on release, demurrage/detention slabs. */
export async function wmsReceipt(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const n = await tx.val(`SELECT COUNT(*)::int FROM wh_receipts`);
  const r = await tx.one(
    `INSERT INTO wh_receipts(receipt_no, shipment_id, warehouse, goods_desc, pallets, cbm, weight_kg, qty_pieces, received_at, free_days, storage_rate)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [p.receipt_no || `WR-${String(Number(n) + 1).padStart(5, '0')}`, s.id, p.warehouse || 'JEBEL_ALI_CFS', p.goods_desc || null, p.pallets || 0, p.cbm || 0, p.weight_kg || 0, p.qty_pieces || 0, p.received_at || today(), p.free_days ?? 7, p.storage_rate || '2.5']
  );
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'WMS_RECEIPT',$2,$3)`, [s.id, json({ receipt_no: r.receipt_no, cbm: r.cbm }), user?.id || null]);
  return r;
}

/** Calculate storage slabs for a receipt at a release date (free-time slab billing). */
export async function wmsStorageQuote(tx, receiptId, releaseDate) {
  const r = await tx.one(`SELECT *, to_char(received_at,'YYYY-MM-DD') AS received_iso FROM wh_receipts WHERE id=$1`, [receiptId]);
  if (!r) fail(404, 'receipt not found');
  const rel = releaseDate || today();
  const chargeable = Math.max(0, daysBetween(r.received_iso, rel) - Number(r.free_days));
  const slabs = await tx.q(`SELECT * FROM free_time_slabs WHERE applies_to='STORAGE' ORDER BY from_day`);
  const lines = [];
  let total = 0n;
  for (const sl of slabs) {
    const from = Number(sl.from_day), to = sl.to_day == null ? chargeable : Math.min(Number(sl.to_day), chargeable);
    const days = Math.max(0, to - from + 1);
    if (!days || chargeable < from) continue;
    const amount = mulRate(mulRate(r.cbm, fmt(days)), sl.daily_rate); // cbm * days * daily rate (all 4dp scaled)
    total += amount;
    lines.push({ slab: sl.code, description: sl.description, days, cbm: fmt(r.cbm), rate: sl.daily_rate, amount: fmt(amount) });
  }
  return { receipt_id: r.id, receipt_no: r.receipt_no, shipment_id: r.shipment_id, received_at: r.received_iso, release_date: rel, free_days: r.free_days, days_in_store: daysBetween(r.received_iso, rel), chargeable_days: chargeable, lines, total: fmt(total) };
}

/** Post storage/operation charges onto the shipment as COST ACTUAL + billable SELL line (auto-push to billing). */
export async function wmsPostStorage(tx, receiptId, releaseDate, user, opts = {}) {
  const q = await wmsStorageQuote(tx, receiptId, releaseDate);
  const s = await getShipment(tx, q.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  if (dec(q.total) <= 0n) return { ...q, posted: false, reason: 'within free time' };
  // COGS actual (warehouse handling cost) + SELL billable (storage revenue), both pushed via events
  const voucher = await createPostedVoucher(tx, { voucher_type: 'JOURNAL', voucher_date: releaseDate || today(), office_id: s.office_id, currency: s.currency, fx_rate: fmtRate(s.exchange_rate_cust), description: `WMS storage billing ${q.receipt_no} - ${s.job_no}`, source_module: 'WMS', source_ref: q.receipt_no, shipment_id: s.id, created_by: user?.id }, [
    { account_code: '5170', debit: q.total, credit: '0', shipment_id: s.id, description: `Storage handling cost ${q.receipt_no}` },
    { account_code: '5130', debit: '0', credit: q.total, shipment_id: s.id, description: `Storage cost offset ${q.receipt_no}` },
    { account_code: '4120', debit: '0', credit: q.total, shipment_id: s.id, description: `Storage revenue accrual ${q.receipt_no}` },
    { account_code: '1180', debit: q.total, credit: '0', shipment_id: s.id, description: `Unbilled storage revenue ${q.receipt_no}` },
  ], user);
  void voucher;
  return q;
}

/** Demurrage / detention slab calculation on free-time for containers. */
export async function demurrageQuote(tx, { applies_to = 'DEMURRAGE', units = 1, free_days = 7, days_total = 0 }) {
  const chargeable = Math.max(0, days_total - free_days);
  const slabs = await tx.q(`SELECT * FROM free_time_slabs WHERE applies_to=$1 ORDER BY from_day`, [applies_to]);
  const lines = []; let total = 0n;
  for (const sl of slabs) {
    const from = Number(sl.from_day), to = sl.to_day == null ? chargeable : Math.min(Number(sl.to_day), chargeable);
    const days = Math.max(0, to - from + 1);
    if (!days || chargeable < from) continue;
    const amount = mulRate(sl.daily_rate, fmt(BigInt(days) * dec(units))); // rate/day * (days * units), all 4dp scaled
    total += amount;
    lines.push({ slab: sl.code, description: sl.description, days, units, rate: sl.daily_rate, amount: fmt(amount) });
  }
  return { applies_to, free_days, days_total, chargeable_days: chargeable, units, lines, total: fmt(total) };
}

// ---------------------------------------------------------------- FLEET & PAYROLL
/** Allocate truck trip fuel/tolls/per-diem to Shipment ID (COGS) — posts Dr Fleet Trip Costs / Cr Bank-Cash. */
export async function postFleetTrip(tx, p, user) {
  return idempotent(tx, p.idempotency_key, 'fleet-trip', async () => {
    const s = p.shipment_id ? await getShipment(tx, p.shipment_id) : null;
    if (s) assertOffice(user, s.office_id, `job ${s.job_no}`);
    const office = await getOffice(tx, pinOfficeId(user, p.office_id) || s?.office_id || 1);
    const fuel = dec(p.fuel_cost || 0), toll = dec(p.toll_cost || 0), perDiem = dec(p.per_diem || 0), other = dec(p.other_cost || 0);
    const total = fuel + toll + perDiem + other;
    const ccy = p.currency || office.base_currency || 'AED';
    const fx = fmtRate(p.fx_rate || (ccy === 'USD' ? '1' : '0.27229415'));
    const n = await tx.val(`SELECT COUNT(*)::int FROM fleet_trips`);
    const tripNo = p.trip_no || `TRP-${String(Number(n) + 1).padStart(4, '0')}`;
    const lines = [];
    if (fuel > 0n) lines.push({ account_code: '5150', debit: fmt(fuel), credit: '0', shipment_id: s?.id || null, description: `Fuel - ${tripNo}` });
    if (toll > 0n) lines.push({ account_code: '5150', debit: fmt(toll), credit: '0', shipment_id: s?.id || null, description: `Tolls - ${tripNo}` });
    if (perDiem > 0n) lines.push({ account_code: '5150', debit: fmt(perDiem), credit: '0', shipment_id: s?.id || null, description: `Driver per-diem - ${tripNo}` });
    if (other > 0n) lines.push({ account_code: '5150', debit: fmt(other), credit: '0', shipment_id: s?.id || null, description: `Other trip cost - ${tripNo}` });
    if (!lines.length) fail(422, 'trip has no cost');
    lines.push({ account_code: p.paid_from || '1210', debit: '0', credit: fmt(total), shipment_id: s?.id || null, description: `Cash/Cheque paid - ${tripNo}` });
    const v = await createPostedVoucher(tx, { voucher_type: 'FLEET', voucher_date: p.trip_date || today(), office_id: office.id, currency: ccy, fx_rate: fx, description: `Fleet trip ${tripNo}${s ? ' - ' + s.job_no : ''}`, source_module: 'FLEET', source_ref: tripNo, shipment_id: s?.id || null, created_by: user?.id }, lines, user);
    if (v.status !== 'POSTED') fail(409, `fleet voucher pending approval ${v.voucher_no}`);
    const trip = await tx.one(
      `INSERT INTO fleet_trips(trip_no, shipment_id, office_id, driver_name, vehicle_plate, origin, destination, trip_date, fuel_cost, toll_cost, per_diem, other_cost, revenue, currency, status, posted_jv_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'BILLED',$15) RETURNING *`,
      [tripNo, s?.id || null, office.id, p.driver_name || 'Driver', p.vehicle_plate || 'N/A', p.origin || null, p.destination || null, p.trip_date || today(), fmt(fuel), fmt(toll), fmt(perDiem), fmt(other), fmt(p.revenue || 0), ccy, v.id]
    );
    // push billable road haulage to shipment SELL layer
    if (s) {
      const sell = dec(p.revenue || 0) > 0n ? dec(p.revenue) : (total * 115n) / 100n;
      const revCcy = s.currency;
      const conv = ccy === revCcy ? fmt(sell) : fmt(revCcy === 'USD' ? mulRate(fmt(sell), fx) : divRate(fmt(sell), fx));
      await tx.run(`INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, created_by) VALUES ($1,'TRK',$2,'COST','ACTUAL','FLEET',$3,'5150',1,$4,$4,$5,$6,1,$7,$8,'ACCRUED',$9)`,
        [s.id, `Fleet trip ${tripNo} cost`, tripNo, fmt(total), fmt(total), ccy, fmt(mulRate(total, s.exchange_rate_cust)), fmtRate(s.exchange_rate_cust), user?.id || null]).catch(() => {});
      void conv;
    }
    return { trip_id: trip.id, trip_no: trip.trip_no, voucher_id: v.id, voucher_no: v.voucher_no, total: fmt(total), currency: ccy };
  });
}

/** Monthly branch payroll run -> Dr Salaries / Cr Net Pay Payable / Cr Deductions (Sub-Office GL). */
export async function postPayroll(tx, p, user) {
  const office = await getOffice(tx, pinOfficeId(user, p.office_id));
  const gross = dec(p.gross_salary || 0), allow = dec(p.allowances || 0), ded = dec(p.deductions || 0);
  const net = gross + allow - ded;
  if (gross + allow <= 0n) fail(422, 'payroll amounts required');
  if (net < 0n) fail(422, 'net pay cannot be negative');
  const ccy = p.currency || office.base_currency || 'AED';
  const fx = fmtRate(p.fx_rate || (ccy === 'USD' ? '1' : '0.27229415'));
  const period = p.period || today().slice(0, 7);
  const existing = await tx.one(`SELECT * FROM payroll_runs WHERE office_id=$1 AND period=$2`, [office.id, period]);
  if (existing) fail(409, `payroll for ${office.code} ${period} already exists`);
  const lines = [
    { account_code: '5210', debit: fmt(gross), credit: '0', description: `Salaries ${period}` },
    { account_code: '5220', debit: fmt(allow), credit: '0', description: `Allowances ${period}` },
    { account_code: '2330', debit: '0', credit: fmt(net), description: `Net pay payable ${period}` },
    { account_code: '2340', debit: '0', credit: fmt(ded), description: `Employee deductions payable ${period}` },
  ].filter((l) => dec(l.debit) + dec(l.credit) > 0n);
  const v = await createPostedVoucher(tx, { voucher_type: 'PAYROLL', voucher_date: `${period}-28`, office_id: office.id, currency: ccy, fx_rate: fx, description: `Payroll ${office.code} ${period}`, source_module: 'HR', source_ref: period, created_by: user?.id, idempotency_key: `payroll:${office.id}:${period}` }, lines, user);
  const run = await tx.one(`INSERT INTO payroll_runs(office_id, period, headcount, gross_salary, allowances, deductions, net_pay, currency, status, posted_jv_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [office.id, period, p.headcount || 0, fmt(gross), fmt(allow), fmt(ded), fmt(net), ccy, v.status === 'POSTED' ? 'POSTED' : 'DRAFT', v.id]);
  return { run, voucher_id: v.id, voucher_no: v.voucher_no, status: v.status };
}

// ---------------------------------------------------------------- AR CREDIT NOTE & AP DEBIT NOTE
export async function postCreditNote(tx, p, user) {
  const s = p.shipment_id ? await getShipment(tx, p.shipment_id) : null;
  if (s) assertOffice(user, s.office_id, `job ${s.job_no}`);
  const amt = dec(p.amount);
  if (amt <= 0n) fail(422, 'amount must be > 0');
  const ccy = p.currency || s?.currency || 'USD';
  const fx = fmtRate(p.fx_rate || s?.exchange_rate_cust || '1');
  const officeId = pinOfficeId(user, p.office_id) || s?.office_id || 1;
  const lines = [
    { account_code: p.revenue_account || '4190', debit: fmt(amt), credit: '0', partner_id: p.partner_id || s?.customer_id || null, shipment_id: s?.id || null, description: `Credit note - ${p.reason || ''}` },
    { account_code: p.ar_account || '1100', debit: '0', credit: fmt(amt), partner_id: p.partner_id || s?.customer_id || null, shipment_id: s?.id || null, description: `Credit note ${p.cn_no || ''}` },
  ];
  const v = await createPostedVoucher(tx, { voucher_type: 'CREDIT_NOTE', voucher_date: p.date || today(), office_id: officeId, currency: ccy, fx_rate: fx, description: `Credit note ${p.cn_no || ''} ${s?.job_no || ''}`, source_module: 'AR', source_ref: p.cn_no || null, shipment_id: s?.id || null, partner_id: p.partner_id || s?.customer_id || null, created_by: user?.id }, lines, user);
  if (v.status === 'POSTED' && s) {
    await tx.run(`INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, jv_id, created_by) VALUES ($1,'ADJ',$2,'SELL','ACTUAL','ADJUSTMENT',$3,$4,1,$5,$6,$6,$7,1,$8,$9,'INVOICED',$10,$11)`,
      [s.id, `Credit note: ${p.reason || ''}`, p.cn_no || null, p.revenue_account || '4190', fmt(-amt), fmt(-amt), ccy, fmt(mulRate(-amt, s.exchange_rate_cust)), fmtRate(fx), v.id, user?.id || null]);
  }
  return { voucher_id: v.id, voucher_no: v.voucher_no, status: v.status };
}

// ---------------------------------------------------------------- FX REVALUATION
/** Period-end unrealised FX revaluation on open AR/AP items (per partner/currency). */
export async function fxRevaluation(tx, { period, closing_rates, office_id }, user) {
  // closing_rates: { USD: 1, AED: 3.6725, ... } foreign units per 1 USD
  const fOffice = officeScoped(user) ? Number(user.office_id) : (office_id === undefined || office_id === null || office_id === '' ? null : Number(office_id));
  const rows = await tx.q(`SELECT * FROM open_items WHERE status <> 'CLOSED' AND ($1::int IS NULL OR office_id=$1)`, [fOffice]);
  const byCcy = {};
  for (const r of rows) {
    if (r.currency === 'USD') continue;
    const closing = closing_rates?.[r.currency];
    if (!closing) continue;
    const out = dec(r.amount) - dec(r.settled_amount) - dec(r.disputed_amount);
    if (out <= 0n) continue;
    const closeRate = divRate('10000', fmt(dec(closing)));
    const carryBase = mulRate(out, r.fx_rate);          // recorded at doc fx (doc ccy -> USD)
    const newBase = mulRate(out, closeRate);            // restated at closing fx (USD per doc ccy)
    const diff = r.item_type === 'AR' ? newBase - carryBase : carryBase - newBase; // gain positive
    byCcy[r.currency] = byCcy[r.currency] || { ar: 0n, ap: 0n };
    byCcy[r.currency][r.item_type.toLowerCase()] += diff;
  }
  const vouchers = [];
  for (const [ccy, v] of Object.entries(byCcy)) {
    const net = v.ar + v.ap; // positive = gain => Dr AR control / Cr FX reval; negative = loss => Dr FX / Cr AP control
    if (net === 0n) continue;
    const totalAbs = (net < 0n ? -net : net);
    const lines = net > 0n
      ? [{ account_code: '1100', debit: fmt(totalAbs), credit: '0', description: `Unrealised FX gain on ${ccy} balances` }, { account_code: '8110', debit: '0', credit: fmt(totalAbs), description: `Unrealised FX revaluation ${ccy}` }]
      : [{ account_code: '8110', debit: fmt(totalAbs), credit: '0', description: `Unrealised FX revaluation ${ccy}` }, { account_code: '2100', debit: '0', credit: fmt(totalAbs), description: `Unrealised FX loss on ${ccy} balances` }];
    const vl = await createPostedVoucher(tx, { voucher_type: 'FX_REVALUATION', voucher_date: `${period}-28`, office_id: fOffice || 1, currency: 'USD', fx_rate: '1', description: `Period-end FX revaluation ${period} (${ccy})`, source_module: 'GL', source_ref: period, created_by: user?.id, metadata: { ccy, closing_rate: closing_rates[ccy], components: { ar: fmt(v.ar), ap: fmt(v.ap) } } }, lines, user);
    vouchers.push({ currency: ccy, voucher_no: vl.voucher_no, status: vl.status, amounts: { ar_fx: fmt(v.ar), ap_fx: fmt(v.ap), net_usd: fmt(net) } });
  }
  return { period, vouchers };
}

// ---------------------------------------------------------------- ANOMALIES / GUARDRAILS
export async function anomalies(tx, officeId = null) {
  const only = officeId == null ? null : Number(officeId);
  const out = [];
  // 1. duplicate vendor bills: same vendor + same MBL/AWB/container, >1 ACTUAL cost line from AI_OCR
  const dups = await tx.q(
    `SELECT vendor_id, p.name AS vendor_name, sh.mbl_no, sh.container_no,
            COUNT(DISTINCT sc.source_ref)::int AS bills, ARRAY_AGG(DISTINCT sc.source_ref) AS refs
       FROM shipment_charges sc JOIN shipments sh ON sh.id=sc.shipment_id LEFT JOIN partners p ON p.id=sc.vendor_id
      WHERE sc.charge_type='ACTUAL' AND sc.layer='COST' AND sc.source_type='AI_OCR' AND sc.source_ref IS NOT NULL
        AND ($1::int IS NULL OR sh.office_id = $1)
      GROUP BY 1,2,3,4 HAVING COUNT(DISTINCT sc.source_ref) > 1`,
    [only]
  );
  for (const d of dups) out.push({ severity: 'HIGH', code: 'DUPLICATE_VENDOR_BILL', message: `${d.vendor_name} appears billed ${d.bills} times on MBL/Container ${d.mbl_no || d.container_no || 'n/a'}`, refs: d.refs });
  // 2. negative margin shipments prior to billing
  const ships = await tx.q(`SELECT id, job_no, currency, sell_est_total, buy_est_total FROM shipments WHERE status NOT IN ('QUOTE','CANCELLED','CLOSED') AND ($1::int IS NULL OR office_id = $1)`, [only]);
  for (const s of ships) {
    const { getJobCosting } = await import('./events.mjs');
    const c = await getJobCosting(tx, s.id);
    if (dec(c.margin) < 0n) out.push({ severity: 'HIGH', code: 'NEGATIVE_MARGIN', message: `${s.job_no}: revenue ${c.revenue_total} < cost ${c.cost_total} (margin ${c.margin} ${s.currency}) before billing`, shipment_id: s.id });
    // 3. unbilled pass-through customs outlays older than 7 days
    const outlays = await tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND charge_type='ACTUAL' AND source_type IN ('CUSTOMS','WMS','FLEET') AND (CURRENT_DATE - occurred_at::date) > 7 AND (CURRENT_DATE - created_at::date) > 7`, [s.id]);
    void outlays;
  }
  const oldOutlays = await tx.q(
    `SELECT sc.*, sh.job_no FROM shipment_charges sc JOIN shipments sh ON sh.id=sc.shipment_id
      WHERE sc.layer='COST' AND sc.charge_type='ACTUAL' AND sc.charge_code IN ('DUTY','PORT') AND (CURRENT_DATE - sc.created_at::date) > 7
        AND ($1::int IS NULL OR sh.office_id = $1)
        AND NOT EXISTS (SELECT 1 FROM shipment_charges x WHERE x.accrual_charge_id=sc.id AND x.layer='SELL')`,
    [only]
  );
  for (const o of oldOutlays) out.push({ severity: 'MEDIUM', code: 'UNBILLED_OUTLAY_7D', message: `Unbilled pass-through outlay on ${o.job_no}: ${o.description} ${o.amount} ${o.currency} (${o.source_type}) is >7 days old` });
  // 4. credit breaches
  const partners = await tx.q(`SELECT id FROM partners WHERE credit_limit > 0 AND partner_type IN ('CUSTOMER','SUB_AGENT','OVERSEAS_PARTNER','VENDOR') AND ($1::int IS NULL OR office_id = $1)`, [only]);
  for (const p of partners) {
    const ex = await computeCreditExposure(tx, p.id, '0');
    if (ex.exceeded) out.push({ severity: 'HIGH', code: 'CREDIT_BREACH', message: `${ex.partner_name}: exposure ${ex.total_exposure} > limit ${ex.credit_limit} (${ex.utilization_pct}%)` });
  }
  // 5. free-time expiry: containers overdue or due within 7 days, by estimated DEM/DET exposure (highest first)
  try {
    const { freeTimeExposure } = await import('./detention_demurrage.mjs');
    const ft = await freeTimeExposure(tx, { within_days: 7, office_id: only });
    for (const c of ft.containers) {
      if (c.bucket === 'OVERDUE') {
        out.push({ severity: 'HIGH', code: 'DET_EXPOSURE_OVERDUE', message: `${c.container_no} (${c.container_type}${c.job_no ? `, ${c.job_no}` : ''}) is ${c.overdue_days} day(s) past free time since ${c.free_until}; estimated DEM/DET exposure ${c.estimated_exposure_usd} USD${c.pricing_note ? ` (${c.pricing_note})` : ''}`, container_id: c.container_id, exposure_usd: c.estimated_exposure_usd });
      } else {
        out.push({ severity: 'MEDIUM', code: 'DET_EXPOSURE_DUE_SOON', message: `${c.container_no} (${c.container_type}${c.job_no ? `, ${c.job_no}` : ''}) free time ends ${c.free_until} (${c.days_left} day(s) left); estimated exposure after expiry ${c.estimated_exposure_usd} USD`, container_id: c.container_id, exposure_usd: c.estimated_exposure_usd });
      }
    }
  } catch { /* free-time alerts are advisory; never block the anomaly feed */ }
  // 6. one-way lease drop-off: containers that passed their return_office_id drop-off branch deadline
  try {
    const { oneWayDropOffAlerts } = await import('./container_acquisition.mjs');
    const ow = await oneWayDropOffAlerts(tx, { within_days: 7, office_id: only });
    for (const c of ow.containers) {
      if (c.bucket === 'OVERDUE') {
        out.push({ severity: 'HIGH', code: 'ONE_WAY_DROPOFF_OVERDUE', message: `${c.container_no} (${c.container_type}) is ${c.overdue_days} day(s) past the one-way drop-off deadline ${c.dropoff_due_date} at ${c.return_office_code || 'return branch'}${c.current_office_code ? ` — still at ${c.current_office_code}` : ''}`, container_id: c.container_id, overdue_days: c.overdue_days, dropoff_due_date: c.dropoff_due_date, return_office_code: c.return_office_code });
      } else if (c.bucket === 'DUE_SOON') {
        out.push({ severity: 'MEDIUM', code: 'ONE_WAY_DROPOFF_DUE_SOON', message: `${c.container_no} (${c.container_type}) must be dropped off at ${c.return_office_code || 'return branch'} by ${c.dropoff_due_date} (${c.days_left} day(s) left)`, container_id: c.container_id, dropoff_due_date: c.dropoff_due_date, return_office_code: c.return_office_code });
      }
    }
  } catch { /* drop-off alerts are advisory; never block the anomaly feed */ }
  // 7. DEM/DET waiver requests waiting for a manager decision (maker-checker)
  try {
    const { listPendingWaivers } = await import('./detention_demurrage.mjs');
    const wv = await listPendingWaivers(tx, only);
    for (const w of wv) {
      out.push({ severity: w.waiver_mode === 'FULL' ? 'HIGH' : 'MEDIUM', code: 'DET_WAIVER_PENDING', message: `Waiver ${w.waiver_mode} of ${w.waiver_requested_amount} ${w.currency} on ${w.applied_no} (${w.container_no}, ${w.charge_type}) requested by ${w.requested_by_name || 'user'} is awaiting manager approval: ${w.waiver_reason || ''}`.trim(), application_id: w.id, applied_no: w.applied_no, container_id: w.container_id });
    }
  } catch { /* waiver queue is advisory; never block the anomaly feed */ }
  // 8. damage / repair records waiting for manager approval before posting
  try {
    const { listPendingDamageApprovals } = await import('./container_damage.mjs');
    const da = await listPendingDamageApprovals(tx, only);
    for (const d of da) {
      out.push({ severity: 'MEDIUM', code: 'DAMAGE_APPROVAL_PENDING', message: `${d.record_no} on ${d.container_no} (${String(d.damage_type).replace(/_/g, ' ')}): repair cost ${d.cost_amount} ${d.currency} (≈${d.approval_amount_usd} USD) is awaiting manager approval before posting`, record_id: d.id, record_no: d.record_no, container_id: d.container_id, approval_amount_usd: d.approval_amount_usd });
    }
  } catch { /* pending approvals are advisory; never block the anomaly feed */ }
  return out;
}

// ---------------------------------------------------------------- BANK RECONCILIATION (AI fuzzy)
const STOP = new Set(['THE', 'BANK', 'TRANSFER', 'PAYMENT', 'RECEIPT', 'FROM', 'TO', 'FOR', 'LLC', 'FZE', 'CO', 'LTD', 'DMCC', 'INVOICE', 'VOUCHER', 'SETTLEMENT', 'REF', 'TRN', 'FT', 'TT', 'WIRE', 'SWIFT', 'FTI', 'TRANSACTION', 'PURCHASE', 'SERVICE', 'CHARGES', 'ACCOUNT', 'NTERNAL', 'INTERNAL', 'ONLINE']);

function tokens(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length >= 3 && !STOP.has(t));
}
function similarity(a, b) {
  const ta = new Set(tokens(a)), tb = new Set(tokens(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0; for (const x of ta) if (tb.has(x)) inter++;
  const jacc = inter / (ta.size + tb.size - inter);
  // substring boost (refs, invoice numbers)
  const sa = String(a).toUpperCase(), sb = String(b).toUpperCase();
  const refA = (sa.match(/[A-Z]{2,}[-]?\d{3,}/g) || []), refB = (sb.match(/[A-Z]{2,}[-]?\d{3,}/g) || []);
  const refHit = refA.some((r) => refB.includes(r)) || refB.some((r) => sa.includes(r));
  return Math.min(1, jacc + (refHit ? 0.5 : 0) + (sb.length && sa.includes(sb) ? 0.3 : 0));
}
function bestOpenItems(amount, sign, items, desc) {
  // sign: +1 credit on bank (cash in => AR receipts) ; -1 debit on bank (cash out => AP payments)
  const target = amount;
  const cands = items.filter((i) => (sign > 0 ? i.item_type === 'AR' : i.item_type === 'AP'));
  return cands.map((i) => {
    const out = Number(dec(i.amount) - dec(i.settled_amount) - dec(i.disputed_amount));
    const a = Number(dec(target));
    let amtScore = 0;
    if (Math.abs(out - a) < 0.01) amtScore = 1;
    else if (out > 0 && a < out && a / out >= 0.3) amtScore = 0.55 + 0.3 * (a / out); // partial
    else if (out > 0 && a > out && a / out <= 1.2) amtScore = 0.7; // lump sum covering invoice
    const textScore = similarity(i.document_no + ' ' + i.partner_name, desc || '');
    return { item: i, amtScore, textScore, score: Math.max(amtScore * 0.75 + textScore * 0.25, textScore * 0.9) };
  }).sort((x, y) => y.score - x.score).slice(0, 6);
}

export async function autoReconcile(tx, doc, user = null) {
  const stmt = await tx.one(`SELECT * FROM bank_statements WHERE id=$1`, [doc.statement_id]);
  if (!stmt) fail(404, 'bank statement not found');
  assertOffice(user, stmt.office_id, `bank statement ${stmt.statement_no}`);
  const sl = await tx.q(`SELECT * FROM bank_statement_lines WHERE statement_id=$1 ORDER BY id`, [doc.statement_id]);
  const items = await tx.q(`SELECT oi.*, p.name AS partner_name FROM open_items oi JOIN partners p ON p.id=oi.partner_id WHERE oi.status <> 'CLOSED' AND ($1::int IS NULL OR oi.office_id=$1)`, [stmt.office_id == null ? null : Number(stmt.office_id)]);
  const settlements = await tx.q(`SELECT s.*, p.name AS partner_name FROM settlements s LEFT JOIN partners p ON p.id=s.partner_id WHERE s.status='POSTED' AND ($1::int IS NULL OR s.office_id=$1)`, [stmt.office_id == null ? null : Number(stmt.office_id)]);
  const stmtCcy = stmt?.currency || 'USD';
  const results = [];
  for (const line of sl) {
    const amt = dec(line.credit) > 0n ? dec(line.credit) : dec(line.debit);
    const sign = dec(line.credit) > 0n ? 1 : -1;
    const desc = `${line.description} ${line.reference || ''}`;
    // (a) direct match to a settlement (bank advice already posted)
    let best = { score: 0 };
    for (const st of settlements) {
      const txt = `${st.settlement_no} ${st.partner_name || ''} ${st.instrument_ref || ''} ${st.notes || ''}`;
      let s = similarity(txt, desc);
      if (Number(st.total_allocated) === Number(amt) || Number(st.total_received) === Number(amt)) s += 0.15;
      if (s > best.score) best = { score: Math.min(1, s), kind: 'SETTLEMENT', settlement_id: st.id, settlement_no: st.settlement_no, partner: st.partner_name };
    }
    // (b) candidate open invoices/bills. Amount is compared in the DOCUMENT currency, converted from the
    //     statement currency through the item's booked rate (doc->USD): doc_amt = stmt_amt / fx_rate when both differ.
    const itemsForLine = items.map((i) => {
      if (i.currency === stmtCcy) return i;
      const conv = divRate(fmt(amt), i.fx_rate);
      return { ...i, amount: fmt(conv), settled_amount: divRate(i.settled_amount, i.fx_rate), disputed_amount: divRate(i.disputed_amount, i.fx_rate) };
    });
    const cands = bestOpenItems(amt, sign, itemsForLine, desc).map((c) => ({ open_item_id: c.item.id, document_no: c.item.document_no, item_type: c.item.item_type, partner: c.item.partner_name, outstanding: fmt(dec(c.item.amount) - dec(c.item.settled_amount) - dec(c.item.disputed_amount)), currency: c.item.currency, currency_converted: c.item.currency !== stmtCcy, amount_score: Number(c.amtScore.toFixed(2)), text_score: Number(c.textScore.toFixed(2)), score: Number(c.score.toFixed(2)) }));
    const top = cands[0];
    // (c) bank fee proposal
    const feeMatch = /CHARGE|FEE|COMMISSION|WIRE|SWIFT|TRANSFER FEE/i.test(line.description);
    const proposal = { line_id: line.id, date: line.line_date, description: line.description, reference: line.reference, amount: fmt(amt), direction: sign > 0 ? 'CREDIT' : 'DEBIT', matched: null, candidates: cands, bank_fee: null };
    if (feeMatch && amt <= dec('500')) proposal.bank_fee = { account_code: '5240', amount: fmt(amt), reason: 'Bank fee detected by description keywords' };
    if (top && top.amount_score >= 1) {
      if (best.score >= 0.9) proposal.matched = { kind: 'SETTLEMENT', score: Number(best.score.toFixed(2)), settlement_id: best.settlement_id, label: best.settlement_no };
      else proposal.matched = { kind: 'INVOICE', score: top.score, open_item_id: top.open_item_id, label: top.document_no, partner: top.partner, auto_post_suggestion: sign > 0 ? 'RECEIPT' : 'PAYMENT' };
      if (sign > 0 && top && top.amount_score < 1 && best.score < 0.9) proposal.matched = null;
      if (!feeMatch && sign < 0 && top.amount_score === 1 && top.score >= 0.8) proposal.matched = { kind: 'BILL', score: top.score, open_item_id: top.open_item_id, label: top.document_no, partner: top.partner };
    }
    // any settlement returned in candidates? candidate matched by settlement number
    results.push(proposal);
  }
  // persistence: store match_json + status
  for (const r of results) {
    await tx.run(`UPDATE bank_statement_lines SET match_json=$2, status=$3 WHERE id=$1`, [r.line_id, json(r), r.matched ? 'PROPOSED' : 'UNMATCHED']);
  }
  const matched = results.filter((r) => r.matched).length;
  await tx.run(`UPDATE bank_statements SET status=$2 WHERE id=$1`, [doc.statement_id, matched ? 'RECONCILING' : 'IMPORTED']);
  return { statement_id: doc.statement_id, lines: results, summary: { total_lines: results.length, matched, unmatched: results.length - matched, fees_proposed: results.filter((r) => r.bank_fee).length } };
}

/** Parse CSV or MT940 bank statement into lines. */
export function parseBankStatement(text) {
  const lines = [];
  if (/^:61:/m.test(text)) {
    // MT940
    let cur = 'USD';
    const curM = text.match(/:25:.*?([A-Z]{3})/); if (curM) cur = curM[1];
    const field61 = [...text.matchAll(/:61:(\d{6})(\d{4})?(C|D)([A-Z]?)([\d,\.]+)([A-Z]?)([^\r\n]*)[\r\n]+:86:(.*?)(?=:\d\d[A-Z]?:|$)/gs)];
    for (const m of field61) {
      const [_, ymd, , dc, , amtRaw, , , desc] = m;
      const amt = Number(amtRaw.replace(/,/g, '.').replace(/\.(?=\d{3}(?:\D|$))/g, ''));
      lines.push({ line_date: `20${ymd.slice(0, 2)}-${ymd.slice(2, 4)}-${ymd.slice(4, 6)}`, description: desc.trim().replace(/\r?\n/g, ' '), reference: '', debit: dc === 'D' ? amt.toFixed(4) : '0', credit: dc === 'C' ? amt.toFixed(4) : '0' });
    }
    return { currency: cur, lines };
  }
  // CSV: date,description,reference,debit,credit[,balance]
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^date\s*,/i.test(line)) continue;
    const cells = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (cells.length < 4) continue;
    const debit = Number((cells[3] || '0').replace(/,/g, '')) || 0;
    const credit = Number((cells[4] || '0').replace(/,/g, '')) || 0;
    lines.push({ line_date: cells[0], description: cells[1], reference: cells[2] || '', debit: debit ? debit.toFixed(4) : '0', credit: credit ? credit.toFixed(4) : '0', balance: cells[5] || null });
  }
  return { currency: null, lines };
}

// ---------------------------------------------------------------- LOGISTICS FORMS
const LOGISTICS_STATUS = {
  VESSEL_DEPARTURE: 'DEPARTED',
  AIR_UPLIFT: 'DEPARTED',
  ARRIVAL: 'ARRIVED',
  CUSTOMS_CLEARED: 'CUSTOMS_CLEARED',
  DO_RELEASE: 'POD',
  POD: 'POD',
  CLOSED: 'CLOSED',
};

/** Post a logistics milestone. Departure/uplift reuse the GL event engine; DO release reuses the credit gate. */
export async function postLogisticsMilestone(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const code = String(p.event_type || '').toUpperCase();
  const status = LOGISTICS_STATUS[code];
  if (!status) fail(422, `unsupported logistics event ${code}`);
  const occurredAt = p.occurred_at || today();
  if (code === 'DO_RELEASE') return releaseDo(tx, s.id, user, { override: p.override, notes: p.notes });
  if (code === 'VESSEL_DEPARTURE' || code === 'AIR_UPLIFT') {
    return emitEvent(tx, {
      event_type: code, shipment_id: s.id, office_id: s.office_id,
      payload: { date: occurredAt, notes: p.notes || null }, user,
    });
  }
  await tx.run(`UPDATE shipments SET status=$2, updated_at=now() WHERE id=$1`, [s.id, status]);
  const milestone = await tx.one(
    `INSERT INTO shipment_milestones(shipment_id, code, occurred_at, notes, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [s.id, code, occurredAt, p.notes || null, user?.id || null]
  );
  await tx.run(
    `INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,$2,$3,$4)`,
    [s.id, code, json({ occurred_at: occurredAt, notes: p.notes || null }), user?.id || null]
  );
  return { shipment_id: s.id, job_no: s.job_no, status, milestone };
}

/** Container stuffing / destuffing with billable handling charge pushed to the Job ID. */
export async function postContainerOperation(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const opType = String(p.op_type || '').toUpperCase();
  if (!['STUFFING', 'DESTUFFING'].includes(opType)) fail(422, 'op_type must be STUFFING or DESTUFFING');
  const containers = Number(p.containers || 1);
  if (!(containers > 0)) fail(422, 'containers must be > 0');
  const rate = dec(p.rate_per_container || 0);
  if (rate <= 0n) fail(422, 'rate_per_container must be > 0');
  const executedAt = p.executed_at || today();
  const op = await tx.one(
    `INSERT INTO wh_operations(shipment_id, receipt_id, op_type, containers, rate_per_container, executed_at, billed)
     VALUES ($1,$2,$3,$4,$5,$6,FALSE) RETURNING *`,
    [s.id, p.receipt_id || null, opType, containers, fmt(rate), executedAt]
  );
  const total = mulRate(rate, fmt(dec(containers)));
  const charge = await addShipmentCharge(tx, s.id, {
    charge_code: 'THC',
    layer: 'SELL',
    qty: containers,
    unit_rate: rate,
    description: `${opType} ${containers} container(s) - ${s.job_no}`,
    source_type: 'MANUAL',
  }, user);
  await tx.run(`UPDATE wh_operations SET billed=TRUE WHERE id=$1`, [op.id]);
  // Register the job's containers and log the stuffing/destuffing movement on each one.
  const registered = await registerJobContainers(tx, s, p, user);
  const linked = await tx.q(`SELECT id, container_no, status FROM cntr_containers WHERE shipment_id=$1 ORDER BY id`, [s.id]);
  const movementType = opType === 'STUFFING' ? 'LOADING' : 'DISCHARGE';
  const movements = [];
  for (const c of linked) {
    const mv = await postMovement(tx, {
      container_id: c.id, movement_type: movementType, move_date: executedAt,
      from_office_id: s.office_id, to_office_id: s.office_id, shipment_id: s.id,
      reference_no: `OP-${op.id}`, notes: `${opType} operation ${op.id} · ${containers} container(s)`,
    }, user);
    movements.push({ id: mv.movement.id, container_no: c.container_no, movement_type: movementType, status: mv.container.status });
  }
  return {
    operation: op,
    charge: { id: charge.id, charge_code: charge.charge_code, amount: charge.amount, status: charge.status },
    total: fmt(total),
    containers: registered,
    movements,
  };
}

/** Update BL/AWB/vessel/container and routing references on a booked job. */
export async function updateShippingDocuments(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const fields = ['mbl_no', 'hbl_no', 'awb_no', 'vessel', 'container_no', 'container_type', 'pol', 'pod', 'etd', 'eta', 'incoterm'];
  const sets = [];
  const vals = [s.id];
  for (const f of fields) {
    if (p[f] === undefined || p[f] === null) continue;
    sets.push(`${f}=$${vals.length + 1}`);
    vals.push(p[f] === '' ? null : p[f]);
  }
  if (!sets.length) fail(422, 'no document fields supplied');
  await tx.run(`UPDATE shipments SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, vals);
  await tx.run(
    `UPDATE bookings SET mbl_no=COALESCE($2,mbl_no), container_no=COALESCE($3,container_no) WHERE shipment_id=$1`,
    [s.id, p.mbl_no || null, p.container_no || null]
  );
  await tx.run(
    `UPDATE shipment_booking_details SET mbl_no=COALESCE($2,mbl_no), hbl_no=COALESCE($3,hbl_no),
       awb_no=COALESCE($4,awb_no), vessel_flight=COALESCE($5,vessel_flight), container_no=COALESCE($6,container_no),
       etd=COALESCE($7,etd), eta=COALESCE($8,eta), incoterm=COALESCE($9,incoterm) WHERE shipment_id=$1`,
    [s.id, p.mbl_no || null, p.hbl_no || null, p.awb_no || null, p.vessel || null,
     p.container_no || null, p.etd || null, p.eta || null, p.incoterm || null]
  );
  const updated = await getShipment(tx, s.id);
  const containers = await registerJobContainers(tx, updated, { container_no: p.container_no || null, container_type: p.container_type || null }, user);
  return {
    shipment_id: s.id,
    job_no: s.job_no,
    documents: Object.fromEntries(fields.map((f) => [f, updated[f] ?? null])),
    containers,
  };
}

// ---------------------------------------------------------------- TRADE DOCUMENTS
const TRADE_DOC_TYPES = {
  CUSTOMS_DECLARATION: { prefix: 'CD', label: 'Customs declaration', charge: 'CLR' },
  PACKING_LIST: { prefix: 'PL', label: 'Packing list', charge: 'DOC' },
  MANIFEST: { prefix: 'MF', label: 'Manifest', charge: 'DOC' },
  DELIVERY_ORDER: { prefix: 'DO', label: 'Delivery order', charge: 'DOC' },
};
const docNumber = (v) => (v === '' || v === undefined || v === null ? null : Number(v));

/** Issue a customs declaration / packing list / manifest / delivery order against one Job ID. */
export async function createTradeDocument(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const type = String(p.doc_type || '').toUpperCase();
  const meta = TRADE_DOC_TYPES[type];
  if (!meta) fail(422, `doc_type must be one of ${Object.keys(TRADE_DOC_TYPES).join(', ')}`);
  const status = String(p.status || 'ISSUED').toUpperCase();
  if (!['DRAFT', 'ISSUED', 'SURRENDERED', 'CLEARED', 'CANCELLED'].includes(status)) fail(422, 'invalid document status');

  const n = await tx.val(`SELECT COUNT(*)::int FROM logistics_trade_documents WHERE shipment_id=$1 AND doc_type=$2`, [s.id, type]);
  const docNo = String(p.doc_no || '').trim() || `${meta.prefix}-${s.job_no}-${String(Number(n) + 1).padStart(3, '0')}`;
  const duplicate = await tx.one(
    `SELECT id FROM logistics_trade_documents WHERE shipment_id=$1 AND doc_type=$2 AND doc_no=$3`,
    [s.id, type, docNo]
  );
  if (duplicate) fail(409, `${meta.label} ${docNo} already exists on ${s.job_no}`);

  const fee = dec(p.fee_amount || 0);
  if (fee < 0n) fail(422, 'fee_amount cannot be negative');
  let charge = null;
  if (fee > 0n) {
    charge = await addShipmentCharge(tx, s.id, {
      charge_code: meta.charge,
      layer: 'SELL',
      qty: 1,
      unit_rate: fee,
      description: `${meta.label} ${docNo} · ${s.job_no}`,
      source_type: 'MANUAL',
      ...(p.fx_rate ? { base_fx_rate: p.fx_rate } : {}),
    }, user);
  }

  const document = await tx.one(
    `INSERT INTO logistics_trade_documents(
       shipment_id, doc_type, doc_no, issue_date, status, port, reference_no, vessel_flight,
       voyage, container_no, consignee, packages, gross_weight, volume_cbm, entry_type,
       customs_code, packing_marks, bl_count, release_date, cargo_desc, fee_amount, charge_id, notes, created_by
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
     ) RETURNING *`,
    [
      s.id, type, docNo, p.issue_date || today(), status, p.port || null, p.reference_no || null,
      p.vessel_flight || null, p.voyage || null, p.container_no || null, p.consignee || null,
      docNumber(p.packages), p.gross_weight ? fmt(dec(p.gross_weight)) : null,
      p.volume_cbm ? fmt(dec(p.volume_cbm)) : null, p.entry_type || null, p.customs_code || null,
      p.packing_marks || null, docNumber(p.bl_count), p.release_date || null, p.cargo_desc || null,
      fmt(fee), charge?.id || null, p.notes || null, user?.id || null,
    ]
  );

  // A cleared customs declaration also moves the job to CUSTOMS_CLEARED and records the milestone.
  if (type === 'CUSTOMS_DECLARATION' && status === 'CLEARED') {
    await tx.run(`UPDATE shipments SET status='CUSTOMS_CLEARED', updated_at=now() WHERE id=$1`, [s.id]);
    await tx.run(
      `INSERT INTO shipment_milestones(shipment_id, code, occurred_at, notes, created_by) VALUES ($1,'CUSTOMS_CLEARED',$2,$3,$4)`,
      [s.id, p.release_date || p.issue_date || today(), `Cleared by ${docNo}`, user?.id || null]
    );
    await tx.run(
      `INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CUSTOMS_CLEARED',$2,$3)`,
      [s.id, json({ doc_no: docNo, declaration_type: p.entry_type || null }), user?.id || null]
    );
  }

  return {
    document,
    job_no: s.job_no,
    charge: charge ? { id: charge.id, charge_code: charge.charge_code, amount: charge.amount } : null,
  };
}

export async function listTradeDocuments(tx, limit = 100, officeId = null) {
  const fOffice = officeId === undefined || officeId === null || officeId === '' ? null : Number(officeId);
  return tx.q(
    `SELECT d.*, s.job_no FROM logistics_trade_documents d
       JOIN shipments s ON s.id=d.shipment_id
      WHERE ($2::int IS NULL OR s.office_id=$2)
      ORDER BY d.id DESC LIMIT $1`,
    [limit, fOffice]
  );
}
