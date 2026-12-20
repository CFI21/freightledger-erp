// Rate cards & tariff agreements (Phase 4).
//
// A rate card is one buy (COST) or sell (SELL) rate agreed with a carrier / agent / vendor for one
// charge code on one trade lane (POL -> POD, optional container type), valid for a date window.
// A job booking matches the ACTIVE, in-window cards for its mode, service, direction, lane and
// container type (weight-basis cards for AIR / OCEAN_LCL), preferring the card agreed with the job's
// carrier/agent over a generic market card. Matched cards prefill the booking's estimated charges
// (tagged source_type = 'RATE_CARD', source_ref = 'RATE_CARD:<card_no>:<SELL|COST>').
import { dec, fmt, fmtRate, mulRate, divRate, divRound, rate, invRate, toIsoDate, today } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getOffice, getPartner, getShipment } from '../core/masters.mjs';
import { addShipmentCharge } from './ops.mjs';

export const RATE_MODES = ['SEA', 'AIR', 'LOGISTICS', 'WM', 'CUSTOMS'];
export const RATE_SERVICES = ['OCEAN_FCL', 'OCEAN_LCL', 'AIR', 'ROAD', 'WAREHOUSE', 'CUSTOMS'];
export const SERVICE_BY_MODE = { SEA: 'OCEAN_FCL', AIR: 'AIR', LOGISTICS: 'ROAD', WM: 'WAREHOUSE', CUSTOMS: 'CUSTOMS' };
export const FREIGHT_BY_MODE = { SEA: 'OFR', AIR: 'AFR', LOGISTICS: 'TRK', WM: 'STOR', CUSTOMS: 'CLR' };
const BASES = ['UNIT', 'W_M', 'KG', 'BL'];
const WEIGHT_BASES = ['W_M', 'KG', 'BL']; // priced per chargeable unit (weight / CBM / volume) instead of per container
const LAYERS = ['SELL', 'COST'];
const DIRECTIONS = ['EXPORT', 'IMPORT', 'ANY'];
const iso = (v) => (v == null || v === '' ? null : toIsoDate(v));
const validDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const normPort = (v) => (v == null ? '' : String(v).trim().toUpperCase().replace(/\s+/g, ' '));
const nonNeg = (v, name) => {
  const d = dec(v);
  if (d < 0n) fail(422, `${name} must not be negative`);
  return d;
};

/**
 * Register a rate card. One row = one rate line (charge code + layer + lane + validity).
 * Fields: title, mode, service_type, direction, layer, partner_id, pol, pod, container_type,
 *         charge_code, description, pricing_basis, qty, unit_rate, currency, min_charge,
 *         valid_from, valid_to, notes.
 */
export async function createRateCard(tx, p, user) {
  const mode = String(p.mode || '').toUpperCase();
  if (!RATE_MODES.includes(mode)) fail(422, `mode must be one of ${RATE_MODES.join(', ')}`);
  const serviceType = String(p.service_type || SERVICE_BY_MODE[mode]).toUpperCase();
  if (!RATE_SERVICES.includes(serviceType)) fail(422, `unsupported service_type ${serviceType}`);
  if (mode === 'AIR' && serviceType !== 'AIR') fail(422, 'AIR rate cards require service_type AIR');
  if (mode === 'SEA' && !['OCEAN_FCL', 'OCEAN_LCL'].includes(serviceType)) fail(422, 'SEA rate cards require OCEAN_FCL or OCEAN_LCL');
  if (mode === 'LOGISTICS' && serviceType !== 'ROAD') fail(422, 'LOGISTICS rate cards require service_type ROAD');
  if (mode === 'WM' && serviceType !== 'WAREHOUSE') fail(422, 'WM rate cards require service_type WAREHOUSE');
  if (mode === 'CUSTOMS' && serviceType !== 'CUSTOMS') fail(422, 'CUSTOMS rate cards require service_type CUSTOMS');
  const direction = String(p.direction || 'ANY').toUpperCase();
  if (!DIRECTIONS.includes(direction)) fail(422, `direction must be one of ${DIRECTIONS.join(', ')}`);
  const layer = String(p.layer || 'SELL').toUpperCase();
  if (!LAYERS.includes(layer)) fail(422, 'layer must be SELL or COST');
  const chargeCode = String(p.charge_code || '').toUpperCase();
  const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [chargeCode]);
  if (!cc) fail(422, `unknown charge_code ${p.charge_code || '(empty)'}`);
  const basis = String(p.pricing_basis || 'UNIT').toUpperCase();
  if (!BASES.includes(basis)) fail(422, `pricing_basis must be one of ${BASES.join(', ')}`);
  // UNIT cards always price ONE unit (one container / one chargeable kg / one shipment): the
  // "for N units" price list (qty > 1) is only meaningful for weight-basis cards (e.g. USD 120 / 1000 kg).
  if (basis === 'UNIT' && p.qty !== undefined && p.qty !== null && p.qty !== '' && dec(p.qty) !== dec(1)) {
    fail(422, 'UNIT cards are priced per single unit (qty = 1): put the per-container / per-shipment rate in unit_rate');
  }
  if (p.unit_rate === undefined || p.unit_rate === null || p.unit_rate === '') fail(422, 'unit_rate is required');
  const unitRate = nonNeg(p.unit_rate, 'unit_rate');
  const qty = basis === 'UNIT' || p.qty === undefined || p.qty === null || p.qty === '' ? dec(1) : nonNeg(p.qty, 'qty');
  if (qty <= 0n) fail(422, 'qty must be greater than zero');
  const minCharge = p.min_charge === undefined || p.min_charge === null || p.min_charge === '' ? 0n : nonNeg(p.min_charge, 'min_charge');
  const currency = String(p.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) fail(422, 'currency must be a 3-letter ISO code');
  const validFrom = iso(p.valid_from) || today();
  if (!validDate(validFrom)) fail(422, 'valid_from must be a date (YYYY-MM-DD)');
  const validTo = iso(p.valid_to);
  if (validTo && !validDate(validTo)) fail(422, 'valid_to must be a date (YYYY-MM-DD) or blank (open-ended)');
  if (validTo && validTo < validFrom) fail(422, 'valid_to must not be before valid_from');
  let partnerId = null;
  if (p.partner_id !== undefined && p.partner_id !== null && p.partner_id !== '') {
    partnerId = (await getPartner(tx, p.partner_id)).id;
  }
  let containerType = p.container_type ? String(p.container_type).trim().toUpperCase() : null;
  if (containerType === 'ALL' || containerType === 'ANY') containerType = null;
  // weight-basis cards carry a basis marker (LCL / KG / BL / W/M) in container_type; pricing_basis is the source of truth
  if (basis !== 'UNIT' && containerType && isBasisType(containerType)) containerType = null;
  const title = String(p.title || '').trim()
    || `${chargeCode} ${mode}${serviceType !== SERVICE_BY_MODE[mode] ? ' ' + serviceType : ''} ${layer}`.trim();
  const description = String(p.description || '').trim() || cc.description;
  const pol = String(p.pol || '').trim() || null;
  const pod = String(p.pod || '').trim() || null;
  // Phase 5: scoped (non-ADMIN) users always register cards for their own office; ADMIN may target any office or
  // leave office_id blank for a group-wide (all offices) card.
  let officeId = null;
  if (user?.role !== 'ADMIN' && user?.office_id != null) {
    officeId = Number(user.office_id);
  } else if (p.office_id !== undefined && p.office_id !== null && p.office_id !== '') {
    officeId = (await getOffice(tx, p.office_id)).id;
  }
  const n = await tx.val(`SELECT COUNT(*)::int FROM rate_cards`);
  const cardNo = `RC-${new Date().getFullYear()}-${String(Number(n) + 1).padStart(4, '0')}`;
  const row = await tx.one(
    `INSERT INTO rate_cards(card_no, title, mode, service_type, direction, layer, partner_id, pol, pod, container_type,
        charge_code, description, pricing_basis, qty, unit_rate, currency, min_charge, valid_from, valid_to, status, notes, created_by, office_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'ACTIVE',$20,$21,$22) RETURNING *`,
    [cardNo, title, mode, serviceType, direction, layer, partnerId, pol, pod, containerType,
     chargeCode, description, basis, fmt(qty), fmt(unitRate), currency, fmt(minCharge), validFrom, validTo,
     p.notes || null, user?.id || null, officeId]
  );
  // the card is written for its valid_from window: its status is read as of valid_from (not today)
  return { ...formatCard(row, iso(row.valid_from)), card: formatCard(row, iso(row.valid_from)) };
}

/** Cancel (soft-disable) a rate card. Cancelled cards are never matched again. */
export async function cancelRateCard(tx, idOrCardNo, user = null) {
  const cur = await tx.one(`SELECT * FROM rate_cards WHERE id = $1 OR card_no = $2`, [Number(idOrCardNo) || -1, String(idOrCardNo)]);
  if (!cur) fail(404, `rate card ${idOrCardNo} not found`);
  // Per-office scoping: a scoped user cannot cancel rates owned by another office (group-wide cards included unless ADMIN).
  if (user && user.role !== 'ADMIN' && user.office_id != null && (cur.office_id == null || Number(cur.office_id) !== Number(user.office_id))) {
    fail(403, `OFFICE_SCOPE: rate card ${cur.card_no} belongs to another office`);
  }
  if (cur.status === 'CANCELLED') fail(409, `rate card ${cur.card_no} is already cancelled`);
  const row = await tx.one(`UPDATE rate_cards SET status='CANCELLED', updated_at=now() WHERE id=$1 RETURNING *`, [cur.id]);
  return { ...formatCard(row), card: formatCard(row) };
}

/**
 * List rate cards. Optional filters: mode / service_type / direction / layer / partner_id / status /
 * active_only (ACTIVE + in window as of `as_of`) / q / as_of (YYYY-MM-DD, default today) / limit.
 * The `status` returned is effective as of the date: ACTIVE, SCHEDULED (starts later), EXPIRED or CANCELLED.
 */
export async function listRateCards(tx, q = {}) {
  const asOf = iso(q.as_of) || today();
  const activeOnly = q.active_only === true || q.active_only === 'true' || q.active_only === '1';
  const rows = await tx.q(
    `SELECT rc.*, p.name AS partner_name, p.code AS partner_code
       FROM rate_cards rc LEFT JOIN partners p ON p.id = rc.partner_id
      WHERE ($1::text IS NULL OR rc.mode = $1)
        AND ($2::text IS NULL OR rc.service_type = $2)
        AND ($3::text IS NULL OR rc.direction = $3)
        AND ($4::text IS NULL OR rc.layer = $4)
        AND ($5::int IS NULL OR rc.partner_id = $5)
        AND ($6::boolean IS NOT TRUE OR (rc.status = 'ACTIVE' AND rc.valid_from <= $8::date AND (rc.valid_to IS NULL OR rc.valid_to >= $8::date)))
        AND ($7::text IS NULL OR rc.card_no ILIKE '%' || $7 || '%' OR rc.title ILIKE '%' || $7 || '%' OR rc.charge_code ILIKE '%' || $7 || '%'
             OR p.name ILIKE '%' || $7 || '%' OR rc.pol ILIKE '%' || $7 || '%' OR rc.pod ILIKE '%' || $7 || '%')
        AND ($10::int IS NULL OR rc.office_id IS NULL OR rc.office_id = $10)
      ORDER BY rc.mode, rc.service_type, rc.direction, rc.layer, rc.pol NULLS FIRST, rc.pod NULLS FIRST, rc.valid_from DESC, rc.id DESC
      LIMIT $9`,
    [
      q.mode ? String(q.mode).toUpperCase() : null,
      q.service_type ? String(q.service_type).toUpperCase() : null,
      q.direction ? String(q.direction).toUpperCase() : null,
      q.layer ? String(q.layer).toUpperCase() : null,
      q.partner_id === undefined || q.partner_id === null || q.partner_id === '' ? null : Number(q.partner_id),
      activeOnly,
      q.q || null,
      asOf,
      Number(q.limit) || 300,
      q.office_id === undefined || q.office_id === null || q.office_id === '' ? null : Number(q.office_id),
    ]
  );
  return rows.map((r) => formatCard(r, asOf));
}

/** Get one card by id or number (404 when unknown). */
export async function getRateCard(tx, idOrCardNo) {
  const row = await tx.one(
    `SELECT rc.*, p.name AS partner_name, p.code AS partner_code FROM rate_cards rc LEFT JOIN partners p ON p.id = rc.partner_id
      WHERE rc.id = $1 OR rc.card_no = $2`, [Number(idOrCardNo) || -1, String(idOrCardNo)]);
  if (!row) fail(404, `rate card ${idOrCardNo} not found`);
  return formatCard(row);
}

function formatCard(r, asOf = today()) {
  const from = iso(r.valid_from);
  const to = iso(r.valid_to);
  const status = r.status !== 'ACTIVE' ? r.status : (from > asOf ? 'SCHEDULED' : (to && to < asOf ? 'EXPIRED' : 'ACTIVE'));
  return {
    id: Number(r.id), card_no: r.card_no, title: r.title,
    mode: r.mode, service_type: r.service_type, direction: r.direction, layer: r.layer,
    partner_id: r.partner_id, partner_name: r.partner_name || null, partner_code: r.partner_code || null,
    office_id: r.office_id == null ? null : Number(r.office_id),
    pol: r.pol, pod: r.pod, container_type: r.container_type,
    charge_code: r.charge_code, description: r.description,
    pricing_basis: r.pricing_basis, qty: fmt(r.qty), unit_rate: fmt(r.unit_rate), currency: r.currency, min_charge: fmt(r.min_charge),
    valid_from: from, valid_to: to, status, stored_status: r.status,
    notes: r.notes, created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at,
  };
}

/** Normalise a booking payload (or a persisted job) into the context rate cards match against. */
export function jobContext(p = {}) {
  const mode = String(p.mode || '').toUpperCase() || null;
  return {
    mode,
    service_type: String(p.service_type || (mode ? SERVICE_BY_MODE[mode] : '') || '').toUpperCase() || null,
    direction: String(p.direction || 'EXPORT').toUpperCase(),
    partner_id: p.carrier_id || p.partner_id || null,
    office_id: p.office_id === undefined || p.office_id === null || p.office_id === '' ? null : Number(p.office_id) || null,
    pol: p.pol || p.origin || null,
    pod: p.pod || p.destination || null,
    container_type: p.container_type ? String(p.container_type).toUpperCase() : null,
    containers: Number(p.containers) || 0,
    chargeable_weight: Number(p.chargeable_weight) || 0,
    gross_weight: Number(p.gross_weight) || 0,
    volume_cbm: Number(p.volume_cbm) || 0,
    currency: String(p.currency || 'USD').toUpperCase(),
    fx_rate: p.fx_rate || '1',
    date: iso(p.booking_date) || today(),
  };
}

/** Is the job a weight/volume-basis job (AIR, or SEA LCL container type)? */
const isWeightJob = (job) => job.mode === 'AIR' || job.service_type === 'OCEAN_LCL' || job.container_type === 'LCL';
const isWeightCard = (card) => WEIGHT_BASES.includes(String(card.pricing_basis || '').toUpperCase());
const isUnitCardForJob = (card, job) => {
  // A per-unit card is quantified per container for FCL sea, per chargeable weight for air. Weight-basis pricing (W_M/KG/BL) covers the rest.
  if (isWeightCard(card)) return isWeightJob(job);
  return true;
};
const containerFits = (cardType, jobType) => {
  const ct = cardType ? String(cardType).toUpperCase() : null;
  const isBasisType = ct === 'LCL' || ct === 'KG' || ct === 'BL' || ct === 'W/M';
  if (isBasisType) return true; // basis marker, not a physical container type (weight-job check already applied)
  if (!ct) return true; // card fits any container type
  return !!jobType && ct === String(jobType).toUpperCase();
};
const portFits = (cardPort, jobPort) => !cardPort || (!!jobPort && normPort(cardPort) === normPort(jobPort));

/** Units a matched card is quantified over for this job. */
const CARD_BASIS_TYPES = ['LCL', 'KG', 'BL', 'W/M'];
const cardHasContainerType = (card) => !!card.container_type && !CARD_BASIS_TYPES.includes(String(card.container_type).toUpperCase());
function quantify(card, job, isFreightCard = false) {
  const cardIsContainerTyped = cardHasContainerType(card);
  let qty = 0;
  switch (String(card.pricing_basis || 'UNIT').toUpperCase()) {
    case 'W_M': qty = job.volume_cbm; break;
    case 'KG': qty = job.chargeable_weight || job.gross_weight; break;
    case 'BL': qty = 1; break;
    default:
      // UNIT: a freight card is per container (SEA) / per chargeable kg (AIR); every other charge
      // (THC, DOC, CLR, ...) is a per-shipment charge when the job has no container count to multiply
      // (preview may not know the container list yet).
      // container-typed UNIT cards (40HC, 20GP...) are per-container rates; untyped cards are per shipment.
      if (job.mode === 'SEA' && job.containers > 0 && (isFreightCard || cardIsContainerTyped)) qty = job.containers;
      else if (job.mode === 'AIR' && isFreightCard) qty = job.chargeable_weight || job.gross_weight;
      else qty = 1;
  }
  return qty;
}

/**
 * Find the card that prices each estimate bucket of a job.
 * Buckets: SELL:freight / COST:freight (the mode's freight code) and SELL:local / COST:local (any other charge code).
 * Filters: ACTIVE status, mode + service_type, direction (exact or ANY), validity window containing the job date,
 *          lane (pol/pod: card port must equal the job's port, a blank card port is a wildcard), container type,
 *          and partner (the job's carrier/agent card, or a generic card with no partner).
 * Winner per bucket: partner-specific > exact container type > direction-specific > newest valid_from > newest id.
 * opts.ignore = { 'SELL:freight': true, ... } skips buckets the user filled in manually.
 */
export async function matchRateCards(tx, p = {}, opts = {}) {
  const job = jobContext(p);
  const asOf = job.date;
  const ignore = opts.ignore || {};
  const base = { job, groups: {}, warnings: [], cards_considered: 0 };
  if (!job.mode) { base.warnings.push('job mode missing — no rate card matched'); return base; }
  const cards = await tx.q(
    `SELECT rc.*, p.name AS partner_name, p.code AS partner_code
       FROM rate_cards rc LEFT JOIN partners p ON p.id = rc.partner_id
      WHERE rc.status = 'ACTIVE'
        AND rc.mode = $1 AND rc.service_type = $2
        AND (rc.direction = $3 OR rc.direction = 'ANY')
        AND (rc.valid_to IS NULL OR rc.valid_to >= $4::date)
        AND (rc.partner_id = $5 OR rc.partner_id IS NULL)
        AND ($6::int IS NULL OR rc.office_id IS NULL OR rc.office_id = $6::int)
      ORDER BY rc.id`,
    [job.mode, job.service_type, job.direction, asOf, job.partner_id, job.office_id]
  );
  base.cards_considered = cards.length;
  const freightCode = FREIGHT_BY_MODE[job.mode];
  const weightJob = isWeightJob(job);
  const candidates = { 'SELL:freight': [], 'COST:freight': [], 'SELL:local': [], 'COST:local': [] };
  for (const row of cards) {
    const card = formatCard(row, asOf);
    if (!portFits(card.pol, job.pol) || !portFits(card.pod, job.pod)) continue;
    if (!containerFits(card.container_type, job.container_type)) continue;
    if (!isUnitCardForJob(card, job)) continue;
    // Validity window: a card that has not started yet (valid_from > as-of) is listed as a reference only.
    if (card.valid_from && String(card.valid_from).slice(0, 10) > String(asOf).slice(0, 10)) {
      (base.scheduled || (base.scheduled = [])).push({ card_no: card.card_no, title: card.title, valid_from: card.valid_from, layer: card.layer, charge_code: card.charge_code, unit_rate: card.unit_rate, currency: card.currency, partner_id: card.partner_id, partner_name: card.partner_name || null, office_id: card.office_id });
      continue;
    }
    const isFreightCard = card.charge_code === FREIGHT_BY_MODE[job.mode];
    if (quantify(card, job, isFreightCard) <= 0) continue; // job lacks the measure the card is priced on
    if (isWeightCard(card) && !weightJob) continue;
    const isFreight = card.charge_code === freightCode;
    candidates[`${card.layer}:${isFreight ? 'freight' : 'local'}`].push({ card });
  }
  const score = ({ card }) => [
    card.partner_id && Number(card.partner_id) === Number(job.partner_id) ? 1 : 0,
    // exact container type beats an untyped card; a weight-basis card is the opposite (it fits a weight job, typed cards do not)
    card.container_type && job.container_type && String(card.container_type).toUpperCase() === job.container_type ? 1 : 0,
    card.direction === job.direction ? 1 : 0,
    isWeightCard(card) ? 0 : 1, // typed per-unit cards (per container) over weight-basis when both fit
  ];
  for (const [bucket, list] of Object.entries(candidates)) {
    const scored = list.map((x) => ({ ...x, s: score(x) })).sort((a, b) =>
      (b.s[0] - a.s[0]) || (b.s[1] - a.s[1]) || (b.s[2] - a.s[2]) || (b.s[3] - a.s[3])
      || String(b.card.valid_from).localeCompare(String(a.card.valid_from)) || (b.card.id - a.card.id));
    // ALL fitting cards of the bucket are returned in rank order: the caller books the winner and, when the
    // winner is priced in a currency with no FX rate, falls back to the next candidate.
    if (scored.length) base.groups[bucket] = { card: scored[0].card, candidates: scored.map((x) => x.card) };
  }
  for (const k of Object.keys(base.groups)) if (ignore[k]) delete base.groups[k];
  return base;
}

function isBasisType(ct) { return CARD_BASIS_TYPES.includes(String(ct || '').toUpperCase()); }

/** Latest fx_rates row (currency -> USD) effective on or before the date. USD = 1. */
async function usdRates(tx, codes, asOf) {
  const out = {};
  for (const c of new Set(codes)) {
    if (!c || c === 'USD') { out[c] = rate(1); continue; }
    const r = await tx.one(
      `SELECT rate FROM fx_rates WHERE from_currency=$1 AND to_currency='USD' AND effective_date <= $2::date ORDER BY effective_date DESC LIMIT 1`,
      [c, asOf]
    );
    if (r && rate(r.rate) > 0n) out[c] = rate(r.rate);
  }
  return out;
}

/**
 * Price a job from its matched rate cards (read-only). One priced line per matched bucket:
 *   { bucket, layer, charge_code, description, pricing_basis, qty, unit_rate, currency (card ccy),
 *     amount_card_ccy, amount (job ccy), fx_used (card ccy -> job ccy), fx_missing, min_charge_applied,
 *     card_no, card_title, partner_name, valid_from, valid_to }
 * Line amount = qty x unit_rate / card qty (floored at min_charge), converted to the job currency.
 */
export async function priceJobFromRateCards(tx, p = {}, opts = {}) {
  const m = await matchRateCards(tx, p, opts);
  const job = m.job;
  const entries = Object.entries(m.groups);
  const fxRates = await usdRates(tx, entries.flatMap(([, g]) => g.candidates.map((c) => c.currency)), job.date);
  const jobFx = rate(job.fx_rate || '1'); // job currency -> USD (1 when job is in USD)
  const lines = [];
  const warnings = [...m.warnings];
  for (const [bucket, group] of entries) {
    const [layer] = bucket.split(':');
    // first candidate priceable in the job currency wins; cards without an FX rate are reported as skipped in warnings
    let picked = null;
    for (const cand of group.candidates) {
      if (cand.currency !== job.currency && !fxRates[cand.currency]) {
        warnings.push(`rate card ${cand.card_no} is priced in ${cand.currency}: no ${cand.currency}->USD FX rate configured — skipped`);
        if (!picked) {
          lines.push({ bucket, layer, charge_code: cand.charge_code, description: cand.description, pricing_basis: cand.pricing_basis,
            qty: fmt(dec(quantify(cand, job, cand.charge_code === FREIGHT_BY_MODE[job.mode]))), unit_rate: cand.unit_rate, currency: cand.currency,
            amount_card_ccy: null, min_charge_applied: false, card_no: cand.card_no, card_title: cand.title, partner_name: cand.partner_name || null,
            valid_from: cand.valid_from, valid_to: cand.valid_to, amount: null, fx_used: null, fx_missing: true });
        }
        continue;
      }
      picked = cand;
      break;
    }
    if (!picked) continue;
    const card = picked;
    const qty = quantify(card, job, card.charge_code === FREIGHT_BY_MODE[job.mode]);
    const cardQty = dec(card.qty) || dec(1);
    const perUnit = divRate(card.unit_rate, fmt(cardQty)); // unit_rate price list covers cardQty units
    let amtCard = divRound(perUnit * dec(qty), 10000n); // qty x price per unit: 4dp x 4dp -> 4dp
    const minCharge = dec(card.min_charge || 0);
    const minApplied = minCharge > 0n && amtCard < minCharge;
    if (minApplied) amtCard = minCharge;
    const common = {
      bucket, layer, charge_code: card.charge_code, description: card.description,
      pricing_basis: card.pricing_basis, qty: fmt(dec(qty)), unit_rate: card.unit_rate, currency: card.currency,
      amount_card_ccy: fmt(amtCard), min_charge_applied: minApplied,
      card_no: card.card_no, card_title: card.title, partner_name: card.partner_name || null,
      valid_from: card.valid_from, valid_to: card.valid_to,
    };
    if (card.currency === job.currency) {
      lines.push({ ...common, amount: fmt(amtCard), fx_used: '1', fx_missing: false });
      continue;
    }
    const usd = fxRates[card.currency];
    // card ccy -> USD -> job ccy; fx_used = card ccy -> job ccy
    const amtUsd = divRate(fmt(amtCard), fmtRate(usd));
    const amtJob = mulRate(amtUsd, jobFx);
    const fx = divRound(jobFx * invRate(usd), 100000000n); // card ccy -> job ccy = (job ccy->USD) x (1 / (card ccy->USD))
    lines.push({ ...common, amount: fmt(amtJob), fx_used: fmtRate(fx), fx_missing: false });
  }
  return { job, lines, warnings, matched: entries.length };
}

/** Sum priced lines per estimate bucket -> { est_sell_freight, est_buy_freight, est_sell_local, est_buy_local } (job ccy). */
export function estimateAmounts(lines) {
  const out = { est_sell_freight: dec(0), est_buy_freight: dec(0), est_sell_local: dec(0), est_buy_local: dec(0) };
  for (const l of lines) {
    if (l.fx_missing || l.amount == null) continue;
    out[`${l.layer === 'SELL' ? 'est_sell' : 'est_buy'}_${l.bucket.endsWith(':freight') ? 'freight' : 'local'}`] += dec(l.amount);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, fmt(v)]));
}

/** Preview for a prospective job payload (Create Job form): matched lines + the four estimate totals. */
export async function previewRateCards(tx, p = {}) {
  const priced = await priceJobFromRateCards(tx, p);
  // SCHEDULED cards (valid_from in the future) are surfaced only as a non-binding reference: they are
  // never applied to a quote / booking, and the estimates below only include binding lines.
  const future = (priced.scheduled || []).map((l) => ({ ...l, binding: false }));
  return { ...priced, future_lines: future, estimates: estimateAmounts(priced.lines) };
}

/** Context of a persisted job for rate-card matching (shipment + booking details + container list count). */
async function jobInputFromShipment(tx, s, p = {}) {
  const d = await tx.one(`SELECT * FROM shipment_booking_details WHERE shipment_id=$1`, [s.id]);
  const containers = Number(await tx.val(`SELECT COUNT(*)::int FROM cntr_containers WHERE shipment_id=$1`, [s.id])) || 0;
  return {
    mode: d?.mode, service_type: s.service_type, direction: d?.direction || 'EXPORT',
    carrier_id: p.carrier_id ?? d?.carrier_id ?? null,
    office_id: s.office_id ?? null,
    pol: p.pol ?? s.pol ?? s.origin, pod: p.pod ?? s.pod ?? s.destination,
    container_type: p.container_type ?? s.container_type ?? d?.container_type,
    containers, chargeable_weight: d?.chargeable_weight, gross_weight: d?.gross_weight, volume_cbm: d?.volume_cbm,
    currency: s.currency, fx_rate: s.fx_rate, booking_date: p.booking_date || iso(d?.booking_date) || iso(s.created_at),
  };
}

/** Preview a persisted job's rate-card pricing (GET /api/shipments/:id/rate-card-preview). */
export async function previewRateCardsForJob(tx, shipmentIdOrJob) {
  const s = await getShipment(tx, shipmentIdOrJob);
  return previewRateCards(tx, await jobInputFromShipment(tx, s));
}

/** RATE_CARD-sourced charge lines already on a job. */
export function existingRateCardCharges(tx, shipmentId) {
  return tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND source_type='RATE_CARD' AND status <> 'CANCELLED' ORDER BY id`, [shipmentId]);
}

/**
 * Apply rate cards to an existing job: adds the matched estimated charge lines that are not yet on the job.
 *  - a card already booked on the job (same card_no + layer) is skipped (idempotent)
 *  - manual estimate lines are never touched; RATE_CARD lines are only replaced when opts.replace = true
 *    (they are cancelled and the job estimate totals reduced before the new card line is added)
 * Returns { shipment_id, job_no, matched, booked: [...], skipped: [...], warnings, estimates, rate_card_charges: [...] }.
 */
export async function applyRateCardsToJob(tx, shipmentIdOrJob, p = {}, user) {
  const s = await getShipment(tx, shipmentIdOrJob);
  const priced = await priceJobFromRateCards(tx, await jobInputFromShipment(tx, s, p));
  const job = priced.job;
  const booked = [];
  const skipped = [];
  const freightCode = FREIGHT_BY_MODE[job.mode];
  for (const l of priced.lines) {
    const tag = `RATE_CARD:${l.card_no}:${l.layer}`;
    let existing = await existingRateCardCharges(tx, s.id);
    // replace: the newly priced card supersedes every earlier RATE_CARD estimate for the same layer + bucket
    // (freight vs local), including an older price of the same card (same card_no => same tag).
    const stale = p.replace
      ? existing.filter((e) => e.layer === l.layer && e.charge_type === 'ESTIMATED' && e.status === 'WIP'
        && ((l.bucket.endsWith(':freight') ? e.charge_code === freightCode : e.charge_code !== freightCode)))
      : [];
    if (existing.some((e) => e.source_ref === tag) && !stale.some((e) => e.source_ref === tag)) {
      skipped.push({ card_no: l.card_no, charge_code: l.charge_code, layer: l.layer, reason: 'already_booked' });
      continue;
    }
    if (l.fx_missing) {
      skipped.push({ card_no: l.card_no, charge_code: l.charge_code, layer: l.layer, reason: 'fx_missing' });
      continue;
    }
    if (stale.length) {
      for (const st of stale) {
        await tx.run(`UPDATE shipment_charges SET status='CANCELLED' WHERE id=$1`, [st.id]);
        const col = st.layer === 'SELL' ? 'sell_est_total' : 'buy_est_total';
        await tx.run(`UPDATE shipments SET ${col} = ${col} - $2, updated_at=now() WHERE id=$1`, [s.id, fmt(dec(st.amount))]);
      }
    }
    // Amounts: addShipmentCharge stores unit_rate/qty/amount in job currency; with doc_currency it converts via doc_fx_rate.
    // Here `amount` is already the job-currency line total, so post it as the amount in job ccy (doc_currency = job ccy, fx = 1)
    // and keep the rate-card pricing detail (card currency, converted card amount, fx) in the description-free columns.
    const c = await addShipmentCharge(tx, s.id, {
      charge_code: l.charge_code, layer: l.layer,
      description: `${l.description} [${l.card_no}]`,
      amount: l.amount,
      source_type: 'RATE_CARD',
      vendor_id: l.layer === 'COST' ? (job.partner_id || null) : null,
    }, user);
    await tx.run(
      `UPDATE shipment_charges SET source_ref=$2, amount_ccy=$3, doc_currency=$4, doc_fx_rate=$5, unit_rate=$6 WHERE id=$1`,
      [c.id, tag, l.amount_card_ccy, l.currency, l.fx_used, l.unit_rate]
    );
    booked.push({ id: c.id, card_no: l.card_no, charge_code: l.charge_code, layer: l.layer, description: l.description,
      qty: l.qty, unit_rate: l.unit_rate, card_currency: l.currency, amount_card_ccy: l.amount_card_ccy, amount: l.amount,
      fx_used: l.fx_used, min_charge_applied: l.min_charge_applied, source_ref: tag });
  }
  const after = await existingRateCardCharges(tx, s.id);
  return {
    shipment_id: s.id, job_no: s.job_no, matched: priced.matched, booked, skipped, warnings: priced.warnings,
    estimates: estimateAmounts(priced.lines),
    rate_card_charges: after.map((x) => ({ id: x.id, charge_code: x.charge_code, layer: x.layer, amount: x.amount, source_ref: x.source_ref, status: x.status })),
  };
}
