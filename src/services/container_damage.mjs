// Container damage & repair register.
// Each record names who PAYS the repair cost (payer_role) and who COLLECTS the recharge
// (collector_role): OWNER, AGENT or COMPANY (us). Posting pushes the cost / revenue to the
// owner ledger, the agent recovery track and the Job ID (REP charge code, SELL + COST layers).
import { dec, fmt, divRound, mulRate, today } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getOffice, getShipment } from '../core/masters.mjs';
import { assertOffice } from '../core/scope.mjs';
import { fxRate } from '../core/gl.mjs';
import { addShipmentCharge } from './ops.mjs';
import { createOwnerCharge } from './container_owners.mjs';

const DAMAGE_TYPES = ['DENT', 'CRACK', 'HOLE', 'CORROSION', 'LEAK', 'BROKEN_DOOR', 'BROKEN_LOCK', 'FLOOR_DAMAGE', 'CLEANING', 'LOST_SEAL', 'OTHER'];
const SEVERITIES = ['MINOR', 'MAJOR', 'TOTAL_LOSS'];
const STATUSES = ['REPORTED', 'ASSESSED', 'APPROVED', 'IN_REPAIR', 'REPAIRED', 'SETTLED', 'WAIVED'];
const ROLES = ['OWNER', 'AGENT', 'COMPANY'];
const nullIf = (v) => (v === '' || v === undefined || v === null ? null : v);
const intOrNull = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const upperOr = (v, fallback) => (v ? String(v).toUpperCase() : fallback);

// ---------------------------------------------------------------- approval threshold (maker-checker)
const THRESHOLD_KEY = 'damage_approval_threshold_usd';
const DEFAULT_THRESHOLD_USD = '1000';
/** Current gate: USD-equivalent amount at/above which a damage record needs manager approval (0 = gate off). */
export async function damageApprovalThreshold(tx) {
  const row = await tx.one(`SELECT value FROM app_settings WHERE key=$1`, [THRESHOLD_KEY]).catch(() => null);
  const raw = row?.value ?? process.env.DAMAGE_APPROVAL_THRESHOLD_USD ?? DEFAULT_THRESHOLD_USD;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return dec(DEFAULT_THRESHOLD_USD);
  return dec(String(Math.round(n * 10000) / 10000));
}
/** USD-equivalent of the larger of repair cost / recharge (what the approval threshold is checked against). */
async function damageUsdBase(tx, cost, revenue, currency, dateStr) {
  const big = cost > revenue ? cost : revenue;
  if (big <= 0n) return 0n;
  const fx = await fxRate(tx, upperOr(currency, 'USD'), 'USD', dateStr || today());
  return dec(mulRate(big, fx));
}
const needsApproval = (usdBase, threshold) => dec(threshold) > 0n && usdBase >= dec(threshold);

async function findContainer(tx, p) {
  const c = p.container_id
    ? await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(p.container_id)])
    : await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [String(p.container_no || '').toUpperCase()]);
  if (!c) fail(404, 'container not found');
  return c;
}

export async function listDamageRepairs(tx, q = {}) {
  return tx.q(
    `SELECT d.*, c.container_no, c.container_type,
            o.owner_code, op.code owner_partner_code, op.name owner_name,
            ap.code agent_code, ap.name agent_name,
            pp.code payer_partner_code, cp.code collector_partner_code,
            s.job_no, fo.code office_code,
            ub.username approval_requested_by_name, ud.username approval_decided_by_name
       FROM cntr_damage_repairs d
       JOIN cntr_containers c ON c.id=d.container_id
       LEFT JOIN cntr_owners o ON o.id=d.owner_id
       LEFT JOIN partners op ON op.id=o.partner_id
       LEFT JOIN partners ap ON ap.id=d.agent_partner_id
       LEFT JOIN partners pp ON pp.id=d.payer_partner_id
       LEFT JOIN partners cp ON cp.id=d.collector_partner_id
       LEFT JOIN shipments s ON s.id=d.shipment_id
       LEFT JOIN offices fo ON fo.id=d.office_id
       LEFT JOIN users ub ON ub.id=d.approval_requested_by
       LEFT JOIN users ud ON ud.id=d.approval_decided_by
      WHERE ($1::bigint IS NULL OR d.container_id=$1)
        AND ($2::text IS NULL OR d.status=$2)
        AND ($3::text IS NULL OR d.payer_role=$3)
        AND ($4::text IS NULL OR d.collector_role=$4)
        AND ($6::text IS NULL OR d.approval_status=$6)
        AND ($7::int IS NULL OR d.office_id=$7)
      ORDER BY d.id DESC LIMIT $5`,
    [intOrNull(q.container_id), nullIf(q.status), nullIf(q.payer_role), nullIf(q.collector_role), Number(q.limit) || 100, nullIf(q.approval_status), intOrNull(q.office_id)]
  );
}

export async function createDamageRepair(tx, p, user) {
  const c = await findContainer(tx, p);
  const damageType = upperOr(p.damage_type, '');
  if (!DAMAGE_TYPES.includes(damageType)) fail(422, `damage_type must be one of ${DAMAGE_TYPES.join(', ')}`);
  const severity = upperOr(p.severity, 'MINOR');
  if (!SEVERITIES.includes(severity)) fail(422, `severity must be one of ${SEVERITIES.join(', ')}`);
  const status = upperOr(p.status, 'REPORTED');
  if (!STATUSES.includes(status)) fail(422, `status must be one of ${STATUSES.join(', ')}`);
  const description = String(p.description || '').trim();
  if (!description) fail(422, 'description is required');

  const owner = p.owner_id
    ? await tx.one(`SELECT * FROM cntr_owners WHERE id=$1`, [Number(p.owner_id)])
    : await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [c.owner_partner_id || -1]);
  if (p.owner_id && !owner) fail(404, 'container owner not found');

  const agentPartnerId = intOrNull(p.agent_partner_id) || c.current_agent_id || null;
  const agent = agentPartnerId ? await tx.one(`SELECT * FROM partners WHERE id=$1`, [agentPartnerId]) : null;
  if (p.agent_partner_id && !agent) fail(404, 'agent partner not found');

  const shipment = p.shipment_id || p.job_no ? await getShipment(tx, p.shipment_id || p.job_no) : null;
  // Scoped users always record damage repairs for their own office; admins use the explicit office,
  // else the job office, else the container's current office.
  const reqOffice = user?.role !== 'ADMIN' && user?.office_id != null ? user.office_id : p.office_id;
  const pinnedOffice = reqOffice || shipment?.office_id || c.current_office_id || (user?.office_id != null ? Number(user.office_id) : null);
  const office = pinnedOffice ? await getOffice(tx, pinnedOffice) : null;

  const payerRole = upperOr(p.payer_role, '');
  const collectorRole = upperOr(p.collector_role, '');
  if (!ROLES.includes(payerRole)) fail(422, 'payer_role must be OWNER, AGENT or COMPANY');
  if (!ROLES.includes(collectorRole)) fail(422, 'collector_role must be OWNER, AGENT or COMPANY');
  if (payerRole === 'OWNER' && !owner) fail(422, 'payer_role OWNER requires an owner on the record');
  if (collectorRole === 'OWNER' && !owner) fail(422, 'collector_role OWNER requires an owner on the record');
  if (payerRole === 'AGENT' && !agent) fail(422, 'payer_role AGENT requires an agent partner on the record');
  if (collectorRole === 'AGENT' && !agent) fail(422, 'collector_role AGENT requires an agent partner on the record');

  const cost = dec(p.cost_amount || 0);
  const revenue = dec(p.revenue_amount || 0);
  if (cost < 0n || revenue < 0n) fail(422, 'cost_amount and revenue_amount cannot be negative');

  const partnerFor = (role) => (role === 'OWNER' ? owner.partner_id : role === 'AGENT' ? agent.id : null);
  const n = await tx.val(`SELECT COUNT(*)::int FROM cntr_damage_repairs`);
  const recordNo = `DR-${new Date().getFullYear()}-${String(Number(n) + 1).padStart(5, '0')}`;
  const currency = upperOr(p.currency, owner?.currency || 'USD');
  const reportDate = nullIf(p.report_date) || today();
  // Approval gate: records whose cost/recharge reaches the USD threshold start as PENDING (maker-checker).
  const threshold = await damageApprovalThreshold(tx);
  const usdBase = await damageUsdBase(tx, cost, revenue, currency, reportDate);
  const approvalStatus = needsApproval(usdBase, threshold) ? 'PENDING' : 'NOT_REQUIRED';
  const recOffice = pinnedOffice ? (await getOffice(tx, pinnedOffice)).id : (c.current_office_id || null);
  const record = await tx.one(
    `INSERT INTO cntr_damage_repairs(
       record_no, container_id, owner_id, agent_partner_id, shipment_id, office_id,
       report_date, damage_type, severity, description, location, status, repair_vendor, repaired_at,
       currency, cost_amount, revenue_amount, payer_role, collector_role,
       payer_partner_id, collector_partner_id, notes, created_by,
       approval_status, approval_amount_usd, approval_threshold, approval_requested_by, approval_requested_at
     ) VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::date, CURRENT_DATE),$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,
       $24,$25,$26,$27,$28)
     RETURNING *`,
    [
      recordNo, c.id, owner?.id || null, agent?.id || null, shipment?.id || c.shipment_id || null, recOffice,
      nullIf(p.report_date), damageType, severity, description, nullIf(p.location), status, nullIf(p.repair_vendor), nullIf(p.repaired_at),
      currency, fmt(cost), fmt(revenue), payerRole, collectorRole,
      partnerFor(payerRole), partnerFor(collectorRole), nullIf(p.notes), user?.id || null,
      approvalStatus, fmt(usdBase), fmt(threshold), approvalStatus === 'PENDING' ? user?.id || null : null, approvalStatus === 'PENDING' ? new Date().toISOString() : null,
    ]
  );
  return record;
}

/**
 * Manager decision on a damage record: approve (posting allowed) or reject (posting blocked).
 * Maker-checker: the user who recorded / requested the approval cannot decide on it (even an ADMIN).
 */
export async function decideDamageApproval(tx, id, p, user, approve = true) {
  const d = await tx.one(`SELECT * FROM cntr_damage_repairs WHERE id=$1`, [Number(id)]);
  if (!d) fail(404, 'damage record not found');
  assertOffice(user, d.office_id, 'damage record');
  if (d.approval_status === 'NOT_REQUIRED') fail(409, `damage record ${d.record_no} does not need approval`);
  if (d.approval_status !== 'PENDING') fail(409, `damage record ${d.record_no} approval is already ${d.approval_status}`);
  if (d.status === 'SETTLED' || d.status === 'WAIVED') fail(409, `damage record ${d.record_no} is already ${d.status}`);
  const requester = d.approval_requested_by || d.created_by;
  if (requester && user?.id && requester === user.id) {
    fail(403, 'Maker-checker: the user who requested the approval cannot decide on it');
  }
  const note = nullIf(p?.note ?? p?.reason);
  const row = await tx.one(
    `UPDATE cntr_damage_repairs
        SET approval_status=$2, approval_decided_by=$3, approval_decided_at=now(), approval_note=$4, updated_at=now()
      WHERE id=$1 RETURNING *`,
    [d.id, approve ? 'APPROVED' : 'REJECTED', user?.id || null, note || (approve ? 'Approved' : 'Rejected')]
  );
  return row;
}
export const approveDamageRepair = (tx, id, p, user) => decideDamageApproval(tx, id, p, user, true);
export const rejectDamageRepair = (tx, id, p, user) => decideDamageApproval(tx, id, p, user, false);

/** Post the cost and revenue sides of a damage/repair record to owner, agent and Job ID. */
export async function postDamageRepair(tx, id, p, user) {
  const d = await tx.one(`SELECT * FROM cntr_damage_repairs WHERE id=$1`, [Number(id)]);
  if (!d) fail(404, 'damage record not found');
  assertOffice(user, d.office_id, 'damage record');
  if (d.status === 'SETTLED') fail(409, `damage record ${d.record_no} is already posted`);
  if (d.status === 'WAIVED') fail(409, `damage record ${d.record_no} is waived`);
  if (d.approval_status === 'PENDING') fail(409, `damage record ${d.record_no} is awaiting manager approval before posting`);
  if (d.approval_status === 'REJECTED') fail(409, `damage record ${d.record_no} was rejected by the approver; it cannot be posted`);
  const cost = dec(d.cost_amount);
  const revenue = dec(d.revenue_amount);
  if (cost <= 0n && revenue <= 0n) fail(422, 'cost_amount or revenue_amount must be > 0 before posting');
  // Threshold raised after the record was saved: re-check against the current threshold and park it
  // for approval instead of posting (returns { approval_required: true } rather than throwing, so
  // the caller can show the parked state without losing the response).
  const thresholdNow = await damageApprovalThreshold(tx);
  const usdNow = await damageUsdBase(tx, cost, revenue, d.currency, d.report_date);
  if (d.approval_status === 'NOT_REQUIRED' && needsApproval(usdNow, thresholdNow)) {
    const parked = await tx.one(
      `UPDATE cntr_damage_repairs
          SET approval_status='PENDING', approval_amount_usd=$2, approval_threshold=$3,
              approval_requested_by=$4, approval_requested_at=now(), updated_at=now()
        WHERE id=$1 RETURNING *`,
      [d.id, fmt(usdNow), fmt(thresholdNow), user?.id || null]
    );
    return { record: parked, postings: null, warnings: [], approval_required: true, approval_threshold_usd: fmt(thresholdNow), approval_amount_usd: fmt(usdNow) };
  }

  const c = await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [d.container_id]);
  const owner = d.owner_id ? await tx.one(`SELECT * FROM cntr_owners WHERE id=$1`, [d.owner_id]) : null;
  const agent = d.agent_partner_id ? await tx.one(`SELECT * FROM partners WHERE id=$1`, [d.agent_partner_id]) : null;
  const shipmentId = d.shipment_id || c.shipment_id || null;
  const postings = {
    cost_owner_charge: null, revenue_owner_charge: null,
    job_cost_charge: null, job_revenue_charge: null,
    agent_receivable: null, agent_payable: null,
  };
  const warnings = [];

  // ---- COST side: who pays for the repair
  if (cost > 0n) {
    if (d.payer_role === 'COMPANY') {
      if (shipmentId) {
        const jc = await addShipmentCharge(tx, shipmentId, {
          charge_code: 'REP', layer: 'COST', qty: 1, unit_rate: cost,
          description: `Damage/repair cost ${d.record_no} · ${c.container_no}`,
          source_type: 'MANUAL',
        }, user);
        postings.job_cost_charge = { id: jc.id, charge_code: jc.charge_code, layer: jc.layer, amount: jc.amount };
        await tx.run(`UPDATE cntr_damage_repairs SET job_cost_charge_id=$2 WHERE id=$1`, [d.id, jc.id]);
      } else warnings.push('COMPANY cost not posted: no Job ID linked to this record');
    } else if (d.payer_role === 'OWNER') {
      if (!owner) fail(422, 'payer_role OWNER requires an owner on the damage record');
      const res = await createOwnerCharge(tx, {
        owner_id: owner.id, container_id: c.id, shipment_id: shipmentId, office_id: d.office_id,
        charge_type: 'REPAIR', direction: 'FROM_OWNER', amount: fmt(cost), currency: d.currency,
        charge_date: d.report_date, reference_no: `${d.record_no}-COST`, charge_code: 'REP',
        push_to_job: Boolean(shipmentId), notes: `Repair cost recovered from owner · ${d.record_no}`,
      }, user);
      postings.cost_owner_charge = {
        id: res.charge.id, direction: res.charge.direction, charge_type: res.charge.charge_type,
        amount: res.charge.amount, owner_code: res.owner.owner_code,
      };
      await tx.run(`UPDATE cntr_damage_repairs SET cost_charge_id=$2 WHERE id=$1`, [d.id, res.charge.id]);
    } else if (d.payer_role === 'AGENT') {
      postings.agent_receivable = { agent_code: agent?.code || null, agent_name: agent?.name || null, amount: fmt(cost) };
    }
  }

  // ---- REVENUE side: who collects the recharge
  if (revenue > 0n) {
    if (d.collector_role === 'COMPANY') {
      if (shipmentId) {
        const jr = await addShipmentCharge(tx, shipmentId, {
          charge_code: 'REP', layer: 'SELL', qty: 1, unit_rate: revenue,
          description: `Damage/repair recharge ${d.record_no} · ${c.container_no}`,
          source_type: 'MANUAL',
        }, user);
        postings.job_revenue_charge = { id: jr.id, charge_code: jr.charge_code, layer: jr.layer, amount: jr.amount };
        await tx.run(`UPDATE cntr_damage_repairs SET job_revenue_charge_id=$2 WHERE id=$1`, [d.id, jr.id]);
      } else warnings.push('COMPANY revenue not posted: no Job ID linked to this record');
    } else if (d.collector_role === 'OWNER') {
      if (!owner) fail(422, 'collector_role OWNER requires an owner on the damage record');
      const res = await createOwnerCharge(tx, {
        owner_id: owner.id, container_id: c.id, shipment_id: shipmentId, office_id: d.office_id,
        charge_type: 'DAMAGE', direction: 'TO_OWNER', amount: fmt(revenue), currency: d.currency,
        charge_date: d.report_date, reference_no: `${d.record_no}-REV`, charge_code: 'REP',
        push_to_job: Boolean(shipmentId), notes: `Damage recharge collected by owner · ${d.record_no}`,
      }, user);
      postings.revenue_owner_charge = {
        id: res.charge.id, direction: res.charge.direction, charge_type: res.charge.charge_type,
        amount: res.charge.amount, owner_code: res.owner.owner_code,
      };
      await tx.run(`UPDATE cntr_damage_repairs SET revenue_charge_id=$2 WHERE id=$1`, [d.id, res.charge.id]);
    } else if (d.collector_role === 'AGENT') {
      postings.agent_payable = { agent_code: agent?.code || null, agent_name: agent?.name || null, amount: fmt(revenue) };
    }
  }

  const record = await tx.one(
    `UPDATE cntr_damage_repairs
        SET status='SETTLED', posted_at=now(), updated_at=now(), notes=COALESCE($2, notes)
      WHERE id=$1 RETURNING *`,
    [d.id, nullIf(p?.notes)]
  );
  return { record, postings, warnings };
}

/** Pending damage approvals (the manager approval queue) with record + container context. */
export async function listPendingDamageApprovals(tx, officeId = null) {
  return tx.q(
    `SELECT d.*, c.container_no, c.container_type, o.owner_code, op.code owner_partner_code, op.name owner_name,
            ap.code agent_code, s.job_no, fo.code office_code,
            ub.username approval_requested_by_name
       FROM cntr_damage_repairs d
       JOIN cntr_containers c ON c.id=d.container_id
       LEFT JOIN cntr_owners o ON o.id=d.owner_id
       LEFT JOIN partners op ON op.id=o.partner_id
       LEFT JOIN partners ap ON ap.id=d.agent_partner_id
       LEFT JOIN shipments s ON s.id=d.shipment_id
       LEFT JOIN offices fo ON fo.id=d.office_id
       LEFT JOIN users ub ON ub.id=d.approval_requested_by
      WHERE d.approval_status='PENDING' AND ($1::int IS NULL OR d.office_id=$1)
      ORDER BY d.id DESC`,
    [officeId == null ? null : Number(officeId)]
  );
}

/** Cost & revenue split per owner and per agent across all damage/repair records. */
export async function damageSummaryReport(tx, officeId = null) {
  const rows = await tx.q(
    `SELECT d.id, d.owner_id, d.agent_partner_id, d.cost_amount, d.revenue_amount, d.payer_role, d.collector_role,
            o.owner_code, op.code owner_partner_code, op.name owner_name,
            ap.code agent_code, ap.name agent_name
       FROM cntr_damage_repairs d
       LEFT JOIN cntr_owners o ON o.id=d.owner_id
       LEFT JOIN partners op ON op.id=o.partner_id
       LEFT JOIN partners ap ON ap.id=d.agent_partner_id
      WHERE ($1::int IS NULL OR d.office_id=$1)
      ORDER BY d.id`,
    [officeId == null ? null : Number(officeId)]
  );
  const owners = new Map();
  const agents = new Map();
  for (const r of rows) {
    const cost = Number(r.cost_amount || 0), revenue = Number(r.revenue_amount || 0);
    if (r.owner_id) {
      const key = Number(r.owner_id);
      if (!owners.has(key)) owners.set(key, {
        owner_id: key, owner_code: r.owner_code, partner_code: r.owner_partner_code, owner_name: r.owner_name,
        records: 0, cost_total: 0, revenue_total: 0, cost_paid_by_owner: 0, revenue_collected_by_owner: 0,
      });
      const o = owners.get(key);
      o.records += 1; o.cost_total += cost; o.revenue_total += revenue;
      if (r.payer_role === 'OWNER') o.cost_paid_by_owner += cost;
      if (r.collector_role === 'OWNER') o.revenue_collected_by_owner += revenue;
    }
    if (r.agent_partner_id) {
      const key = Number(r.agent_partner_id);
      if (!agents.has(key)) agents.set(key, {
        agent_partner_id: key, agent_code: r.agent_code, agent_name: r.agent_name,
        records: 0, cost_total: 0, revenue_total: 0, recovered_from_agent: 0, payable_to_agent: 0,
      });
      const a = agents.get(key);
      a.records += 1; a.cost_total += cost; a.revenue_total += revenue;
      if (r.payer_role === 'AGENT') a.recovered_from_agent += cost;
      if (r.collector_role === 'AGENT') a.payable_to_agent += revenue;
    }
  }
  const round = (v) => Number(v.toFixed(2));
  return {
    by_owner: [...owners.values()].map((o) => ({
      ...o, cost_total: round(o.cost_total), revenue_total: round(o.revenue_total),
      cost_paid_by_owner: round(o.cost_paid_by_owner), revenue_collected_by_owner: round(o.revenue_collected_by_owner),
    })),
    by_agent: [...agents.values()].map((a) => ({
      ...a, cost_total: round(a.cost_total), revenue_total: round(a.revenue_total),
      recovered_from_agent: round(a.recovered_from_agent), payable_to_agent: round(a.payable_to_agent),
    })),
  };
}
