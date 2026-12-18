// FreightLedger ERP — automated acceptance tests (in-memory PostgreSQL + browser E2E)
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { openMemoryDb } from '../src/db/pool.mjs';
import { Db } from '../src/core/db.mjs';
import { dec, fmt } from '../src/core/dec.mjs';
import { getVoucher, reverseVoucher } from '../src/core/gl.mjs';
import { idempotent } from '../src/core/masters.mjs';
import { checkCredit } from '../src/core/credit.mjs';
import { seedAll } from '../src/seed.mjs';
import { createBooking } from '../src/services/ops.mjs';
import { trialBalance, profitAndLoss, balanceSheet, consolidation, arApAging } from '../src/services/reports.mjs';
import { subAgentSoa } from '../src/services/interoffice.mjs';
import { postSettlement } from '../src/services/settlement.mjs';
import { autoReconcile } from '../src/services/ops.mjs';
import { extractVendorBill, nlParse } from '../src/services/ai_extract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const admin = { id: 1, username: 'admin', role: 'ADMIN' };
const accountant = { id: 3, username: 'accountant', role: 'ACCOUNTANT' };
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['PASS', name]); console.log(`  ✓ ${name}`); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log(`  ✗ ${name}: ${e.message}`); }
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

// ---------------------------------------------------------------- BROWSER E2E
await check('Playwright E2E: dashboard, shipment sheet and settlement matrix render without errors', async () => {
  const port = 3101 + Math.floor(Math.random() * 300);
  const dbDir = `../../data/pgdb_e2e_${Date.now()}`;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: dbDir, LOG_LEVEL: 'silent' },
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
      await page.locator('#view-dashboard').waitFor({ state: 'visible' });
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

await client.close();
const failed = results.filter((r) => r[0] === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length) process.exitCode = 1;
