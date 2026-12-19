// Demurrage & detention: tiered free-time slabs by country/port, quoted against a container
// and applied as a tariff: the container owner can be billed (cost), the customer can be
// billed on the Job ID (SELL), or both legs can be posted from one application.
import { dec, fmt, fmtRate, mulRate, divRate, rate } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getShipment } from '../core/masters.mjs';
import { fxRate } from '../core/gl.mjs';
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
  const application = await tx.one(
    `INSERT INTO cntr_det_applications(
       applied_no, container_id, owner_id, shipment_id, office_id, charge_type, country_code, port_code,
       container_type, free_days, start_date, end_date, total_days, chargeable_days, containers,
       currency, total, slabs_used, status, notes, created_by, bill_to, customer_id, customer_amount, customer_currency,
       customer_tariff_amount, customer_tariff_currency, customer_fx_rate
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,'QUOTED',$19,$20,$21,$22,$23,$24,
       $25,$26,$27) RETURNING *`,
    [
      appliedNo, c.id, owner?.id || null, shipmentId, p.office_id || c.current_office_id || null,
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
      office_id: p.office_id || c.current_office_id,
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
      ORDER BY a.id DESC LIMIT $3`,
    [intOrNull(q.container_id), nullIf(q.status), Number(q.limit) || 100]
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
