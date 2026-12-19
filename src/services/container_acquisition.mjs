// Acquisition cost posting & one-way drop-off settlement.
// - PURCHASE / EXCHANGE with acquisition_cost > 0 is capitalised to the container fleet asset (1400)
//   against cash/bank (1220) or the seller/partner payable (2100), inside an idempotent posted voucher.
// - ONE_WAY lease fee is charged to the lessor owner as a TO_OWNER owner charge (LEASE_RENT) and can be
//   pushed to a Job ID as a COST line (charge code OWF).
// - Containers on a one-way lease that passed their return_office_id drop-off branch are flagged as overdue
//   (oneWayDropOffAlerts) and surface in anomalies / free-time exposure.
import { dec, fmt, fmtRate, mulRate, today } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { fxRate, createPostedVoucher } from '../core/gl.mjs';
import { getShipment } from '../core/masters.mjs';
import { createOwnerCharge } from './container_owners.mjs';

const mulUsd = (amount, fx) => mulRate(fmt(amount), fx);

const ASSET_ACCOUNT = '1400'; // Container Fleet (owned containers, capitalised purchase cost)
const FEE_ACCOUNT = '5175'; // Container Lease & One-way Cost
const DEFAULT_BANK_ACCOUNT = '1220'; // Bank - Operating Account
const PAYABLE_ACCOUNT = '2100'; // Trade Accounts Payable
const CHARGE_CODE = 'OWF'; // One-way Lease Fee (cost account 5175)

const upperOr = (v, fallback = '') => (v ? String(v).toUpperCase() : fallback);
const nullIf = (v) => (v === '' || v === undefined || v === null ? null : v);
const intOrNull = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const todayStr = () => today();
const dateOnly = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
const daysBetweenStr = (from, to) => Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

async function containerBy(tx, ref) {
  const key = String(ref ?? '').trim();
  if (!key) fail(422, 'container_id or container_no is required');
  const c = /^\d+$/.test(key)
    ? await tx.one(`SELECT * FROM cntr_containers WHERE id=$1`, [Number(key)])
    : await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [key.toUpperCase()]);
  if (!c) fail(404, `container ${key} not found`);
  return c;
}

function acquisitionPostingView(c) {
  return {
    status: c.acquisition_posting_status || 'UNPOSTED',
    voucher_id: c.acquisition_voucher_id || null,
    posted_at: c.acquisition_posted_at || null,
    owner_charge_id: c.acquisition_owner_charge_id || null,
    dropoff_flagged_at: c.one_way_dropoff_flagged_at || null,
  };
}

/**
 * Post the acquisition cost of a container journey.
 * body: { container_id | container_no, method?: 'CASH' | 'CREDIT' (PURCHASE/EXCHANGE; default CASH),
 *         bank_account_code?, charge_fee?: boolean (ONE_WAY; default true), push_to_job?: boolean,
 *         fee_charge_type?: 'LEASE_RENT' | 'ONE_WAY' | ..., currency?, notes?, approved_voucher_id? }
 */
export async function postContainerAcquisitionCost(tx, p, user) {
  const c = await containerBy(tx, p.container_id ?? p.container_no);
  const acq = c.acquisition_type;
  if (!acq) fail(422, `container ${c.container_no} has no acquisition record — start its journey first`);
  const already = c.acquisition_posting_status === 'POSTED';
  if (already && p.force !== true && p.force !== 'true') {
    // A PURCHASE/EXCHANGE posting is a GL voucher; a ONE_WAY posting is an owner charge (no voucher id).
    fail(409, c.acquisition_voucher_id
      ? `acquisition cost for ${c.container_no} is already posted (voucher #${c.acquisition_voucher_id})`
      : `one-way fee for ${c.container_no} is already charged (owner charge #${c.acquisition_owner_charge_id})`);
  }
  if (c.acquisition_posting_status === 'PENDING_APPROVAL' && c.acquisition_voucher_id) {
    // Maker-checker: the voucher is parked in the approval queue. Approve it (POST /api/vouchers/:id/approve) instead of submitting a second one.
    fail(409, `acquisition cost for ${c.container_no} is waiting for approval (voucher #${c.acquisition_voucher_id}) — approve that voucher instead of posting again`);
  }
  const amount = dec(c.acquisition_cost || 0);
  const currency = upperOr(p.currency || c.acquisition_currency, 'USD');
  const date = dateOnly(p.posting_date || p.acquisition_date || c.acquisition_date) || todayStr();
  const officeId = Number(p.office_id || c.current_office_id || 1);
  const office = await tx.one(`SELECT * FROM offices WHERE id=$1`, [officeId]);
  if (!office) fail(404, 'office not found');
  const partnerId = c.acquired_from_partner_id || null;

  if (acq === 'PURCHASE' || acq === 'EXCHANGE') {
    if (amount <= 0n) fail(422, `${acq} acquisition on ${c.container_no} has no acquisition_cost to capitalise`);
    const method = upperOr(p.method || 'CASH', 'CASH');
    if (!['CASH', 'CREDIT'].includes(method)) fail(422, 'method must be CASH or CREDIT');
    const fx = currency === 'USD' ? '1' : fmtRate(await fxRate(tx, currency, 'USD', date));
    const creditAcct = method === 'CREDIT' ? PAYABLE_ACCOUNT : (upperOr(p.bank_account_code) || DEFAULT_BANK_ACCOUNT);
    const desc = `${acq === 'PURCHASE' ? 'Purchase' : 'Exchange'} acquisition of container ${c.container_no}${c.acquisition_ref ? ` (${c.acquisition_ref})` : ''}`;
    const voucher = await createPostedVoucher(tx, {
      voucher_type: 'JOURNAL', voucher_date: date, office_id: officeId, currency, fx_rate: fx,
      description: desc, source_module: 'CONTAINER_ACQ', source_ref: c.container_no, partner_id: partnerId,
      created_by: user?.id, idempotency_key: `acq:${c.id}:${acq}`,
      metadata: { container_id: c.id, container_no: c.container_no, acquisition_type: acq, method },
    }, [
      { account_code: ASSET_ACCOUNT, debit: fmt(amount), credit: '0', partner_id: partnerId, description: `${desc} — fleet asset`, fx_rate: fx },
      { account_code: creditAcct, debit: '0', credit: fmt(amount), partner_id: partnerId, description: `${desc} — ${method === 'CREDIT' ? 'payable to seller' : 'paid'}` , fx_rate: fx },
    ], user);
    if (voucher.status !== 'POSTED') {
      // Maker-checker: voucher parked in the approval queue (>= approval threshold). Record the pending state.
      await tx.run(`UPDATE cntr_containers SET acquisition_posting_status='PENDING_APPROVAL', acquisition_voucher_id=$2, updated_at=now() WHERE id=$1`, [c.id, voucher.id]);
      return {
        container_id: c.id, container_no: c.container_no, acquisition_type: acq, method,
        status: 'PENDING_APPROVAL', amount: fmt(amount), currency,
        base_amount_usd: currency === 'USD' ? fmt(amount) : fmt(mulUsd(amount, fx)),
        voucher: { id: voucher.id, voucher_no: voucher.voucher_no, status: voucher.status },
        approval_required: true,
        message: `Voucher ${voucher.voucher_no} is waiting for manager approval (maker-checker).`,
      };
    }
    await tx.run(
      `UPDATE cntr_containers SET acquisition_posting_status='POSTED', acquisition_voucher_id=$2, acquisition_posted_at=now(), updated_at=now() WHERE id=$1`,
      [c.id, voucher.id]
    );
    const lines = await tx.q(
      `SELECT l.line_no, l.account_code, a.name account_name, l.description, l.debit, l.credit, l.partner_id FROM journal_lines l JOIN chart_of_accounts a ON a.account_code=l.account_code WHERE l.voucher_id=$1 ORDER BY l.line_no`,
      [voucher.id]
    );
    return {
      container_id: c.id, container_no: c.container_no, acquisition_type: acq, method,
      status: 'POSTED', amount: fmt(amount), currency, fx_rate: fx,
      voucher: { id: voucher.id, voucher_no: voucher.voucher_no, status: voucher.status, voucher_date: date, description: desc },
      lines: lines.map((l) => ({ line_no: l.line_no, account_code: l.account_code, account_name: l.account_name, description: l.description, debit: l.debit, credit: l.credit, partner_id: l.partner_id })),
      posting: acquisitionPostingView({ ...c, acquisition_posting_status: 'POSTED', acquisition_voucher_id: voucher.id, acquisition_posted_at: new Date().toISOString() }),
    };
  }

  if (acq === 'ONE_WAY') {
    // The one-way lease fee is owed to the lessor (owner) — post as a TO_OWNER owner charge and optionally push a COST line to the Job.
    const owner = await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [c.owner_partner_id || -1]);
    if (!owner) fail(422, `container ${c.container_no} has no registered owner to bill the one-way fee to`);
    const chargeFee = !(p.charge_fee === false || p.charge_fee === 'false' || p.charge_fee === 0 || p.charge_fee === '0');
    if (!chargeFee) return { container_id: c.id, container_no: c.container_no, acquisition_type: acq, status: 'SKIPPED', message: 'One-way fee not charged (charge_fee=false)' };

    // Prefer the lease fee amount from the parameter / acquisition cost; if cost is 0 fall back to the daily lease rate × holding days.
    let fee = amount;
    if (fee <= 0n && dec(owner.daily_lease_rate || 0) > 0n && c.acquisition_date) {
      const days = Math.max(1, daysBetweenStr(dateOnly(c.acquisition_date), dateOnly(p.fee_end_date || todayStr())));
      fee = dec(owner.daily_lease_rate) * BigInt(days);
    }
    if (fee <= 0n) fail(422, `no one-way lease fee amount on ${c.container_no} — set acquisition_cost or pass fee`);
    const existing = c.acquisition_owner_charge_id
      ? await tx.one(`SELECT * FROM cntr_owner_charges WHERE id=$1`, [c.acquisition_owner_charge_id])
      : null;
    if (existing && existing.status !== 'CANCELLED' && p.force !== true && p.force !== 'true') {
      fail(409, `one-way fee for ${c.container_no} is already charged (owner charge #${existing.id})`);
    }
    const shipment = p.shipment_id || p.job_no
      ? await getShipment(tx, p.shipment_id || p.job_no)
      : (c.shipment_id ? await getShipment(tx, c.shipment_id) : null);
    const result = await createOwnerCharge(tx, {
      owner_id: owner.id,
      container_id: c.id,
      shipment_id: shipment?.id || null,
      office_id: officeId,
      charge_type: upperOr(p.fee_charge_type || 'LEASE_RENT', 'LEASE_RENT'),
      direction: 'TO_OWNER',
      amount: fmt(fee),
      currency,
      charge_date: date,
      due_date: nullIf(p.due_date),
      reference_no: nullIf(p.reference_no) || `OWF-${c.container_no}`,
      charge_code: CHARGE_CODE,
      push_to_job: p.push_to_job !== false && p.push_to_job !== 'false',
      notes: nullIf(p.notes) || `One-way lease fee for ${c.container_no}${c.return_office_id ? '' : ' (no drop-off branch set)'}`,
    }, user);
    await tx.run(
      `UPDATE cntr_containers SET acquisition_posting_status='POSTED', acquisition_owner_charge_id=$2, acquisition_posted_at=now(), updated_at=now() WHERE id=$1`,
      [c.id, result.charge.id]
    );
    return {
      container_id: c.id, container_no: c.container_no, acquisition_type: acq,
      status: 'POSTED', fee: fmt(fee), currency, owner: result.owner,
      owner_charge: result.charge, job_charge: result.job_charge,
      posting: acquisitionPostingView({ ...c, acquisition_posting_status: 'POSTED', acquisition_owner_charge_id: result.charge.id, acquisition_posted_at: new Date().toISOString() }),
    };
  }

  // LEASE: no acquisition cost to post (monthly lease rent is handled by the lease accrual job).
  return {
    container_id: c.id, container_no: c.container_no, acquisition_type: acq, status: 'NOT_APPLICABLE',
    message: 'A plain LEASE has no acquisition cost to post — use the lease accrual job for monthly rent.',
  };
}

/** After a parked acquisition voucher is approved/posted, flip the container's posting status. */
export async function syncAcquisitionPosting(tx, voucherId) {
  if (!voucherId) return null;
  const v = await tx.one(`SELECT id, status FROM journal_vouchers WHERE id=$1`, [Number(voucherId)]);
  if (!v || v.status !== 'POSTED') return null;
  const r = await tx.one(
    `UPDATE cntr_containers SET acquisition_posting_status='POSTED', acquisition_posted_at=COALESCE(acquisition_posted_at, now()), updated_at=now()
      WHERE acquisition_voucher_id=$1 AND acquisition_posting_status <> 'POSTED' RETURNING id, container_no`,
    [v.id]
  );
  return r || null;
}

/** Preview what posting the acquisition cost would do, without writing anything. */
export async function previewAcquisitionCost(tx, p) {
  const c = await containerBy(tx, p.container_id ?? p.container_no);
  const acq = c.acquisition_type || null;
  const amount = dec(c.acquisition_cost || 0);
  const currency = upperOr(p.currency || c.acquisition_currency, 'USD');
  let owner = null;
  if (acq === 'ONE_WAY' && c.owner_partner_id) {
    owner = await tx.one(`SELECT o.*, p.code partner_code FROM cntr_owners o JOIN partners p ON p.id=o.partner_id WHERE o.partner_id=$1`, [c.owner_partner_id]).catch(() => null);
  }
  return {
    container_id: c.id, container_no: c.container_no, container_type: c.container_type, status: c.status,
    acquisition_type: acq, acquisition_date: dateOnly(c.acquisition_date) || null, acquisition_cost: c.acquisition_cost,
    acquisition_currency: c.acquisition_currency || null, amount: fmt(amount), currency,
    return_office_id: c.return_office_id || null,
    owner: owner ? { id: owner.id, owner_code: owner.owner_code, partner_code: owner.partner_code, daily_lease_rate: owner.daily_lease_rate } : null,
    posting: acquisitionPostingView(c),
    plan: acq === 'PURCHASE' || acq === 'EXCHANGE'
      ? { kind: 'CAPITALISE', debit_account: ASSET_ACCOUNT, credit_account: DEFAULT_BANK_ACCOUNT, amount: fmt(amount), currency }
      : acq === 'ONE_WAY' ? { kind: 'LEASE_FEE', owner_charge: 'TO_OWNER', charge_type: 'LEASE_RENT', charge_code: CHARGE_CODE, amount: fmt(amount), currency }
        : { kind: 'NOT_APPLICABLE' },
    already_posted: c.acquisition_posting_status === 'POSTED',
  };
}

/**
 * Containers on a one-way lease that passed their return_office_id drop-off branch.
 * Overdue = as_of - (acquisition_date + one_way_allowed_days) > 0. Optionally flag them on the container row.
 */
export async function oneWayDropOffAlerts(tx, p = {}) {
  const asOf = dateOnly(p.as_of) || todayStr();
  const withinDays = p.within_days === undefined || p.within_days === '' || p.within_days === null ? 7 : Number(p.within_days);
  if (!Number.isInteger(withinDays) || withinDays < 0) fail(422, 'within_days must be a whole number >= 0');
  const allowedDays = p.allowed_days === undefined || p.allowed_days === '' || p.allowed_days === null ? 14 : Number(p.allowed_days);
  if (!Number.isInteger(allowedDays) || allowedDays < 0) fail(422, 'allowed_days must be a whole number >= 0');
  const flag = p.flag === true || p.flag === 'true' || p.flag === '1';

  const rows = await tx.q(
    `SELECT c.id, c.container_no, c.container_type, c.status, c.acquisition_date, c.acquisition_cost, c.acquisition_currency,
            c.return_office_id, c.current_office_id, c.shipment_id, c.owner_partner_id,
            c.one_way_dropoff_flagged_at,
            ro.code return_office_code, ro.name return_office_name,
            co.code current_office_code, co.name current_office_name,
            ow.code owner_partner_code, ow.name owner_name, own.owner_code,
            s.job_no job_no, acq_p.code acquisition_partner_code
       FROM cntr_containers c
       LEFT JOIN offices ro ON ro.id=c.return_office_id
       LEFT JOIN offices co ON co.id=c.current_office_id
       LEFT JOIN partners ow ON ow.id=c.owner_partner_id
       LEFT JOIN cntr_owners own ON own.partner_id=c.owner_partner_id
       LEFT JOIN partners acq_p ON acq_p.id=c.acquired_from_partner_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
      WHERE c.acquisition_type='ONE_WAY' AND c.return_office_id IS NOT NULL
        AND c.status <> 'RETIRED'
        AND ($1::int IS NULL OR c.current_office_id=$1)
      ORDER BY c.acquisition_date NULLS LAST, c.id`,
    [intOrNull(p.office_id)]
  );
  const items = [];
  for (const r of rows) {
    const acqDate = dateOnly(r.acquisition_date);
    if (!acqDate) continue;
    const dueDate = new Date(Date.UTC(
      Number(acqDate.slice(0, 4)), Number(acqDate.slice(5, 7)) - 1, Number(acqDate.slice(8, 10)) + allowedDays
    )).toISOString().slice(0, 10);
    const daysLeft = daysBetweenStr(asOf, dueDate); // negative = overdue
    const overdue = daysLeft < 0;
    const overdueDays = overdue ? -daysLeft : 0;
    const arrived = r.current_office_id && r.return_office_id && r.current_office_id === r.return_office_id;
    const bucket = arrived ? 'AT_DROP_OFF' : overdue ? 'OVERDUE' : daysLeft <= withinDays ? 'DUE_SOON' : 'UPCOMING';
    if (!p.include_all && bucket === 'UPCOMING') continue;
    items.push({
      container_id: r.id, container_no: r.container_no, container_type: r.container_type, status: r.status,
      acquisition_date: acqDate, dropoff_due_date: dueDate, as_of: asOf, days_left: daysLeft, overdue, overdue_days: overdueDays,
      bucket, arrived_at_dropoff: arrived,
      return_office_id: r.return_office_id, return_office_code: r.return_office_code, return_office_name: r.return_office_name,
      current_office_id: r.current_office_id || null, current_office_code: r.current_office_code || null,
      owner_code: r.owner_code || null, owner_partner_code: r.owner_partner_code || null, owner_name: r.owner_name || null,
      job_no: r.job_no || null, acquisition_partner_code: r.acquisition_partner_code || null,
      flagged_at: r.one_way_dropoff_flagged_at || null,
    });
  }
  // Highest severity first: overdue by most days, then due soon, then at drop-off, then upcoming.
  const rank = { OVERDUE: 0, DUE_SOON: 1, AT_DROP_OFF: 2, UPCOMING: 3 };
  items.sort((a, b) => (rank[a.bucket] - rank[b.bucket]) || (b.overdue_days - a.overdue_days) || String(a.container_no).localeCompare(String(b.container_no)));
  if (flag) {
    for (const it of items) {
      if (it.bucket === 'OVERDUE' && !it.flagged_at) {
        await tx.run(`UPDATE cntr_containers SET one_way_dropoff_flagged_at=now() WHERE id=$1`, [it.container_id]);
        it.flagged_at = new Date().toISOString();
      }
    }
  }
  const overdueItems = items.filter((x) => x.bucket === 'OVERDUE');
  return {
    as_of: asOf, within_days: withinDays, allowed_days: allowedDays,
    count: items.length, overdue_count: overdueItems.length,
    due_soon_count: items.filter((x) => x.bucket === 'DUE_SOON').length,
    at_dropoff_count: items.filter((x) => x.bucket === 'AT_DROP_OFF').length,
    containers: items,
  };
}

/** Register: containers with acquisition posting state + one-way drop-off status (for the UI card). */
export async function acquisitionCostRegister(tx, q = {}) {
  const asOf = dateOnly(q.as_of) || todayStr();
  const rows = await tx.q(
    `SELECT c.id, c.container_no, c.container_type, c.status, c.acquisition_type, c.acquisition_date, c.acquisition_cost,
            c.acquisition_currency, c.acquisition_ref, c.acquisition_posting_status, c.acquisition_voucher_id, c.acquisition_posted_at,
            c.acquisition_owner_charge_id, c.one_way_dropoff_flagged_at, c.return_office_id,
            ro.code return_office_code, jv.voucher_no, oc.amount owner_charge_amount, oc.currency owner_charge_currency, oc.status owner_charge_status,
             ow.code owner_partner_code, own.owner_code, s.job_no
       FROM cntr_containers c
       LEFT JOIN offices ro ON ro.id=c.return_office_id
       LEFT JOIN journal_vouchers jv ON jv.id=c.acquisition_voucher_id
       LEFT JOIN cntr_owner_charges oc ON oc.id=c.acquisition_owner_charge_id
       LEFT JOIN partners ow ON ow.id=c.owner_partner_id
       LEFT JOIN cntr_owners own ON own.partner_id=c.owner_partner_id
       LEFT JOIN shipments s ON s.id=c.shipment_id
      WHERE c.acquisition_type IS NOT NULL
        AND ($1::text IS NULL OR c.acquisition_posting_status=$1)
        AND ($2::int IS NULL OR c.current_office_id=$2)
      ORDER BY c.acquisition_type, c.id DESC LIMIT $3`,
    [nullIf(upperOr(q.status)), intOrNull(q.office_id), Number(q.limit) || 200]
  );
  const counts = {};
  for (const r of rows) counts[r.acquisition_posting_status || 'UNPOSTED'] = (counts[r.acquisition_posting_status || 'UNPOSTED'] || 0) + 1;
  return {
    as_of: asOf,
    counts,
    total: rows.length,
    containers: rows.map((r) => ({
      container_id: r.id, container_no: r.container_no, container_type: r.container_type, status: r.status,
      acquisition_type: r.acquisition_type, acquisition_date: dateOnly(r.acquisition_date) || null, acquisition_cost: r.acquisition_cost,
      acquisition_currency: r.acquisition_currency, acquisition_ref: r.acquisition_ref,
      posting_status: r.acquisition_posting_status || 'UNPOSTED', voucher_id: r.acquisition_voucher_id || null, voucher_no: r.voucher_no || null,
      posted_at: r.acquisition_posted_at || null, owner_charge_id: r.acquisition_owner_charge_id || null,
      owner_charge_amount: r.owner_charge_amount || null, owner_charge_currency: r.owner_charge_currency || null, owner_charge_status: r.owner_charge_status || null,
      return_office_code: r.return_office_code || null, one_way_dropoff_flagged_at: r.one_way_dropoff_flagged_at || null,
       owner_code: r.owner_code || null, owner_partner_code: r.owner_partner_code || null, job_no: r.job_no || null,
     })),
  };
}
