// Container management: depot network, container master, movement ledger and agent tasks.
// Every movement/task can push a billable charge to the same Job ID used by the GL spine.
import { dec, fmt } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getOffice, getPartner, getShipment } from '../core/masters.mjs';
import { officeScoped, assertOffice } from '../core/scope.mjs';
import { addShipmentCharge } from './ops.mjs';

const CONTAINER_TYPES = ['20GP', '40GP', '40HC', '45HC', '20RF', '40RF', 'LCL', 'OTHER'];
const CONTAINER_STATUSES = ['AVAILABLE', 'AT_DEPOT', 'GATED_OUT', 'IN_TRANSIT', 'AT_CUSTOMS', 'AT_FACILITY', 'EMPTY_RETURNED', 'HOLD', 'DAMAGED', 'RETIRED'];
const MOVEMENT_TYPES = ['GATE_IN', 'GATE_OUT', 'LOADING', 'DISCHARGE', 'TRANSFER', 'DEPOT_IN', 'DEPOT_OUT', 'AGENT_HANDOVER', 'EMPTY_RETURN', 'CUSTOMS_HOLD', 'RELEASE', 'INSPECTION'];
const MOVEMENT_STATUS = {
  GATE_IN: 'AT_DEPOT', DEPOT_IN: 'AT_DEPOT', GATE_OUT: 'GATED_OUT', DEPOT_OUT: 'GATED_OUT',
  LOADING: 'IN_TRANSIT', TRANSFER: 'IN_TRANSIT', AGENT_HANDOVER: 'IN_TRANSIT',
  DISCHARGE: 'AT_FACILITY', EMPTY_RETURN: 'EMPTY_RETURNED', CUSTOMS_HOLD: 'AT_CUSTOMS',
  RELEASE: 'AVAILABLE', INSPECTION: 'HOLD',
};
const MOVEMENT_CHARGE = {
  GATE_OUT: 'THC', DEPOT_OUT: 'THC', LOADING: 'THC', EMPTY_RETURN: 'THC',
  TRANSFER: 'TRK', AGENT_HANDOVER: 'TRK', CUSTOMS_HOLD: 'CLR', RELEASE: 'CLR',
  GATE_IN: 'THC', DEPOT_IN: 'THC', DISCHARGE: 'THC', INSPECTION: 'OPT',
};
const TASK_TYPES = ['PICKUP', 'DELIVERY', 'STUFFING', 'DESTUFFING', 'CUSTOMS_CLEARANCE', 'EMPTY_RETURN', 'INSPECTION', 'REPAIR', 'DOCUMENTATION'];
const TASK_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'DONE', 'BLOCKED', 'CANCELLED'];
const nullIf = (v) => (v === '' || v === undefined || v === null ? null : v);
const intOrNull = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const upperOr = (v, fallback) => (v ? String(v).toUpperCase() : fallback);

/** Append a partner change (owner or agent) to the container's history when it actually changes. */
async function recordPartnerChange(tx, { containerId, movementId, role, fromPartnerId, toPartnerId, notes }) {
  const from = fromPartnerId || null;
  const to = toPartnerId || null;
  if (from === to) return null;
  return tx.one(
    `INSERT INTO cntr_partner_history(container_id, movement_id, role, from_partner_id, to_partner_id, notes)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [containerId, movementId || null, role, from, to, nullIf(notes)]
  );
}

/** Register the lessor in the owner register when only a partner was supplied. */
export async function ensureOwner(tx, partnerId, user) {
  if (!partnerId) return null;
  const existing = await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [Number(partnerId)]);
  if (existing) return existing;
  const partner = await getPartner(tx, partnerId);
  const code = `OWN-${partner.code}`;
  const dup = await tx.one(`SELECT * FROM cntr_owners WHERE owner_code=$1`, [code]);
  if (dup) return dup;
  return tx.one(
    `INSERT INTO cntr_owners(partner_id, owner_code, payment_terms, currency, daily_lease_rate, deposit_required, active, notes, created_by)
     VALUES ($1,$2,$3,$4,0,0,TRUE,$5,$6) RETURNING *`,
    [partner.id, code, Number(partner.payment_terms || 30), partner.currency || 'USD', 'Auto-registered from booking', user?.id || null]
  );
}

/** Split a free-text container field ("MSCU1234567, TCLU7654321") into normalised container numbers. */
export function parseContainerNumbers(...sources) {
  const out = [];
  for (const src of sources) {
    for (const part of String(src || '').split(/[,;\/|\s]+/)) {
      const no = part.trim().toUpperCase();
      if (no && /^[A-Z]{2,5}\d{4,8}$/.test(no) && !out.includes(no)) out.push(no);
    }
  }
  return out;
}

/**
 * Parse a first-class job container list. Accepts:
 *   - an array of numbers / objects ({ container_no, container_type, seal_no, notes, ... })  (API / JSON)
 *   - a newline / comma separated textarea: "MSCU1234567 40HC | SEAL123 | remark" per line
 * Returns [{ container_no, container_type?, seal_no?, notes? }] in input order, de-duplicated by number.
 * Throws 422 with the offending token so typos never silently disappear.
 */
export function normalizeContainerList(input) {
  const rows = [];
  const seen = new Set();
  const push = (raw) => {
    if (raw == null) return;
    if (typeof raw === 'object') {
      const no = String(raw.container_no || raw.no || '').trim().toUpperCase();
      if (!no) return;
      if (!/^[A-Z]{2,5}\d{4,8}$/.test(no)) fail(422, `container no "${no}" is not a valid ISO container number (e.g. MSCU1234567)`);
      if (seen.has(no)) return;
      seen.add(no);
      rows.push({ container_no: no, container_type: upperOr(raw.container_type, null), seal_no: nullIf(raw.seal_no), notes: nullIf(raw.notes) });
      return;
    }
    const text = String(raw).trim();
    if (!text) return;
    // Structured line: "NUMBER [TYPE] | SEAL | NOTE" — the first whitespace token is the container number.
    const parts = text.split('|')[0].trim().toUpperCase().split(/[\s,;\/]+/).filter(Boolean);
    // Only a bare type token after the first number ("MSCU1234567 40HC", "MSCU1234567 40HC | SEAL") marks a structured line;
    // anything else is treated as a list of numbers so "A, B, C" or "A 40HC, B 40HC" never loses entries.
    const structured = text.includes('|') || (parts.length === 2 && CONTAINER_TYPES.includes(parts[1]));
    if (structured) {
      if (!parts.length) return;
      const no = parts[0];
      if (!/^[A-Z]{2,5}\d{4,8}$/.test(no)) fail(422, `container no "${no}" is not a valid ISO container number (e.g. MSCU1234567). Use one container per line: NUMBER [TYPE] | [SEAL] | [NOTE]`);
      if (seen.has(no)) return;
      const type = parts[1] ? upperOr(parts[1], null) : null;
      if (type && !CONTAINER_TYPES.includes(type)) fail(422, `container type "${type}" for ${no} must be one of ${CONTAINER_TYPES.join(', ')}`);
      const rest = text.includes('|') ? text.split('|').slice(1).map((s) => s.trim()) : [];
      seen.add(no);
      rows.push({ container_no: no, container_type: type, seal_no: rest[0] || null, notes: rest.slice(1).join(' | ') || null });
      return;
    }
    // Comma / semicolon / whitespace separated numbers (booking box).
    for (const part of parts) {
      if (!/^[A-Z]{2,5}\d{4,8}$/.test(part)) fail(422, `container no "${part}" is not a valid ISO container number (e.g. MSCU1234567)`);
      if (seen.has(part)) continue;
      seen.add(part);
      rows.push({ container_no: part, container_type: null, seal_no: null, notes: null });
    }
  };
  if (Array.isArray(input)) input.forEach(push);
  else if (input != null && typeof input === 'object') [input].forEach(push);
  else String(input ?? '').split(/\r?\n/).forEach(push);
  return rows;
}

/** The job's container list as text, one per line: "NUMBER TYPE | SEAL | NOTE" (the auto-note is not echoed). */
export function containerListText(containers = []) {
  return (containers || []).map((c) => {
    const row = [c.container_no, c.container_type || ''].join(' ').trim();
    const autoNote = /^Registered from booking /.test(c.notes || '') ? null : c.notes;
    // Always emit the seal slot (even when empty) when a note follows, so "NUMBER TYPE | SEAL | NOTE" round-trips.
    const seal = c.seal_no ? ` | ${c.seal_no}` : (autoNote ? ' |' : '');
    return row + seal + (autoNote ? ` | ${autoNote}` : '');
  }).join('\n');
}

/**
 * Register (or attach) a container to a Job ID from the booking flow.
 * Creates the container master, ensures the lessor is in the owner register, records
 * the initial owner / agent partner history and logs the gate-out movement that puts
 * the container on the job (so the movements register is populated automatically).
 */
export async function attachContainerToJob(tx, p, user) {
  const no = String(p.container_no || '').trim().toUpperCase();
  if (!no) fail(422, 'container_no is required');
  const shipment = await getShipment(tx, p.shipment_id || p.job_no);
  const officeId = p.office_id || shipment.office_id;
  const depot = p.current_depot_id || p.depot_id
    ? await tx.one(`SELECT * FROM cntr_depots WHERE id=$1`, [Number(p.current_depot_id || p.depot_id)])
    : null;
  if ((p.current_depot_id || p.depot_id) && !depot) fail(404, 'depot not found');
  const agent = p.current_agent_id ? await getPartner(tx, p.current_agent_id) : null;
  const ownerPartner = p.owner_partner_id ? await getPartner(tx, p.owner_partner_id) : null;
  if (ownerPartner) await ensureOwner(tx, ownerPartner.id, user);

  const existing = await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [no]);
  if (existing) {
    const updated = await tx.one(
      `UPDATE cntr_containers
          SET shipment_id=$2, current_office_id=COALESCE($3, current_office_id),
              current_depot_id=COALESCE($4, current_depot_id), current_agent_id=COALESCE($5, current_agent_id),
              owner_partner_id=COALESCE($6, owner_partner_id), free_until=COALESCE($7::date, free_until),
              container_type=COALESCE($8, container_type), seal_no=COALESCE($9, seal_no),
              notes=COALESCE($10, notes), updated_at=now()
        WHERE id=$1 RETURNING *`,
      [existing.id, shipment.id, officeId, depot?.id || null, agent?.id || null, ownerPartner?.id || null, nullIf(p.free_until), nullIf(p.container_type), nullIf(p.seal_no), nullIf(p.notes)]
    );
    await recordPartnerChange(tx, { containerId: existing.id, role: 'OWNER', fromPartnerId: existing.owner_partner_id, toPartnerId: updated.owner_partner_id, notes: `Linked to job ${shipment.job_no}` });
    await recordPartnerChange(tx, { containerId: existing.id, role: 'AGENT', fromPartnerId: existing.current_agent_id, toPartnerId: updated.current_agent_id, notes: `Linked to job ${shipment.job_no}` });
    return { container: updated, created: false, movement: null };
  }
  const created = await tx.one(
    `INSERT INTO cntr_containers(
       container_no, container_type, owner_type, owner_partner_id, status, current_office_id,
       current_depot_id, current_agent_id, shipment_id, last_location, seal_no, free_until, notes, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [
      no, upperOr(p.container_type, '40GP'), upperOr(p.owner_type, ownerPartner ? 'LEASED' : 'OWNED'),
      ownerPartner?.id || null, upperOr(p.container_status, depot ? 'AT_DEPOT' : 'GATED_OUT'), officeId,
      depot?.id || null, agent?.id || null, shipment.id, depot?.name || shipment.origin || null,
      nullIf(p.seal_no), nullIf(p.free_until), nullIf(p.notes) || `Registered from booking ${shipment.job_no}`, user?.id || null,
    ]
  );
  await recordPartnerChange(tx, { containerId: created.id, role: 'OWNER', fromPartnerId: null, toPartnerId: ownerPartner?.id, notes: `Registered from booking ${shipment.job_no}` });
  await recordPartnerChange(tx, { containerId: created.id, role: 'AGENT', fromPartnerId: null, toPartnerId: agent?.id, notes: `Registered from booking ${shipment.job_no}` });

  let container = created;
  let movement = null;
  if (p.record_movement !== false) {
    const move = await postMovement(tx, {
      container_id: created.id, movement_type: 'GATE_OUT',
      move_date: p.move_date || new Date().toISOString().slice(0, 10),
      from_office_id: officeId, to_office_id: officeId, from_depot_id: depot?.id || null,
      shipment_id: shipment.id, reference_no: shipment.job_no,
      notes: `Auto-registered from booking ${shipment.job_no}`,
    }, user);
    container = move.container;
    movement = move.movement;
  }
  return { container, created: true, movement };
}

/** Refresh shipments.container_no / container_type from the container master (first class-job list is the source of truth). */
export async function syncJobContainerSummary(tx, shipmentId) {
  const rows = await tx.q(`SELECT container_no, container_type FROM cntr_containers WHERE shipment_id=$1 ORDER BY id`, [shipmentId]);
  const list = rows.map((r) => r.container_no).join(', ') || null;
  const type = rows[0]?.container_type || null;
  const s = rows.length
    ? await tx.one(`UPDATE shipments SET container_no=$2, container_type=COALESCE($3, container_type), updated_at=now() WHERE id=$1 RETURNING id, job_no, container_no, container_type`, [shipmentId, list, type])
    : await tx.one(`UPDATE shipments SET container_no=NULL, updated_at=now() WHERE id=$1 RETURNING id, job_no, container_no, container_type`, [shipmentId]);
  return { count: rows.length, container_no: s?.container_no || null, container_type: s?.container_type || null };
}

/** All containers on one Job ID (first-class list), with owner / agent codes and depot. */
export async function listJobContainers(tx, shipmentIdOrJob) {
  const s = await getShipment(tx, shipmentIdOrJob);
  if (!s) fail(404, 'shipment not found');
  return tx.q(
    `SELECT c.*, o.code office_code, d.code depot_code, d.name depot_name, a.code agent_code, a.name agent_name,
            ow.code owner_code, ow.name owner_name, s.job_no
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN partners a ON a.id=c.current_agent_id
       LEFT JOIN partners ow ON ow.id=c.owner_partner_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
      WHERE c.shipment_id=$1 ORDER BY c.id`, [s.id]
  );
}

/**
 * Set the whole container list of a Job ID in one call (first-class multi-container job list).
 *   - listed containers are attached (new ones auto-registered in the master, owner register,
 *     partner history and gate-out movement; existing ones linked to this job)
 *   - containers previously on the job but missing from the list are detached (shipment_id = NULL)
 *   - the job's container_no summary is re-synced to the list ("MSCU..., TCLU...")
 * Pass p.container_no = "" to clear the list. Other job fields (mbl, vessel, ...) are left untouched.
 * Returns { job_no, containers, added, removed, count, container_no, text }.
 */
export async function setJobContainers(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id || p.job_no);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const input = p.containers !== undefined ? p.containers : p.container_no;
  const wanted = normalizeContainerList(input);
  const carrierRow = await tx.one(
    `SELECT carrier_id FROM bookings WHERE shipment_id=$1 AND carrier_id IS NOT NULL ORDER BY id DESC LIMIT 1`, [s.id]
  ) || await tx.one(`SELECT carrier_id FROM shipment_booking_details WHERE shipment_id=$1 AND carrier_id IS NOT NULL LIMIT 1`, [s.id]);
  const existing = await tx.q(`SELECT id, container_no FROM cntr_containers WHERE shipment_id=$1`, [s.id]);
  const existingNos = new Set(existing.map((r) => r.container_no));
  const added = [];
  const removed = [];
  for (const r of wanted) {
    const wasOnJob = existingNos.has(r.container_no);
    const res = await attachContainerToJob(tx, {
      container_no: r.container_no,
      container_type: r.container_type || null,
      seal_no: r.seal_no || null,
      notes: r.notes || null,
      shipment_id: s.id,
      office_id: p.office_id || s.office_id,
      owner_partner_id: p.owner_partner_id || carrierRow?.carrier_id || null,
      current_agent_id: p.current_agent_id || null,
      free_until: p.free_until || null,
    }, user);
    if (!wasOnJob) added.push(res.container.container_no);
  }
  for (const row of existing) {
    if (wanted.some((r) => r.container_no === row.container_no)) continue;
    await tx.run(`UPDATE cntr_containers SET shipment_id=NULL, updated_at=now() WHERE id=$1`, [row.id]);
    removed.push(row.container_no);
  }
  const summary = await syncJobContainerSummary(tx, s.id);
  const containers = await listJobContainers(tx, s.id);
  return {
    shipment_id: s.id,
    job_no: s.job_no,
    count: containers.length,
    container_no: summary.container_no,
    container_type: summary.container_type,
    added,
    removed,
    containers,
    text: containerListText(containers),
  };
}

/** Remove one container from a Job ID (detach only — the container stays in the master). */
export async function detachContainerFromJob(tx, p, user) {
  const s = await getShipment(tx, p.shipment_id || p.job_no);
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const no = String(p.container_no || '').trim().toUpperCase();
  if (!no) fail(422, 'container_no is required');
  const row = await tx.one(`SELECT id, shipment_id, container_no FROM cntr_containers WHERE container_no=$1`, [no]);
  if (!row) fail(404, `container ${no} not found`);
  if (Number(row.shipment_id) !== Number(s.id)) fail(409, `container ${no} is not on job ${s.job_no}`);
  const open = await tx.one(`SELECT COUNT(*)::int n FROM cntr_det_applications WHERE container_id=$1 AND waiver_status IN ('REQUESTED')`, [row.id]);
  if (Number(open?.n || 0) > 0) fail(409, `container ${no} has a DEM/DET waiver awaiting approval and cannot be detached from ${s.job_no}`);
  await tx.run(`UPDATE cntr_containers SET shipment_id=NULL, updated_at=now() WHERE id=$1`, [row.id]);
  const summary = await syncJobContainerSummary(tx, s.id);
  const containers = await listJobContainers(tx, s.id);
  return { shipment_id: s.id, job_no: s.job_no, detached: no, count: containers.length, container_no: summary.container_no, container_no_list: containers.map((c) => c.container_no), containers, text: containerListText(containers) };
}

/**
 * Ensure every container referenced on a Job ID (shipments.container_no) is registered in the
 * container master, its lessor is in the owner register and its gate-out movement exists.
 * Idempotent: only missing containers are created; returns the ones newly registered.
 */
export async function backfillContainerRegisters(tx, user) {
  const rows = await tx.q(
    `SELECT s.id shipment_id, s.job_no, s.office_id, s.container_no, s.container_type, s.status,
            COALESCE(
              (SELECT b.carrier_id FROM bookings b WHERE b.shipment_id=s.id AND b.carrier_id IS NOT NULL ORDER BY b.id DESC LIMIT 1),
              (SELECT d.carrier_id FROM shipment_booking_details d WHERE d.shipment_id=s.id AND d.carrier_id IS NOT NULL LIMIT 1)
            ) carrier_id
       FROM shipments s
      WHERE s.container_no IS NOT NULL AND btrim(s.container_no) <> ''
      ORDER BY s.id`
  );
  const registered = [];
  for (const row of rows) {
    for (const no of parseContainerNumbers(row.container_no)) {
      const exists = await tx.one(`SELECT id FROM cntr_containers WHERE container_no=$1`, [no]);
      if (exists) continue;
      const r = await attachContainerToJob(tx, {
        container_no: no, container_type: row.container_type, shipment_id: row.shipment_id,
        office_id: row.office_id, owner_partner_id: row.carrier_id || null,
      }, user);
      registered.push({ container_id: r.container.id, container_no: r.container.container_no, job_no: row.job_no, owner_id: r.container.owner_partner_id });
    }
  }
  return registered;
}

async function findContainer(tx, p) {
  const c = p.container_id
    ? await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(p.container_id)])
    : await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [String(p.container_no || '').toUpperCase()]);
  if (!c) fail(404, 'container not found');
  return c;
}

// ---------------------------------------------------------------- DEPOTS
export async function listDepots(tx, q = {}) {
  return tx.q(
    `SELECT d.*, o.code office_code, o.name office_name FROM cntr_depots d
       JOIN offices o ON o.id=d.office_id
      WHERE ($1::int IS NULL OR d.office_id=$1)
      ORDER BY d.id DESC LIMIT $2`,
    [intOrNull(q.office_id), Number(q.limit) || 100]
  );
}

export async function createDepot(tx, p, user) {
  const office = await getOffice(tx, officeScoped(user) ? Number(user.office_id) : p.office_id);
  const code = String(p.code || '').trim().toUpperCase();
  const name = String(p.name || '').trim();
  if (!code || !name) fail(422, 'depot code and name are required');
  const exists = await tx.one(`SELECT id FROM cntr_depots WHERE code=$1`, [code]);
  if (exists) fail(409, `depot ${code} already exists`);
  return tx.one(
    `INSERT INTO cntr_depots(office_id, code, name, address, contact, active)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [office.id, code, name, nullIf(p.address), nullIf(p.contact), p.active !== false]
  );
}

// ---------------------------------------------------------------- CONTAINER MASTER
export async function listContainers(tx, q = {}) {
  return tx.q(
    `SELECT c.*, o.code office_code, d.code depot_code, d.name depot_name,
            a.code agent_code, a.name agent_name, s.job_no,
            ow.code owner_code, ow.name owner_name
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN partners a ON a.id=c.current_agent_id
       LEFT JOIN partners ow ON ow.id=c.owner_partner_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
      WHERE ($1::int IS NULL OR c.current_office_id=$1)
        AND ($2::text IS NULL OR c.status=$2)
        AND ($4::text IS NULL OR s.job_no=$4)
        AND ($5::int IS NULL OR c.shipment_id=$5)
      ORDER BY c.id DESC LIMIT $3`,
    [intOrNull(q.office_id), nullIf(q.status), Number(q.limit) || 100, nullIf(q.job_no), intOrNull(q.shipment_id)]
  );
}

export async function registerContainer(tx, p, user) {
  const no = String(p.container_no || '').trim().toUpperCase();
  if (!no) fail(422, 'container_no is required');
  const type = upperOr(p.container_type, '40GP');
  if (!CONTAINER_TYPES.includes(type)) fail(422, `container_type must be one of ${CONTAINER_TYPES.join(', ')}`);
  const status = upperOr(p.status, 'AVAILABLE');
  if (!CONTAINER_STATUSES.includes(status)) fail(422, `invalid container status ${status}`);
  const dup = await tx.one(`SELECT id FROM cntr_containers WHERE container_no=$1`, [no]);
  if (dup) fail(409, `container ${no} already registered`);

  const shipment = p.shipment_id || p.job_no ? await getShipment(tx, p.shipment_id || p.job_no) : null;
  if (shipment) assertOffice(user, shipment.office_id, `job ${shipment.job_no}`);
  let office = null;
  if (officeScoped(user)) office = await getOffice(tx, Number(user.office_id));
  else if (p.current_office_id) office = await getOffice(tx, p.current_office_id);
  else if (shipment) office = await getOffice(tx, shipment.office_id);
  const depot = p.current_depot_id ? await tx.one(`SELECT * FROM cntr_depots WHERE id=$1`, [Number(p.current_depot_id)]) : null;
  if (p.current_depot_id && !depot) fail(404, 'depot not found');
  const agent = p.current_agent_id ? await getPartner(tx, p.current_agent_id) : null;
  const owner = p.owner_partner_id ? await getPartner(tx, p.owner_partner_id) : null;

  const created = await tx.one(
    `INSERT INTO cntr_containers(
       container_no, container_type, owner_type, owner_partner_id, status, current_office_id,
       current_depot_id, current_agent_id, shipment_id, last_location, seal_no, free_until, notes, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [
      no, type, upperOr(p.owner_type, 'LEASED'), owner?.id || null, status,
      office?.id || null, depot?.id || null, agent?.id || null, shipment?.id || null,
      nullIf(p.last_location), nullIf(p.seal_no), nullIf(p.free_until), nullIf(p.notes), user?.id || null,
    ]
  );
  await recordPartnerChange(tx, { containerId: created.id, role: 'OWNER', fromPartnerId: null, toPartnerId: owner?.id, notes: 'Container registered' });
  await recordPartnerChange(tx, { containerId: created.id, role: 'AGENT', fromPartnerId: null, toPartnerId: agent?.id, notes: 'Container registered' });
  return created;
}

// ---------------------------------------------------------------- MOVEMENTS
export async function listMovements(tx, q = {}) {
  return tx.q(
    `SELECT m.*, c.container_no, s.job_no,
            fo.code from_office_code, tfo.code to_office_code,
            fd.code from_depot_code, td.code to_depot_code,
            fa.code from_agent_code, ta.code to_agent_code
       FROM cntr_movements m
       JOIN cntr_containers c ON c.id=m.container_id
       LEFT JOIN shipments s ON s.id=m.shipment_id
       LEFT JOIN offices fo ON fo.id=m.from_office_id
       LEFT JOIN offices tfo ON tfo.id=m.to_office_id
       LEFT JOIN cntr_depots fd ON fd.id=m.from_depot_id
       LEFT JOIN cntr_depots td ON td.id=m.to_depot_id
       LEFT JOIN partners fa ON fa.id=m.from_agent_id
       LEFT JOIN partners ta ON ta.id=m.to_agent_id
      WHERE ($1::bigint IS NULL OR m.container_id=$1)
        AND ($2::int IS NULL OR m.from_office_id=$2 OR m.to_office_id=$2)
      ORDER BY m.id DESC LIMIT $3`,
    [intOrNull(q.container_id), intOrNull(q.office_id), Number(q.limit) || 100]
  );
}

export async function postMovement(tx, p, user) {
  const c = await findContainer(tx, p);
  const type = upperOr(p.movement_type, '');
  if (!MOVEMENT_TYPES.includes(type)) fail(422, `movement_type must be one of ${MOVEMENT_TYPES.join(', ')}`);
  const fromOffice = p.from_office_id ? await getOffice(tx, p.from_office_id) : null;
  const toOffice = p.to_office_id ? await getOffice(tx, p.to_office_id) : null;
  const fromDepot = p.from_depot_id ? await tx.one(`SELECT * FROM cntr_depots WHERE id=$1`, [Number(p.from_depot_id)]) : null;
  const toDepot = p.to_depot_id ? await tx.one(`SELECT * FROM cntr_depots WHERE id=$1`, [Number(p.to_depot_id)]) : null;
  if ((p.from_depot_id && !fromDepot) || (p.to_depot_id && !toDepot)) fail(404, 'depot not found');
  const fromAgent = p.from_agent_id ? await getPartner(tx, p.from_agent_id) : null;
  const toAgent = p.to_agent_id ? await getPartner(tx, p.to_agent_id) : null;
  const toOwner = p.to_owner_id || p.owner_partner_id ? await getPartner(tx, p.to_owner_id || p.owner_partner_id) : null;
  const shipment = p.shipment_id || p.job_no ? await getShipment(tx, p.shipment_id || p.job_no) : null;

  const fee = dec(p.fee_amount || 0);
  if (fee < 0n) fail(422, 'fee_amount cannot be negative');
  const chargeCode = upperOr(p.charge_code, MOVEMENT_CHARGE[type] || 'OPT');
  let charge = null;
  if (fee > 0n && (shipment || c.shipment_id)) {
    const job = shipment || await getShipment(tx, c.shipment_id);
    charge = await addShipmentCharge(tx, job.id, {
      charge_code: chargeCode,
      layer: 'SELL',
      qty: 1,
      unit_rate: fee,
      description: `${type.replace(/_/g, ' ')} ${c.container_no} · ${job.job_no}`,
      source_type: 'MANUAL',
    }, user);
  }

  const moveDate = p.move_date ? `${String(p.move_date).slice(0, 19).replace('T', ' ')}` : null;
  const movement = await tx.one(
    `INSERT INTO cntr_movements(
       container_id, movement_type, move_date, from_office_id, to_office_id,
       from_depot_id, to_depot_id, from_agent_id, to_agent_id, shipment_id,
       reference_no, seal_no, charge_code, fee_amount, charge_id, notes, created_by
     ) VALUES ($1,$2,COALESCE($3::timestamp, now()),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING *`,
    [
      c.id, type, moveDate, fromOffice?.id || null, toOffice?.id || null,
      fromDepot?.id || null, toDepot?.id || null, fromAgent?.id || null, toAgent?.id || null,
      shipment?.id || c.shipment_id || null, nullIf(p.reference_no),
      nullIf(p.seal_no) || c.seal_no, chargeCode, fmt(fee), charge?.id || null, nullIf(p.notes), user?.id || null,
    ]
  );

  const newStatus = MOVEMENT_STATUS[type] || c.status;
  const newAgentId = toAgent?.id || fromAgent?.id || c.current_agent_id || null;
  const newOwnerId = toOwner?.id || c.owner_partner_id || null;
  const updated = await tx.one(
    `UPDATE cntr_containers
        SET status=$2, current_office_id=$3, current_depot_id=$4, current_agent_id=$5,
            shipment_id=$6, last_location=$7, seal_no=$8, owner_partner_id=$9,
            owner_stock_since = CASE WHEN $10::boolean THEN NULL ELSE owner_stock_since END,
            updated_at=now()
      WHERE id=$1 RETURNING *`,
    [
      c.id, newStatus,
      toOffice?.id || fromOffice?.id || c.current_office_id,
      toDepot?.id || fromDepot?.id || c.current_depot_id,
      newAgentId,
      shipment?.id || c.shipment_id,
      nullIf(p.last_location) || toDepot?.name || fromDepot?.name || nullIf(p.reference_no) || c.last_location,
      nullIf(p.seal_no) || c.seal_no,
      newOwnerId,
      Boolean(toAgent?.id),
    ]
  );

  // Every movement that changes the holder or the owner leaves a partner-change record.
  const moveNote = `${type.replace(/_/g, ' ')} movement${p.reference_no ? ` · ${p.reference_no}` : ''}`;
  const partnerChanges = [];
  const agentChange = await recordPartnerChange(tx, {
    containerId: c.id, movementId: movement.id, role: 'AGENT',
    fromPartnerId: c.current_agent_id, toPartnerId: updated.current_agent_id, notes: moveNote,
  });
  if (agentChange) partnerChanges.push(agentChange);
  const ownerChange = await recordPartnerChange(tx, {
    containerId: c.id, movementId: movement.id, role: 'OWNER',
    fromPartnerId: c.owner_partner_id, toPartnerId: updated.owner_partner_id, notes: `${moveNote} · owner handover`,
  });
  if (ownerChange) partnerChanges.push(ownerChange);

  return {
    movement,
    container: updated,
    charge: charge ? { id: charge.id, charge_code: charge.charge_code, amount: charge.amount } : null,
    partner_changes: partnerChanges,
  };
}

// ---------------------------------------------------------------- AGENT TASKS
export async function listTasks(tx, q = {}) {
  return tx.q(
    `SELECT t.*, c.container_no, s.job_no, o.code office_code,
            a.code agent_code, a.name agent_name
       FROM cntr_agent_tasks t
       JOIN cntr_containers c ON c.id=t.container_id
       LEFT JOIN shipments s ON s.id=t.shipment_id
       LEFT JOIN offices o ON o.id=t.office_id
       LEFT JOIN partners a ON a.id=t.agent_id
      WHERE ($1::int IS NULL OR t.office_id=$1)
        AND ($2::int IS NULL OR t.agent_id=$2)
        AND ($3::text IS NULL OR t.status=$3)
      ORDER BY t.id DESC LIMIT $4`,
    [intOrNull(q.office_id), intOrNull(q.agent_id), nullIf(q.status), Number(q.limit) || 100]
  );
}

export async function createTask(tx, p, user) {
  const c = await findContainer(tx, p);
  const agent = await getPartner(tx, p.agent_id);
  const type = upperOr(p.task_type, '');
  if (!TASK_TYPES.includes(type)) fail(422, `task_type must be one of ${TASK_TYPES.join(', ')}`);
  const status = upperOr(p.status, 'OPEN');
  if (!TASK_STATUSES.includes(status)) fail(422, `invalid task status ${status}`);
  const office = officeScoped(user) ? await getOffice(tx, Number(user.office_id)) : (p.office_id ? await getOffice(tx, p.office_id) : (c.current_office_id ? await getOffice(tx, c.current_office_id) : null));
  if (!office) fail(422, 'task office_id is required (container has no branch)');
  const shipment = p.shipment_id || p.job_no ? await getShipment(tx, p.shipment_id || p.job_no) : null;
  const n = await tx.val(`SELECT COUNT(*)::int FROM cntr_agent_tasks`);
  const taskNo = `CT-${new Date().getFullYear()}-${String(Number(n) + 1).padStart(5, '0')}`;
  return tx.one(
    `INSERT INTO cntr_agent_tasks(
       task_no, container_id, office_id, agent_id, task_type, status, due_date,
       shipment_id, reference_no, charge_code, fee_amount, notes, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [
      taskNo, c.id, office.id, agent.id, type, status, nullIf(p.due_date),
      shipment?.id || c.shipment_id || null, nullIf(p.reference_no),
      upperOr(p.charge_code, null) || 'OPT', fmt(dec(p.fee_amount || 0)), nullIf(p.notes), user?.id || null,
    ]
  );
}

export async function setTaskStatus(tx, id, p, user) {
  const t = await tx.one(`SELECT * FROM cntr_agent_tasks WHERE id=$1`, [Number(id)]);
  if (!t) fail(404, 'agent task not found');
  assertOffice(user, t.office_id, 'agent task');
  const status = upperOr(p.status, '');
  if (!TASK_STATUSES.includes(status)) fail(422, `invalid task status ${status}`);
  let charge = null;
  let fee = dec(p.fee_amount ?? t.fee_amount ?? 0);
  if (fee < 0n) fail(422, 'fee_amount cannot be negative');
  const chargeCode = upperOr(p.charge_code, t.charge_code) || 'OPT';
  if (status === 'DONE' && fee > 0n && t.shipment_id) {
    charge = await addShipmentCharge(tx, t.shipment_id, {
      charge_code: chargeCode,
      layer: 'SELL',
      qty: 1,
      unit_rate: fee,
      description: `${t.task_type.replace(/_/g, ' ')} ${t.task_no}`,
      source_type: 'MANUAL',
    }, user);
  }
  const task = await tx.one(
    `UPDATE cntr_agent_tasks
        SET status=$2, completed_at=$3, fee_amount=$4, charge_code=$5, charge_id=$6, notes=COALESCE($7,notes)
      WHERE id=$1 RETURNING *`,
    [
      t.id, status, status === 'DONE' ? new Date().toISOString() : null,
      fmt(fee), chargeCode, charge?.id || t.charge_id, nullIf(p.notes),
    ]
  );
  return { task, charge: charge ? { id: charge.id, charge_code: charge.charge_code, amount: charge.amount } : null };
}

// ---------------------------------------------------------------- BRANCH SUMMARY
export async function branchSummary(tx, officeId = null) {
  const only = officeId == null ? null : Number(officeId);
  const offices = only
    ? await tx.q(`SELECT id, code, name, kind FROM offices WHERE id=$1 ORDER BY id`, [only])
    : await tx.q(`SELECT id, code, name, kind FROM offices ORDER BY id`);
  const containers = await tx.q(
    `SELECT current_office_id office_id, status, COUNT(*)::int n
       FROM cntr_containers WHERE current_office_id IS NOT NULL
      GROUP BY current_office_id, status`
  );
  const moves = await tx.q(
    `SELECT office_id, direction, COUNT(*)::int n FROM (
        SELECT from_office_id office_id, 'OUT' direction FROM cntr_movements WHERE from_office_id IS NOT NULL
        UNION ALL
        SELECT to_office_id office_id, 'IN' direction FROM cntr_movements WHERE to_office_id IS NOT NULL
     ) x GROUP BY office_id, direction`
  );
  const tasks = await tx.q(
    `SELECT office_id, status, COUNT(*)::int n FROM cntr_agent_tasks GROUP BY office_id, status`
  );
  const depots = await tx.q(`SELECT office_id, COUNT(*)::int n FROM cntr_depots GROUP BY office_id`);
  const by = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(Number(r.office_id))) m.set(Number(r.office_id), {});
      m.get(Number(r.office_id))[r.status || r.direction] = Number(r.n);
    }
    return m;
  };
  const cm = by(containers), mm = by(moves), tm = by(tasks), dm = by(depots);
  return offices.map((o) => ({
    ...o,
    containers: Object.values(cm.get(o.id) || {}).reduce((a, b) => a + b, 0),
    container_status: cm.get(o.id) || {},
    movements_in: (mm.get(o.id) || {}).IN || 0,
    movements_out: (mm.get(o.id) || {}).OUT || 0,
    depots: (dm.get(o.id) || {}).n || 0,
    tasks_open: Object.entries(tm.get(o.id) || {}).reduce((a, [k, v]) => a + (k === 'DONE' || k === 'CANCELLED' ? 0 : v), 0),
    tasks_done: (tm.get(o.id) || {}).DONE || 0,
    task_status: tm.get(o.id) || {},
  }));
}

/** Per-agent container stock: who is holding what, in which branch, in which status. */
export async function agentStockReport(tx, officeId = null) {
  const rows = await tx.q(
    `SELECT p.id agent_id, p.code agent_code, p.name agent_name,
            o.id office_id, o.code office_code, c.status,
            COUNT(*)::int qty
       FROM cntr_containers c
       JOIN partners p ON p.id=c.current_agent_id
       LEFT JOIN offices o ON o.id=c.current_office_id
      WHERE ($1::int IS NULL OR c.current_office_id=$1)
      GROUP BY p.id, p.code, p.name, o.id, o.code, c.status
      ORDER BY p.code, o.code, c.status`,
    [officeId == null ? null : Number(officeId)]
  );
  const byAgent = new Map();
  for (const r of rows) {
    const key = `${r.agent_id}:${r.office_id || 0}`;
    if (!byAgent.has(key)) byAgent.set(key, {
      agent_id: r.agent_id, agent_code: r.agent_code, agent_name: r.agent_name,
      office_id: r.office_id, office_code: r.office_code || '—', total: 0, by_status: {},
    });
    const a = byAgent.get(key);
    a.total += Number(r.qty);
    a.by_status[r.status] = Number(r.qty);
  }
  return [...byAgent.values()];
}

/** Live container status with its latest movement for a movement-status report. */
export async function movementStatusReport(tx, officeId = null) {
  return tx.q(
    `SELECT c.id, c.container_no, c.container_type, c.status, c.owner_type,
            c.current_office_id, c.current_depot_id, c.current_agent_id, c.shipment_id,
            c.last_location, c.owner_stock_since, c.updated_at,
            o.code office_code, p.code owner_partner_code,
            d.code depot_code, ag.code agent_code,
            COALESCE(s.job_no, lj.job_no) job_no,
            lm.movement_type last_movement, lm.move_date last_movement_at,
            lm.from_office_code, lm.to_office_code
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN partners p ON p.id=c.owner_partner_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN partners ag ON ag.id=c.current_agent_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
       LEFT JOIN LATERAL (
         SELECT s2.job_no FROM cntr_owner_charges oc
           JOIN shipments s2 ON s2.id=oc.shipment_id
          WHERE oc.container_id=c.id ORDER BY oc.id DESC LIMIT 1
       ) lj ON TRUE
       LEFT JOIN LATERAL (
         SELECT m.movement_type, m.move_date,
                fo.code from_office_code, tfo.code to_office_code
           FROM cntr_movements m
           LEFT JOIN offices fo ON fo.id=m.from_office_id
           LEFT JOIN offices tfo ON tfo.id=m.to_office_id
          WHERE m.container_id=c.id ORDER BY m.id DESC LIMIT 1
       ) lm ON TRUE
      WHERE ($1::int IS NULL OR c.current_office_id=$1)
      ORDER BY c.id DESC`,
    [officeId == null ? null : Number(officeId)]
  );
}

// ---------------------------------------------------------------- GLOBAL STOCK
const AVAILABLE_STATUSES = ['AVAILABLE', 'AT_DEPOT', 'EMPTY_RETURNED'];
const ALLOCATED_STATUSES = ['GATED_OUT', 'IN_TRANSIT', 'AT_CUSTOMS', 'AT_FACILITY'];
const BLOCKED_STATUSES = ['HOLD', 'DAMAGED'];
const STOCK_STATUSES = [...AVAILABLE_STATUSES, ...ALLOCATED_STATUSES, ...BLOCKED_STATUSES];

function stockBucket(extra = {}) {
  return { ...extra, containers: 0, available: 0, allocated: 0, blocked: 0, in_owner_stock: 0, available_in_stock: 0, with_agent: 0, by_status: {} };
}
function stockBump(b, c) {
  b.containers += 1;
  b.by_status[c.status] = (b.by_status[c.status] || 0) + 1;
  const avail = AVAILABLE_STATUSES.includes(c.status);
  if (avail) b.available += 1;
  else if (ALLOCATED_STATUSES.includes(c.status)) b.allocated += 1;
  else if (BLOCKED_STATUSES.includes(c.status)) b.blocked += 1;
  const inStock = Boolean(c.owner_stock_since);
  if (inStock) { b.in_owner_stock += 1; if (avail) b.available_in_stock += 1; }
  if (c.current_agent_id) b.with_agent += 1;
}
const stockPct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/** Global container stock & availability rolled up by continent -> region -> country -> branch (office). */
export async function globalStockReport(tx, q = {}) {
  const rows = await tx.q(
    `SELECT c.id, c.status, c.owner_type, c.owner_stock_since, c.current_agent_id, c.shipment_id,
            o.id office_id, o.code office_code, o.name office_name,
            COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), NULLIF(UPPER(TRIM(doff.country)), '')) country_code,
            g.country_name, g.region_code, g.region_name, g.continent_code, g.continent_name
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN offices doff ON doff.id=d.office_id
       LEFT JOIN geo_country_map g
              ON g.country_code = COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), NULLIF(UPPER(TRIM(doff.country)), ''))
      WHERE c.status <> 'RETIRED'
      ORDER BY c.id`
  );
  const fOffice = intOrNull(q.office_id);
  const fCountry = nullIf(q.country_code)?.toUpperCase() || null;
  const fRegion = nullIf(q.region_code)?.toUpperCase() || null;
  const fContinent = nullIf(q.continent_code)?.toUpperCase() || null;
  const fStatus = nullIf(q.status)?.toUpperCase() || null;

  const totals = stockBucket();
  const continents = new Map(), regions = new Map(), countries = new Map(), branches = new Map();
  for (const r of rows) {
    const countryCode = r.country_code || 'UN';
    const regionCode = r.region_code || 'UNK';
    const continentCode = r.continent_code || 'UNK';
    if (fOffice && Number(r.office_id) !== fOffice) continue;
    if (fCountry && countryCode !== fCountry) continue;
    if (fRegion && regionCode !== fRegion) continue;
    if (fContinent && continentCode !== fContinent) continue;
    if (fStatus && r.status !== fStatus) continue;

    const geo = {
      continent_code: continentCode,
      continent_name: r.continent_name || 'Unassigned',
      region_code: regionCode,
      region_name: r.region_name || 'Unassigned',
      country_code: countryCode,
      country_name: r.country_name || r.country_code || 'Unassigned',
    };
    stockBump(totals, r);
    const add = (map, key, extra) => {
      if (!map.has(key)) map.set(key, stockBucket(extra));
      stockBump(map.get(key), r);
    };
    add(continents, continentCode, { continent_code: geo.continent_code, continent_name: geo.continent_name });
    add(regions, `${continentCode}:${regionCode}`, { ...geo });
    add(countries, countryCode, { ...geo });
    add(branches, `${continentCode}:${regionCode}:${countryCode}:${r.office_id || 0}`, {
      ...geo,
      office_id: r.office_id ? Number(r.office_id) : null,
      office_code: r.office_code || 'UNASSIGNED',
      office_name: r.office_name || 'Unassigned branch',
    });
  }
  const finish = (b) => ({
    ...b,
    share_pct: stockPct(b.containers, totals.containers),
    availability_pct: stockPct(b.available, b.containers),
    utilisation_pct: stockPct(b.allocated, b.containers),
  });
  const by_status = STOCK_STATUSES.map((s) => ({
    status: s,
    containers: totals.by_status[s] || 0,
    share_pct: stockPct(totals.by_status[s] || 0, totals.containers),
  }));
  return {
    generated_at: new Date().toISOString(),
    filters: { office_id: fOffice, country_code: fCountry, region_code: fRegion, continent_code: fContinent, status: fStatus },
    totals: {
      ...finish(totals),
      in_stock_pct: stockPct(totals.in_owner_stock, totals.containers),
    },
    by_continent: [...continents.values()].map(finish).sort((a, b) => b.containers - a.containers || a.continent_name.localeCompare(b.continent_name)),
    by_region: [...regions.values()].map(finish).sort((a, b) => a.continent_name.localeCompare(b.continent_name) || b.containers - a.containers),
    by_country: [...countries.values()].map(finish).sort((a, b) => a.continent_name.localeCompare(b.continent_name) || a.region_name.localeCompare(b.region_name) || b.containers - a.containers),
    by_branch: [...branches.values()].map(finish).sort((a, b) => a.continent_name.localeCompare(b.continent_name) || a.region_name.localeCompare(b.region_name) || a.country_name.localeCompare(b.country_name) || a.office_code.localeCompare(b.office_code)),
    by_status,
  };
}

/** Partner-change history: every owner / agent change caused by a movement or stock return. */
export async function listPartnerHistory(tx, q = {}) {
  return tx.q(
    `SELECT h.*, c.container_no, m.movement_type, m.reference_no movement_ref,
            fp.code from_partner_code, fp.name from_partner_name,
            tp.code to_partner_code, tp.name to_partner_name
       FROM cntr_partner_history h
       JOIN cntr_containers c ON c.id=h.container_id
       LEFT JOIN cntr_movements m ON m.id=h.movement_id
       LEFT JOIN partners fp ON fp.id=h.from_partner_id
       LEFT JOIN partners tp ON tp.id=h.to_partner_id
      WHERE ($1::bigint IS NULL OR h.container_id=$1)
        AND ($2::text IS NULL OR h.role=$2)
        AND ($4::int IS NULL OR c.current_office_id=$4)
      ORDER BY h.id DESC LIMIT $3`,
    [intOrNull(q.container_id), nullIf(q.role), Number(q.limit) || 100, intOrNull(q.office_id)]
  );
}

/** Owner container register with current status, holder, branch, depot and last movement. */
export async function listOwnerContainers(tx, q = {}) {
  return tx.q(
    `SELECT * FROM v_owner_containers
      WHERE ($1::int IS NULL OR owner_partner_id=$1)
        AND ($2::text IS NULL OR status=$2)
        AND ($3::int IS NULL OR current_office_id=$3)
      ORDER BY owner_code NULLS LAST, container_no
      LIMIT $4`,
    [intOrNull(q.owner_partner_id), nullIf(q.status), intOrNull(q.office_id), Number(q.limit) || 200]
  );
}

// ---------------------------------------------------------------- CONTAINER JOURNEY
export const ACQUISITION_TYPES = ['PURCHASE', 'EXCHANGE', 'LEASE', 'ONE_WAY'];
const ACQUISITION_LABEL = { PURCHASE: 'Purchase', EXCHANGE: 'Exchange', LEASE: 'Lease', ONE_WAY: 'One-way lease' };
const journeyAcqNote = (c) => `${ACQUISITION_LABEL[c.acquisition_type] || c.acquisition_type} acquisition${c.acquisition_ref ? ` · ${c.acquisition_ref}` : ''}`;
const journeyDate = (v, len = 10) => (v ? String(v).slice(0, len).replace('T', ' ') : null);

/** Start a container's journey: how it entered the fleet (purchase, exchange, lease or one-way lease). */
export async function startContainerJourney(tx, p, user) {
  const no = String(p.container_no || '').trim().toUpperCase();
  if (!no) fail(422, 'container_no is required');
  const acq = upperOr(p.acquisition_type, 'LEASE');
  if (!ACQUISITION_TYPES.includes(acq)) fail(422, `acquisition_type must be one of ${ACQUISITION_TYPES.join(', ')}`);
  const type = upperOr(p.container_type, '40GP');
  if (!CONTAINER_TYPES.includes(type)) fail(422, `container_type must be one of ${CONTAINER_TYPES.join(', ')}`);
  const status = upperOr(p.status, 'AVAILABLE');
  if (!CONTAINER_STATUSES.includes(status)) fail(422, `invalid container status ${status}`);
  const partnerRef = p.partner_id || p.acquired_from_partner_id || null;
  const partner = partnerRef ? await getPartner(tx, partnerRef) : null;
  if ((acq === 'LEASE' || acq === 'ONE_WAY') && !partner) fail(422, `${ACQUISITION_LABEL[acq]} requires a lessor partner`);
  const returnOffice = p.return_office_id ? await getOffice(tx, p.return_office_id) : null;
  if (p.return_office_id && !returnOffice) fail(404, 'return office not found');
  const office = p.current_office_id || p.office_id ? await getOffice(tx, p.current_office_id || p.office_id) : null;
  const depot = p.current_depot_id ? await tx.one(`SELECT * FROM cntr_depots WHERE id=$1`, [Number(p.current_depot_id)]) : null;
  if (p.current_depot_id && !depot) fail(404, 'depot not found');
  const agent = p.current_agent_id ? await getPartner(tx, p.current_agent_id) : null;
  const cost = dec(p.acquisition_cost || 0);
  if (cost < 0n) fail(422, 'acquisition_cost cannot be negative');
  const currency = upperOr(p.acquisition_currency, 'USD');
  const acqDate = nullIf(p.acquisition_date);
  const ownerType = acq === 'PURCHASE' || acq === 'EXCHANGE' ? 'OWNED' : 'LEASED';
  const owner = acq === 'LEASE' || acq === 'ONE_WAY' ? await ensureOwner(tx, partner.id, user) : null;
  const ownerPartnerId = owner ? partner.id : null;
  const existing = await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [no]);
  if (existing && (existing.journey_started_at || existing.acquisition_type)) {
    fail(409, `journey for ${no} already started (${existing.acquisition_type})`);
  }

  let container;
  let created = false;
  if (existing) {
    container = await tx.one(
      `UPDATE cntr_containers
          SET acquisition_type=$2, acquisition_date=COALESCE($3::date, CURRENT_DATE),
              acquired_from_partner_id=$4, acquisition_location=$5, acquisition_ref=$6,
              acquisition_cost=$7, acquisition_currency=$8, return_office_id=$9,
              journey_started_at=now(), owner_type=$10, owner_partner_id=$11, container_type=$12,
              current_office_id=COALESCE($13, current_office_id), current_depot_id=COALESCE($14, current_depot_id),
              current_agent_id=COALESCE($15, current_agent_id), last_location=COALESCE($16, last_location),
              updated_at=now()
        WHERE id=$1 RETURNING *`,
      [
        existing.id, acq, acqDate, partner?.id || null, nullIf(p.acquisition_location), nullIf(p.acquisition_ref),
        fmt(cost), currency, returnOffice?.id || null, ownerType, ownerPartnerId, type,
        office?.id || null, depot?.id || null, agent?.id || null, nullIf(p.acquisition_location),
      ]
    );
  } else {
    created = true;
    container = await tx.one(
      `INSERT INTO cntr_containers(
         container_no, container_type, owner_type, owner_partner_id, status, current_office_id, current_depot_id,
         current_agent_id, last_location, notes, created_by,
         acquisition_type, acquisition_date, acquired_from_partner_id, acquisition_location, acquisition_ref,
         acquisition_cost, acquisition_currency, return_office_id, journey_started_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13::date, CURRENT_DATE),$14,$15,$16,$17,$18,$19,now())
       RETURNING *`,
      [
        no, type, ownerType, ownerPartnerId, status, office?.id || null, depot?.id || null,
        agent?.id || null, nullIf(p.acquisition_location), nullIf(p.notes), user?.id || null,
        acq, acqDate, partner?.id || null, nullIf(p.acquisition_location), nullIf(p.acquisition_ref),
        fmt(cost), currency, returnOffice?.id || null,
      ]
    );
  }
  const note = journeyAcqNote(container);
  await recordPartnerChange(tx, {
    containerId: container.id, role: 'OWNER', fromPartnerId: existing?.owner_partner_id || null, toPartnerId: ownerPartnerId, notes: note,
  });
  if (agent) {
    await recordPartnerChange(tx, {
      containerId: container.id, role: 'AGENT', fromPartnerId: existing?.current_agent_id || null, toPartnerId: agent.id, notes: note,
    });
  }
  const journey = await containerJourney(tx, container.id);
  return { ...journey, created, acquisition: { ...journey.acquisition, owner_code: owner?.owner_code || null } };
}

/** Full container journey: acquisition origin + movements, partner changes, owner charges, DEM/DET, damage and current state. */
export async function containerJourney(tx, ref, user = null) {
  const key = String(ref ?? '').trim();
  if (!key) fail(422, 'container id or number is required');
  const baseSql = `SELECT c.*, o.code office_code, o.name office_name, d.code depot_code,
            a.code agent_code, a.name agent_name, ow.code owner_partner_code, ow.name owner_name,
            own.owner_code owner_code, s.job_no,
            ap.code acquisition_partner_code, ap.name acquisition_partner_name,
            ro.code return_office_code, ro.name return_office_name,
            jv.voucher_no acquisition_voucher_no, oc.reference_no acquisition_owner_charge_ref,
            g.country_code, g.country_name, g.region_code, g.region_name, g.continent_code, g.continent_name
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN partners a ON a.id=c.current_agent_id
       LEFT JOIN partners ow ON ow.id=c.owner_partner_id
       LEFT JOIN cntr_owners own ON own.partner_id=c.owner_partner_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
       LEFT JOIN partners ap ON ap.id=c.acquired_from_partner_id
       LEFT JOIN offices ro ON ro.id=c.return_office_id
       LEFT JOIN journal_vouchers jv ON jv.id=c.acquisition_voucher_id
       LEFT JOIN cntr_owner_charges oc ON oc.id=c.acquisition_owner_charge_id
       LEFT JOIN geo_country_map g ON g.country_code = NULLIF(UPPER(TRIM(o.country)), '')`;
  const c = /^\d+$/.test(key)
    ? await tx.one(`${baseSql} WHERE c.id=$1`, [Number(key)])
    : await tx.one(`${baseSql} WHERE c.container_no=$1`, [key.toUpperCase()]);
  if (!c) fail(404, `container ${key} not found`);
  assertOffice(user, c.current_office_id, `container ${c.container_no}`);

  const postStatus = c.acquisition_posting_status || 'UNPOSTED';
  const postingNote = postStatus === 'POSTED'
    ? `Posted${c.acquisition_voucher_no ? ` · voucher ${c.acquisition_voucher_no}` : ''}${c.acquisition_owner_charge_ref ? ` · owner charge ${c.acquisition_owner_charge_ref}` : ''}`
    : postStatus === 'PENDING_APPROVAL' ? `Waiting for approval${c.acquisition_voucher_no ? ` · voucher ${c.acquisition_voucher_no}` : ''}` : null;

  const events = [];
  const acqNote = c.acquisition_type ? journeyAcqNote(c) : null;
  if (c.acquisition_type) {
    events.push({
      stage: 'ACQUISITION', event_type: c.acquisition_type,
      event_date: journeyDate(c.acquisition_date) || journeyDate(c.created_at),
      title: `Acquired by ${ACQUISITION_LABEL[c.acquisition_type] || c.acquisition_type}`,
      detail: [
        c.acquisition_partner_code ? `${c.acquisition_partner_code} — ${c.acquisition_partner_name}` : null,
        c.acquisition_location, c.acquisition_ref,
        c.return_office_code ? `one-way drop-off ${c.return_office_code} — ${c.return_office_name}` : null,
        postingNote,
      ].filter(Boolean).join(' · ') || null,
      office_code: null, partner_code: c.acquisition_partner_code || null,
      amount: c.acquisition_cost, currency: c.acquisition_currency || null, reference: c.acquisition_ref || null, source: 'ACQUISITION',
    });
  } else {
    events.push({
      stage: 'ACQUISITION', event_type: 'REGISTERED', event_date: journeyDate(c.created_at),
      title: 'Container registered (acquisition origin not recorded)',
      detail: c.last_location || null, office_code: c.office_code || null, partner_code: c.owner_partner_code || null,
      amount: '0', currency: null, reference: null, source: 'REGISTRATION',
    });
  }

  const movements = await tx.q(
    `SELECT m.*, fo.code from_office_code, tfo.code to_office_code, fd.code from_depot_code, td.code to_depot_code,
            fa.code from_agent_code, ta.code to_agent_code, s.job_no
       FROM cntr_movements m
       LEFT JOIN offices fo ON fo.id=m.from_office_id
       LEFT JOIN offices tfo ON tfo.id=m.to_office_id
       LEFT JOIN cntr_depots fd ON fd.id=m.from_depot_id
       LEFT JOIN cntr_depots td ON td.id=m.to_depot_id
       LEFT JOIN partners fa ON fa.id=m.from_agent_id
       LEFT JOIN partners ta ON ta.id=m.to_agent_id
       LEFT JOIN shipments s ON s.id=m.shipment_id
      WHERE m.container_id=$1 ORDER BY m.move_date, m.id`,
    [c.id]
  );
  for (const m of movements) {
    const offices = [m.from_office_code, m.to_office_code].filter(Boolean).join(' → ');
    const depots = [m.from_depot_code, m.to_depot_code].filter(Boolean).join(' → ');
    const agents = [m.from_agent_code, m.to_agent_code].filter(Boolean).join(' → ');
    events.push({
      stage: 'MOVEMENT', event_type: m.movement_type, event_date: journeyDate(m.move_date, 16),
      title: m.movement_type.replace(/_/g, ' '),
      detail: [offices && `branch ${offices}`, depots && `depot ${depots}`, agents && `agent ${agents}`, m.job_no, m.notes].filter(Boolean).join(' · ') || null,
      office_code: m.to_office_code || m.from_office_code || null, partner_code: m.to_agent_code || m.from_agent_code || null,
      amount: m.fee_amount, currency: null, reference: m.reference_no || null, source: 'MOVEMENT',
    });
  }

  const history = await tx.q(
    `SELECT h.*, fp.code from_partner_code, tp.code to_partner_code, m.movement_type
       FROM cntr_partner_history h
       LEFT JOIN partners fp ON fp.id=h.from_partner_id
       LEFT JOIN partners tp ON tp.id=h.to_partner_id
       LEFT JOIN cntr_movements m ON m.id=h.movement_id
      WHERE h.container_id=$1 ORDER BY h.id`,
    [c.id]
  );
  for (const h of history) {
    if (!h.movement_id && acqNote && h.notes === acqNote) continue; // already shown as the acquisition event
    events.push({
      stage: 'PARTNER_CHANGE', event_type: h.role, event_date: journeyDate(h.changed_at, 16),
      title: `${h.role === 'OWNER' ? 'Owner' : 'Agent'} changed ${h.from_partner_code || '∅'} → ${h.to_partner_code || '∅'}`,
      detail: [h.movement_type ? h.movement_type.replace(/_/g, ' ') : null, h.notes].filter(Boolean).join(' · ') || null,
      office_code: null, partner_code: h.to_partner_code || h.from_partner_code || null,
      amount: '0', currency: null, reference: null, source: 'PARTNER_HISTORY',
    });
  }

  const ownerCharges = await tx.q(
    `SELECT oc.*, ow.owner_code, s.job_no
       FROM cntr_owner_charges oc
       JOIN cntr_owners ow ON ow.id=oc.owner_id
       LEFT JOIN shipments s ON s.id=oc.shipment_id
      WHERE oc.container_id=$1 ORDER BY oc.charge_date, oc.id`,
    [c.id]
  );
  for (const oc of ownerCharges) {
    events.push({
      stage: 'OWNER_CHARGE', event_type: oc.charge_type, event_date: journeyDate(oc.charge_date),
      title: `${oc.charge_type.replace(/_/g, ' ')} ${oc.direction === 'TO_OWNER' ? 'payable to owner' : 'receivable from owner'}`,
      detail: [`owner ${oc.owner_code}`, oc.job_no, oc.status, oc.notes].filter(Boolean).join(' · '),
      office_code: null, partner_code: oc.owner_code, amount: oc.amount, currency: oc.currency,
      reference: oc.reference_no || null, source: 'OWNER_CHARGE',
    });
  }

  const detApps = await tx.q(
    `SELECT a.*, ow.owner_code, s.job_no
       FROM cntr_det_applications a
       LEFT JOIN cntr_owners ow ON ow.id=a.owner_id
       LEFT JOIN shipments s ON s.id=a.shipment_id
      WHERE a.container_id=$1 ORDER BY a.id`,
    [c.id]
  );
  for (const a of detApps) {
    events.push({
      stage: 'DEM_DET', event_type: a.charge_type, event_date: journeyDate(a.end_date),
      title: `${a.charge_type} tariff ${a.country_code}/${a.port_code} (${a.applied_no})`,
      detail: [`${a.free_days} free day(s) · ${a.chargeable_days} chargeable`, `bill to ${a.bill_to || 'OWNER'}`, a.status, a.job_no].filter(Boolean).join(' · '),
      office_code: null, partner_code: a.owner_code || null, amount: a.total, currency: a.currency,
      reference: a.applied_no, source: 'DEM_DET',
    });
  }

  const damage = await tx.q(
    `SELECT * FROM cntr_damage_repairs WHERE container_id=$1 ORDER BY report_date, id`,
    [c.id]
  );
  for (const d of damage) {
    events.push({
      stage: 'DAMAGE_REPAIR', event_type: d.damage_type, event_date: journeyDate(d.report_date),
      title: `${d.damage_type.replace(/_/g, ' ')} damage / repair (${d.severity})`,
      detail: [`cost ${fmt(d.cost_amount)} · revenue ${fmt(d.revenue_amount)}`, `payer ${d.payer_role} · collector ${d.collector_role}`, d.status].join(' · '),
      office_code: null, partner_code: null, amount: d.revenue_amount, currency: d.currency,
      reference: d.record_no, source: 'DAMAGE_REPAIR',
    });
  }

  events.sort((a, b) => String(a.event_date || '9999').localeCompare(String(b.event_date || '9999')));
  const timeline = events.map((e, i) => ({ seq: i + 1, ...e }));

  return {
    container: c,
    acquisition: {
      type: c.acquisition_type || null,
      label: c.acquisition_type ? ACQUISITION_LABEL[c.acquisition_type] : null,
      date: journeyDate(c.acquisition_date),
      partner_code: c.acquisition_partner_code || null,
      partner_name: c.acquisition_partner_name || null,
      location: c.acquisition_location || null,
      reference: c.acquisition_ref || null,
      cost: c.acquisition_cost,
      currency: c.acquisition_currency || null,
      return_office_code: c.return_office_code || null,
      return_office_name: c.return_office_name || null,
      owner_type: c.owner_type,
      owner_code: c.owner_code || null,
      journey_started_at: c.journey_started_at || null,
      posting_status: c.acquisition_posting_status || 'UNPOSTED',
      voucher_no: c.acquisition_voucher_no || null,
      owner_charge_ref: c.acquisition_owner_charge_ref || null,
    },
    current: {
      status: c.status,
      stage: c.owner_stock_since ? 'IN_OWNER_STOCK' : c.status,
      office_code: c.office_code || null, depot_code: c.depot_code || null,
      agent_code: c.agent_code || null, owner_code: c.owner_code || null, job_no: c.job_no || null,
      owner_stock_since: journeyDate(c.owner_stock_since), free_until: journeyDate(c.free_until),
      last_location: c.last_location || null,
      country_code: c.country_code || null, country_name: c.country_name || null,
      region_name: c.region_name || null, continent_name: c.continent_name || null,
    },
    timeline,
    counts: {
      events: timeline.length, movements: movements.length, partner_changes: history.length,
      owner_charges: ownerCharges.length, dem_det: detApps.length, damage: damage.length,
    },
  };
}
