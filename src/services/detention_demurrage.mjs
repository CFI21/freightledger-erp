// Demurrage & detention: tiered free-time slabs by country/port, quoted against a container
// and applied as a tariff: the container owner can be billed (cost), the customer can be
// billed on the Job ID (SELL), or both legs can be posted from one application.
import { dec, fmt, fmtRate, mulRate, divRate, rate, divRound, RATE_SCALE } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getShipment } from '../core/masters.mjs';
import { assertOffice } from '../core/scope.mjs';
import { fxRate, createPostedVoucher } from '../core/gl.mjs';
import { addShipmentCharge } from './ops.mjs';
import { createOwnerCharge } from './container_owners.mjs';
import { invoiceShipment } from './events.mjs';

const TYPES = ['DEMURRAGE', 'DETENTION'];
const BILL_TO = ['OWNER', 'CUSTOMER', 'BOTH'];
const upperOr = (v, fallback = '') => (v ? String(v).toUpperCase() : fallback);
// Dates may arrive as strings or as JS Date objects (PGlite returns DATE columns as Date).
const dateOnly = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
const nullIf = (v) => (v === '' || v === undefined || v === null ? null : v);
const intOrNull = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const todayStr = () => new Date().toISOString().slice(0, 10);
function inclusiveDays(from, to) {
  const a = Date.parse(`${dateOnly(from)}T00:00:00Z`);
  const b = Date.parse(`${dateOnly(to)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) fail(422, 'invalid date range');
  return Math.floor((b - a) / 86400000) + 1;
}

export async function listSlabs(tx, q = {}) {
  return tx.q(
    `SELECT * FROM cntr_det_slabs
      WHERE ($1::text IS NULL OR country_code=$1)
        AND ($2::text IS NULL OR port_code=$2)
        AND ($3::text IS NULL OR applies_to=$3)
        AND ($4::text IS NULL OR container_type=$4 OR container_type='ALL')
        AND ($5::boolean IS NULL OR active=$5)
      ORDER BY country_code, port_code, applies_to, container_type, from_day
      LIMIT $6`,
    [
      q.country_code ? upperOr(q.country_code) : null,
      q.port_code ? upperOr(q.port_code) : null,
      q.applies_to ? upperOr(q.applies_to) : null,
      q.container_type ? upperOr(q.container_type) : null,
      q.active === undefined ? null : q.active === true || q.active === 'true',
      Number(q.limit) || 200,
    ]
  );
}

/** Register a new DEM/DET slab for a country/port and chargeable day band. */
export async function createSlab(tx, p) {
  const country = upperOr(p.country_code);
  const port = upperOr(p.port_code);
  const countryName = String(p.country_name || '').trim();
  const portName = String(p.port_name || '').trim();
  const appliesTo = upperOr(p.applies_to);
  if (!country || !countryName) fail(422, 'country_code and country_name are required');
  if (!port || !portName) fail(422, 'port_code and port_name are required');
  if (!TYPES.includes(appliesTo)) fail(422, `applies_to must be one of ${TYPES.join(', ')}`);
  const containerType = upperOr(p.container_type, 'ALL') || 'ALL';
  const fromDay = Number(p.from_day);
  const toDay = p.to_day === '' || p.to_day === undefined || p.to_day === null ? null : Number(p.to_day);
  if (!Number.isInteger(fromDay) || fromDay < 1) fail(422, 'from_day must be a whole number >= 1');
  if (toDay !== null && (!Number.isInteger(toDay) || toDay < fromDay)) fail(422, 'to_day must be empty or >= from_day');
  const rate = dec(p.daily_rate ?? 0);
  if (rate < 0n) fail(422, 'daily_rate cannot be negative');
  const dup = await tx.one(
    `SELECT id FROM cntr_det_slabs WHERE country_code=$1 AND port_code=$2 AND applies_to=$3 AND container_type=$4 AND from_day=$5`,
    [country, port, appliesTo, containerType, fromDay]
  );
  if (dup) fail(409, `a ${appliesTo} slab starting day ${fromDay} already exists for ${country}/${port}/${containerType}`);
  return tx.one(
    `INSERT INTO cntr_det_slabs(country_code, country_name, port_code, port_name, applies_to,
       container_type, from_day, to_day, daily_rate, currency, active, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [country, countryName, port, portName, appliesTo, containerType, fromDay, toDay, fmt(rate), upperOr(p.currency, 'USD'), p.active !== false, p.notes ? String(p.notes) : null]
  );
}

export async function listSlabLocations(tx) {
  return tx.q(
    `SELECT DISTINCT country_code, country_name, port_code, port_name
       FROM cntr_det_slabs WHERE active ORDER BY country_code, port_code`
  );
}

/** Tiered DEM/DET calculation: free days first, then per-day slab rates, multiplied by containers. */
export async function quoteDetentionDemurrage(tx, p) {
  const type = upperOr(p.charge_type);
  if (!TYPES.includes(type)) fail(422, `charge_type must be one of ${TYPES.join(', ')}`);
  const country = upperOr(p.country_code);
  const port = upperOr(p.port_code);
  if (!country || !port) fail(422, 'country_code and port_code are required');
  const containerType = upperOr(p.container_type, 'ALL');
  const freeDays = Number(p.free_days || 0);
  const containers = Number(p.containers || 1);
  if (!Number.isInteger(freeDays) || freeDays < 0) fail(422, 'free_days must be a whole number >= 0');
  if (!Number.isInteger(containers) || !(containers > 0)) fail(422, 'containers must be a whole number > 0');
  const totalDays = inclusiveDays(p.start_date, p.end_date);
  const chargeableDays = Math.max(0, totalDays - freeDays);

  const slabs = await tx.q(
    `SELECT * FROM cntr_det_slabs
      WHERE country_code=$1 AND port_code=$2 AND applies_to=$3
        AND active AND (container_type=$4 OR container_type='ALL')
      ORDER BY from_day`,
    [country, port, type, containerType]
  );

  const used = new Map();
  if (chargeableDays > 0) {
    for (let day = 1; day <= chargeableDays; day++) {
      const inSlab = (s) => day >= Number(s.from_day) && (s.to_day === null || day <= Number(s.to_day));
      const slab = slabs.find((s) => s.container_type === containerType && inSlab(s))
        || slabs.find((s) => s.container_type === 'ALL' && inSlab(s));
      if (!slab) fail(422, `no ${type} slab configured for ${country}/${port} on chargeable day ${day}`);
      const entry = used.get(slab.id) || { id: slab.id, from_day: slab.from_day, to_day: slab.to_day, daily_rate: slab.daily_rate, container_type: slab.container_type, days: 0 };
      entry.days += 1;
      used.set(slab.id, entry);
    }
  }

  const lines = [...used.values()].map((s) => ({
    ...s,
    amount: fmt(dec(s.daily_rate) * BigInt(s.days) * BigInt(containers)),
  }));
  const total = lines.reduce((a, l) => a + dec(l.amount), 0n);
  return {
    country_code: country, port_code: port, charge_type: type, container_type: containerType,
    free_days: freeDays, total_days: totalDays, chargeable_days: chargeableDays, containers,
    currency: lines[0] ? (await tx.one(`SELECT currency FROM cntr_det_slabs WHERE id=$1`, [lines[0].id])).currency : 'USD',
    slabs_used: lines,
    total: fmt(total),
  };
}

/** Quote and post the resulting DEM/DET amount as an owner charge against one container. */
export async function postOwnerDetentionDemurrage(tx, p, user) {
  const quote = await quoteDetentionDemurrage(tx, p);
  const c = await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(p.container_id)]);
  if (!c) fail(404, 'container not found');
  const owner = p.owner_id
    ? await tx.one(`SELECT * FROM cntr_owners WHERE id=$1`, [Number(p.owner_id)])
    : await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [c.owner_partner_id || -1]);
  if (!owner) fail(422, 'container has no registered owner; pass owner_id');

  const charge = await createOwnerCharge(tx, {
    owner_id: owner.id,
    container_id: c.id,
    shipment_id: p.shipment_id || c.shipment_id,
    office_id: p.office_id || c.current_office_id,
    charge_type: quote.charge_type,
    direction: upperOr(p.direction, 'TO_OWNER'),
    amount: quote.total,
    currency: quote.currency,
    charge_date: p.end_date,
    due_date: p.due_date,
    reference_no: p.reference_no || `${quote.charge_type}-${c.container_no}`,
    charge_code: quote.charge_type === 'DEMURRAGE' ? 'DEM' : 'DET',
    push_to_job: p.push_to_job !== false,
    notes: `${quote.country_code}/${quote.port_code} · ${quote.chargeable_days} chargeable day(s) × ${quote.containers} container(s) · ${p.notes || ''}`,
  }, user);
  return { quote, owner: { id: owner.id, owner_code: owner.owner_code }, charge };
}

// ---------------------------------------------------------------- APPLY TARIFF TO A CONTAINER
/** Resolve which country/port tariff applies to a container: explicit -> shipment POL/POD -> branch country. */
async function resolveTariffLocation(tx, c, p) {
  const explicitCountry = upperOr(p.country_code);
  const explicitPort = upperOr(p.port_code);
  let country = explicitCountry;
  if (!country) {
    const office = c.current_office_id ? await tx.one(`SELECT * FROM offices WHERE id=$1`, [c.current_office_id]) : null;
    country = office?.country ? String(office.country).toUpperCase() : '';
  }
  if (!country) fail(422, 'cannot resolve the country for this container; pass country_code');

  const ports = await tx.q(
    `SELECT DISTINCT port_code, port_name, unlocode FROM cntr_det_slabs
      WHERE country_code=$1 AND active AND ($2::text IS NULL OR port_code=$2)
      ORDER BY port_code`,
    [country, explicitPort || null]
  );
  if (!ports.length) fail(422, `no active tariff for country ${country}${explicitPort ? ` / port ${explicitPort}` : ''}`);
  let port = explicitPort ? ports.find((x) => x.port_code === explicitPort) || null : null;
  if (!port && !explicitPort) {
    // Match the job's POL/POD UN/LOCODE (e.g. AEJEA -> JEA), otherwise use the only port of that country.
    if (c.shipment_id) {
      const s = await tx.one(`SELECT pol, pod FROM shipments WHERE id=$1`, [c.shipment_id]);
      const codes = [s?.pol, s?.pod].filter(Boolean).map((x) => String(x).toUpperCase());
      port = ports.find((x) => x.unlocode && codes.includes(String(x.unlocode).toUpperCase())) || null;
    }
    if (!port && ports.length === 1) port = ports[0];
    if (!port) fail(422, `multiple tariff ports for ${country}; pass port_code (${ports.map((x) => x.port_code).join(', ')})`);
  }
  if (!port) fail(422, `no active tariff for ${country}/${explicitPort}`);
  return { country_code: country, port_code: port.port_code, port_name: port.port_name, unlocode: port.unlocode };
}

/** Free days come from the request, otherwise from the container's free_until date. */
function resolveTariffDates(c, p) {
  const startDate = dateOnly(p.start_date) || (c.free_until ? dateOnly(c.free_until) : todayStr());
  let endDate = dateOnly(p.end_date);
  if (!endDate) endDate = startDate > todayStr() ? startDate : todayStr();
  if (Date.parse(`${endDate}T00:00:00Z`) < Date.parse(`${startDate}T00:00:00Z`)) fail(422, 'end_date cannot be before start_date');
  let freeDays;
  if (p.free_days !== '' && p.free_days !== undefined && p.free_days !== null) freeDays = Number(p.free_days);
  else if (c.free_until && dateOnly(c.free_until) >= startDate) freeDays = inclusiveDays(startDate, dateOnly(c.free_until));
  else freeDays = 0;
  return { start_date: startDate, end_date: endDate, free_days: freeDays };
}

async function containerTariffContext(tx, p) {
  const c = p.container_id
    ? await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(p.container_id)])
    : await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [String(p.container_no || '').toUpperCase()]);
  if (!c) fail(404, 'container not found');
  const location = await resolveTariffLocation(tx, c, p);
  const dates = resolveTariffDates(c, p);
  const quote = await quoteDetentionDemurrage(tx, {
    charge_type: p.charge_type,
    country_code: location.country_code,
    port_code: location.port_code,
    container_type: upperOr(p.container_type, c.container_type),
    free_days: dates.free_days,
    start_date: dates.start_date,
    end_date: dates.end_date,
    containers: p.containers || 1,
  });
  return { container: c, location, dates, quote };
}

/** Preview the applicable DEM/DET tariff for a container without posting anything. */
export async function previewContainerTariff(tx, p) {
  const ctx = await containerTariffContext(tx, p);
  const c = ctx.container;
  return {
    container: { id: c.id, container_no: c.container_no, container_type: c.container_type, status: c.status, free_until: c.free_until },
    location: ctx.location,
    ...ctx.quote,
  };
}

// ---------------------------------------------------------------- CUSTOMER FX CONVERSION
/**
 * Convert a tariff total stated in the slab currency into the Job currency using the latest
 * fx_rates on/before the given date. `fxRate` returns the multiplier tariff -> job, so
 * job_amount = round(tariff_total * fx). When both currencies match, fx = 1 and nothing changes.
 */
async function convertTariffForJob(tx, tariffCurrency, tariffTotal, jobCurrency, dateStr) {
  const from = String(tariffCurrency || 'USD').toUpperCase();
  const to = String(jobCurrency || 'USD').toUpperCase();
  if (from === to) return { tariff_currency: from, tariff_amount: fmt(dec(tariffTotal)), job_currency: to, amount: fmt(dec(tariffTotal)), fx: '1', converted: false };
  const fx = fmtRate(await fxRate(tx, from, to, dateStr));
  // addShipmentCharge always re-applies base_fx_rate to unit_rate; pass the Job->USD rate so the
  // Job-currency amount (already converted from the tariff) is stored unchanged in amount/amount_base.
  const amount = fmt(mulRate(fmt(dec(tariffTotal)), fx)); // mulRate takes raw 4dp text, not a scaled BigInt
  return { tariff_currency: from, tariff_amount: fmt(dec(tariffTotal)), job_currency: to, amount, fx, converted: true };
}

/** Apply the container's applicable DEM/DET tariff, record it and bill the owner, the customer or both. */
export async function applyDetentionDemurrageTariff(tx, p, user) {
  const ctx = await containerTariffContext(tx, p);
  ctx.quote; // resolved before insert
  // Scoped users work on their own office's register: the application is recorded against the job office,
  // the explicit office_id, the container's current office or (last resort) the user's own office.
  const c = ctx.container;
  const quote = ctx.quote;
  const billTo = upperOr(p.bill_to, 'OWNER');
  if (!BILL_TO.includes(billTo)) fail(422, `bill_to must be one of ${BILL_TO.join(', ')}`);
  const billOwner = billTo !== 'CUSTOMER';
  const billCustomer = billTo !== 'OWNER';
  const owner = p.owner_id
    ? await tx.one(`SELECT * FROM cntr_owners WHERE id=$1`, [Number(p.owner_id)])
    : await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [c.owner_partner_id || -1]);
  if (billOwner && !owner) fail(422, 'container has no registered owner; pass owner_id');
  const direction = upperOr(p.direction, 'TO_OWNER');
  if (!['TO_OWNER', 'FROM_OWNER'].includes(direction)) fail(422, 'direction must be TO_OWNER or FROM_OWNER');

  const shipmentRef = p.shipment_id || c.shipment_id || null;
  const shipment = shipmentRef ? await getShipment(tx, shipmentRef) : null;
  const shipmentId = shipment?.id || null;
  if (billCustomer && !shipmentId) fail(422, 'customer billing requires a Job ID; pass shipment_id');

  const chargeCode = quote.charge_type === 'DEMURRAGE' ? 'DEM' : 'DET';
  // Customer leg is always posted in the Job currency: convert the slab-currency tariff with the
  // job-date FX rate when the two currencies differ, and keep both amounts on the application.
  const jobCurrency = shipment?.currency || quote.currency;
  const conversion = billCustomer
    ? await convertTariffForJob(tx, quote.currency, quote.total, jobCurrency, ctx.dates.end_date)
    : { tariff_currency: quote.currency, tariff_amount: fmt(dec(quote.total)), job_currency: jobCurrency, amount: fmt(dec(quote.total)), fx: '1', converted: false };
  const n = await tx.val(`SELECT COUNT(*)::int FROM cntr_det_applications`);
  const appliedNo = `DTA-${new Date().getFullYear()}-${String(Number(n) + 1).padStart(5, '0')}`;
  const customerAmount = billCustomer ? conversion.amount : '0';
  const tariffOffice = p.office_id || shipment?.office_id || c.current_office_id || (user && user.office_id != null ? Number(user.office_id) : null);
  const application = await tx.one(
    `INSERT INTO cntr_det_applications(
       applied_no, container_id, owner_id, shipment_id, office_id, charge_type, country_code, port_code,
       container_type, free_days, start_date, end_date, total_days, chargeable_days, containers,
       currency, total, slabs_used, status, notes, created_by, bill_to, customer_id, customer_amount, customer_currency,
       customer_tariff_amount, customer_tariff_currency, customer_fx_rate
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,'QUOTED',$19,$20,$21,$22,$23,$24,
       $25,$26,$27) RETURNING *`,
    [
      appliedNo, c.id, owner?.id || null, shipmentId, tariffOffice,
      quote.charge_type, quote.country_code, quote.port_code, quote.container_type, quote.free_days,
      ctx.dates.start_date, ctx.dates.end_date, quote.total_days, quote.chargeable_days, quote.containers,
      quote.currency, quote.total, JSON.stringify(quote.slabs_used), p.notes ? String(p.notes) : null, user?.id || null,
      billTo, shipment?.customer_id || null, customerAmount, billCustomer ? conversion.job_currency : null,
      conversion.tariff_amount, conversion.tariff_currency, conversion.fx,
    ]
  );
  const base = {
    application, quote, bill_to: billTo,
    container: { id: c.id, container_no: c.container_no },
    owner: owner ? { id: owner.id, owner_code: owner.owner_code } : null,
    customer_fx: billCustomer ? conversion : null,
  };
  if (p.post === false) return { ...base, posted: false };
  if (dec(quote.total) <= 0n) return { ...base, posted: false, reason: 'no chargeable days within free time' };

  // Customer leg: a SELL line on the Job ID (WIP) that the next AR invoice picks up.
  // It is priced in the Job currency (converted with customer_fx when the tariff currency differs).
  let customerCharge = null;
  if (billCustomer) {
    const fxNote = conversion.converted
      ? ` · ${conversion.tariff_currency} ${fmt(dec(conversion.tariff_amount))} × ${conversion.fx} = ${conversion.job_currency} ${conversion.amount}`
      : '';
    const row = await addShipmentCharge(tx, shipment.id, {
      charge_code: chargeCode,
      layer: 'SELL',
      qty: 1,
      unit_rate: conversion.amount,
      base_fx_rate: shipment.exchange_rate_cust,
      doc_currency: conversion.job_currency,
      doc_fx_rate: conversion.fx,
      description: `${quote.charge_type} ${c.container_no} · ${quote.country_code}/${quote.port_code} tariff ${appliedNo} · ${quote.chargeable_days} chargeable day(s)${fxNote}${p.notes ? ` · ${p.notes}` : ''}`,
      source_type: 'MANUAL',
    }, user);
    customerCharge = {
      id: row.id, charge_code: row.charge_code, layer: row.layer, amount: row.amount, status: row.status,
      currency: conversion.job_currency, tariff_amount: conversion.tariff_amount, tariff_currency: conversion.tariff_currency, fx_rate: conversion.fx,
    };
  }

  // Owner leg: cost (TO_OWNER) or refund (FROM_OWNER) with optional push to the Job ID.
  let chargeResult = null;
  if (billOwner) {
    chargeResult = await createOwnerCharge(tx, {
      owner_id: owner.id,
      container_id: c.id,
      shipment_id: shipmentId,
      office_id: tariffOffice,
      charge_type: quote.charge_type,
      direction,
      amount: quote.total,
      currency: quote.currency,
      charge_date: ctx.dates.end_date,
      due_date: p.due_date,
      reference_no: p.reference_no || `${appliedNo} · ${c.container_no}`,
      charge_code: chargeCode,
      push_to_job: p.push_to_job !== false,
      notes: `${appliedNo} · ${quote.country_code}/${quote.port_code} tariff · ${quote.free_days} free day(s) · ${quote.chargeable_days} chargeable day(s)${p.notes ? ` · ${p.notes}` : ''}`,
    }, user);
  }
  const updated = await tx.one(
    `UPDATE cntr_det_applications SET status='POSTED', charge_id=$2, customer_charge_id=$3 WHERE id=$1 RETURNING *`,
    [application.id, chargeResult?.charge?.id || null, customerCharge?.id || null]
  );
  return {
    ...base, application: updated,
    owner: chargeResult ? chargeResult.owner : base.owner,
    charge: chargeResult,
    customer_charge: customerCharge,
    posted: true,
  };
}

/** Issue the AR invoice for the customer leg of an applied DEM/DET tariff (only that charge is billed). */
export async function invoiceDetentionApplication(tx, id, p, user) {
  const app = await tx.one(`SELECT * FROM cntr_det_applications WHERE id=$1`, [Number(id)]);
  assertOffice(user, app?.office_id, 'detention application');
  if (!app) fail(404, 'tariff application not found');
  if (!app.customer_charge_id) fail(422, `application ${app.applied_no} has no customer charge (bill_to=${app.bill_to || 'OWNER'})`);
  if (!app.shipment_id) fail(422, `application ${app.applied_no} is not linked to a Job ID`);
  const ch = await tx.one(`SELECT * FROM shipment_charges WHERE id=$1`, [app.customer_charge_id]);
  if (!ch) fail(404, 'customer DEM/DET charge not found');
  if (['INVOICED', 'CANCELLED'].includes(ch.status)) fail(409, `customer charge on ${app.applied_no} is already ${ch.status}`);
  const invoice = await invoiceShipment(tx, app.shipment_id, user, {
    charge_ids: [app.customer_charge_id],
    skip_outlays: true,
    override: p?.override === true || p?.override === 'true' || p?.override === '1',
    approved_voucher_id: p?.approved_voucher_id || undefined,
  });
  return {
    application: {
      id: app.id, applied_no: app.applied_no, bill_to: app.bill_to,
      customer_amount: app.customer_amount, customer_currency: app.customer_currency,
      customer_tariff_amount: app.customer_tariff_amount, customer_tariff_currency: app.customer_tariff_currency,
      customer_fx_rate: app.customer_fx_rate,
    },
    invoice,
  };
}

/** Register of every applied DEM/DET tariff with its slab breakdown, owner charge and customer charge. */
export async function listApplications(tx, q = {}) {
  return tx.q(
    `SELECT a.*, c.container_no, o.owner_code, s.job_no, fo.code office_code,
            ch.status charge_status, ch.direction charge_direction, ch.amount charge_amount,
            cu.code customer_code, cu.name customer_name,
            sc.charge_code customer_charge_code, sc.amount customer_charge_amount,
            sc.status customer_charge_status
       FROM cntr_det_applications a
       JOIN cntr_containers c ON c.id=a.container_id
       LEFT JOIN cntr_owners o ON o.id=a.owner_id
       LEFT JOIN shipments s ON s.id=a.shipment_id
       LEFT JOIN offices fo ON fo.id=a.office_id
       LEFT JOIN cntr_owner_charges ch ON ch.id=a.charge_id
       LEFT JOIN partners cu ON cu.id=a.customer_id
       LEFT JOIN shipment_charges sc ON sc.id=a.customer_charge_id
      WHERE ($1::bigint IS NULL OR a.container_id=$1)
        AND ($2::text IS NULL OR a.status=$2)
        AND ($4::int IS NULL OR a.office_id=$4)
      ORDER BY a.id DESC LIMIT $3`,
    [intOrNull(q.container_id), nullIf(q.status), Number(q.limit) || 100, intOrNull(q.office_id)]
  );
}

// ---------------------------------------------------------------- WAIVER / REDUCTION WORKFLOW (maker-checker)
// An applied tariff (cntr_det_applications) can be waived in full or reduced by a manager decision.
// Requesting records the ask (waiver_status=REQUESTED) without touching the posted charges.
// Approving (a different user, roles ADMIN/MANAGER — enforced by the route permission) applies the
// reduction: the owner charge's collectible amount is cut, the open customer SELL line is cut too,
// and a JOURNAL voucher records the write-off (best-effort; the reduction still stands without it).
const WAIVER_ACTIONS = ['REQUEST', 'APPROVE', 'REJECT'];
const waiverAudit = (tx, app, action, userId, before, after, note) => tx.run(
  `INSERT INTO voucher_audit_log(voucher_id, action, user_id, before_json, after_json, note)
   VALUES (NULL, $1, $2, $3, $4, $5)`,
  [`DET_WAIVER_${action}`, userId || null, JSON.stringify(before || {}), JSON.stringify(after || {}), note || `${app.applied_no}${action === 'REQUEST' ? ' waiver requested' : action === 'APPROVE' ? ' waiver approved' : ' waiver rejected'}`]
);
const openBalance = (amount, settled) => dec(amount) - dec(settled || 0);

/** Request waiving (full) or reducing (partial) an applied DEM/DET tariff. route: POST /api/containers/det-applications/:id/waive. */
export async function requestDetentionWaiver(tx, id, p, user) {
  const app = await tx.one(`SELECT * FROM cntr_det_applications WHERE id=$1`, [Number(id)]);
  assertOffice(user, app?.office_id, 'detention application');
  if (!app) fail(404, 'tariff application not found');
  if (app.status !== 'POSTED') fail(422, `application ${app.applied_no} is ${app.status}; only POSTED applications can be waived`);
  if (!app.charge_id) fail(422, `application ${app.applied_no} has no owner charge to waive`);
  if (app.waiver_status === 'REQUESTED') fail(409, `a waiver for ${app.applied_no} is already awaiting approval`);
  if (app.waiver_status === 'APPROVED') fail(409, `application ${app.applied_no} was already waived (${app.waiver_mode || 'FULL'})`);

  const mode = upperOr(p.mode || (p.amount === undefined || p.amount === '' || p.amount === null ? 'FULL' : 'PARTIAL'), 'FULL');
  if (!['FULL', 'PARTIAL'].includes(mode)) fail(422, 'mode must be FULL or PARTIAL');
  const reason = String(p.reason || '').trim();
  if (!reason) fail(422, 'reason is required for a waiver request');

  const charge = await tx.one(`SELECT * FROM cntr_owner_charges WHERE id=$1`, [app.charge_id]);
  if (!charge) fail(404, 'owner charge on the application not found');
  if (charge.status === 'CANCELLED') fail(409, `owner charge on ${app.applied_no} is CANCELLED`);
  const original = fmt(dec(charge.amount));
  const balance = openBalance(charge.amount, charge.settled_amount);
  if (balance <= 0n) fail(409, `owner charge on ${app.applied_no} is already fully settled`);

  let requested = balance;
  if (mode === 'PARTIAL') {
    requested = dec(p.amount || 0);
    if (requested <= 0n) fail(422, 'partial waiver amount must be > 0');
    if (requested > balance) fail(422, `waiver amount ${fmt(requested)} exceeds the open owner charge balance ${fmt(balance)}`);
  }

  const row = await tx.one(
    `UPDATE cntr_det_applications
        SET waiver_status='REQUESTED', waiver_mode=$2, waiver_requested_amount=$3, waiver_approved_amount=NULL,
            waiver_original_amount=$4, waiver_reason=$5, waiver_requested_by=$6, waiver_requested_at=now(),
            waiver_decided_by=NULL, waiver_decided_at=NULL, waiver_note=NULL, waiver_voucher_id=NULL
      WHERE id=$1 RETURNING *`,
    [app.id, mode, fmt(requested), original, reason, user?.id || null]
  );
  await waiverAudit(tx, app, 'REQUEST', user?.id, { waiver_status: app.waiver_status || 'NONE' }, { waiver_status: 'REQUESTED', mode, requested_amount: fmt(requested), original_amount: original, reason }, `${app.applied_no} ${mode} waiver of ${fmt(requested)} ${app.currency} requested: ${reason}`);
  return { application: row, requested_amount: fmt(requested), original_amount: original, mode, currency: app.currency, status: 'REQUESTED' };
}

/**
 * Manager decision: approve (apply the reduction) or reject the waiver request.
 * Maker-checker: the user who requested the waiver cannot approve or reject it (even an ADMIN).
 */
export async function decideDetentionWaiver(tx, id, p, user, approve = true) {
  const app = await tx.one(`SELECT * FROM cntr_det_applications WHERE id=$1`, [Number(id)]);
  assertOffice(user, app?.office_id, 'detention application');
  if (!app) fail(404, 'tariff application not found');
  if (app.waiver_status !== 'REQUESTED') fail(409, `application ${app.applied_no} has no waiver request awaiting approval (status ${app.waiver_status || 'NONE'})`);
  if (app.waiver_requested_by && user?.id && app.waiver_requested_by === user.id) fail(403, 'Maker-checker: the user who requested the waiver cannot decide on it');
  const note = nullIf(p?.note ?? p?.reason);

  if (!approve) {
    const row = await tx.one(
      `UPDATE cntr_det_applications SET waiver_status='REJECTED', waiver_decided_by=$2, waiver_decided_at=now(), waiver_note=$3 WHERE id=$1 RETURNING *`,
      [app.id, user?.id || null, note || 'Rejected']
    );
    await waiverAudit(tx, app, 'REJECT', user?.id, { waiver_status: 'REQUESTED' }, { waiver_status: 'REJECTED', note: note || 'Rejected' }, `${app.applied_no} waiver request rejected`);
    return { application: row, status: 'REJECTED', waiver_note: row.waiver_note };
  }

  if (!app.charge_id) fail(422, `application ${app.applied_no} has no owner charge to waive`);
  const charge = await tx.one(`SELECT * FROM cntr_owner_charges WHERE id=$1`, [app.charge_id]);
  if (!charge) fail(404, 'owner charge on the application not found');
  if (charge.status === 'CANCELLED') fail(409, `owner charge on ${app.applied_no} is CANCELLED`);
  const balance = openBalance(charge.amount, charge.settled_amount);
  if (balance <= 0n) fail(409, `owner charge on ${app.applied_no} is already fully settled`);
  const mode = app.waiver_mode || 'FULL';
  const approved = mode === 'FULL' ? balance : dec(app.waiver_requested_amount || 0);
  if (approved <= 0n) fail(422, 'approved waiver amount must be > 0');
  if (approved > balance) fail(422, `approved waiver ${fmt(approved)} exceeds the open owner charge balance ${fmt(balance)}`);

  const isFull = approved === balance;
  const chargeAmountBefore = dec(charge.amount);
  const wvChargeCode = app.charge_type === 'DEMURRAGE' ? 'DEM' : 'DET';
  const before = { charge_amount: fmt(chargeAmountBefore), settled_amount: fmt(dec(charge.settled_amount)), status: charge.status, waiver_status: 'REQUESTED' };
  let voucher = null;
  let journalNote = null;
  try {
    const vDate = todayStr();
    const fx = app.currency === 'USD' ? '1' : fmtRate(await fxRate(tx, app.currency, 'USD', vDate));
    const chargeCode = wvChargeCode;
    const cc = await tx.one(`SELECT rev_account, cost_account FROM charge_codes WHERE code=$1`, [chargeCode]);
    // A waiver reduces what we owe the owner: TO_OWNER (cost) -> Dr 2100 Trade payables / Cr cost account.
    // A FROM_OWNER (refund) charge is mirrored: Dr cost account / Cr 2100.
    const toOwner = charge.direction !== 'FROM_OWNER';
    const costAcctOnCredit = toOwner;
    const lines = [
      { account_code: '2100', debit: toOwner ? fmt(approved) : '0', credit: toOwner ? '0' : fmt(approved), description: `${chargeCode} waiver ${app.applied_no} — owner settlement reduced`, partner_id: charge.party_id || null, fx_rate: fx },
      { account_code: cc?.cost_account || '5110', debit: costAcctOnCredit ? '0' : fmt(approved), credit: costAcctOnCredit ? fmt(approved) : '0', description: `${chargeCode} waiver ${app.applied_no} — reversal of estimated cost`, shipment_id: app.shipment_id || null, fx_rate: fx },
    ];
    const v = await createPostedVoucher(tx, {
      voucher_type: 'JOURNAL', voucher_date: vDate, office_id: app.office_id || 1, currency: app.currency, fx_rate: fx,
      description: `${mode === 'FULL' ? 'Full' : 'Partial'} ${chargeCode} waiver ${app.applied_no} · ${app.container_no || ''}`.trim(),
      source_module: 'DET_WAIVER', source_ref: app.applied_no, shipment_id: app.shipment_id || null, partner_id: charge.party_id || null,
      created_by: user?.id, idempotency_key: `detwv:${app.id}`,
      metadata: { application_id: app.id, applied_no: app.applied_no, mode, approved_amount: fmt(approved), currency: app.currency },
    }, lines, user);
    voucher = v;
    journalNote = v.status === 'POSTED' ? `voucher ${v.voucher_no}` : `voucher ${v.voucher_no} (${v.status})`;
  } catch (e) {
    if (process.env.ERP_DEBUG) console.error('waiver voucher failed:', e);
    journalNote = `waiver voucher not posted: ${e.message}`;
  }

  const newAmount = dec(charge.amount) - approved;
  const newStatus = newAmount === 0n ? 'CANCELLED' : (dec(charge.settled_amount) > 0n ? 'PARTIAL' : 'OPEN');
  await tx.run(`UPDATE cntr_owner_charges SET amount=$2, status=$3 WHERE id=$1`, [charge.id, fmt(newAmount), newStatus]);
  // keep the owner charge's Job COST line in step (if the charge was pushed to a Job)
  if (charge.charge_id) await tx.run(`UPDATE shipment_charges SET amount=CASE WHEN amount > $2 THEN amount - $2 ELSE 0 END, unit_rate=CASE WHEN amount > $2 THEN amount - $2 ELSE 0 END WHERE id=$1 AND status NOT IN ('INVOICED','PAID','CANCELLED')`, [charge.charge_id, fmt(approved)]).catch(() => {});

  // customer leg: reduce the SELL line with the same ratio so the next invoice bills the reduced amount.
  // If the customer leg was already invoiced (INVOICED/PAID), the excess is credited back with a
  // CREDIT_NOTE voucher (Dr revenue + VAT / Cr AR) and the SELL line is cut to the remaining amount.
  let customer_charge = null;
  if (app.customer_charge_id) {
    const sc = await tx.one(`SELECT * FROM shipment_charges WHERE id=$1`, [app.customer_charge_id]);
    if (sc) {
      const scBefore = dec(sc.amount);
      const newCust = chargeAmountBefore > 0n ? divRound((scBefore * (chargeAmountBefore - approved) * 10000n) / chargeAmountBefore, 10000n) : scBefore;
      const excess = scBefore - newCust;
      const isOpen = sc.status === 'WIP' || sc.status === 'DISPUTED';
      if (excess <= 0n) {
        customer_charge = { id: sc.id, amount_before: fmt(scBefore), amount_after: fmt(scBefore), status: sc.status, credit_note: null };
      } else if (isOpen) {
        // open (WIP) line: just reduce it in place
        if (newCust <= 0n) {
          await tx.run(`UPDATE shipment_charges SET amount='0', unit_rate='0', status='CANCELLED', description = COALESCE(description,'') || $2 WHERE id=$1`, [sc.id, ` · waiver ${fmt(approved)} ${app.currency} (${app.applied_no})`]);
        } else {
          await tx.run(`UPDATE shipment_charges SET amount=$2, unit_rate=$2, description = COALESCE(description,'') || $3 WHERE id=$1`, [sc.id, fmt(newCust), ` · waiver ${fmt(approved)} ${app.currency} (${app.applied_no})`]);
        }
        await tx.run(`UPDATE cntr_det_applications SET customer_amount=$2 WHERE id=$1`, [app.id, fmt(newCust)]);
        customer_charge = { id: sc.id, amount_before: fmt(scBefore), amount_after: fmt(newCust), status: newCust <= 0n ? 'CANCELLED' : sc.status, credit_note: null };
      } else if (sc.status === 'INVOICED' || sc.status === 'PAID') {
        // already billed: credit the customer for the waived excess and cut the line to the remaining amount
        let creditNote = null;
        try {
          const s = await tx.one(`SELECT * FROM shipments WHERE id=$1`, [sc.shipment_id]);
          if (s) {
            const office = await tx.one(`SELECT * FROM offices WHERE id=$1`, [s.office_id]);
            const vatRate = dec(office?.vat_rate || 0);
            const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [sc.charge_code]);
            const revAcct = cc?.rev_account || '4130';
            const vat = cc?.is_taxable === false ? 0n : mulRate(excess, fmt(vatRate));
            const fx = fmtRate(s.exchange_rate_cust);
            const vDate = todayStr();
            const cnLines = [
              { account_code: revAcct, debit: fmt(excess), credit: '0', partner_id: s.customer_id, shipment_id: s.id, description: `DEM/DET waiver ${app.applied_no} — revenue credit ${sc.charge_code}` },
              { account_code: '1100', debit: '0', credit: fmt(excess + vat), partner_id: s.customer_id, shipment_id: s.id, description: `DEM/DET waiver ${app.applied_no} — customer credit` },
            ];
            if (vat > 0n) cnLines.push({ account_code: '2310', debit: fmt(vat), credit: '0', partner_id: s.customer_id, shipment_id: s.id, description: `Output VAT reversal ${wvChargeCode} waiver ${app.applied_no}`, tax_code: 'OUTPUT_VAT' });
            const cnVoucher = await createPostedVoucher(tx, {
              voucher_type: 'CREDIT_NOTE', voucher_date: vDate, office_id: s.office_id, currency: s.currency, fx_rate: fx,
              description: `Credit note — ${wvChargeCode} waiver ${app.applied_no} ${fmt(approved)} ${app.currency} on ${s.job_no}`,
              source_module: 'DET_WAIVER', source_ref: app.applied_no, shipment_id: s.id, partner_id: s.customer_id, created_by: user?.id,
              idempotency_key: `detwvcn:${app.id}`, metadata: { application_id: app.id, applied_no: app.applied_no, excess: fmt(excess), vat: fmt(vat) },
            }, cnLines, user);
            // negative SELL line tracking the credit note (already invoiced) so job costing stays in step
            if (cnVoucher.status === 'POSTED') {
              const sFx = dec(s.exchange_rate_cust || 1);
              await tx.run(
                `INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, jv_id, created_by)
                 VALUES ($1,$2,$3,'SELL','ACTUAL','ADJUSTMENT',$4,$5,1,$6,$6,$6,$7,1,$8,$9,'INVOICED',$10,$11)`,
                [s.id, sc.charge_code, `Credit note — ${wvChargeCode} waiver ${app.applied_no} on ${sc.charge_code} (${fmt(excess)} ${s.currency})`, cnVoucher.voucher_no, revAcct, fmt(-excess), s.currency, fmt(mulRate(-excess, fmt(sFx))), fmtRate(sFx), cnVoucher.id, user?.id || null]
              );
            }
            creditNote = { id: cnVoucher.id, voucher_no: cnVoucher.voucher_no, status: cnVoucher.status, amount: fmt(excess), vat: fmt(vat), currency: s.currency, total_credit: fmt(excess + vat) };
          }
        } catch (e) {
          if (process.env.ERP_DEBUG) console.error('waiver credit note failed:', e);
          creditNote = { error: `credit note not posted: ${e.message}` };
        }
        if (newCust <= 0n) {
          await tx.run(`UPDATE shipment_charges SET amount='0', unit_rate='0', status='CANCELLED', description = COALESCE(description,'') || $2 WHERE id=$1`, [sc.id, ` · waiver ${fmt(approved)} ${app.currency} (${app.applied_no})`]);
        } else {
          await tx.run(`UPDATE shipment_charges SET amount=$2, unit_rate=$2, description = COALESCE(description,'') || $3 WHERE id=$1`, [sc.id, fmt(newCust), ` · waiver ${fmt(approved)} ${app.currency} (${app.applied_no})`]);
        }
        await tx.run(`UPDATE cntr_det_applications SET customer_amount=$2 WHERE id=$1`, [app.id, fmt(newCust)]);
        customer_charge = { id: sc.id, amount_before: fmt(scBefore), amount_after: fmt(newCust), status: newCust <= 0n ? 'CANCELLED' : sc.status, credit_note: creditNote };
      } else {
        customer_charge = { id: sc.id, amount_before: fmt(scBefore), amount_after: fmt(scBefore), status: sc.status, credit_note: null, note: `customer charge is ${sc.status}; not changed` };
      }
    }
  }

  const journal = { charge_amount_before: before.charge_amount, charge_amount_after: fmt(newAmount), charge_status: newStatus, voucher_id: voucher?.id || null, voucher_no: voucher?.voucher_no || null, voucher_status: voucher?.status || null, note: journalNote, customer_charge };
  const row = await tx.one(
    `UPDATE cntr_det_applications
        SET waiver_status='APPROVED', waiver_approved_amount=$2, waiver_decided_by=$3, waiver_decided_at=now(), waiver_note=$4,
            waiver_voucher_id=$5, waiver_journal=$6::jsonb
      WHERE id=$1 RETURNING *`,
    [app.id, fmt(approved), user?.id || null, note || 'Approved', voucher?.id || null, JSON.stringify(journal)]
  );
  await waiverAudit(tx, app, 'APPROVE', user?.id, before, { waiver_status: 'APPROVED', approved_amount: fmt(approved), ...journal }, `${app.applied_no} ${mode} waiver of ${fmt(approved)} ${app.currency} approved${note ? `: ${note}` : ''}`);
  return { application: row, status: 'APPROVED', mode, approved_amount: fmt(approved), currency: app.currency, owner_charge: { id: charge.id, amount_before: before.charge_amount, amount_after: fmt(newAmount), status: newStatus }, customer_charge, voucher: voucher ? { id: voucher.id, voucher_no: voucher.voucher_no, status: voucher.status } : null, journal_note: journalNote };
}
export const approveDetentionWaiver = (tx, id, p, user) => decideDetentionWaiver(tx, id, p, user, true);
export const rejectDetentionWaiver = (tx, id, p, user) => decideDetentionWaiver(tx, id, p, user, false);

/** Waiver audit trail for one application (or the latest requests when no id is given). */
export async function listWaiverAudit(tx, q = {}) {
  return tx.q(
    `SELECT l.id, l.voucher_id, l.action, l.user_id, u.username, l.before_json, l.after_json, l.note, l.at
       FROM voucher_audit_log l LEFT JOIN users u ON u.id=l.user_id
      WHERE l.voucher_id IS NULL AND l.action LIKE 'DET_WAIVER_%'
        AND ($1::text IS NULL OR l.note LIKE $1)
        AND ($3::int IS NULL OR EXISTS (
              SELECT 1 FROM cntr_det_applications a
               WHERE a.office_id = $3
                 AND (l.note LIKE a.applied_no || ' %' OR l.note = a.applied_no)))
      ORDER BY l.id DESC LIMIT $2`,
    [q.applied_no ? `${q.applied_no} %` : null, Number(q.limit) || 100, intOrNull(q.office_id)]
  );
}

/** Pending waiver requests (manager queue) with container + amount context. */
export async function listPendingWaivers(tx, officeId = null) {
  return tx.q(
    `SELECT a.*, c.container_no, o.owner_code, s.job_no, fo.code office_code, ur.username requested_by_name
       FROM cntr_det_applications a
       JOIN cntr_containers c ON c.id=a.container_id
       LEFT JOIN cntr_owners o ON o.id=a.owner_id
       LEFT JOIN shipments s ON s.id=a.shipment_id
       LEFT JOIN offices fo ON fo.id=a.office_id
       LEFT JOIN users ur ON ur.id=a.waiver_requested_by
      WHERE a.waiver_status='REQUESTED' AND ($1::int IS NULL OR a.office_id=$1)
      ORDER BY a.waiver_requested_at DESC NULLS LAST, a.id DESC`,
    [officeId == null ? null : Number(officeId)]
  );
}

// ---------------------------------------------------------------- FREE-TIME EXPOSURE (alerts / dashboard)
const EXPOSURE_ACTIVE_EXCLUDED = ['RETIRED', 'EMPTY_RETURNED'];
const daysBetweenStr = (from, to) => Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/**
 * Free-time expiry alerts: every on-hire container whose `free_until` is within N days (default 7)
 * or already overdue, with the estimated DEM/DET exposure priced from the applicable slabs.
 *
 * Exposure is reported as a USD-equivalent amount (used for sorting and totals) plus the
 * original slab-currency amount per leg (DEMURRAGE + DETENTION, or the requested charge_type).
 * "Overdue by D days" on `as_of` means D chargeable days (day 1 = the day after free_until) priced
 * on the day tiers, with a container-type-specific slab preferred over the ALL-type fallback —
 * the same rule as quoteDetentionDemurrage(). Containers without a matching slab are still
 * listed (exposure 0, `pricing_note` explains why) so they are never hidden.
 */
export async function freeTimeExposure(tx, p = {}) {
  const asOf = dateOnly(p.as_of) || todayStr();
  const withinDays = p.within_days === undefined || p.within_days === '' || p.within_days === null ? 7 : Number(p.within_days);
  if (!Number.isInteger(withinDays) || withinDays < 0) fail(422, 'within_days must be a whole number >= 0');
  const includeAll = p.include_all === true || p.include_all === 'true' || p.include_all === '1';
  const chargeType = upperOr(p.charge_type) || null;
  if (chargeType && !TYPES.includes(chargeType)) fail(422, `charge_type must be one of ${TYPES.join(', ')}`);
  const limit = p.limit ? Number(p.limit) : 0;

  const rows = await tx.q(
    `SELECT c.id, c.container_no, c.container_type, c.status, c.free_until, c.current_office_id, c.shipment_id,
            o.code office_code, o.country AS office_country, s.job_no, s.pol, s.pod, a.code agent_code,
            ow.code owner_code, d.code depot_code
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
       LEFT JOIN partners a ON a.id=c.current_agent_id
       LEFT JOIN partners ow ON ow.id=c.owner_partner_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
      WHERE c.free_until IS NOT NULL
        AND NOT (c.status = ANY($1::text[]))
        AND ($2::int IS NULL OR c.current_office_id = $2)
      ORDER BY c.free_until, c.id`,
    [EXPOSURE_ACTIVE_EXCLUDED, intOrNull(p.office_id)]
  );
  const slabRows = await tx.q(
    `SELECT * FROM cntr_det_slabs WHERE active ORDER BY country_code, port_code, applies_to, container_type, from_day`
  );
  // country|port|charge_type -> slabs (all container types)
  const slabsByKey = new Map();
  for (const s of slabRows) {
    const k = `${s.country_code}|${s.port_code}|${s.applies_to}`;
    if (!slabsByKey.has(k)) slabsByKey.set(k, []);
    slabsByKey.get(k).push(s);
  }
  const fxCache = new Map();
  const toUsd = async (currency, amount) => {
    if (dec(amount) === 0n) return { usd: '0.0000', fx: '1', ok: true };
    if (currency === 'USD') return { usd: fmt(dec(amount)), fx: '1', ok: true };
    if (!fxCache.has(currency)) {
      try { fxCache.set(currency, fmtRate(await fxRate(tx, currency, 'USD', asOf))); } catch { fxCache.set(currency, null); }
    }
    const f = fxCache.get(currency);
    if (f === null) return { usd: '0.0000', fx: null, ok: false };
    return { usd: fmt(mulRate(fmt(dec(amount)), f)), fx: f, ok: true }; // fx is currency -> USD
  };

  const items = [];
  for (const c of rows) {
    const freeUntil = dateOnly(c.free_until);
    if (!freeUntil) continue;
    const daysLeft = daysBetweenStr(asOf, freeUntil); // negative = overdue
    const overdue = daysLeft < 0;
    const overdueDays = overdue ? -daysLeft : 0;
    const bucket = overdue ? 'OVERDUE' : daysLeft <= withinDays ? 'DUE_SOON' : 'UPCOMING';
    if (!includeAll && bucket === 'UPCOMING') continue;

    const country = c.office_country ? String(c.office_country).toUpperCase() : null;
    const containerType = String(c.container_type || 'ALL').toUpperCase();
    const jobRefs = [c.pol, c.pod].filter(Boolean).map((x) => String(x).toUpperCase());
    // Only UN/LOCODE-style hints (3-4 letters, or 5 with a city prefix like AEJEA / NLRTM) pick a tariff port;
    // free-text city names ("Jebel Ali", "Rotterdam") are ignored.
    const locodeHints = jobRefs.filter((ref) => /^[A-Z]{3,5}$/.test(ref));
    const legs = [];
    const notes = [];
    let exposureUsd = 0n;

    for (const type of chargeType ? [chargeType] : TYPES) {
      if (!country) { notes.push('no branch country to price the tariff'); continue; }
      const ports = slabRows
        .filter((s) => s.country_code === country && s.applies_to === type)
        .map((s) => s.port_code)
        .filter((v, i, a) => a.indexOf(v) === i);
      if (!ports.length) { notes.push(`no active ${type} slab for ${country}`); continue; }
      // Match the job's POL/POD UN/LOCODE or port code (POD DXB / AEJEA -> JEA) for ports that actually have a
      // slab for this charge type and country; without a job hint use the only tariff port of that country.
      let port = null;
      if (locodeHints.length) {
        const hits = [];
        for (const pc of ports) {
          const slabCodes = slabsByKey.get(`${country}|${pc}|${type}`)
            .flatMap((s) => (s.unlocode ? [String(s.unlocode).toUpperCase(), String(s.unlocode).toUpperCase().slice(-3), pc] : [pc]));
          if (locodeHints.some((ref) => slabCodes.includes(ref))) hits.push(pc);
        }
        if (hits.length === 1) port = hits[0];
      }
      if (!port && ports.length === 1) port = ports[0];
      if (!port) { notes.push(`multiple ${type} tariff ports for ${country} (${ports.join(', ')}); set the job POL/POD`); continue; }
      const slabs = slabsByKey.get(`${country}|${port}|${type}`) || [];
      const currency = slabs[0]?.currency || 'USD';

      if (!overdue) {
        legs.push({ charge_type: type, country_code: country, port_code: port, days_left: daysLeft, chargeable_days: 0, amount: '0.0000', currency, amount_usd: '0.0000', slab_breakdown: [] });
        continue;
      }
      // Price chargeable days 1..overdueDays on the tiers (specific container type preferred, ALL fallback).
      const used = [];
      let missingDay = 0;
      for (let day = 1; day <= overdueDays; day++) {
        const inSlab = (s) => day >= Number(s.from_day) && (s.to_day === null || day <= Number(s.to_day));
        const slab = slabs.find((s) => s.container_type === containerType && inSlab(s))
          || slabs.find((s) => s.container_type === 'ALL' && inSlab(s));
        if (!slab) { missingDay = day; break; }
        let entry = used.find((u) => u.id === slab.id);
        if (!entry) { entry = { id: slab.id, from_day: slab.from_day, to_day: slab.to_day, daily_rate: slab.daily_rate, container_type: slab.container_type, currency: slab.currency, first_day: day, days: 0 }; used.push(entry); }
        entry.days += 1;
        entry.last_day = day;
      }
      if (missingDay) { notes.push(`no ${type} slab for ${containerType} on chargeable day ${missingDay}`); continue; }
      const breakdown = used.map((u) => ({ from_day: u.from_day, to_day: u.to_day, container_type: u.container_type, daily_rate: u.daily_rate, days: u.days, day_from: u.first_day, day_to: u.last_day, amount: fmt(dec(u.daily_rate) * BigInt(u.days)) }));
      const legAmount = breakdown.reduce((a, b) => a + dec(b.amount), 0n);
      const conv = await toUsd(currency, fmt(legAmount));
      legs.push({ charge_type: type, country_code: country, port_code: port, days_left: daysLeft, chargeable_days: overdueDays, amount: fmt(legAmount), currency, amount_usd: conv.usd, fx_to_usd: conv.fx, slab_breakdown: breakdown });
      if (!conv.ok) notes.push(`no FX ${currency}->USD on ${asOf}; ${type} exposure not included in the USD total`);
      else exposureUsd += dec(conv.usd);
    }

    items.push({
      container_id: c.id, container_no: c.container_no, container_type: c.container_type, status: c.status,
      free_until: freeUntil, as_of: asOf, days_left: daysLeft, overdue, overdue_days: overdueDays, bucket,
      office_code: c.office_code || null, job_no: c.job_no || null, agent_code: c.agent_code || null,
      owner_code: c.owner_code || null, depot_code: c.depot_code || null, country_code: country,
      estimated_exposure_usd: fmt(exposureUsd), exposure_currency: 'USD', legs,
      pricing_note: notes.length ? notes.join('; ') : null,
    });
  }

  // Highest estimated exposure first; ties broken by most overdue, then earliest expiry.
  items.sort((a, b) => {
    const ea = dec(a.estimated_exposure_usd), eb = dec(b.estimated_exposure_usd);
    if (eb !== ea) return eb > ea ? 1 : -1;
    if (a.overdue_days !== b.overdue_days) return b.overdue_days - a.overdue_days;
    return a.free_until < b.free_until ? -1 : a.free_until > b.free_until ? 1 : a.container_no < b.container_no ? -1 : 1;
  });
  const overdueItems = items.filter((x) => x.bucket === 'OVERDUE');
  return {
    as_of: asOf, within_days: withinDays,
    count: items.length, overdue_count: overdueItems.length, due_soon_count: items.length - overdueItems.length,
    total_exposure_usd: fmt(items.reduce((a, x) => a + dec(x.estimated_exposure_usd), 0n)),
    overdue_exposure_usd: fmt(overdueItems.reduce((a, x) => a + dec(x.estimated_exposure_usd), 0n)),
    containers: limit > 0 ? items.slice(0, limit) : items,
  };
}
