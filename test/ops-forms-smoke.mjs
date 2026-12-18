// Browser smoke test for the Operations Forms workspace.
// Starts a fresh seeded ERP instance, exercises every tab/form and submits
// representative transactions through the UI so button->API wiring is verified.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 3400 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: `data/pgdb_ops_smoke_${Date.now()}`, LOG_LEVEL: 'silent' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d.toString(); });
child.stderr.on('data', (d) => { serverLog += d.toString(); });

const log = (...a) => console.log('  ', ...a);
let browser;
try {
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
    await delay(250);
  }
  assert.equal(ready, true, `server did not start: ${serverLog.slice(0, 800)}`);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url()}`); });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('#health .dot.ok').waitFor();

  const closeModal = async () => {
    if (await page.locator('#modal.hidden').count()) return;
    await page.locator('#modal-card [data-act="0"]').first().click();
    await page.locator('#modal:not(.hidden)').waitFor({ state: 'hidden' });
  };
  const openForm = async (id) => {
    await page.locator(`#${id}`).click();
    await page.locator('#modal:not(.hidden)').waitFor();
    const title = await page.locator('#modal-card h2').innerText();
    assert.ok(await page.locator('#modal-card [data-act]').count() >= 2, `${id}: no submit button`);
    log(`opened ${id}: ${title}`);
  };
  const fill = async (values) => {
    for (const [key, value] of Object.entries(values)) {
      const el = page.locator(`#f_${key}`);
      if (!(await el.count())) throw new Error(`field ${key} not in form`);
      const tag = await el.evaluate((n) => n.tagName);
      if (tag === 'SELECT') await el.selectOption(String(value));
      else if (await el.getAttribute('type') === 'checkbox') value ? await el.check() : await el.uncheck();
      else await el.fill(String(value));
    }
  };
  const clearToast = async () => page.evaluate(() => {
    const t = document.querySelector('#toast');
    t.className = 'toast hidden';
    t.textContent = '';
  });
  const submitForm = async (label) => {
    await clearToast();
    const before = errors.length;
    await page.locator('#modal-card [data-act="1"]').click();
    await delay(450);
    const heading = await page.locator('#modal-card h2').innerText().catch(() => '');
    const toast = await page.locator('#toast').innerText().catch(() => '');
    const isError = (await page.locator('#toast.error:not(.hidden)').count()) > 0 || /error/i.test(heading);
    assert.equal(isError, false, `${label} failed: ${toast} ${heading} ${errors.slice(before).join(' | ')}`);
    const text = await page.locator('#modal-card').innerText().catch(() => '');
    log(`submitted ${label}: ${text.slice(0, 110).replace(/\s+/g, ' ')}`);
    await closeModal();
    return text;
  };

  // ---------------------------------------------------------------- navigation
  await page.keyboard.press('2');
  await page.locator('#shipment-detail').waitFor({ state: 'visible' });
  await page.locator('#newBooking').click();
  await page.locator('#view-operations').waitFor({ state: 'visible' });
  assert.match(await page.locator('[data-optab="bookings"]').getAttribute('class'), /active/);
  log('shipment sheet shortcut opened the SEA/AIR booking form');
  await page.keyboard.press('8');
  await page.locator('#view-operations').waitFor({ state: 'visible' });
  assert.match(await page.locator('#view-operations').innerText(), /Operations Forms/);
  assert.equal(await page.locator('[data-optab]').count(), 8);
  log('Operations view opened via keyboard shortcut 8');

  const tabs = [
    ['bookings', ['opCreateJob']],
    ['logistics', ['opMilestone', 'opContainerOp', 'opDocs', 'opTradeDoc']],
    ['quotes', ['opCreateQuote']],
    ['warehouse', ['opReceipt', 'opStorageQuote', 'opStoragePost', 'opDemurrage']],
    ['fleet', ['opFleet', 'opPayroll', 'opCreditNote']],
    ['adjustments', ['opJV', 'opFx', 'opLock']],
    ['interoffice', ['opIOCharge', 'opIOSettle']],
    ['agents', ['opSoa', 'opNet', 'opProfit']],
  ];
  for (const [tab, ids] of tabs) {
    await page.locator(`[data-optab="${tab}"]`).click();
    for (const id of ids) {
      await openForm(id);
      await closeModal();
    }
    log(`tab ${tab}: ${ids.length} form(s) opened cleanly`);
  }

  const shipments = await (await fetch(`${base}/api/shipments`)).json();
  const sid = shipments.shipments[0].id;
  const job = shipments.shipments[0].job_no;
  const stamp = Date.now().toString().slice(-7);

  // ---------------------------------------------------------------- unified job-mode form
  await page.locator('[data-optab="bookings"]').click();
  const commonJob = (direction) => ({
    direction,
    customer_id: 1, office_id: 1,
    shipper: `Shipper ${stamp}`, consignee: `Consignee ${stamp}`, notify_party: '', carrier_id: '',
    cargo_desc: `Smoke job ${stamp}`, incoterm: 'FOB',
    currency: 'USD', fx_rate: 1, est_sell_local: 50, est_buy_local: 20,
    booking_date: '2026-02-10', override: true, notes: `Smoke ${stamp}`,
  });
  const jobCases = [
    ['SEA', 'EXPORT', 'SE', { ...commonJob('EXPORT'), service_type: 'OCEAN_FCL', vessel_flight: 'MSC AURORA', voyage: 'V-118', mbl_no: `MBL-S-${stamp}`, hbl_no: `HBL-S-${stamp}`, container_no: 'MSCU1234567', container_type: '40HC', pol: 'Jebel Ali', pod: 'Rotterdam', packages: 12, gross_weight: 900, volume_cbm: 18, est_sell_freight: 1200, est_buy_freight: 800 }],
    ['SEA', 'IMPORT', 'SI', { ...commonJob('IMPORT'), service_type: 'OCEAN_LCL', vessel_flight: 'MAERSK SENTOSA', voyage: 'V-219', mbl_no: `MBL-I-${stamp}`, hbl_no: `HBL-I-${stamp}`, pol: 'Singapore', pod: 'Jebel Ali', packages: 8, gross_weight: 600, volume_cbm: 12, est_sell_freight: 900, est_buy_freight: 620 }],
    ['AIR', 'EXPORT', 'AE', { ...commonJob('EXPORT'), service_type: 'AIR', vessel_flight: 'EK-202', mbl_no: `MAWB-E-${stamp}`, hbl_no: `HAWB-E-${stamp}`, awb_no: `AWB-E-${stamp}`, pol: 'DXB', pod: 'AMS', packages: 12, gross_weight: 450, chargeable_weight: 450, est_sell_freight: 700, est_buy_freight: 480 }],
    ['AIR', 'IMPORT', 'AI', { ...commonJob('IMPORT'), service_type: 'AIR', vessel_flight: 'SQ-494', mbl_no: `MAWB-I-${stamp}`, hbl_no: `HAWB-I-${stamp}`, awb_no: `AWB-I-${stamp}`, pol: 'SIN', pod: 'DXB', packages: 10, gross_weight: 320, chargeable_weight: 320, est_sell_freight: 650, est_buy_freight: 410 }],
    ['LOGISTICS', 'EXPORT', 'LE', { ...commonJob('EXPORT'), service_type: 'ROAD', vessel_flight: 'TRUCK-1', pickup_place: 'Jebel Ali', delivery_place: 'Dubai', pol: 'Jebel Ali', pod: 'Dubai', packages: 6, gross_weight: 1200, volume_cbm: 12, est_sell_freight: 220, est_buy_freight: 140 }],
    ['WM', 'IMPORT', 'WI', { ...commonJob('IMPORT'), service_type: 'WAREHOUSE', warehouse: 'JEBEL_ALI_CFS', received_at: '2026-02-09', free_days: 7, packages: 4, volume_cbm: 30, pol: 'Jebel Ali', pod: 'Jebel Ali', est_sell_freight: 180, est_buy_freight: 90 }],
    ['CUSTOMS', 'EXPORT', 'CE', { ...commonJob('EXPORT'), service_type: 'CUSTOMS', mbl_no: `DEC-${stamp}`, vessel_flight: 'MSC AURORA', eta: '2026-02-20', pol: 'DXB', pod: 'DXB', packages: 10, gross_weight: 800, est_sell_freight: 150, est_buy_freight: 60 }],
  ];
  for (const [mode, direction, prefix, payload] of jobCases) {
    await openForm('opCreateJob');
    await page.locator('#jobMode').selectOption(mode);
    await fill(payload);
    const text = await submitForm(`${mode} ${direction} job`);
    assert.match(text, new RegExp(`"job_no"\\s*:\\s*"${prefix}-`), `${mode} ${direction}: no generated job number`);
    assert.match(text, /"booking_no"\s*:\s*"BK-/, `${mode} ${direction}: no booking number`);
  }

  // ---------------------------------------------------------------- logistics forms
  await page.locator('[data-optab="logistics"]').click();
  await openForm('opMilestone');
  await fill({ shipment_id: sid, event_type: 'ARRIVAL', occurred_at: '2026-02-12', notes: `Smoke arrival ${stamp}` });
  const milestoneResult = await submitForm('arrival milestone');
  assert.match(milestoneResult, /"status"\s*:\s*"ARRIVED"/);

  await openForm('opContainerOp');
  await fill({ shipment_id: sid, receipt_id: '', op_type: 'STUFFING', containers: 2, rate_per_container: 75, executed_at: '2026-02-13' });
  const containerResult = await submitForm('container stuffing');
  assert.match(containerResult, /"charge_code"\s*:\s*"THC"/);

  await openForm('opDocs');
  await fill({ shipment_id: sid, mbl_no: `MBL-DOC-${stamp}`, hbl_no: `HBL-DOC-${stamp}`, awb_no: '', vessel: 'SMOKE VOYAGER', container_no: 'MSCU7654321', container_type: '40GP', pol: 'Jebel Ali', pod: 'Rotterdam', etd: '2026-02-14', eta: '2026-02-25', incoterm: 'CIF' });
  const docsResult = await submitForm('BL/AWB documents');
  assert.match(docsResult, /"job_no"\s*:\s*"/);

  const tradeCases = [
    ['CUSTOMS_DECLARATION', { entry_type: 'EXPORT', customs_code: '854231', packages: 10, gross_weight: 800, release_date: '2026-02-18', status: 'CLEARED', fee_amount: 120, reference_no: `MBL-DOC-${stamp}`, port: 'Jebel Ali' }],
    ['PACKING_LIST', { packing_marks: `SMOKE-${stamp}`, packages: 10, gross_weight: 800, volume_cbm: 12, container_no: 'MSCU7654321', fee_amount: 25 }],
    ['MANIFEST', { vessel_flight: 'SMOKE VOYAGER', voyage: 'V-118', bl_count: 2, container_no: 'MSCU7654321', fee_amount: 35 }],
    ['DELIVERY_ORDER', { container_no: 'MSCU7654321', consignee: `Consignee ${stamp}`, packages: 10, release_date: '2026-02-20', fee_amount: 40 }],
  ];
  for (const [type, extra] of tradeCases) {
    await openForm('opTradeDoc');
    await page.locator('#tradeDocType').selectOption(type);
    await fill({ shipment_id: sid, doc_no: '', issue_date: '2026-02-16', ...extra });
    const text = await submitForm(`${type} document`);
    assert.match(text, new RegExp(`"doc_type"\\s*:\\s*"${type}"`), `${type}: missing doc_type`);
    assert.match(text, /"doc_no"\s*:\s*"/, `${type}: no generated document number`);
    if (type === 'CUSTOMS_DECLARATION') assert.match(text, /"charge_code"\s*:\s*"CLR"/, 'customs fee did not post CLR charge');
  }
  log('trade documents: all 4 types issued against one Job ID');

  // ---------------------------------------------------------------- container management
  await page.keyboard.press('9');
  await page.locator('#view-containers').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-cntrtab]').count(), 7);
  log('Container Management view opened via keyboard shortcut 9');

  await page.locator('[data-cntrtab="depots"]').click();
  await openForm('cntrDepot');
  await fill({ office_id: 2, code: `CY-${stamp}`, name: `Smoke Depot ${stamp}`, address: 'Jebel Ali Free Zone', contact: 'depot@smoke.test' });
  const depotResult = await submitForm('create depot');
  assert.match(depotResult, new RegExp(`"code"\\s*:\\s*"CY-${stamp}"`));
  const depotId = (await (await fetch(`${base}/api/containers/depots`)).json()).depots[0].id;

  await page.locator('[data-cntrtab="containers"]').click();
  await openForm('cntrNew');
  await fill({
    container_no: `SMCU${stamp}`, container_type: '40HC', owner_type: 'LEASED', status: 'AT_DEPOT',
    current_office_id: 1, current_depot_id: depotId, current_agent_id: 11, shipment_id: sid,
    last_location: 'Jebel Ali CY', seal_no: `SL-${stamp}`, free_until: '2026-03-01', notes: `Smoke ${stamp}`,
  });
  const cntrRegisterResult = await submitForm('register container');
  assert.match(cntrRegisterResult, new RegExp(`"container_no"\\s*:\\s*"SMCU${stamp}"`));
  const containerId = (await (await fetch(`${base}/api/containers`)).json()).containers[0].id;

  await page.locator('[data-cntrtab="movements"]').click();
  await openForm('cntrMove');
  await fill({
    container_id: containerId, movement_type: 'GATE_OUT', move_date: '2026-02-17',
    from_office_id: 1, to_office_id: 2, from_depot_id: depotId, to_depot_id: '',
    from_agent_id: '', to_agent_id: 11, shipment_id: sid, reference_no: `DO-${stamp}`,
    seal_no: `SL-${stamp}`, charge_code: 'THC', fee_amount: 60, last_location: 'Gated to agent',
  });
  const movementResult = await submitForm('gate-out movement');
  assert.match(movementResult, /"status"\s*:\s*"GATED_OUT"/);
  assert.match(movementResult, /"charge_code"\s*:\s*"THC"/);

  await page.locator('[data-cntrtab="tasks"]').click();
  await openForm('cntrTask');
  await fill({
    container_id: containerId, office_id: 2, agent_id: 11, task_type: 'DELIVERY', status: 'ASSIGNED',
    due_date: '2026-02-22', shipment_id: sid, reference_no: `TASK-${stamp}`,
    charge_code: 'TRK', fee_amount: 45, notes: `Smoke task ${stamp}`,
  });
  const taskResult = await submitForm('assign agent task');
  assert.match(taskResult, /"task_no"\s*:\s*"CT-/);

  await page.locator('.taskAct[data-status="DONE"]').first().click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const completeResult = await submitForm('complete agent task');
  assert.match(completeResult, /"status"\s*:\s*"DONE"/);
  assert.match(completeResult, /"charge_code"\s*:\s*"TRK"/);

  // ---------------------------------------------------------------- container owners / refunds
  await page.locator('[data-cntrtab="owners"]').click();
  await openForm('cntrOwnerNew');
  await fill({ partner_id: 6, owner_code: '', currency: 'USD', payment_terms: 30, daily_lease_rate: 25, deposit_required: 500, active: true, notes: `Smoke owner ${stamp}` });
  const ownerRegisterResult = await submitForm('register container owner');
  assert.match(ownerRegisterResult, /"owner_code"\s*:\s*"OWN-VEN-MSC"/);
  const ownerId = (await (await fetch(`${base}/api/containers/owners`)).json()).owners[0].id;

  await openForm('cntrOwnerCharge');
  await fill({
    owner_id: ownerId, container_id: containerId, shipment_id: sid, office_id: 1,
    charge_type: 'LEASE_RENT', direction: 'TO_OWNER', amount: 150, currency: 'USD',
    charge_date: '2026-02-18', due_date: '2026-03-20', reference_no: `LEASE-${stamp}`,
    charge_code: 'STOR', push_to_job: true, notes: `Smoke lease ${stamp}`,
  });
  const ownerChargeResult = await submitForm('add owner charge');
  assert.match(ownerChargeResult, /"layer"\s*:\s*"COST"/);
  assert.match(ownerChargeResult, /"charge_code"\s*:\s*"STOR"/);

  await openForm('cntrOwnerSettle');
  await fill({ owner_id: ownerId, direction: 'TO_OWNER', amount: 100, settlement_date: '2026-02-19', charge_ids: '', office_id: 1, reference_no: `OWN-PAY-${stamp}`, currency: 'USD' });
  const settleResult = await submitForm('settle owner charges');
  assert.match(settleResult, /"settlement_no"\s*:\s*"OS-/);

  await openForm('cntrOwnerReturn');
  await fill({
    container_id: containerId, owner_id: ownerId, office_id: 2, depot_id: depotId,
    return_date: '2026-02-20', condition: 'GOOD', direction: 'FROM_OWNER', amount: 75,
    reference_no: `RET-${stamp}`, notes: `Smoke return ${stamp}`,
  });
  const returnResult = await submitForm('return to owner stock');
  assert.match(returnResult, /"status"\s*:\s*"AVAILABLE"/);
  assert.match(returnResult, /"direction"\s*:\s*"FROM_OWNER"/);
  const ownersAfterReturn = await (await fetch(`${base}/api/containers/owners`)).json();
  assert.ok(ownersAfterReturn.owners.find((o) => o.id === ownerId)?.in_stock >= 1, 'owner stock count not updated');

  await openForm('cntrOwnerStatement');
  await fill({ owner_id: ownerId });
  const statementResult = await submitForm('owner statement');
  assert.match(statementResult, /"open_balances"/);
  assert.match(statementResult, /"stock"/);

  await page.locator('[data-cntrtab="reports"]').click();
  const reportText = await page.locator('#view-containers').innerText();
  assert.match(reportText, /Agent stock report/i);
  assert.match(reportText, /Container owners report/i);
  assert.match(reportText, /Container movement status/i);
  const agentStock = await (await fetch(`${base}/api/containers/agent-stock`)).json();
  assert.ok(agentStock.agents.find((a) => a.agent_code === 'AG-DUBAI')?.total >= 1, 'agent stock report missing AG-DUBAI');
  const movementStatus = await (await fetch(`${base}/api/containers/movement-status`)).json();
  const moved = movementStatus.containers.find((c) => c.container_no === `SMCU${stamp}`);
  assert.ok(moved?.owner_stock_since, 'movement status missing owner-stock date');
  assert.equal(moved?.owner_partner_code, 'VEN-MSC', 'movement status missing owner');
  assert.equal(moved?.job_no, 'SHP-3007', 'movement status missing last job');
  log('container owners: charges, settlement, refund and owner-stock return posted per branch');

  await page.locator('[data-cntrtab="owners"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-owners.png') });
  await page.locator('[data-cntrtab="reports"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-reports.png') });

  await page.locator('[data-cntrtab="branches"]').click();
  const branchText = await page.locator('#view-containers').innerText();
  assert.match(branchText, /Branch summary|Movements in|Tasks open/i);
  const branches = await (await fetch(`${base}/api/containers/branch-summary`)).json();
  assert.ok(branches.branches.find((b) => b.code === 'JEA')?.containers >= 1, 'JEA branch container count missing');
  assert.ok(branches.branches.find((b) => b.code === 'JEA')?.tasks_done >= 1, 'JEA completed task missing');
  assert.ok(branches.branches.find((b) => b.code === 'HQ')?.movements_out >= 1, 'HQ movement-out count missing');
  log('container management: depot, container, movement and agent task posted per branch');

  await page.locator('[data-cntrtab="containers"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/containers.png') });
  await page.locator('[data-cntrtab="movements"]').click();
  await openForm('cntrMove');
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/container-form.png') });
  await closeModal();
  await page.keyboard.press('8');

  // ---------------------------------------------------------------- quote lifecycle
  await page.locator('[data-optab="quotes"]').click();
  await openForm('opCreateQuote');
  await fill({ customer_id: 1, office_id: 1, service_type: 'OCEAN_FCL', cargo_desc: `Smoke ${stamp}`, est_sell: 5000, est_buy: 3000, currency: 'USD', fx_rate: 1 });
  await submitForm('create quote');
  await page.locator('.acceptQuote[data-override="1"]').first().click();
  await page.locator('#modal:not(.hidden)').waitFor();
  log('quote accepted via override button');
  await closeModal();

  // ---------------------------------------------------------------- warehouse
  await page.locator('[data-optab="warehouse"]').click();
  await openForm('opReceipt');
  await fill({ shipment_id: sid, goods_desc: `Smoke cargo ${stamp}`, cbm: 10, pallets: 2, free_days: 7, received_at: '2026-01-01' });
  await submitForm('WMS receipt');
  const receiptId = await page.evaluate(() => Number(document.querySelector('#view-operations tbody tr:last-child td')?.textContent || 0)).catch(() => 0);
  const receipts = await (await fetch(`${base}/api/wms/receipts`)).json();
  const rid = receipts.receipts[0].id;
  void receiptId;
  await openForm('opStorageQuote');
  await fill({ receipt_id: rid, release_date: '2026-02-01' });
  const quoteResult = await submitForm('storage quote');
  assert.match(quoteResult, /chargeable_days/);
  await openForm('opStoragePost');
  await fill({ receipt_id: rid, release_date: '2026-02-01' });
  await submitForm('post storage bill');
  await openForm('opDemurrage');
  await fill({ applies_to: 'DEMURRAGE', units: 2, free_days: 7, days_total: 20 });
  await submitForm('demurrage quote');

  // ---------------------------------------------------------------- fleet / HR / credit note
  await page.locator('[data-optab="fleet"]').click();
  await openForm('opFleet');
  await fill({ shipment_id: sid, office_id: 1, trip_date: '2026-02-02', driver_name: 'Smoke Driver', vehicle_plate: 'TEST-1', fuel_cost: 100, toll_cost: 20, per_diem: 10, currency: 'USD', fx_rate: 1 });
  await submitForm('fleet trip');
  await openForm('opPayroll');
  await fill({ office_id: 4, period: '2026-10', headcount: 3, gross_salary: 1000, allowances: 100, deductions: 50, currency: 'USD', fx_rate: 1 });
  await submitForm('payroll run');
  await openForm('opCreditNote');
  await fill({ shipment_id: sid, amount: 25, reason: `Smoke ${stamp}`, cn_no: `CN-SMOKE-${stamp}`, date: '2026-02-03', currency: 'USD', fx_rate: 1 });
  await submitForm('credit note');

  // ---------------------------------------------------------------- JV / FX / period
  await page.locator('[data-optab="adjustments"]').click();
  await openForm('opJV');
  await fill({ voucher_date: '2026-02-04', office_id: 1, description: `Smoke JV ${stamp}`, debit_account: '1220', credit_account: '4190', amount: 40, currency: 'USD', fx_rate: 1, shipment_id: '', partner_id: '' });
  await submitForm('journal voucher');
  await openForm('opFx');
  await fill({ period: '2026-02', office_id: 1, closing_rates: '{"USD":1,"AED":3.6725,"EUR":0.9129}' });
  await submitForm('FX revaluation');
  await openForm('opLock');
  await fill({ period: '2026-12' });
  await page.locator('#f_lock').check();
  await submitForm('period lock');

  // ---------------------------------------------------------------- inter-office
  await page.locator('[data-optab="interoffice"]').click();
  await openForm('opIOCharge');
  await fill({ billing_office: 1, performing_office: 2, amount: 200, currency: 'USD', fx_rate: 1, customer_id: 1, date: '2026-02-05', ref: `SMOKE-${stamp}`, description: 'Smoke inter-office charge' });
  await submitForm('inter-office charge');
  await openForm('opIOSettle');
  await fill({ paying_office: 2, receiving_office: 1, amount: 50, currency: 'USD', fx_rate: 1, date: '2026-02-06', bank_account_code: '1220' });
  await submitForm('inter-office settlement');
  await page.locator('#opIORecon').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  log('inter-office reconciliation opened');
  await closeModal();

  // ---------------------------------------------------------------- sub-agents
  await page.locator('[data-optab="agents"]').click();
  await openForm('opSoa');
  await fill({ id: 11, as_of: '2026-02-06' });
  await submitForm('sub-agent SOA');
  await openForm('opNet');
  await fill({ id: 11, date: '2026-02-06', idempotency_key: `smoke-net-${stamp}` });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await delay(450);
  const netToast = await page.locator('#toast').innerText().catch(() => '');
  const netResult = await page.locator('#modal-card').innerText().catch(() => '');
  assert.ok(/netting|settlement|No open items/i.test(`${netToast} ${netResult}`), `unexpected netting response: ${netToast} ${netResult}`);
  log(`netting response: ${(netResult || netToast).slice(0, 120).replace(/\s+/g, ' ')}`);
  await closeModal();
  await openForm('opProfit');
  await fill({ shipment_id: sid, id: 11 });
  await submitForm('profit share');

  assert.deepEqual(errors, [], `browser errors: ${errors.join(' | ')}`);

  await page.locator('[data-optab="bookings"]').click();
  await page.locator('#view-operations').screenshot({ path: path.join(ROOT, 'preview/operations.png') });
  await openForm('opCreateJob');
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/operations-form.png') });
  await closeModal();
  await page.locator('[data-optab="logistics"]').click();
  await page.locator('#view-operations').screenshot({ path: path.join(ROOT, 'preview/logistics.png') });
  await openForm('opTradeDoc');
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/trade-document-form.png') });
  await closeModal();
  log('saved preview/operations.png, operations-form.png, logistics.png, trade-document-form.png, containers.png, container-form.png, container-owners.png and container-reports.png');

  const health = await (await fetch(`${base}/api/health`)).json();
  log(`final counts: ${JSON.stringify(health.counts)} (${job})`);
  console.log('\nOPERATIONS FORMS SMOKE: PASS');
} catch (e) {
  console.error('\nOPERATIONS FORMS SMOKE: FAIL\n', e);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  child.kill('SIGTERM');
}
