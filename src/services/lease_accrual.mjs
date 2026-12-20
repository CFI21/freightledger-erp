// Lease accrual automation — monthly lease rent per container from the owner's daily_lease_rate
// and the days the container was held in the period (month to date). Idempotent per container / period.
//
// Holding window for a period [from, to] (inclusive, to never later than today):
//   start = max(owner lease_start_date, container acquisition_date, owner_stock_since, existing accrual start, period-from, charge_start?)
//   end   = min(period-to, today, charge_end?)
// A charge is posted as cntr_owner_charges LEASE_RENT / TO_OWNER (optionally pushed to the Job ID when the
// container is still linked to a job) and recorded in cntr_lease_accruals (UNIQUE period+container_id).
import { dec, fmt, today, toIsoDate, addDays, daysBetween } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getOffice } from '../core/masters.mjs';
import { createOwnerCharge } from './container_owners.mjs';
import { officeScoped } from '../core/scope.mjs';

const intOrNull = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const upperOr = (v, fallback) => (v ? String(v).toUpperCase() : fallback);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Normalise a period input: "YYYY-MM", "YYYY-MM-DD", Date or blank (-> current month). */
export function normalisePeriod(p) {
  if (!p) return today().slice(0, 7);
  if (p instanceof Date) return p.toISOString().slice(0, 7);
  const s = String(p).trim();
  if (MONTH_RE.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 7);
  fail(422, 'period must be YYYY-MM');
}

/** Period bounds [from, to] inclusive; the current month is accrued only up to today. */
export function periodBounds(period) {
  const [y, m] = period.split('-').map(Number);
  const from = `${period}-01`;
  const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const last = addDays(nextMonth, -1);
  const t = today();
  const future = from > t;
  return { from, to: last > t ? t : last, last_day: last, future_month: future };
}

const maxDate = (...ds) => ds.filter(Boolean).map(toIsoDate).sort().pop() || null;
const minDate = (...ds) => ds.filter(Boolean).map(toIsoDate).sort()[0] || null;

/** Leased containers whose owner has a daily rate > 0 (not owned outright, not retired). */
async function leasedCandidates(tx, q = {}) {
  return tx.q(
    `SELECT c.id container_id, c.container_no, c.container_type, c.owner_type, c.status, c.shipment_id,
            c.current_agent_id, c.current_office_id, c.acquisition_type, c.acquisition_date, c.owner_stock_since,
            c.owner_partner_id, c.return_office_id,
            o.id owner_id, o.owner_code, o.currency owner_currency, o.daily_lease_rate, o.lease_start_date,
            o.payment_terms, o.active owner_active,
            s.job_no, s.office_id shipment_office_id,
            p.code agent_code, p.name agent_name,
            off.code office_code,
            (SELECT MIN(m.move_date)::date FROM cntr_movements m WHERE m.container_id = c.id) first_movement_date,
            (SELECT la.id FROM cntr_lease_accruals la WHERE la.container_id = c.id AND la.period = $1) accrual_id
       FROM cntr_containers c
       JOIN cntr_owners o ON o.partner_id = c.owner_partner_id
       LEFT JOIN shipments s ON s.id = c.shipment_id
       LEFT JOIN partners p ON p.id = c.current_agent_id
       LEFT JOIN offices off ON off.id = c.current_office_id
      WHERE o.daily_lease_rate > 0
        AND ($2::int IS NULL OR o.id = $2)
        AND ($3::bigint IS NULL OR c.id = $3)
        AND c.status <> 'RETIRED'
        AND COALESCE(c.owner_type, 'LEASED') <> 'OWNED'
        AND COALESCE(c.acquisition_type, 'LEASE') NOT IN ('PURCHASE', 'EXCHANGE')
      ORDER BY o.owner_code, c.container_no`,
    [q.period, intOrNull(q.owner_id), intOrNull(q.container_id)]
  );
}

/** Compute the accrual line for one candidate container in a period. */
function computeLine(row, bounds, opts = {}) {
  if (row.accrual_id) {
    return { ...stripRow(row), days: 0, amount: '0.0000', status: 'ALREADY_ACCRUED', already_accrued: true, accrual_id: Number(row.accrual_id), reason: 'already accrued for this period' };
  }
  // Holding start: owner lease start date (contract start) takes precedence; otherwise the container's
  // acquisition date or the date it went into owner stock; otherwise the container's first recorded movement.
  const holdingStart = row.lease_start_date || row.acquisition_date || row.owner_stock_since || row.first_movement_date;
  if (!holdingStart) {
    return { ...stripRow(row), days: 0, amount: '0.0000', status: 'SKIPPED', reason: 'no holding start date (set the owner lease start date, start the container journey or post a movement)' };
  }
  const start = maxDate(holdingStart, bounds.from) || bounds.from;
  const end = minDate(bounds.to, opts.charge_end) || bounds.to;
  if (start > end) {
    return { ...stripRow(row), accrual_start: start, accrual_end: end, days: 0, amount: '0.0000', status: 'SKIPPED', reason: `holding starts ${start}, after the period ends ${bounds.to}` };
  }
  const s2 = opts.charge_start && toIsoDate(opts.charge_start) > start ? toIsoDate(opts.charge_start) : start;
  if (s2 > end) {
    return { ...stripRow(row), accrual_start: s2, accrual_end: end, days: 0, amount: '0.0000', status: 'SKIPPED', reason: 'no chargeable days in period' };
  }
  const days = daysBetween(s2, end) + 1;
  const amount = dec(row.daily_lease_rate) * BigInt(days);
  return { ...stripRow(row), accrual_start: s2, accrual_end: end, days, daily_rate: fmt(dec(row.daily_lease_rate)), amount: fmt(amount), status: 'CHARGEABLE' };
}

function stripRow(r) {
  const { accrual_id, ...rest } = r;
  return { ...rest, owner_currency: r.owner_currency, daily_rate: fmt(dec(r.daily_lease_rate)) };
}

function summarise(bounds, period, lines, extra = {}) {
  const chargeable = lines.filter((l) => l.status === 'CHARGEABLE');
  const total = chargeable.reduce((a, l) => a + dec(l.amount), 0n);
  const byOwner = new Map();
  for (const l of chargeable) {
    const cur = byOwner.get(l.owner_id) || { owner_id: l.owner_id, owner_code: l.owner_code, currency: l.owner_currency, containers: 0, days: 0, amount: 0n };
    cur.containers++; cur.days += l.days; cur.amount += dec(l.amount);
    byOwner.set(l.owner_id, cur);
  }
  return {
    period,
    from_date: bounds.from,
    to_date: bounds.to,
    future_month: !!bounds.future_month,
    summary: {
      candidates: lines.length,
      chargeable: chargeable.length,
      already_accrued: lines.filter((l) => l.status === 'ALREADY_ACCRUED').length,
      skipped: lines.filter((l) => l.status === 'SKIPPED').length,
      days: chargeable.reduce((s, l) => s + l.days, 0),
      total_amount: fmt(total),
    },
    by_owner: [...byOwner.values()].map((o) => ({ ...o, amount: fmt(o.amount) })),
    lines,
    ...extra,
  };
}

/** Preview (no writes): what the lease accrual would post for a period (optionally one owner / container). */
export async function previewLeaseAccrual(tx, p = {}) {
  const period = normalisePeriod(p.period || p.month || p.date);
  const bounds = periodBounds(period);
  const rows = await leasedCandidates(tx, { period, owner_id: p.owner_id, container_id: p.container_id });
  const lines = rows.map((r) => computeLine(r, bounds, { charge_start: p.charge_start, charge_end: p.charge_end }));
  return summarise(bounds, period, lines);
}

/** Post the lease accrual for a period: one LEASE_RENT owner charge per chargeable container (idempotent). */
export async function postLeaseAccrual(tx, p = {}, user) {
  const period = normalisePeriod(p.period || p.month || p.date);
  const bounds = periodBounds(period);
  if (bounds.future_month) fail(422, `period ${period} is in the future`);
  const rows = await leasedCandidates(tx, { period, owner_id: p.owner_id, container_id: p.container_id });
  const currency = upperOr(p.currency, null);
  const office = officeScoped(user) ? await getOffice(tx, Number(user.office_id)) : (p.office_id ? await getOffice(tx, p.office_id) : null);
  const posted = [];
  const skipped = [];
  for (const r of rows) {
    if (r.accrual_id) { skipped.push({ container_no: r.container_no, owner_code: r.owner_code, status: 'ALREADY_ACCRUED', reason: 'already accrued for this period' }); continue; }
    if (r.owner_active === false) { skipped.push({ container_no: r.container_no, owner_code: r.owner_code, status: 'SKIPPED', reason: 'owner inactive' }); continue; }
    const line = computeLine(r, bounds, { charge_start: p.charge_start, charge_end: p.charge_end });
    if (line.status !== 'CHARGEABLE') { skipped.push({ container_no: r.container_no, owner_code: r.owner_code, status: line.status, reason: line.reason }); continue; }
    const amount = dec(line.amount);
    if (amount <= 0n) { skipped.push({ container_no: r.container_no, owner_code: r.owner_code, status: 'SKIPPED', reason: 'zero amount' }); continue; }
    const ccy = currency || r.owner_currency || 'USD';
    const dueDate = addDays(bounds.to, Number(r.payment_terms || 30));
    const res = await createOwnerCharge(tx, {
      owner_id: r.owner_id,
      container_id: r.container_id,
      shipment_id: r.shipment_id || null,
      office_id: office?.id || r.current_office_id || r.shipment_office_id || null,
      charge_type: 'LEASE_RENT',
      direction: 'TO_OWNER',
      amount: fmt(amount),
      currency: ccy,
      charge_date: bounds.to,
      due_date: dueDate,
      reference_no: `LEASE-${period}-${r.container_no}`,
      charge_code: upperOr(p.charge_code, 'STOR'),
      push_to_job: p.push_to_job !== false && !!r.shipment_id,
      notes: `Lease accrual ${period}: ${line.days} day(s) × ${line.daily_rate} ${r.owner_currency}${r.job_no ? ` · ${r.job_no}` : ''}${r.agent_code ? ` · agent ${r.agent_code}` : ''}`,
    }, user);
    const accrual = await tx.one(
      `INSERT INTO cntr_lease_accruals(period, owner_id, container_id, shipment_id, agent_partner_id, office_id,
         holding_start, holding_end, days, daily_rate, amount, currency, charge_id, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [
        period, r.owner_id, r.container_id, r.shipment_id || null, r.current_agent_id || null,
        office?.id || r.current_office_id || r.shipment_office_id || null,
        line.accrual_start, line.accrual_end, line.days, line.daily_rate, fmt(amount), ccy, res.charge.id,
        `Lease accrual ${period} · ${line.days}d × ${line.daily_rate} · owner currency ${r.owner_currency}`, user?.id || null,
      ]
    );
    posted.push({
      accrual_id: accrual.id, container_no: r.container_no, owner_code: r.owner_code, owner_id: r.owner_id,
      job_no: r.job_no || null, agent_code: r.agent_code || null, from_date: line.accrual_start, to_date: line.accrual_end,
      days: line.days, daily_rate: line.daily_rate, amount: fmt(amount), currency: ccy, due_date: dueDate,
      charge_id: res.charge.id, reference_no: res.charge.reference_no,
      job_charge: res.job_charge ? { id: res.job_charge.id, charge_code: res.job_charge.charge_code, layer: res.job_charge.layer, amount: res.job_charge.amount } : null,
    });
  }
  const total = posted.reduce((a, x) => a + dec(x.amount), 0n);
  return {
    period, from_date: bounds.from, to_date: bounds.to,
    posted: posted.length, already_accrued: skipped.filter((s) => s.status === 'ALREADY_ACCRUED').length, skipped: skipped.length,
    total_amount: fmt(total),
    charges: posted, skipped_lines: skipped,
  };
}

/** Report: lease accrued (by period) vs lease charged (owner charges LEASE_RENT / TO_OWNER). */
export async function leaseAccrualReport(tx, q = {}) {
  const ownerId = intOrNull(q.owner_id);
  const period = q.period ? normalisePeriod(q.period) : null;
  const officeId = q.office_id === undefined || q.office_id === null || q.office_id === '' ? null : Number(q.office_id);
  const accruals = await tx.q(
    `SELECT la.*, o.owner_code, c.container_no, s.job_no, p.code agent_code, ch.status charge_status, ch.settled_amount
       FROM cntr_lease_accruals la
       JOIN cntr_owners o ON o.id = la.owner_id
       JOIN cntr_containers c ON c.id = la.container_id
       LEFT JOIN shipments s ON s.id = la.shipment_id
       LEFT JOIN partners p ON p.id = la.agent_partner_id
       LEFT JOIN cntr_owner_charges ch ON ch.id = la.charge_id
      WHERE ($1::int IS NULL OR la.owner_id = $1)
        AND ($2::text IS NULL OR la.period = $2)
        AND ($4::int IS NULL OR la.office_id = $4)
      ORDER BY la.period DESC, la.id DESC LIMIT $3`,
    [ownerId, period, Number(q.limit) || 200, officeId]
  );
  const charged = await tx.q(
    `SELECT ch.*, o.owner_code, c.container_no, s.job_no
       FROM cntr_owner_charges ch
       JOIN cntr_owners o ON o.id = ch.owner_id
       LEFT JOIN cntr_containers c ON c.id = ch.container_id
       LEFT JOIN shipments s ON s.id = ch.shipment_id
      WHERE ch.charge_type = 'LEASE_RENT' AND ch.direction = 'TO_OWNER'
        AND ($1::int IS NULL OR ch.owner_id = $1)
        AND ($3::int IS NULL OR ch.office_id = $3)
      ORDER BY ch.id DESC LIMIT $2`,
    [ownerId, Number(q.limit) || 200, officeId]
  );
  const byPeriod = {};
  for (const a of accruals) {
    const b = byPeriod[a.period] || (byPeriod[a.period] = { period: a.period, days: 0, amount: 0n, containers: 0 });
    b.days += Number(a.days); b.amount += dec(a.amount); b.containers++;
  }
  const accruedTotal = accruals.reduce((s, a) => s + dec(a.amount), 0n);
  const chargedTotal = charged.reduce((s, c) => s + dec(c.amount), 0n);
  const linked = new Set(accruals.map((a) => a.charge_id).filter(Boolean).map(Number));
  const manualTotal = charged.filter((c) => !linked.has(Number(c.id))).reduce((s, c) => s + dec(c.amount), 0n);
  const openAccrued = accruals.filter((a) => a.charge_status && ['OPEN', 'PARTIAL'].includes(a.charge_status))
    .reduce((s, a) => s + dec(a.amount) - dec(a.settled_amount || 0), 0n);
  return {
    filters: { owner_id: ownerId, period },
    summary: {
      accruals: accruals.length,
      containers: new Set(accruals.map((a) => Number(a.container_id))).size,
      days: accruals.reduce((s, a) => s + Number(a.days), 0),
      total_accrued: fmt(accruedTotal),
      total_charged_lease: fmt(chargedTotal),
      charged_manually: fmt(manualTotal),
      accrued_open: fmt(openAccrued),
    },
    by_period: Object.values(byPeriod).sort((a, b) => (a.period < b.period ? 1 : -1)).map((b) => ({ ...b, amount: fmt(b.amount) })),
    accruals,
    lease_charges: charged,
  };
}

/** Lease accrued vs charged block for the owner statement. */
export async function leaseSummaryForOwner(tx, ownerId, officeId = null) {
  const only = officeId == null ? null : Number(officeId);
  const accruals = await tx.q(
    `SELECT la.period, COUNT(*)::int containers, COALESCE(SUM(la.days),0)::int days, COALESCE(SUM(la.amount),0) amount,
            COALESCE(SUM(CASE WHEN ch.status IN ('OPEN','PARTIAL') THEN ch.amount - ch.settled_amount ELSE 0 END),0) outstanding,
            COALESCE(SUM(CASE WHEN ch.status='SETTLED' THEN ch.amount ELSE 0 END),0) paid
       FROM cntr_lease_accruals la LEFT JOIN cntr_owner_charges ch ON ch.id = la.charge_id
      WHERE la.owner_id = $1 AND ($2::int IS NULL OR la.office_id = $2) GROUP BY la.period ORDER BY la.period DESC`,
    [ownerId, only]
  );
  const accrued = accruals.reduce((s, r) => s + dec(r.amount), 0n);
  const outstanding = accruals.reduce((s, r) => s + dec(r.outstanding), 0n);
  const paid = accruals.reduce((s, r) => s + dec(r.paid), 0n);
  const manual = await tx.one(
    `SELECT COALESCE(SUM(ch.amount),0) amount, COALESCE(SUM(ch.amount - ch.settled_amount),0) outstanding, COUNT(*)::int n
       FROM cntr_owner_charges ch
      WHERE ch.owner_id=$1 AND ch.charge_type='LEASE_RENT' AND ch.direction='TO_OWNER' AND ($2::int IS NULL OR ch.office_id=$2)
        AND NOT EXISTS (SELECT 1 FROM cntr_lease_accruals la WHERE la.charge_id = ch.id)`,
    [ownerId, only]
  );
  return {
    accrued: fmt(accrued),
    outstanding: fmt(outstanding),
    paid: fmt(paid),
    charged_manually: fmt(dec(manual.amount)),
    manual_outstanding: fmt(dec(manual.outstanding)),
    manual_charges: Number(manual.n),
    by_period: accruals.map((r) => ({ period: r.period, containers: Number(r.containers), days: Number(r.days), accrued: fmt(dec(r.amount)), paid: fmt(dec(r.paid)), outstanding: fmt(dec(r.outstanding)) })),
  };
}
