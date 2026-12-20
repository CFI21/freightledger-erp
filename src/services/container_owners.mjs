// Container owners: owner register, owner charge ledger, refunds/settlements and owner-stock returns.
// Owner charges can be pushed to the Job ID as BUY (payable to owner) or SELL (refund from owner) lines.
import { dec, fmt } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { officeScoped, assertOffice } from '../core/scope.mjs';
import { getOffice, getPartner, getShipment } from '../core/masters.mjs';
import { addShipmentCharge } from './ops.mjs';

const CHARGE_TYPES = ['LEASE_RENT', 'DETENTION', 'DEMURRAGE', 'DAMAGE', 'REPAIR', 'CLEANING', 'LOST_SEAL', 'STORAGE', 'HANDLING', 'DEPOSIT', 'REFUND', 'OTHER'];
const DIRECTIONS = ['TO_OWNER', 'FROM_OWNER'];
const CHARGE_BY_TYPE = {
  LEASE_RENT: 'STOR', DETENTION: 'STOR', DEMURRAGE: 'THC', DAMAGE: 'DOC', REPAIR: 'DOC',
  CLEANING: 'DOC', LOST_SEAL: 'DOC', STORAGE: 'STOR', HANDLING: 'THC', DEPOSIT: 'DOC',
  REFUND: 'DOC', OTHER: 'DOC',
};
const nullIf = (v) => (v === '' || v === undefined || v === null ? null : v);
const intOrNull = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const upperOr = (v, fallback) => (v ? String(v).toUpperCase() : fallback);

async function ownerBy(tx, p) {
  const o = p.owner_id
    ? await tx.one(`SELECT * FROM cntr_owners WHERE id=$1`, [Number(p.owner_id)])
    : await tx.one(`SELECT * FROM cntr_owners WHERE owner_code=$1`, [String(p.owner_code || '').toUpperCase()]);
  if (!o) fail(404, 'container owner not found');
  return o;
}

async function pushOwnerChargeToJob(tx, shipmentId, chargeCode, amount, direction, description, user) {
  if (!shipmentId || amount <= 0n) return null;
  const s = await getShipment(tx, shipmentId);
  return addShipmentCharge(tx, s.id, {
    charge_code: chargeCode,
    layer: direction === 'TO_OWNER' ? 'COST' : 'SELL',
    qty: 1,
    unit_rate: amount,
    description: `${description} · ${s.job_no}`,
    source_type: 'MANUAL',
  }, user);
}

// ---------------------------------------------------------------- OWNER REGISTER
export async function listOwners(tx, q = {}) {
  return tx.q(
    `SELECT o.*, p.code partner_code, p.name partner_name, p.currency partner_currency,
            (SELECT COUNT(*)::int FROM cntr_containers c WHERE c.owner_partner_id=o.partner_id) containers,
            (SELECT COUNT(*)::int FROM cntr_containers c WHERE c.owner_partner_id=o.partner_id AND c.owner_stock_since IS NOT NULL) in_stock,
            (SELECT COALESCE(SUM(ch.amount - ch.settled_amount),0) FROM cntr_owner_charges ch
              WHERE ch.owner_id=o.id AND ch.status IN ('OPEN','PARTIAL') AND ch.direction='TO_OWNER') payable_open,
            (SELECT COALESCE(SUM(ch.amount - ch.settled_amount),0) FROM cntr_owner_charges ch
              WHERE ch.owner_id=o.id AND ch.status IN ('OPEN','PARTIAL') AND ch.direction='FROM_OWNER') refundable_open
       FROM cntr_owners o JOIN partners p ON p.id=o.partner_id
      WHERE ($1::int IS NULL OR o.id=$1)
      ORDER BY o.id DESC LIMIT $2`,
    [intOrNull(q.owner_id), Number(q.limit) || 100]
  );
}

export async function registerOwner(tx, p, user) {
  const partner = await getPartner(tx, p.partner_id);
  const code = String(p.owner_code || '').trim().toUpperCase() || `OWN-${partner.code}`;
  const dup = await tx.one(`SELECT id FROM cntr_owners WHERE partner_id=$1 OR owner_code=$2`, [partner.id, code]);
  if (dup) fail(409, `owner ${code} or partner ${partner.code} is already registered`);
  return tx.one(
    `INSERT INTO cntr_owners(partner_id, owner_code, payment_terms, currency, daily_lease_rate, deposit_required, active, notes, created_by, lease_start_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [
      partner.id, code, Number(p.payment_terms || 30), upperOr(p.currency, partner.currency || 'USD'),
      fmt(dec(p.daily_lease_rate || 0)), fmt(dec(p.deposit_required || 0)), p.active !== false,
      nullIf(p.notes), user?.id || null, nullIf(p.lease_start_date),
    ]
  );
}

// ---------------------------------------------------------------- OWNER CHARGES
export async function listOwnerCharges(tx, q = {}) {
  return tx.q(
    `SELECT ch.*, o.owner_code, p.code partner_code, p.name partner_name,
            c.container_no, s.job_no, fo.code office_code
       FROM cntr_owner_charges ch
       JOIN cntr_owners o ON o.id=ch.owner_id
       JOIN partners p ON p.id=o.partner_id
       LEFT JOIN cntr_containers c ON c.id=ch.container_id
       LEFT JOIN shipments s ON s.id=ch.shipment_id
       LEFT JOIN offices fo ON fo.id=ch.office_id
      WHERE ($1::int IS NULL OR ch.owner_id=$1)
        AND ($2::text IS NULL OR ch.direction=$2)
        AND ($3::text IS NULL OR ch.status=$3)
        AND ($5::int IS NULL OR ch.office_id=$5)
      ORDER BY ch.id DESC LIMIT $4`,
    [intOrNull(q.owner_id), nullIf(q.direction), nullIf(q.status), Number(q.limit) || 100, intOrNull(q.office_id)]
  );
}

export async function createOwnerCharge(tx, p, user) {
  const owner = await ownerBy(tx, p);
  const type = upperOr(p.charge_type, '');
  const direction = upperOr(p.direction, '');
  if (!CHARGE_TYPES.includes(type)) fail(422, `charge_type must be one of ${CHARGE_TYPES.join(', ')}`);
  if (!DIRECTIONS.includes(direction)) fail(422, 'direction must be TO_OWNER or FROM_OWNER');
  const amount = dec(p.amount || 0);
  if (amount <= 0n) fail(422, 'amount must be > 0');
  let container = null;
  if (p.container_id) container = await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(p.container_id)]);
  const shipment = p.shipment_id || p.job_no ? await getShipment(tx, p.shipment_id || p.job_no) : null;
  if (shipment) assertOffice(user, shipment.office_id, `job ${shipment.job_no}`);
  if (container && container.shipment_id) { const cjob = await getShipment(tx, container.shipment_id); if (cjob) assertOffice(user, cjob.office_id, `job ${cjob.job_no}`); }
  const office = officeScoped(user) ? await getOffice(tx, Number(user.office_id)) : (p.office_id ? await getOffice(tx, p.office_id) : null);
  const chargeCode = upperOr(p.charge_code, CHARGE_BY_TYPE[type]);

  let jobCharge = null;
  if (p.push_to_job !== false && (shipment || container?.shipment_id)) {
    const job = shipment || await getShipment(tx, container.shipment_id);
    jobCharge = await pushOwnerChargeToJob(tx, job.id, chargeCode, amount, direction, `${type.replace(/_/g, ' ')} (${owner.owner_code})`, user);
  }

  const charge = await tx.one(
    `INSERT INTO cntr_owner_charges(
       owner_id, container_id, shipment_id, office_id, charge_type, direction, amount,
       currency, fx_rate, charge_date, due_date, reference_no, charge_id, notes, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [
      owner.id, container?.id || null, shipment?.id || null, office?.id || null, type, direction,
      fmt(amount), upperOr(p.currency, owner.currency || 'USD'), p.fx_rate || '1',
      p.charge_date || null, nullIf(p.due_date), nullIf(p.reference_no), jobCharge?.id || null,
      nullIf(p.notes), user?.id || null,
    ]
  );
  return {
    charge,
    owner: { id: owner.id, owner_code: owner.owner_code },
    job_charge: jobCharge ? { id: jobCharge.id, charge_code: jobCharge.charge_code, layer: jobCharge.layer, amount: jobCharge.amount } : null,
  };
}

// ---------------------------------------------------------------- SETTLEMENTS / REFUNDS
export async function settleOwnerCharges(tx, p, user) {
  const owner = await ownerBy(tx, p);
  const direction = upperOr(p.direction, 'TO_OWNER');
  if (!DIRECTIONS.includes(direction)) fail(422, 'direction must be TO_OWNER or FROM_OWNER');
  const amount = dec(p.amount || 0);
  if (amount <= 0n) fail(422, 'amount must be > 0');
  let ids = Array.isArray(p.charge_ids) ? p.charge_ids : String(p.charge_ids || '').split(',').map(Number).filter(Boolean);
  let charges;
  if (ids.length) {
    charges = await tx.q(
      `SELECT * FROM cntr_owner_charges WHERE owner_id=$1 AND direction=$2 AND status IN ('OPEN','PARTIAL') AND id = ANY($3::bigint[]) ORDER BY due_date NULLS LAST, id`,
      [owner.id, direction, ids]
    );
  } else {
    charges = await tx.q(
      `SELECT * FROM cntr_owner_charges WHERE owner_id=$1 AND direction=$2 AND status IN ('OPEN','PARTIAL') ORDER BY due_date NULLS LAST, id`,
      [owner.id, direction]
    );
  }
  const available = charges.reduce((a, c) => a + dec(c.amount) - dec(c.settled_amount), 0n);
  if (available < amount) fail(422, `settlement ${fmt(amount)} exceeds open ${direction} balance ${fmt(available)}`);

  const n = await tx.val(`SELECT COUNT(*)::int FROM cntr_owner_settlements`);
  const settlementNo = `OS-${new Date().getFullYear()}-${String(Number(n) + 1).padStart(5, '0')}`;
  const office = officeScoped(user) ? await getOffice(tx, Number(user.office_id)) : (p.office_id ? await getOffice(tx, p.office_id) : null);
  const settlement = await tx.one(
    `INSERT INTO cntr_owner_settlements(settlement_no, owner_id, office_id, settlement_date, direction, amount, currency, fx_rate, reference_no, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [
      settlementNo, owner.id, office?.id || null, p.settlement_date || null, direction, fmt(amount),
      upperOr(p.currency, owner.currency || 'USD'), p.fx_rate || '1', nullIf(p.reference_no), nullIf(p.notes), user?.id || null,
    ]
  );

  let remaining = amount;
  const lines = [];
  for (const c of charges) {
    if (remaining <= 0n) break;
    const open = dec(c.amount) - dec(c.settled_amount);
    if (open <= 0n) continue;
    const used = open < remaining ? open : remaining;
    remaining -= used;
    lines.push(await tx.one(
      `INSERT INTO cntr_owner_settlement_lines(settlement_id, charge_id, amount) VALUES ($1,$2,$3) RETURNING *`,
      [settlement.id, c.id, fmt(used)]
    ));
    const totalSettled = dec(c.settled_amount) + used;
    await tx.run(
      `UPDATE cntr_owner_charges SET settled_amount=$2, status=$3, settlement_ref=$4 WHERE id=$1`,
      [c.id, fmt(totalSettled), totalSettled >= dec(c.amount) ? 'SETTLED' : 'PARTIAL', settlementNo]
    );
  }
  return { settlement, lines, owner: { id: owner.id, owner_code: owner.owner_code } };
}

export async function returnToOwnerStock(tx, p, user) {
  const c = await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(p.container_id)]);
  if (!c) fail(404, 'container not found');
  const owner = p.owner_id
    ? await ownerBy(tx, p)
    : await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [c.owner_partner_id || -1]);
  if (!owner) fail(422, 'container has no registered owner');
  if (c.owner_partner_id && c.owner_partner_id !== owner.partner_id) fail(409, `container ${c.container_no} belongs to a different owner`);
  const condition = upperOr(p.condition, 'GOOD');
  if (!['GOOD', 'DAMAGED'].includes(condition)) fail(422, 'condition must be GOOD or DAMAGED');
  const direction = upperOr(p.direction, condition === 'DAMAGED' ? 'TO_OWNER' : 'FROM_OWNER');
  if (!DIRECTIONS.includes(direction)) fail(422, 'direction must be TO_OWNER or FROM_OWNER');
  const amount = dec(p.amount || 0);
  if (amount < 0n) fail(422, 'amount cannot be negative');
  const depot = p.depot_id ? await tx.one(`SELECT * FROM cntr_depots WHERE id=$1`, [Number(p.depot_id)]) : null;
  if (p.depot_id && !depot) fail(404, 'depot not found');
  if (officeScoped(user)) assertOffice(user, c.current_office_id, `container ${c.container_no}`);
  const office = officeScoped(user) ? await getOffice(tx, Number(user.office_id)) : (p.office_id ? await getOffice(tx, p.office_id) : null);
  const returnDate = p.return_date || null;

  let jobCharge = null;
  if (amount > 0n && c.shipment_id) {
    jobCharge = await pushOwnerChargeToJob(
      tx, c.shipment_id, 'DOC', amount, direction,
      `${condition === 'GOOD' ? 'Deposit refund' : 'Damage charge'} on ${c.container_no} (${owner.owner_code})`, user
    );
  }
  const charge = await tx.one(
    `INSERT INTO cntr_owner_charges(
       owner_id, container_id, shipment_id, office_id, charge_type, direction, amount,
       currency, charge_date, due_date, reference_no, charge_id, notes, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [
      owner.id, c.id, c.shipment_id || null, office?.id || null,
      condition === 'GOOD' ? 'REFUND' : 'DAMAGE', direction, fmt(amount),
      owner.currency || 'USD', returnDate, nullIf(p.due_date),
      nullIf(p.reference_no) || `RET-${c.container_no}`, jobCharge?.id || null, nullIf(p.notes), user?.id || null,
    ]
  );
  const updated = await tx.one(
    `UPDATE cntr_containers
        SET status=$2, owner_stock_since=$3, current_depot_id=$4, current_office_id=$5,
            last_location=$6, owner_partner_id=$7, current_agent_id=NULL, shipment_id=NULL, updated_at=now()
      WHERE id=$1 RETURNING *`,
    [
      c.id, condition === 'GOOD' ? 'AVAILABLE' : 'HOLD', returnDate,
      depot?.id || c.current_depot_id, office?.id || c.current_office_id,
      `Owner stock · ${owner.owner_code}${depot ? ` · ${depot.name}` : ''}`,
      owner.partner_id,
    ]
  );
  // Partner changes caused by the stock return: agent released, owner (re)assigned.
  if (c.current_agent_id) {
    await tx.run(
      `INSERT INTO cntr_partner_history(container_id, role, from_partner_id, to_partner_id, notes)
       VALUES ($1,'AGENT',$2,NULL,$3)`,
      [c.id, c.current_agent_id, `Returned to owner stock · ${owner.owner_code}`]
    );
  }
  if ((c.owner_partner_id || null) !== owner.partner_id) {
    await tx.run(
      `INSERT INTO cntr_partner_history(container_id, role, from_partner_id, to_partner_id, notes)
       VALUES ($1,'OWNER',$2,$3,$4)`,
      [c.id, c.owner_partner_id || null, owner.partner_id, `Owner stock return · ${owner.owner_code}`]
    );
  }
  return {
    container: updated,
    charge,
    owner: { id: owner.id, owner_code: owner.owner_code },
    job_charge: jobCharge ? { id: jobCharge.id, charge_code: jobCharge.charge_code, layer: jobCharge.layer, amount: jobCharge.amount } : null,
  };
}

// ---------------------------------------------------------------- STATEMENT
export async function ownerStatement(tx, p) {
  const owner = await ownerBy(tx, p);
  const officeId = intOrNull(p.office_id);
  const stock = await tx.q(
    `SELECT status, COUNT(*)::int n FROM cntr_containers WHERE owner_partner_id=$1 AND ($2::int IS NULL OR current_office_id=$2) GROUP BY status ORDER BY status`,
    [owner.partner_id, officeId]
  );
  const balances = await tx.q(
    `SELECT direction, status, SUM(amount - settled_amount) balance, COUNT(*)::int n
       FROM cntr_owner_charges WHERE owner_id=$1 AND status IN ('OPEN','PARTIAL') AND ($2::int IS NULL OR office_id=$2)
      GROUP BY direction, status ORDER BY direction`,
    [owner.id, officeId]
  );
  const charges = await listOwnerCharges(tx, { owner_id: owner.id, limit: 50, office_id: officeId });
  const settlements = await tx.q(
    `SELECT * FROM cntr_owner_settlements WHERE owner_id=$1 AND ($2::int IS NULL OR office_id=$2) ORDER BY id DESC LIMIT 50`, [owner.id, officeId]
  );
  let lease = null;
  try {
    const { leaseSummaryForOwner } = await import('./lease_accrual.mjs');
    lease = await leaseSummaryForOwner(tx, owner.id, officeId);
  } catch { lease = null; } // pre-migration database: lease accrual table may not exist until next boot
  return {
    owner,
    lease_accrued_vs_charged: lease,
    stock: {
      total: stock.reduce((a, r) => a + Number(r.n), 0),
      by_status: Object.fromEntries(stock.map((r) => [r.status, Number(r.n)])),
    },
    open_balances: Object.fromEntries(balances.map((r) => [`${r.direction}_${r.status}`, { amount: r.balance, count: Number(r.n) }])),
    charges,
    settlements,
  };
}
