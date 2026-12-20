// LCL consolidation / co-load (Phase 4).
//
// A consolidation ("consol") groups several OCEAN_LCL house jobs (each with its own HBL, shipper and
// customer) under one MASTER container job: one MBL, one container, one carrier booking. The carrier /
// CFS charges for the master are allocated back to the houses pro-rata by W/M factor
// (W/M factor of a house = max(volume in CBM, 1000 kg-revenue-tons): 1 CBM = 1 W/M, 1000 kg = 1 W/M),
// the standard LCL revenue-ton allocation basis. Posting an allocation writes an estimated COST or SELL
// charge line (source_type = 'CONSOL') on every house job so each house's margin is true.
import { dec, fmt, fmtRate, sum, today, toIsoDate, rate, divRound, mulRate } from '../core/dec.mjs';
import { fail, json } from '../core/db.mjs';
import { getPartner, getShipment } from '../core/masters.mjs';
import { assertOffice } from '../core/scope.mjs';
import { addShipmentCharge, createShipment } from './ops.mjs';
import { createPostedVoucher } from '../core/gl.mjs';

export const CONSOL_TYPES = ['20GP', '40GP', '40HC', '45HC', 'OTHER'];
export const CONSOL_ALLOC_BASES = ['W_M', 'CBM', 'KG', 'EQUAL'];
const iso = (v) => (v == null || v === '' ? null : toIsoDate(v));
const validDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const nonNeg = (v, name) => { const d = dec(v ?? 0); if (d < 0n) fail(422, `${name} must not be negative`); return d; };

// ---------------------------------------------------------------- W/M maths
const KG_PER_WM = 1000; // 1 W/M = 1 CBM or 1000 kg, whichever is greater (revenue ton)
// Both arguments are 4dp-scaled BigInts: 1000 kg -> 1.0000 W/M (same scale), CBM kept as-is.
const wmExact = (cbm, kg) => (cbm > kg / 1000n ? cbm : kg / 1000n); // revenue ton = max(CBM, tonnes)

/** W/M factor of one cargo measure (4dp BigInt). */
export function wmFactor(volume_cbm, gross_weight_kg) {
  return wmExact(dec(volume_cbm || 0), dec(gross_weight_kg || 0));
}
/** W/M factor from already-parsed 4dp BigInt measures. */
const decimalFromWm = (cbm, kg) => wmExact(cbm, kg);

/** The measure a house contributes on the chosen allocation basis. */
function basisQty(basis, house) {
  switch (basis) {
    case 'W_M': return house.wm;
    case 'CBM': return dec(house.volume_cbm);
    case 'KG': return dec(house.gross_weight);
    case 'EQUAL': return dec(1);
    default: return house.wm;
  }
}

/** Pro-rata split of total over the houses on the basis; the rounding remainder lands on the last house with qty > 0. */
function splitAmount(total, qtyList) {
  const totQty = qtyList.reduce((a, b) => a + b, 0n);
  const out = qtyList.map(() => 0n);
  if (totQty <= 0n) return out;
  let acc = 0n;
  let lastPos = -1;
  qtyList.forEach((q, i) => {
    if (q <= 0n) return;
    const part = (total * q) / totQty; // floored to 4dp (decimals are 4dp scaled: integer division floors)
    out[i] = part;
    acc += part;
    lastPos = i;
  });
  if (lastPos >= 0) out[lastPos] += total - acc; // remainder (could be negative on rounding, never if total >= 0)
  return out;
}

// ---------------------------------------------------------------- houses
async function houseRows(tx, consolId) {
  return tx.q(
    `SELECT h.*, s.job_no, s.hbl_no AS job_hbl, s.customer_id, s.status AS shipment_status, s.currency AS job_currency,
            s.fx_rate AS job_fx_rate, s.pol AS job_pol, s.pod AS job_pod, p.name AS customer_name, p.code AS customer_code
       FROM lcl_consol_houses h
       JOIN shipments s ON s.id = h.shipment_id
       JOIN partners p ON p.id = s.customer_id
      WHERE h.consol_id = $1
      ORDER BY h.id`,
    [consolId]
  );
}

function formatHouse(h) {
  return {
    id: Number(h.id), consol_id: Number(h.consol_id), shipment_id: Number(h.shipment_id),
    job_no: h.job_no, hbl_no: h.hbl_no || h.job_hbl || null, customer_id: h.customer_id, customer_name: h.customer_name, customer_code: h.customer_code,
    packages: Number(h.packages), gross_weight: fmt(h.gross_weight), volume_cbm: fmt(h.volume_cbm),
    wm: fmt(dec(h.wm || 0)), cargo_desc: h.cargo_desc, notes: h.notes, shipment_status: h.shipment_status,
    added_at: h.added_at,
  };
}

/** Insert a house into a consolidation (caller has validated the job + measures). */
async function insertHouse(tx, consolId, shipmentId, m, user) {
  const D = (v) => (typeof v === 'bigint' ? v : dec(v || 0)); // already-parsed 4dp BigInt passes through
  const cbm = D(m.volume_cbm); const kg = D(m.gross_weight);
  return tx.one(
    `INSERT INTO lcl_consol_houses(consol_id, shipment_id, hbl_no, packages, gross_weight, volume_cbm, wm, cargo_desc, notes, added_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [consolId, shipmentId, m.hbl_no || null, Number(m.packages) || 0, fmt(kg), fmt(cbm),
     fmt(decimalFromWm(cbm, kg)), m.cargo_desc || null, m.notes || null, user?.id || null]
  );
}

/** Measures a house job brings by default: its booking details first, then its LCL warehouse receipts, then its latest freight booking (UI-created jobs). */
async function defaultHouseMeasures(tx, s) {
  const d = await tx.one(`SELECT * FROM shipment_booking_details WHERE shipment_id=$1`, [s.id]);
  const wh = await tx.one(`SELECT COALESCE(SUM(cbm),0) cbm, COALESCE(SUM(weight_kg),0) kg, COALESCE(SUM(qty_pieces),0) pieces, MAX(goods_desc) goods FROM wh_receipts WHERE shipment_id=$1 AND status <> 'RELEASED'`, [s.id]);
  const bk = await tx.one(`SELECT COALESCE(volume_cbm,0) cbm, COALESCE(gross_weight,0) kg, goods_desc FROM bookings WHERE shipment_id=$1 ORDER BY id DESC LIMIT 1`, [s.id]);
  const cbm = Number(d?.volume_cbm || 0) || Number(wh?.cbm || 0) || Number(bk?.cbm || 0) || 0;
  const kg = Number(d?.gross_weight || 0) || Number(wh?.kg || 0) || Number(bk?.kg || 0) || 0;
  return {
    hbl_no: d?.hbl_no || s.hbl_no || null,
    packages: d?.packages ?? (Number(wh?.pieces) || 0),
    gross_weight: kg, volume_cbm: cbm, cargo_desc: d?.cargo_desc || wh?.goods || bk?.goods_desc || null,
  };
}

// ---------------------------------------------------------------- creations
function normConsolType(v) {
  const t = String(v || '40HC').toUpperCase().replace(/\s+/g, '');
  const map = { '40': '40GP', '20': '20GP', '40HQ': '40HC', '45': '45HC' };
  const out = map[t] || t;
  if (!CONSOL_TYPES.includes(out)) fail(422, `container_type must be one of ${CONSOL_TYPES.join(', ')}`);
  return out;
}

/** Create an empty consolidation (header only). */
export async function createConsolidation(tx, p, user) {
  // scoped users always create consolidations for their own office
  let officeId = (user?.role !== 'ADMIN' && user?.office_id != null) ? Number(user.office_id) : (p.office_id || null);
  let carrierId = null;
  if (p.carrier_id) carrierId = (await getPartner(tx, p.carrier_id)).id;
  if (!officeId) {
    if (p.customer_id) officeId = (await getPartner(tx, p.customer_id)).office_id || 1;
    else officeId = await tx.val(`SELECT id FROM offices ORDER BY id LIMIT 1`);
  }
  if (!officeId) fail(422, 'office_id is required');
  const containerType = normConsolType(p.container_type);
  const ccy = String(p.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(ccy)) fail(422, 'currency must be a 3-letter ISO code');
  const fx = fmtRate(p.fx_rate || '1');
  const etd = iso(p.etd); const eta = iso(p.eta);
  if (etd && !validDate(etd)) fail(422, 'etd must be YYYY-MM-DD');
  if (eta && !validDate(eta)) fail(422, 'eta must be YYYY-MM-DD');
  if (etd && eta && eta < etd) fail(422, 'eta must not be before etd');
  const year = new Date().getFullYear();
  const n = await tx.val(`SELECT COUNT(*)::int FROM lcl_consol_jobs WHERE consol_no LIKE $1`, [`CL-${year}-%`]);
  const consolNo = `CL-${year}-${String(Number(n) + 1).padStart(4, '0')}`;
  const row = await tx.one(
    `INSERT INTO lcl_consol_jobs(consol_no, title, office_id, carrier_id, vessel_flight, voyage, mbl_no, pol, pod, container_type,
        capacity_cbm, max_weight_kg, etd, eta, currency, fx_rate, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
    [consolNo, p.title || null, officeId, carrierId, p.vessel_flight || null, p.voyage || null, p.mbl_no || null,
     p.pol || null, p.pod || null, containerType, fmt(nonNeg(p.capacity_cbm, 'capacity_cbm')), fmt(nonNeg(p.max_weight_kg, 'max_weight_kg')),
     etd, eta, ccy, fx, p.notes || null, user?.id || null]
  );
  return getConsolidation(tx, row.id);
}

/**
 * Assign a house job (OCEAN_LCL) to a consolidation.
 * Measures default from the job's booking details / warehouse receipts; anything given in p wins.
 * Validates: OPEN consol, house is OCEAN_LCL, not already consolidated elsewhere, the job is not itself the master,
 * capacity of the consolidation is not exceeded (when a capacity is set).
 */
export async function addHouseToConsolidation(tx, consolId, p, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  if (!p || p.shipment_id === undefined || p.shipment_id === null || p.shipment_id === '') fail(422, 'shipment_id is required');
  const s = await getShipment(tx, p.shipment_id);
  if (!s) fail(422, `shipment ${p.shipment_id} not found`);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  if (s.service_type !== 'OCEAN_LCL') fail(422, `job ${s.job_no} is ${s.service_type}: only OCEAN_LCL house jobs can go into an LCL consolidation`);
  if (['CANCELLED', 'CLOSED'].includes(s.status)) fail(409, `job ${s.job_no} is ${s.status}`);
  if (c.master_shipment_id && Number(c.master_shipment_id) === Number(s.id)) fail(422, `job ${s.job_no} is the consolidation's own master job; it cannot be added as a house`);
  const already = await tx.one(
    `SELECT h.consol_id, x.consol_no FROM lcl_consol_houses h JOIN lcl_consol_jobs x ON x.id = h.consol_id WHERE h.shipment_id = $1`, [s.id]);
  if (already) fail(409, `job ${s.job_no} is already in consolidation ${already.consol_no}`);
  const def = await defaultHouseMeasures(tx, s);
  // a blank form field means "use the job's own measure"; an explicit 0 means 0
  const pick = (v, d) => (v === undefined || v === null || v === '' ? (d ?? 0) : v);
  const m = {
    hbl_no: p.hbl_no || def.hbl_no || null,
    packages: pick(p.packages, def.packages),
    gross_weight: pick(p.gross_weight, def.gross_weight),
    volume_cbm: pick(p.volume_cbm, def.volume_cbm),
    cargo_desc: p.cargo_desc || def.cargo_desc || null,
    notes: p.notes || null,
  };
  const cbm = nonNeg(m.volume_cbm, 'volume_cbm'); const kg = nonNeg(m.gross_weight, 'gross_weight');
  m.volume_cbm = cbm; m.gross_weight = kg; // keep the parsed 4dp values for insertHouse (no re-parsing of BigInt)
  if ((p.packages != null && p.packages !== '' && Number(p.packages) < 0) || !Number.isFinite(Number(m.packages ?? 0))) fail(422, 'packages must be a non-negative whole number');
  if (cbm <= 0n && kg <= 0n) fail(422, 'volume_cbm or gross_weight is required (at least one positive measure) for the W/M allocation');
  // capacity guard: what is already in the consol + this house
  const cur = await tx.one(`SELECT COALESCE(SUM(volume_cbm),0) cbm, COALESCE(SUM(gross_weight),0) kg FROM lcl_consol_houses WHERE consol_id=$1`, [c.id]);
  if (Number(c.capacity_cbm) > 0 && Number(cur.cbm) + Number(fmt(cbm)) > Number(c.capacity_cbm)) {
    fail(422, `adding ${s.job_no} (${fmt(cbm)} CBM) exceeds consolidation capacity ${fmt(c.capacity_cbm)} CBM (loaded ${fmt(cur.cbm)} CBM)`);
  }
  if (Number(c.max_weight_kg) > 0 && Number(cur.kg) + Number(fmt(kg)) > Number(c.max_weight_kg)) {
    fail(422, `adding ${s.job_no} (${fmt(kg)} kg) exceeds consolidation weight limit ${fmt(c.max_weight_kg)} kg (loaded ${fmt(cur.kg)} kg)`);
  }
  const h = await insertHouse(tx, c.id, s.id, m, user);
  await tx.run(`UPDATE lcl_consol_jobs SET updated_at=now() WHERE id=$1`, [c.id]);
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CONSOL_ASSIGNED',$2,$3)`,
    [s.id, json({ consol_id: Number(c.id), consol_no: c.consol_no, wm: fmt(decimalFromWm(cbm, kg)) }), user?.id || null]);
  const rows = await houseRows(tx, c.id);
  return { consol_id: Number(c.id), consol_no: c.consol_no, house: formatHouse(rows.find((r) => Number(r.id) === Number(h.id))), house_count: rows.length };
}

/** Remove a house from an OPEN consolidation (posted allocation lines of the consol are re-balanced by clearPosting first). */
export async function removeHouseFromConsolidation(tx, consolId, shipmentId, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  const s = await getShipment(tx, shipmentId);
  if (!s) fail(404, `shipment ${shipmentId} not found`);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const h = await tx.one(`SELECT * FROM lcl_consol_houses WHERE consol_id=$1 AND shipment_id=$2`, [c.id, s.id]);
  if (!h) fail(404, `job ${s.job_no} is not in consolidation ${c.consol_no}`);
  const posted = await tx.one(`SELECT COUNT(*)::int n FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND status='POSTED'`, [c.id]);
  if (Number(posted.n) > 0) fail(409, `consolidation ${c.consol_no} has posted cost allocations — reverse them before removing a house`);
  await tx.run(`DELETE FROM lcl_consol_houses WHERE id=$1`, [h.id]);
  await tx.run(`UPDATE lcl_consol_jobs SET updated_at=now() WHERE id=$1`, [c.id]);
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CONSOL_REMOVED',$2,$3)`,
    [s.id, json({ consol_id: Number(c.id), consol_no: c.consol_no }), user?.id || null]);
  return { consol_id: Number(c.id), consol_no: c.consol_no, removed: s.job_no };
}

/** Edit a house's measures (only while the consolidation is OPEN and nothing is posted). W/M re-computed. */
export async function updateHouse(tx, consolId, shipmentId, p, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  const s = await getShipment(tx, shipmentId);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const h = await tx.one(`SELECT * FROM lcl_consol_houses WHERE consol_id=$1 AND shipment_id=$2`, [c.id, s.id]);
  if (!h) fail(404, `job ${s.job_no} is not in consolidation ${c.consol_no}`);
  const posted = await tx.one(`SELECT COUNT(*)::int n FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND status='POSTED'`, [c.id]);
  if (Number(posted.n) > 0) fail(409, `consolidation ${c.consol_no} has posted cost allocations — reverse them before changing a house`);
  const cbm = p.volume_cbm != null && p.volume_cbm !== '' ? nonNeg(p.volume_cbm, 'volume_cbm') : dec(h.volume_cbm);
  const kg = p.gross_weight != null && p.gross_weight !== '' ? nonNeg(p.gross_weight, 'gross_weight') : dec(h.gross_weight);
  const pk = p.packages != null && p.packages !== '' ? Number(p.packages) : Number(h.packages);
  if (!Number.isFinite(pk) || pk < 0) fail(422, 'packages must be a non-negative whole number');
  if (cbm <= 0n && kg <= 0n) fail(422, 'volume_cbm or gross_weight must stay positive');
  await tx.run(
    `UPDATE lcl_consol_houses SET volume_cbm=$2, gross_weight=$3, packages=$4, wm=$5, hbl_no=COALESCE($6, hbl_no), cargo_desc=COALESCE($7, cargo_desc), notes=COALESCE($8, notes) WHERE id=$1`,
    [h.id, fmt(cbm), fmt(kg), Math.round(pk), fmt(decimalFromWm(cbm, kg)), p.hbl_no || null, p.cargo_desc || null, p.notes ?? null]
  );
  return getConsolidation(tx, c.id);
}

/**
 * Create the master container job of a consolidation: one FCL shipment (CL-... Job ID, MBL, container type,
 * carrier, route) in BOOKED status. It is the carrier-side job the carry charges sit on; the houses keep their
 * own customer pricing. Idempotent (409 when the consol already has a master job).
 */
export async function createMasterJob(tx, consolId, p = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  if (c.master_shipment_id) fail(409, `consolidation ${c.consol_no} already has master job ${c.master_job_no}`);
  const houses = await houseRows(tx, c.id);
  if (!houses.length) fail(422, 'add at least one house job before creating the master job');
  // customer of the master job: the consol's own customer, or the first house's customer (internal consolidation job)
  const customerId = p.customer_id || c.customer_id || houses[0].customer_id;
  const customer = await getPartner(tx, customerId);
  const containerType = c.container_type === 'OTHER' ? '40HC' : c.container_type;
  const year = new Date().getFullYear();
  const n = await tx.val(`SELECT COUNT(*)::int FROM shipments WHERE job_no LIKE $1`, [`SC-${year}-%`]);
  const jobNo = `SC-${year}-${String(n + 1).padStart(4, '0')}`;
  const s = await createShipment(tx, {
    job_no: jobNo, office_id: c.office_id, customer_id: customer.id, service_type: 'OCEAN_FCL', status: 'BOOKED',
    origin: c.pol || null, destination: c.pod || null, mbl_no: c.mbl_no || null, hbl_no: null,
    container_no: null, container_type: containerType, vessel: c.vessel_flight || null,
    pol: c.pol || null, pod: c.pod || null, etd: iso(c.etd), eta: iso(c.eta),
    currency: c.currency, fx_rate: c.fx_rate, exchange_rate_cust: c.fx_rate,
  }, user);
  await tx.one(
    `INSERT INTO shipment_booking_details(shipment_id, mode, direction, carrier_id, vessel_flight, voyage, mbl_no, container_type,
        packages, gross_weight, volume_cbm, cargo_desc, booking_date, etd, eta, notes, created_by)
     VALUES ($1,'SEA','EXPORT',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (shipment_id) DO NOTHING`,
    [s.id, c.carrier_id, c.vessel_flight, c.voyage, c.mbl_no, containerType,
     houses.reduce((a, h) => a + Number(h.packages || 0), 0), fmt(sum(houses.map((h) => h.gross_weight))),
     fmt(sum(houses.map((h) => h.volume_cbm))), `LCL consolidation ${c.consol_no}`,
     today(), iso(c.etd), iso(c.eta), `Master job for consolidation ${c.consol_no} (${houses.length} house jobs)`, user?.id || null]
  );
  await tx.one(`UPDATE lcl_consol_jobs SET master_shipment_id=$2, master_job_no=$3, updated_at=now() WHERE id=$1 RETURNING id`, [c.id, s.id, jobNo]);
  // link the consol record to its master job for lookups
  await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CONSOL_MASTER_CREATED',$2,$3)`,
    [s.id, json({ consol_id: Number(c.id), consol_no: c.consol_no, houses: houses.map((h) => h.job_no) }), user?.id || null]);
  return { consol_id: Number(c.id), consol_no: c.consol_no, master_shipment_id: s.id, master_job_no: s.job_no };
}

// ---------------------------------------------------------------- read
/** Full picture of one consolidation: header, houses with W/M shares, cost lines, totals, utilization. */
export async function getConsolidation(tx, idOrNo, user = null) {
  const c = await tx.one(
    `SELECT cl.*, p.name AS carrier_name, p.code AS carrier_code, o.code AS office_code, o.name AS office_name
       FROM lcl_consol_jobs cl JOIN offices o ON o.id = cl.office_id LEFT JOIN partners p ON p.id = cl.carrier_id
      WHERE cl.id = $1 OR cl.consol_no = $2`, [Number(idOrNo) || -1, String(idOrNo)]);
  if (!c) fail(404, `consolidation ${idOrNo} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  const rows = await houseRows(tx, c.id);
  const houses = rows.map(formatHouse);
  const totalWm = houses.reduce((a, h) => a + dec(h.wm), 0n);
  const totalCbm = houses.reduce((a, h) => a + dec(h.volume_cbm), 0n);
  const totalKg = houses.reduce((a, h) => a + dec(h.gross_weight), 0n);
  for (const h of houses) h.share_pct = totalWm > 0n ? Number((dec(h.wm) * 1000000n) / totalWm) / 10000 : 0;
  const allocs = await tx.q(
    `SELECT a.*, p.name AS vendor_name FROM lcl_consol_cost_alloc a LEFT JOIN partners p ON p.id=a.vendor_id WHERE a.consol_id=$1 ORDER BY a.id`, [c.id]);
  const lines = await tx.q(
    `SELECT l.*, s.job_no FROM lcl_consol_alloc_lines l JOIN shipments s ON s.id=l.shipment_id WHERE l.consol_id=$1 ORDER BY l.alloc_id, l.id`, [c.id]);
  const allocOut = allocs.map((a) => ({
    id: Number(a.id), charge_code: a.charge_code, layer: a.layer, description: a.description, vendor_id: a.vendor_id, vendor_name: a.vendor_name,
    currency: a.currency, total_amount: fmt(a.total_amount), basis: a.basis, total_wm: fmt(a.total_wm), status: a.status,
    source_ref: a.source_ref, posted_at: a.posted_at, reversed_at: a.reversed_at,
    lines: lines.filter((l) => Number(l.alloc_id) === Number(a.id)).map((l) => ({
      shipment_id: Number(l.shipment_id), job_no: l.job_no, basis_qty: fmt(l.basis_qty), share_pct: Number(l.share_pct),
      amount: fmt(l.amount), charge_id: l.charge_id ? Number(l.charge_id) : null,
    })),
  }));
  // master job figures (if the master job exists): its live COST lines are what gets allocated
  let master = null; let masterCharges = [];
  if (c.master_shipment_id) {
    masterCharges = await tx.q(
      `SELECT id, layer, charge_code, description, charge_type, status, qty, unit_rate, amount, amount_base, vendor_id, doc_currency, source_type
         FROM shipment_charges WHERE shipment_id=$1 AND status <> 'CANCELLED' ORDER BY id`, [c.master_shipment_id]);
    const all = await tx.q(`SELECT id, layer, charge_code, amount, status, source_type FROM shipment_charges WHERE shipment_id=$1 ORDER BY id`, [c.master_shipment_id]);
    master = { shipment_id: Number(c.master_shipment_id), job_no: c.master_job_no, charges: masterCharges.map((x) => ({ ...x, id: Number(x.id), amount: fmt(x.amount), amount_base: fmt(x.amount_base), unit_rate: fmt(x.unit_rate), qty: fmt(x.qty) })), all_charges: all.length };
  }
  const allocatedTotal = allocOut.filter((a) => a.status !== 'REVERSED' && a.layer === 'COST').reduce((a, x) => a + Number(x.total_amount), 0);
  const postedTotal = allocOut.filter((a) => a.status === 'POSTED' && a.layer === 'COST').reduce((a, x) => a + Number(x.total_amount), 0);
  const capCbm = Number(c.capacity_cbm || 0); const capKg = Number(c.max_weight_kg || 0);
  return {
    id: Number(c.id), consol_no: c.consol_no, title: c.title, status: c.status, office_id: c.office_id, office_code: c.office_code, office_name: c.office_name,
    carrier_id: c.carrier_id, carrier_name: c.carrier_name, carrier_code: c.carrier_code,
    vessel_flight: c.vessel_flight, voyage: c.voyage, mbl_no: c.mbl_no, pol: c.pol, pod: c.pod, container_type: c.container_type,
    capacity_cbm: fmt(c.capacity_cbm), max_weight_kg: fmt(c.max_weight_kg), etd: iso(c.etd), eta: iso(c.eta),
    currency: c.currency, fx_rate: fmtRate(c.fx_rate), notes: c.notes,
    master_shipment_id: c.master_shipment_id ? Number(c.master_shipment_id) : null, master_job_no: c.master_job_no || null,
    close_summary: c.close_summary || null, closed_at: c.closed_at, closed_by: c.closed_by,
    created_at: c.created_at, updated_at: c.updated_at,
    houses, house_count: houses.length,
    totals: {
      volume_cbm: fmt(totalCbm), gross_weight: fmt(totalKg), wm: fmt(totalWm),
      utilization_cbm_pct: capCbm > 0 ? Math.round((Number(fmt(totalCbm)) / capCbm) * 10000) / 100 : null,
      capacity_left_cbm: capCbm > 0 ? fmt(dec(c.capacity_cbm) - totalCbm) : null,
      allocated_cost: fmt(dec(allocatedTotal)), posted_cost: fmt(dec(postedTotal)),
    },
    costs: allocOut, master,
  };
}

/** Lists consolidations with headline numbers. Filters: status, q, office_id, limit. */
export async function listConsolidations(tx, q = {}) {
  const rows = await tx.q(
    `SELECT cl.*, p.name AS carrier_name, o.code AS office_code,
            (SELECT COUNT(*)::int FROM lcl_consol_houses h WHERE h.consol_id = cl.id) AS house_count,
            (SELECT COALESCE(SUM(volume_cbm),0) FROM lcl_consol_houses h WHERE h.consol_id = cl.id) AS volume_cbm,
            (SELECT COALESCE(SUM(gross_weight),0) FROM lcl_consol_houses h WHERE h.consol_id = cl.id) AS gross_weight,
            (SELECT COALESCE(SUM(wm),0) FROM lcl_consol_houses h WHERE h.consol_id = cl.id) AS wm,
            (SELECT COALESCE(SUM(total_amount),0) FROM lcl_consol_cost_alloc a WHERE a.consol_id = cl.id AND a.status <> 'REVERSED') AS allocated_cost
       FROM lcl_consol_jobs cl JOIN offices o ON o.id = cl.office_id LEFT JOIN partners p ON p.id = cl.carrier_id
      WHERE ($1::text IS NULL OR cl.status = $1)
        AND ($2::int IS NULL OR cl.office_id = $2)
        AND ($3::text IS NULL OR cl.consol_no ILIKE '%' || $3 || '%' OR cl.title ILIKE '%' || $3 || '%' OR cl.mbl_no ILIKE '%' || $3 || '%'
             OR cl.pol ILIKE '%' || $3 || '%' OR cl.pod ILIKE '%' || $3 || '%' OR p.name ILIKE '%' || $3 || '%'
             OR EXISTS (SELECT 1 FROM lcl_consol_houses h JOIN shipments s ON s.id=h.shipment_id WHERE h.consol_id=cl.id AND s.job_no ILIKE '%' || $3 || '%'))
      ORDER BY cl.id DESC LIMIT $4`,
    [q.status ? String(q.status).toUpperCase() : null, q.office_id ? Number(q.office_id) : null, q.q || null, Number(q.limit) || 200]
  );
  return rows.map((r) => ({
    id: Number(r.id), consol_no: r.consol_no, title: r.title, status: r.status, office_id: r.office_id, office_code: r.office_code,
    carrier_id: r.carrier_id, carrier_name: r.carrier_name, vessel_flight: r.vessel_flight, mbl_no: r.mbl_no, pol: r.pol, pod: r.pod,
    container_type: r.container_type, capacity_cbm: fmt(r.capacity_cbm), max_weight_kg: fmt(r.max_weight_kg), etd: iso(r.etd), eta: iso(r.eta),
    currency: r.currency, master_shipment_id: r.master_shipment_id ? Number(r.master_shipment_id) : null, master_job_no: r.master_job_no || null,
    house_count: Number(r.house_count), volume_cbm: fmt(r.volume_cbm), gross_weight: fmt(r.gross_weight), wm: fmt(r.wm), allocated_cost: fmt(r.allocated_cost),
    created_at: r.created_at,
  }));
}

/** Candidate house jobs for a consolidation: OCEAN_LCL jobs not consolidated anywhere, optionally filtered by lane. */
export async function listLclHouseCandidates(tx, q = {}) {
  const rows = await tx.q(
    `SELECT s.id, s.job_no, s.status, s.hbl_no, s.pol, s.pod, s.origin, s.destination, s.customer_id, p.name AS customer_name,
            d.volume_cbm, d.gross_weight, d.packages, d.cargo_desc, d.booking_date
       FROM shipments s JOIN partners p ON p.id = s.customer_id
       LEFT JOIN shipment_booking_details d ON d.shipment_id = s.id
      WHERE s.service_type = 'OCEAN_LCL' AND s.status NOT IN ('CANCELLED','CLOSED')
        AND NOT EXISTS (SELECT 1 FROM lcl_consol_houses h WHERE h.shipment_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM lcl_consol_jobs c WHERE c.master_shipment_id = s.id)
        AND ($1::text IS NULL OR s.pol ILIKE $1 OR s.origin ILIKE $1 OR s.pod ILIKE $1 OR s.destination ILIKE $1)
        AND ($3::int IS NULL OR s.office_id = $3)
      ORDER BY s.id DESC LIMIT $2`, [q.lane ? `%${q.lane}%` : null, Number(q.limit) || 200, q.office_id ? Number(q.office_id) : null]);
  return rows.map((r) => ({ id: Number(r.id), job_no: r.job_no, status: r.status, hbl_no: r.hbl_no, pol: r.pol || r.origin, pod: r.pod || r.destination,
    customer_id: r.customer_id, customer_name: r.customer_name, volume_cbm: r.volume_cbm == null ? null : fmt(r.volume_cbm),
    gross_weight: r.gross_weight == null ? null : fmt(r.gross_weight), packages: r.packages ?? null, cargo_desc: r.cargo_desc, booking_date: iso(r.booking_date) }));
}

// ---------------------------------------------------------------- cost allocation
/**
 * Compute (and persist as ALLOCATED, unless dry_run) the allocation of a total amount for a charge on the
 * houses of an OPEN consolidation. basis: W_M (default, max CBM / 1000 kg), CBM, KG or EQUAL.
 * Re-allocating the same source_ref while nothing is posted replaces the previous ALLOCATED row
 * (re-running "allocate from master job" is idempotent). Returns the split per house.
 */
export async function allocateCost(tx, consolId, p = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  const cc = await tx.one(`SELECT * FROM charge_codes WHERE code=$1`, [String(p.charge_code || '').toUpperCase()]);
  if (!cc) fail(422, `unknown charge_code ${p.charge_code || '(empty)'}`);
  const layer = String(p.layer || 'COST').toUpperCase();
  if (!['COST', 'SELL'].includes(layer)) fail(422, 'layer must be COST or SELL');
  const basis = String(p.basis || 'W_M').toUpperCase();
  if (!CONSOL_ALLOC_BASES.includes(basis)) fail(422, `basis must be one of ${CONSOL_ALLOC_BASES.join(', ')}`);
  const total = nonNeg(p.total_amount, 'total_amount');
  if (total <= 0n) fail(422, 'total_amount must be positive');
  const ccy = String(p.currency || c.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(ccy)) fail(422, 'currency must be a 3-letter ISO code');
  let vendorId = null;
  if (p.vendor_id) vendorId = (await getPartner(tx, p.vendor_id)).id;
  const rows = await houseRows(tx, c.id);
  if (!rows.length) fail(422, 'consolidation has no house jobs to allocate to');
  const houses = rows.map((h) => ({ shipment_id: Number(h.shipment_id), job_no: h.job_no, volume_cbm: h.volume_cbm, gross_weight: h.gross_weight, wm: dec(h.wm || 0) }));
  const qty = houses.map((h) => basisQty(basis, h));
  const totQty = qty.reduce((a, b) => a + b, 0n);
  if (totQty <= 0n) fail(422, `no house has a positive ${basis === 'W_M' ? 'W/M factor' : basis} to allocate on`);
  const amounts = splitAmount(total, qty);
  const split = houses.map((h, i) => ({
    shipment_id: h.shipment_id, job_no: h.job_no, basis_qty: fmt(qty[i]),
    share_pct: Number((qty[i] * 1000000n) / totQty) / 10000,
    amount: fmt(amounts[i]),
  }));
  // split totals must reconcile to the allocated total exactly
  if (split.reduce((a, x) => a + dec(x.amount), 0n) !== total) fail(500, 'allocation remainder error');
  const sourceRef = p.source_ref || `CONSOL:${c.consol_no}:${cc.code}:${layer}:${basis}:${fmt(total)}`;
  const result = {
    consol_id: Number(c.id), consol_no: c.consol_no, charge_code: cc.code, layer, description: p.description || cc.description,
    vendor_id: vendorId, currency: ccy, total_amount: fmt(total), basis, total_wm: fmt(totQty), source_ref: sourceRef, dry_run: !!p.dry_run, lines: split,
  };
  if (p.dry_run) return result;
  // replace an earlier ALLOCATED (never posted) row with the same source reference
  const prev = await tx.one(`SELECT * FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND source_ref=$2`, [c.id, sourceRef]);
  if (prev) {
    if (prev.status === 'POSTED') fail(409, `allocation ${prev.source_ref} is already posted — reverse it before re-allocating`);
    await tx.run(`DELETE FROM lcl_consol_cost_alloc WHERE id=$1`, [prev.id]);
  }
  const a = await tx.one(
    `INSERT INTO lcl_consol_cost_alloc(consol_id, charge_code, layer, description, vendor_id, currency, total_amount, basis, total_wm, status, source_ref, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ALLOCATED',$10,$11) RETURNING *`,
    [c.id, cc.code, layer, p.description || cc.description, vendorId, ccy, fmt(total), basis, fmt(totQty), sourceRef, user?.id || null]
  );
  for (const l of split) {
    await tx.run(`INSERT INTO lcl_consol_alloc_lines(alloc_id, consol_id, shipment_id, basis_qty, share_pct, amount) VALUES ($1,$2,$3,$4,$5,$6)`,
      [a.id, c.id, l.shipment_id, l.basis_qty, l.share_pct, l.amount]);
  }
  return { alloc_id: Number(a.id), ...result };
}

/**
 * Pull every live COST line of the consolidation's master job into allocations (idempotent per line: the
 * source_ref is the master charge id, so re-running after a new charge adds only that charge; settled lines
 * are skipped). Uses the basis given in opts.basis (default W_M); currency = the master job currency, amount =
 * the master line amount (in the master job currency).
 */
export async function allocateMasterCosts(tx, consolId, opts = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  if (!c.master_shipment_id) fail(422, `consolidation ${c.consol_no} has no master job yet — create it first`);
  const basis = String(opts.basis || 'W_M').toUpperCase();
  if (!CONSOL_ALLOC_BASES.includes(basis)) fail(422, `basis must be one of ${CONSOL_ALLOC_BASES.join(', ')}`);
  const s = await getShipment(tx, c.master_shipment_id);
  const charges = await tx.q(
    `SELECT * FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND status NOT IN ('CANCELLED','ACCRUAL_RELEASED') ORDER BY id`, [c.master_shipment_id]);
  const out = []; const skipped = [];
  for (const ch of charges) {
    const total = dec(ch.amount);
    if (total <= 0n) { skipped.push({ charge_id: Number(ch.id), reason: 'zero_amount' }); continue; }
    const ref = `CONSOL_MASTER:${s.job_no}:${ch.id}`;
    const ex = await tx.one(`SELECT id, status FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND source_ref=$2`, [c.id, ref]);
    if (ex) { skipped.push({ charge_id: Number(ch.id), reason: ex.status === 'POSTED' ? 'already_posted' : 'already_allocated', alloc_id: Number(ex.id) }); continue; }
    const alloc = await allocateCost(tx, c.id, {
      charge_code: ch.charge_code, layer: 'COST', description: ch.description, vendor_id: ch.vendor_id || c.carrier_id || null,
      total_amount: fmt(total), currency: s.currency, basis, source_ref: ref,
    }, user);
    out.push(alloc);
  }
  return { consol_id: Number(c.id), consol_no: c.consol_no, master_job_no: s.job_no, basis, allocated: out, skipped };
}

/** Delete an ALLOCATED (not yet posted) cost line. */
export async function deleteAllocation(tx, consolId, allocId, user = null) {
  const owner = await tx.one(`SELECT consol_no, office_id FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  assertOffice(user, owner?.office_id, `consolidation ${owner?.consol_no || consolId}`);
  const a = await tx.one(`SELECT * FROM lcl_consol_cost_alloc WHERE id=$1 AND (consol_id=$2 OR consol_id=(SELECT id FROM lcl_consol_jobs WHERE consol_no=$3))`, [Number(allocId) || -1, Number(consolId) || -1, String(consolId)]);
  if (!a) fail(404, `allocation ${allocId} not found in consolidation ${consolId}`);
  if (a.status === 'POSTED') fail(409, 'a posted allocation cannot be deleted — reverse it first');
  await tx.run(`DELETE FROM lcl_consol_cost_alloc WHERE id=$1`, [a.id]);
  return { deleted: Number(a.id), charge_code: a.charge_code, total_amount: fmt(a.total_amount) };
}

/**
 * Post the consolidation's ALLOCATED cost lines onto the house jobs: every house gets a charge line of
 * its share (layer COST or SELL, source_type 'CONSOL', source_ref 'CONSOL:<consol_no>:<charge_code>:<layer>:<alloc_id>';
 * the vendor is the consol carrier), converting the consol currency to each house's job currency with the
 * consol fx_rate (or the house's own fx when both are the same currency). Lines are booked SELL first then
 * COST so a house whose revenue is already there is never visibly over cost mid-way (margin guard is deferred).
 * The allocation flips to POSTED; the recorded lcl_consol_alloc_lines carry charge_id + amount.
 */
export async function postAllocations(tx, consolId, p = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  const allocs = await tx.q(
    `SELECT * FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND status='ALLOCATED' AND ($2::bigint IS NULL OR id=$2::bigint) ORDER BY CASE layer WHEN 'SELL' THEN 0 ELSE 1 END, id`,
    [c.id, p.alloc_id ? Number(p.alloc_id) : null]);
  if (!allocs.length) fail(422, 'no allocated (unposted) cost lines to post — run the allocation first');
  const done = [];
  const failed = [];
  for (const a of allocs) {
    try {
      // one allocation = one unit of work: a rejected share (e.g. the house margin guard) rolls back every line of THIS
      // allocation only, so the already-posted allocations are kept and the caller can reverse or re-allocate the rest
      const res = await tx.atomic(() => postOneAllocation(tx, c, a, user));
      done.push(res);
    } catch (e) {
      const status = e.status || (e.extra && e.extra.status) || 422;
      if (status >= 500) throw e; // unexpected: let the request fail as a whole
      failed.push({ alloc_id: Number(a.id), charge_code: a.charge_code, layer: a.layer, error: e.message, status });
      if (allocs.length === 1) fail(status, `${a.layer} ${a.charge_code} not posted: ${e.message}`);
    }
  }
  return {
    consol_id: Number(c.id), consol_no: c.consol_no, posted: done, posted_count: done.length,
    failed_count: failed.length, failed,
    ...(failed.length ? { message: `${done.length} allocation(s) posted, ${failed.length} not posted: ${failed[0].error}` } : {}),
  };
}

async function postOneAllocation(tx, c, a, user) {
  const lines = await tx.q(`SELECT * FROM lcl_consol_alloc_lines WHERE alloc_id=$1 ORDER BY id`, [a.id]);
  const posted = [];
  for (const l of lines) {
    const h = await tx.one(`SELECT h.consol_id FROM lcl_consol_houses h WHERE h.shipment_id=$1`, [l.shipment_id]);
    if (!h || Number(h.consol_id) !== Number(c.id)) fail(409, `house for shipment ${l.shipment_id} is no longer in consolidation ${c.consol_no} — re-allocate`);
    if (dec(l.amount) <= 0n) { posted.push({ shipment_id: Number(l.shipment_id), amount: fmt(l.amount), charge_id: null, skipped: 'zero_share' }); continue; }
    // consol currency -> house job currency: both USD (fx 1) or same ccy => amount as is; otherwise convert via fx (consol ccy -> USD) / (house ccy -> USD)
    const s = await getShipment(tx, l.shipment_id);
    let amountJob = dec(l.amount);
    let fxUsed = fmtRate(1);
    if (String(a.currency).toUpperCase() !== String(s.currency).toUpperCase()) {
      // rates are 8dp: parse with rate() and multiply exactly (dec() would truncate a rate to 4dp)
      const consolFx = rate(String((c.fx_rate ?? 1) + ''));            // consol ccy -> USD
      const jobFx = rate(String((s.fx_rate ?? s.exchange_rate_cust ?? 1) + '')); // house job ccy -> USD
      if (!(consolFx > 0n && jobFx > 0n)) fail(422, `no FX rate to convert consolidation ${c.consol_no} ${a.currency} into job ${s.job_no} ${s.currency}`);
      const num = dec(l.amount) * consolFx;                            // 4dp * 8dp
      const den = jobFx;
      // round half-up to 4dp: (num / den) in 4dp scale
      amountJob = divRound(num * 10000n, den * 10000n);
      fxUsed = fmtRate(mulRate(10000000000n, consolFx) / den);         // (consolFx / jobFx) at 8dp
    }
    try {
      const ch = await addShipmentCharge(tx, s.id, {
        charge_code: a.charge_code, layer: a.layer,
        description: `${a.description || a.charge_code} — LCL consol ${c.consol_no} share ${Number(l.share_pct).toFixed(2)}%`,
        amount: fmt(amountJob), source_type: 'CONSOL',
        vendor_id: a.vendor_id || c.carrier_id || null,
      }, user);
      await tx.run(`UPDATE shipment_charges SET source_ref=$2 WHERE id=$1`,
        [ch.id, `CONSOL:${c.consol_no}:${a.charge_code}:${a.layer}:${a.id}:${l.shipment_id}`]);
      await tx.run(`UPDATE lcl_consol_alloc_lines SET charge_id=$2, amount=$3 WHERE id=$1`, [l.id, ch.id, fmt(amountJob)]);
      await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CONSOL_COST_ALLOCATED',$2,$3)`,
        [s.id, json({ consol_id: Number(c.id), consol_no: c.consol_no, alloc_id: Number(a.id), charge_code: a.charge_code, layer: a.layer, amount: fmt(amountJob), share_pct: Number(l.share_pct) }), user?.id || null]);
      posted.push({ shipment_id: Number(s.id), job_no: s.job_no, amount: fmt(amountJob), charge_id: Number(ch.id) });
    } catch (e) {
      if (e && e.status) { e.house_job_no = s.job_no; }
      throw e;
    }
  }
  await tx.run(`UPDATE lcl_consol_cost_alloc SET status='POSTED', posted_at=now(), posted_by=$2 WHERE id=$1`, [a.id, user?.id || null]);
  return { alloc_id: Number(a.id), charge_code: a.charge_code, layer: a.layer, total_amount: fmt(a.total_amount), lines: posted };
}

/**
 * Reverse what postAllocations booked: every CONSOL charge line created by a posted allocation gets its
 * estimate cancelled (status CANCELLED, the same convention used when a rate-card line is superseded) and the job
 * summary totals are reduced. The allocation rows flip to REVERSED (kept for the audit trail).
 * Pass alloc_id to reverse one allocation only.
 */
export async function reverseAllocations(tx, consolId, p = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  const allocs = await tx.q(`SELECT * FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND status='POSTED' AND ($2::bigint IS NULL OR id=$2::bigint) ORDER BY id DESC`,
    [c.id, p.alloc_id ? Number(p.alloc_id) : null]);
  if (!allocs.length) fail(422, 'no posted allocation to reverse');
  const undone = [];
  for (const a of allocs) {
    const lines = await tx.q(`SELECT * FROM lcl_consol_alloc_lines WHERE alloc_id=$1 ORDER BY id`, [a.id]);
    for (const l of lines) {
      if (!l.charge_id) continue;
      const ch = await tx.one(`SELECT * FROM shipment_charges WHERE id=$1`, [l.charge_id]);
      if (!ch) continue;
      if (ch.charge_type !== 'ESTIMATED' || ch.status === 'CANCELLED') { undone.push({ shipment_id: Number(l.shipment_id), charge_id: Number(l.charge_id), skipped: 'not_an_open_estimate' }); continue; }
      await tx.run(`UPDATE shipment_charges SET status='CANCELLED' WHERE id=$1`, [ch.id]);
      const col = ch.layer === 'SELL' ? 'sell_est_total' : 'buy_est_total';
      await tx.run(`UPDATE shipments SET ${col} = ${col} - $2, updated_at=now() WHERE id=$1`, [ch.shipment_id, fmt(dec(ch.amount))]);
      await tx.run(`INSERT INTO shipment_events(shipment_id, event_type, payload, created_by) VALUES ($1,'CONSOL_ALLOCATION_REVERSED',$2,$3)`,
        [ch.shipment_id, json({ consol_id: Number(c.id), consol_no: c.consol_no, alloc_id: Number(a.id), charge_id: Number(ch.id), amount: fmt(ch.amount) }), user?.id || null]);
      undone.push({ shipment_id: Number(ch.shipment_id), charge_id: Number(ch.id), amount: fmt(ch.amount), cancelled: true });
    }
    await tx.run(`UPDATE lcl_consol_cost_alloc SET status='REVERSED', reversed_at=now(), reversed_by=$2 WHERE id=$1`, [a.id, user?.id || null]);
  }
  return { consol_id: Number(c.id), consol_no: c.consol_no, reversed: allocs.map((a) => Number(a.id)), lines: undone };
}

// ---------------------------------------------------------------- close
/**
 * Close a consolidation: every house job is stamped with the MBL, vessel/voyage and consol container type
 * (its HBL stays its own), and — when confirm=true — the houses' estimated COST lines are accrued (ACCRUED,
 * Dr COGS / Cr Accrued Job Costs via the master job's origin office) so the carry cost is recognised on the
 * houses at sailing. The consol freezes (no more houses / allocations). The master job itself is left as is.
 */
export async function closeConsolidation(tx, consolId, opts = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is already ${c.status}`);
  const houses = await houseRows(tx, c.id);
  if (!houses.length) fail(422, 'cannot close a consolidation without house jobs');
  if (!opts.confirm) {
    return { consol_id: Number(c.id), consol_no: c.consol_no, preview: true, would_close: houses.length, houses: houses.map((h) => h.job_no),
      note: 'pass confirm=true to close: houses get the MBL/vessel, estimated COST lines are accrued and the consol is frozen' };
  }
  const allocated = await tx.one(`SELECT COUNT(*)::int n FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND status='ALLOCATED'`, [c.id]);
  if (Number(allocated.n) > 0 && !opts.ignore_unposted) {
    fail(409, `consolidation ${c.consol_no} has ${allocated.n} allocated cost line(s) not yet posted — post or delete them before closing`);
  }
  const accrued = [];
  for (const h of houses) {
    // stamp the master references on the house job (HBL stays the house's own)
    await tx.run(
      `UPDATE shipments SET mbl_no=COALESCE($2, mbl_no), vessel=COALESCE($3, vessel), updated_at=now() WHERE id=$1`,
      [h.shipment_id, c.mbl_no || null, c.vessel_flight || null]);
    await tx.run(
      `UPDATE shipment_booking_details SET mbl_no=COALESCE($2, mbl_no), vessel_flight=COALESCE($3, vessel_flight), voyage=COALESCE($4, voyage) WHERE shipment_id=$1`,
      [h.shipment_id, c.mbl_no || null, c.vessel_flight || null, c.voyage || null]);
    const s = await getShipment(tx, h.shipment_id);
    if (['QUOTE', 'CANCELLED'].includes(s.status)) { accrued.push({ job_no: s.job_no, skipped: `job status ${s.status}` }); continue; }
    const costs = await tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND charge_type='ESTIMATED' AND status='WIP' AND amount_base > 0 ORDER BY id`, [s.id]);
    if (!costs.length) { accrued.push({ job_no: s.job_no, accrued_lines: 0, voucher_no: null }); continue; }
    const totalBase = sum(costs.map((x) => x.amount_base));
    const date = opts.date || today();
    const officeId = s.office_id;
    // one accrual voucher per house: Dr COGS account(s)  /  Cr Accrued Job Costs 2180, in USD base
    const lines = [];
    for (const x of costs) lines.push({ account_code: x.account_code, debit: fmt(x.amount_base), credit: '0', partner_id: x.vendor_id || c.carrier_id || null, shipment_id: s.id, description: `LCL consol ${c.consol_no} accrual — ${x.description}` });
    lines.push({ account_code: '2180', debit: '0', credit: fmt(totalBase), partner_id: c.carrier_id || null, shipment_id: s.id, description: `Accrued LCL consolidation ${c.consol_no} costs — ${s.job_no}` });
    const v = await createPostedVoucher(tx, {
      voucher_type: 'ACCRUAL', voucher_date: date, office_id: officeId, currency: 'USD', fx_rate: '1',
      description: `LCL consol ${c.consol_no} cost accrual — ${s.job_no}`, source_module: 'CONSOL', source_ref: c.consol_no,
      shipment_id: s.id, partner_id: c.carrier_id || null, created_by: user?.id || null, idempotency_key: `consol-close:${c.id}:${s.id}`,
    }, lines, user);
    for (const x of costs) await tx.run(`UPDATE shipment_charges SET status='ACCRUED', charge_type='ACCRUED', jv_id=$2 WHERE id=$1`, [x.id, v.id]);
    accrued.push({ job_no: s.job_no, accrued_lines: costs.length, amount_usd: fmt(totalBase), voucher_id: Number(v.id), voucher_no: v.voucher_no });
  }
  const summary = { closed_at: new Date().toISOString(), houses: houses.map((h) => h.job_no), accrued };
  await tx.run(`UPDATE lcl_consol_jobs SET status='CLOSED', closed_at=now(), closed_by=$2, close_summary=$3, updated_at=now() WHERE id=$1`, [c.id, user?.id || null, json(summary)]);
  return { consol_id: Number(c.id), consol_no: c.consol_no, status: 'CLOSED', houses: houses.length, accrued };
}

/** Cancel an OPEN consolidation with no posted allocations: frees its houses (they can go to another consol). */
export async function cancelConsolidation(tx, consolId, p = {}, user) {
  const c = await tx.one(`SELECT * FROM lcl_consol_jobs WHERE id=$1 OR consol_no=$2`, [Number(consolId) || -1, String(consolId)]);
  if (!c) fail(404, `consolidation ${consolId} not found`);
  assertOffice(user, c.office_id, `consolidation ${c.consol_no}`);
  if (c.status !== 'OPEN') fail(409, `consolidation ${c.consol_no} is ${c.status}`);
  const posted = await tx.one(`SELECT COUNT(*)::int n FROM lcl_consol_cost_alloc WHERE consol_id=$1 AND status='POSTED'`, [c.id]);
  if (Number(posted.n) > 0) fail(409, `consolidation ${c.consol_no} has posted cost allocations — reverse them before cancelling`);
  const houses = await houseRows(tx, c.id);
  await tx.run(`DELETE FROM lcl_consol_houses WHERE consol_id=$1`, [c.id]);
  await tx.run(`DELETE FROM lcl_consol_cost_alloc WHERE consol_id=$1`, [c.id]);
  await tx.run(`UPDATE lcl_consol_jobs SET status='CANCELLED', updated_at=now() WHERE id=$1`, [c.id]);
  return { consol_id: Number(c.id), consol_no: c.consol_no, status: 'CANCELLED', released_houses: houses.map((h) => h.job_no) };
}

/** Profit view per house: its consol allocation vs. its own customer sell (estimated) — for the consol screen. */
export async function consolidationProfitability(tx, consolId, user = null) {
  const g = await getConsolidation(tx, consolId, user);
  const rows = [];
  for (const h of g.houses) {
    const cost = await tx.val(`SELECT COALESCE(SUM(amount),0) FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND status <> 'CANCELLED' AND source_type='CONSOL' AND source_ref LIKE $2`, [h.shipment_id, `CONSOL:${g.consol_no}:%`]);
    const sell = await tx.val(`SELECT COALESCE(SUM(amount_base),0) FROM shipment_charges WHERE shipment_id=$1 AND layer='SELL' AND status <> 'CANCELLED'`, [h.shipment_id]);
    const allocCost = await tx.val(`SELECT COALESCE(SUM(l.amount),0) FROM lcl_consol_alloc_lines l JOIN lcl_consol_cost_alloc a ON a.id=l.alloc_id WHERE l.shipment_id=$1 AND a.consol_id=$2 AND a.status='POSTED' AND a.layer='COST'`, [h.shipment_id, g.id]);
    rows.push({ job_no: h.job_no, hbl_no: h.hbl_no, wm: h.wm, share_pct: h.share_pct, consol_cost: fmt(allocCost), job_sell_usd: fmt(sell), job_consol_charges: fmt(cost) });
  }
  return { consol_no: g.consol_no, houses: rows };
}
