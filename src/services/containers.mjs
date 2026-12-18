// Container management: depot network, container master, movement ledger and agent tasks.
// Every movement/task can push a billable charge to the same Job ID used by the GL spine.
import { dec, fmt } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getOffice, getPartner, getShipment } from '../core/masters.mjs';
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
              container_type=COALESCE($8, container_type), updated_at=now()
        WHERE id=$1 RETURNING *`,
      [existing.id, shipment.id, officeId, depot?.id || null, agent?.id || null, ownerPartner?.id || null, nullIf(p.free_until), nullIf(p.container_type)]
    );
    await recordPartnerChange(tx, { containerId: existing.id, role: 'OWNER', fromPartnerId: existing.owner_partner_id, toPartnerId: updated.owner_partner_id, notes: `Linked to job ${shipment.job_no}` });
    await recordPartnerChange(tx, { containerId: existing.id, role: 'AGENT', fromPartnerId: existing.current_agent_id, toPartnerId: updated.current_agent_id, notes: `Linked to job ${shipment.job_no}` });
    return { container: updated, created: false, movement: null };
  }
  const created = await tx.one(
    `INSERT INTO cntr_containers(
       container_no, container_type, owner_type, owner_partner_id, status, current_office_id,
       current_depot_id, current_agent_id, shipment_id, last_location, free_until, notes, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [
      no, upperOr(p.container_type, '40GP'), upperOr(p.owner_type, ownerPartner ? 'LEASED' : 'OWNED'),
      ownerPartner?.id || null, upperOr(p.container_status, depot ? 'AT_DEPOT' : 'GATED_OUT'), officeId,
      depot?.id || null, agent?.id || null, shipment.id, depot?.name || shipment.origin || null,
      nullIf(p.free_until), nullIf(p.notes) || `Registered from booking ${shipment.job_no}`, user?.id || null,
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
  const office = await getOffice(tx, p.office_id);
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
      ORDER BY c.id DESC LIMIT $3`,
    [intOrNull(q.office_id), nullIf(q.status), Number(q.limit) || 100, nullIf(q.job_no)]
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
  let office = null;
  if (p.current_office_id) office = await getOffice(tx, p.current_office_id);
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
  const office = p.office_id ? await getOffice(tx, p.office_id) : (c.current_office_id ? await getOffice(tx, c.current_office_id) : null);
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
export async function branchSummary(tx) {
  const offices = await tx.q(`SELECT id, code, name, kind FROM offices ORDER BY id`);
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
export async function agentStockReport(tx) {
  const rows = await tx.q(
    `SELECT p.id agent_id, p.code agent_code, p.name agent_name,
            o.id office_id, o.code office_code, c.status,
            COUNT(*)::int qty
       FROM cntr_containers c
       JOIN partners p ON p.id=c.current_agent_id
       LEFT JOIN offices o ON o.id=c.current_office_id
      GROUP BY p.id, p.code, p.name, o.id, o.code, c.status
      ORDER BY p.code, o.code, c.status`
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
export async function movementStatusReport(tx) {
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
      ORDER BY c.id DESC`
  );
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
      ORDER BY h.id DESC LIMIT $3`,
    [intOrNull(q.container_id), nullIf(q.role), Number(q.limit) || 100]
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
