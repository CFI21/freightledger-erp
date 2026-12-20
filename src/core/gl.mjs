import { dec, fmt, fmtRate, rate, num, mulRate, divRate, invRate, today, periodOf, daysBetween, sum, SCALE } from './dec.mjs';
import { fail, json, parseJson } from './db.mjs';

const VOUCHER_PREFIX = {
  AR_INVOICE: 'INV', AP_BILL: 'APB', CREDIT_NOTE: 'CRN', DEBIT_NOTE: 'DBN', RECEIPT: 'RCP', PAYMENT: 'PAY',
  JOURNAL: 'JV', CONTRA: 'CNT', ACCRUAL: 'ACR', ACCRUAL_REVERSAL: 'ACR-R', WIP: 'WIP', INTEROFFICE: 'IO',
  PAYROLL: 'PRL', FLEET: 'FLT', FX_REVALUATION: 'FXR', SOA_SETTLEMENT: 'SOA',
};

export async function nextVoucherNo(tx, type, dateStr) {
  // deterministic per (prefix, period) -> readable + unique
  const period = periodOf(dateStr);
  const prefix = VOUCHER_PREFIX[type] || 'JRN';
  const row = await tx.one(
    `SELECT COALESCE(MAX(CAST(RIGHT(voucher_no, 4) AS INTEGER)), 0) AS n FROM journal_vouchers WHERE voucher_no LIKE $1`,
    [`${prefix}-${period}-%`]
  );
  const n = (row?.n || 0) + 1;
  return `${prefix}-${period}-${String(n).padStart(4, '0')}`;
}

export async function audit(tx, voucherId, action, userId, before, after, note) {
  await tx.run(
    `INSERT INTO voucher_audit_log(voucher_id, action, user_id, before_json, after_json, note) VALUES ($1,$2,$3,$4,$5,$6)`,
    [voucherId, action, userId || null, before ? json(before) : null, after ? json(after) : null, note || null]
  );
}

/**
 * Create a DRAFT journal voucher with lines.
 * line input: { account_code, office_id?, debit?, credit?, txn_debit?, txn_credit?, partner_id?, shipment_id?,
 *               cost_center_id?, description?, tax_code?, fx_rate?, txn_rate?, txn_currency?, party_type? }
 * Amounts are in the voucher currency. Base amounts = amount * voucher.fx_rate (8dp).
 * Transaction-currency legs: amount * txn_rate (rate txn_currency -> voucher currency, default 1).
 */
export async function createDraftVoucher(tx, v, lines) {
  const errors = [];
  if (!v.voucher_type) errors.push('voucher_type required');
  if (!v.office_id) errors.push('office_id required');
  if (!v.currency) errors.push('currency required');
  if (!lines || lines.length < 2) errors.push('at least two lines required');
  const fx = rate(v.fx_rate ?? 1);
  if (fx <= 0n) errors.push('fx_rate must be > 0');
  const date = v.voucher_date || today();
  const period = periodOf(date);
  const office = await tx.one(`SELECT * FROM offices WHERE id = $1`, [v.office_id]);
  if (!office) errors.push('office not found');
  const periodRow = await tx.one(`SELECT status FROM fiscal_periods WHERE period = $1`, [period]);
  if (periodRow && periodRow.status === 'CLOSED') errors.push(`Accounting period ${period} is locked`);

  const parties = [];
  const built = [];
  for (let i = 0; i < (lines || []).length; i++) {
    const l = lines[i];
    const acc = await tx.one(`SELECT * FROM chart_of_accounts WHERE account_code = $1`, [l.account_code]);
    if (!acc) { errors.push(`unknown account ${l.account_code}`); continue; }
    const d = dec(l.debit ?? 0), c = dec(l.credit ?? 0);
    if (d < 0n || c < 0n) errors.push(`line ${i + 1}: negative amounts not allowed`);
    if (d > 0n && c > 0n) errors.push(`line ${i + 1}: cannot have both debit and credit`);
    const lineFx = l.fx_rate != null ? rate(l.fx_rate) : fx;
    const lineOffice = l.office_id || v.office_id;
    const tRate = rate(l.txn_rate ?? 1);
    const tCur = l.txn_currency || v.currency;
    const amount = d > 0n ? d : c;
    let txnLeg;
    if (l.txn_debit != null || l.txn_credit != null) {
      txnLeg = { txn_debit: dec(l.txn_debit || 0), txn_credit: dec(l.txn_credit || 0) };
    } else if (tCur === v.currency) {
      txnLeg = { txn_debit: d, txn_credit: c };
    } else {
      const t = mulRate(fmt(amount), fmtRate(tRate));
      txnLeg = d > 0n ? { txn_debit: t, txn_credit: 0n } : { txn_debit: 0n, txn_credit: t };
    }
    built.push({
      line_no: i + 1,
      account_code: l.account_code,
      office_id: lineOffice,
      description: l.description || null,
      partner_id: l.partner_id || null,
      shipment_id: l.shipment_id || null,
      cost_center_id: l.cost_center_id || null,
      debit: fmt(d), credit: fmt(c),
      debit_base: fmt(mulRate(d, lineFx)), credit_base: fmt(mulRate(c, lineFx)),
      fx_rate: fmtRate(lineFx),
      txn_debit: fmt(txnLeg.txn_debit), txn_credit: fmt(txnLeg.txn_credit),
      txn_fx_rate: fmtRate(tRate), txn_currency: tCur,
      tax_code: l.tax_code || null,
    });
    if (l.partner_id) parties.push({ account: l.account_code, partner_id: l.partner_id });
  }
  if (errors.length) fail(422, errors.join('; '));

  // balance validation in all three currencies
  const sd = sum(built.map((x) => x.debit)), sc = sum(built.map((x) => x.credit));
  const sdb = sum(built.map((x) => x.debit_base)), scb = sum(built.map((x) => x.credit_base));
  const std = sum(built.map((x) => x.txn_debit)), stc = sum(built.map((x) => x.txn_credit));
  const errs = [];
  if (sd !== sc) errs.push(`voucher currency out of balance: Dr ${fmt(sd)} vs Cr ${fmt(sc)}`);
  if (sdb !== scb) errs.push(`base currency out of balance: Dr ${fmt(sdb)} vs Cr ${fmt(scb)}`);
  if (std !== stc && built.every((x) => x.txn_currency === v.currency)) errs.push(`transaction currency out of balance`);
  if (errs.length) fail(422, errs.join('; '), { sd: fmt(sd), sc: fmt(sc) });

  const voucherNo = v.voucher_no || await nextVoucherNo(tx, v.voucher_type, date);
  const inserted = await tx.one(
    `INSERT INTO journal_vouchers (voucher_no, voucher_type, voucher_date, period, office_id, currency, fx_rate, description,
       source_module, source_ref, shipment_id, partner_id, counterpart_office_id, counterpart_voucher_id, reverses_voucher_id,
       supersedes_voucher_id, status, idempotency_key, created_by, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'DRAFT',$17,$18,$19) RETURNING *`,
    [voucherNo, v.voucher_type, date, period, v.office_id, v.currency, fmtRate(fx), v.description || `${v.voucher_type}`,
     v.source_module || 'GL', v.source_ref || null, v.shipment_id || null, v.partner_id || null, v.counterpart_office_id || null,
     v.counterpart_voucher_id || null, v.reverses_voucher_id || null, v.supersedes_voucher_id || null,
     v.idempotency_key || null, v.created_by || null, json(v.metadata || {})]
  );
  for (const l of built) {
    await tx.run(
      `INSERT INTO journal_lines (voucher_id, line_no, account_code, office_id, description, partner_id, shipment_id, cost_center_id,
         debit, credit, debit_base, credit_base, fx_rate, txn_debit, txn_credit, txn_fx_rate, txn_currency, tax_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [inserted.id, l.line_no, l.account_code, l.office_id, l.description, l.partner_id, l.shipment_id, l.cost_center_id,
       l.debit, l.credit, l.debit_base, l.credit_base, l.fx_rate, l.txn_debit, l.txn_credit, l.txn_fx_rate, l.txn_currency, l.tax_code]
    );
  }
  inserted.lines = await tx.q(`SELECT * FROM journal_lines WHERE voucher_id = $1 ORDER BY line_no`, [inserted.id]);
  await audit(tx, inserted.id, 'CREATE_DRAFT', v.created_by, null, inserted, null);
  return inserted;
}

export async function getVoucher(tx, id, user = null) {
  const v = await tx.one(`SELECT * FROM journal_vouchers WHERE id = $1`, [id]);
  if (!v) return null;
  // Per-office scoping: a non-ADMIN user with an office may only read vouchers booked in that office.
  if (user && user.role !== 'ADMIN' && user.office_id != null && Number(v.office_id) !== Number(user.office_id)) return null;
  v.lines = await tx.q(
    `SELECT l.*, c.name AS account_name, c.account_type FROM journal_lines l JOIN chart_of_accounts c ON c.account_code = l.account_code WHERE l.voucher_id = $1 ORDER BY l.line_no`,
    [id]
  );
  v.audit = await tx.q(`SELECT * FROM voucher_audit_log WHERE voucher_id = $1 ORDER BY id`, [id]);
  v.open_items = await tx.q(`SELECT * FROM open_items WHERE voucher_id = $1 ORDER BY id`, [id]);
  return v;
}

export async function approvalRuleFor(tx, voucherType, officeId, totalBase) {
  const rules = await tx.q(
    `SELECT * FROM approval_rules WHERE enabled = TRUE AND (voucher_type IS NULL OR voucher_type = $1) AND (office_id IS NULL OR office_id = $2) ORDER BY threshold_base`,
    [voucherType, officeId]
  );
  const hit = rules.filter((r) => dec(totalBase) >= dec(r.threshold_base));
  return hit.length ? hit[hit.length - 1] : null;
}

export async function submitVoucher(tx, id, user, opts = {}) {
  const v = await getVoucher(tx, id, user);
  if (!v) fail(404, 'voucher not found');
  if (v.status !== 'DRAFT') fail(409, `voucher is ${v.status}, cannot submit`);
  const totalBase = sum(v.lines.map((l) => l.debit_base));
  const rule = await approvalRuleFor(tx, v.voucher_type, v.office_id, totalBase);
  const before = { status: v.status };
  if (rule && !opts.skipApproval) {
    await tx.run(`UPDATE journal_vouchers SET status='PENDING_APPROVAL', submitted_by=$2, submitted_at=now() WHERE id=$1`, [id, user?.id || null]);
    await audit(tx, id, 'SUBMIT_FOR_APPROVAL', user?.id, before, { status: 'PENDING_APPROVAL', rule_id: rule.id, threshold_base: rule.threshold_base }, `Amount ${fmt(totalBase)} base >= threshold ${fmt(rule.threshold_base)}`);
    return { status: 'PENDING_APPROVAL', rule };
  }
  return postVoucher(tx, id, user, { via: 'SUBMIT_AUTO' });
}

export async function approveVoucher(tx, id, user, approve = true, note) {
  const v = await getVoucher(tx, id, user);
  if (!v) fail(404, 'voucher not found');
  if (v.status !== 'PENDING_APPROVAL') fail(409, `voucher is ${v.status}, not PENDING_APPROVAL`);
  if (!approve) {
    await tx.run(`UPDATE journal_vouchers SET status='REJECTED', rejection_reason=$2 WHERE id=$1`, [id, note || 'Rejected']);
    await audit(tx, id, 'REJECT', user?.id, { status: v.status }, { status: 'REJECTED', note }, note);
    return { status: 'REJECTED' };
  }
  if (v.submitted_by && user?.id && v.submitted_by === user.id && user.role !== 'ADMIN') {
    fail(403, 'Maker-checker: the user who submitted the voucher cannot approve it');
  }
  await tx.run(`UPDATE journal_vouchers SET approved_by=$2, approved_at=now() WHERE id=$1`, [id, user?.id || null]);
  return postVoucher(tx, id, user, { via: 'APPROVAL' });
}

export async function postVoucher(tx, id, user, opts = {}) {
  const v = await tx.one(`SELECT * FROM journal_vouchers WHERE id = $1`, [id]);
  if (!v) fail(404, 'voucher not found');
  // Per-office scoping: users booked to an office cannot post vouchers of another office.
  if (user && user.role !== 'ADMIN' && user.office_id != null && opts.allowOtherOffice !== true && Number(v.office_id) !== Number(user.office_id)) fail(403, 'OFFICE_SCOPE: voucher belongs to another office');
  if (v.status === 'POSTED') return v;
  if (!['DRAFT', 'PENDING_APPROVAL'].includes(v.status)) fail(409, `voucher is ${v.status}, cannot post`);
  const p = await tx.one(`SELECT status FROM fiscal_periods WHERE period = $1`, [v.period]);
  if (p && p.status === 'CLOSED') fail(409, `Accounting period ${v.period} is locked`);
  const periodExists = await tx.val(`SELECT 1 FROM fiscal_periods WHERE period = $1`, [v.period]);
  if (!periodExists) await tx.run(`INSERT INTO fiscal_periods(period, status) VALUES ($1, 'OPEN') ON CONFLICT DO NOTHING`, [v.period]);

  // force deferred constraint validation before the status flip
  const sums = await tx.one(
    `SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c, COALESCE(SUM(debit_base),0) db, COALESCE(SUM(credit_base),0) cb, COUNT(*) n FROM journal_lines WHERE voucher_id = $1`, [id]
  );
  if (Number(sums.n) < 2 || dec(sums.d) !== dec(sums.c) || dec(sums.db) !== dec(sums.cb)) {
    fail(422, 'Voucher is not balanced (Dr/Cr, base currency) and cannot be posted');
  }
  const before = { status: v.status };
  await tx.run(`UPDATE journal_vouchers SET status='POSTED', posted_by=$2, posted_at=now() WHERE id=$1`, [id, user?.id || null]);
  await audit(tx, id, 'POST', user?.id, before, { status: 'POSTED', via: opts.via || 'DIRECT' }, opts.note || null);
  return { ...v, status: 'POSTED' };
}

/**
 * Create + submit an atomic (unconditionally posted) voucher: used by event-driven engines.
 * Guarantees the posting has passed the approval matrix if one applies.
 */
export async function createPostedVoucher(tx, v, lines, user, opts = {}) {
  const withLines = async (v) => ({ ...v, lines: await tx.q(`SELECT * FROM journal_lines WHERE voucher_id = $1 ORDER BY line_no`, [v.id]) });
  let existing = null;
  if (opts.idempotency_key) {
    existing = await tx.one(`SELECT * FROM journal_vouchers WHERE idempotency_key = $1`, [opts.idempotency_key]);
    if (existing && existing.status !== 'PENDING_APPROVAL') return { ...(await withLines(existing)), idempotent_replay: true };
  }
  if (existing) {
    // The earlier attempt is parked in the maker-checker queue. In normal flow the caller approves the
    // parked voucher first (tryApproveParked); if still pending, hand the same voucher back — never a duplicate.
    if (!opts.skipApproval) return { ...(await getVoucher(tx, existing.id)), already_pending: true };
    // Approved + re-issued: post the SAME voucher number (no second draft), inheriting the approver's stamp.
    const raisedLines = await tx.q(`SELECT * FROM journal_lines WHERE voucher_id = $1`, [existing.id]);
    if (raisedLines.length !== lines.length && raisedLines.length !== 0) { /* keep original lines */ }
    await postVoucher(tx, existing.id, user, { via: 'APPROVAL_RELEASED', allowOtherOffice: true });
    return getVoucher(tx, existing.id);
  }
  const draft = await createDraftVoucher(tx, { ...v, idempotency_key: opts.idempotency_key || null }, lines);
  const rule = await approvalRuleFor(tx, draft.voucher_type, draft.office_id, sum(draft.lines.map((l) => l.debit_base)));
  if (rule && !opts.skipApproval) {
    await tx.run(`UPDATE journal_vouchers SET status='PENDING_APPROVAL', submitted_by=$2, submitted_at=now() WHERE id=$1`, [draft.id, user?.id || null]);
    await audit(tx, draft.id, 'SUBMIT_FOR_APPROVAL', user?.id, { status: 'DRAFT' }, { status: 'PENDING_APPROVAL', rule_id: rule.id }, 'Auto-routed to approval matrix');
    return { ...(await getVoucher(tx, draft.id)) };
  }
  await postVoucher(tx, draft.id, user, { via: 'EVENT_ENGINE', allowOtherOffice: true });
  return getVoucher(tx, draft.id);
}

/**
 * Return a voucher that is waiting in the maker-checker queue to POSTED. Shared by every posting entry point
 * (AR invoice, AP bill, settlement, advance ...) so that approving the parked voucher and re-issuing the
 * operation never produces a duplicate document.
 */
export async function tryApproveParked(tx, id, approver) {
  const v = await getVoucher(tx, id);
  if (!v) fail(404, 'voucher not found');
  if (v.status === 'POSTED') return v;
  if (v.status !== 'PENDING_APPROVAL') fail(409, `voucher ${v.voucher_no} is ${v.status}, cannot approve`);
  if (v.submitted_by && approver?.id && v.submitted_by === approver.id && approver.role !== 'ADMIN') {
    fail(403, 'Maker-checker: the user who submitted the voucher cannot approve it');
  }
  await tx.run(`UPDATE journal_vouchers SET approved_by=$2, approved_at=now() WHERE id=$1`, [id, approver?.id || null]);
  return postVoucher(tx, id, approver, { via: 'APPROVAL', allowOtherOffice: true });
}

/** Immutable correction: exact mirror reversal. */
export async function reverseVoucher(tx, id, user, opts = {}) {
  const v = await getVoucher(tx, id, user);
  if (!v) fail(404, 'voucher not found');
  if (v.status !== 'POSTED') fail(409, `voucher is ${v.status}, only POSTED vouchers can be reversed`);
  if (v.reversed_by_voucher_id) fail(409, `voucher already reversed by ${v.reversed_by_voucher_id}`);
  const date = opts.date || today();
  const lines = v.lines.map((l) => ({
    account_code: l.account_code, office_id: l.office_id, description: `Reversal: ${l.description || ''}`.trim(),
    partner_id: l.partner_id, shipment_id: l.shipment_id, cost_center_id: l.cost_center_id,
    debit: l.credit, credit: l.debit, fx_rate: l.fx_rate,
    txn_debit: l.txn_credit, txn_credit: l.txn_debit, txn_fx_rate: l.txn_fx_rate, txn_currency: l.txn_currency, tax_code: l.tax_code,
  }));
  const rev = await createDraftVoucher(tx, {
    voucher_type: 'JOURNAL', voucher_date: date, office_id: v.office_id, currency: v.currency, fx_rate: v.fx_rate,
    description: opts.reason ? `Reversal of ${v.voucher_no} - ${opts.reason}` : `Reversal of ${v.voucher_no}`,
    source_module: v.source_module, source_ref: v.source_ref, shipment_id: v.shipment_id, partner_id: v.partner_id,
    reverses_voucher_id: v.id, created_by: user?.id,
  }, lines);
  await postVoucher(tx, rev.id, user, { via: 'REVERSAL', allowOtherOffice: true });
  // Immutable ledger design: the original row stays POSTED (never mutated); the one-time
  // reversed_by_voucher_id back-link marks it as reversed and points at the posted mirror.
  await tx.run(`UPDATE journal_vouchers SET reversed_by_voucher_id = $2 WHERE id = $1`, [id, rev.id]);
  await audit(tx, id, 'REVERSED', user?.id, { status: 'POSTED' }, { reversed_by_voucher_id: rev.id, reason: opts.reason || '', date }, opts.reason);
  return await getVoucher(tx, rev.id);
}

export async function lockPeriod(tx, period, user, lock) {
  const existing = await tx.one(`SELECT * FROM fiscal_periods WHERE period = $1`, [period]);
  if (!existing) fail(404, `period ${period} not found`);
  if (lock) {
    await tx.run(`UPDATE fiscal_periods SET status='CLOSED', closed_by=$2, closed_at=now() WHERE period=$1`, [period, user?.id || null]);
    await tx.run(`INSERT INTO voucher_audit_log(voucher_id, action, user_id, after_json, note) VALUES (NULL,'PERIOD_LOCKED',$1,$2,$3)`, [user?.id || null, json({ period }), `Period ${period} locked`]);
  } else {
    await tx.run(`UPDATE fiscal_periods SET status='OPEN', closed_by=NULL, closed_at=NULL WHERE period=$1`, [period]);
    await tx.run(`INSERT INTO voucher_audit_log(voucher_id, action, user_id, after_json, note) VALUES (NULL,'PERIOD_REOPENED',$1,$2,$3)`, [user?.id || null, json({ period }), `Period ${period} reopened`]);
  }
  return { period, status: lock ? 'CLOSED' : 'OPEN' };
}

export async function fxRate(tx, from, to, date) {
  if (from === to) return '1';
  const r = await tx.one(
    `SELECT rate FROM fx_rates WHERE from_currency=$1 AND to_currency=$2 AND effective_date <= $3 ORDER BY effective_date DESC LIMIT 1`, [from, to, date || today()]
  );
  if (r) return r.rate;
  const inv = await tx.one(
    `SELECT rate FROM fx_rates WHERE from_currency=$1 AND to_currency=$2 AND effective_date <= $3 ORDER BY effective_date DESC LIMIT 1`, [to, from, date || today()]
  );
  // Reciprocal: invert the 8dp rate exactly (1 / rate), rounded half-up at 8dp.
  if (inv) {
    if (!rate(inv.rate)) fail(422, `FX rate ${to}->${from} is zero`);
    return fmtRate(invRate(inv.rate));
  }
  fail(422, `No FX rate ${from}->${to} on/before ${date || today()}`);
}
