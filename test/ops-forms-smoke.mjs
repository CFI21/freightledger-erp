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
  env: { ...process.env, DEV_DEMO_PASSWORDS: '1', PORT: String(port), HOST: '127.0.0.1', ERP_DB_DIR: `data/pgdb_ops_smoke_${Date.now()}`, LOG_LEVEL: 'silent' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d.toString(); });
child.stderr.on('data', (d) => { serverLog += d.toString(); });

const log = (...a) => console.log('  ', ...a);
const AUTH = { headers: {} };
const apiFetch = (url, opts = {}) => fetch(url.startsWith('http') ? url : `${base}${url}`, { ...opts, headers: { ...(opts.headers || {}), ...AUTH.headers } });
const NEW_PW = 'SmokeAdmin#12345';
let browser;
try {
  let ready = false;
  for (let i = 0; i < 240; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) { ready = true; break; } } catch { /* retry */ }
    await delay(250);
  }
  assert.equal(ready, true, `server did not start: ${serverLog.slice(0, 800)}`);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];

  // Sign in with user ID + password (session cookie). The app no longer uses the demo X-User header.
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('#login-card:not(.hidden)').waitFor({ state: 'visible' });
  // First-run admin claim: available on a fresh DB (admin still uses the initial password), shown on the sign-in screen.
  await page.locator('#claimAdminBtn:not(.hidden)').waitFor({ state: 'visible' });
  const claimStatus = await (await fetch(`${base}/api/auth/bootstrap-status`)).json();
  assert.equal(claimStatus.claim_available, true, 'fresh DB must allow the first-run admin claim');
  await page.locator('#loginUser').fill('admin');
  await page.locator('#loginPass').fill('Admin@2026!');
  await page.locator('#loginBtn').click();
  await page.locator('#login-card.hidden').waitFor({ state: 'hidden' });
  // First login with the demo password forces a password-change modal: change it through the real modal.
  await page.locator('#modal:not(.hidden) #pwdCur').waitFor({ state: 'visible' });
  await page.locator('#pwdCur').fill('Admin@2026!');
  await page.locator('#pwdNew').fill(NEW_PW);
  await page.locator('#pwdNew2').fill(NEW_PW);
  await page.locator('#modal-card [data-act="0"]').click();
  await page.locator('#modal:not(.hidden)').waitFor({ state: 'hidden' });
  await page.locator('#officeFilter option').first().waitFor({ state: 'attached' });
  await page.locator('#health .dot.ok').waitFor();
  // Once the admin password is set the claim must be refused and disappear from the sign-in screen.
  const claimRes = await fetch(`${base}/api/auth/claim-admin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ new_password: NEW_PW }) });
  assert.equal(claimRes.status, 409, 'claim must be refused after the admin password was set');
  const claimAgain = await (await fetch(`${base}/api/auth/bootstrap-status`)).json();
  assert.equal(claimAgain.claim_available, false, 'claim must be gone after password change');
  // Sign out -> the sign-in screen must not offer the claim button anymore.
  await page.locator('#logoutBtn').click();
  await page.locator('#login-card:not(.hidden)').waitFor({ state: 'visible' });
  await page.locator('#claimAdminBtn.hidden').waitFor({ state: 'attached' });
  await page.locator('#loginUser').fill('admin');
  await page.locator('#loginPass').fill(NEW_PW);
  await page.locator('#loginBtn').click();
  await page.locator('#login-card.hidden').waitFor({ state: 'hidden' });
  await page.locator('#modal:not(.hidden)').waitFor({ state: 'hidden' });
  await page.locator('#health .dot.ok').waitFor();

  // Session token for API calls made outside the browser (the cookie is HttpOnly, so take the token from login).
  const loginRes = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: NEW_PW }) });
  const loginBody = await loginRes.json();
  assert.equal(loginRes.ok, true, `admin re-login failed: ${JSON.stringify(loginBody)}`);
  AUTH.headers = { Authorization: `Bearer ${loginBody.token}` };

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
    // Wait until the app either shows the result modal (after its refresh) or an error toast.
    await page.waitForFunction(() => {
      const h = document.querySelector('#modal-card h2')?.textContent || '';
      const t = document.querySelector('#toast');
      return h.includes('— result') || Boolean(t && !t.classList.contains('hidden') && t.classList.contains('error'));
    }, null, { timeout: 20000 });
    await delay(80);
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

  const shipments = await (await apiFetch(`/api/shipments`)).json();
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

  // Auto-registration: the booked SEA container is in the container register with owner + movement
  const autoContainers = await (await apiFetch(`/api/containers`)).json();
  const autoC = autoContainers.containers.find((c) => c.container_no === 'MSCU1234567');
  assert.ok(autoC, 'booked container MSCU1234567 was not auto-registered');
  assert.ok(autoC.job_no, 'auto-registered container is not linked to its job');
  const autoMovements = await (await apiFetch(`/api/containers/movements?container_id=${autoC.id}`)).json();
  assert.ok(autoMovements.movements.some((m) => m.movement_type === 'GATE_OUT'), 'auto-registered container has no gate-out movement');
  const autoOwners = await (await apiFetch(`/api/containers/owners`)).json();
  assert.ok(autoOwners.owners.some((o) => o.owner_code === 'OWN-VEN-MSC'), 'booking carrier VEN-MSC was not auto-registered as container owner');
  log('auto-registration: booking container, lessor owner and gate-out movement registered');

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
  assert.equal(await page.locator('[data-cntrtab]').count(), 9);
  log('Container Management view opened via keyboard shortcut 9');

  await page.locator('[data-cntrtab="depots"]').click();
  await openForm('cntrDepot');
  await fill({ office_id: 2, code: `CY-${stamp}`, name: `Smoke Depot ${stamp}`, address: 'Jebel Ali Free Zone', contact: 'depot@smoke.test' });
  const depotResult = await submitForm('create depot');
  assert.match(depotResult, new RegExp(`"code"\\s*:\\s*"CY-${stamp}"`));
  const depotId = (await (await apiFetch(`/api/containers/depots`)).json()).depots[0].id;

  await page.locator('[data-cntrtab="containers"]').click();
  await openForm('cntrNew');
  await fill({
    container_no: `SMCU${stamp}`, container_type: '40HC', owner_type: 'LEASED', status: 'AT_DEPOT',
    current_office_id: 1, current_depot_id: depotId, current_agent_id: '', shipment_id: sid,
    last_location: 'Jebel Ali CY', seal_no: `SL-${stamp}`, free_until: '2026-03-01', notes: `Smoke ${stamp}`,
  });
  const cntrRegisterResult = await submitForm('register container');
  assert.match(cntrRegisterResult, new RegExp(`"container_no"\\s*:\\s*"SMCU${stamp}"`));
  const containerId = (await (await apiFetch(`/api/containers`)).json()).containers[0].id;

  await page.locator('[data-cntrtab="movements"]').click();
  await openForm('cntrMove');
  await fill({
    container_id: containerId, movement_type: 'GATE_OUT', move_date: '2026-02-17',
    from_office_id: 1, to_office_id: 2, from_depot_id: depotId, to_depot_id: '',
    from_agent_id: '', to_agent_id: 11, to_owner_id: '', shipment_id: sid, reference_no: `DO-${stamp}`,
    seal_no: `SL-${stamp}`, charge_code: 'THC', fee_amount: 60, last_location: 'Gated to agent',
  });
  const movementResult = await submitForm('gate-out movement');
  assert.match(movementResult, /"status"\s*:\s*"GATED_OUT"/);
  assert.match(movementResult, /"charge_code"\s*:\s*"THC"/);
  assert.match(movementResult, /"partner_changes"/);
  assert.match(movementResult, /"role"\s*:\s*"AGENT"/);
  const agentStockAfterMove = await (await apiFetch(`/api/containers/agent-stock`)).json();
  assert.ok(agentStockAfterMove.agents.find((a) => a.agent_code === 'AG-DUBAI')?.total >= 1, 'agent stock report missing AG-DUBAI after movement');

  // Container journey: starts at acquisition — one-way lease (lessor + drop-off branch) and purchase (owned)
  await page.locator('[data-cntrtab="containers"]').click();
  await openForm('cntrJourneyStart');
  await fill({
    container_no: `JRNU${stamp}`, container_type: '40HC', acquisition_type: 'ONE_WAY', acquisition_date: '2026-02-10',
    partner_id: 10, current_office_id: 2, current_depot_id: '', return_office_id: 3, current_agent_id: '',
    acquisition_location: 'Jebel Ali Port', acquisition_ref: `OW-${stamp}`, acquisition_cost: 450,
    acquisition_currency: 'USD', status: 'AT_DEPOT', last_location: 'Jebel Ali Port', notes: `Smoke journey ${stamp}`,
  });
  const journeyStart = await submitForm('start container journey');
  assert.match(journeyStart, /"acquisition_type"\s*:\s*"ONE_WAY"/);
  assert.match(journeyStart, /"owner_type"\s*:\s*"LEASED"/);
  assert.match(journeyStart, /"owner_code"\s*:\s*"OWN-VEN-ROTTERDAM"/);
  assert.match(journeyStart, /"return_office_code"\s*:\s*"ROT"/);
  assert.match(journeyStart, /"stage"\s*:\s*"ACQUISITION"/);
  const journeyList = await (await apiFetch(`/api/containers`)).json();
  const journeyC = journeyList.containers.find((c) => c.container_no === `JRNU${stamp}`);
  assert.ok(journeyC && journeyC.acquisition_type === 'ONE_WAY', 'journey container missing from register with acquisition type');
  assert.equal(Number(journeyC.acquisition_cost), 450, 'journey acquisition cost not stored');
  const purchaseRes = await apiFetch(`/api/containers/journey/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ container_no: `PURU${stamp}`, acquisition_type: 'PURCHASE', partner_id: 7, acquisition_date: '2026-02-11', acquisition_cost: 3200, current_office_id: 1 }) });
  const purchase = await purchaseRes.json();
  assert.equal(purchaseRes.status, 200, `purchase journey failed: ${JSON.stringify(purchase)}`);
  assert.equal(purchase.acquisition.type, 'PURCHASE');
  assert.equal(purchase.container.owner_type, 'OWNED');
  assert.equal(purchase.container.owner_partner_id, null);
  assert.equal(purchase.acquisition.partner_code, 'VEN-MAERSK');
  const smcuJourney = await (await apiFetch(`/api/containers/journey/${containerId}`)).json();
  assert.ok(smcuJourney.timeline.some((e) => e.source === 'MOVEMENT' && e.event_type === 'GATE_OUT'), 'journey missing gate-out movement');
  assert.ok(smcuJourney.timeline.some((e) => e.source === 'PARTNER_HISTORY' && e.event_type === 'AGENT'), 'journey missing agent partner change');
  await page.waitForFunction((id) => Boolean(document.querySelector(`.cntrJourney[data-id="${id}"]`)), journeyC.id, { timeout: 10000 });
  await page.locator(`.cntrJourney[data-id="${journeyC.id}"]`).click();
  await page.locator('#modal:not(.hidden)').waitFor();
  await page.waitForFunction(() => (document.querySelector('#modal')?.innerText || '').includes('One-way lease'), null, { timeout: 10000 });
  const journeyModalText = await page.locator('#modal').innerText();
  assert.match(journeyModalText, /ACQUISITION/i);
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/container-journey.png') });
  await closeModal();
  log('container journey: one-way lease and purchase acquisition, timeline and journey modal');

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
  await fill({ partner_id: 8, owner_code: '', currency: 'USD', payment_terms: 30, daily_lease_rate: 25, deposit_required: 500, active: true, lease_start_date: '2026-02-01', notes: `Smoke owner ${stamp}` });
  const ownerRegisterResult = await submitForm('register container owner');
  assert.match(ownerRegisterResult, /"owner_code"\s*:\s*"OWN-VEN-EMIR"/);
  const ownerId = (await (await apiFetch(`/api/containers/owners`)).json()).owners.find((o) => o.owner_code === 'OWN-VEN-EMIR').id;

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
  const ownersAfterReturn = await (await apiFetch(`/api/containers/owners`)).json();
  assert.ok(ownersAfterReturn.owners.find((o) => o.id === ownerId)?.in_stock >= 1, 'owner stock count not updated');

  await openForm('cntrOwnerStatement');
  await fill({ owner_id: ownerId });
  const statementResult = await submitForm('owner statement');
  assert.match(statementResult, /"open_balances"/);
  assert.match(statementResult, /"stock"/);
  assert.match(statementResult, /"lease_accrued_vs_charged"/);

  // Lease accrual automation: period job for 2026-02 posts idempotent LEASE_RENT charges and shows up in the report card
  await page.waitForSelector('#cntrLeaseAccrue', { timeout: 10000 });
  await openForm('cntrLeaseAccrue');
  await fill({ period: '2026-02', owner_id: ownerId, container_id: '', charge_start: '', charge_end: '', office_id: 1, push_to_job: true, notes: `Smoke lease accrual ${stamp}` });
  const leaseAccrualResult = await submitForm('post lease accrual');
  assert.match(leaseAccrualResult, /"posted"\s*:\s*1/);
  assert.match(leaseAccrualResult, new RegExp('LEASE-2026-02-' + 'SMCU' + stamp));
  const leaseAgain = await openForm('cntrLeaseAccrue').then(() => fill({ period: '2026-02', owner_id: ownerId, container_id: '', charge_start: '', charge_end: '', office_id: 1, push_to_job: true, notes: '' })).then(() => submitForm('re-post lease accrual'));
  assert.match(leaseAgain, /"posted"\s*:\s*0/);
  assert.match(leaseAgain, /"already_accrued"\s*:\s*1/);
  const leaseReport = await (await apiFetch('/api/containers/lease-accrual/report?period=2026-02')).json();
  assert.ok(Number(leaseReport.summary.accruals) >= 1, 'lease accrual report has no accruals');
  assert.ok(leaseReport.accruals.some((a) => a.container_no === 'SMCU' + stamp && a.period === '2026-02'), 'accrual row for the smoke container missing');
  log('lease accrual: posted once for 2026-02 (idempotent re-post), report + owner statement show accrued vs charged');

  // partner change history + live owner-container register
  const history = await (await apiFetch(`/api/containers/partner-history?container_id=${containerId}`)).json();
  const histRoles = history.history.map((h) => `${h.role}:${h.from_partner_code || '∅'}→${h.to_partner_code || '∅'}`);
  assert.ok(histRoles.includes('AGENT:∅→AG-DUBAI'), `movement agent assignment missing from history: ${histRoles.join(' | ')}`);
  assert.ok(histRoles.includes('AGENT:AG-DUBAI→∅'), `agent release on owner-stock return missing from history: ${histRoles.join(' | ')}`);
  assert.ok(histRoles.includes('OWNER:∅→VEN-EMIR'), `owner assignment missing from history: ${histRoles.join(' | ')}`);
  const ownerContainers = await (await apiFetch(`/api/containers/owner-containers`)).json();
  const oc = ownerContainers.containers.find((c) => c.container_no === `SMCU${stamp}`);
  assert.equal(oc?.owner_code, 'OWN-VEN-EMIR', 'owner container register missing owner');
  assert.equal(oc?.agent_code, null, 'owner container register still shows an agent after stock return');
  assert.equal(oc?.status, 'AVAILABLE', 'owner container register wrong status');
  log('partner change history and owner container register updated by movement and stock return');

  await page.locator('[data-cntrtab="reports"]').click();
  const reportText = await page.locator('#view-containers').innerText();
  assert.match(reportText, /Agent stock report/i);
  assert.match(reportText, /Container owners report/i);
  assert.match(reportText, /Container movement status/i);
  assert.match(reportText, /Global container stock/i);
  assert.match(reportText, /Stock & availability by continent/i);
  assert.match(reportText, /Stock & availability by branch/i);
  const globalStock = await (await apiFetch(`/api/containers/global-stock`)).json();
  assert.ok(globalStock.totals.containers >= 2, 'global stock total missing containers');
  assert.ok(globalStock.totals.available >= 1, 'global stock available count missing');
  assert.ok(globalStock.totals.in_owner_stock >= 1, 'global stock owner-stock count missing');
  assert.equal(globalStock.totals.available + globalStock.totals.allocated + globalStock.totals.blocked, globalStock.totals.containers, 'global stock availability buckets do not add up');
  const gsAsia = globalStock.by_continent.find((c) => c.continent_code === 'AS');
  assert.ok(gsAsia && gsAsia.containers >= 1, 'global stock missing Asia continent roll-up');
  const gsMe = globalStock.by_region.find((r) => r.region_code === 'ME');
  assert.ok(gsMe && gsMe.continent_code === 'AS', 'global stock missing Middle East region roll-up');
  const gsAe = globalStock.by_country.find((c) => c.country_code === 'AE');
  assert.ok(gsAe && gsAe.country_name === 'United Arab Emirates' && gsAe.region_name === 'Middle East', 'global stock missing AE country roll-up');
  const gsJea = globalStock.by_branch.find((b) => b.office_code === 'JEA');
  assert.ok(gsJea && gsJea.country_code === 'AE' && gsJea.containers >= 1, 'global stock missing JEA branch roll-up');
  const gsFiltered = await (await apiFetch(`/api/containers/global-stock?country_code=NL`)).json();
  assert.ok(gsFiltered.by_country.every((c) => c.country_code === 'NL'), 'global stock country filter not applied');
  await page.waitForFunction(() => (document.querySelector('#view-containers')?.innerText || '').toLowerCase().includes('global container stock'), null, { timeout: 10000 });
  await page.locator('#globalStockCard').screenshot({ path: path.join(ROOT, 'preview/container-global-stock.png') });
  log('global container stock: availability rolled up by branch, country, region and continent');

  // ---------------------------------------------------------------- booking projection & sourcing decision
  const projJobRes = await apiFetch(`/api/bookings/freight`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'SEA', direction: 'EXPORT', service_type: 'OCEAN_FCL', customer_id: 1, office_id: 4,
      container_type: '20GP', container_no: '', cargo_desc: `Planned FCL ${stamp}`, incoterm: 'FOB',
      pol: 'SGSIN', pod: 'AEDXB', booking_date: '2026-02-10', etd: '2026-02-15', eta: '2026-02-25',
      currency: 'USD', fx_rate: 1, est_sell_local: 50, est_buy_local: 20, est_sell_freight: 900, est_buy_freight: 600,
      override: true, notes: `Smoke projection ${stamp}`,
    }),
  });
  const projJob = await projJobRes.json();
  assert.equal(projJobRes.status, 200, `planned FCL job for projection failed: ${JSON.stringify(projJob)}`);
  const projUrl = (hold) => `${base}/api/containers/booking-projection?from_date=2026-02-01&to_date=2026-02-28&holding_days=${hold}`;
  const proj10 = await (await apiFetch(projUrl(10))).json();
  assert.ok(proj10.summary.demand >= 1, `booking projection missing open demand: ${JSON.stringify(proj10.summary)}`);
  assert.ok(proj10.summary.available_now >= 2, 'booking projection missing available stock');
  assert.ok(proj10.summary.surplus >= 2, 'booking projection missing surplus');
  assert.ok(proj10.by_continent.some((c) => c.continent_code === 'AS'), 'booking projection missing continent roll-up');
  assert.ok(proj10.by_country.some((c) => c.country_code === 'SG'), 'booking projection missing country roll-up');
  const projJobRow = proj10.demand.find((j) => j.job_no === projJob.shipment.job_no);
  assert.ok(projJobRow && projJobRow.open === 1 && projJobRow.source === 'FCL_PLANNED', 'booking projection missing planned FCL demand row');
  const proj20 = proj10.by_type.find((t) => t.container_type === '20GP');
  assert.ok(proj20 && proj20.shortfall >= 1, 'booking projection missing 20GP shortfall');
  const sinRec = (r) => r.recommendations.find((x) => x.office_code === 'SIN' && x.container_type === '20GP');
  const rec10 = sinRec(proj10);
  assert.ok(rec10, 'booking projection missing SIN 20GP sourcing recommendation');
  assert.equal(rec10.recommended, 'RENT', 'short 10-day need should recommend rent');
  assert.equal(rec10.options.length, 4, 'sourcing options must list purchase, lease, rent and one-way');
  assert.ok(rec10.options.some((o) => o.mode === 'PURCHASE') && rec10.options.some((o) => o.mode === 'LEASE') && rec10.options.some((o) => o.mode === 'ONE_WAY'));
  const proj13 = await (await apiFetch(projUrl(13))).json();
  assert.equal(sinRec(proj13).recommended, 'ONE_WAY', '13-day one-way lane need should recommend one-way lease');
  const proj60 = await (await apiFetch(projUrl(60))).json();
  assert.equal(sinRec(proj60).recommended, 'LEASE', '60-day need should recommend lease');
  const proj200 = await (await apiFetch(projUrl(200))).json();
  assert.equal(sinRec(proj200).recommended, 'PURCHASE', '200-day need should recommend purchase');
  await page.locator('.projRun').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  await fill({ from_date: '2026-02-01', to_date: '2026-02-28', holding_days: 13, lease_min_days: 30, one_way_days: 14, rent_premium_pct: 25, lease_daily_rate: '', rent_daily_rate: '', purchase_cost: '', one_way_cost: '' });
  const projResult = await submitForm('booking projection');
  assert.match(projResult, /"recommended"\s*:\s*"ONE_WAY"/);
  assert.match(projResult, /"by_branch"/);
  await page.waitForFunction(() => {
    const t = (document.querySelector('#view-containers')?.innerText || '').toLowerCase();
    return t.includes('sourcing decision per shortfall') && t.includes('one-way lease') && t.includes('20gp');
  }, null, { timeout: 10000 });
  await page.locator('#bookingProjectionCard').screenshot({ path: path.join(ROOT, 'preview/container-projection.png') });
  log('booking projection: demand vs available stock, surplus/shortfall and purchase/lease/rent/one-way decision');
  const agentStock = await (await apiFetch(`/api/containers/agent-stock`)).json();
  assert.ok(!agentStock.agents.find((a) => a.agent_code === 'AG-DUBAI'), 'returned container still counted as agent stock');
  const movementStatus = await (await apiFetch(`/api/containers/movement-status`)).json();
  const moved = movementStatus.containers.find((c) => c.container_no === `SMCU${stamp}`);
  assert.ok(moved?.owner_stock_since, 'movement status missing owner-stock date');
  assert.equal(moved?.owner_partner_code, 'VEN-EMIR', 'movement status missing owner');
  assert.equal(moved?.job_no, 'SHP-3007', 'movement status missing last job');
  log('container owners: charges, settlement, refund and owner-stock return posted per branch');

  await page.locator('[data-cntrtab="owners"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-owners.png') });
  await page.locator('[data-cntrtab="reports"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-reports.png') });

  await page.locator('[data-cntrtab="branches"]').click();
  const branchText = await page.locator('#view-containers').innerText();
  assert.match(branchText, /Branch summary|Movements in|Tasks open/i);
  const branches = await (await apiFetch(`/api/containers/branch-summary`)).json();
  assert.ok(branches.branches.find((b) => b.code === 'JEA')?.containers >= 1, 'JEA branch container count missing');
  assert.ok(branches.branches.find((b) => b.code === 'JEA')?.tasks_done >= 1, 'JEA completed task missing');
  assert.ok(branches.branches.find((b) => b.code === 'HQ')?.movements_out >= 1, 'HQ movement-out count missing');
  log('container management: depot, container, movement and agent task posted per branch');

  // ---------------------------------------------------------------- DEM/DET slabs
  await page.locator('[data-cntrtab="det"]').click();
  await openForm('cntrDetQuote');
  await fill({ charge_type: 'DEMURRAGE', country_code: 'AE', port_code: 'JEA', container_type: 'ALL', free_days: 5, start_date: '2026-01-01', end_date: '2026-01-20', containers: 1 });
  const detQuoteResult = await submitForm('demurrage quote by slab');
  assert.match(detQuoteResult, /"chargeable_days"\s*:\s*15/);
  assert.match(detQuoteResult, /"total"\s*:\s*"1800/);

  await openForm('cntrDetCharge');
  await fill({
    charge_type: 'DEMURRAGE', country_code: 'AE', port_code: 'JEA', container_type: 'ALL', free_days: 15,
    start_date: '2026-01-01', end_date: '2026-01-20', containers: 1,
    container_id: containerId, owner_id: '', shipment_id: sid, direction: 'TO_OWNER',
    due_date: '2026-03-05', reference_no: `DEM-${stamp}`, push_to_job: true, notes: `Smoke demurrage ${stamp}`,
  });
  const detChargeResult = await submitForm('post demurrage to owner');
  assert.match(detChargeResult, /"chargeable_days"\s*:\s*5/);
  assert.match(detChargeResult, /"total"\s*:\s*"400/);
  assert.match(detChargeResult, /"charge_code"\s*:\s*"DEM"/);
  assert.match(detChargeResult, /"layer"\s*:\s*"COST"/);
  assert.match(detChargeResult, /"owner_code"\s*:\s*"OWN-VEN-EMIR"/);

  // apply the applicable tariff to the container (country/port auto-resolved, free time from container)
  await openForm('cntrDetPreview');
  await fill({ container_id: containerId, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-04', free_days: '', country_code: '', port_code: '', containers: 1 });
  const previewResult = await submitForm('preview container tariff');
  assert.match(previewResult, /"country_code"\s*:\s*"AE"/);
  assert.match(previewResult, /"port_code"\s*:\s*"JEA"/);
  assert.match(previewResult, /"chargeable_days"\s*:\s*3/);
  assert.match(previewResult, /"total"\s*:\s*"180/);

  await openForm('cntrDetApply');
  await fill({
    container_id: containerId, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-04',
    free_days: '', country_code: '', port_code: '', containers: 1, owner_id: '', shipment_id: sid, bill_to: 'BOTH', direction: 'TO_OWNER',
    due_date: '2026-03-10', reference_no: `DTA-${stamp}`, push_to_job: true, notes: `Smoke applied tariff ${stamp}`,
  });
  const applyResult = await submitForm('apply container tariff');
  assert.match(applyResult, /"applied_no"\s*:\s*"DTA-/);
  assert.match(applyResult, /"port_code"\s*:\s*"JEA"/);
  assert.match(applyResult, /"chargeable_days"\s*:\s*3/);
  assert.match(applyResult, /"charge_code"\s*:\s*"DET"/);
  assert.match(applyResult, /"layer"\s*:\s*"COST"/);
  assert.match(applyResult, /"bill_to"\s*:\s*"BOTH"/);
  assert.match(applyResult, /"customer_charge"[\s\S]*?"layer"\s*:\s*"SELL"/);
  const appliedNo = (applyResult.match(/"applied_no"\s*:\s*"([^"]+)"/) || [])[1];
  const detApps = await (await apiFetch(`/api/containers/det-applications`)).json();
  const applied = detApps.applications.find((a) => a.applied_no === appliedNo);
  assert.ok(applied, 'applied tariff register missing posted application');
  assert.equal(Number(applied.chargeable_days), 3, 'applied tariff wrong chargeable days');
  assert.equal(applied.bill_to, 'BOTH', 'applied tariff bill_to not stored');
  assert.ok(applied.customer_charge_id, 'customer SELL charge missing from applied tariff');
  assert.equal(applied.customer_charge_code, 'DET');
  assert.equal(applied.customer_charge_status, 'WIP');
  // The first smoke job (shipments[0]) is SHP-3007 in EUR; the USD 180 slab tariff is converted
  // with the 2026-03-04 fx_rates reciprocal (EUR->USD 1.08 => USD->EUR 0.92592593) -> EUR 166.6666.
  const firstJob = await (await apiFetch(`/api/shipments/${sid}`)).json();
  const firstJobCcy = firstJob.currency || firstJob.shipment?.currency || 'USD';
  if (firstJobCcy === 'USD') {
    assert.equal(Number(applied.customer_charge_amount), 180, 'customer DEM/DET charge amount wrong');
  } else {
    assert.equal(applied.customer_currency, firstJobCcy, 'customer DEM/DET charge must be in Job currency');
    assert.equal(applied.customer_tariff_currency, 'USD', 'tariff currency not kept on application');
    assert.equal(Number(applied.customer_tariff_amount), 180, 'tariff amount not kept on application');
    assert.equal(Number(applied.customer_fx_rate), Number((1 / 1.08).toFixed(8)), 'USD->EUR reciprocal FX rate wrong');
    assert.equal(Number(applied.customer_charge_amount), 166.6666, 'converted customer DEM/DET charge amount wrong');
  }
  const jobAfterApply = await (await apiFetch(`/api/shipments/${sid}`)).json();
  const customerSell = jobAfterApply.charges.find((c) => c.id === applied.customer_charge_id);
  assert.ok(customerSell && customerSell.layer === 'SELL' && customerSell.status === 'WIP', 'customer DEM/DET SELL charge not on the Job ID');
  await page.waitForFunction(() => (document.querySelector('#view-containers')?.innerText || '').includes('DTA-'), null, { timeout: 10000 });
  assert.match(await page.locator('#view-containers').innerText(), /Applied tariff register/i);

  // customer detention invoice: bill only the customer leg of the application
  const invBtn = page.locator(`.detInvoice[data-id="${applied.id}"]`);
  await invBtn.waitFor({ state: 'visible' });
  await invBtn.click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const detInvoiceResult = await submitForm('invoice customer DEM/DET');
  assert.match(detInvoiceResult, /"voucher_no"\s*:\s*"INV-/);
  assert.match(detInvoiceResult, firstJobCcy === 'USD' ? /"subtotal"\s*:\s*"180/ : /"subtotal"\s*:\s*"166\.6666/);
  const detAppsAfterInv = await (await apiFetch(`/api/containers/det-applications`)).json();
  const appliedAfterInv = detAppsAfterInv.applications.find((a) => a.applied_no === appliedNo);
  assert.equal(appliedAfterInv.customer_charge_status, 'INVOICED', 'customer DEM/DET charge not invoiced');
  const jobAfterInv = await (await apiFetch(`/api/shipments/${sid}`)).json();
  const openDetSell = jobAfterInv.charges.filter((c) => c.layer === 'SELL' && c.charge_code === 'DET' && c.status === 'WIP');
  assert.ok(!openDetSell.length, 'customer detention invoice left unbilled DET sell charges on the job');
  await page.waitForFunction(() => (document.querySelector('#view-containers')?.innerText || '').includes('invoiced'), null, { timeout: 10000 });

  // customer DEM/DET FX conversion: USD slab tariff billed to a customer on an EUR job
  const fxJobRes = await apiFetch(`/api/bookings/freight`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'SEA', direction: 'EXPORT', service_type: 'OCEAN_FCL', customer_id: 1, office_id: 1,
      container_type: '20GP', container_no: '', cargo_desc: `FX DEM/DET job ${stamp}`, incoterm: 'FOB',
      pol: 'AEJEA', pod: 'NLRTM', booking_date: '2026-02-12', etd: '2026-02-18', eta: '2026-03-05',
      currency: 'EUR', fx_rate: 1.095, est_sell_local: 50, est_buy_local: 20, est_sell_freight: 900, est_buy_freight: 600,
      override: true, notes: `Smoke FX conversion ${stamp}`,
    }),
  });
  const fxJob = await fxJobRes.json();
  assert.equal(fxJobRes.status, 200, `EUR job for FX conversion failed: ${JSON.stringify(fxJob)}`);
  const fxJobId = fxJob.shipment.id;
  const fxJobRow = await (await apiFetch(`/api/shipments/${fxJobId}`)).json();
  assert.equal(fxJobRow.shipment.currency, 'EUR', 'FX conversion job not in EUR');
  const fxApplyRes = await apiFetch(`/api/containers/det-apply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      container_id: containerId, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-04',
      free_days: 0, country_code: 'AE', port_code: 'JEA', containers: 1, owner_id: '', shipment_id: fxJobId,
      bill_to: 'CUSTOMER', due_date: '2026-03-20', reference_no: `DTA-FX-${stamp}`, notes: `Smoke FX DEM/DET ${stamp}`,
    }),
  });
  const fxApply = await fxApplyRes.json();
  assert.equal(fxApplyRes.status, 200, `FX DEM/DET apply failed: ${JSON.stringify(fxApply)}`);
  // Customer DEM/DET FX conversion: on the EUR job the USD slab tariff is converted with the
  // reciprocal fx_rates on the tariff date (EUR->USD 1.08 on 2026-03-04 => USD->EUR 0.92592593):
  // 180.0000 USD * 0.92592593 = 166.6666 EUR. Both currencies are stored on the application.
  assert.equal(fxApply.customer_fx.tariff_currency, 'USD');
  assert.equal(fxApply.customer_fx.tariff_amount, '180.0000');
  assert.equal(fxApply.customer_fx.job_currency, 'EUR');
  assert.equal(fxApply.customer_fx.fx, '0.92592593', 'FX rate USD->EUR not taken as the reciprocal of fx_rates EUR->USD 1.08');
  assert.equal(fxApply.customer_fx.amount, '166.6666', 'USD 180 converted at 1/1.08 must be EUR 166.6666');
  assert.equal(fxApply.customer_charge.amount, '166.6666', 'customer SELL charge not in Job currency');
  assert.equal(fxApply.customer_charge.currency, 'EUR');
  const fxApps = await (await apiFetch(`/api/containers/det-applications`)).json();
  const fxApp = fxApps.applications.find((a) => a.id === fxApply.application.id);
  assert.ok(fxApp, 'FX application missing from the register');
  assert.equal(fxApp.customer_currency, 'EUR');
  assert.equal(Number(fxApp.customer_amount), 166.6666);
  assert.equal(fxApp.customer_tariff_currency, 'USD');
  assert.equal(Number(fxApp.customer_tariff_amount), 180);
  assert.equal(Number(fxApp.customer_fx_rate), 0.92592593);
  const fxInvRes = await apiFetch(`/api/containers/det-applications/${fxApp.id}/invoice`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  const fxInv = await fxInvRes.json();
  assert.equal(fxInvRes.status, 200, `FX DEM/DET invoice failed: ${JSON.stringify(fxInv)}`);
  assert.equal(fxInv.invoice.currency, 'EUR');
  assert.equal(fxInv.invoice.subtotal, '166.6666', 'invoice subtotal must equal the converted DEM/DET amount');
  assert.equal(fxInv.application.customer_fx_rate, '0.92592593');
  assert.match(await page.locator('#view-containers').innerText(), /Tariff \/ FX/i);
  log('DEM/DET FX conversion: USD slab tariff billed to a customer on an EUR job at the reciprocal fx_rates rate + invoice');

  await openForm('cntrDetSlab');
  await fill({
    country_code: 'AE', country_name: 'United Arab Emirates', port_code: 'AUH', port_name: 'Abu Dhabi',
    applies_to: 'DETENTION', container_type: 'ALL', from_day: 1, to_day: 10, daily_rate: 45, currency: 'USD', active: true, notes: `Smoke slab ${stamp}`,
  });
  const slabResult = await submitForm('add detention slab');
  assert.match(slabResult, /"port_code"\s*:\s*"AUH"/);
  await page.waitForFunction(() => (document.querySelector('#view-containers')?.innerText || '').includes('AUH'), null, { timeout: 10000 });
  assert.match(await page.locator('#view-containers').innerText(), /AUH/);
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-det.png') });
  log('DEM/DET: slab quote, owner charge, container tariff application and new port slab');

  // ---------------------------------------------------------------- damage & repair
  await page.locator('[data-cntrtab="damage"]').click();
  await openForm('cntrDamageNew');
  await fill({
    container_id: containerId, owner_id: '', agent_partner_id: 11, shipment_id: sid, office_id: 2,
    report_date: '2026-02-22', damage_type: 'DENT', severity: 'MAJOR', description: `Smoke dent ${stamp}`,
    location: 'Jebel Ali CY', status: 'REPORTED', repair_vendor: 'Smoke Workshop', currency: 'USD',
    cost_amount: 200, revenue_amount: 260, payer_role: 'COMPANY', collector_role: 'COMPANY', notes: `Smoke damage ${stamp}`,
  });
  const damageResult = await submitForm('record damage repair');
  assert.match(damageResult, /"record_no"\s*:\s*"DR-/);
  assert.match(damageResult, /"payer_role"\s*:\s*"COMPANY"/);

  await page.locator('.dmgPost').first().click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const damagePostResult = await submitForm('post damage cost and revenue');
  assert.match(damagePostResult, /"status"\s*:\s*"SETTLED"/);
  assert.match(damagePostResult, /"charge_code"\s*:\s*"REP"/);
  assert.match(damagePostResult, /"layer"\s*:\s*"COST"/);
  assert.match(damagePostResult, /"layer"\s*:\s*"SELL"/);

  await openForm('cntrDamageNew');
  await fill({
    container_id: containerId, owner_id: '', agent_partner_id: 11, shipment_id: sid, office_id: 2,
    report_date: '2026-02-23', damage_type: 'BROKEN_LOCK', severity: 'MINOR', description: `Agent lock damage ${stamp}`,
    location: 'Jebel Ali CY', status: 'REPORTED', repair_vendor: '', currency: 'USD',
    cost_amount: 150, revenue_amount: 150, payer_role: 'AGENT', collector_role: 'OWNER', notes: `Agent pays owner ${stamp}`,
  });
  const agentDamageResult = await submitForm('record agent damage');
  assert.match(agentDamageResult, /"payer_role"\s*:\s*"AGENT"/);
  assert.match(agentDamageResult, /"collector_role"\s*:\s*"OWNER"/);

  await page.locator('.dmgPost').first().click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const agentPostResult = await submitForm('post agent damage to owner');
  assert.match(agentPostResult, /"direction"\s*:\s*"TO_OWNER"/);
  assert.match(agentPostResult, /"agent_code"\s*:\s*"AG-DUBAI"/);
  const damageSummary = await (await apiFetch(`/api/containers/damage-summary`)).json();
  const ownerDamage = damageSummary.by_owner.find((o) => o.owner_code === 'OWN-VEN-EMIR');
  assert.ok(ownerDamage?.records >= 2, 'damage summary missing owner records');
  assert.ok(ownerDamage?.revenue_collected_by_owner >= 150, 'damage summary missing owner-collected revenue');
  const agentDamage = damageSummary.by_agent.find((a) => a.agent_code === 'AG-DUBAI');
  assert.ok(agentDamage?.recovered_from_agent >= 150, 'damage summary missing agent recovery');
  const damageTabText = await page.locator('#view-containers').innerText();
  assert.match(damageTabText, /Cost & revenue by owner/i);
  assert.match(damageTabText, /Cost & revenue by agent/i);
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-damage.png') });
  log('damage & repair: company cost/revenue posted to Job ID, agent-paid damage charged to owner');

  // ---------------------------------------------------------------- AI copilot NVOCC skills
  const skill = async (text) => {
    const r = await apiFetch(`/api/ai/draft`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    const body = await r.text();
    assert.equal(r.status, 200, `copilot skill failed for "${text}": ${body}`);
    return JSON.parse(body);
  };
  const sStatus = await skill(`status of SMCU${stamp}`);
  assert.equal(sStatus.skill, 'nvocc_container_status');
  assert.equal(sStatus.container.container_no, `SMCU${stamp}`);
  const sTariff = await skill(`detention tariff for SMCU${stamp} at JEA from 2026-03-02 to 2026-03-04`);
  assert.equal(sTariff.skill, 'nvocc_container_tariff');
  assert.equal(sTariff.preview.port_code, 'JEA');
  assert.match(sTariff.message, /180/);
  const sTariffApply = await skill(`apply detention tariff for SMCU${stamp} at JEA from 2026-03-05 to 2026-03-06 for SHP-3007 and bill customer`);
  assert.equal(sTariffApply.skill, 'nvocc_container_tariff');
  assert.equal(sTariffApply.bill_to, 'CUSTOMER');
  assert.equal(sTariffApply.charge, null);
  assert.equal(sTariffApply.customer_charge.layer, 'SELL');
  assert.equal(sTariffApply.customer_charge.charge_code, 'DET');
  // SHP-3007 is EUR; the USD 120 slab tariff converts at the reciprocal USD->EUR 0.92592593 -> 111.1111 EUR.
  assert.equal(Number(sTariffApply.customer_charge.amount), 111.1111);
  assert.equal(sTariffApply.customer_charge.currency, 'EUR');
  assert.equal(sTariffApply.customer_fx.tariff_currency, 'USD');
  assert.equal(Number(sTariffApply.customer_fx.tariff_amount), 120);
  assert.equal(sTariffApply.customer_fx.fx, '0.92592593');
  assert.match(sTariffApply.message, /customer SELL DET 111\.1111 EUR/);
  assert.match(sTariffApply.message, /converted from USD 120\.0000/);
  const sStock = await skill('agent stock');
  assert.equal(sStock.skill, 'nvocc_agent_stock');
  const sGlobal = await skill('global stock by country');
  assert.equal(sGlobal.skill, 'nvocc_global_stock');
  assert.ok(sGlobal.report.totals.containers >= 2, 'copilot global stock totals missing');
  assert.ok(sGlobal.report.by_continent.some((c) => c.continent_code === 'AS'), 'copilot global stock missing Asia');
  assert.ok(sGlobal.report.by_branch.some((b) => b.office_code === 'JEA'), 'copilot global stock missing JEA branch');
  assert.match(sGlobal.message, /available/);
  const sProj = await skill('booking projection 2026-02-01 to 2026-02-28');
  assert.equal(sProj.skill, 'nvocc_booking_projection');
  assert.ok(sProj.projection.summary && Array.isArray(sProj.projection.recommendations), 'copilot booking projection missing summary');
  assert.ok(sProj.projection.recommendations.some((r) => r.office_code === 'SIN' && r.container_type === '20GP'), 'copilot booking projection missing SIN 20GP decision');
  assert.match(sProj.message, /Available stock/);
  assert.match(sProj.message, /Sourcing:/);
  const sOwner = await skill('owner statement VEN-MSC');
  assert.equal(sOwner.skill, 'nvocc_owner_statement');
  assert.equal(sOwner.statement.owner.owner_code, 'OWN-VEN-MSC');
  const sHbl = await skill('HBL SHP-3007');
  assert.equal(sHbl.skill, 'nvocc_job_house_bill');
  assert.equal(sHbl.shipment.job_no, 'SHP-3007');
  const sDamage = await skill(`damage report SMCU${stamp}`);
  assert.equal(sDamage.skill, 'nvocc_damage_repair');
  assert.ok(sDamage.records.length >= 2, 'copilot damage skill missing records');
  const sJourneyStart = await skill(`start container journey for LEAS${stamp} by lease from VEN-MSC at JEA`);
  assert.equal(sJourneyStart.skill, 'nvocc_container_journey');
  assert.equal(sJourneyStart.acquisition.type, 'LEASE');
  assert.equal(sJourneyStart.acquisition.partner_code, 'VEN-MSC');
  assert.equal(sJourneyStart.container.owner_type, 'LEASED');
  assert.match(sJourneyStart.message, /journey started by Lease/);
  const sJourney = await skill(`journey of JRNU${stamp}`);
  assert.equal(sJourney.skill, 'nvocc_container_journey');
  assert.equal(sJourney.acquisition.type, 'ONE_WAY');
  assert.ok(sJourney.timeline.length >= 1, 'copilot journey skill missing timeline');
  log('AI copilot NVOCC skills: container status, tariff preview, agent stock, global stock, booking projection, journey, owner statement, HBL job and damage register');

  await page.locator('[data-cntrtab="containers"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/containers.png') });
  await page.locator('[data-cntrtab="movements"]').click();
  const movementsText = await page.locator('#view-containers').innerText();
  assert.match(movementsText, /Partner change history/i);
  assert.match(movementsText, /AG-DUBAI/);
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-movements.png') });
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
  const receipts = await (await apiFetch(`/api/wms/receipts`)).json();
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
  log('saved preview/operations.png, operations-form.png, logistics.png, trade-document-form.png, containers.png, container-movements.png, container-form.png, container-owners.png, container-reports.png, container-det.png and container-damage.png');

  const health = await (await apiFetch(`/api/health`)).json();
  log(`final counts: ${JSON.stringify(health.counts)} (${job})`);
  console.log('\nOPERATIONS FORMS SMOKE: PASS');
} catch (e) {
  console.error('\nOPERATIONS FORMS SMOKE: FAIL\n', e);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  child.kill('SIGTERM');
}
