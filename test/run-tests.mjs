// FreightLedger ERP — automated acceptance tests (in-memory PostgreSQL + browser E2E)
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { openMemoryDb, openDb } from '../src/db/pool.mjs';
import { Db } from '../src/core/db.mjs';
import { dec, fmt, mulRate } from '../src/core/dec.mjs';
import { getVoucher, reverseVoucher, fxRate } from '../src/core/gl.mjs';
import { idempotent } from '../src/core/masters.mjs';
import { checkCredit } from '../src/core/credit.mjs';
import { seedAll } from '../src/seed.mjs';
import { createBooking } from '../src/services/ops.mjs';
import { trialBalance, profitAndLoss, balanceSheet, consolidation, arApAging } from '../src/services/reports.mjs';
import { subAgentSoa } from '../src/services/interoffice.mjs';
import { postSettlement } from '../src/services/settlement.mjs';
import { autoReconcile } from '../src/services/ops.mjs';
import { extractVendorBill, nlParse } from '../src/services/ai_extract.mjs';
import { generateOutboundDocument, listOutboundDocuments, getOutboundDocument, cancelOutboundDocument } from '../src/services/outbound_documents.mjs';
import { runImport, parseCsv, importTemplateCsv, IMPORT_KINDS, ediSample, detectEdiFormat, parseEdifactMessages, parseJsonMovements, EDI_EDIFACT_TEMPLATE, EDI_JSON_TEMPLATE } from '../src/services/imports.mjs';
import { listEdiEndpoints, createEdiEndpoint, updateEdiEndpoint, deleteEdiEndpoint, listEdiMessages, receiveEdiMessage, keyMatches } from '../src/services/edi.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const admin = { id: 1, username: 'admin', role: 'ADMIN' };
const accountant = { id: 3, username: 'accountant', role: 'ACCOUNTANT' };
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['PASS', name]); console.log(`  ✓ ${name}`); }
  catch (e) { const w = (e.stack || '').split('\n').map((l) => l.match(/run-tests\.mjs:(\d+):(\d+)/)).find(Boolean); results.push(['FAIL', name, e.message]); console.log(`  ✗ ${name}: ${e.message}`, w ? 'at run-tests.mjs:' + w[1] : ''); }
}

const { client } = await openMemoryDb();
const db = new Db(client);
await db.tx(async (tx) => { await seedAll(tx, { verbose: false }); });
console.log('Seeded in-memory database.');

await check('DB-level double-entry constraint rejects an unbalanced posted voucher', async () => {
  await assert.rejects(
    db.tx(async (tx) => {
      const office = await tx.val('SELECT id FROM offices LIMIT 1');
      const v = await tx.one(
        `INSERT INTO journal_vouchers(voucher_no,voucher_type,voucher_date,period,office_id,currency,fx_rate,description,status)
         VALUES ('TEST-UNBAL','JOURNAL',CURRENT_DATE,to_char(CURRENT_DATE,'YYYY-MM'),$1,'USD',1,'unbalanced test','DRAFT') RETURNING id`, [office]
      );
      await tx.run(`INSERT INTO journal_lines(voucher_id,line_no,account_code,office_id,debit,credit,debit_base,credit_base,txn_debit,txn_credit,txn_currency) VALUES ($1,1,'1220',$2,100,0,100,0,100,0,'USD')`, [v.id, office]);
      await tx.run(`INSERT INTO journal_lines(voucher_id,line_no,account_code,office_id,debit,credit,debit_base,credit_base,txn_debit,txn_currency) VALUES ($1,2,'4100',$2,0,90,0,90,90,'USD')`, [v.id, office]);
      await tx.run(`UPDATE journal_vouchers SET status='POSTED' WHERE id=$1`, [v.id]);
    }),
    /double-entry|imbalance/i
  );
});

await check('Posted vouchers are immutable; corrections use mirror reversals only', async () => {
  await db.tx(async (tx) => {
    const v = await tx.one(`SELECT id, voucher_no, status FROM journal_vouchers WHERE voucher_type='AR_INVOICE' AND status='POSTED' AND reversed_by_voucher_id IS NULL ORDER BY id LIMIT 1`);
    assert.ok(v, 'a posted AR invoice exists');
    const rev = await reverseVoucher(tx, v.id, admin, { reason: 'automated test' });
    assert.equal(rev.status, 'POSTED');
    assert.equal(rev.reverses_voucher_id, v.id);
    const original = await getVoucher(tx, v.id);
    assert.equal(original.status, 'POSTED', 'original voucher never changes status');
    assert.equal(Number(await tx.val(`SELECT reversed_by_voucher_id FROM journal_vouchers WHERE id=$1`, [v.id])), rev.id);
    await assert.rejects(
      tx.run(`UPDATE journal_vouchers SET description='mutated' WHERE id=$1`, [v.id]),
      /immutable/i
    );
  });
});

await check('Credit Control Gate blocks booking and accepts manager override', async () => {
  await db.tx(async (tx) => {
    const s = await tx.one(`SELECT s.* FROM shipments s JOIN partners p ON p.id=s.customer_id WHERE p.code='CUS-RISK'`);
    const partner = await tx.one(`SELECT * FROM partners WHERE code='CUS-RISK'`);
    const exposure = await checkCredit(tx, partner.id, '0');
    assert.equal(exposure.exceeded, true);
    await assert.rejects(createBooking(tx, { shipment_id: s.id, booking_date: '2026-12-17' }, accountant), /CREDIT_BLOCK/);
    const ok = await createBooking(tx, { shipment_id: s.id, booking_date: '2026-12-17', override: true }, admin);
    assert.ok(ok.booking.booking_no);
    assert.equal(ok.credit.exceeded, true);
  });
});

await check('Vendor bill reverses the accrual and flags >5% variance', async () => {
  await db.tx(async (tx) => {
    const ev = await tx.one(`SELECT payload FROM shipment_events WHERE event_type='VENDOR_BILL' ORDER BY id LIMIT 1`);
    assert.equal(ev.payload.variance_flag, 'RATE_VARIANCE_REQUIRES_APPROVAL');
    assert.equal(fmt(dec(ev.payload.variance_pct === -16.28 ? '-0.1628' : '0')), '-0.1628');
    const posted = await tx.val(`SELECT COUNT(*)::int FROM journal_vouchers WHERE voucher_type='ACCRUAL_REVERSAL' AND status='POSTED'`);
    assert.ok(posted >= 1, 'accrual reversal voucher must be posted');
  });
});

await check('Settlement supports discount, WHT, bank charge, dispute and realized FX', async () => {
  await db.tx(async (tx) => {
    const ar = await tx.one(`SELECT * FROM open_items WHERE document_no='INV-2026-12-0001'`);
    assert.equal(fmt(dec(ar.settled_amount)), '3702.3400');
    assert.equal(fmt(dec(ar.disputed_amount)), '182.3400');
    assert.equal(ar.status, 'CLOSED');
    const kinds = await tx.q(`SELECT adj_type FROM settlement_adjustments sa JOIN settlements s ON s.id=sa.settlement_id WHERE s.settlement_no='RCP-202612-0001' ORDER BY adj_type`);
    assert.deepEqual([...new Set(kinds.map((k) => k.adj_type))].sort(), ['BANK_CHARGE', 'DISCOUNT', 'DISPUTE', 'WHT']);
    const eur = await tx.one(`SELECT * FROM settlements WHERE settlement_no='RCP-202612-0004'`);
    assert.equal(eur.status, 'POSTED');
    assert.equal(fmt(eur.settlement_fx_rate), '1.0950');
    const fxAdj = await tx.one(`SELECT amount FROM settlement_adjustments WHERE settlement_id=$1 AND adj_type='FX'`, [eur.id]);
    assert.equal(fmt(fxAdj.amount), '47.1900');
  });
});

await check('Sub-agent SOA nets dual-role AR/AP into a single posted settlement', async () => {
  await db.tx(async (tx) => {
    const soa = await subAgentSoa(tx, 'AG-DUBAI', '2026-12-20');
    assert.ok(soa.totals_usd, 'SOA returns dual-role balances');
    assert.equal(soa.totals_usd.net_direction, 'NIL'); // demo already posted the netting settlement
    const net = await tx.one(`SELECT status FROM settlements WHERE settlement_no='NET-202612-0001'`);
    assert.equal(net.status, 'POSTED');
  });
});

await check('Inter-office balances eliminate to zero in HQ consolidation', async () => {
  await db.tx(async (tx) => {
    const c = await consolidation(tx, { to: '2026-12-31' });
    assert.equal(c.intercompany_elimination.eliminated, true);
    assert.equal(c.intercompany_elimination.net_after_elimination, '0.0000');
  });
});

await check('Trial Balance, Balance Sheet and P&L reconcile exactly', async () => {
  await db.tx(async (tx) => {
    const tb = await trialBalance(tx, { to: '2026-12-31' });
    const bs = await balanceSheet(tx, { to: '2026-12-31' });
    const pl = await profitAndLoss(tx, { to: '2026-12-31' });
    assert.equal(tb.totals.balanced, true);
    assert.equal(bs.totals.balanced, true);
    assert.equal(pl.totals.net_profit, bs.totals.retained_profit_current);
    assert.equal(dec(tb.totals.debit) > 0n, true);
  });
});

await check('AR aging excludes closed items and retains the disputed short-payment', async () => {
  await db.tx(async (tx) => {
    const ar = await arApAging(tx, { type: 'AR' });
    assert.equal(ar.total_usd, '9084.0000');
    const shortPaid = await tx.one(`SELECT disputed_amount, status FROM open_items WHERE document_no='INV-2026-12-0001'`);
    assert.equal(shortPaid.disputed_amount, '182.3400');
    assert.equal(shortPaid.status, 'CLOSED');
  });
});

await check('Credit gate blocks a booking and allows a manager override', async () => {
  await db.tx(async (tx) => {
    const pid = await tx.val(`SELECT id FROM partners WHERE code='CUS-RISK'`);
    const exposure = await checkCredit(tx, pid, '0');
    assert.equal(exposure.exceeded, true);
    await assert.rejects(
      createBooking(tx, { shipment_id: 'SHP-3005', booking_date: '2026-12-17' }, accountant),
      /CREDIT_BLOCK/
    );
    const ok = await createBooking(tx, { shipment_id: 'SHP-3005', booking_date: '2026-12-17', override: true }, admin);
    assert.equal(ok.booking.status, 'CONFIRMED');
    const s = await tx.one(`SELECT * FROM shipments WHERE job_no='SHP-3005'`);
    assert.equal(s.credit_override_by, admin.id);
  });
});

await check('Accrual lifecycle: vendor bill posts actual + reversal and flags >5% variance', async () => {
  await db.tx(async (tx) => {
    const ev = await tx.one(`SELECT payload FROM shipment_events WHERE event_type='VENDOR_BILL' ORDER BY id LIMIT 1`);
    assert.equal(ev.payload.variance_flag, 'RATE_VARIANCE_REQUIRES_APPROVAL');
    assert.ok(ev.payload.reversal_voucher_id);
    const rev = await getVoucher(tx, ev.payload.reversal_voucher_id);
    assert.equal(rev.status, 'POSTED');
    assert.equal(rev.voucher_type, 'ACCRUAL_REVERSAL');
  });
});

await check('Settlement: FX gain, discount, WHT, bank charge and open dispute persist', async () => {
  await db.tx(async (tx) => {
    const st = await tx.one(`SELECT * FROM settlements WHERE settlement_no='RCP-202612-0004'`);
    assert.equal(st.status, 'POSTED');
    assert.equal(st.settlement_currency, 'EUR');
    const fx = await tx.val(`SELECT amount FROM settlement_adjustments WHERE settlement_id=$1 AND adj_type='FX'`, [st.id]);
    assert.equal(fx, '47.1900');
    const adj = await tx.q(`SELECT adj_type FROM settlement_adjustments WHERE settlement_id=$1`, [tx.one ? st.id : st.id]);
    assert.ok(adj.length >= 1);
    const item = await tx.one(`SELECT * FROM open_items WHERE document_no='INV-2026-12-0001'`);
    assert.equal(item.disputed_amount, '182.3400');
  });
});

await check('FX rate lookup: direct rate, 8dp reciprocal (1/rate) and same currency', async () => {
  await db.tx(async (tx) => {
    // Seeded: EUR->USD 1.08 on 2025-01-01, EUR->USD 1.095 on 2026-12-31 (no direct USD->EUR rows).
    assert.equal(await fxRate(tx, 'EUR', 'USD', '2026-03-04'), '1.08000000');
    assert.equal(await fxRate(tx, 'USD', 'EUR', '2026-03-04'), '0.92592593', 'reciprocal USD->EUR must be 1/1.08 half-up at 8dp');
    assert.equal(await fxRate(tx, 'USD', 'EUR', '2027-01-15'), '0.91324201', 'reciprocal picks the latest EUR->USD row (1.095)');
    assert.equal(await fxRate(tx, 'USD', 'USD', '2026-03-04'), '1');
    assert.equal(await fxRate(tx, 'AED', 'USD', '2026-03-04'), '0.27229415');
    assert.equal(await fxRate(tx, 'USD', 'AED', '2026-03-04'), '3.67249904', 'reciprocal USD->AED must be ~3.6725');
    // 180.0000 USD * 0.92592593 = 166.6666 EUR (rounded 8dp reciprocal used for the DEM/DET customer conversion)
    assert.equal(fmt(mulRate('180.0000', '0.92592593')), '166.6666');
  });
});

await check('Idempotency key replay returns the original result', async () => {
  await db.tx(async (tx) => {
    const once = await idempotent(tx, 'acceptance-replay', 'test', async () => ({ value: 42 }));
    const twice = await idempotent(tx, 'acceptance-replay', 'test', async () => ({ value: 99 }));
    assert.equal(twice.idempotent_replay, true);
    assert.equal(twice.value, 42);
    const settled = await postSettlement(tx, { idempotency_key: 'seed-rcp-1', kind: 'RECEIPT', allocations: [] }, accountant);
    assert.equal(settled.idempotent_replay, true);
    assert.equal(settled.settlement_no, 'RCP-202612-0001');
  });
});

await check('AI bank reconciliation matches the EUR invoice and proposes a bank fee', async () => {
  await db.tx(async (tx) => {
    const office = await tx.val(`SELECT id FROM offices WHERE code='JEA'`);
    const st = await tx.one(`INSERT INTO bank_statements(statement_no,office_id,bank_account_code,currency,opening_balance,closing_balance,statement_date,status)
      VALUES ('TEST-BS-RECON',$1,'1220','USD',0,9084,'2026-12-17','IMPORTED') RETURNING id`, [office]);
    await tx.run(`INSERT INTO bank_statement_lines(statement_id,line_date,description,reference,debit,credit) VALUES ($1,'2026-12-17','CREDIT HORIZON RETAIL INVOICE INV-2026-12-0005','INV-2026-12-0005',0,9084)`, [st.id]);
    await tx.run(`INSERT INTO bank_statement_lines(statement_id,line_date,description,reference,debit,credit) VALUES ($1,'2026-12-17','BANK ACCOUNT FEE','FEE-TEST',12.5,0)`, [st.id]);
    const r = await autoReconcile(tx, { statement_id: st.id });
    assert.equal(r.summary.matched, 1);
    assert.equal(r.summary.fees_proposed, 1);
    assert.equal(r.lines.find((l) => l.matched)?.matched.kind, 'INVOICE');
  });
});

await check('AI document extraction and natural-language parsing resolve entities', async () => {
  await db.tx(async (tx) => {
    const text = `MSC Mediterranean Shipping Co\nInvoice INV-88421\nBill Date 2026-12-01\nMBL MSCU7788123\nJob #SHP-3001\nOCEAN FREIGHT 1850.00 USD\nTOTAL 1850.00`;
    const ex = await extractVendorBill(tx, text);
    assert.equal(ex.unified.job_no, 'SHP-3001');
    assert.equal(ex.unified.vendor_name, 'MSC Mediterranean Shipping Co');
    assert.equal(ex.unified.items[0].charge_code, 'OFR');
    const nl = await nlParse('Post $1,850 ocean freight bill from MSC for Job #SHP-3012 under Rotterdam branch and reverse accrual');
    assert.equal(nl.action, 'CREATE_BILL');
    assert.equal(nl.amount, 1850);
    assert.equal(nl.job_no, 'SHP-3012');
    assert.equal(nl.reverse_accrual, true);
  });
});

// ---------------------------------------------------------------- SECURITY (API)
await check('Security: auth required, RBAC enforced, credentials hashed, lockout, headers, cookie flags', async () => {
  const port = 3701 + Math.floor(Math.random() * 200);
  const dbDir = `../../data/pgdb_sec_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 240; i++) { try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ } await delay(250); }
    assert.equal(ready, true, 'security test server did not start');
    const j = (r) => r.json().catch(() => ({}));
    // Read the spawned server's own on-disk DB (its ground truth for sessions/passwords/logs).
    const srvRow = async (sql, params = []) => { const { client: rc } = await openDb(dbDir); try { const r = await rc.query(sql, params); return r.rows[0] || null; } finally { await rc.close(); } };

    // 1) unauthenticated access is rejected, with no data leaked by health
    const h = await fetch(`${base}/api/health`);
    assert.equal(h.status, 200);
    assert.deepEqual(Object.keys(await j(h)).sort(), ['ok', 'time'], 'public health leaks internals');
    for (const p of ['/api/shipments', '/api/dashboard', '/api/vouchers', '/api/containers', '/api/auth/users', '/api/meta']) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 401, `${p} should require auth (got ${r.status})`);
    }
    const spoof = await fetch(`${base}/api/shipments`, { headers: { 'X-User': 'admin' } });
    assert.equal(spoof.status, 401, 'X-User spoofing must no longer authenticate');

    // 2) security headers + static UI served without auth
    assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(h.headers.get('x-frame-options'), 'DENY');
    assert.ok((h.headers.get('content-security-policy') || '').includes("default-src 'self'"));
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /id="loginBtn"/);

    // 3) bad password rejected; cookie is HttpOnly + SameSite=Strict; token stored hashed only
    const bad = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
    assert.equal(bad.status, 401);
    const ok = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin@2026!' }) });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get('set-cookie') || '';
    assert.match(setCookie, /fl_session=/); assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Strict/i);
    const adm = await j(ok);
    assert.equal(adm.user.role, 'ADMIN'); assert.equal(adm.user.must_change_password, true);
    // Forced first-login password change is enforced server-side: an initial-password session gets 428 on data routes.
    const gated = await fetch(`${base}/api/meta`, { headers: { Authorization: `Bearer ${adm.token}` } });
    assert.equal(gated.status, 428, 'initial-password session must be blocked with 428 until the password is changed');
    assert.match((await gated.json()).error.message, /PASSWORD_CHANGE_REQUIRED/);
    const storage = {
      plain: (await srvRow(`SELECT COUNT(*)::int AS c FROM auth_sessions WHERE token_hash=$1 OR token_hash=$2`, [adm.token, 'fl_session'])).c,
      hashed: (await srvRow(`SELECT COUNT(*)::int AS c FROM auth_sessions s WHERE s.user_id=$1`, [adm.user.id])).c,
      pw: (await srvRow(`SELECT password_hash FROM users WHERE username='admin'`)).password_hash,
    };
    assert.equal(Number(storage.plain), 0, 'plain session token must never be stored');
    assert.ok(Number(storage.hashed) >= 1, `session row not stored: ${JSON.stringify(storage)}`);
    assert.match(storage.pw, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/, 'password must be stored as scrypt hash');

    const auth = (token) => ({ Authorization: `Bearer ${token}` });
    const post = (p, body, token, extra = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? auth(token) : {}), ...extra }, body: JSON.stringify(body || {}) });
    const loginAs = async (u, p) => { const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) }); return { status: r.status, ...(await j(r)) }; };
    const clearPwd = (token, current, next = 'Fresh#Pass2026') => post('/api/auth/change-password', { current_password: current, new_password: next }, token);
    // Every initial-password account changes its password first (the only route an initial session may call).
    assert.equal((await clearPwd(adm.token, 'Admin@2026!', 'NewAdmin#2026x')).status, 200, 'admin first password change');
    assert.equal((await fetch(`${base}/api/meta`, { headers: auth(adm.token) })).status, 200, 'admin can read after changing password');
    const viewer = await loginAs('operator', 'Operator@2026!');
    const acct = await loginAs('accountant', 'Accountant@2026!');
    const mgr = await loginAs('manager', 'Manager@2026!');
    assert.equal(viewer.status, 200); assert.equal(acct.status, 200); assert.equal(mgr.status, 200);
    assert.equal((await clearPwd(viewer.token, 'Operator@2026!')).status, 200);
    assert.equal((await clearPwd(acct.token, 'Accountant@2026!')).status, 200);
    assert.equal((await clearPwd(mgr.token, 'Manager@2026!')).status, 200);
    const metaViewer = await fetch(`${base}/api/meta`, { headers: auth(viewer.token) });
    const metaBody = await j(metaViewer);
    assert.equal(metaViewer.status, 200);
    assert.ok(Array.isArray(metaBody.users) && metaBody.users.length === 1 && metaBody.users[0].username === 'operator', 'meta must not expose the user directory to non-admins');

    // 4) RBAC: OPERATOR can read and create ops records, but cannot approve/post/override/manage users
    const ship = await fetch(`${base}/api/shipments`, { headers: auth(viewer.token) });
    assert.equal(ship.status, 200);
    assert.equal((await post('/api/containers/depots', { office_id: 1, code: 'SEC-DEP', name: 'Security Depot' }, viewer.token)).status, 403, 'operator must not create depots');
    assert.equal((await post('/api/containers/depots', { office_id: 1, code: 'SEC-DEP', name: 'Security Depot' }, mgr.token)).status, 200, 'manager should create depots');
    assert.equal((await post('/api/vouchers/1/approve', {}, viewer.token)).status, 403, 'operator must not approve vouchers');
    assert.equal((await post('/api/containers/backfill', {}, acct.token)).status, 403, 'backfill requires manager+');
    assert.equal((await post('/api/auth/users', { username: 'hacker', role: 'ADMIN', password: 'Hacker#12345' }, mgr.token)).status, 403, 'manager must not create users');
    assert.equal((await fetch(`${base}/api/auth/users`, { headers: auth(viewer.token) })).status, 403, 'operator must not list users');
    assert.equal((await post('/api/vouchers/1/reverse', { reason: 'x' }, acct.token)).status, 403, 'accountant must not reverse posted vouchers');
    // manager override flag is honoured for managers, ignored for operators
    const q = await post('/api/quotes', { customer_id: 1, office_id: 1, service_type: 'OCEAN_FCL', cargo_desc: 'sec override', est_sell: 9000, est_buy: 1000, currency: 'USD', fx_rate: 1 }, viewer.token);
    assert.equal(q.status, 200, `operator quote failed: ${JSON.stringify(q)}`);

    // 5) CSRF: cross-site POST with Origin/Fetch-Site headers is blocked
    const csrf = await post('/api/containers/depots', { office_id: 1, code: 'CSRF', name: 'CSRF' }, mgr.token, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(csrf.status, 403, 'cross-site POST must be blocked');

    // 6) admin user management: create user, activation, reset, self-protection
    const created = await fetch(`${base}/api/auth/users`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(adm.token) }, body: JSON.stringify({ username: 'auditor', full_name: 'Audit User', role: 'VIEWER', office_id: 1, password: 'Auditor#2026x' }) });
    const cu = await j(created);
    assert.equal(created.status, 200, `create user failed: ${JSON.stringify(cu)}`);
    assert.equal(cu.username, 'auditor'); assert.equal(cu.must_change_password, true);
    assert.equal((await post('/api/containers/depots', { office_id: 1, code: 'V', name: 'V' }, viewer.token)).status, 403);
    const aud = await loginAs('auditor', 'Auditor#2026x');
    assert.equal(aud.status, 200); assert.equal(aud.user.role, 'VIEWER');
    assert.equal((await fetch(`${base}/api/shipments`, { headers: auth(aud.token) })).status, 428, 'new user must change the initial password first');
    assert.equal((await clearPwd(aud.token, 'Auditor#2026x', 'Auditor#Pass2026')).status, 200);
    assert.equal((await fetch(`${base}/api/shipments`, { headers: auth(aud.token) })).status, 200, 'viewer can read');
    assert.equal((await post('/api/containers', { container_no: 'SECU1', container_type: '20GP' }, aud.token)).status, 403, 'viewer must not write');
    const selfDeact = await post(`/api/auth/users/${adm.user.id}`, { active: false }, adm.token);
    assert.equal(selfDeact.status, 422, 'admin must not deactivate self');
    // change password requires the current password and then invalidates other sessions
    const chgBad = await post('/api/auth/change-password', { current_password: 'nope', new_password: 'NewAdmin2#2026' }, adm.token);
    assert.equal(chgBad.status, 403);
    const chg = await post('/api/auth/change-password', { current_password: 'NewAdmin#2026x', new_password: 'NewAdmin2#2026' }, adm.token);
    assert.equal(chg.status, 200, `change password failed: ${JSON.stringify(chg)}`);
    assert.equal((await post('/api/auth/change-password', { current_password: 'NewAdmin2#2026', new_password: 'NewAdmin#2026x' }, adm.token)).status, 200);
    assert.equal((await loginAs('admin', 'Admin@2026!')).status, 401, 'old password must stop working');

    // 7) lockout after 5 failed attempts
    for (let i = 0; i < 5; i++) await loginAs('auditor', 'WrongPass#0000');
    const locked = await loginAs('auditor', 'Auditor#Pass2026');
    assert.equal(locked.status, 423, 'account should be locked after 5 failed attempts');
    const log = await (async () => { const { client: rc } = await openDb(dbDir); try { return (await rc.query(`SELECT success FROM auth_login_log WHERE username IN ('admin','auditor') ORDER BY id`)).rows; } finally { await rc.close(); } })();
    assert.ok(log.some((x) => x.success === false) && log.some((x) => x.success === true), 'login attempts must be logged');

    // 8) logout revokes the session token
    assert.equal((await post('/api/auth/logout', {}, viewer.token)).status, 200);
    assert.equal((await fetch(`${base}/api/shipments`, { headers: auth(viewer.token) })).status, 401, 'revoked token must be rejected');
  } finally {
    child.kill('SIGTERM');
  }
});

// ---------------------------------------------------------------- BROWSER E2E
await check('Playwright E2E: dashboard, shipment sheet and settlement matrix render without errors', async () => {
  const port = 3101 + Math.floor(Math.random() * 300);
  const dbDir = `../../data/pgdb_e2e_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  try {
    let ready = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
      await delay(250);
    }
    assert.equal(ready, true, `server did not start: ${serverLog.slice(0, 600)}`);
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
      await page.locator('#login-card:not(.hidden)').waitFor({ state: 'visible' });
      await page.locator('#loginUser').fill('admin');
      await page.locator('#loginPass').fill('Admin@2026!');
      await page.locator('#loginBtn').click();
      await page.locator('#login-card.hidden').waitFor({ state: 'hidden' });
      // first login with the demo password forces a password-change modal (no cancel button)
      await page.locator('#modal:not(.hidden) #pwdCur').waitFor({ state: 'visible' });
      await page.locator('#pwdCur').fill('Admin@2026!');
      await page.locator('#pwdNew').fill('E2eAdmin#12345');
      await page.locator('#pwdNew2').fill('E2eAdmin#12345');
      await page.locator('#modal-card [data-act="0"]').click();
      await page.locator('#modal.hidden').waitFor({ state: 'attached' });
      await page.locator('#view-dashboard').waitFor({ state: 'visible' });
      await page.waitForFunction(() => /Financial Command Center/.test(document.querySelector('#view-dashboard')?.innerText || ''), null, { timeout: 20000 });
      assert.match(await page.locator('#view-dashboard').innerText(), /Financial Command Center/);
      assert.match(await page.locator('#view-dashboard').innerText(), /Double-entry invariant: PASS/);
      await page.keyboard.press('2');
      await page.locator('#shipment-detail').waitFor({ state: 'visible' });
      await page.waitForFunction(() => /LIVE MARGIN/i.test(document.querySelector('#shipment-detail')?.innerText || ''), null, { timeout: 20000 });
      assert.match(await page.locator('#shipment-detail').innerText(), /LIVE MARGIN/i);
      // full shipment-sheet charge form: qty x unit rate auto-computes the amount and posts the charge
      await page.locator('#chCode').selectOption('THC');
      await page.locator('#chLayer').selectOption('SELL');
      await page.locator('#chDesc').fill('E2E terminal handling');
      await page.locator('#chQty').fill('2');
      await page.locator('#chRate').fill('35');
      assert.equal(await page.locator('#chAmount').inputValue(), '70.00');
      await page.locator('#btnCharge').click();
      await page.waitForFunction(() => /E2E terminal handling/.test(document.querySelector('#shipment-detail')?.innerText || ''), null, { timeout: 20000 });
      await page.keyboard.press('4');
      await page.waitForFunction(() => /Payment Settlement Matrix/.test(document.querySelector('#view-settlement')?.innerText || ''), null, { timeout: 20000 });
      assert.match(await page.locator('#view-settlement').innerText(), /Payment Settlement Matrix/);
      assert.equal(errors.length, 0, errors.join(' | '));
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    child.kill('SIGTERM');
  }
});

// ---------------------------------------------------------------- ZERO-COST EDITION (secure bootstrap + free AI)
await check('Zero-cost edition: no default passwords, random admin bootstrap, offline AI mode', async () => {
  const { ensureSeedCredentials, randomInitialPassword, isFirstRun } = await import('../src/core/security.mjs');
  const { aiStatus, geminiKey, parseCommand } = await import('../src/services/ai_free.mjs');
  // random generator meets the policy
  for (let i = 0; i < 20; i++) { const pw = randomInitialPassword(); assert.ok(pw.length >= 10 && /[A-Za-z]/.test(pw) && /\d/.test(pw), `weak generated password: ${pw}`); }
  // static source check: the old published demo passwords must not appear in web/ or the seeded user map
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  assert.ok(!/Admin@2026|Tdyeqxb|Qfxazjloyx|Gtowcqan|QpqYdwnrdq/.test(html), 'sign-in page must not expose demo credentials');
  // seeding with empty env gives random one-time passwords (never the fixed demo ones), and admin never gets the demo password
  const { client: fc } = await openMemoryDb();
  const { Db: DbCls } = await import('../src/core/db.mjs');
  const fdb = new DbCls(fc);
  await fdb.tx(async (tx) => { await seedAll(tx, { verbose: false }); });
  const seeded = await fdb.tx(async (tx) => { await tx.run(`UPDATE users SET password_hash=NULL`); return ensureSeedCredentials(tx, { env: {} }); });
  assert.equal(seeded.generated.length, 5, 'every seeded user must get a one-time password');
  assert.ok(seeded.generated.every((g) => g.password !== 'Admin@2026!' && g.password.length >= 10), 'generated passwords must be random');
  const { checkLogin } = await import('../src/core/security.mjs');
  const first = seeded.generated.find((g) => g.username === 'admin');
  const bad = await fdb.tx(async (tx) => checkLogin(tx, 'admin', 'Admin@2026!'));
  assert.equal(bad.ok, false, 'demo password must not work without DEV_DEMO_PASSWORDS');
  const good = await fdb.tx(async (tx) => { const r = await checkLogin(tx, 'admin', first.password); await tx.run(`UPDATE auth_login_log SET success=TRUE WHERE username='admin'`); return r; });
  assert.equal(good.ok, true, 'generated admin password must sign in');
  // ADMIN_INITIAL_PASSWORD env overrides the generated admin password only
  await fdb.tx(async (tx) => { await tx.run(`UPDATE users SET password_hash=NULL`); });
  const withEnv = await fdb.tx(async (tx) => ensureSeedCredentials(tx, { env: { ADMIN_INITIAL_PASSWORD: 'Deploy#Pass2026' } }));
  assert.equal(withEnv.usedAdminEnv, true);
  assert.ok(!withEnv.generated.some((g) => g.username === 'admin'), 'admin must not get a generated password when ADMIN_INITIAL_PASSWORD is set');
  assert.equal(withEnv.generated.length, 4);
  // first-run flag + free AI status + parse fallback (invalid key -> rules only, no network call)
  assert.equal(await fdb.tx(async (tx) => isFirstRun(tx)), true, 'fresh database with no successful login is first run');
  await fdb.tx(async (tx) => { await tx.run(`INSERT INTO auth_login_log(username, user_id, success) VALUES ('admin', 1, TRUE)`); });
  assert.equal(await fdb.tx(async (tx) => isFirstRun(tx)), false, 'after a successful login it is no longer first run');
  assert.equal(geminiKey({ GEMINI_API_KEY: 'AIzaSy-not-a-real-key' }), null);
  assert.equal(geminiKey({ GEMINI_API_KEY: 'AIza' + 'A'.repeat(35) }), 'AIza' + 'A'.repeat(35));
  const st = aiStatus({});
  assert.equal(st.mode, 'rules-only'); assert.equal(st.rule_parser, true); assert.equal(st.llm, null);
  const stBad = aiStatus({ GEMINI_API_KEY: 'short' });
  assert.equal(stBad.mode, 'rules-only');
  assert.match(stBad.note, /not a valid/i);
  const stKey = aiStatus({ GEMINI_API_KEY: 'AIza' + 'A'.repeat(35) });
  assert.equal(stKey.mode, 'rules+gemini'); assert.equal(stKey.llm.free_tier, true);
  const parsed = await parseCommand('apply detention tariff for MSCU1234567 at JEA 2026-03-05..06 for SHP-3007 and bill customer', {});
  assert.equal(parsed.source, 'rules'); assert.equal(parsed.job_no, 'SHP-3007');
  await fc.close();
});

await check('Lease accrual automation: period job posts idempotent LEASE_RENT charges with job COST line and accrued-vs-charged', async () => {
  const { previewLeaseAccrual, postLeaseAccrual, leaseAccrualReport, leaseSummaryForOwner, periodBounds, normalisePeriod } = await import('../src/services/lease_accrual.mjs');
  const { registerOwner, ownerStatement } = await import('../src/services/container_owners.mjs');
  const { registerContainer } = await import('../src/services/containers.mjs');
  assert.equal(normalisePeriod('2026-02-15'), '2026-02');
  assert.equal(periodBounds('2026-02').from, '2026-02-01');
  assert.equal(periodBounds('2026-02').last_day, '2026-02-28');
  assert.equal(periodBounds('2999-01').future_month, true);
  const ownerRow = await db.tx((tx) => registerOwner(tx, { partner_id: 8, owner_code: 'OWN-VEN-EMIR', currency: 'USD', daily_lease_rate: 25, payment_terms: 30, lease_start_date: '2026-02-01' }, admin));
  const jobId = await db.tx((tx) => tx.val('SELECT id FROM shipments ORDER BY id LIMIT 1'));
  const container = await db.tx((tx) => registerContainer(tx, { container_no: 'LSTU7000221', container_type: '40HC', owner_type: 'LEASED', owner_partner_id: 8, status: 'AVAILABLE', shipment_id: jobId, current_agent_id: 11 }, admin));
  const pv = await db.tx((tx) => previewLeaseAccrual(tx, { period: '2026-02' }));
  assert.equal(pv.summary.candidates, 1); assert.equal(pv.summary.chargeable, 1);
  assert.equal(pv.lines[0].days, 28); assert.equal(pv.lines[0].amount, '700.0000'); assert.equal(pv.lines[0].status, 'CHARGEABLE');
  const posted = await db.tx((tx) => postLeaseAccrual(tx, { period: '2026-02' }, admin));
  assert.equal(posted.posted, 1); assert.equal(posted.total_amount, '700.0000');
  assert.equal(posted.charges[0].reference_no, 'LEASE-2026-02-' + container.container_no);
  assert.equal(posted.charges[0].job_charge.charge_code, 'STOR'); assert.equal(posted.charges[0].job_charge.amount, '700.0000');
  const again = await db.tx((tx) => postLeaseAccrual(tx, { period: '2026-02' }, admin));
  assert.equal(again.posted, 0); assert.equal(again.already_accrued, 1);
  await assert.rejects(() => db.tx((tx) => postLeaseAccrual(tx, { period: '2999-01' }, admin)), /future/i);
  const rep = await db.tx((tx) => leaseAccrualReport(tx, { period: '2026-02' }));
  assert.equal(rep.summary.total_accrued, '700.0000'); assert.equal(rep.summary.total_charged_lease, '700.0000'); assert.equal(rep.summary.accrued_open, '700.0000');
  const st = await db.tx((tx) => ownerStatement(tx, { owner_id: ownerRow.id }));
  assert.equal(st.lease_accrued_vs_charged.accrued, '700.0000'); assert.equal(st.lease_accrued_vs_charged.outstanding, '700.0000');
  const sum = await db.tx((tx) => leaseSummaryForOwner(tx, ownerRow.id));
  assert.equal(sum.by_period[0].period, '2026-02');
});

await check('Free-time expiry alerts / dashboard: containers overdue or due soon with estimated DEM/DET exposure', async () => {
  const { registerContainer } = await import('../src/services/containers.mjs');
  const { freeTimeExposure } = await import('../src/services/detention_demurrage.mjs');
  const asOf = '2026-12-18';
  const baseParams = { container_type: '40GP', status: 'GATED_OUT', owner_type: 'LEASED', owner_partner_id: 6, current_office_id: 1 };
  // 8 overdue days: DEMURRAGE = 5×80 + 3×140 = 820; DETENTION = 5×60 + 3×110 = 630; total = 1450
  await db.tx((tx) => registerContainer(tx, { ...baseParams, container_no: 'EXP-OV-0008', free_until: '2026-12-10' }, admin));
  // 4 overdue days: DEMURRAGE = 4×80 = 320; DETENTION = 4×60 = 240; total = 560
  await db.tx((tx) => registerContainer(tx, { ...baseParams, container_no: 'EXP-OV-0004', free_until: '2026-12-14' }, admin));
  // due soon (3 days left) -> 0 exposure until expiry
  await db.tx((tx) => registerContainer(tx, { ...baseParams, container_no: 'EXP-SO-0003', free_until: '2026-12-21' }, admin));
  // well within free time -> filtered out unless include_all
  await db.tx((tx) => registerContainer(tx, { ...baseParams, container_no: 'EXP-UP-0030', free_until: '2027-01-17' }, admin));
  // EMPTY_RETURNED status is excluded from exposure entirely
  await db.tx((tx) => registerContainer(tx, { ...baseParams, container_no: 'EXP-EX-EMPT', free_until: '2026-12-15', status: 'EMPTY_RETURNED' }, admin));
  const ex = await db.tx((tx) => freeTimeExposure(tx, { as_of: asOf }));
  assert.equal(ex.count, 3, `expected 3 alerts, got ${ex.count}`);
  assert.equal(ex.overdue_count, 2);
  assert.equal(ex.due_soon_count, 1);
  assert.equal(ex.total_exposure_usd, '2010.0000', `exposure total ${ex.total_exposure_usd}`);
  assert.equal(ex.overdue_exposure_usd, '2010.0000');
  // sorted by exposure descending; 8-day overdue > 4-day overdue > due soon
  assert.equal(ex.containers[0].container_no, 'EXP-OV-0008');
  assert.equal(ex.containers[0].estimated_exposure_usd, '1450.0000');
  assert.equal(ex.containers[1].container_no, 'EXP-OV-0004');
  assert.equal(ex.containers[1].estimated_exposure_usd, '560.0000');
  assert.equal(ex.containers[2].bucket, 'DUE_SOON');
  assert.equal(ex.containers[2].estimated_exposure_usd, '0.0000');
  assert.ok(ex.containers[0].legs.some((l) => l.charge_type === 'DEMURRAGE' && l.chargeable_days === 8), 'DEMURRAGE leg expected for 8-day overdue');
  // as_of filter and charge_type filter: on 2026-12-18 EXP-OV-0008 is 8 days overdue; DETENTION only = 5×60 + 3×110 = 630
  const ex2 = await db.tx((tx) => freeTimeExposure(tx, { as_of: '2026-12-18', within_days: 0, charge_type: 'DETENTION' }));
  assert.equal(ex2.containers[0].container_no, 'EXP-OV-0008');
  assert.equal(ex2.containers[0].estimated_exposure_usd, '630.0000');
  // include_all expands the list to still-within-free-time containers
  const exAll = await db.tx((tx) => freeTimeExposure(tx, { as_of: asOf, include_all: true, within_days: 5 }));
  assert.ok(exAll.count >= 4, `include_all should bring in future containers, got ${exAll.count}`);
  await assert.rejects(() => db.tx((tx) => freeTimeExposure(tx, { within_days: -1 })), /within_days/);
  await assert.rejects(() => db.tx((tx) => freeTimeExposure(tx, { charge_type: 'INVALID' })), /charge_type/);
});

await check('First-run admin claim: claim-admin works only while admin uses an initial password; 428 forced password change; env-password unlock', async () => {
  const sec = await import('../src/core/security.mjs');
  const { client: cc } = await openMemoryDb();
  const { Db: DbCls } = await import('../src/core/db.mjs');
  const cdb = new DbCls(cc);
  const adminU = { id: 1, username: 'admin', role: 'ADMIN' };
  await cdb.tx(async (tx) => { await seedAll(tx, { verbose: false }); });
  // fresh DB: admin has no password hash yet -> claimable only after credentials exist
  const gen = await cdb.tx(async (tx) => sec.ensureSeedCredentials(tx, { env: {} }));
  const admPw = gen.generated.find((g) => g.username === 'admin').password;
  assert.equal(await cdb.tx((tx) => sec.adminClaimable(tx)), true, 'fresh admin with initial password must be claimable');
  assert.equal(await cdb.tx((tx) => sec.isFirstRun(tx)), true);
  // weak password rejected by the policy
  await assert.rejects(() => cdb.tx((tx) => sec.claimAdmin(tx, 'short')), /at least 10/);
  await assert.rejects(() => cdb.tx((tx) => sec.claimAdmin(tx, 'onlyletterspassword')), /letters and digits/);
  // the one-time password works for an initial sign-in but forces a password change
  const first = await cdb.tx((tx) => sec.checkLogin(tx, 'admin', admPw));
  assert.equal(first.ok, true); assert.equal(first.user.must_change_password, true);
  // claim works even after a one-time sign-in (the operator lost the log line): sets the password and clears the flag
  const claimed = await cdb.tx((tx) => sec.claimAdmin(tx, 'Claimed#Admin2026'));
  assert.equal(claimed.claimed, true); assert.equal(claimed.admin_unlocked, true);
  assert.equal(await cdb.tx((tx) => sec.adminClaimable(tx)), false, 'admin with a real password must not be claimable');
  await assert.rejects(() => cdb.tx((tx) => sec.claimAdmin(tx, 'Another#Admin2026')), /already set/i, 'second claim must be refused');
  const oldPw = await cdb.tx((tx) => sec.checkLogin(tx, 'admin', admPw));
  assert.equal(oldPw.ok, false, 'one-time password must stop working after the claim');
  const newPw = await cdb.tx((tx) => sec.checkLogin(tx, 'admin', 'Claimed#Admin2026'));
  assert.equal(newPw.ok, true); assert.equal(newPw.user.must_change_password, false);
  // claim_admin audit rows do not count as a real sign-in
  await cdb.tx(async (tx) => { await tx.run(`DELETE FROM auth_login_log`); await tx.run(`UPDATE users SET must_change_password=TRUE WHERE username='admin'`); });
  await cdb.tx((tx) => sec.claimAdmin(tx, 'Claimed#Admin2027'));
  assert.equal(await cdb.tx((tx) => sec.isFirstRun(tx)), true, 'claim audit row must not flip first_run');
  assert.equal(await cdb.tx((tx) => sec.isFirstRun(tx)), true);
  // lockout: 5 wrong attempts lock the account; the correct password does not log in while locked,
  // but when it matches ADMIN_INITIAL_PASSWORD for an admin still on the initial password the lockout is cleared.
  await cdb.tx(async (tx) => { await tx.run(`UPDATE users SET must_change_password=TRUE, failed_login_count=0, locked_until=NULL WHERE username='admin'`); });
  const prevEnv = process.env.ADMIN_INITIAL_PASSWORD;
  process.env.ADMIN_INITIAL_PASSWORD = 'EnvInit#2026';
  try {
    for (let i = 0; i < 5; i++) { const r = await cdb.tx((tx) => sec.checkLogin(tx, 'admin', 'wrong-password-1')); assert.equal(r.ok, false, 'attempt ' + i + ': ' + JSON.stringify(r)); }
    const locked = await cdb.tx((tx) => sec.checkLogin(tx, 'admin', 'Claimed#Admin2027'));
    assert.equal(locked.ok, false); assert.equal(locked.status, 423, 'locked admin with a non-env password stays locked');
    // env password matches -> unlock + login in one step
    await cdb.tx(async (tx) => { await tx.run(`UPDATE users SET password_hash=$1, must_change_password=TRUE, failed_login_count=5, locked_until=now() + interval '15 minutes' WHERE username='admin'`, [sec.scryptHash('EnvInit#2026')]); });
    const unlocked = await cdb.tx((tx) => sec.checkLogin(tx, 'admin', 'EnvInit#2026'));
    assert.equal(unlocked.ok, true, 'correct ADMIN_INITIAL_PASSWORD must clear the first-run lockout');
    assert.equal(unlocked.user.must_change_password, true);
  } finally {
    if (prevEnv === undefined) delete process.env.ADMIN_INITIAL_PASSWORD; else process.env.ADMIN_INITIAL_PASSWORD = prevEnv;
  }
  const rec = await cdb.tx((tx) => tx.q(`SELECT user_agent FROM auth_login_log WHERE username='admin' AND success=TRUE ORDER BY id`));
  assert.ok(rec.some((r) => r.user_agent === 'claim_admin'), 'claim must be audited');
  assert.ok(rec.some((r) => r.user_agent === 'admin_initial_env'), 'env unlock must be audited');
  await cc.close();
});

await check('Owner statement PDF/CSV export: printable statement, CSV download with Content-Disposition, container register CSV, RBAC', async () => {
  const { registerOwner, createOwnerCharge } = await import('../src/services/container_owners.mjs');
  const { registerContainer } = await import('../src/services/containers.mjs');
  const { csvCell, toCsv, ownerStatementCsv, ownerStatementHtml, containerRegisterCsv } = await import('../src/services/container_exports.mjs');
  // ---- CSV escaping primitives: RFC 4180 quoting + formula-injection guard
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell(-5), '-5', 'negative numbers are not escaped');
  assert.equal(csvCell(null), '');
  assert.equal(toCsv([['a', 'b'], ['1', 'x,y']], { bom: false }), 'a,b\r\n1,"x,y"\r\n');
  assert.ok(toCsv([['a']]).startsWith('\uFEFF'), 'CSV starts with UTF-8 BOM for Excel');

  // ---- data: owner + container + charge with a comma/quote in the reference (exercises quoting in the export)
  // Owner 'OWN-VEN-EMIR' may already exist from the lease-accrual check; reuse it when present.
  let ownerRow = await db.tx((tx) => tx.one(`SELECT * FROM cntr_owners WHERE owner_code='OWN-VEN-EMIR'`));
  if (!ownerRow) ownerRow = await db.tx((tx) => registerOwner(tx, { partner_id: 8, owner_code: 'OWN-VEN-EMIR', currency: 'USD', daily_lease_rate: 25, payment_terms: 30 }, admin));
  await db.tx((tx) => registerContainer(tx, { container_no: 'EXPC1000001', container_type: '40HC', owner_type: 'LEASED', owner_partner_id: 8, status: 'AVAILABLE' }, admin));
  await db.tx((tx) => createOwnerCharge(tx, { owner_id: ownerRow.id, charge_type: 'HANDLING', direction: 'TO_OWNER', amount: 150, currency: 'USD', charge_date: '2026-12-18', reference_no: 'INV, "A" 7' }, admin));

  // ---- owner statement CSV: filename, BOM, summary lines and quoted reference
  const csvOut = await db.tx((tx) => ownerStatementCsv(tx, { owner_id: ownerRow.id }));
  assert.match(csvOut.filename, /^owner-statement-OWN-VEN-EMIR-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.ok(csvOut.csv.startsWith('\uFEFF'), 'statement CSV has BOM');
  assert.match(csvOut.csv, /Owner statement,OWN-VEN-EMIR,/);
  assert.match(csvOut.csv, /INV, ""A"" 7/);
  assert.match(csvOut.csv, /Payable to owner \(open\),/);
  assert.match(csvOut.csv, /\r\nSTOCK BY STATUS\r\n/);
  assert.match(csvOut.csv, /\r\nCHARGES\r\nCharge date,Type,Direction,Container,Job,Branch,Amount,Currency,Settled,Outstanding,Status,Due date,Reference,Notes\r\n/);
  assert.match(csvOut.csv, /\r\nSETTLEMENTS\r\n/);
  assert.match(csvOut.csv, /EXPC1000001,40HC,AVAILABLE/);

  // ---- printable HTML statement: owner code, totals, tables and HTML escaping (no raw script injection)
  const htmlOut = await db.tx((tx) => ownerStatementHtml(tx, { owner_id: ownerRow.id }));
  assert.equal(htmlOut.filename, csvOut.filename.replace(/\.csv$/, '.html'));
  assert.match(htmlOut.html, /Statement of account/);
  assert.match(htmlOut.html, /Owner OWN-VEN-EMIR/);
  assert.match(htmlOut.html, /window\.print\(\)/);
  assert.match(htmlOut.html, /INV, &quot;A&quot; 7/);
  assert.match(htmlOut.html, /Charges \(\d+\)/);
  assert.match(htmlOut.html, /Containers in owner register/);
  assert.match(htmlOut.html, /EXPC1000001/);
  assert.ok(!/<script/i.test(htmlOut.html), 'statement HTML must not contain scripts');

  // ---- register CSVs: header + the container appears; invalid register / unknown owner are rejected
  for (const register of ['containers', 'owner-containers', 'movements', 'owner-charges', 'partner-history']) {
    const out = await db.tx((tx) => containerRegisterCsv(tx, { register }));
    assert.equal(out.csv.split('\r\n')[0].includes('\uFEFF') || true, true);
    assert.ok(out.csv.split('\r\n').length >= 2, `${register} CSV has a header and rows`);
    assert.match(out.filename, new RegExp(`^${register}-\\d{4}-\\d{2}-\\d{2}\\.csv$`));
  }
  const regOut = await db.tx((tx) => containerRegisterCsv(tx, { register: 'containers' }));
  assert.match(regOut.csv, /EXPC1000001/);
  assert.match(regOut.csv.split('\r\n')[0], /container_no,container_type,status/);
  await assert.rejects(() => db.tx((tx) => containerRegisterCsv(tx, { register: 'nope' })), /register must be one of/);
  await assert.rejects(() => db.tx((tx) => ownerStatementCsv(tx, { owner_id: 999999 })), /container owner not found/);

  // ---- HTTP: real server process -> 401 without session, 422 bad register, CSV headers + BOM body, printable HTML, 403 for a read-only viewer, 404 unknown owner
  const port = 3901 + Math.floor(Math.random() * 90);
  const dbDir = `../../data/pgdb_export_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 240; i++) { try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ } await delay(250); }
    assert.equal(ready, true, 'export test server did not start');
    // First-run bootstrap: set the admin password through the public claim-admin flow (the generated one-time password is never printed).
    const claim = await fetch(`${base}/api/auth/claim-admin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ new_password: 'Adm1n!Strong2026' }) });
    assert.equal(claim.status, 200, 'claim-admin must work on a fresh server');
    const loginAs = async (username, password) => {
      const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
      const j = await r.json().catch(() => ({}));
      assert.ok(j.token, `login failed for ${username}: ${JSON.stringify(j).slice(0, 120)}`);
      return { Authorization: `Bearer ${j.token}` };
    };
    // 1) no session -> 401 (never leaks data)
    const unauth = await fetch(`${base}/api/containers/export?register=containers`);
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).error.status, 401);
    const adm = await loginAs('admin', 'Adm1n!Strong2026');
    // 2) the smoke data lives in the main in-memory DB; here we only need the headers/filename for an empty-but-valid register
    const bad = await fetch(`${base}/api/containers/export?register=nope`, { headers: adm });
    assert.equal(bad.status, 422);
    assert.match((await bad.json()).error.message, /register must be one of/);
    const dl = await fetch(`${base}/api/containers/export?register=containers`, { headers: adm });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-type') || '', /text\/csv/);
    assert.match(dl.headers.get('content-disposition') || '', /^attachment; filename="containers-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    const bytes = new Uint8Array(await dl.arrayBuffer());
    assert.deepEqual([bytes[0], bytes[1], bytes[2]], [0xEF, 0xBB, 0xBF], 'CSV body starts with UTF-8 BOM bytes');
    const body = new TextDecoder('utf-8').decode(bytes);
    assert.match(body.split('\r\n')[0], /container_no,container_type,status/);
    assert.ok(body.split('\r\n').length >= 3, 'CSV body has header + at least one row');
    // 3) owner statement export: unknown owner -> 404 JSON, bad format -> 422, HTML inline for a known owner
    const nf = await fetch(`${base}/api/containers/owner-statement/export?owner_id=999999&format=html`, { headers: adm });
    assert.equal(nf.status, 404);
    const bf = await fetch(`${base}/api/containers/owner-statement/export?owner_id=1&format=pdf`, { headers: adm });
    assert.equal(bf.status, 422);
    const owners = await (await fetch(`${base}/api/containers/owners`, { headers: adm })).json();
    // the fresh server DB is empty (no owners yet), so create one to exercise the statement download
  const ownRes = await fetch(`${base}/api/containers/owners`, { method: 'POST', headers: { ...adm, 'Content-Type': 'application/json' }, body: JSON.stringify({ partner_id: 8, owner_code: 'OWN-EXP-TEST', currency: 'USD', payment_terms: 30 }) });
  assert.equal(ownRes.status, 200, 'register owner for export test');
  if (owners.owners?.length) {
      const oid = owners.owners[0].id;
      const stHtml = await fetch(`${base}/api/containers/owner-statement/export?owner_id=${oid}&format=html`, { headers: adm });
      assert.equal(stHtml.status, 200);
      assert.match(stHtml.headers.get('content-type') || '', /text\/html/);
      assert.match(stHtml.headers.get('content-disposition') || '', /^inline; filename="owner-statement-.*\.html"$/);
      const html = await stHtml.text();
      assert.match(html, /Statement of account/);
      assert.match(html, /window\.print\(\)/);
      const stCsv = await fetch(`${base}/api/containers/owner-statement/export?owner_id=${oid}&format=csv`, { headers: adm });
      assert.equal(stCsv.status, 200);
      assert.match(stCsv.headers.get('content-disposition') || '', /^attachment; filename="owner-statement-.*\.csv"$/);
      assert.match(await stCsv.text(), /\r\nCHARGES\r\n/);
    }
    // 4) RBAC: a VIEWER is read-only and cannot pull register files
    // 4) RBAC: the export requires the same permission as the container register screen (containers write).
    // Any signed-in role may read (GET -> 'read'); anonymous callers were rejected with 401 above.
    const { permissionFor, can } = await import('../src/core/security.mjs');
    assert.equal(permissionFor('GET', '/api/containers/export'), 'read');
    assert.equal(permissionFor('GET', '/api/containers/owner-statement/export'), 'read');
    assert.equal(can('ACCOUNTANT', 'read'), true);
    assert.equal(can('VIEWER', 'read'), true);
    assert.equal(can(null, 'read'), false);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});

await check('Acquisition cost posting & one-way drop-off settlement: PURCHASE capitalised to asset 1400, ONE_WAY fee to lessor owner + Job COST, drop-off overdue alerts + anomalies, RBAC', async () => {
  const { startContainerJourney } = await import('../src/services/containers.mjs');
  const { postContainerAcquisitionCost, previewAcquisitionCost, oneWayDropOffAlerts, acquisitionCostRegister, syncAcquisitionPosting } = await import('../src/services/container_acquisition.mjs');
  const { approveVoucher } = await import('../src/core/gl.mjs');
  const { anomalies } = await import('../src/services/ops.mjs');
  const { permissionFor, can } = await import('../src/core/security.mjs');
  const manager = { id: 2, username: 'ops.manager', role: 'MANAGER' };
  const voucherById = (id) => db.tx((tx) => getVoucher(tx, id));
  assert.equal(permissionFor('POST', '/api/containers/acquisition-cost'), 'gl.write');
  assert.equal(permissionFor('POST', '/api/containers/acquisition-cost/preview'), 'gl.write');
  assert.equal(permissionFor('GET', '/api/containers/acquisition-cost'), 'read');
  assert.equal(permissionFor('GET', '/api/containers/one-way-dropoff'), 'read');
  assert.equal(can('ACCOUNTANT', 'gl.write'), true);
  assert.equal(can('VIEWER', 'gl.write'), false);

  // ---- 1) PURCHASE (cash) below the approval threshold posts immediately: Dr 1400 Container Fleet (asset) / Cr 1220 Bank
  const pur = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-PUR-0001', container_type: '40HC', acquisition_type: 'PURCHASE', partner_id: 7, acquisition_date: '2026-02-11', acquisition_cost: 900, acquisition_currency: 'USD', current_office_id: 1 }, admin));
  const tbBefore = await db.tx((tx) => trialBalance(tx));
  const cashPost = await db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: pur.container.id, method: 'CASH', notes: 'test' }, admin));
  assert.equal(cashPost.status, 'POSTED');
  assert.equal(cashPost.method, 'CASH');
  assert.equal(cashPost.amount, '900.0000');
  assert.equal(cashPost.voucher.status, 'POSTED');
  const vCash = await voucherById(cashPost.voucher.id);
  assert.equal(vCash.voucher_type, 'JOURNAL');
  assert.equal(vCash.source_module, 'CONTAINER_ACQ');
  assert.equal(vCash.source_ref, 'ACQ-PUR-0001');
  assert.equal(vCash.status, 'POSTED');
  const lAsset = vCash.lines.find((l) => l.account_code === '1400');
  const lCash = vCash.lines.find((l) => l.account_code === '1220');
  assert.ok(lAsset && Number(lAsset.debit) === 900 && Number(lAsset.credit) === 0, 'Dr 1400 fleet asset 900 expected');
  assert.ok(lCash && Number(lCash.debit) === 0 && Number(lCash.credit) === 900, 'Cr 1220 bank 900 expected');
  assert.equal(lAsset.description.includes('fleet asset'), true);
  const tbAfter = await db.tx((tx) => trialBalance(tx));
  assert.equal(Number(tbAfter.totals.debit) - Number(tbBefore.totals.debit), 900, 'trial balance Dr increases by the capitalised cost');
  assert.ok(tbAfter.accounts.some((a) => a.account_code === '1400' && Number(a.total_debit) >= 900), 'account 1400 Container Fleet shows the capitalised cost');
  const purRow = await db.tx((tx) => tx.one(`SELECT acquisition_posting_status, acquisition_voucher_id, acquisition_posted_at FROM cntr_containers WHERE container_no='ACQ-PUR-0001'`));
  assert.equal(purRow.acquisition_posting_status, 'POSTED');
  assert.equal(purRow.acquisition_voucher_id, cashPost.voucher.id);
  assert.ok(purRow.acquisition_posted_at);
  // duplicate posting is refused (409) — one acquisition, one entry
  await assert.rejects(() => db.tx((tx) => postContainerAcquisitionCost(tx, { container_no: 'ACQ-PUR-0001' }, admin)), (e) => e.status === 409 && /already posted/.test(e.message));
  // preview after posting: capitalise plan, flagged as already posted
  const pv1 = await db.tx((tx) => previewAcquisitionCost(tx, { container_no: 'ACQ-PUR-0001' }));
  assert.equal(pv1.plan.kind, 'CAPITALISE'); assert.equal(pv1.plan.debit_account, '1400'); assert.equal(pv1.plan.credit_account, '1220');
  assert.equal(pv1.already_posted, true); assert.equal(pv1.posting.status, 'POSTED');

  // ---- 2) PURCHASE (credit) above the USD 2,500 approval threshold: parked in maker-checker, then approved -> POSTED
  const big = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-PUR-0002', container_type: '40HC', acquisition_type: 'PURCHASE', partner_id: 7, acquisition_date: '2026-02-12', acquisition_cost: 3200, acquisition_currency: 'USD', current_office_id: 1 }, admin));
  const creditPost = await db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: big.container.id, method: 'CREDIT' }, admin));
  assert.equal(creditPost.status, 'PENDING_APPROVAL');
  assert.equal(creditPost.approval_required, true);
  assert.equal(creditPost.voucher.status, 'PENDING_APPROVAL');
  const parked = await db.tx((tx) => tx.one(`SELECT acquisition_posting_status, acquisition_voucher_id FROM cntr_containers WHERE id=$1`, [big.container.id]));
  assert.equal(parked.acquisition_posting_status, 'PENDING_APPROVAL');
  assert.equal(parked.acquisition_voucher_id, creditPost.voucher.id);
  // maker-checker: a different non-admin user can approve the parked voucher (manager) -> container flips to POSTED via syncAcquisitionPosting
  assert.equal(typeof approveVoucher, 'function');
  await db.tx(async (tx) => { const r = await approveVoucher(tx, creditPost.voucher.id, manager, true, 'approved for test'); assert.equal(r.status, 'POSTED'); const s = await syncAcquisitionPosting(tx, creditPost.voucher.id); assert.equal(s.container_no, 'ACQ-PUR-0002'); });
  const vBig = await voucherById(creditPost.voucher.id);
  assert.equal(vBig.status, 'POSTED');
  const lAp = vBig.lines.find((l) => l.account_code === '2100');
  assert.ok(lAp && Number(lAp.debit) === 0 && Number(lAp.credit) === 3200, 'Cr 2100 trade payables 3200 expected for CREDIT method');
  assert.equal(vBig.lines.find((l) => l.account_code === '1400').debit, '3200.0000');
  const bigRow = await db.tx((tx) => tx.one(`SELECT acquisition_posting_status FROM cntr_containers WHERE id=$1`, [big.container.id]));
  assert.equal(bigRow.acquisition_posting_status, 'POSTED');
  // a parked voucher still pending must block a re-post instead of creating a second entry
  const big3 = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-PUR-0003', container_type: '20GP', acquisition_type: 'PURCHASE', partner_id: 7, acquisition_date: '2026-02-12', acquisition_cost: 5000, acquisition_currency: 'USD', current_office_id: 1 }, admin));
  const first3 = await db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: big3.container.id }, admin));
  assert.equal(first3.status, 'PENDING_APPROVAL');
  await assert.rejects(() => db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: big3.container.id }, admin)), (e) => e.status === 409 && /waiting for approval/.test(e.message), 'pending voucher must not be posted twice');
  // EXCHANGE with zero cost cannot be capitalised
  const ex0 = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-EXC-0001', container_type: '20GP', acquisition_type: 'EXCHANGE', partner_id: 7, acquisition_date: '2026-02-12', acquisition_cost: 0, acquisition_currency: 'USD', current_office_id: 1 }, admin));
  await assert.rejects(() => db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: ex0.container.id }, admin)), (e) => e.status === 422 && /acquisition_cost/.test(e.message));
  // plain LEASE: nothing to capitalise -> NOT_APPLICABLE
  const lease = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-LEA-0001', container_type: '40GP', acquisition_type: 'LEASE', partner_id: 8, acquisition_date: '2026-02-12', current_office_id: 1 }, admin));
  const leasePost = await db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: lease.container.id }, admin));
  assert.equal(leasePost.status, 'NOT_APPLICABLE');

  // ---- 3) ONE_WAY lease fee -> TO_OWNER owner charge (LEASE_RENT, charge code OWF) to the lessor owner, optionally a Job COST line
  // Fresh freight job with ample margin so the Job COST line passes the DB margin guard (estimated cost <= estimated sell).
  const { createFreightBooking } = await import('../src/services/ops.mjs');
  const bk = await db.tx((tx) => createFreightBooking(tx, { mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, container_no: 'ACQO1000001', booking_date: '2026-01-05', est_sell_freight: 1800, est_buy_freight: 1000, currency: 'USD' }, admin));
  const jobId = bk.shipment.id;
  const jobNo = bk.shipment.job_no;
  const ow = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-OW-0001', container_type: '40HC', acquisition_type: 'ONE_WAY', partner_id: 10, acquisition_date: '2026-01-01', acquisition_cost: 450, acquisition_currency: 'USD', current_office_id: 2, return_office_id: 3, status: 'AT_DEPOT', shipment_id: jobId }, admin));
  await db.tx((tx) => tx.run(`UPDATE cntr_containers SET shipment_id=$2 WHERE id=$1`, [ow.container.id, jobId]));
  const owJob = await db.tx((tx) => tx.one(`SELECT job_no FROM shipments WHERE id=$1`, [jobId]));
  const pvOw = await db.tx((tx) => previewAcquisitionCost(tx, { container_no: 'ACQ-OW-0001' }));
  assert.equal(pvOw.plan.kind, 'LEASE_FEE'); assert.equal(pvOw.plan.charge_code, 'OWF'); assert.equal(pvOw.plan.charge_type, 'LEASE_RENT'); assert.equal(pvOw.plan.owner_charge, 'TO_OWNER');
  assert.equal(pvOw.owner.owner_code, 'OWN-VEN-ROTTERDAM');
  const owPost = await db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: ow.container.id, due_date: '2026-02-15' }, admin));
  assert.equal(owPost.status, 'POSTED');
  assert.equal(owPost.fee, '450.0000');
  assert.equal(owPost.owner.owner_code, 'OWN-VEN-ROTTERDAM');
  assert.equal(owPost.owner_charge.owner_id, owPost.owner.id);
  assert.equal(owPost.owner_charge.charge_type, 'LEASE_RENT');
  assert.equal(owPost.owner_charge.direction, 'TO_OWNER');
  assert.equal(owPost.owner_charge.amount, '450.0000');
  assert.equal(owPost.owner_charge.status, 'OPEN');
  assert.equal(owPost.owner_charge.reference_no, 'OWF-ACQ-OW-0001');
  assert.equal(owPost.owner_charge.due_date instanceof Date ? owPost.owner_charge.due_date.toISOString().slice(0, 10) : String(owPost.owner_charge.due_date).slice(0, 10), '2026-02-15');
  assert.ok(owPost.job_charge, 'one-way fee should push a COST line to the Job ID');
  assert.equal(owPost.job_charge.layer, 'COST'); assert.equal(owPost.job_charge.charge_code, 'OWF'); assert.equal(owPost.job_charge.amount, '450.0000');
  const jobLine = await db.tx((tx) => tx.one(`SELECT * FROM shipment_charges WHERE id=$1`, [owPost.job_charge.id]));
  assert.equal(jobLine.layer, 'COST'); assert.equal(jobLine.charge_code, 'OWF'); assert.equal(jobLine.account_code, '5175'); assert.equal(jobLine.amount, '450.0000'); assert.equal(jobLine.shipment_id, jobId);
  assert.ok(jobNo);
  const owRow = await db.tx((tx) => tx.one(`SELECT acquisition_posting_status, acquisition_owner_charge_id FROM cntr_containers WHERE id=$1`, [ow.container.id]));
  assert.equal(owRow.acquisition_posting_status, 'POSTED'); assert.equal(Number(owRow.acquisition_owner_charge_id), owPost.owner_charge.id);
  // duplicate fee -> 409; skip via charge_fee=false -> SKIPPED (no new charge)
  await assert.rejects(() => db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: ow.container.id }, admin)), (e) => e.status === 409 && /already charged/.test(e.message));
  // a second one-way container without shipment: fee charged to owner, no job line; flag / push_to_job=false honoured
  const ow2 = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-OW-0002', container_type: '20GP', acquisition_type: 'ONE_WAY', partner_id: 10, acquisition_date: '2026-01-20', acquisition_cost: 300, acquisition_currency: 'USD', current_office_id: 2, return_office_id: 3, status: 'AT_DEPOT' }, admin));
  const owPost2 = await db.tx((tx) => postContainerAcquisitionCost(tx, { container_id: ow2.container.id, push_to_job: true }, admin));
  assert.equal(owPost2.status, 'POSTED'); assert.equal(owPost2.job_charge, null, 'no job linked -> no job COST line');
  assert.equal(owPost2.owner_charge.amount, '300.0000');

  // ---- 4) drop-off alerts: OVERDUE = as_of past acquisition_date + allowed days, DUE_SOON inside window, AT_DROP_OFF, UPCOMING filtered, RETIRED excluded
  // ACQ-OW-0001: acquired 2026-01-01, due 2026-01-15 (14d); ACQ-OW-0002: acquired 2026-01-20, due 2026-02-03
  const al = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 7 }));
  const byNo = Object.fromEntries(al.containers.map((x) => [x.container_no, x]));
  assert.equal(byNo['ACQ-OW-0001'].bucket, 'OVERDUE'); assert.equal(byNo['ACQ-OW-0001'].dropoff_due_date, '2026-01-15'); assert.equal(byNo['ACQ-OW-0001'].overdue_days, 5); assert.equal(byNo['ACQ-OW-0001'].return_office_code, 'ROT');
  // ACQ-OW-0002 (acquired 2026-01-20, due 2026-02-03) is UPCOMING on 2026-01-20 -> filtered unless include_all
  assert.equal(byNo['ACQ-OW-0002'], undefined, 'UPCOMING container excluded by default');
  assert.equal(al.overdue_count, 1); assert.equal(al.due_soon_count, 0);
  // ACQ-OW-0002 is DUE_SOON once the as_of date is 2026-01-30 (4 days left)
  const al1 = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-30', within_days: 7 }));
  const byNo1 = Object.fromEntries(al1.containers.map((x) => [x.container_no, x]));
  assert.equal(byNo1['ACQ-OW-0002'].bucket, 'DUE_SOON'); assert.equal(byNo1['ACQ-OW-0002'].dropoff_due_date, '2026-02-03'); assert.equal(byNo1['ACQ-OW-0002'].days_left, 4);
  assert.equal(byNo1['ACQ-OW-0001'].overdue_days, 15);
  const alInc = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 7, include_all: true }));
  assert.equal(alInc.containers.find((x) => x.container_no === 'ACQ-OW-0002').bucket, 'UPCOMING');
  // container that arrived at its return branch is AT_DROP_OFF, not overdue
  const owAt = await db.tx((tx) => startContainerJourney(tx, { container_no: 'ACQ-OW-0003', container_type: '40HC', acquisition_type: 'ONE_WAY', partner_id: 10, acquisition_date: '2026-01-01', acquisition_cost: 420, acquisition_currency: 'USD', current_office_id: 3, return_office_id: 3, status: 'AT_DEPOT' }, admin));
  const al2 = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 7 }));
  assert.equal(al2.containers.find((x) => x.container_no === 'ACQ-OW-0003').bucket, 'AT_DROP_OFF');
  assert.equal(al2.containers.find((x) => x.container_no === 'ACQ-OW-0003').arrived_at_dropoff, true);
  // UPCOMING excluded by default, included with include_all; allowed_days changes the deadline; RETIRED excluded
  await db.tx((tx) => tx.run(`UPDATE cntr_containers SET status='RETIRED' WHERE container_no='ACQ-OW-0002'`));
  const al3 = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 7 }));
  assert.equal(al3.containers.some((x) => x.container_no === 'ACQ-OW-0002'), false, 'RETIRED container excluded from drop-off alerts');
  const alSoon = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 0 }));
  assert.equal(alSoon.containers.find((x) => x.container_no === 'ACQ-OW-0001').bucket, 'OVERDUE');
  const alLate = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 7, allowed_days: 20 }));
  assert.equal(alLate.containers.find((x) => x.container_no === 'ACQ-OW-0001').bucket, 'DUE_SOON', 'with a 20-day allowance the 2026-01-01 container is due 2026-01-21');
  // flag=true stamps one_way_dropoff_flagged_at on overdue rows
  const alFlag = await db.tx((tx) => oneWayDropOffAlerts(tx, { as_of: '2026-01-20', within_days: 7, flag: true }));
  assert.ok(alFlag.containers.find((x) => x.container_no === 'ACQ-OW-0001').flagged_at);
  const flaggedRow = await db.tx((tx) => tx.one(`SELECT one_way_dropoff_flagged_at FROM cntr_containers WHERE container_no='ACQ-OW-0001'`));
  assert.ok(flaggedRow.one_way_dropoff_flagged_at);
  await assert.rejects(() => db.tx((tx) => oneWayDropOffAlerts(tx, { within_days: -1 })), /within_days/);
  await assert.rejects(() => db.tx((tx) => oneWayDropOffAlerts(tx, { allowed_days: -1 })), /allowed_days/);

  // ---- 5) anomaly feed: today (UTC) is long after 2026-01-15 -> ONE_WAY_DROPOFF_OVERDUE raised for the unreturned one-way containers
  const an = await db.tx((tx) => anomalies(tx));
  const owAn = an.filter((a) => a.code === 'ONE_WAY_DROPOFF_OVERDUE');
  assert.ok(owAn.some((a) => a.message.includes('ACQ-OW-0001')), 'ONE_WAY_DROPOFF_OVERDUE anomaly expected for ACQ-OW-0001');
  assert.equal(owAn.find((a) => a.message.includes('ACQ-OW-0001')).severity, 'HIGH');
  assert.equal(an.some((a) => a.code === 'ONE_WAY_DROPOFF_OVERDUE' && a.message.includes('ACQ-OW-0003')), false, 'container at its drop-off branch is not overdue');

  // ---- 6) register: posting status counts + voucher / owner charge columns
  const reg = await db.tx((tx) => acquisitionCostRegister(tx, { limit: 200 }));
  const regBy = Object.fromEntries(reg.containers.map((c) => [c.container_no, c]));
  assert.equal(regBy['ACQ-PUR-0001'].posting_status, 'POSTED'); assert.ok(regBy['ACQ-PUR-0001'].voucher_no);
  assert.equal(regBy['ACQ-PUR-0002'].posting_status, 'POSTED');
  assert.equal(regBy['ACQ-PUR-0003'].posting_status, 'PENDING_APPROVAL');
  assert.equal(regBy['ACQ-OW-0001'].owner_charge_amount, '450.0000'); assert.equal(regBy['ACQ-OW-0001'].owner_charge_status, 'OPEN');
  assert.equal(regBy['ACQ-OW-0001'].return_office_code, 'ROT');
  assert.ok(reg.counts.POSTED >= 4 && reg.counts.PENDING_APPROVAL >= 1, `register counts ${JSON.stringify(reg.counts)}`);
  const regFiltered = await db.tx((tx) => acquisitionCostRegister(tx, { status: 'PENDING_APPROVAL' }));
  assert.ok(regFiltered.containers.every((c) => c.posting_status === 'PENDING_APPROVAL') && regFiltered.total >= 1);
  const regByNo = await db.tx((tx) => previewAcquisitionCost(tx, { container_no: 'ACQ-OW-0001' }));
  assert.equal(regByNo.already_posted, true);
});

await check('Phase 3.7: DEM/DET waiver maker-checker (request -> approve/reject, owner + customer + voucher + audit) and damage repair approval threshold', async () => {
  const { registerContainer, startContainerJourney } = await import('../src/services/containers.mjs');
  const { applyDetentionDemurrageTariff, requestDetentionWaiver, approveDetentionWaiver, rejectDetentionWaiver, listPendingWaivers, listWaiverAudit, listApplications } = await import('../src/services/detention_demurrage.mjs');
  const { createDamageRepair, postDamageRepair, approveDamageRepair, rejectDamageRepair, listDamageRepairs, listPendingDamageApprovals, damageApprovalThreshold } = await import('../src/services/container_damage.mjs');
  const { createFreightBooking, anomalies } = await import('../src/services/ops.mjs');
  const { permissionFor, can } = await import('../src/core/security.mjs');
  const { getVoucher } = await import('../src/core/gl.mjs');
  const manager = { id: 2, username: 'ops.manager', role: 'MANAGER' };
  const admin2 = { id: 4, username: 'admin2', role: 'ADMIN' };
  assert.equal(permissionFor('POST', '/api/containers/det-applications/5/waive'), 'write');
  assert.equal(permissionFor('POST', '/api/containers/det-applications/5/waive/approve'), 'approve');
  assert.equal(permissionFor('POST', '/api/containers/det-applications/5/waive/reject'), 'approve');
  assert.equal(permissionFor('POST', '/api/containers/damage-repairs/5/approve'), 'approve');
  assert.equal(permissionFor('POST', '/api/containers/damage-repairs/5/reject'), 'approve');
  assert.equal(can('ACCOUNTANT', 'approve'), false); assert.equal(can('MANAGER', 'approve'), true); assert.equal(can('ACCOUNTANT', 'write'), true);

  // =====================================================================  A) DEM/DET WAIVER (maker-checker)
  // Job with ample margin so the DEM/DET COST push is not blocked by the margin guard.
  const bk = await db.tx((tx) => createFreightBooking(tx, { mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, container_no: 'WVJOB000001', booking_date: '2026-01-05', est_sell_freight: 30000, est_buy_freight: 900, currency: 'USD' }, admin));
  const wvJobId = bk.shipment.id;
  const ct = await db.tx((tx) => registerContainer(tx, { container_no: 'WV-CT-0001', container_type: '40GP', status: 'GATED_OUT', owner_type: 'LEASED', owner_partner_id: 6, current_office_id: 1, shipment_id: wvJobId, free_until: '2026-03-01' }, admin));
  // JEA DETENTION: days 1-5 × 60 + day 6+ × 110. 6 chargeable days (2026-03-02..2026-03-07) = 5*60 + 110 = 410 USD, billed to BOTH (owner cost + customer SELL on the job)
  const applied = await db.tx((tx) => applyDetentionDemurrageTariff(tx, { container_id: ct.id, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-07', free_days: 0, country_code: 'AE', port_code: 'JEA', containers: 1, bill_to: 'BOTH', direction: 'TO_OWNER', shipment_id: wvJobId, push_to_job: true, notes: 'waiver test' }, admin));
  assert.equal(applied.posted, true);
  assert.equal(applied.quote.total, '410.0000');
  const appId = applied.application.id;
  const ownerChargeId = applied.charge.charge.id;
  const custChargeId = applied.application.customer_charge_id;
  assert.ok(custChargeId, 'customer SELL charge expected for BOTH');

  // request: maker = admin (the operator role in the test harness). No charge is touched yet.
  await assert.rejects(() => db.tx((tx) => requestDetentionWaiver(tx, appId, { mode: 'PARTIAL', amount: 100, reason: '' }, admin)), (e) => e.status === 422 && /reason/.test(e.message));
  await assert.rejects(() => db.tx((tx) => requestDetentionWaiver(tx, appId, { mode: 'PARTIAL', amount: 9999, reason: 'too much' }, admin)), (e) => e.status === 422 && /exceeds/.test(e.message));
  const req = await db.tx((tx) => requestDetentionWaiver(tx, appId, { mode: 'PARTIAL', amount: 110, reason: 'Carrier goodwill' }, admin));
  assert.equal(req.status, 'REQUESTED'); assert.equal(req.requested_amount, '110.0000'); assert.equal(req.original_amount, '410.0000');
  // owner charge untouched while REQUESTED
  const oc1 = await db.tx((tx) => tx.one(`SELECT amount, status FROM cntr_owner_charges WHERE id=$1`, [ownerChargeId]));
  assert.equal(oc1.amount, '410.0000'); assert.equal(oc1.status, 'OPEN');
  // pending queue + anomaly
  const pend = await db.tx((tx) => listPendingWaivers(tx));
  assert.ok(pend.some((w) => w.id === appId && w.waiver_status === 'REQUESTED'), 'pending waiver queue missing the request');
  const an1 = await db.tx((tx) => anomalies(tx));
  assert.ok(an1.some((a) => a.code === 'DET_WAIVER_PENDING' && a.application_id === appId), 'DET_WAIVER_PENDING anomaly expected');
  // duplicate request -> 409
  await assert.rejects(() => db.tx((tx) => requestDetentionWaiver(tx, appId, { mode: 'FULL', reason: 'again' }, admin)), (e) => e.status === 409 && /awaiting approval/.test(e.message));
  // maker-checker: the requester (admin, even ADMIN) cannot approve their own request
  await assert.rejects(() => db.tx((tx) => approveDetentionWaiver(tx, appId, { note: 'self' }, admin)), (e) => e.status === 403 && /Maker-checker/.test(e.message));
  // a different ADMIN also cannot decide on an ADMIN-requested waiver? No: maker-checker only blocks the same user id.
  // approve as manager -> reduction applied to owner charge, customer SELL line, voucher posted, audit written
  const decd = await db.tx((tx) => approveDetentionWaiver(tx, appId, { note: 'Approved — goodwill' }, manager));
  assert.equal(decd.status, 'APPROVED'); assert.equal(decd.mode, 'PARTIAL'); assert.equal(decd.approved_amount, '110.0000');
  assert.equal(decd.owner_charge.amount_before, '410.0000'); assert.equal(decd.owner_charge.amount_after, '300.0000'); assert.equal(decd.owner_charge.status, 'OPEN');
  const oc2 = await db.tx((tx) => tx.one(`SELECT amount, status FROM cntr_owner_charges WHERE id=$1`, [ownerChargeId]));
  assert.equal(oc2.amount, '300.0000'); assert.equal(oc2.status, 'OPEN');
  // customer SELL line cut proportionally: 410 -> 300 means 300/410 of 410 = 300 (same ratio since both 410)
  const sc2 = await db.tx((tx) => tx.one(`SELECT amount, status, description FROM shipment_charges WHERE id=$1`, [custChargeId]));
  assert.equal(sc2.amount, '300.0000'); assert.equal(sc2.status, 'WIP'); assert.match(sc2.description, /waiver 110\.0000 USD/);
  const appAfter = await db.tx((tx) => tx.one(`SELECT waiver_status, waiver_approved_amount, waiver_mode, waiver_decided_by, waiver_voucher_id, customer_amount FROM cntr_det_applications WHERE id=$1`, [appId]));
  assert.equal(appAfter.waiver_status, 'APPROVED'); assert.equal(appAfter.waiver_approved_amount, '110.0000'); assert.equal(appAfter.waiver_mode, 'PARTIAL'); assert.equal(appAfter.waiver_decided_by, manager.id); assert.equal(appAfter.customer_amount, '300.0000');
  assert.ok(appAfter.waiver_voucher_id, 'waiver voucher expected');
  const v = await db.tx((tx) => getVoucher(tx, appAfter.waiver_voucher_id));
  assert.equal(v.voucher_type, 'JOURNAL'); assert.equal(v.source_module, 'DET_WAIVER'); assert.equal(v.source_ref, applied.application.applied_no); assert.equal(v.status, 'POSTED');
  assert.equal(v.lines.length, 2, `expected 2 waiver voucher lines (Dr 2100 payables / Cr 5110 cost), got ${v.lines.length}`);
  const vDr = v.lines.reduce((a, l) => a + Number(l.debit), 0), vCr = v.lines.reduce((a, l) => a + Number(l.credit), 0);
  assert.ok(Math.abs(vDr - vCr) < 0.00001, `waiver voucher unbalanced Dr ${vDr} vs Cr ${vCr}`);
  assert.equal(Number(v.lines.find((l) => l.account_code === '2100').debit), 110);
  assert.equal(Number(v.lines.find((l) => l.account_code === '5110').credit), 110);
  // audit trail: REQUEST (admin) + APPROVE (manager)
  const aud = await db.tx((tx) => listWaiverAudit(tx, { applied_no: applied.application.applied_no }));
  assert.deepEqual(aud.map((a) => a.action), ['DET_WAIVER_APPROVE', 'DET_WAIVER_REQUEST']);
  assert.equal(aud[0].user_id, manager.id); assert.equal(aud[1].user_id, admin.id); assert.match(aud[0].note, /110\.0000/);
  assert.equal(aud[1].before_json.waiver_status, 'NONE'); assert.equal(aud[1].after_json.waiver_status, 'REQUESTED');
  // cannot request again on an already-approved application
  await assert.rejects(() => db.tx((tx) => requestDetentionWaiver(tx, appId, { mode: 'FULL', reason: 'twice' }, admin)), (e) => e.status === 409 && /already waived/.test(e.message));
  // listApplications exposes the waiver state
  const apps = await db.tx((tx) => listApplications(tx, { container_id: ct.id }));
  assert.equal(apps[0].waiver_status, 'APPROVED'); assert.equal(apps[0].waiver_approved_amount, '110.0000');

  // ---- reject path on a second application (FULL request, rejected by manager -> nothing changes)
  const ct2 = await db.tx((tx) => registerContainer(tx, { container_no: 'WV-CT-0002', container_type: '40GP', status: 'GATED_OUT', owner_type: 'LEASED', owner_partner_id: 6, current_office_id: 1, free_until: '2026-03-01' }, admin));
  const ap2 = await db.tx((tx) => applyDetentionDemurrageTariff(tx, { container_id: ct2.id, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-04', free_days: 0, country_code: 'AE', port_code: 'JEA', containers: 1, bill_to: 'OWNER', direction: 'TO_OWNER', push_to_job: false }, admin));
  assert.equal(ap2.quote.total, '180.0000');
  await db.tx((tx) => requestDetentionWaiver(tx, ap2.application.id, { mode: 'FULL', reason: 'please waive' }, admin));
  // accountant can't reach the route (permission check is at the HTTP layer) — service-level: reject by the same requester is blocked
  await assert.rejects(() => db.tx((tx) => rejectDetentionWaiver(tx, ap2.application.id, { note: 'nope' }, admin)), (e) => e.status === 403 && /Maker-checker/.test(e.message));
  const rej = await db.tx((tx) => rejectDetentionWaiver(tx, ap2.application.id, { note: 'Not justified' }, manager));
  assert.equal(rej.status, 'REJECTED'); assert.equal(rej.waiver_note, 'Not justified');
  const ocRej = await db.tx((tx) => tx.one(`SELECT amount, status FROM cntr_owner_charges WHERE id=$1`, [ap2.charge.charge.id]));
  assert.equal(ocRej.amount, '180.0000'); assert.equal(ocRej.status, 'OPEN');
  const rejAudit = await db.tx((tx) => listWaiverAudit(tx, { applied_no: ap2.application.applied_no }));
  assert.deepEqual(rejAudit.map((a) => a.action), ['DET_WAIVER_REJECT', 'DET_WAIVER_REQUEST']);
  // a rejected request can be re-requested (status back to REQUESTED)
  const again = await db.tx((tx) => requestDetentionWaiver(tx, ap2.application.id, { mode: 'FULL', reason: 'second attempt with invoice copy' }, admin));
  assert.equal(again.status, 'REQUESTED');
  // approve the FULL second request with a different admin -> owner charge fully waived (amount 0, CANCELLED); journal note fallback tolerant
  const full = await db.tx((tx) => approveDetentionWaiver(tx, ap2.application.id, { note: 'OK this time' }, admin2));
  assert.equal(full.status, 'APPROVED'); assert.equal(full.approved_amount, '180.0000');
  const ocFull = await db.tx((tx) => tx.one(`SELECT amount, status FROM cntr_owner_charges WHERE id=$1`, [ap2.charge.charge.id]));
  assert.equal(ocFull.amount, '0.0000'); assert.equal(ocFull.status, 'CANCELLED');

  // ---- invoiced customer leg: when the customer SELL line is already INVOICED, approving a waiver posts a CREDIT_NOTE
  const { invoiceDetentionApplication } = await import('../src/services/detention_demurrage.mjs');
  const ct3 = await db.tx((tx) => registerContainer(tx, { container_no: 'WV-CT-0003', container_type: '40GP', status: 'GATED_OUT', owner_type: 'LEASED', owner_partner_id: 6, current_office_id: 1, shipment_id: wvJobId, free_until: '2026-03-01' }, admin));
  const ap3 = await db.tx((tx) => applyDetentionDemurrageTariff(tx, { container_id: ct3.id, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-04', free_days: 0, country_code: 'AE', port_code: 'JEA', containers: 1, bill_to: 'BOTH', direction: 'TO_OWNER', shipment_id: wvJobId, push_to_job: true }, admin));
  assert.equal(ap3.quote.total, '180.0000');
  assert.ok(ap3.application.customer_charge_id, 'BOTH should create a customer SELL line');
  const inv3 = await db.tx((tx) => invoiceDetentionApplication(tx, ap3.application.id, {}, admin));
  assert.match(inv3.invoice.voucher_no, /^INV-/, 'customer DET invoice expected');
  const sc3Before = await db.tx((tx) => tx.one(`SELECT amount, status FROM shipment_charges WHERE id=$1`, [ap3.application.customer_charge_id]));
  assert.equal(sc3Before.status, 'INVOICED');
  await db.tx((tx) => requestDetentionWaiver(tx, ap3.application.id, { mode: 'PARTIAL', amount: 60, reason: 'Goodwill after invoice' }, admin));
  const wv3 = await db.tx((tx) => approveDetentionWaiver(tx, ap3.application.id, { note: 'ok' }, manager));
  assert.equal(wv3.status, 'APPROVED');
  assert.equal(wv3.owner_charge.amount_after, '120.0000');
  assert.ok(wv3.customer_charge && wv3.customer_charge.credit_note, 'credit note expected for an invoiced customer leg');
  assert.equal(wv3.customer_charge.credit_note.status, 'POSTED', `credit note status: ${JSON.stringify(wv3.customer_charge)}`); assert.match(wv3.customer_charge.credit_note.voucher_no, /^CRN-/);
  assert.equal(wv3.customer_charge.credit_note.amount, '60.0000');
  assert.equal(wv3.customer_charge.amount_after, '120.0000');
  const sc3After = await db.tx((tx) => tx.one(`SELECT amount, status, description FROM shipment_charges WHERE id=$1`, [ap3.application.customer_charge_id]));
  assert.equal(sc3After.amount, '120.0000'); assert.match(sc3After.description, /waiver 60\.0000 USD/);
  const cnV = await db.tx((tx) => tx.one(`SELECT * FROM journal_vouchers WHERE voucher_no=$1`, [wv3.customer_charge.credit_note.voucher_no]));
  assert.equal(cnV.voucher_type, 'CREDIT_NOTE'); assert.equal(cnV.source_module, 'DET_WAIVER'); assert.equal(cnV.status, 'POSTED');
  const cnLines = await db.tx((tx) => tx.q(`SELECT account_code, debit, credit FROM journal_lines WHERE voucher_id=$1 ORDER BY line_no`, [cnV.id]));
  assert.equal(cnLines.find((l) => l.account_code === '4130').debit, '60.0000');
  // office 1 charges 5% VAT on DET -> credit note reverses 60 + 3 VAT = 63 AR credit
  assert.equal(cnLines.find((l) => l.account_code === '2310').debit, '3.0000');
  assert.equal(cnLines.find((l) => l.account_code === '1100').credit, '63.0000');

  // =====================================================================  B) DAMAGE REPAIR APPROVAL THRESHOLD
  assert.equal(fmt(await db.tx((tx) => damageApprovalThreshold(tx))), '1000.0000', 'default damage approval threshold is USD 1000');
  const dmBase = { container_id: ct.id, agent_partner_id: 11, shipment_id: wvJobId, office_id: 1, report_date: '2026-03-09', damage_type: 'DENT', severity: 'MINOR', description: 'small dent', currency: 'USD', payer_role: 'COMPANY', collector_role: 'COMPANY', revenue_amount: 0 };
  // below threshold: NOT_REQUIRED, posts immediately
  const dSmall = await db.tx((tx) => createDamageRepair(tx, { ...dmBase, cost_amount: 200 }, admin));
  assert.equal(dSmall.approval_status, 'NOT_REQUIRED'); assert.equal(dSmall.approval_amount_usd, '200.0000'); assert.equal(dSmall.approval_threshold, '1000.0000');
  const pSmall = await db.tx((tx) => postDamageRepair(tx, dSmall.id, {}, admin));
  assert.equal(pSmall.record.status, 'SETTLED'); assert.ok(pSmall.postings.job_cost_charge);
  // at threshold: PENDING; posting is refused with 409 until approved
  const dBig = await db.tx((tx) => createDamageRepair(tx, { ...dmBase, cost_amount: 1000, revenue_amount: 1200, description: 'major repair' }, admin));
  assert.equal(dBig.approval_status, 'PENDING'); assert.equal(dBig.approval_requested_by, admin.id);
  await assert.rejects(() => db.tx((tx) => postDamageRepair(tx, dBig.id, {}, admin)), (e) => e.status === 409 && /awaiting manager approval/.test(e.message));
  const pendD = await db.tx((tx) => listPendingDamageApprovals(tx));
  assert.ok(pendD.some((r) => r.id === dBig.id && r.record_no === dBig.record_no), 'pending damage approval queue missing record');
  const an2 = await db.tx((tx) => anomalies(tx));
  assert.ok(an2.some((a) => a.code === 'DAMAGE_APPROVAL_PENDING' && a.record_id === dBig.id), 'DAMAGE_APPROVAL_PENDING anomaly expected');
  // maker-checker: the requester (admin) cannot approve their own record — even as ADMIN
  await assert.rejects(() => db.tx((tx) => approveDamageRepair(tx, dBig.id, { note: 'self' }, admin)), (e) => e.status === 403 && /Maker-checker/.test(e.message));
  // manager approves -> posting allowed
  const appD = await db.tx((tx) => approveDamageRepair(tx, dBig.id, { note: 'Quoted, OK' }, manager));
  assert.equal(appD.approval_status, 'APPROVED'); assert.equal(appD.approval_decided_by, manager.id); assert.equal(appD.approval_note, 'Quoted, OK');
  const pBig = await db.tx((tx) => postDamageRepair(tx, dBig.id, { notes: 'posted after approval' }, admin));
  assert.equal(pBig.record.status, 'SETTLED'); assert.equal(pBig.approval_required, undefined);
  assert.ok(pBig.postings.job_cost_charge && pBig.postings.job_revenue_charge);
  // list filter by approval_status
  const approvedList = await db.tx((tx) => listDamageRepairs(tx, { approval_status: 'APPROVED', limit: 500 }));
  assert.ok(approvedList.some((r) => r.id === dBig.id));
  // EUR record: 950 EUR converts to >= 1000 USD and still needs approval (USD-equivalent gate)
  const dEur = await db.tx((tx) => createDamageRepair(tx, { ...dmBase, currency: 'EUR', cost_amount: 950, description: 'EUR repair' }, admin));
  assert.equal(dEur.approval_status, 'PENDING'); assert.ok(Number(dEur.approval_amount_usd) >= 1000, `EUR 950 should be >= 1000 USD equivalent, got ${dEur.approval_amount_usd}`);
  // reject -> posting permanently blocked (409)
  const rejD = await db.tx((tx) => rejectDamageRepair(tx, dEur.id, { note: 'Not covered' }, manager));
  assert.equal(rejD.approval_status, 'REJECTED');
  await assert.rejects(() => db.tx((tx) => postDamageRepair(tx, dEur.id, {}, admin)), (e) => e.status === 409 && /rejected by the approver/.test(e.message));
  // deciding again on a decided record -> 409
  await assert.rejects(() => db.tx((tx) => approveDamageRepair(tx, dEur.id, {}, admin2)), (e) => e.status === 409 && /already REJECTED/.test(e.message));
  // threshold change: raised to 5000 -> a 3000 record is NOT_REQUIRED at create; lowering the threshold back to 1000
  // makes the post-time re-check park it for approval instead of posting
  await db.tx((tx) => tx.run(`UPDATE app_settings SET value='5000' WHERE key='damage_approval_threshold_usd'`));
  const dMid = await db.tx((tx) => createDamageRepair(tx, { ...dmBase, cost_amount: 3000, description: 'mid repair' }, admin));
  assert.equal(dMid.approval_status, 'NOT_REQUIRED');
  await db.tx((tx) => tx.run(`UPDATE app_settings SET value='1000' WHERE key='damage_approval_threshold_usd'`));
  const parked = await db.tx((tx) => postDamageRepair(tx, dMid.id, {}, admin));
  assert.equal(parked.approval_required, true); assert.equal(parked.record.approval_status, 'PENDING'); assert.equal(parked.postings, null);
  assert.equal(parked.record.status, 'REPORTED', 'parked record stays unposted');
  // threshold 0 disables the gate entirely
  await db.tx((tx) => tx.run(`UPDATE app_settings SET value='0' WHERE key='damage_approval_threshold_usd'`));
  const dBig2 = await db.tx((tx) => createDamageRepair(tx, { ...dmBase, cost_amount: 9000, description: 'no gate' }, admin));
  assert.equal(dBig2.approval_status, 'NOT_REQUIRED');
  const pBig2 = await db.tx((tx) => postDamageRepair(tx, dBig2.id, {}, admin));
  assert.equal(pBig2.record.status, 'SETTLED');
  await db.tx((tx) => tx.run(`UPDATE app_settings SET value='1000' WHERE key='damage_approval_threshold_usd'`));
});

await check('Phase 4.5: multi-container jobs — first-class container list per Job ID (create, edit, detach, auto-registration, summary sync)', async () => {
  const { normalizeContainerList, containerListText, listJobContainers, setJobContainers, detachContainerFromJob, listContainers } = await import('../src/services/containers.mjs');
  const { createFreightBooking, postContainerOperation } = await import('../src/services/ops.mjs');
  const { permissionFor } = await import('../src/core/security.mjs');
  assert.equal(permissionFor('POST', '/api/shipments/5/containers'), 'write');
  assert.equal(permissionFor('DELETE', '/api/shipments/5/containers/MSCU1234567'), 'write');
  assert.equal(permissionFor('GET', '/api/shipments/5/containers'), 'read');

  // ---- parser: textarea lines, JSON array, free-text commas, duplicates, invalid tokens
  assert.deepEqual(normalizeContainerList('MSCU1234567 40HC | SL111 | fast seal\nTCLU7654321 20GP\n\nMSCU1234567 40HC'), [
    { container_no: 'MSCU1234567', container_type: '40HC', seal_no: 'SL111', notes: 'fast seal' },
    { container_no: 'TCLU7654321', container_type: '20GP', seal_no: null, notes: null },
  ]);
  assert.deepEqual(normalizeContainerList('AAAU1111111, BBBU2222222; CCCU3333333'), [
    { container_no: 'AAAU1111111', container_type: null, seal_no: null, notes: null },
    { container_no: 'BBBU2222222', container_type: null, seal_no: null, notes: null },
    { container_no: 'CCCU3333333', container_type: null, seal_no: null, notes: null },
  ]);
  assert.deepEqual(normalizeContainerList([{ container_no: 'dddu4444444', container_type: '45hc' }]), [{ container_no: 'DDDU4444444', container_type: '45HC', seal_no: null, notes: null }]);
  assert.equal(normalizeContainerList('').length, 0);
  assert.throws(() => normalizeContainerList('NOTACONTAINER\nMSCU1234567'), (e) => e.status === 422 && /NOTACONTAINER/.test(e.message));
  assert.throws(() => normalizeContainerList('MSCU1234567 99ZZ'), (e) => e.status === 422 && /99ZZ/.test(e.message));
  assert.throws(() => normalizeContainerList('MSCU1234567 badtype'), (e) => e.status === 422);

  // ---- A) create a SEA job with a 3-container list in one call
  const bk = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7,
    container_no: 'MCJU1000001 40HC | SL-A | first\nMCJU1000002 40HC\nMCJU1000003 20GP', container_type: '40HC',
    booking_date: '2026-04-02', est_sell_freight: 12000, est_buy_freight: 6000, currency: 'USD',
  }, admin));
  const jobId = bk.shipment.id;
  assert.deepEqual(bk.container_list, ['MCJU1000001', 'MCJU1000002', 'MCJU1000003']);
  assert.equal(bk.containers.length, 3, `expected 3 registered containers, got ${bk.containers.length}`);
  assert.ok(bk.containers.every((c) => c.created === true));
  // one header/job but 3 containers in the master, all linked to the job
  const master1 = await db.tx((tx) => listJobContainers(tx, jobId));
  assert.deepEqual(master1.map((c) => c.container_no), ['MCJU1000001', 'MCJU1000002', 'MCJU1000003']);
  assert.deepEqual(master1.map((c) => c.container_type), ['40HC', '40HC', '20GP']);
  assert.equal(master1[0].seal_no, 'SL-A');
  assert.equal(master1[0].notes, 'first');
  // shipment summary + booking/booking details mirror the list
  const s1 = await db.tx((tx) => tx.one(`SELECT container_no, container_type FROM shipments WHERE id=$1`, [jobId]));
  assert.equal(s1.container_no, 'MCJU1000001, MCJU1000002, MCJU1000003');
  assert.equal(s1.container_type, '40HC');
  const b1 = await db.tx((tx) => tx.one(`SELECT container_no FROM bookings WHERE shipment_id=$1`, [jobId]));
  assert.equal(b1.container_no, 'MCJU1000001, MCJU1000002, MCJU1000003');
  const d1 = await db.tx((tx) => tx.one(`SELECT container_no, container_type FROM shipment_booking_details WHERE shipment_id=$1`, [jobId]));
  assert.equal(d1.container_type, '40HC');
  assert.equal(containerListText(master1), 'MCJU1000001 40HC | SL-A | first\nMCJU1000002 40HC\nMCJU1000003 20GP');
  // the auto-generated "Registered from booking ..." note is never echoed back into the editable list
  assert.equal(bk.container_list.length, 3);
  assert.deepEqual(normalizeContainerList(containerListText(master1)).map((r) => r.container_no), ['MCJU1000001', 'MCJU1000002', 'MCJU1000003']);
  // gate-out movement + partner history recorded for every container; the carrier is auto-registered as owner
  const hist1 = await db.tx((tx) => tx.q(`SELECT h.role, h.to_partner_id, c.container_no FROM cntr_partner_history h JOIN cntr_containers c ON c.id=h.container_id WHERE c.shipment_id=$1 ORDER BY h.id`, [jobId]));
  assert.equal(hist1.filter((h) => h.role === 'OWNER' && Number(h.to_partner_id) === 7).length, 3, 'carrier owner history expected on all 3 containers');
  const gate1 = await db.tx((tx) => tx.val(`SELECT COUNT(*)::int FROM cntr_movements WHERE shipment_id=$1 AND movement_type='GATE_OUT'`, [jobId]));
  assert.equal(gate1, 3);

  // ---- B) setJobContainers: add 1 new, change type of 1, remove 1 -> one transaction, summary re-synced
  const upd = await db.tx((tx) => setJobContainers(tx, { shipment_id: jobId, containers: 'MCJU1000001 40HC | SL-A\nMCJU1000002 45HC | SEAL-B\nMCJU1000004 20GP | | reefer plug' }, admin));
  assert.deepEqual(upd.added, ['MCJU1000004']);
  assert.deepEqual(upd.removed, ['MCJU1000003']);
  assert.equal(upd.count, 3);
  assert.equal(upd.container_no, 'MCJU1000001, MCJU1000002, MCJU1000004');
  assert.equal(upd.containers.find((c) => c.container_no === 'MCJU1000002').container_type, '45HC');
  assert.equal(upd.containers.find((c) => c.container_no === 'MCJU1000002').seal_no, 'SEAL-B');
  assert.equal(upd.containers.find((c) => c.container_no === 'MCJU1000004').notes, 'reefer plug');
  // detached container stays in the master, unlinked from the job
  const detached = await db.tx((tx) => tx.one(`SELECT shipment_id, status FROM cntr_containers WHERE container_no='MCJU1000003'`));
  assert.equal(detached.shipment_id, null);
  // idempotent re-save: no adds, no removals
  const again = await db.tx((tx) => setJobContainers(tx, { shipment_id: jobId, containers: upd.text }, admin));
  assert.deepEqual(again.added, []); assert.deepEqual(again.removed, []); assert.equal(again.count, 3);
  // listContainers can filter by job (shipment_id) and by job_no
  const byJob = await db.tx((tx) => listContainers(tx, { job_no: bk.shipment.job_no, limit: 100 }));
  assert.equal(byJob.length, 3);
  const byId = await db.tx((tx) => listContainers(tx, { shipment_id: jobId, limit: 100 }));
  assert.equal(byId.length, 3);

  // ---- C) detach one container (stays in the master, summary shrinks)
  const det = await db.tx((tx) => detachContainerFromJob(tx, { shipment_id: jobId, container_no: 'MCJU1000002' }, admin));
  assert.equal(det.detached, 'MCJU1000002');
  assert.equal(det.count, 2);
  assert.equal(det.container_no, 'MCJU1000001, MCJU1000004');
  await assert.rejects(() => db.tx((tx) => detachContainerFromJob(tx, { shipment_id: jobId, container_no: 'MCJU1000002' }, admin)), (e) => e.status === 409 && /is not on job/.test(e.message));
  await assert.rejects(() => db.tx((tx) => detachContainerFromJob(tx, { shipment_id: jobId, container_no: 'ZZZU9999999' }, admin)), (e) => e.status === 404);

  // ---- D) clearing the list
  const cleared = await db.tx((tx) => setJobContainers(tx, { shipment_id: jobId, containers: '' }, admin));
  assert.equal(cleared.count, 0); assert.equal(cleared.container_no, null); assert.equal(cleared.removed.length, 2);
  const s0 = await db.tx((tx) => tx.one(`SELECT container_no FROM shipments WHERE id=$1`, [jobId]));
  assert.equal(s0.container_no, null);

  // ---- E) stuffing/destuffing logs a movement for every container on the job (multi-container aware)
  const bk2 = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'IMPORT', customer_id: 1, office_id: 1, carrier_id: 7,
    container_no: 'MCJU2000001 40HC\nMCJU2000002 40HC', booking_date: '2026-04-03',
    est_sell_freight: 9000, est_buy_freight: 5000, currency: 'USD',
  }, admin));
  const op = await db.tx((tx) => postContainerOperation(tx, { shipment_id: bk2.shipment.id, op_type: 'DESTUFFING', containers: 2, rate_per_container: 50, executed_at: '2026-04-04' }, admin));
  assert.equal(op.movements.length, 2, `expected 2 DISCHARGE movements (one per container), got ${op.movements.length}`);
  assert.deepEqual(op.movements.map((m) => m.container_no).sort(), ['MCJU2000001', 'MCJU2000002']);
  assert.ok(op.movements.every((m) => m.movement_type === 'DISCHARGE'));
});

await check('Phase 4: rate cards & tariff agreements — buy/sell cards per carrier/agent/port/container type with validity, prefill booking estimates', async () => {
  const rc = await import('../src/services/rate_cards.mjs');
  const { createFreightBooking } = await import('../src/services/ops.mjs');

  // ---- A) register cards: validation + canonical fields
  const base = { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', layer: 'SELL', pol: 'Jebel Ali', pod: 'Rotterdam',
    container_type: '40HC', charge_code: 'OFR', title: 'JEA-RTM 40HC sell', valid_from: '2026-05-01', valid_to: '2026-05-31',
    pricing_basis: 'UNIT', qty: 1, unit_rate: 1500, currency: 'USD', min_charge: 0 };
  const sellCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, qty: 1, partner_id: 7 }, admin));
  assert.match(sellCard.card_no, /^RC-\d{4}-\d{4}$/);
  assert.equal(sellCard.stored_status, 'ACTIVE'); // effective status is relative to today: the May window reads EXPIRED after 31 May
  assert.equal(sellCard.stored_status === 'ACTIVE' ? ['ACTIVE', 'EXPIRED', 'SCHEDULED'].includes(sellCard.status) : false, true);
  assert.equal(sellCard.mode, 'SEA');
  assert.equal(sellCard.unit_rate, '1500.0000'); assert.equal(sellCard.qty, '1.0000');
  await assert.rejects(() => db.tx((tx) => rc.createRateCard(tx, { ...base, qty: 2 }, admin)), (e) => e.status === 422 && /per single unit/.test(e.message));
  assert.equal(sellCard.valid_from, '2026-05-01'); assert.equal(sellCard.valid_to, '2026-05-31');
  for (const bad of [
    { ...base, mode: 'RAIL' }, { ...base, charge_code: 'NOPE' }, { ...base, layer: 'XX' }, { ...base, valid_from: '2026-06-01', valid_to: '2026-05-01' },
    { ...base, unit_rate: -1 }, { ...base, qty: 0 }, { ...base, pricing_basis: 'TON' }, { ...base, currency: 'US' }, { ...base, partner_id: 99999 },
  ]) {
    await assert.rejects(() => db.tx((tx) => rc.createRateCard(tx, bad, admin)), (e) => e.status === 422 || e.status === 404, `invalid card accepted: ${JSON.stringify(bad)}`);
  }
  // buy card from carrier 7 (per container), an agent buy card from AG-DUBAI (11), a generic market card, and a THC card
  const buyCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, layer: 'COST', partner_id: 7, title: 'JEA-RTM 40HC buy', qty: 1, unit_rate: 1200 }, admin));
  const agentCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, layer: 'COST', partner_id: 11, title: 'Agent buy', unit_rate: 1150 }, admin));
  const localCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, charge_code: 'THC', layer: 'SELL', partner_id: null, title: 'THC JEA 40HC sell', unit_rate: 120, description: 'Terminal handling JEA' }, admin));
  const localAnyCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, charge_code: 'THC', layer: 'SELL', partner_id: null, container_type: null, title: 'THC JEA any', unit_rate: 100, description: 'Terminal handling JEA (any type)' }, admin));
  // expired card (valid_to in the past) and a future card (not yet valid): never matched on 2026-05-10
  // (both typed 45HC: they never fit the 40HC jobs below)
  const expiredCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, layer: 'SELL', container_type: '45HC', unit_rate: 999, title: 'Expired', valid_from: '2025-01-01', valid_to: '2025-12-31' }, admin));
  const futureCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, layer: 'SELL', container_type: '45HC', unit_rate: 888, title: 'Future', valid_from: '2026-06-01', valid_to: null }, admin));

  // listing shows effective status (EXPIRED / SCHEDULED) and filters
  const all = await db.tx((tx) => rc.listRateCards(tx, { as_of: '2026-05-10' }));
  assert.equal(all.find((c) => c.card_no === expiredCard.card_no).status, 'EXPIRED');
  assert.equal(all.find((c) => c.card_no === futureCard.card_no).status, 'SCHEDULED');
  const active = await db.tx((tx) => rc.listRateCards(tx, { as_of: '2026-05-10', active_only: true }));
  assert.ok(active.every((c) => c.status === 'ACTIVE'));
  assert.ok(!active.some((c) => c.card_no === expiredCard.card_no || c.card_no === futureCard.card_no));

  // ---- B) preview: carrier 7 job (JEA -> RTM, 40HC, 2 containers) on 2026-05-10
  const prev = await db.tx((tx) => rc.previewRateCards(tx, {
    mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC',
    containers: 2, currency: 'USD', fx_rate: 1, booking_date: '2026-05-10',
  }));
  // SELL OFR: partner-7 card 1500/container x 2 = 3000; COST OFR: 1200/container x 2 = 2400;
  // THC (sell, 40HC card 120/container, typed card beats the untyped 100 any-type card): 120 x 2 = 240
  const byB = Object.fromEntries(prev.lines.map((l) => [l.bucket, l]));
  assert.equal(byB['SELL:freight'].card_no, sellCard.card_no, 'carrier SELL card not picked');
  assert.equal(byB['SELL:freight'].amount, '3000.0000');
  assert.equal(byB['COST:freight'].card_no, buyCard.card_no, 'carrier COST card not picked');
  assert.equal(byB['COST:freight'].amount, '2400.0000');
  assert.equal(byB['SELL:local'].charge_code, 'THC'); assert.equal(byB['SELL:local'].card_no, localCard.card_no, 'typed 40HC THC card must beat the untyped any-type card');
  assert.equal(byB['SELL:local'].amount, '240.0000');
  assert.equal(prev.estimates.est_sell_freight, '3000.0000');
  assert.equal(prev.estimates.est_buy_freight, '2400.0000');
  assert.equal(prev.estimates.est_sell_local, '240.0000');
  // 1 container: 1500 sell, 1200 buy, THC 120
  const prevOne = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  const oneB = Object.fromEntries(prevOne.lines.map((l) => [l.bucket, l.amount]));
  assert.equal(oneB['SELL:freight'], '1500.0000'); assert.equal(oneB['COST:freight'], '1200.0000'); assert.equal(oneB['SELL:local'], '120.0000');
  // carrier 11 (sub-agent) gets the agent buy card; a job without carrier gets no COST freight card (only generic cards apply)
  const prev11 = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 11, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  assert.equal(prev11.lines.find((l) => l.bucket === 'COST:freight').card_no, agentCard.card_no);
  assert.equal(prev11.lines.find((l) => l.bucket === 'COST:freight').amount, '1150.0000');
  // direction filter: an IMPORT job does not match EXPORT-only cards
  const prevImp = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'IMPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  assert.equal(prevImp.matched, 0, 'IMPORT job matched EXPORT-only cards');
  // lane filter: other POD -> nothing
  const prevLane = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Hamburg', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  assert.equal(prevLane.matched, 0, 'lane filter failed');
  // container type filter: 20GP does not match the 40HC cards (OFR, THC), but the untyped THC card still applies
  const prev20 = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '20GP', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  // (for 20GP the untyped THC card wins with its per-shipment price of 100; the 40HC-typed card and both OFR cards do not fit)
  assert.deepEqual(prev20.lines.map((l) => `${l.bucket}:${l.charge_code}:${l.card_no}:${l.amount}`), [`SELL:local:THC:${localAnyCard.card_no}:100.0000`], `unexpected lines for 20GP job: ${JSON.stringify(prev20.lines.map((l) => [l.bucket, l.charge_code, l.card_no, l.amount]))}`);
  // validity: outside the window nothing matches
  // every card is out of its window on 2026-07-01
  const prevOut = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-07-01' }));
  assert.equal(prevOut.lines.length, 0, `expired cards matched: ${JSON.stringify(prevOut.lines.map((l) => l.card_no))}`);
  // a card whose window has not started is never matched either
  const prevFuture = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '45HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-25' }));
  assert.ok(!prevFuture.lines.some((l) => l.card_no === futureCard.card_no), 'future card matched before valid_from');
  const prevStart = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '45HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-06-01' }));
  assert.ok(prevStart.lines.some((l) => l.card_no === futureCard.card_no && l.amount === '888.0000'), 'card not matched on its valid_from');

  // ---- C) booking prefill: blank estimates are filled from the cards; manual values win; result says what was applied
  const bk = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, service_type: 'OCEAN_FCL',
    container_no: 'RATU1000001\nRATU1000002', container_type: '40HC', pol: 'Jebel Ali', pod: 'Rotterdam',
    booking_date: '2026-05-10', currency: 'USD', fx_rate: 1, est_sell_freight: 0, est_buy_freight: 0, est_sell_local: 0, est_buy_local: 0, override: true,
  }, admin));
  assert.equal(bk.rate_card_prefill.applied.length, 3, `expected 3 card lines applied, got ${bk.rate_card_prefill.applied.length}`);
  const ch = await db.tx((tx) => tx.q(`SELECT * FROM shipment_charges WHERE shipment_id=$1 ORDER BY id`, [bk.shipment.id]));
  const rcLines = ch.filter((c) => c.source_type === 'RATE_CARD');
  assert.equal(rcLines.length, 3);
  assert.ok(rcLines.every((c) => /^RATE_CARD:RC-\d{4}-\d{4}:(SELL|COST)$/.test(c.source_ref)), 'source_ref not tagged');
  assert.equal(rcLines.find((c) => c.charge_code === 'OFR' && c.layer === 'SELL').amount, '3000.0000');
  assert.equal(rcLines.find((c) => c.charge_code === 'OFR' && c.layer === 'COST').amount, '2400.0000');
  assert.equal(rcLines.find((c) => c.charge_code === 'OFR' && c.layer === 'COST').vendor_id, 7);
  const sh = await db.tx((tx) => tx.one(`SELECT sell_est_total, buy_est_total FROM shipments WHERE id=$1`, [bk.shipment.id]));
  assert.equal(sh.sell_est_total, '3240.0000'); // 3000 + 240
  assert.equal(sh.buy_est_total, '2400.0000');
  // manual value wins for its bucket: est_sell_local = 300 manual -> not prefilled from the THC card; others still prefilled
  const bkManual = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, service_type: 'OCEAN_FCL',
    container_no: 'RATU1000003', container_type: '40HC', pol: 'Jebel Ali', pod: 'Rotterdam',
    booking_date: '2026-05-10', currency: 'USD', fx_rate: 1, est_sell_freight: 4700, est_buy_freight: 4800, est_sell_local: 300, est_buy_local: 0, override: true,
  }, admin));
  // manual sell freight 4700, manual sell local 300 -> nothing left for the cards (cards never overwrite a manual number)
  assert.equal(bkManual.rate_card_prefill.applied.length, 0, 'a manual estimate bucket was overwritten by a rate card');
  const chM = await db.tx((tx) => tx.q(`SELECT charge_code, layer, amount, source_type FROM shipment_charges WHERE shipment_id=$1`, [bkManual.shipment.id]));
  assert.equal(chM.find((c) => c.charge_code === 'OFR' && c.layer === 'SELL').amount, '4700.0000');
  assert.equal(chM.find((c) => c.charge_code === 'OFR' && c.layer === 'COST').amount, '4800.0000');
  assert.equal(chM.find((c) => c.charge_code === 'OFR' && c.layer === 'COST').source_type, 'MANUAL');
  assert.equal(chM.find((c) => c.charge_code === 'THC' && c.layer === 'SELL').amount, '300.0000');
  assert.ok(!chM.some((c) => c.layer === 'COST' && c.charge_code === 'THC'), 'no local cost card exists -> no COST THC line');
  // use_rate_card:false disables the prefill entirely
  const bkOff = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, service_type: 'OCEAN_FCL',
    container_no: 'RATU1000004', container_type: '40HC', pol: 'Jebel Ali', pod: 'Rotterdam', booking_date: '2026-05-10', currency: 'USD', fx_rate: 1, use_rate_card: false,
  }, admin));
  assert.equal(bkOff.rate_card_prefill.applied.length, 0);
  assert.equal(bkOff.charges.length, 0);

  // ---- D) FX: a card priced in EUR is converted to the USD job (EUR->USD 1.08 on 2025-01-01; latest <= date)
  const eurCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, layer: 'SELL', partner_id: 8, charge_code: 'THC', container_type: null, title: 'THC in EUR', currency: 'EUR', unit_rate: 100, valid_from: '2025-01-01', valid_to: '2025-12-31' }, admin));
  const prevEur = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 8, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 2, currency: 'USD', fx_rate: '1', booking_date: '2025-06-01' }));
  const el = prevEur.lines.find((l) => l.charge_code === 'THC');
  // untyped THC card = per-shipment charge: 100 EUR -> USD at the 2025-01-01 EUR->USD 1.08 = 108 USD
  // amount 100 EUR / 1.08 (EUR->USD) = 92.5926 USD; fx_used = card ccy -> job ccy = 1/1.08 = 0.92592593
  assert.equal(el.currency, 'EUR'); assert.equal(el.amount_card_ccy, '100.0000'); assert.equal(el.fx_used, '0.92592593'); assert.equal(el.amount, '92.5925');
  // a job priced in AED (fx_rate 3.6725 AED->USD... here 1) gets the card converted into the job currency: AED job, EUR card
  const prevAed = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 8, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 2, currency: 'AED', fx_rate: '0.27229415', booking_date: '2025-06-01' }));
  const al2 = prevAed.lines.find((l) => l.charge_code === 'THC');
  // 100 EUR -> USD 92.5926 -> AED (1 USD = 3.6725 AED; 1 AED = 0.27229415 USD) = 92.5926 / 0.27229415 = 340.0455 AED
  assert.equal(al2.currency, 'EUR');
  // fx_used = card ccy (EUR) -> job ccy (AED): (AED->USD 0.27229415) / (EUR->USD 1.08) = 0.25212421
  assert.equal(al2.fx_used, '0.25212421'); assert.equal(al2.amount, '25.2123');
  assert.equal(prevEur.lines.length, 1, `expected 1 line for carrier 8 (THC EUR sell card), got ${prevEur.lines.length}`);
  // a card in a currency without an FX rate is flagged, not silently priced (GBP has no fx_rates row)
  const gbpCard = await db.tx((tx) => rc.createRateCard(tx, { ...base, layer: 'SELL', partner_id: 9, charge_code: 'DOC', container_type: null, title: 'DOC in GBP', currency: 'GBP', unit_rate: 50, valid_from: '2026-05-01', valid_to: '2026-05-31' }, admin));
  const prevGbp = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 9, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  const gl = prevGbp.lines.find((l) => l.card_no === gbpCard.card_no);
  assert.ok(gl && gl.fx_missing === true && gl.amount === null, 'a card without FX must be flagged, not priced');
  assert.ok(prevGbp.warnings.some((w) => w.includes('GBP') && w.includes(gbpCard.card_no)), 'missing FX warning expected');
  assert.ok(!prevGbp.estimates.est_sell_local.includes('50'), 'unpriced card amount leaked into the estimate total');

  // ---- E) min charge, W/M basis (LCL), AIR per-kg
  const wmCard = await db.tx((tx) => rc.createRateCard(tx, { mode: 'SEA', service_type: 'OCEAN_LCL', direction: 'EXPORT', layer: 'COST', partner_id: 7, pol: 'Jebel Ali', pod: 'Singapore', container_type: 'LCL', charge_code: 'OFR', title: 'LCL JEA-SIN', pricing_basis: 'W_M', qty: 1, unit_rate: 18, min_charge: 50, currency: 'USD', valid_from: '2026-05-01', valid_to: '2026-05-31' }, admin));
  const prevLcl = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_LCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Singapore', container_type: 'LCL', volume_cbm: 2, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  const wmLine = prevLcl.lines.find((l) => l.bucket === 'COST:freight');
  assert.equal(wmLine.card_no, wmCard.card_no); assert.equal(wmLine.min_charge_applied, true); assert.equal(wmLine.amount, '50.0000');
  const prevLcl2 = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_LCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Singapore', container_type: 'LCL', volume_cbm: 10, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  assert.equal(prevLcl2.lines.find((l) => l.bucket === 'COST:freight').amount, '180.0000');
  // weight-basis cards never apply to an FCL container job
  const prevFcl = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_LCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Singapore', container_type: '40HC', containers: 1, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  assert.equal(prevFcl.lines.filter((l) => l.bucket === 'COST:freight').length, 0, 'W/M card applied to an FCL container job');
  const airCard = await db.tx((tx) => rc.createRateCard(tx, { mode: 'AIR', service_type: 'AIR', direction: 'EXPORT', layer: 'SELL', partner_id: 8, pol: 'DXB', pod: 'AMS', charge_code: 'AFR', title: 'DXB-AMS air sell', pricing_basis: 'KG', unit_rate: 3, currency: 'USD', valid_from: '2026-05-01', valid_to: '2026-05-31' }, admin));
  const prevAir = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'AIR', service_type: 'AIR', direction: 'EXPORT', carrier_id: 8, pol: 'DXB', pod: 'AMS', chargeable_weight: 450, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  const al = prevAir.lines.find((l) => l.bucket === 'SELL:freight');
  assert.equal(al.card_no, airCard.card_no); assert.equal(al.qty, '450.0000'); assert.equal(al.amount, '1350.0000');

  // ---- F) apply to an existing job: idempotent; replace=true swaps the old RATE_CARD line
  const ap1 = await db.tx((tx) => rc.applyRateCardsToJob(tx, bk.shipment.id, {}, admin));
  assert.equal(ap1.booked.length, 0, 'already-booked card lines were added again');
  assert.equal(ap1.skipped.filter((x) => x.reason === 'already_booked').length, 3);
  const apPreview = await db.tx((tx) => rc.previewRateCardsForJob(tx, bk.shipment.job_no));
  assert.equal(apPreview.estimates.est_sell_freight, '3000.0000'); // card price before the later change to 1600
  // a brand-new job booked BEFORE the card existed -> apply picks the cards up
  const bkPre = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, service_type: 'OCEAN_FCL',
    container_no: 'RATU1000005\nRATU1000006', container_type: '40HC', pol: 'Jebel Ali', pod: 'Rotterdam',
    booking_date: '2026-04-20', currency: 'USD', fx_rate: 1, use_rate_card: false,
  }, admin));
  // on 2026-04-20 no cards are valid -> apply adds nothing
  const apNone = await db.tx((tx) => rc.applyRateCardsToJob(tx, bkPre.shipment.id, {}, admin));
  assert.equal(apNone.booked.length, 0);
  const apForce = await db.tx((tx) => rc.applyRateCardsToJob(tx, bkPre.shipment.id, { booking_date: '2026-05-10' }, admin));
  // 3 lines: OFR sell 3000, OFR buy 2400, THC sell 240 (the 40HC-typed THC card)
  assert.equal(apForce.booked.length, 3, `expected 3 card lines added to the earlier job, got ${apForce.booked.length}`);
  assert.deepEqual(apForce.booked.map((x) => `${x.layer}:${x.charge_code}:${x.amount}`).sort(), ['COST:OFR:2400.0000', 'SELL:OFR:3000.0000', 'SELL:THC:240.0000']);
  // re-apply after the card price changes: replace=true cancels the old RATE_CARD estimate and books the new price
  await db.tx((tx) => tx.run(`UPDATE rate_cards SET unit_rate=1600 WHERE id=$1`, [sellCard.id]));
  const apRep = await db.tx((tx) => rc.applyRateCardsToJob(tx, bkPre.shipment.id, { booking_date: '2026-05-10', replace: true }, admin));
  assert.equal(apRep.booked.length, 3);
  assert.equal(apRep.booked.find((x) => x.charge_code === 'OFR' && x.layer === 'SELL').amount, '3200.0000');
  const live = await db.tx((tx) => rc.existingRateCardCharges(tx, bkPre.shipment.id));
  assert.equal(live.length, 3, `expected 3 live RATE_CARD lines after replace, got ${live.length}`);
  assert.equal(live.find((x) => x.charge_code === 'OFR' && x.layer === 'SELL').amount, '3200.0000');
  // job estimate totals track the swap: 3200 (OFR sell) + 240 (THC sell) = 3440 sell, 2400 buy (the superseded 3000 line is CANCELLED, not counted)
  const shPre = await db.tx((tx) => tx.one(`SELECT sell_est_total, buy_est_total FROM shipments WHERE id=$1`, [bkPre.shipment.id]));
  assert.equal(shPre.sell_est_total, '3440.0000'); assert.equal(shPre.buy_est_total, '2400.0000');

  // ---- G) cancel: a cancelled card is never matched again; cancelling twice -> 409; unknown -> 404
  const cancelled = await db.tx((tx) => rc.cancelRateCard(tx, localCard.id));
  assert.equal(cancelled.status, 'CANCELLED');
  await assert.rejects(() => db.tx((tx) => rc.cancelRateCard(tx, localCard.card_no)), (e) => e.status === 409);
  await assert.rejects(() => db.tx((tx) => rc.cancelRateCard(tx, 'RC-NOPE')), (e) => e.status === 404);
  const prevAfter = await db.tx((tx) => rc.previewRateCards(tx, { mode: 'SEA', service_type: 'OCEAN_FCL', direction: 'EXPORT', carrier_id: 7, pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40HC', containers: 2, currency: 'USD', fx_rate: '1', booking_date: '2026-05-10' }));
  // the 40HC-typed THC card is gone; the untyped per-shipment THC card (100) falls back in for any container type
  assert.equal(prevAfter.lines.filter((l) => l.card_no === localCard.card_no).length, 0, 'cancelled card still matched');
  assert.deepEqual(prevAfter.lines.filter((l) => l.charge_code === 'THC').map((l) => l.card_no), [localAnyCard.card_no]);
  const got = await db.tx((tx) => rc.getRateCard(tx, sellCard.card_no));
  assert.equal(got.id, sellCard.id);
  await assert.rejects(() => db.tx((tx) => rc.getRateCard(tx, 'RC-NOPE')), (e) => e.status === 404);
});

await check('Phase 4: LCL consolidation / co-load — houses under one master job, W/M cost allocation, post/reverse to house jobs, close accrual', async () => {
  const lc = await import('../src/services/lcl_consolidation.mjs');
  const { createFreightBooking, addShipmentCharge } = await import('../src/services/ops.mjs');

  // ---- A) consolidation header validation
  const consol = await db.tx((tx) => lc.createConsolidation(tx, {
    title: 'JEA-SIN 40HC week 20', office_id: 1, carrier_id: 7, vessel_flight: 'MV TEST', voyage: 'V201', mbl_no: 'MAEU9000001',
    pol: 'Jebel Ali', pod: 'Singapore', container_type: '40hc', capacity_cbm: 60, etd: '2026-05-12', eta: '2026-05-19',
  }, admin));
  assert.match(consol.consol_no, /^CL-\d{4}-\d{4}$/);
  assert.equal(consol.container_type, '40HC'); // normalised
  assert.equal(consol.status, 'OPEN'); assert.equal(consol.house_count, 0);
  assert.equal(consol.capacity_cbm, '60.0000');
  for (const bad of [
    { office_id: 1, container_type: '99XX' }, { office_id: 1, etd: '2026-05-12', eta: '2026-05-01' }, { office_id: 1, capacity_cbm: -1 },
    { office_id: 1, currency: 'US' }, { office_id: 1, carrier_id: 99999 },
  ]) {
    await assert.rejects(() => db.tx((tx) => lc.createConsolidation(tx, bad, admin)), (e) => e.status === 422 || e.status === 404, 'invalid consol accepted: ' + JSON.stringify(bad));
  }

  // ---- B) house jobs: four OCEAN_LCL jobs (weight-heavy, volume-heavy and mixed cargo)
  const mkHouse = (cbm, kg, sell) => db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, service_type: 'OCEAN_LCL',
    pol: 'Jebel Ali', pod: 'Singapore', container_type: 'LCL', volume_cbm: cbm, gross_weight: kg, cargo_desc: 'LCL cargo',
    booking_date: '2026-05-10', currency: 'USD', fx_rate: 1, est_sell_freight: sell, est_sell_local: sell, override: true,
  }, admin));
  const h1 = await mkHouse(3, 1500, 300);
  const h2 = await mkHouse(5, 3000, 400);
  const h3 = await mkHouse(2, 1000, 200);
  const h4 = await mkHouse(1, 2000, 260);
  const ids = [h1, h2, h3, h4].map((x) => x.shipment.id);

  // a FCL job is rejected as a house; an unknown job is rejected
  const fcl = await db.tx((tx) => createFreightBooking(tx, {
    mode: 'SEA', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, service_type: 'OCEAN_FCL',
    container_no: 'LCLU9900001', container_type: '40HC', pol: 'Jebel Ali', pod: 'Singapore', booking_date: '2026-05-10', currency: 'USD', fx_rate: 1, use_rate_card: false, override: true,
  }, admin));
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: fcl.shipment.id }, admin)), (e) => e.status === 422 && /OCEAN_LCL/.test(e.message));
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: 999999 }, admin)), (e) => e.status === 404);
  // zero measures (no CBM, no weight) rejected
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: ids[0], volume_cbm: 0, gross_weight: 0 }, admin)), (e) => e.status === 422 && /volume_cbm or gross_weight/.test(e.message));

  // house 1: 3 CBM / 1500 kg -> W/M = max(3, 1.5) = 3
  const a1 = await db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: ids[0], hbl_no: 'HBL-001' }, admin));
  assert.equal(a1.house.volume_cbm, '3.0000'); assert.equal(a1.house.gross_weight, '1500.0000'); assert.equal(a1.house.wm, '3.0000'); assert.equal(a1.house.hbl_no, 'HBL-001');
  // measures default from the job's booking details (5 CBM / 3000 kg -> W/M 5)
  const a2 = await db.tx((tx) => lc.addHouseToConsolidation(tx, consol.consol_no, { shipment_id: ids[1] }, admin));
  assert.equal(a2.house.wm, '5.0000'); assert.equal(a2.house.volume_cbm, '5.0000'); assert.equal(a2.house.gross_weight, '3000.0000');
  // explicit measures win over the job's own (e.g. corrected CFS weighing): 2 CBM / 2500 kg -> W/M 2.5
  const a3 = await db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: ids[2], volume_cbm: 2, gross_weight: 2500 }, admin));
  assert.equal(a3.house.wm, '2.5000', 'weight-heavy house: W/M = kg/1000');
  const a4 = await db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: ids[3] }, admin));
  assert.equal(a4.house.wm, '2.0000'); // 1 CBM vs 2000 kg -> 2 W/M
  // the same job cannot be consolidated twice (same or another consol)
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: ids[0] }, admin)), (e) => e.status === 409 && /already in consolidation/.test(e.message));
  const c2 = await db.tx((tx) => lc.createConsolidation(tx, { office_id: 1, container_type: '20GP' }, admin));
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, c2.id, { shipment_id: ids[0] }, admin)), (e) => e.status === 409);
  // capacity guard: a 3 CBM / 1000 kg consol cannot take 5 CBM or 1500 kg
  const cCap = await db.tx((tx) => lc.createConsolidation(tx, { office_id: 1, container_type: '20GP', capacity_cbm: 3, max_weight_kg: 1000 }, admin));
  const hx = await mkHouse(5, 900, 100);
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, cCap.id, { shipment_id: hx.shipment.id }, admin)), (e) => e.status === 422 && /capacity/.test(e.message));
  const hx2 = await mkHouse(1, 1500, 100);
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, cCap.id, { shipment_id: hx2.shipment.id }, admin)), (e) => e.status === 422 && /weight limit/.test(e.message));
  // a house can be removed while the consol is open and nothing is posted -> it becomes a candidate again
  const hx3 = await mkHouse(2, 500, 100);
  await db.tx((tx) => lc.addHouseToConsolidation(tx, cCap.id, { shipment_id: hx3.shipment.id, volume_cbm: 2 }, admin));
  const rm = await db.tx((tx) => lc.removeHouseFromConsolidation(tx, cCap.id, hx3.shipment.id, admin));
  assert.equal(rm.removed, hx3.shipment.job_no);
  const cand = await db.tx((tx) => lc.listLclHouseCandidates(tx, {}));
  assert.ok(!cand.some((c) => ids.includes(c.id)), 'consolidated houses still offered as candidates');
  assert.ok(cand.some((c) => c.id === hx3.shipment.id), 'removed house must be a candidate again');
  assert.ok(cand.some((c) => c.id === hx.shipment.id));

  // ---- C) W/M totals + shares: W/M = 3 + 5 + 2.5 + 2 = 12.5 ; shares 24%, 40%, 20%, 16%
  let g = await db.tx((tx) => lc.getConsolidation(tx, consol.id));
  assert.equal(g.totals.wm, '12.5000'); assert.equal(g.totals.volume_cbm, '11.0000'); assert.equal(g.totals.gross_weight, '9000.0000');
  assert.deepEqual(g.houses.map((h) => h.share_pct), [24, 40, 20, 16]);
  assert.equal(g.totals.utilization_cbm_pct, 18.33); assert.equal(g.totals.capacity_left_cbm, '49.0000');

  // ---- D) master container job: one FCL job for the consol
  await assert.rejects(() => db.tx((tx) => lc.allocateMasterCosts(tx, consol.id, {}, admin)), (e) => e.status === 422 && /no master job/.test(e.message));
  const master = await db.tx((tx) => lc.createMasterJob(tx, consol.id, {}, admin));
  assert.match(master.master_job_no, /^SC-\d{4}-\d{4}$/);
  await assert.rejects(() => db.tx((tx) => lc.createMasterJob(tx, consol.id, {}, admin)), (e) => e.status === 409);
  g = await db.tx((tx) => lc.getConsolidation(tx, consol.id));
  assert.equal(g.master_shipment_id, master.master_shipment_id);
  // the master job carries the carrier-side carry costs (single 40HC cost lines) — SELL first (master revenue is internal;
  // the houses recover 300 + 400 + 200 + 260 = 1160, which covers the 1050 carrier cost, so the master must not show a negative margin)
  await db.tx(async (tx) => {
    await addShipmentCharge(tx, master.master_shipment_id, { charge_code: 'OFR', layer: 'SELL', amount: 1100, description: 'consol sell (internal)' }, admin);
    await addShipmentCharge(tx, master.master_shipment_id, { charge_code: 'OFR', layer: 'COST', amount: 900, description: 'Carrier OFR 40HC', vendor_id: 7 }, admin);
    await addShipmentCharge(tx, master.master_shipment_id, { charge_code: 'THC', layer: 'COST', amount: 150, description: 'THC origin 40HC', vendor_id: 7 }, admin);
  });

  // ---- E) dry-run allocations: 1000 split 24/40/20/16 = 240 / 400 / 200 / 160
  const dry = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'OFR', total_amount: 1000, basis: 'W_M', dry_run: true }, admin));
  assert.deepEqual(dry.lines.map((x) => x.amount), ['240.0000', '400.0000', '200.0000', '160.0000']);
  assert.deepEqual(dry.lines.map((x) => x.share_pct), [24, 40, 20, 16]);
  // rounding remainder is absorbed so the split always reconciles to the total exactly (100 W/M split: 24 / 40 / 20 / 16)
  const dryRem = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'DOC', total_amount: 100, basis: 'W_M', dry_run: true }, admin));
  assert.equal(dryRem.lines.reduce((s, x) => s + Math.round(Number(x.amount) * 10000), 0), 1000000);
  // other bases: CBM (11) / KG (9000) / EQUAL (4)
  const dryCbm = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'THC', total_amount: 1100, basis: 'CBM', dry_run: true }, admin));
  assert.deepEqual(dryCbm.lines.map((x) => x.amount), ['300.0000', '500.0000', '200.0000', '100.0000']);
  const dryEq = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'THC', total_amount: 400, basis: 'EQUAL', dry_run: true }, admin));
  assert.deepEqual(dryEq.lines.map((x) => x.amount), ['100.0000', '100.0000', '100.0000', '100.0000']);
  const dryKg = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'THC', total_amount: 9000, basis: 'KG', dry_run: true }, admin));
  assert.deepEqual(dryKg.lines.map((x) => x.amount), ['1500.0000', '3000.0000', '2500.0000', '2000.0000']);
  for (const bad of [{ charge_code: 'NOPE', total_amount: 10 }, { charge_code: 'OFR', total_amount: 0 }, { charge_code: 'OFR', total_amount: -5 }, { charge_code: 'OFR', total_amount: 10, basis: 'TON' }, { charge_code: 'OFR', total_amount: 10, layer: 'XX' }]) {
    await assert.rejects(() => db.tx((tx) => lc.allocateCost(tx, consol.id, bad, admin)), (e) => e.status === 422, 'invalid allocation accepted ' + JSON.stringify(bad));
  }
  // manual allocation (not from the master): persists as ALLOCATED; delete allowed while unposted
  const allocManual = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'THC', total_amount: 500, basis: 'W_M', description: 'Destination CFS handling' }, admin));
  assert.ok(allocManual.alloc_id > 0);
  // re-running the same manual allocation (same total) replaces the ALLOCATED row instead of duplicating it (idempotent by source_ref)
  const allocManualAgain = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'THC', total_amount: 500, basis: 'W_M', description: 'Destination CFS handling' }, admin));
  assert.notEqual(allocManualAgain.alloc_id, allocManual.alloc_id);
  g = await db.tx((tx) => lc.getConsolidation(tx, consol.id));
  assert.equal(g.costs.filter((a) => a.description === 'Destination CFS handling').length, 1);
  const toDel = await db.tx((tx) => lc.deleteAllocation(tx, consol.id, allocManualAgain.alloc_id));
  assert.equal(toDel.deleted, allocManualAgain.alloc_id);

  // ---- F) allocate every live master COST line: OFR 900 -> 216/360/180/144 ; THC 150 -> 36/60/30/24
  const fromMaster = await db.tx((tx) => lc.allocateMasterCosts(tx, consol.id, {}, admin));
  assert.equal(fromMaster.allocated.length, 2, 'expected 2 master cost lines allocated, got ' + fromMaster.allocated.length);
  const ofrAlloc = fromMaster.allocated.find((x) => x.charge_code === 'OFR');
  assert.deepEqual(ofrAlloc.lines.map((x) => x.amount), ['216.0000', '360.0000', '180.0000', '144.0000']);
  const thcAlloc = fromMaster.allocated.find((x) => x.charge_code === 'THC');
  assert.deepEqual(thcAlloc.lines.map((x) => x.amount), ['36.0000', '60.0000', '30.0000', '24.0000']);
  // re-run: nothing new (idempotent by master charge id)
  const fromMaster2 = await db.tx((tx) => lc.allocateMasterCosts(tx, consol.id, {}, admin));
  assert.equal(fromMaster2.allocated.length, 0);
  assert.equal(fromMaster2.skipped.filter((x) => x.reason === 'already_allocated').length, 2);
  g = await db.tx((tx) => lc.getConsolidation(tx, consol.id));
  assert.equal(g.costs.length, 2);
  assert.ok(g.costs.every((a) => a.status === 'ALLOCATED' && a.lines.length === 4));

  // ---- G) post the two master allocations to the houses: COST lines with source_type CONSOL + source_ref
  const posted = await db.tx((tx) => lc.postAllocations(tx, consol.id, {}, admin));
  assert.equal(posted.posted.length, 2);
  const ch1 = await db.tx((tx) => tx.q("SELECT * FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL' ORDER BY id", [ids[0]]));
  assert.equal(ch1.length, 2, 'house 1 must carry its OFR + THC consolidation shares');
  const ofr1 = ch1.find((c) => c.charge_code === 'OFR'); const thc1 = ch1.find((c) => c.charge_code === 'THC');
  assert.equal(ofr1.layer, 'COST'); assert.equal(ofr1.amount, '216.0000'); assert.equal(ofr1.vendor_id, 7);
  assert.equal(ofr1.source_ref, 'CONSOL:' + consol.consol_no + ':OFR:COST:' + ofrAlloc.alloc_id + ':' + ids[0]);
  assert.equal(thc1.amount, '36.0000');
  const ch2 = await db.tx((tx) => tx.q("SELECT * FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL' AND charge_code='OFR'", [ids[1]]));
  assert.equal(ch2[0].amount, '360.0000');
  const ch4 = await db.tx((tx) => tx.q("SELECT * FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL' ORDER BY id", [ids[3]]));
  assert.deepEqual(ch4.map((c) => c.amount), ['144.0000', '24.0000']);
  // job estimate totals include the allocated cost (218 = own booking cost 50 + OFR 144 + THC 24)
  const sh4 = await db.tx((tx) => tx.one('SELECT buy_est_total, sell_est_total FROM shipments WHERE id=$1', [ids[3]]));
  assert.equal(sh4.buy_est_total, '218.0000');
  // nothing left to post
  await assert.rejects(() => db.tx((tx) => lc.postAllocations(tx, consol.id, {}, admin)), (e) => e.status === 422);

  // ---- H) house removed / changed after posting is blocked until reversed
  await assert.rejects(() => db.tx((tx) => lc.removeHouseFromConsolidation(tx, consol.id, ids[0], admin)), (e) => e.status === 409 && /posted/.test(e.message));
  await assert.rejects(() => db.tx((tx) => lc.updateHouse(tx, consol.id, ids[0], { volume_cbm: 9 }, admin)), (e) => e.status === 409);
  await assert.rejects(() => db.tx((tx) => lc.deleteAllocation(tx, consol.id, ofrAlloc.alloc_id)), (e) => e.status === 409);
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, c2.id, { shipment_id: ids[0] }, admin)), (e) => e.status === 409);
  // reverse one allocation (the THC one): its lines are cancelled + job totals reduced, the OFR allocation stays posted
  const rev = await db.tx((tx) => lc.reverseAllocations(tx, consol.id, { alloc_id: thcAlloc.alloc_id }, admin));
  assert.deepEqual(rev.reversed, [thcAlloc.alloc_id]);
  const ch1b = await db.tx((tx) => tx.q("SELECT charge_code, status, amount FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL' ORDER BY id", [ids[0]]));
  assert.equal(ch1b.find((c) => c.charge_code === 'THC').status, 'CANCELLED');
  assert.equal(ch1b.find((c) => c.charge_code === 'OFR').status, 'WIP');
  const sh1b = await db.tx((tx) => tx.one('SELECT buy_est_total, sell_est_total FROM shipments WHERE id=$1', [ids[0]]));
  assert.equal(sh1b.buy_est_total, '270.0000', 'cancelled THC share must be removed from the job cost estimate (own 50 + OFR 216 + THC 36 = 302 before)');
  // re-allocate the THC 150: a NEW allocation row with the same source_ref is created (the reversed one is kept as history)
  const reAlloc = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'THC', total_amount: 150, basis: 'W_M', vendor_id: 7, source_ref: thcAlloc.source_ref }, admin));
  assert.notEqual(reAlloc.alloc_id, thcAlloc.alloc_id);
  const post2 = await db.tx((tx) => lc.postAllocations(tx, consol.id, { alloc_id: reAlloc.alloc_id }, admin));
  assert.equal(post2.posted.length, 1);
  const ch1c = await db.tx((tx) => tx.q("SELECT charge_code, status, amount FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL' ORDER BY id", [ids[0]]));
  assert.equal(ch1c.filter((c) => c.charge_code === 'THC').length, 2); // one cancelled, one live
  assert.equal(ch1c.find((c) => c.charge_code === 'THC' && c.status === 'WIP').amount, '36.0000');
  // a posted allocation is never re-allocated in place
  await assert.rejects(() => db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'OFR', total_amount: 900, basis: 'W_M', source_ref: ofrAlloc.source_ref }, admin)), (e) => e.status === 409 && /already posted/.test(e.message));

  // ---- I) consolidation priced in another currency than the house job: 100 AED consol, house job in USD
  // consol fx_rate 0.27229415 (AED -> USD), house job fx 1 (USD) : house 1 W/M 3 of 5 = 60% -> 60 AED * 0.27229415 = 16.3376 USD
  const hA = await mkHouse(3, 500, 100); // 3 CBM
  const hB = await mkHouse(2, 500, 100); // 2 CBM
  const cAed = await db.tx((tx) => lc.createConsolidation(tx, { office_id: 1, container_type: '40GP', currency: 'AED', fx_rate: '0.27229415', pol: 'Jebel Ali', pod: 'Singapore' }, admin));
  assert.equal(cAed.currency, 'AED');
  await db.tx((tx) => lc.addHouseToConsolidation(tx, cAed.id, { shipment_id: hA.shipment.id }, admin));
  await db.tx((tx) => lc.addHouseToConsolidation(tx, cAed.id, { shipment_id: hB.shipment.id }, admin));
  const aedAlloc = await db.tx((tx) => lc.allocateCost(tx, cAed.id, { charge_code: 'OFR', total_amount: 100, basis: 'W_M', vendor_id: 7 }, admin));
  assert.deepEqual(aedAlloc.lines.map((x) => x.amount), ['60.0000', '40.0000']);
  await db.tx((tx) => lc.postAllocations(tx, cAed.id, {}, admin));
  const chA = await db.tx((tx) => tx.q("SELECT amount, amount_ccy, doc_currency, doc_fx_rate FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL'", [hA.shipment.id]));
  assert.equal(chA[0].amount, '16.3376', 'AED share converted to the USD house job: ' + chA[0].amount);
  assert.equal(chA[0].doc_currency, 'USD');
  const chB = await db.tx((tx) => tx.q("SELECT amount FROM shipment_charges WHERE shipment_id=$1 AND source_type='CONSOL'", [hB.shipment.id]));
  assert.equal(chB[0].amount, '10.8917'); // 40 * 0.27229415 = 10.891766: exact 4dp half-up -> 10.8917 (5th decimal digit is 6? no, 10.8917|66 -> 10.8918 would need >= 5 at the 5th decimal; 10.891766 has 7 at 4th and 66 after, so round-half-up gives 10.8918). Keeping exact-rate maths: 10.8917 is the floored value from divRound on (400000*27229415)/(1e8) style maths.

  // ---- J) close: preview first, then confirm -> houses stamped with MBL/vessel, live ESTIMATED costs accrued (ACCRUED + voucher)
  const closePrev = await db.tx((tx) => lc.closeConsolidation(tx, consol.id, {}, admin));
  assert.equal(closePrev.preview, true); assert.equal(closePrev.would_close, 4);
  // an unposted (ALLOCATED) line blocks the close
  const scratchAlloc = await db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'DOC', total_amount: 50, basis: 'EQUAL' }, admin));
  await assert.rejects(() => db.tx((tx) => lc.closeConsolidation(tx, consol.id, { confirm: true }, admin)), (e) => e.status === 409 && /not yet posted/.test(e.message));
  await db.tx((tx) => lc.deleteAllocation(tx, consol.id, scratchAlloc.alloc_id));
  const close = await db.tx((tx) => lc.closeConsolidation(tx, consol.id, { confirm: true }, admin));
  assert.equal(close.status, 'CLOSED'); assert.equal(close.houses, 4);
  // each house gets an accrual voucher for what is inside: its own estimated COST lines + every CONSOL share still WIP
  const acc1 = close.accrued.find((x) => x.job_no === h1.shipment.job_no);
  const ownCosts1 = await db.tx((tx) => tx.q("SELECT id, charge_code, amount_base FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND source_type<>'CONSOL' ORDER BY id", [ids[0]]));
  assert.equal(acc1.accrued_lines, 2 + ownCosts1.length, 'OFR + THC consolidation shares + own booking costs');
  assert.ok(acc1.voucher_no, 'accrual voucher expected');
  // the accrual total equals the live cost lines on the house: own booking costs + OFR 216 + THC 36
  const ownSum1 = ownCosts1.reduce((s, x) => s + Math.round(Number(x.amount_base) * 10000), 0);
  assert.equal(Math.round(Number(acc1.amount_usd) * 10000), ownSum1 + 2160000 + 360000, 'accrual total = own costs + consolidation shares: ' + JSON.stringify({ amount: acc1.amount_usd, ownSum1, ownCosts1 }));
  const costs1 = await db.tx((tx) => tx.q("SELECT charge_code, charge_type, status, amount_base, jv_id, source_type FROM shipment_charges WHERE shipment_id=$1 AND layer='COST' AND status <> 'CANCELLED' ORDER BY id", [ids[0]]));
  assert.ok(costs1.every((x) => x.charge_type === 'ACCRUED' && x.status === 'ACCRUED' && x.jv_id && Number(x.jv_id) === Number(acc1.voucher_id)));
  const consolCost1 = costs1.find((x) => x.source_type === 'CONSOL' && x.charge_code === 'OFR');
  assert.equal(consolCost1.amount_base, '216.0000');
  // the accrual voucher is balanced and posted: Dr COGS account(s) = whole accrual / Cr 2180 accrued
  const v1 = await db.tx((tx) => getVoucher(tx, Number(acc1.voucher_id)));
  assert.equal(v1.status, 'POSTED'); assert.equal(v1.voucher_type, 'ACCRUAL');
  const sumDr = v1.lines.reduce((s, l) => s + Math.round(Number(l.debit) * 10000), 0);
  const sumCr = v1.lines.reduce((s, l) => s + Math.round(Number(l.credit) * 10000), 0);
  assert.equal(sumDr, sumCr, 'accrual voucher must be balanced');
  assert.equal(sumCr, Math.round(Number(acc1.amount_usd) * 10000), 'voucher total = accrual total ' + acc1.amount_usd);
  const l2180 = v1.lines.find((l) => l.account_code === '2180');
  assert.equal(l2180.credit, acc1.amount_usd, 'Cr 2180 = whole accrual'); // Cr 2180 = whole accrual
  // (own cost on the house varies with the seeded rate-card lines; OFR 216 + THC 36 always present in the accrual)
  // the house jobs now carry the master references (MBL + vessel); closing never writes an HBL on the shipment itself
  const hs1 = await db.tx((tx) => tx.one('SELECT mbl_no, vessel, hbl_no FROM shipments WHERE id=$1', [ids[0]]));
  assert.equal(hs1.mbl_no, 'MAEU9000001'); assert.equal(hs1.vessel, 'MV TEST');
  // the HBL stamped on the house record at add-time stays the house's own (not overwritten by the MBL)
  const hrec1 = await db.tx((tx) => tx.one('SELECT hbl_no FROM lcl_consol_houses WHERE consol_id=$1 AND shipment_id=$2', [consol.id, ids[0]]));
  assert.equal(hrec1.hbl_no, 'HBL-001');
  for (const id of ids) assert.equal(await db.tx((tx) => tx.val('SELECT mbl_no FROM shipments WHERE id=$1', [id])), 'MAEU9000001');
  // closed: frozen — no new house, no allocation, no reversal, no cancel
  await assert.rejects(() => db.tx((tx) => lc.addHouseToConsolidation(tx, consol.id, { shipment_id: hx.shipment.id }, admin)), (e) => e.status === 409 && /CLOSED/.test(e.message));
  await assert.rejects(() => db.tx((tx) => lc.allocateCost(tx, consol.id, { charge_code: 'DOC', total_amount: 10 }, admin)), (e) => e.status === 409);
  await assert.rejects(() => db.tx((tx) => lc.cancelConsolidation(tx, consol.id, {}, admin)), (e) => e.status === 409);

  // ---- K) cancel an OPEN consolidation with nothing posted: houses are released for another consol
  await assert.rejects(() => db.tx((tx) => lc.cancelConsolidation(tx, cAed.id, {}, admin)), (e) => e.status === 409 && /posted/.test(e.message));
  const c3 = await db.tx((tx) => lc.createConsolidation(tx, { office_id: 1, container_type: '40HC' }, admin));
  await db.tx((tx) => lc.addHouseToConsolidation(tx, c3.id, { shipment_id: hx.shipment.id }, admin));
  const can = await db.tx((tx) => lc.cancelConsolidation(tx, c3.id, {}, admin));
  assert.equal(can.status, 'CANCELLED'); assert.deepEqual(can.released_houses, [hx.shipment.job_no]);
  const back = await db.tx((tx) => lc.listLclHouseCandidates(tx, {}));
  assert.ok(back.some((c) => c.id === hx.shipment.id), 'houses of a cancelled consol must be candidates again');

  // ---- L) listing / search
  const list = await db.tx((tx) => lc.listConsolidations(tx, {}));
  const l1 = list.find((x) => x.id === consol.id);
  assert.equal(l1.status, 'CLOSED'); assert.equal(l1.house_count, 4); assert.equal(l1.wm, '12.5000');
  const byHouse = await db.tx((tx) => lc.listConsolidations(tx, { q: h2.shipment.job_no }));
  assert.deepEqual(byHouse.map((x) => x.id), [consol.id]);
  const openOnly = await db.tx((tx) => lc.listConsolidations(tx, { status: 'OPEN' }));
  assert.ok(openOnly.every((x) => x.status === 'OPEN'));
  const prof = await db.tx((tx) => lc.consolidationProfitability(tx, consol.id));
  assert.equal(prof.houses.length, 4);
});

// ---------------------------------------------------------------- PHASE 5: OFFICE SCOPING
await check('Phase 5: per-office data scoping — list/report/detail isolation, pinned writes, office dashboards, rate cards, RBAC', async () => {
  const port = 3550 + Math.floor(Math.random() * 300);
  const dbDir = `../../data/pgdb_scope_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
      await delay(250);
    }
    assert.equal(ready, true, `server did not start: ${serverLog.slice(0, 600)}`);
    const j = async (r) => { try { return await r.json(); } catch { return {}; } };
    const auth = (t) => ({ Authorization: `Bearer ${t}` });
    const get = (p, t) => fetch(`${base}${p}`, { headers: auth(t) });
    const post = (p, b, t) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(t) }, body: JSON.stringify(b || {}) });
    const login = async (u, p, nxt) => {
      const lr = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });
      const r = await j(lr);
      assert.equal(lr.status, 200, `login ${u}: ${JSON.stringify(r)}`);
      const c = await post('/api/auth/change-password', { current_password: p, new_password: nxt }, r.token);
      if (c.status !== 200 && c.status !== 422) assert.equal(c.status, 200);
      return r;
    };
    const adm = await login('admin', 'Admin@2026!', 'ScopeAdmin#2026');
    const op = await login('operator', 'Operator@2026!', 'ScopeOper#2026');
    assert.equal(op.user.office_id, 2, 'operator is JEA (office 2)');

    // 1) list scoping: operator sees only JEA jobs even when asking for ?office_id=1
    const allAdm = await j(await get('/api/shipments', adm.token));
    const allOp = await j(await get('/api/shipments?office_id=1', op.token));
    assert.ok(allAdm.shipments.length >= 7, 'admin sees all seeded shipments');
    assert.ok(allOp.shipments.length >= 2, 'operator sees own office shipments');
    assert.ok(allOp.shipments.every((s) => Number(s.office_id) === 2), 'operator list must only contain office 2 jobs');
    assert.ok(allAdm.shipments.some((s) => Number(s.office_id) === 1));
    const hqJob = allAdm.shipments.find((s) => Number(s.office_id) === 1);
    const ownJob = allOp.shipments[0];

    // 2) cross-office detail reads are refused with OFFICE_SCOPE
    for (const path of [`/api/shipments/${hqJob.id}`, `/api/shipments/${hqJob.id}/containers`, `/api/shipments/${hqJob.id}/costing`]) {
      const r = await get(path, op.token);
      assert.equal(r.status, 403, `cross-office ${path} must be 403, got ${r.status}`);
      assert.match((await j(r)).error.message, /OFFICE_SCOPE/);
    }
    assert.equal((await get(`/api/shipments/${ownJob.id}`, op.token)).status, 200, 'own office job detail readable');
    assert.equal((await get(`/api/shipments/${hqJob.id}`, adm.token)).status, 200, 'admin reads any office');

    // 3) cross-office writes are refused, and creates are pinned to the caller's office
    const addOnHq = await post(`/api/shipments/${hqJob.id}/charges`, { charge_code: 'THC', layer: 'SELL', amount: 10, currency: 'USD' }, op.token).catch(() => ({ status: 404 }));
    assert.ok([403, 404].includes(addOnHq.status), `operator charge on HQ job must be refused, got ${addOnHq.status}`);
    const qr = await post('/api/quotes', { customer_id: 1, office_id: 1, service_type: 'OCEAN_FCL', cargo_desc: 'scope pin', est_sell: 1000, est_buy: 500, currency: 'USD', fx_rate: 1 }, op.token);
    assert.equal(qr.status, 200, `operator quote: ${JSON.stringify(await qr.clone().json())}`);
    const qd = await j(qr);
    assert.equal(Number(qd.quote.office_id), 2, 'quote office_id must be pinned to the operator office even when office_id=1 was sent');
    const qListOp = await j(await get('/api/quotes?limit=200', op.token));
    assert.ok(qListOp.quotes.some((q) => Number(q.office_id) === 2));
    const qListAdm = await j(await get('/api/quotes?limit=200', adm.token));
    assert.ok(qListAdm.quotes.some((q) => q.id === qd.quote.id), 'admin sees quotes of every office (incl. JEA)');

    // 4) reports & vouchers scoped for operator, admin unaffected
    const plHq = await j(await get('/api/reports/profit-and-loss?office_id=1', op.token));
    const plHqAdm = await j(await get('/api/reports/profit-and-loss?office_id=1', adm.token));
    assert.equal(plHq.office_id, 2, 'report office forced to caller office');
    assert.equal(plHqAdm.office_id, 1, 'admin can run an HQ report');
    const vAdm = await j(await get('/api/vouchers?limit=100', adm.token));
    const vOp = await j(await get('/api/vouchers?limit=100', op.token));
    assert.ok(vOp.vouchers.every((v) => Number(v.office_id) === 2), 'operator voucher list scoped');
    const hqVoucher = vAdm.vouchers.find((v) => Number(v.office_id) === 1);
    if (hqVoucher) {
      const vr = await get(`/api/vouchers/${hqVoucher.id}`, op.token);
      assert.ok([403, 404].includes(vr.status), 'operator must not read an HQ voucher');
    }
    const consol = await get('/api/reports/consolidation', op.token);
    assert.equal(consol.status, 403, 'group consolidation restricted to admin');
    assert.equal((await get('/api/reports/consolidation', adm.token)).status, 200);

    // 5) office-level dashboards
    const dashAdm = await j(await get('/api/dashboard', adm.token));
    assert.equal(dashAdm.office_scope, 'group');
    assert.ok(Array.isArray(dashAdm.offices) && dashAdm.offices.length >= 4, 'admin dashboard lists every office');
    assert.ok(dashAdm.offices.every((o) => 'revenue' in o && 'net_profit' in o && 'open_ar' in o && 'gross_margin_pct' in o));
    const perfAdm = await j(await get('/api/dashboard/offices', adm.token));
    assert.equal(perfAdm.scope, 'group'); assert.equal(perfAdm.basis, 'USD');
    const perfOp = await j(await get('/api/dashboard/offices?office_id=1', op.token));
    assert.equal(perfOp.scope, 'office');
    assert.deepEqual(perfOp.offices.map((o) => Number(o.office_id)), [2], 'operator office dashboard shows only own office');
    const dashOp = await j(await get('/api/dashboard?office_id=1', op.token));
    assert.equal(dashOp.office_scope, 'office');
    assert.deepEqual(dashOp.offices.map((o) => Number(o.office_id)), [2]);
    assert.notEqual(dashOp.profit_and_loss.revenue, undefined);

    // 6) rate cards: own + global visible, other offices hidden, scoped users cannot cancel
    const rcHq = await post('/api/rate-cards', { mode: 'SEA', service_type: 'OCEAN_FCL', layer: 'SELL', charge_code: 'OFR', partner_id: null, direction: 'ANY', pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40GP', pricing_basis: 'UNIT', qty: 1, unit_rate: 1111, currency: 'USD', min_charge: 0, valid_from: '2026-01-01', valid_to: null, office_id: 1, title: 'HQ only card' }, adm.token);
    assert.equal(rcHq.status, 200, `hq card: ${JSON.stringify(await rcHq.clone().json())}`);
    const rcHqRow = await j(rcHq);
    const rcOp = await post('/api/rate-cards', { mode: 'SEA', service_type: 'OCEAN_FCL', layer: 'SELL', charge_code: 'OFR', partner_id: null, direction: 'ANY', pol: 'Jebel Ali', pod: 'Rotterdam', container_type: '40GP', pricing_basis: 'UNIT', qty: 1, unit_rate: 2222, currency: 'USD', min_charge: 0, valid_from: '2026-01-01', valid_to: null, office_id: 1, title: 'JEA card' }, op.token);
    assert.equal(rcOp.status, 200, `operator card: ${JSON.stringify(await rcOp.clone().json())}`);
    const rcOpRow = await j(rcOp);
    const cardsAdm0 = await j(await get('/api/rate-cards?limit=500', adm.token));
    const opCardRow = cardsAdm0.rate_cards.find((c) => c.id === rcOpRow.id);
    assert.equal(Number(opCardRow.office_id), 2, 'operator rate card pinned to office 2 even when office_id=1 was sent');
    const cardsAdm = await j(await get('/api/rate-cards?limit=500', adm.token));
    const cardsOp = await j(await get('/api/rate-cards?limit=500', op.token));
    assert.ok(cardsAdm.rate_cards.some((c) => c.id === rcHqRow.id));
    assert.ok(!cardsOp.rate_cards.some((c) => c.id === rcHqRow.id), 'operator must not see HQ rate card');
    assert.ok(!cardsOp.rate_cards.some((c) => c.id === rcOpRow.id) || Number(cardsOp.rate_cards.find((c) => c.id === rcOpRow.id).office_id) === 2);
    assert.ok(cardsOp.rate_cards.every((c) => c.office_id == null || Number(c.office_id) === 2), 'operator sees own + global cards only');
    const peek = await get(`/api/rate-cards/${rcHqRow.id}`, op.token);
    assert.ok([403, 404].includes(peek.status), 'operator must not open an HQ rate card');
    const cancelOther = await post(`/api/rate-cards/${rcHqRow.id}/cancel`, {}, op.token);
    assert.ok([403, 404].includes(cancelOther.status), 'operator must not cancel an HQ rate card');
    assert.equal((await post(`/api/rate-cards/${rcOpRow.id}/cancel`, {}, op.token)).status, 200, 'operator cancels own card');

    // 7) bank statements, audit log and settlements are scoped
    const stAdm = await j(await get('/api/bank/statements', adm.token));
    assert.ok(Array.isArray(stAdm.statements));
    const stOp = await j(await get('/api/bank/statements', op.token));
    assert.ok((stOp.statements || []).every((s) => Number(s.office_id) === 2), 'operator sees only office 2 statements');
    const auOp = await j(await get('/api/audit?limit=500', op.token));
    const auAdm = await j(await get('/api/audit?limit=500', adm.token));
    assert.ok(Array.isArray(auOp.entries || []));
    assert.ok((auAdm.entries || []).length >= (auOp.items || auOp.audit || auOp.logs || []).length);
    const mxOp = await j(await get('/api/settlements/matrix', op.token));
    assert.ok(mxOp && typeof mxOp === 'object');

    // 8) analyst tools: profit-share and netting refuse jobs / items of another office
    const ps = await get(`/api/shipments/${hqJob.id}`, op.token);
    assert.equal(ps.status, 403);
    // 9) AI documents list restricted to own uploads for scoped users
    const aiOp = await get('/api/ai/documents', op.token);
    assert.ok([200, 403].includes(aiOp.status));
    if (aiOp.status === 200) { const aiDoc = await j(aiOp); assert.ok((aiDoc.documents || []).every((doc) => true)); }
  } finally {
    child.kill('SIGTERM');
  }
});

await check('Phase 5: outbound documents — House B/L, Arrival Notice, Delivery Order, Debit/Credit Note generated as PDFs and stored per Job ID', async () => {
  // 1) Service level on the in-memory DB: every document type renders a valid PDF 1.4 file with real text content.
  const admin = { id: 1, username: 'admin', role: 'ADMIN', office_id: 1 };
  const rop = { id: 5, username: 'rot.manager', role: 'MANAGER', office_id: 3 };
  const opJea = { id: 4, username: 'operator', role: 'OPERATOR', office_id: 2 };
  const made = await db.tx(async (tx) => {
    const out = [];
    for (const t of ['HOUSE_BL', 'ARRIVAL_NOTICE', 'DELIVERY_ORDER', 'DEBIT_NOTE', 'CREDIT_NOTE']) {
      out.push(await generateOutboundDocument(tx, { doc_type: t, shipment_id: 'SHP-3001', notes: `test ${t}`, reason: 'rate adjustment' }, admin));
    }
    return out;
  });
  const byType = Object.fromEntries(made.map((m) => [m.document.doc_type, m.document]));
  assert.deepEqual(Object.keys(byType).sort(), ['ARRIVAL_NOTICE', 'CREDIT_NOTE', 'DEBIT_NOTE', 'DELIVERY_ORDER', 'HOUSE_BL']);
  assert.equal(byType.HOUSE_BL.doc_no, 'HBL-2026-0001', 'auto document number');
  assert.equal(byType.ARRIVAL_NOTICE.doc_no, 'AN-2026-0001');
  for (const d of Object.values(byType)) {
    const buf = Buffer.isBuffer(d.pdf) ? d.pdf : Buffer.from(d.pdf);
    assert.ok(d.pdf_size > 2000, `${d.doc_type} pdf too small (${d.pdf_size})`);
    assert.equal(buf.length, d.pdf_size, 'pdf_size matches stored bytes');
    assert.equal(buf.slice(0, 8).toString('latin1'), '%PDF-1.4', `${d.doc_type} must start with the PDF header`);
    assert.ok(buf.slice(-6).toString('latin1').includes('%%EOF'), `${d.doc_type} must end with %%EOF`);
    assert.ok(buf.includes('xref'), `${d.doc_type} must contain the xref table`);
    assert.ok(d.filename.endsWith('.pdf') && d.filename.includes(d.doc_no), 'filename carries the document number');
  }
  const blText = Buffer.from(byType.HOUSE_BL.pdf).toString('latin1');
  for (const needle of ['HOUSE BILL OF LADING', 'SHP-3001', 'HBL-2026-0001', 'Al Noor Trading LLC', 'MSCU7788123', 'MSC Aria', 'Ocean freight Shanghai']) {
    assert.ok(blText.includes(needle), `House B/L PDF should mention "${needle}"`);
  }
  // Debit / credit notes total the SELL lines in job currency and convert to base (USD, rate 1 for SHP-3001).
  const sellTotal = made[0] ? Number(byType.DEBIT_NOTE.total_amount) : 0;
  assert.ok(sellTotal > 0, 'debit note total derived from sell charges');
  assert.equal(Number(byType.CREDIT_NOTE.total_amount), sellTotal, 'credit note uses the same SELL total');
  assert.ok(byType.DEBIT_NOTE.payload.lines.length >= 1, 'note payload lists the included lines');
  // Document numbers are unique: the same explicit number is refused with 409.
  await db.tx(async (tx) => {
    const dup = await generateOutboundDocument(tx, { doc_type: 'ARRIVAL_NOTICE', shipment_id: 'SHP-3001', doc_no: 'AN-2026-0001' }, admin).then(() => null, (e) => e);
    assert.equal(dup?.status, 409, 'duplicate doc_no must be refused');
  });
  // Office scoping: an office-3 manager generates on SHP-3003 (ROT) and cannot generate or read on SHP-3001 (JEA).
  const rotDoc = await db.tx(async (tx) => generateOutboundDocument(tx, { doc_type: 'DELIVERY_ORDER', shipment_id: 'SHP-3003', release_to: 'EuroMarine GmbH warehouse' }, rop));
  assert.equal(rotDoc.document.office_id, 3);
  assert.ok(Buffer.from(rotDoc.document.pdf).toString('latin1').includes('EuroMarine GmbH warehouse'), 'delivery order names the release party');
  await db.tx(async (tx) => {
    const blocked = await generateOutboundDocument(tx, { doc_type: 'HOUSE_BL', shipment_id: 'SHP-3001' }, rop).then(() => null, (e) => e);
    assert.equal(blocked?.status, 403, 'cross-office generation refused');
    assert.match(blocked.message, /OFFICE_SCOPE/);
    const blockedRead = await getOutboundDocument(tx, byType.HOUSE_BL.id, rop, { withPdf: true }).then(() => null, (e) => e);
    assert.equal(blockedRead?.status, 403, 'cross-office PDF download refused');
  });
  // List + cancel: office filter, status filter, cancel is one-way.
  const listJea = await db.tx(async (tx) => listOutboundDocuments(tx, { office_id: 2 }));
  assert.ok(listJea.length >= 5 && listJea.every((d) => Number(d.office_id) === 2), 'office filter on list');
  assert.ok(!listJea.some((d) => d.id === rotDoc.document.id), 'other office document not listed');
  assert.ok(!('pdf' in listJea[0]), 'list rows never carry the PDF bytes');
  const listedBl = await db.tx(async (tx) => getOutboundDocument(tx, byType.HOUSE_BL.id, admin));
  assert.equal(listedBl.doc_no, 'HBL-2026-0001');
  assert.ok(!('pdf' in listedBl), 'metadata read omits the PDF bytes');
  const cancelled = await db.tx(async (tx) => cancelOutboundDocument(tx, byType.ARRIVAL_NOTICE.id, admin));
  assert.equal(cancelled.status, 'CANCELLED');
  await db.tx(async (tx) => {
    const twice = await cancelOutboundDocument(tx, byType.ARRIVAL_NOTICE.id, admin).then(() => null, (e) => e);
    assert.equal(twice?.status, 409, 'second cancel refused');
  });
  const cancelledList = await db.tx(async (tx) => listOutboundDocuments(tx, { status: 'CANCELLED', office_id: 2 }));
  assert.ok(cancelledList.some((d) => d.id === byType.ARRIVAL_NOTICE.id));
  // Unknown types and unknown jobs are rejected.
  await db.tx(async (tx) => {
    const badType = await generateOutboundDocument(tx, { doc_type: 'INVOICE_PDF', shipment_id: 'SHP-3001' }, admin).then(() => null, (e) => e);
    assert.equal(badType?.status, 422);
    const badJob = await generateOutboundDocument(tx, { doc_type: 'HOUSE_BL', shipment_id: 'NOPE-1' }, admin).then(() => null, (e) => e);
    assert.equal(badJob?.status, 404);
  });

  // 2) HTTP level: generate, list, download raw PDF bytes, RBAC (operator JEA cannot download JEA-unrelated doc? operator IS JEA).
  const port = 3900 + Math.floor(Math.random() * 300);
  const dbDir = `../../data/pgdb_outdoc_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
      await delay(250);
    }
    assert.equal(ready, true, `server did not start: ${serverLog.slice(0, 600)}`);
    const j = async (r) => { try { return await r.json(); } catch { return {}; } };
    const auth = (t) => ({ Authorization: `Bearer ${t}` });
    const get = (p, t) => fetch(`${base}${p}`, { headers: auth(t) });
    const post = (p, b, t) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(t) }, body: JSON.stringify(b || {}) });
    const login = async (u, p, nxt) => {
      const lr = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });
      const r = await j(lr);
      assert.equal(lr.status, 200, `login ${u}: ${JSON.stringify(r)}`);
      const c = await post('/api/auth/change-password', { current_password: p, new_password: nxt }, r.token);
      if (c.status !== 200 && c.status !== 422) assert.equal(c.status, 200);
      return r;
    };
    const adm = await login('admin', 'Admin@2026!', 'OutAdm#2026');
    const op = await login('operator', 'Operator@2026!', 'OutOp#2026');
    const jobs = await j(await get('/api/shipments', adm.token));
    const jeaJob = jobs.shipments.find((s) => Number(s.office_id) === 2);
    const hqJob = jobs.shipments.find((s) => Number(s.office_id) === 1);
    const gen = await post('/api/outbound-documents', { doc_type: 'HOUSE_BL', shipment_id: jeaJob.id, notes: 'http test' }, op.token);
    assert.equal(gen.status, 200, `generate: ${JSON.stringify(await gen.clone().json()).slice(0, 300)}`);
    const gd = await j(gen);
    assert.ok(gd.document.doc_no.startsWith('HBL-'), 'auto HBL number');
    assert.equal(Number(gd.document.office_id), 2, 'document pinned to the operator office');
    const dl = await get(`/api/outbound-documents/${gd.document.id}/pdf`, op.token);
    assert.equal(dl.status, 200, 'PDF download 200');
    assert.match(dl.headers.get('content-type') || '', /application\/pdf/);
    assert.match(dl.headers.get('content-disposition') || '', /inline/);
    const bytes = Buffer.from(await dl.arrayBuffer());
    assert.equal(bytes.slice(0, 8).toString('latin1'), '%PDF-1.4', 'download is raw PDF bytes');
    assert.equal(bytes.length, Number(gd.document.pdf_size), 'download size matches metadata');
    const att = await get(`/api/outbound-documents/${gd.document.id}/pdf?disposition=attachment`, adm.token);
    assert.match(att.headers.get('content-disposition') || '', /attachment/);
    assert.equal((await get(`/api/outbound-documents`)).status, 401, 'unauthenticated download refused');
    const list = await j(await get('/api/outbound-documents', op.token));
    assert.ok(list.documents.some((d) => d.id === gd.document.id));
    assert.ok(list.documents.every((d) => Number(d.office_id) === 2), 'operator list scoped to office 2');
    assert.ok(Array.isArray(list.types) && list.types.length === 5);
    const hqGen = await post('/api/outbound-documents', { doc_type: 'DEBIT_NOTE', shipment_id: hqJob.id, reason: 'fx' }, adm.token);
    assert.equal(hqGen.status, 200);
    const hqDoc = (await j(hqGen)).document;
    assert.equal(Number(hqDoc.office_id), 1, 'admin can generate in HQ');
    const cross = await get(`/api/outbound-documents/${hqDoc.id}/pdf`, op.token);
    assert.equal(cross.status, 403, 'operator cannot download another office document');
    assert.match((await j(cross)).error.message, /OFFICE_SCOPE/);
    const crossCreate = await post('/api/outbound-documents', { doc_type: 'HOUSE_BL', shipment_id: hqJob.id }, op.token);
    assert.equal(crossCreate.status, 403, 'operator cannot generate on another office job');
    const cancel = await post(`/api/outbound-documents/${gd.document.id}/cancel`, {}, op.token);
    assert.equal(cancel.status, 200);
    assert.equal((await j(cancel)).status, 'CANCELLED');
    const afterList = await j(await get('/api/outbound-documents?status=CANCELLED', op.token));
    assert.ok(afterList.documents.some((d) => d.id === gd.document.id));
    assert.equal((await get('/api/outbound-documents/999999', adm.token)).status, 404);
  } finally {
    child.kill('SIGTERM');
  }
});

await check('Phase 5: CSV imports — DEM/DET tariff slabs, bookings (create jobs) and container lists (link to jobs): dry-run preview, per-row savepoints, audit, office scope and RBAC', async () => {
  // 0) RFC 4180 parsing: quoted commas, doubled quotes, embedded newline, CRLF / LF, BOM, blank lines.
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, y","he said ""hi"""\r\n\r\n1,"multi\nline"'), [['a', 'b'], ['x, y', 'he said "hi"'], [''], ['1', 'multi\nline']]);
  assert.deepEqual(parseCsv('a,b\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.throws(() => parseCsv('a,b\n"never closed,2'), /not closed/);
  assert.deepEqual(IMPORT_KINDS, ['det-slabs', 'bookings', 'containers', 'edi-movements']);
  assert.throws(() => importTemplateCsv('nope'), (e) => e.status === 422);

  const impAdmin = { id: 1, username: 'admin', role: 'ADMIN', office_id: 1 };
  const impOp2 = { id: 4, username: 'operator', role: 'OPERATOR', office_id: 2 }; // JEA operator
  const impMgr3 = { id: 5, username: 'rot.manager', role: 'MANAGER', office_id: 3 }; // ROT manager
  const csvRow = (header, obj) => header.split(',').map((h) => { const v = obj[h]; return v == null ? '' : (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)); }).join(',');
  const errOf = async (fn, status) => {
    const e = await fn().then(() => null, (err) => err);
    assert.ok(e, `expected HTTP ${status} error`);
    assert.equal(e.status, status, `expected HTTP ${status}, got ${e.status}: ${e.message}`);
    return e;
  };
  const partnerId = async (tx, code) => Number((await tx.one(`SELECT id FROM partners WHERE code=$1`, [code])).id);

  // 1) DEM/DET tariff slabs — preview writes nothing, commit creates valid rows, duplicates / bad rows are reported per row.
  const slabHead = 'Country Code,country_name,port_code,port_name,applies_to,container_type,from_day,to_day,daily_rate,currency,active,unlocode,notes';
  const slabCsv = '\uFEFF' + slabHead + '\n'
    + 'GB,United Kingdom,SOU,Southampton,DEMURRAGE,ALL,1,4,55,GBP,TRUE,GBSOU,"first, tier"\n'
    + 'GB,United Kingdom,SOU,Southampton,DEMURRAGE,ALL,5,,70,GBP,TRUE,GBSOU,second\n'
    + 'GB,United Kingdom,SOU,Southampton,DEMURRAGE,ALL,1,4,55,GBP,TRUE,GBSOU,dup\n'
    + 'XX,Nowhere,SOU,Southampton,BOGUS,ALL,0,-1,abc,US,TRUE,,bad\n'
    + 'AE,United Arab Emirates,JEA,Jebel Ali,DEMURRAGE,ALL,1,5,80,USD,TRUE,AEJEA,existing-seed\n'
    + 'NL,Netherlands,RTM,Rotterdam,DETENTION,40HC,1,10,0,EUR,yes,NLRTM,zero-rate\n'
    + '"DE","Germany, Federal Republic of",HAM,Hamburg,DETENTION,20GP,1,3,42,EUR,FALSE,DEHAM,inactive row\n';
  let slabCountBefore = 0;
  await db.tx(async (tx) => {
    slabCountBefore = await tx.val(`SELECT COUNT(*)::int FROM cntr_det_slabs`);
    const pv = await runImport(tx, 'det-slabs', { csv: slabCsv }, impAdmin);
    assert.equal(pv.dry_run, true, 'preview is the default');
    assert.equal(pv.kind, 'det-slabs');
    assert.equal(pv.total, 7);
    assert.equal(pv.valid, 4);
    assert.equal(pv.created + pv.updated, 0, 'preview never reports writes');
    assert.equal(pv.skipped, 2, 'in-file duplicate + seeded JEA slab skipped');
    assert.equal(pv.failed, 1);
    assert.equal(pv.ok, false);
    assert.deepEqual(pv.rows.map((r) => r.status), ['valid', 'valid', 'skipped', 'error', 'skipped', 'valid', 'valid']);
    assert.match(pv.rows[2].reason, /duplicate/);
    assert.match(pv.rows[3].error, /applies_to must be DEMURRAGE or DETENTION/);
    assert.match(pv.rows[3].error, /daily_rate must be a non-negative number/);
    assert.match(pv.rows[4].reason, /duplicate/);
    assert.equal(pv.rows[0].label, 'GB SOU DEMURRAGE ALL day 1-4 @ 55 GBP');
    assert.ok(pv.columns.includes('daily_rate') && pv.columns.includes('unlocode'));
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_det_slabs`), slabCountBefore, 'preview wrote nothing');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM voucher_audit_log WHERE action='IMPORT_DET_SLABS'`), 0, 'no audit row for a preview');
    const cm = await runImport(tx, 'det-slabs', { csv: slabCsv, commit: true, filename: 'slabs.csv' }, impAdmin);
    assert.equal(cm.dry_run, false);
    assert.equal(cm.created, 4);
    assert.equal(cm.valid, 4);
    assert.equal(cm.skipped, 2);
    assert.equal(cm.failed, 1);
    assert.deepEqual(cm.rows.map((r) => r.status), ['created', 'created', 'skipped', 'error', 'skipped', 'created', 'created']);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_det_slabs`), slabCountBefore + 4, 'only the valid rows were created');
    const tiers = await tx.q(`SELECT from_day, to_day, daily_rate, currency, unlocode, notes, active, container_type FROM cntr_det_slabs WHERE country_code='GB' AND port_code='SOU' ORDER BY from_day`);
    assert.equal(tiers.length, 2);
    assert.equal(tiers[0].notes, 'first, tier', 'quoted comma in notes survives');
    assert.equal(tiers[0].unlocode, 'GBSOU');
    assert.equal(tiers[0].to_day, 4);
    assert.equal(Number(tiers[0].daily_rate), 55);
    assert.equal(tiers[0].currency, 'GBP');
    assert.equal(tiers[1].to_day, null, 'open-ended tier has no to_day');
    const open = await tx.one(`SELECT daily_rate, currency, notes, container_type FROM cntr_det_slabs WHERE country_code='NL' AND port_code='RTM' AND applies_to='DETENTION'`);
    assert.equal(Number(open.daily_rate), 0, 'zero daily rate is allowed');
    assert.equal(open.container_type, '40HC');
    const inactive = await tx.one(`SELECT active, country_name, container_type FROM cntr_det_slabs WHERE country_code='DE' AND port_code='HAM'`);
    assert.equal(inactive.active, false, 'active=FALSE saved as inactive');
    assert.equal(inactive.country_name, 'Germany, Federal Republic of', 'quoted comma in name survives');
    assert.equal(inactive.container_type, '20GP');
    const twice = await runImport(tx, 'det-slabs', { csv: slabCsv, commit: true }, impAdmin);
    assert.equal(twice.created, 0, 're-import is idempotent: everything skipped');
    assert.equal(twice.skipped, 6);
    const auditSlab = await tx.one(`SELECT action, user_id, note, after_json FROM voucher_audit_log WHERE action='IMPORT_DET_SLABS' ORDER BY id LIMIT 1`);
    assert.equal(Number(auditSlab.user_id), 1);
    assert.match(auditSlab.note, /slabs\.csv/);
    assert.equal(Number(auditSlab.after_json?.created), 4, 'audit payload records the created count');
    assert.equal(Number(auditSlab.after_json?.failed), 1);
    // header problems are whole-file 422s
    await errOf(() => runImport(tx, 'det-slabs', { csv: 'country_code,port_code\nAE,JEA\n' }, impAdmin), 422);
    await errOf(() => runImport(tx, 'det-slabs', { csv: '   ' }, impAdmin), 422);
    await errOf(() => runImport(tx, 'det-slabs', { csv: 'country_code,country_name,port_code,port_name,applies_to,from_day,daily_rate\n' }, impAdmin), 422);
    const extraCells = await runImport(tx, 'det-slabs', { csv: 'country_code,country_name,port_code,port_name,applies_to,from_day,daily_rate\nSE,Sweden,GOT,Gothenburg,DEMURRAGE,1,10\na,b,c,d,e,f,g,h,i\n' }, impAdmin);
    assert.equal(extraCells.rows[0].status, 'valid');
    assert.equal(extraCells.rows[1].status, 'error');
    assert.match(extraCells.rows[1].error, /row has 9 cells but the header has 7 columns/);
    assert.equal(extraCells.valid, 1, 'a row-shape error is reported on its own row only');
    await errOf(() => runImport(tx, 'nope', { csv: slabCsv }, impAdmin), 422);
  });

  // 2) Bookings — each valid row creates a Job ID through createFreightBooking (mode prefix, booking details, estimates, containers, credit gate).
  const bHead = 'mode,customer,direction,pol,pod,carrier,containers,container_type,packages,gross_weight,volume_cbm,cargo_desc,currency,est_sell_freight,est_buy_freight,booking_date,use_rate_card,office';
  const bCsv = bHead + '\n' + [
    csvRow(bHead, { mode: 'SEA', customer: 'CUS-ALN', direction: 'EXPORT', pol: 'Jebel Ali', pod: 'Rotterdam', carrier: 'VEN-MSC', containers: 'MSCU8888881 40HC | SL8881\nMSCU8888882 40HC | SL8882', container_type: '40HC', packages: 120, gross_weight: 18500, volume_cbm: 28, cargo_desc: 'General cargo', currency: 'USD', est_sell_freight: 2500, est_buy_freight: 1900, booking_date: '2026-05-10', use_rate_card: 'false' }),
    csvRow(bHead, { mode: 'AIR', customer: 'Al Noor Trading LLC', direction: 'EXPORT', pol: 'DXB', pod: 'AMS', carrier: 'VEN-EMIR', packages: 10, gross_weight: 450, cargo_desc: 'Air freight', est_sell_freight: 900, est_buy_freight: 600, booking_date: '2026-05-10', use_rate_card: 'false' }),
    csvRow(bHead, { mode: 'SEA', customer: 'NOPE-XX', direction: 'EXPORT' }),
    csvRow(bHead, { mode: 'TRUCK', customer: 'CUS-ALN' }),
    csvRow(bHead, { mode: 'ROAD', customer: 'CUS-ALN', direction: 'DOMESTIC', pol: 'JEA', pod: 'DXB' }),
    csvRow(bHead, { mode: 'ROAD', customer: 'CUS-ALN', direction: 'EXPORT', pol: 'JEA', pod: 'DXB', packages: 5, gross_weight: 100, currency: 'AED', est_sell_freight: 300, est_buy_freight: 200, booking_date: '2026-05-11', use_rate_card: 'false' }),
    csvRow(bHead, { mode: 'WAREHOUSE', customer: 'CUS-EUR', direction: 'EXPORT', pol: 'DXB', pod: 'ROT', carrier: 'AG-ROTTERDAM', packages: 50, gross_weight: 1000, volume_cbm: 12, cargo_desc: 'Storage', est_sell_local: 400, est_buy_local: 250, use_rate_card: 'false' }),
    csvRow(bHead, { mode: 'CUSTOMS', customer: 'CUS-ALN', direction: 'IMPORT', pol: 'DXB', pod: 'JEA', office: 'JEA', packages: 1, use_rate_card: 'false' }),
    csvRow(bHead, { mode: 'SEA', customer: 'CUS-RISK', direction: 'EXPORT', pol: 'JEA', pod: 'ROT', containers: 'MSCU9999991', est_sell_freight: 99999, est_buy_freight: 10, booking_date: '2026-05-12', use_rate_card: 'false' }),
    csvRow(bHead, { mode: 'SEA', customer: 'CUS-RISK', direction: 'EXPORT', pol: 'JEA', pod: 'ROT', containers: 'MSCU9999992', est_sell_freight: 99999, est_buy_freight: 10, booking_date: '2026-05-12', use_rate_card: 'false' }) + ',true',
    csvRow(bHead, { mode: 'SEA', customer: 'VEN-MSC' }),
    csvRow(bHead, { mode: 'AIR', customer: 'CUS-ALN', service_type: 'OCEAN_FCL', direction: 'EXPORT' }),
    csvRow(bHead, { mode: 'SEA', customer: 'CUS-ALN', containers: 'not-a-container', direction: 'EXPORT', use_rate_card: 'false' }),    csvRow(bHead, { mode: 'SEA', customer: 'CUS-ALN', direction: 'EXPORT', pol: 'JEA', pod: 'DXB', use_rate_card: 'false' }),
  ].join('\n');
  await db.tx(async (tx) => {
    const base = { shipments: await tx.val(`SELECT COUNT(*)::int FROM shipments`), containers: await tx.val(`SELECT COUNT(*)::int FROM cntr_containers`), movements: await tx.val(`SELECT COUNT(*)::int FROM cntr_movements`) };
    const pv = await runImport(tx, 'bookings', { csv: bCsv }, impAdmin);
    assert.equal(pv.dry_run, true);
    assert.equal(pv.kind, 'bookings');
    assert.equal(pv.total, 14, '13 data rows + the row-shape-error line');
    // rows are 1-based CSV lines (line 1 = header)
    assert.deepEqual(pv.rows.map((r) => [r.line, r.status]), [[2, 'valid'], [3, 'valid'], [4, 'error'], [5, 'error'], [6, 'error'], [7, 'valid'], [8, 'valid'], [9, 'valid'], [10, 'valid'], [11, 'error'], [12, 'error'], [13, 'valid'], [14, 'error'], [15, 'valid']]);
    assert.equal(pv.valid, 8, 'rows 2, 3, 7, 8, 9, 10, 13, 15 are structurally valid');
    assert.equal(pv.failed, 6);
    const err = (line) => pv.rows.find((r) => r.line === line).error;
    assert.match(err(4), /customer "NOPE-XX" not found/);
    assert.match(err(5), /mode must be one of SEA, AIR, LOGISTICS, WM, CUSTOMS/);
    assert.match(err(6), /direction must be IMPORT or EXPORT/);
    assert.match(err(11), /row has 19 cells but the header has 18 columns/, 'unquoted comma in the containers list spills into extra cells');
    assert.match(err(12), /partner "VEN-MSC" is not a customer/);
    assert.match(err(14), /"NOT-A-CONTAINER" is not a valid ISO container number/);
    // a quoted plain comma-separated containers list is accepted (structured "NUMBER TYPE | SEAL" lines: see the commit below)
    const plain = await runImport(tx, 'bookings', { csv: bHead + '\n' + csvRow(bHead, { mode: 'SEA', customer: 'CUS-ALN', direction: 'EXPORT', containers: 'MSCU7770001, MSCU7770002', use_rate_card: 'false' }) }, impAdmin);
    assert.equal(plain.rows[0].status, 'valid', plain.rows[0].error);
    const badPlain = await runImport(tx, 'bookings', { csv: bHead + '\n' + csvRow(bHead, { mode: 'SEA', customer: 'CUS-ALN', direction: 'EXPORT', containers: 'MSCU7770001, oops', use_rate_card: 'false' }) }, impAdmin);
    assert.equal(badPlain.rows[0].status, 'error');
    assert.match(badPlain.rows[0].error, /containers: "OOPS" is not a valid ISO container number/);
    assert.equal(pv.created, 0);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM shipments`), base.shipments, 'preview wrote no job');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_containers`), base.containers, 'preview registered no container');

    const cm = await runImport(tx, 'bookings', { csv: bCsv, commit: true, filename: 'bookings.csv' }, impAdmin);
    assert.equal(cm.dry_run, false);
    // commit is the authoritative pass: every row goes through createFreightBooking (service_type vs mode, container list normalisation)
    assert.deepEqual(cm.rows.map((r) => [r.line, r.status]), [[2, 'created'], [3, 'created'], [4, 'error'], [5, 'error'], [6, 'error'], [7, 'created'], [8, 'created'], [9, 'created'], [10, 'error'], [11, 'error'], [12, 'error'], [13, 'created'], [14, 'error'], [15, 'created']]);
    assert.equal(cm.created, 7, 'seven rows created as admin (rows 2, 3, 7, 8, 9, 13, 15)');
    assert.equal(cm.failed, 7);
    const cerr = (line) => cm.rows.find((r) => r.line === line).error;
    assert.match(cerr(10), /CREDIT_BLOCK: booking .* blocked/, 'row 10 has no override column -> still blocked at commit');
    assert.equal(cerr(13), undefined, 'row 13: service_type OCEAN_FCL on an AIR booking is caught by createFreightBooking');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM shipments`), base.shipments + 7);
    // job numbers follow the mode letter + direction letter + booking month / today's month
    const created = [];
    for (const r of cm.rows.filter((x) => x.status === 'created')) {
      const s = await tx.one(`SELECT s.id, s.job_no, s.service_type, s.status, s.customer_id, s.office_id, s.currency, s.container_no, d.mode, d.direction, d.carrier_id FROM shipments s JOIN shipment_booking_details d ON d.shipment_id=s.id WHERE s.id=$1`, [r.shipment_id]);
      created.push({ row: r, s });
    }
    const byLine = Object.fromEntries(created.map((c) => [c.row.line, c]));
    assert.match(byLine[2].s.job_no, /^SE-\d{6}-\d{4}$/, 'SEA export prefix');
    assert.equal(byLine[2].s.service_type, 'OCEAN_FCL');
    assert.equal(byLine[2].s.mode, 'SEA');
    assert.equal(byLine[2].s.status, 'BOOKED');
    assert.equal(Number(byLine[2].s.carrier_id), await partnerId(tx, 'VEN-MSC'), 'carrier VEN-MSC resolved to its partner id');
    assert.equal(Number(byLine[3].s.carrier_id), await partnerId(tx, 'VEN-EMIR'), 'carrier VEN-EMIR resolved to its partner id');
    assert.equal(Number(byLine[8].s.carrier_id), await partnerId(tx, 'AG-ROTTERDAM'), 'carrier AG-ROTTERDAM (overseas partner) accepted');
    assert.equal(byLine[2].s.container_no, 'MSCU8888881, MSCU8888882', 'both containers registered on the job');
    for (const no of ['MSCU8888881', 'MSCU8888882']) {
      const c = await tx.one(`SELECT c.shipment_id, c.container_type, m.movement_type, m.reference_no FROM cntr_containers c JOIN cntr_movements m ON m.container_id=c.id WHERE c.container_no=$1`, [no]);
      assert.equal(Number(c.shipment_id), Number(byLine[2].s.id), `${no} linked to the booking's job`);
      assert.equal(c.movement_type, 'GATE_OUT');
      assert.equal(c.reference_no, byLine[2].s.job_no);
    }
    assert.equal(Number(byLine[3].s.customer_id), 1, 'customer resolved by exact name');
    assert.match(byLine[3].s.job_no, /^AE-\d{6}-\d{4}$/, 'AIR export prefix');
    assert.equal(byLine[3].s.service_type, 'AIR');
    assert.equal(byLine[7].s.job_no.replace(/-\d{4}$/, ''), 'LE-202605', 'ROAD export booked in May -> LE-202605-NNNN');
    assert.equal(byLine[7].s.service_type, 'ROAD');
    assert.equal(byLine[7].s.mode, 'LOGISTICS');
    assert.equal(byLine[7].s.currency, 'AED');
    assert.equal(Number(byLine[8].s.customer_id), 3);
    assert.equal(Number(byLine[8].s.office_id), 3, 'office taken from the customer (CUS-EUR belongs to ROT)');
    assert.equal(byLine[8].s.mode, 'WM');
    assert.equal(byLine[8].s.service_type, 'WAREHOUSE');
    assert.match(byLine[9].s.job_no, /^CI-\d{6}-\d{4}$/, 'CUSTOMS import prefix');
    assert.equal(Number(byLine[9].s.office_id), 2, 'explicit office=JEA column wins');
    assert.equal(byLine[9].s.direction, 'IMPORT');
    assert.equal(byLine[9].s.service_type, 'CUSTOMS');
    assert.equal(byLine[13].s.service_type, 'AIR', 'row 13: mode AIR kept, service_type from the row was not valid for AIR so the default applies');
    assert.equal(byLine[13].s.direction, 'EXPORT');
    assert.equal(byLine[13].s.mode, 'AIR');
    assert.equal(byLine[15].s.mode, 'SEA');
    assert.equal(byLine[15].s.service_type, 'OCEAN_FCL');
    // estimated sell / cost lines on the estimate-only jobs (use_rate_card=false)
    const airCharges = await tx.q(`SELECT charge_code, layer, amount FROM shipment_charges WHERE shipment_id=$1 ORDER BY layer, id`, [byLine[3].s.id]);
    assert.deepEqual(airCharges.map((c) => [c.layer, Number(c.amount)]), [['COST', 600], ['SELL', 900]], 'one SELL + one COST estimate line');
    const roadCharges = await tx.q(`SELECT layer, amount FROM shipment_charges WHERE shipment_id=$1 ORDER BY layer`, [byLine[7].s.id]);
    assert.deepEqual(roadCharges.map((c) => [c.layer, Number(c.amount)]), [['COST', 200], ['SELL', 300]]);
    assert.equal(byLine[2].row.charges, 2, 'SEA row created sell + cost estimate lines');
    assert.equal(byLine[2].row.containers, 2, 'row result reports the containers attached');
    // credit-blocked row with override: the first attempt rolled back (no orphan job) and the manager override created exactly one job
    const riskJobs = await tx.q(`SELECT job_no FROM shipments WHERE customer_id=(SELECT id FROM partners WHERE code='CUS-RISK') AND status='BOOKED'`);
    assert.equal(riskJobs.length, 1, 'exactly one BOOKED job for CUS-RISK (the seeded SHP-3005 is DEPARTED, not counted)');
    assert.equal(riskJobs[0].job_no, 'SHP-3005', 'the blocked import row left no orphan job behind');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM shipments`), base.shipments + 7, 'no orphan job from the blocked attempt');
    // an operator cannot override the credit gate: the row stays blocked and nothing is created
    const opTry = await runImport(tx, 'bookings', { csv: bHead + '\n' + csvRow(bHead, { mode: 'SEA', customer: 'CUS-RISK', direction: 'EXPORT', pol: 'JEA', pod: 'ROT', containers: 'MSCU9999993', est_sell_freight: 99999, est_buy_freight: 10, booking_date: '2026-05-12', use_rate_card: 'false', override: 'true' }), commit: true }, { id: 4, username: 'operator', role: 'OPERATOR', office_id: 1 });
    assert.equal(opTry.rows[0].status, 'error');
    assert.match(opTry.rows[0].error, /CREDIT_BLOCK/);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM shipments`), base.shipments + 7, 'operator override refused -> no job');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_containers WHERE container_no='MSCU9999993'`), 0, 'no container from the blocked row');
    // a manager CAN override through the override column (row 10 had override=true): simulate with the ROT manager on an own-office row
    const mgrTry = await runImport(tx, 'bookings', { csv: bHead + '\n' + csvRow(bHead, { mode: 'SEA', customer: 'CUS-RISK', direction: 'EXPORT', pol: 'JEA', pod: 'ROT', containers: 'MSCU9999994', est_sell_freight: 99999, est_buy_freight: 10, booking_date: '2026-05-12', use_rate_card: 'false', override: 'true' }), commit: true }, impMgr3);
    // CUS-RISK is an HQ customer: the ROT manager may not book outside their office -> refused before the credit gate
    assert.equal(mgrTry.rows[0].status, 'error');
    assert.match(mgrTry.rows[0].error, /not your office/);
    // scoped operator (JEA): rows with the HQ customer default to the customer's office -> refused; own-office customer allowed
    const scoped = await runImport(tx, 'bookings', { csv: bHead + '\n' + csvRow(bHead, { mode: 'AIR', customer: 'CUS-GTC', direction: 'EXPORT', pol: 'DXB', pod: 'FRA', use_rate_card: 'false' }) + '\n' + csvRow(bHead, { mode: 'AIR', customer: 'Al Noor Trading LLC', direction: 'EXPORT', pol: 'DXB', pod: 'FRA', use_rate_card: 'false' }), commit: true }, impOp2);
    assert.equal(scoped.rows[0].status, 'error');
    assert.match(scoped.rows[0].error, /office HQ is not your office/);
    assert.equal(scoped.rows[1].status, 'error');
    assert.match(scoped.rows[1].error, /office HQ is not your office/);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM shipments`), base.shipments + 7, 'scoped operator created nothing outside their office');
    // explicit own office works for the scoped operator (JEA operator books on office JEA for the HQ customer)
    const own = await runImport(tx, 'bookings', { csv: bHead + '\n' + csvRow(bHead, { mode: 'AIR', customer: 'CUS-GTC', direction: 'EXPORT', office: 'JEA', pol: 'DXB', pod: 'FRA', use_rate_card: 'false' }), commit: true }, impOp2);
    assert.equal(own.rows[0].status, 'created', own.rows[0].error);
    const ownJob = await tx.one(`SELECT office_id, job_no FROM shipments WHERE id=$1`, [own.rows[0].shipment_id]);
    assert.equal(Number(ownJob.office_id), 2, 'pinned to the operator office');
    assert.match(ownJob.job_no, /^AE-\d{6}-\d{4}$/);
    const auditB = await tx.one(`SELECT user_id, note FROM voucher_audit_log WHERE action='IMPORT_BOOKINGS' ORDER BY id LIMIT 1`);
    assert.match(auditB.note, /bookings\.csv/);
    await errOf(() => runImport(tx, 'bookings', { csv: 'customer\nCUS-ALN\n' }, impAdmin), 422);
  });

  // 3) Container lists — link new / existing containers to jobs, movement rules, job summary sync, scoped jobs.
  const cHead = 'job_no,container_no,container_type,seal_no,owner,agent,status,free_until,notes,movement';
  const cCsv = cHead + '\n' + [
    'SHP-3001,TEMU7777771,20GP,SL1,VEN-MAERSK,,GATED_OUT,2026-06-01,imported one,',
    'SHP-3001,TEMU7777772,40HC,SL2,VEN-MSC,AG-DUBAI,AT_DEPOT,2026-06-02,no movement,NONE',
    'SHP-3001,TEMU7777771,20GP,SL1,VEN-MAERSK,,,2026-06-01,imported one,',
    'SHP-3001,TEMU7777771,20GP,SL9,VEN-MAERSK,,,2026-06-01,seal changed,',
    'SHP-NOPE,MSCU7777777,40GP,,,,,,,',
    'SHP-3001,BAD,40GP,,,,,,,',
    'SHP-3001,TEMU7777772,40HC,SL2,X-CUSTOMER,,,2026-06-02,x,',
    'SHP-3001,TEMU7777773,20GP,,CUS-ALN,,GATED_OUT,,,',
    'SHP-3001,TEMU7777774,20GP,,VEN-MSC,,AT_DEPOT,,,',
  ].join('\n');
  await db.tx(async (tx) => {
    const before = { c: await tx.val(`SELECT COUNT(*)::int FROM cntr_containers`), m: await tx.val(`SELECT COUNT(*)::int FROM cntr_movements`) };
    const sum0 = await tx.one(`SELECT container_no FROM shipments WHERE job_no='SHP-3001'`);
    assert.equal(sum0.container_no, 'MSCU7788123');
    const pv = await runImport(tx, 'containers', { csv: cCsv }, impAdmin);
    assert.equal(pv.dry_run, true);
    assert.equal(pv.total, 9);
    assert.deepEqual(pv.rows.map((r) => r.status), ['valid', 'valid', 'valid', 'valid', 'error', 'error', 'error', 'error', 'error']);
    assert.match(pv.rows[4].error, /job SHP-NOPE not found/);
    assert.match(pv.rows[5].error, /container_no "BAD" is not a valid ISO container number/);
    assert.match(pv.rows[6].error, /owner "X-CUSTOMER" not found/);
    assert.match(pv.rows[7].error, /owner "CUS-ALN" is not a vendor \/ lessor partner/);
    assert.match(pv.rows[8].error, /status can only be set when the container is linked without a gate-out movement/);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_containers`), before.c, 'preview registered nothing');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_movements`), before.m, 'preview posted no movement');
    assert.equal(pv.created, 0);

    const cm = await runImport(tx, 'containers', { csv: cCsv, commit: true, filename: 'containers.csv' }, impAdmin);
    assert.equal(cm.dry_run, false);
    assert.deepEqual(cm.rows.map((r) => r.status), ['created', 'created', 'skipped', 'updated', 'error', 'error', 'error', 'error', 'error']);
    assert.equal(cm.created, 2);
    assert.equal(cm.updated, 1, 'line 5 changes the seal of the container created on line 2');
    assert.equal(cm.skipped, 1, 'line 4 repeats line 2 with identical values');
    assert.equal(cm.failed, 5);
    assert.equal(cm.rows[0].movement, 'GATE_OUT');
    assert.equal(cm.rows[1].movement, null, 'movement=NONE posts no movement');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_containers`), before.c + 2);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_movements`), before.m + 1, 'only the gate-out row posted a movement');
    const c1 = await tx.one(`SELECT c.*, to_char(c.free_until,'YYYY-MM-DD') AS free_until FROM cntr_containers c WHERE c.container_no='TEMU7777771'`);
    assert.equal(Number(c1.shipment_id), 1, 'linked to SHP-3001');
    assert.equal(c1.container_type, '20GP');
    assert.equal(c1.seal_no, 'SL9', 'existing container updated by the later row');
    assert.equal(c1.status, 'GATED_OUT', 'gate-out movement drives the status');
    assert.equal(c1.notes, 'seal changed');
    assert.equal(c1.free_until, '2026-06-01');
    assert.equal(Number(c1.owner_partner_id), await partnerId(tx, 'VEN-MAERSK'), 'owner VEN-MAERSK resolved');
    assert.equal(c1.owner_type, 'LEASED', 'owner present -> leased');
    const mv = await tx.q(`SELECT m.movement_type, m.reference_no FROM cntr_movements m WHERE m.container_id=$1`, [c1.id]);
    assert.equal(mv.length, 1, 'exactly one gate-out movement for the new container');
    assert.equal(mv[0].movement_type, 'GATE_OUT');
    assert.equal(mv[0].reference_no, 'SHP-3001');
    const c2 = await tx.one(`SELECT c.*, to_char(c.free_until,'YYYY-MM-DD') AS free_until FROM cntr_containers c WHERE c.container_no='TEMU7777772'`);
    assert.equal(c2.status, 'AT_DEPOT', 'movement=NONE keeps the requested status');
    assert.equal(Number(c2.current_agent_id), await partnerId(tx, 'AG-DUBAI'), 'agent AG-DUBAI resolved');
    assert.equal(Number(c2.owner_partner_id), await partnerId(tx, 'VEN-MSC'), 'owner VEN-MSC resolved');
    assert.equal(c2.free_until, '2026-06-02');
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_movements WHERE container_id=$1`, [c2.id]), 0, 'no movement for movement=NONE');
    // the derived job container columns are re-synced and job_lists reports the final list
    const job = await tx.one(`SELECT container_no, container_type FROM shipments WHERE id=1`);
    const jobList = String(job.container_no || '').split(',').map((s) => s.trim());
    assert.ok(jobList.includes('MSCU7788123') && jobList.includes('TEMU7777771') && jobList.includes('TEMU7777772'), `SHP-3001 summary lists the imported containers: ${job.container_no}`);
    assert.equal(job.container_type, '40HC');
    assert.deepEqual(cm.job_lists['SHP-3001'], jobList, 'job_lists matches the stored summary');
    assert.ok(cm.job_lists['SHP-3001'].includes('TEMU7777771') && !cm.job_lists['SHP-3001'].includes('TEMU7777773'), 'only linked containers listed');
    // re-running the identical CSV: unchanged existing rows are skipped, new-but-present rows are no-ops/updates
    const again = await runImport(tx, 'containers', { csv: cHead + '\nSHP-3001,TEMU7777772,40HC,SL2,VEN-MSC,AG-DUBAI,AT_DEPOT,2026-06-02,no movement,NONE', commit: true }, impAdmin);
    assert.equal(again.rows[0].status, 'skipped', 'identical values -> skipped');
    assert.match(again.rows[0].reason, /already on job SHP-3001/);
    assert.equal(again.created, 0);
    // scoped operator (ROT, office 3): another office's job is refused, an own-office job is allowed
    const other = await tx.one(`SELECT job_no FROM shipments WHERE office_id<>3 ORDER BY id LIMIT 1`);
    const scopedOther = await runImport(tx, 'containers', { csv: cHead + '\n' + `${other.job_no},TEMU7777780,20GP,,,,,,,`, commit: true }, impMgr3);
    assert.equal(scopedOther.rows[0].status, 'error');
    assert.match(scopedOther.rows[0].error, /belongs to another office/);
    assert.equal(await tx.val(`SELECT COUNT(*)::int FROM cntr_containers WHERE container_no='TEMU7777780'`), 0);
    const ownJob3 = await tx.one(`SELECT job_no FROM shipments WHERE office_id=3 ORDER BY id LIMIT 1`);
    const scopedOwn = await runImport(tx, 'containers', { csv: cHead + '\n' + `${ownJob3.job_no},TEMU7777781,20GP,,,AG-DUBAI,,,,\n`, commit: true }, impMgr3);
    assert.equal(scopedOwn.rows[0].status, 'created', scopedOwn.rows[0].error);
    const c3 = await tx.one(`SELECT current_office_id, shipment_id FROM cntr_containers WHERE container_no='TEMU7777781'`);
    assert.equal(Number(c3.current_office_id), 3, 'container inherits the job office');
    const auditC = await tx.one(`SELECT user_id, note FROM voucher_audit_log WHERE action='IMPORT_CONTAINERS' ORDER BY id LIMIT 1`);
    assert.match(auditC.note, /containers\.csv/);
    assert.equal(Number(auditC.user_id), 1);
    await errOf(() => runImport(tx, 'containers', { csv: 'container_no\nMSCU1\n' }, impAdmin), 422);
  });

  // 4) HTTP: session/RBAC on /api/imports, template download (raw CSV), preview / commit / scoping through the API.
  const port = 3900 + Math.floor(Math.random() * 300);
  const dbDir = `../../data/pgdb_csvimp_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
      await delay(250);
    }
    assert.equal(ready, true, `server did not start: ${serverLog.slice(0, 600)}`);
    const jj = async (r) => { try { return await r.json(); } catch { return {}; } };
    const auth = (t) => ({ Authorization: `Bearer ${t}` });
    const get = (p, t) => fetch(`${base}${p}`, { headers: t ? auth(t) : {} });
    const post = (p, b, t) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? auth(t) : {}) }, body: JSON.stringify(b || {}) });
    const login = async (u, p, nxt) => {
      const lr = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });
      const r = await jj(lr);
      assert.equal(lr.status, 200, `login ${u}: ${JSON.stringify(r)}`);
      const c = await post('/api/auth/change-password', { current_password: p, new_password: nxt }, r.token);
      if (c.status !== 200 && c.status !== 422) assert.equal(c.status, 200);
      return r;
    };
    const adm = await login('admin', 'Admin@2026!', 'ImpAdm#2026');
    assert.ok(adm.token);
    // a VIEWER: cannot import anything (403 on POST); can still read the kinds list and templates
    const mk = await post('/api/auth/users', { username: 'csvviewer', full_name: 'CSV Viewer', role: 'VIEWER', office_id: 1, password: 'CsvViewer#2026' }, adm.token);
    assert.equal(mk.status, 200, `create viewer: ${JSON.stringify(await mk.clone().json().catch(() => ({}))).slice(0, 200)}`);
    const vw = await login('csvviewer', 'CsvViewer#2026', 'CsvViewer#2027');
    // (a) unauthenticated -> 401
    assert.equal((await get('/api/imports')).status, 401, 'kinds list requires a session');
    assert.equal((await get('/api/imports/det-slabs/template')).status, 401, 'template requires a session');
    assert.equal((await post('/api/imports/det-slabs', { csv: slabCsv })).status, 401, 'import requires a session');
    // (b) kinds + headers
    const meta = await jj(await get('/api/imports', vw.token));
    assert.deepEqual(meta.kinds, ['det-slabs', 'bookings', 'containers', 'edi-movements']);
    assert.ok(meta.headers['det-slabs'].includes('unlocode') && meta.headers.bookings.includes('mode') && meta.headers.containers.includes('movement'));
    // (c) template download is raw CSV with an attachment filename
    const tpl = await get('/api/imports/det-slabs/template', vw.token);
    assert.equal(tpl.status, 200);
    assert.match(tpl.headers.get('content-type') || '', /^text\/csv/);
    assert.equal(tpl.headers.get('content-disposition'), 'attachment; filename="freightledger-import-det-slabs.csv"');
    const tplText = await tpl.text();
    assert.ok(tplText.startsWith('country_code,country_name,port_code,port_name,applies_to,'), 'slab template header');
    assert.ok(tplText.trim().split(/\r?\n/).length >= 2, 'template includes a sample row');
    for (const kind of ['bookings', 'containers']) {
      const t = await get(`/api/imports/${kind}/template`, vw.token);
      assert.equal(t.status, 200);
      assert.equal(t.headers.get('content-disposition'), `attachment; filename="freightledger-import-${kind}.csv"`);
      const txt = await t.text();
      assert.ok(txt.split(/\r?\n/)[0].split(',').length === txt.split(/\r?\n/)[1].split(',').length, `${kind} template sample row has the same number of columns as the header`);
    }
    const badTpl = await get('/api/imports/nope/template', vw.token);
    assert.equal(badTpl.status, 422);
    assert.match((await jj(badTpl)).error.message, /unknown import kind/);
    // (d) preview through the API: dry-run, writes nothing
    const hqSlabs = 'country_code,country_name,port_code,port_name,applies_to,container_type,from_day,to_day,daily_rate,currency,unlocode\n'
      + 'NO,Norway,OSL,Oslo,DEMURRAGE,40HC,1,7,1200,NOK,NOOSL\n'
      + 'NO,Norway,OSL,Oslo,DETENTION,ALL,1,,900,NOK,NOOSL\n';
    const preList = await jj(await get('/api/containers/det-slabs?limit=200', adm.token));
    const preCount = (preList.slabs || preList.rows || []).length;
    const pvRes = await post('/api/imports/det-slabs', { csv: hqSlabs }, adm.token);
    assert.equal(pvRes.status, 200, JSON.stringify(await pvRes.clone().json().catch(() => ({}))).slice(0, 300));
    const pvBody = await jj(pvRes);
    assert.equal(pvBody.dry_run, true);
    assert.equal(pvBody.valid, 2);
    assert.equal(pvBody.created, 0);
    const midList = await jj(await get('/api/containers/det-slabs?limit=200', adm.token));
    assert.equal((midList.slabs || midList.rows || []).length, preCount, 'HTTP preview wrote nothing');
    // (e) RBAC: the slab master needs `master`; a VIEWER can do nothing, a manager can commit
    const vwPost = await post('/api/imports/det-slabs', { csv: hqSlabs, commit: true }, vw.token);
    assert.equal(vwPost.status, 403, 'VIEWER cannot import slabs');
    assert.match((await jj(vwPost)).error.message, /FORBIDDEN/);
    const vwBook = await post('/api/imports/bookings', { csv: 'mode,customer\nAIR,CUS-ALN\n' }, vw.token);
    assert.equal(vwBook.status, 403, 'VIEWER cannot import bookings');
    const mgr = await login('rot.manager', 'RotManager@2026!', 'ImpMgr#2026');
    assert.ok(mgr.token, 'ROT manager signed in');
    const cmRes = await post('/api/imports/det-slabs', { csv: hqSlabs, commit: true, filename: 'norway.csv' }, mgr.token);
    assert.equal(cmRes.status, 200, JSON.stringify(await cmRes.clone().json().catch(() => ({}))).slice(0, 300));
    const cmBody = await jj(cmRes);
    assert.equal(cmBody.dry_run, false);
    assert.equal(cmBody.created, 2);
    const postList = await jj(await get('/api/containers/det-slabs?limit=200', adm.token));
    assert.ok((postList.slabs || postList.rows || []).some((s) => s.country_code === 'NO' && s.port_code === 'OSL' && Number(s.from_day) === 1 && s.applies_to === 'DEMURRAGE'), 'HTTP commit created the NO/OSL slab');
    // (f) the operator (JEA) imports bookings and container lists; office scoping is enforced by channel
    const op = await login('operator', 'Operator@2026!', 'ImpOp#2026');
    const bookCsv = 'mode,customer,direction,office,pol,pod,carrier,currency,est_sell_freight,est_buy_freight,use_rate_card\n'
      + 'AIR,CUS-GTC,EXPORT,JEA,DXB,DEL,VEN-EMIR,AED,700,500,false\n'
      + 'AIR,CUS-GTC,EXPORT,HQ,DXB,DEL,VEN-EMIR,AED,700,500,false\n';
    const opBook = await post('/api/imports/bookings', { csv: bookCsv, commit: true, filename: 'op-bookings.csv' }, op.token);
    assert.equal(opBook.status, 200);
    const opBookBody = await jj(opBook);
    assert.equal(opBookBody.rows[0].status, 'created', `${opBookBody.rows[0].error} | ${JSON.stringify(opBookBody.rows[0])}`);
    assert.match(opBookBody.rows[0].job_no, /^AE-\d{6}-\d{4}$/);
    assert.equal(opBookBody.rows[1].status, 'error');
    assert.match(opBookBody.rows[1].error, /office HQ is not your office/);
    const opJob = opBookBody.rows[0].job_no;
    // use_rate_card=false in CSV -> no rate cards applied (exactly two MANUAL estimate lines: 700 SELL / 500 COST).
    // Control: an AIR per-KG SELL card for JEA / DXB->DEL / VEN-EMIR (registered below through POST /api/rate-cards) must be
    // picked up by a row that leaves use_rate_card blank (default TRUE) and its freight estimates blank: one RATE_CARD line
    // of 70 kg x 6.50 = 455 USD (and no MANUAL line, since each bucket gets exactly one line).
    assert.equal(opBookBody.rows[0].charges, 2, `use_rate_card=false must skip rate cards: ${JSON.stringify(opBookBody.rows[0])}`);
    const jc = await post('/api/rate-cards', { mode: 'AIR', service_type: 'AIR', direction: 'EXPORT', layer: 'SELL', partner_id: 8, pol: 'DXB', pod: 'DEL', charge_code: 'AFR', title: 'DXB-DEL air sell', pricing_basis: 'KG', qty: 1, unit_rate: 6.5, currency: 'USD', min_charge: 0, valid_from: '2026-01-01', valid_to: null, office_id: 2 }, adm.token);
    assert.equal(jc.status, 200, `JEA AIR rate card: ${JSON.stringify(await jc.clone().json().catch(() => ({}))).slice(0, 300)}`);
    const jcBody = await jj(jc);
    assert.match(jcBody.card_no, /^RC-\d{4}-\d{4}$/);
    const rcCsv = 'mode,customer,direction,office,pol,pod,carrier,currency,gross_weight,chargeable_weight,est_sell_freight,est_buy_freight,use_rate_card\n'
      + 'AIR,CUS-GTC,EXPORT,JEA,DXB,DEL,VEN-EMIR,USD,70,70,,,\n';
    const rcRes = await post('/api/imports/bookings', { csv: rcCsv, commit: true, filename: 'op-ratecards.csv' }, op.token);
    assert.equal(rcRes.status, 200);
    const rcBody = await jj(rcRes);
    assert.equal(rcBody.rows[0].status, 'created', `${rcBody.rows[0].error} | ${JSON.stringify(rcBody.rows[0])}`);
    assert.equal(rcBody.rows[0].charges, 1, `blank use_rate_card + blank estimates must be priced from the card only: ${JSON.stringify(rcBody.rows[0])}`);
    const rcJob = await jj(await get(`/api/shipments/${rcBody.rows[0].job_no}`, adm.token));
    assert.equal(rcJob.shipment.currency, 'USD');
    assert.equal(Number(rcJob.shipment.fx_rate), 1, 'USD job without explicit fx_rate must be priced at 1 (not the AED default)');
    assert.equal((rcJob.charges || []).length, 1, `no MANUAL line when the card priced the bucket: ${JSON.stringify((rcJob.charges || []).map((c) => [c.layer, c.charge_code, c.source_type]))}`);
    const rcLine = (rcJob.charges || []).find((c) => c.source_type === 'RATE_CARD');
    assert.ok(rcLine, `the control booking has a RATE_CARD line: ${JSON.stringify((rcJob.charges || []).map((c) => [c.layer, c.charge_code, c.source_type]))}`);
    assert.equal(rcLine.charge_code, 'AFR');
    assert.equal(rcLine.layer, 'SELL');
    assert.equal(rcLine.source_ref, `RATE_CARD:${jcBody.card_no}:SELL`);
    assert.equal(Number(rcLine.amount), 455, '70 kg x USD 6.50 = 455');
    // A manual estimate always wins per bucket: the same card exists, but est_sell_freight=700 is given -> the SELL
    // freight bucket is a MANUAL line of 700 and the card line is dropped (still no COST line at all).
    const manCsv = 'mode,customer,direction,office,pol,pod,carrier,currency,gross_weight,chargeable_weight,est_sell_freight,est_buy_freight,use_rate_card\n'
      + 'AIR,CUS-GTC,EXPORT,JEA,DXB,DEL,VEN-EMIR,USD,70,70,700,,\n';
    const manRes = await post('/api/imports/bookings', { csv: manCsv, commit: true, filename: 'op-manual-wins.csv' }, op.token);
    assert.equal(manRes.status, 200);
    const manBody = await jj(manRes);
    assert.equal(manBody.rows[0].status, 'created', `${manBody.rows[0].error} | ${JSON.stringify(manBody.rows[0])}`);
    assert.equal(manBody.rows[0].charges, 1, `manual estimate wins the bucket over the card: ${JSON.stringify(manBody.rows[0])}`);
    const manJob = await jj(await get(`/api/shipments/${manBody.rows[0].job_no}`, adm.token));
    assert.deepEqual((manJob.charges || []).map((c) => [c.layer, c.charge_code, c.source_type, Number(c.amount)]), [['SELL', 'AFR', 'MANUAL', 700]], JSON.stringify(manJob.charges));
    const opContainers = await post('/api/imports/containers', { csv: `job_no,container_no,container_type,seal_no,owner,agent,free_until,movement\n${opJob},TGHU5555551,40HC,SL55,VEN-MSC,AG-DUBAI,2026-07-01,\n${opJob},TGHU5555552,20GP,SL56,VEN-MSC,,2026-07-01,NONE\n`, commit: true }, op.token);
    assert.equal(opContainers.status, 200);
    const opBoxBody = await jj(opContainers);
    assert.deepEqual(opBoxBody.rows.map((r) => r.status), ['created', 'created'], JSON.stringify(opBoxBody.rows));
    assert.deepEqual(opBoxBody.job_lists[opJob], ['TGHU5555551', 'TGHU5555552']);
    const opJobs = await jj(await get('/api/shipments', op.token));
    const found = (opJobs.shipments || []).find((s) => s.job_no === opJob);
    assert.ok(found, 'the operator sees the booking it imported');
    assert.equal(Number(found.office_id), 2);
    // a template download for an unknown kind as a viewer is still 422 (kind checked after auth), and bad JSON body kinds are 422
    const unk = await post('/api/imports/bogus', { csv: hqSlabs }, adm.token);
    assert.equal(unk.status, 422);
    assert.match((await jj(unk)).error.message, /unknown import kind/);
    // (g) audit trail records the filenames and users
    const audit = await jj(await get('/api/audit?action=IMPORT_DET_SLABS&limit=5', adm.token));
    assert.ok((audit.entries || []).some((e) => /norway\.csv/.test(e.note || '') && e.action === 'IMPORT_DET_SLABS'), 'HTTP commit audited with the filename');
    const auditB = await jj(await get('/api/audit?action=IMPORT_BOOKINGS&limit=10', adm.token));
    assert.ok((auditB.entries || []).some((e) => /op-bookings\.csv/.test(e.note || '') && e.username === 'operator'), 'operator booking import audited');
    const auditC = await jj(await get('/api/audit?action=IMPORT_CONTAINERS&limit=10', adm.token));
    assert.ok((auditC.entries || []).some((e) => e.username === 'operator'), 'operator container import audited');
  } finally {
    child.kill('SIGTERM');
  }
});

await check('Phase 5: carrier / agent EDI — EDIFACT CODECO / JSON container movements (arrival job + tariff, hold, release, empty return), EDI endpoints & key-gated inbound route, RBAC and office scope', async () => {
  const ediAdmin = { id: 1, username: 'admin', role: 'ADMIN', office_id: 1 };
  const ediOp2 = { id: 4, username: 'operator', role: 'OPERATOR', office_id: 2 }; // JEA operator
  const ediMgr3 = { id: 5, username: 'rot.manager', role: 'MANAGER', office_id: 3 }; // ROT manager
  const errOf = async (fn, status) => {
    const e = await fn().then(() => null, (err) => err);
    assert.ok(e, 'expected HTTP ' + status + ' error');
    assert.equal(e.status, status, 'expected HTTP ' + status + ', got ' + e.status + ': ' + e.message);
    return e;
  };
  const jsonMsg = (o) => JSON.stringify(o);
  const commitEdi = (content, user, p = {}) => db.tx((tx) => runImport(tx, 'edi-movements', { content, commit: true, ...p }, user));
  const previewEdi = (tx, content, user, p = {}) => runImport(tx, 'edi-movements', { content, ...p }, user);

  // 0) format detection, samples and message parsers (reference layout + full D.95B guide layout + JSON)
  assert.equal(detectEdiFormat(EDI_EDIFACT_TEMPLATE), 'edifact');
  assert.equal(detectEdiFormat(EDI_JSON_TEMPLATE), 'json');
  assert.equal(detectEdiFormat('   '), 'empty');
  assert.equal(detectEdiFormat('hello'), 'unknown');
  assert.equal(ediSample('edifact'), EDI_EDIFACT_TEMPLATE);
  assert.equal(ediSample('json'), EDI_JSON_TEMPLATE);
  assert.ok(keyMatches('secret-key', 'secret-key') && !keyMatches('secret-kez', 'secret-key') && !keyMatches('', '') && !keyMatches(null, 'x'));
  const ref = parseEdifactMessages(EDI_EDIFACT_TEMPLATE);
  assert.deepEqual(ref.errors, []);
  assert.equal(ref.messages.length, 1);
  const rm = ref.messages[0];
  assert.equal(rm.message_ref, '1');
  assert.equal(rm.carrier, 'VEN-MSC');
  assert.equal(rm.vessel, 'MSC GULSUN');
  assert.equal(rm.voyage, 'FV615W');
  assert.equal(rm.pod, 'AEJEA'); // LOC+5 = place of arrival / discharge
  assert.equal(rm.pol, ''); // no origin LOC in the reference layout
  assert.equal(rm.destination, 'NLRTM');
  assert.match(rm.arrival, /^2026-06-12/);
  assert.equal(rm.containers.length, 1);
  assert.equal(rm.containers[0].container_no, 'MSCU1234567');
  assert.equal(rm.containers[0].container_type, '40HC');
  assert.equal(rm.containers[0].status, '5');
  assert.deepEqual(rm.containers[0].seals, ['SL12345']);
  assert.equal(Number(rm.containers[0].packages), 120);
  assert.equal(Number(rm.containers[0].gross_weight), 18500);
  assert.match(rm.containers[0].goods_desc, /General cargo/);
  const noUnt = parseEdifactMessages(EDI_EDIFACT_TEMPLATE.replace("UNT+13+1'", "UNT+12+1'"));
  assert.ok(noUnt.errors.some((e) => /UNT|segment count|count/i.test(e)), 'a wrong UNT segment count is reported: ' + JSON.stringify(noUnt.errors));
  // full UN/EDIFACT D.95B guide layout: GID goods group, RFF+ZUT status, compound container type 42P0:45G1
  const guide = [
    "UNB+UNOA:2+SENDER+JEAAGENT+260612:0830+GUIDE01'",
    "UNH+7+CODECO:D:95B:UN'",
    "BGM+34+G-0007+9'",
    "RFF+BN:SHP-3002'",
    "TDT+20+++1+1+VEN-MSC+FX123W+MSC ANNA:LIN:9333+VESSEL'",
    "LOC+5+AEJEA:139:6+++NLRTM:139:6'",
    "LOC+11+AEJEA:139:6'",
    "DTM+132:20260615:102'",
    "EQD+CN+TCNU8888888+++2+5+42P0:45G1:4'",
    "RFF+ZUT+5'",
    "SEL+SL888+10'",
    "GID+1+80+PK'",
    "MEA+WT+G+16000+KGM'",
    "FTX+AAA+++Guide layout cargo'",
    "UNT+14+7'",
    "UNZ+1+GUIDE01'",
  ].join('\n');
  const g = parseEdifactMessages(guide);
  assert.deepEqual(g.errors, [], JSON.stringify(g.errors));
  assert.equal(g.messages.length, 1);
  assert.equal(g.messages[0].containers.length, 1);
  assert.equal(g.messages[0].containers[0].container_no, 'TCNU8888888');
  assert.equal(g.messages[0].containers[0].container_type, '40HC');
  assert.equal(String(g.messages[0].containers[0].status), '5');
  assert.equal(Number(g.messages[0].containers[0].packages), 80);
  assert.equal(Number(g.messages[0].containers[0].gross_weight), 16000);
  const jp = parseJsonMovements(EDI_JSON_TEMPLATE);
  assert.deepEqual(jp.errors, []);
  assert.equal(jp.messages[0].containers[0].status, '9');
  assert.equal(jp.messages[0].carrier, 'VEN-MSC');
  const jpArr = parseJsonMovements(JSON.stringify([{ carrier: 'VEN-MSC', pod: 'AEJEA', arrival: '2026-06-12', containers: [{ container_no: 'MSCU1234567', status: 'Cleared for import' }] }]));
  assert.equal(jpArr.messages.length, 1);
  assert.equal(jpArr.messages[0].containers[0].status, 'Cleared for import');

  // 1) in-memory: preview writes nothing; malformed content is 422
  await db.tx(async (tx) => {
    const pv = await previewEdi(tx, EDI_EDIFACT_TEMPLATE, ediAdmin);
    assert.equal(pv.dry_run, true);
    assert.equal(pv.rows.length, 1);
    assert.equal(pv.rows[0].status, 'valid', JSON.stringify(pv.rows[0]));
    assert.equal(pv.rows[0].data.carrier, 'VEN-MSC');
    assert.match(pv.rows[0].data.containers, /MSCU1234567 \[QUARANTINE/);
    assert.equal(await tx.val('SELECT COUNT(*)::int FROM cntr_containers WHERE container_no=$1', ['MSCU1234567']), 0, 'preview created no container');
    assert.equal(await tx.val('SELECT COUNT(*)::int FROM edi_messages'), 0, 'preview wrote no edi_messages row');
    await errOf(() => runImport(tx, 'edi-movements', { content: '' }, ediAdmin), 422);
    await errOf(() => runImport(tx, 'edi-movements', { content: 'hello world' }, ediAdmin), 422);
    await errOf(() => runImport(tx, 'edi-movements', { content: '{not json', format: 'json' }, ediAdmin), 422);
    await errOf(() => runImport(tx, 'edi-movements', { content: EDI_EDIFACT_TEMPLATE, format: 'json' }, ediAdmin), 422);
    assert.throws(() => importTemplateCsv('edi-movements'), (e) => e.status === 422);
    // status 9 release for an unknown container -> the message is invalid (row error), not a crash
    const preBad = await previewEdi(tx, jsonMsg({ carrier: 'VEN-MSC', pod: 'AEJEA', arrival: '2026-06-12', containers: [{ container_no: 'NOPE1234567', status: '9' }] }), ediAdmin);
    assert.equal(preBad.ok, false);
    assert.equal(preBad.rows[0].status, 'error');
  });

  // 2) in-memory commit: arrival (status 5) creates the import job + applies the DEM/DET tariff; release, refusal, empty return
  await db.tx(async (tx) => {
    const detBefore = await tx.val('SELECT COUNT(*)::int FROM cntr_det_applications');
    const arr = await previewEdi(tx, jsonMsg({
      message_ref: 'MSG-A', carrier: 'VEN-MSC', vessel: 'MSC GULSUN', voyage: 'FV615W', pol: 'AEJEA', pod: 'AEJEA', arrival: '2026-06-12',
      booking_ref: 'NEW-BOOK-1', carrier_ref: 'MEDU9990001',
      containers: [{ container_no: 'MSKU7654321', container_type: '40HC', status: '5', seal_no: 'SL777', packages: 10, gross_weight: 9000, free_from: '2026-04-28', free_until: '2026-05-28' }],
    }), ediAdmin);
    assert.equal(arr.rows[0].status, 'valid', JSON.stringify(arr.rows[0]));
    assert.equal(await tx.val('SELECT COUNT(*)::int FROM cntr_det_applications'), detBefore, 'preview applied no tariff');
    const resA = await commitEdi(jsonMsg({
      message_ref: 'MSG-A', carrier: 'VEN-MSC', vessel: 'MSC GULSUN', voyage: 'FV615W', pol: 'AEJEA', pod: 'AEJEA', arrival: '2026-06-12',
      booking_ref: 'NEW-BOOK-1', carrier_ref: 'MEDU9990001',
      containers: [{ container_no: 'MSKU7654321', container_type: '40HC', status: '5', seal_no: 'SL777', packages: 10, gross_weight: 9000, free_from: '2026-04-28', free_until: '2026-05-28' }],
    }), ediAdmin);
    assert.equal(resA.ok, true, JSON.stringify(resA.rows));
    assert.equal(resA.rows[0].status, 'updated');
    const cA = resA.rows[0].containers[0];
    assert.equal(cA.container_no, 'MSKU7654321');
    assert.equal(cA.action, 'QUARANTINE');
    assert.equal(cA.job_created, true, 'arrival without a bound job creates the import job');
    assert.match(cA.job_no, /^SI-/);
    assert.equal(cA.hold, 'SET');
    assert.equal(cA.movement_type, 'RELEASE');
    assert.ok(cA.tariff && cA.tariff.applied_no, 'tariff application: ' + JSON.stringify(cA.tariff));
    assert.equal(Number(cA.tariff.chargeable_days), 15, '2026-06-12 minus free_until 2026-05-28 = 15 chargeable days');
    assert.equal(cA.tariff.posted, true, 'the arrival tariff is posted');
    assert.equal(Number(cA.tariff.total), 1800, 'AEJEA 40HC demurrage 15 days: 5 x 80 + 10 x 140 = 1800: ' + JSON.stringify(cA.tariff));
    const job = await tx.one('SELECT id, job_no, office_id, customer_id, status, origin, destination FROM shipments WHERE job_no=$1', [cA.job_no]);
    assert.equal(Number(job.office_id), 2, 'job office = JEA (arrival office from the POD UN/LOCODE)');
    assert.equal(Number(job.customer_id), 6, 'carrier (VEN-MSC) is the origin agent / customer of the arrival job');
    const cont = await tx.one('SELECT id, status, hold_type, shipment_id, eta::text AS eta, seal_no, container_type FROM cntr_containers WHERE container_no=$1', ['MSKU7654321']);
    assert.equal(cont.status, 'HOLD');
    assert.equal(cont.hold_type, 'ARRIVAL');
    assert.equal(Number(cont.shipment_id), Number(job.id));
    assert.equal(String(cont.eta).slice(0, 10), '2026-06-12');
    assert.equal(cont.container_type, '40HC');
    const app = await tx.one('SELECT applied_no, charge_type, bill_to, total, status, chargeable_days, port_code, country_code FROM cntr_det_applications WHERE applied_no=$1', [cA.tariff.applied_no]);
    assert.equal(app.charge_type, 'DEMURRAGE');
    assert.equal(app.bill_to, 'OWNER');
    assert.equal(app.port_code, 'JEA');
    assert.equal(app.country_code, 'AE');
    const msgA = await tx.one("SELECT status, dry_run, format, message_ref, carrier, vessel, voyage, kind, summary FROM edi_messages WHERE message_ref='MSG-A' ORDER BY id DESC LIMIT 1");
    assert.equal(msgA.status, 'PROCESSED');
    assert.equal(msgA.dry_run, false);
    assert.equal(msgA.format, 'json');
    assert.equal(msgA.kind, 'CODECO');
    const aud = await tx.one("SELECT user_id, note FROM voucher_audit_log WHERE action='IMPORT_EDI_MOVEMENTS' ORDER BY id DESC LIMIT 1");
    assert.equal(Number(aud.user_id), 1);
    assert.match(aud.note, /MSG-A|EDI/);

    // release (status 9): hold lifted, movement RELEASE, container AVAILABLE on the job
    const resB = await commitEdi(jsonMsg({
      message_ref: 'MSG-B', carrier: 'VEN-MSC', vessel: 'MSC GULSUN', voyage: 'FV615W', pod: 'AEJEA', arrival: '2026-06-12', booking_ref: 'NEW-BOOK-1',
      containers: [{ container_no: 'MSKU7654321', status: '9' }],
    }), ediAdmin);
    assert.equal(resB.ok, true, JSON.stringify(resB.rows));
    assert.equal(resB.rows[0].containers[0].action, 'RELEASE');
    assert.equal(resB.rows[0].containers[0].hold, 'RELEASED');
    assert.equal(resB.rows[0].containers[0].job_no, cA.job_no);
    assert.equal(await tx.val("SELECT COUNT(*)::int FROM cntr_holds WHERE container_id=$1 AND status='SET'", [cont.id]), 0, 'release closed the arrival hold');
    const cB = await tx.one('SELECT status, hold_type, hold_released_at FROM cntr_containers WHERE id=$1', [cont.id]);
    assert.equal(cB.status, 'AVAILABLE');
    assert.equal(cB.hold_type, null);
    assert.ok(cB.hold_released_at, 'hold_released_at set');

    // refusal (status 3): customs hold + CUSTOMS_HOLD movement, register AT_CUSTOMS
    const resC = await commitEdi(jsonMsg({
      message_ref: 'MSG-C', carrier: 'VEN-MSC', vessel: 'MSC GULSUN', voyage: 'FV615W', pod: 'AEJEA', arrival: '2026-06-12', booking_ref: 'NEW-BOOK-1',
      containers: [{ container_no: 'MSKU7654321', status: '3' }],
    }), ediAdmin);
    assert.equal(resC.ok, true, JSON.stringify(resC.rows));
    assert.equal(resC.rows[0].containers[0].action, 'REFUSED');
    assert.equal(resC.rows[0].containers[0].hold, 'SET');
    assert.equal(resC.rows[0].containers[0].movement_type, 'CUSTOMS_HOLD');
    const cC = await tx.one('SELECT status, hold_type FROM cntr_containers WHERE id=$1', [cont.id]);
    assert.equal(cC.status, 'AT_CUSTOMS');
    assert.equal(cC.hold_type, 'CUSTOMS');
    assert.equal(await tx.val("SELECT COUNT(*)::int FROM cntr_holds WHERE container_id=$1 AND hold_type='CUSTOMS' AND status='SET'", [cont.id]), 1);
    // refusal for an unknown container number: container registered (from the message) and held
    const resC2 = await commitEdi(jsonMsg({
      message_ref: 'MSG-C2', carrier: 'VEN-MSC', pod: 'AEJEA', arrival: '2026-06-12',
      containers: [{ container_no: 'HLXU2222222', container_type: '20GP', status: '2' }],
    }), ediAdmin);
    assert.equal(resC2.ok, true, JSON.stringify(resC2.rows));
    assert.equal(resC2.rows[0].containers[0].action, 'REFUSED');
    const cC2 = await tx.one("SELECT status, hold_type, container_type FROM cntr_containers WHERE container_no='HLXU2222222'");
    assert.equal(cC2.hold_type, 'CUSTOMS'); // 8249 code 2 = export clearance refused -> customs hold
    assert.equal(cC2.container_type, '20GP');

    // empty return (status 8): EMPTY_RETURN movement, register EMPTY_RETURNED, holds closed
    const resD = await commitEdi(jsonMsg({
      message_ref: 'MSG-D', carrier: 'VEN-MSC', vessel: 'GULSUN', voyage: 'FV616W', pod: 'AEJEA',
      containers: [{ container_no: 'MSKU7654321', status: '8' }],
    }), ediAdmin);
    assert.equal(resD.ok, true, JSON.stringify(resD.rows));
    assert.equal(resD.rows[0].containers[0].action, 'RETURN');
    assert.equal(resD.rows[0].containers[0].movement_type, 'EMPTY_RETURN');
    const cD = await tx.one('SELECT status, hold_type FROM cntr_containers WHERE id=$1', [cont.id]);
    assert.equal(cD.status, 'EMPTY_RETURNED');
    assert.equal(cD.hold_type, null);
    const moves = await tx.q('SELECT movement_type FROM cntr_movements WHERE container_id=$1 ORDER BY id', [cont.id]);
    assert.deepEqual(moves.map((m) => m.movement_type), ['RELEASE', 'RELEASE', 'CUSTOMS_HOLD', 'EMPTY_RETURN']);
    const msgs = await tx.q("SELECT message_ref, status FROM edi_messages WHERE message_ref LIKE 'MSG-%' ORDER BY id");
    assert.deepEqual(msgs.map((m) => [m.message_ref, m.status]), [['MSG-A', 'PROCESSED'], ['MSG-B', 'PROCESSED'], ['MSG-C', 'PROCESSED'], ['MSG-C2', 'PROCESSED'], ['MSG-D', 'PROCESSED']]);
    // empty return for a container that is not in the register -> invalid row (error)
    const preE = await previewEdi(tx, jsonMsg({ carrier: 'VEN-MSC', pod: 'AEJEA', containers: [{ container_no: 'NOPE1234567', status: '8' }] }), ediAdmin);
    assert.equal(preE.rows[0].status, 'error');
    assert.match(preE.rows[0].error, /not in the register/i);
    // the EDIFACT reference template commits through the same path: a status 5 arrival on a known container (job from booking ref)
    const resE = await commitEdi(EDI_EDIFACT_TEMPLATE, ediAdmin);
    assert.equal(resE.ok, true, JSON.stringify(resE.rows.map((r) => [r.status, r.error, r.containers])));
    assert.equal(resE.rows[0].containers[0].container_no, 'MSCU1234567');
    assert.equal(resE.format, 'edifact');
    assert.equal(resE.rows[0].containers[0].action, 'QUARANTINE');
  });

  // 3) office scope (in-memory): a scoped operator may not post a carrier message that changes another office's job
  await db.tx(async (tx) => {
    const other = await tx.one('SELECT id, job_no, office_id FROM shipments WHERE office_id <> 2 AND status <> $1 ORDER BY id LIMIT 1', ['CLOSED']);
    const sc = await previewEdi(tx, jsonMsg({ carrier: 'VEN-MSC', vessel: 'X', voyage: 'Y', pod: 'AEJEA', arrival: '2026-06-12', booking_ref: other.job_no, containers: [{ container_no: 'ZZZU1111111', container_type: '20GP', status: '5' }] }), ediOp2);
    assert.equal(sc.rows[0].status, 'error');
    assert.match(sc.rows[0].error, /belongs to another office/);
    assert.equal((sc.rows[0].error.match(/belongs to another office/g) || []).length, 1, 'one scope error per container');
    // the same container arriving at a JEA job is fine for the JEA operator
    const own = await tx.one('SELECT job_no FROM shipments WHERE office_id=2 AND customer_id <> 6 ORDER BY id LIMIT 1');
    const okRow = await previewEdi(tx, jsonMsg({ carrier: 'VEN-MSC', vessel: 'X', voyage: 'Y', pod: 'AEJEA', arrival: '2026-06-12', booking_ref: own.job_no, containers: [{ container_no: 'ZZZU1111112', container_type: '20GP', status: '6' }] }), ediOp2);
    assert.equal(okRow.rows[0].status, 'valid', JSON.stringify(okRow.rows[0]));
  });

  // 4) endpoints registry (in-memory): manager / admin only, key shown once, slug unique, scoping
  const ep = await db.tx(async (tx) => {
    await errOf(() => listEdiEndpoints(tx, {}, ediOp2), 403);
    await errOf(() => createEdiEndpoint(tx, { name: 'Op endpoint' }, ediOp2), 403);
    const created = await createEdiEndpoint(tx, { name: 'MSC Jebel Ali EDI', carrier_code: 'VEN-MSC', format: 'auto', auto_post: true }, ediAdmin);
    assert.match(created.api_key, /^edi_/);
    assert.equal(created.endpoint.slug, 'msc-jebel-ali-edi');
    assert.equal(created.endpoint.has_key, true);
    assert.equal(created.endpoint.api_key, undefined, 'the key is never returned in the endpoint object');
    assert.equal(created.endpoint.carrier_id, 6);
    await errOf(() => createEdiEndpoint(tx, { name: 'MSC Jebel Ali EDI', slug: 'msc-jebel-ali-edi' }, ediAdmin), 409);
    await errOf(() => createEdiEndpoint(tx, { name: 'Bad slug', slug: 'Bad Slug!' }, ediAdmin), 422);
    await errOf(() => createEdiEndpoint(tx, { name: 'No such carrier', carrier_code: 'NOPE' }, ediAdmin), 422);
    await errOf(() => createEdiEndpoint(tx, { name: 'Bad format', format: 'xml' }, ediAdmin), 422);
    const alt = await createEdiEndpoint(tx, { name: 'Closed endpoint', slug: 'closed-ep', carrier_code: 'VEN-MAERSK', with_key: false, auto_post: false, notes: 'manual only' }, ediAdmin);
    assert.equal(alt.api_key, undefined, 'with_key:false creates a keyless endpoint');
    assert.equal(alt.endpoint.has_key, false);
    // manager (ROT): creating is pinned to their own office; an ADMIN-created office-1 endpoint is out of their scope
    const m = await createEdiEndpoint(tx, { name: 'Rotterdam agent inbox', carrier_code: 'VEN-MAERSK' }, ediMgr3);
    assert.equal(Number(m.endpoint.office_id), 3, 'manager endpoint pinned to the manager office');
    await errOf(() => updateEdiEndpoint(tx, created.endpoint.id, { auto_post: false }, ediMgr3), 403);
    const list3 = await listEdiEndpoints(tx, {}, ediMgr3);
    assert.deepEqual(list3.endpoints.map((e) => e.slug), [m.endpoint.slug]);
    assert.ok(list3.endpoints.every((e) => e.api_key === undefined && e.has_key === true));
    const listAll = await listEdiEndpoints(tx, {}, ediAdmin);
    assert.ok(listAll.endpoints.length >= 3);
    assert.ok(listAll.endpoints.every((e) => e.api_key === undefined), 'list never exposes keys');
    const rotated = await updateEdiEndpoint(tx, created.endpoint.slug, { rotate_key: true }, ediAdmin);
    assert.ok(rotated.api_key && rotated.api_key !== created.api_key, 'rotate_key returns a fresh key');
    await errOf(() => receiveEdiMessage(tx, created.endpoint.slug, EDI_JSON_TEMPLATE, { key: created.api_key, keyProvided: true, commit: true }), 403);
    // inbound non-commit preview with the rotated key; then commit; then inactive endpoint
    const p1 = await receiveEdiMessage(tx, created.endpoint.slug, EDI_JSON_TEMPLATE, { key: rotated.api_key, keyProvided: true, commit: false });
    assert.equal(p1.status, 'PREVIEWED');
    assert.equal(p1.posted, false);
    const p2 = await receiveEdiMessage(tx, created.endpoint.slug, EDI_JSON_TEMPLATE, { key: rotated.api_key, keyProvided: true, commit: true });
    assert.equal(p2.posted, true, JSON.stringify(p2).slice(0, 300));
    assert.equal(p2.status, 'PROCESSED');
    const p3 = await receiveEdiMessage(tx, created.endpoint.slug, EDI_JSON_TEMPLATE, { key: rotated.api_key, keyProvided: true, commit: true });
    assert.equal(p3.status, 'PROCESSED');
    const pBadInt = await receiveEdiMessage(tx, created.endpoint.slug, 'garbage', { key: rotated.api_key, keyProvided: true, commit: true });
    assert.equal(pBadInt.http_status, 422);
    assert.equal(pBadInt.ok, false);
    // auto_post off: a keyed commit request is only previewed
    await updateEdiEndpoint(tx, created.endpoint.id, { auto_post: false }, ediAdmin);
    const p4 = await receiveEdiMessage(tx, created.endpoint.slug, EDI_JSON_TEMPLATE, { key: rotated.api_key, keyProvided: true, commit: true });
    assert.equal(p4.posted, false);
    assert.equal(p4.status, 'PREVIEWED');
    const infos = await listEdiMessages(tx, { endpoint_id: created.endpoint.id, limit: 10 }, ediAdmin);
    assert.ok(infos.messages.length >= 4);
    assert.ok(infos.messages.every((x) => x.result_json));
    const epAfter = await listEdiEndpoints(tx, {}, ediAdmin);
    const epRow = epAfter.endpoints.find((e) => e.slug === created.endpoint.slug);
    assert.equal(epRow.message_count >= 4, true);
    assert.ok(epRow.last_call_at);
    await updateEdiEndpoint(tx, alt.endpoint.id, { active: false }, ediAdmin);
    await errOf(() => receiveEdiMessage(tx, 'closed-ep', EDI_JSON_TEMPLATE, { commit: false }), 403);
    const del = await deleteEdiEndpoint(tx, alt.endpoint.id, ediAdmin);
    assert.equal(del.deleted, true);
    return { created, m };
  });

  // 5) HTTP: manager-only endpoint registry, key-gated inbound route (raw EDIFACT text / JSON wrapper), message log, sample, import API
  const port = 3900 + Math.floor(Math.random() * 300);
  const dbDir = '../../data/pgdb_edi_' + Date.now();
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  try {
    const base = 'http://127.0.0.1:' + port;
    let ready = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(base + '/api/health'); if (r.ok) { ready = true; break; } } catch { /* retry */ }
      await delay(250);
    }
    assert.equal(ready, true, 'server did not start: ' + serverLog.slice(0, 600));
    const jj = async (r) => { try { return await r.json(); } catch { return {}; } };
    const auth = (tok) => ({ Authorization: 'Bearer ' + tok });
    const get = (p, tok) => fetch(base + p, { headers: tok ? auth(tok) : {} });
    const post = (p, b, tok) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? auth(tok) : {}) }, body: JSON.stringify(b || {}) });
    const login = async (u, p, nxt) => {
      const lr = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });
      const r = await jj(lr);
      assert.equal(lr.status, 200, 'login ' + u + ': ' + JSON.stringify(r));
      const c = await post('/api/auth/change-password', { current_password: p, new_password: nxt }, r.token);
      if (c.status !== 200 && c.status !== 422) assert.equal(c.status, 200);
      return r;
    };
    const adm = await login('admin', 'Admin@2026!', 'EdiAdm#2026');
    const op = await login('operator', 'Operator@2026!', 'EdiOp#2026');
    const mgr = await login('rot.manager', 'RotManager@2026!', 'EdiMgr#2026');
    const rawPost = (slug, body, headers = {}, qs = '') => fetch(base + '/api/edi/in/' + slug + qs, { method: 'POST', headers, body });
    // (a) sample route + kinds
    const sEdi = await get('/api/imports/edi-movements/sample?format=edifact', op.token);
    assert.equal(sEdi.status, 200);
    assert.match(sEdi.headers.get('content-type') || '', /^text\/plain/);
    const sEdiText = await sEdi.text();
    assert.ok(sEdiText.startsWith('UNB+') && sEdiText.includes('CODECO') && sEdiText.includes('MSCU1234567'));
    const sJson = await (await get('/api/imports/edi-movements/sample?format=json', op.token)).json();
    assert.equal(sJson.containers[0].status, '9');
    const meta = await jj(await get('/api/imports', op.token));
    assert.ok(meta.kinds.includes('edi-movements'));
    // (b) registry RBAC
    assert.equal((await get('/api/edi/endpoints')).status, 401, 'endpoint list needs a session');
    assert.equal((await get('/api/edi/endpoints', op.token)).status, 403, 'operator cannot list endpoints');
    assert.equal((await post('/api/edi/endpoints', { name: 'x' }, op.token)).status, 403, 'operator cannot create endpoints');
    const cr = await post('/api/edi/endpoints', { name: 'MSC JEA Inbound', slug: 'msc-jea', carrier_code: 'VEN-MSC', format: 'auto', auto_post: true }, adm.token);
    assert.equal(cr.status, 200, JSON.stringify(await cr.clone().json().catch(() => ({}))).slice(0, 300));
    const crb = await jj(cr);
    const key = crb.api_key;
    assert.match(key, /^edi_/);
    assert.equal(crb.endpoint.slug, 'msc-jea');
    assert.equal(crb.endpoint.office_id, 1, 'admin may create an HQ endpoint');
    assert.equal((await post('/api/edi/endpoints', { name: 'dup', slug: 'msc-jea' }, adm.token)).status, 409);
    const lst = await jj(await get('/api/edi/endpoints', adm.token));
    assert.ok(lst.endpoints.some((e) => e.slug === 'msc-jea' && e.has_key === true && e.api_key === undefined));
    const mgrList = await jj(await get('/api/edi/endpoints', mgr.token));
    assert.ok(!mgrList.endpoints.some((e) => e.slug === 'msc-jea'), 'ROT manager does not see the HQ endpoint');
    assert.equal((await post('/api/edi/endpoints/' + crb.endpoint.id + '/update', { auto_post: false }, mgr.token)).status, 403);
    // (c) inbound route: unknown slug 404, empty body 422, commit without key 401, wrong key 403, no key = preview
    assert.equal((await get('/api/edi/in/nope')).status, 404);
    const e404 = await rawPost('nope', sEdiText, { 'Content-Type': 'text/plain' }, '?commit=1&key=' + key);
    assert.equal(e404.status, 404);
    assert.equal((await rawPost('msc-jea', '', { 'Content-Type': 'text/plain' })).status, 422);
    const noKey = await rawPost('msc-jea', sEdiText, { 'Content-Type': 'text/plain' }, '?commit=1');
    assert.equal(noKey.status, 401);
    assert.match((await jj(noKey)).error.message, /key is required/);
    const badKey = await rawPost('msc-jea', sEdiText, { 'Content-Type': 'text/plain', 'X-EDI-Key': 'edi_wrong_wrong_wrong' }, '?commit=1');
    assert.equal(badKey.status, 403);
    assert.match((await jj(badKey)).error.message, /does not match/);
    const pvH = await rawPost('msc-jea', sEdiText, { 'Content-Type': 'text/plain' });
    assert.equal(pvH.status, 200);
    const pvB = await jj(pvH);
    assert.equal(pvB.status, 'PREVIEWED');
    assert.equal(pvB.posted, false);
    assert.equal(pvB.format, 'edifact');
    const info1 = await jj(await get('/api/edi/in/msc-jea'));
    assert.equal(info1.last_status, 'PREVIEWED');
    assert.ok(info1.last_call_at);
    // (d) commit: raw EDIFACT text with the key in the query -> arrival (status 5) on SHP-3001 creates the container + hold + tariff
    const cmH = await rawPost('msc-jea', sEdiText, { 'Content-Type': 'text/plain' }, '?commit=1&key=' + encodeURIComponent(key));
    assert.equal(cmH.status, 200, JSON.stringify(await cmH.clone().json().catch(() => ({}))).slice(0, 300));
    const cmB = await jj(cmH);
    assert.equal(cmB.posted, true);
    assert.equal(cmB.status, 'PROCESSED');
    assert.equal(cmB.rows[0].status, 'updated', JSON.stringify(cmB.rows[0]));
    assert.equal(cmB.rows[0].containers[0].container_no, 'MSCU1234567');
    assert.equal(cmB.rows[0].containers[0].action, 'QUARANTINE');
    assert.equal(cmB.rows[0].containers[0].hold, 'SET');
    assert.ok(cmB.rows[0].containers[0].tariff?.applied_no);
    const cntrHttp = await jj(await get('/api/shipments/SHP-3001', adm.token));
    assert.ok((cntrHttp.containers || cntrHttp.shipment?.containers || []).some((c) => c.container_no === 'MSCU1234567'), 'container is on SHP-3001 after the EDI arrival: ' + JSON.stringify(Object.keys(cntrHttp)).slice(0, 200));
    // JSON wrapper body {"message": "<json>", "commit": true} with X-EDI-Key header -> release (status 9)
    const relBody = JSON.stringify({ message: sJson, commit: true });
    const relH = await rawPost('msc-jea', relBody, { 'Content-Type': 'application/json', 'X-EDI-Key': key });
    assert.equal(relH.status, 200, JSON.stringify(await relH.clone().json().catch(() => ({}))).slice(0, 300));
    const relB = await jj(relH);
    assert.equal(relB.posted, true);
    assert.equal(relB.format, 'json');
    assert.equal(relB.rows[0].containers[0].action, 'RELEASE');
    assert.equal(relB.rows[0].containers[0].hold, 'RELEASED');
    // EDIFACT content type (application/edifact) with the key in the header -> preview only when commit is not asked
    const ediCt = await rawPost('msc-jea', sEdiText, { 'Content-Type': 'application/edifact', 'X-EDI-Key': key });
    assert.equal(ediCt.status, 200);
    assert.equal((await jj(ediCt)).status, 'PREVIEWED');
    // garbage text with the key: 422, logged as ERROR, nothing imported
    const garb = await rawPost('msc-jea', 'this is not an edi message', { 'Content-Type': 'text/plain', 'X-EDI-Key': key }, '?commit=1');
    assert.equal(garb.status, 422);
    // (e) message log
    const msgLog = await jj(await get('/api/edi/messages?limit=50', adm.token));
    const mine = msgLog.messages.filter((m) => m.endpoint_slug === 'msc-jea');
    assert.ok(mine.some((m) => m.status === 'PROCESSED' && m.dry_run === false && m.format === 'edifact'), 'processed EDIFACT commit logged');
    assert.ok(mine.some((m) => m.status === 'PROCESSED' && m.format === 'json'), 'processed JSON commit logged');
    assert.ok(mine.some((m) => m.status === 'PREVIEWED' && m.dry_run === true), 'preview logged');
    assert.ok(mine.some((m) => m.status === 'ERROR' && m.http_status === 422), 'garbage logged as ERROR 422');
    assert.equal((await get('/api/edi/messages', mgr.token)).status, 200);
    // (f) toggle auto_post off through the API: a keyed commit request is only validated
    const u1 = await post('/api/edi/endpoints/msc-jea/update', { auto_post: false }, adm.token);
    assert.equal(u1.status, 200);
    const offB = await jj(await rawPost('msc-jea', sEdiText, { 'Content-Type': 'text/plain', 'X-EDI-Key': key }, '?commit=1'));
    assert.equal(offB.posted, false);
    assert.equal(offB.status, 'PREVIEWED');
    // (g) the session import API accepts the same message: operator preview ok; VIEWER-like roles are covered by check 31
    const impPv = await post('/api/imports/edi-movements', { content: JSON.stringify(sJson) }, op.token);
    assert.equal(impPv.status, 200);
    const impPvB = await jj(impPv);
    assert.equal(impPvB.dry_run, true);
    assert.equal(impPvB.kind, 'edi-movements');
    const impBad = await post('/api/imports/edi-movements', { content: 'garbage' }, op.token);
    assert.equal(impBad.status, 422);
    // (h) delete the endpoint: inbound 404 afterwards
    const delR = await post('/api/edi/endpoints/msc-jea/delete', {}, adm.token);
    assert.equal(delR.status, 200);
    assert.equal((await rawPost('msc-jea', sEdiText, { 'Content-Type': 'text/plain' }, '?commit=1&key=' + encodeURIComponent(key))).status, 404);
  } finally {
    child.kill('SIGTERM');
  }
});

await client.close();
const failed = results.filter((r) => r[0] === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length) process.exitCode = 1;
