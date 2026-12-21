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
  await page.locator('#modal.hidden').waitFor({ state: 'attached' });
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
  await page.locator('#modal.hidden').waitFor({ state: 'attached' });
  await page.locator('#health .dot.ok').waitFor();

  // Session token for API calls made outside the browser (the cookie is HttpOnly, so take the token from login).
  const loginRes = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: NEW_PW }) });
  const loginBody = await loginRes.json();
  assert.equal(loginRes.ok, true, `admin re-login failed: ${JSON.stringify(loginBody)}`);
  AUTH.headers = { Authorization: `Bearer ${loginBody.token}` };

  const closeModal = async () => {
    if (await page.locator('#modal.hidden').count()) return;
    await page.locator('#modal-card [data-act="0"]').first().click();
    await page.locator('#modal.hidden').waitFor({ state: 'attached' });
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
  const submitForm = async (label, { titleIncludes = '— result' } = {}) => {
    await clearToast();
    const before = errors.length;
    await page.locator('#modal-card [data-act="1"]').click();
    // Wait until the app either shows the result modal (after its refresh) or an error toast.
    await page.waitForFunction((needle) => {
      const h = document.querySelector('#modal-card h2')?.textContent || '';
      const t = document.querySelector('#toast');
      return h.includes(needle) || Boolean(t && !t.classList.contains('hidden') && t.classList.contains('error'));
    }, titleIncludes, { timeout: 20000 });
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
  assert.equal(await page.locator('[data-optab]').count(), 10);
  log('Operations view opened via keyboard shortcut 8');

  const tabs = [
    ['bookings', ['opCreateJob']],
    ['logistics', ['opMilestone', 'opContainerOp', 'opDocs', 'opTradeDoc', 'opImportCsv', 'opImportEdi']],
    ['quotes', ['opCreateQuote']],
    ['warehouse', ['opReceipt', 'opStorageQuote', 'opStoragePost', 'opDemurrage']],
    ['fleet', ['opFleet', 'opPayroll', 'opCreditNote']],
    ['ratecards', ['opRateCardNew']],
    ['consolidations', ['opConsolNew']],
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

  await page.locator('#refreshBtn').click(); // reload the SPA lists so the newly created jobs are in state.shipments
  const shipments = await (await apiFetch(`/api/shipments`)).json();
  const ownJob = shipments.shipments.find((x) => String(x.job_no || '').startsWith('SE-') || x.job_no === 'SE') || shipments.shipments.find((x) => Number(x.office_id) === 1) || shipments.shipments[0];
  const sid = ownJob.id;
  const job = ownJob.job_no;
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

  // ---------------------------------------------------------------- rate cards & tariff agreements
  await page.locator('[data-optab="ratecards"]').click();
  const cardBase = { layer: 'SELL', partner_id: '', charge_code: 'OFR', direction: 'EXPORT', pol: 'Jebel Ali', pod: 'Hamburg', container_type: '40HC', pricing_basis: 'UNIT', qty: 1, unit_rate: 1500, currency: 'USD', min_charge: 0, valid_from: '2026-02-01', valid_to: '2026-12-31', title: '', description: '', notes: '' };
  for (const [layer, rate] of [['SELL', 1500], ['COST', 1200]]) {
    await openForm('opRateCardNew');
    await fill({ ...cardBase, layer, unit_rate: rate });
    const text = await submitForm(`rate card ${layer} OFR`, { titleIncludes: 'Rate card RC-' });
    assert.match(text, /"card_no"\s*:\s*"RC-\d{4}-\d+/, `rate card ${layer}: no generated card number`);
  }
  await openForm('opRateCardNew');
  await fill({ ...cardBase, layer: 'SELL', charge_code: 'THC', container_type: '', unit_rate: 180, title: 'Hamburg THC sell', partner_id: 7 });
  assert.match(await submitForm('rate card SELL THC', { titleIncludes: 'Rate card RC-' }), /"charge_code"\s*:\s*"THC"/);
  const rcRegister = await (await apiFetch(`/api/rate-cards`)).json();
  assert.equal(rcRegister.rate_cards.length, 3, 'rate card register: expected 3 cards');
  assert.ok(rcRegister.rate_cards.every((c) => c.status === 'ACTIVE'), 'new cards should be ACTIVE for their valid window');
  await page.waitForFunction(() => (document.querySelector('#view-operations')?.innerText || '').includes('RC-'), null, { timeout: 10000 });
  const rcText = await page.locator('#view-operations').innerText();
  assert.match(rcText, /rate card register/i);
  assert.match(rcText, /1,500\.00 USD/);
  await page.locator('#view-operations').screenshot({ path: path.join(ROOT, 'preview/rate-cards.png') });
  // idempotent form re-open check: wrong basis for a UNIT card is rejected without leaving a bad row
  const badCard = await apiFetch(`/api/rate-cards`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...cardBase, mode: 'SEA', service_type: 'OCEAN_FCL', qty: 2, unit_rate: 100 }) });
  assert.equal(badCard.status, 422, 'UNIT card with qty=2 must be rejected');
  log('rate cards: 3 cards created (SELL OFR 1500, COST OFR 1200, SELL THC 180), register + validation OK');

  // Create Job form: matched cards prefill the four estimate buckets and render the matched lines
  await page.locator('[data-optab="bookings"]').click();
  await openForm('opCreateJob');
  await page.locator('#jobMode').selectOption('SEA');
  await fill({ service_type: 'OCEAN_FCL', direction: 'EXPORT', customer_id: 1, office_id: 1, carrier_id: 7, container_no: 'RATU3000001, RATU3000002', container_type: '40HC', pol: 'Jebel Ali', pod: 'Hamburg', gross_weight: 1000, volume_cbm: 20, currency: 'USD', fx_rate: 1, booking_date: '2026-02-10', cargo_desc: `Rate card smoke ${stamp}`, est_sell_freight: 0, est_buy_freight: 0, est_sell_local: 0, est_buy_local: 0, override: true });
  await page.waitForFunction(() => Number(document.querySelector('#f_est_sell_freight')?.value || 0) > 0, null, { timeout: 10000 });
  const pre = await page.evaluate(() => ({
    sf: document.querySelector('#f_est_sell_freight').value, bf: document.querySelector('#f_est_buy_freight').value,
    sl: document.querySelector('#f_est_sell_local').value, box: document.querySelector('#jobRateCardBox')?.innerText || '',
  }));
  assert.equal(Number(pre.sf), 3000, `card prefill sell freight: got ${pre.sf} (2 x 1500)`);
  assert.equal(Number(pre.bf), 2400, `card prefill buy freight: got ${pre.bf} (2 x 1200)`);
  assert.equal(Number(pre.sl), 180, `card prefill sell local: got ${pre.sl} (THC 180)`);
  assert.match(pre.box, /RC-\d{4}-\d+/);
  log(`Create Job form: rate cards prefilled SELL ${pre.sf} / COST ${pre.bf} / local ${pre.sl}, matched lines shown`);
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/rate-card-prefill.png') });
  const rcJob = await submitForm('rate-card prefilled SEA job', { titleIncludes: '— result' });
  assert.match(rcJob, /"job_no"\s*:\s*"SE-/, 'rate card job: no job number');
  const rcJobNo = (/job_no\W+(SE-[\d-]+)/.exec(rcJob) || [])[1];
  assert.ok(rcJobNo, 'rate card job: no job number in result');
  const rcDetail = await (await apiFetch(`/api/shipments/${rcJobNo}`)).json();
  assert.ok(Array.isArray(rcDetail.charges), `rate-card job detail has no charges array: ${JSON.stringify(rcDetail).slice(0, 300)}`);
  const rcLines = rcDetail.charges.filter((c) => c.source_type === 'RATE_CARD');
  assert.equal(rcLines.length, 3, `rate-card job should carry 3 RATE_CARD estimate lines, got ${rcLines.length}`);
  assert.deepEqual(rcLines.map((c) => `${c.layer}:${c.charge_code}:${c.amount}`).sort(), ['COST:OFR:2400.0000', 'SELL:OFR:3000.0000', 'SELL:THC:180.0000']);
  assert.ok(rcLines.every((c) => /^RATE_CARD:RC-\d{4}-\d+:/.test(c.source_ref)), 'rate card lines missing the RATE_CARD:<card_no>:<layer> source_ref tag');
  assert.equal(rcDetail.shipment.sell_est_total, '3180.0000', `est sell total 3000+180, got ${rcDetail.shipment.sell_est_total}`);
  assert.equal(rcDetail.shipment.buy_est_total, '2400.0000', `est buy total 2400, got ${rcDetail.shipment.buy_est_total}`);
  log(`rate-card job ${rcJobNo} booked: 3 RATE_CARD lines (OFR sell 3000, OFR cost 2400, THC sell 180), totals 3180 / 2400`);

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

  // ---------------------------------------------------------------- outbound documents (generated PDFs)
  await page.locator('[data-optab="logistics"]').click();
  await openForm('opOutboundDoc');
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/outbound-document-form.png') });
  await page.locator('#f_doc_type').selectOption('HOUSE_BL');
  await fill({ shipment_id: sid, doc_no: '', issue_date: '2026-02-16', notes: 'smoke HBL' });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await page.waitForFunction(() => /generated/.test(document.querySelector('#modal-card h2')?.textContent || ''), null, { timeout: 20000 });
  const hblTitle = await page.locator('#modal-card h2').innerText();
  assert.match(hblTitle, /^House Bill of Lading HBL-\d{4}-\d{4} — generated$/, `unexpected outbound title: ${hblTitle}`);
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/outbound-document-generated.png') });
  const outId = Number((await page.evaluate(async () => (await (await fetch('/api/outbound-documents?doc_type=HOUSE_BL&limit=1')).json()).documents[0].id)));
  assert.ok(outId > 0, 'outbound document was not registered');
  // "Open PDF" in the result modal opens the inline PDF (the tab starts at about:blank, so read the target from the fetch response)
  // "Open PDF" opens a viewer tab with no opener that embeds the PDF. Headless Chromium has no PDF viewer plugin, so
  // the iframe stays blank; verify the request/response that the tab's iframe sends (200 application/pdf, inline).
  let seen = null;
  page.context().on('response', async (res) => { if (res.url().endsWith(`/api/outbound-documents/${outId}/pdf?disposition=inline`)) { seen = { status: res.status(), type: res.headers()['content-type'], cd: res.headers()['content-disposition'], from: res.request().resourceType() }; } });
  const [hblTab] = await Promise.all([page.context().waitForEvent('page', { timeout: 15000 }), page.locator('#modal-card [data-act="0"]').click()]);
  for (let i = 0; i < 80 && !seen; i++) await delay(250);
  assert.ok(seen, 'the Open PDF tab did not request the inline PDF');
  assert.equal(seen.status, 200, 'Open PDF tab: unexpected HTTP status');
  assert.match(seen.type || '', /^application\/pdf/, 'Open PDF tab: wrong content type');
  assert.match(seen.cd || '', /^inline;/, 'Open PDF tab: inline disposition expected');
  assert.equal(await hblTab.evaluate(() => window.opener === null), true, 'PDF tab must not keep a window.opener');
  assert.equal(await hblTab.evaluate(() => document.querySelector('iframe')?.getAttribute('src')), `/api/outbound-documents/${outId}/pdf?disposition=inline`, 'PDF tab iframe src mismatch');
  await hblTab.close().catch(() => {});
  await page.locator('#modal-card [data-act="2"]').click(); // Close
  // the register row offers the PDF: "PDF" opens it inline in a new tab, "Download" saves it as an attachment
  const [inlinePage] = await Promise.all([page.context().waitForEvent('page', { timeout: 15000 }), page.locator(`.outboundPdf[data-id="${outId}"][data-mode="inline"]`).click()]);
  const [pdfDl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.locator(`.outboundPdf[data-id="${outId}"][data-mode="attachment"]`).click()]);
  assert.equal(pdfDl.suggestedFilename(), `freightledger-${hblTitle.split(' ').find((w) => w.startsWith('HBL-'))}-${job}.pdf`, `unexpected PDF filename: ${pdfDl.suggestedFilename()}`);
  await inlinePage.close().catch(() => {});
  const pdfRes = await apiFetch(`/api/outbound-documents/${outId}/pdf?disposition=inline`);
  assert.equal(pdfRes.status, 200, 'outbound PDF download failed');
  assert.equal(pdfRes.headers.get('content-type')?.split(';')[0], 'application/pdf');
  assert.match(pdfRes.headers.get('content-disposition') || '', /^inline;/, 'inline disposition expected');
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 8).toString('latin1'), '%PDF-1.4', 'downloaded file is not a PDF');
  assert.ok(pdfBuf.length > 2000, 'PDF too small');
  // back on the register (the PDF tab took the page away): the cancel click happens on the register view
  await page.locator('[data-optab="logistics"]').click(); // the register lives on the Logistics tab
  await page.locator(`.outboundCancel[data-id="${outId}"]`).waitFor({ state: 'visible' });
  await clearToast();
  await page.locator(`.outboundCancel[data-id="${outId}"]`).click();
  try {
    await page.waitForFunction((id) => {
      const r = document.querySelector(`.outboundPdf[data-id="${id}"]`)?.closest('tr');
      return Boolean(r && /CANCELLED/.test(r.textContent || ''));
    }, outId, { timeout: 15000 });
  } catch (e) {
    const dbg = await page.evaluate(() => ({
      toast: document.querySelector('#toast')?.textContent,
      toastClass: document.querySelector('#toast')?.className,
      modal: document.querySelector('#modal')?.className,
      modalTitle: document.querySelector('#modal-card h2')?.textContent,
      row: document.querySelector('.outboundPdf[data-id]')?.closest('tr')?.innerText?.slice(0, 300),
      cancelButtons: [...document.querySelectorAll('.outboundCancel')].map((b) => b.dataset.id),
    }));
    throw new Error(`outbound cancel did not land: ${JSON.stringify(dbg)}${e.message ? ' / ' + e.message : ''}`);
  }
  // "Download PDF" in the result modal is validated on a second document before the register row goes away
  await openForm('opOutboundDoc');
  await page.locator('#f_doc_type').selectOption('DELIVERY_ORDER');
  await fill({ shipment_id: sid, doc_no: '', issue_date: '2026-02-16', release_to: '', reason: '', notes: 'smoke DO' });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await page.waitForFunction(() => /^Delivery Order DO-/.test(document.querySelector('#modal-card h2')?.textContent || ''), null, { timeout: 20000 });
  const doTitle = await page.locator('#modal-card h2').innerText();
  const doId = Number((await page.evaluate(async () => (await (await fetch('/api/outbound-documents?doc_type=DELIVERY_ORDER&limit=1')).json()).documents[0].id)));
  assert.ok(doId > 0, 'delivery order was not registered');
  let doPdfUrl = '';
  page.on('request', (rq) => { if (rq.url().includes('/api/outbound-documents/') && rq.url().endsWith('/pdf?disposition=attachment')) doPdfUrl = rq.url(); });
  const [doDl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.locator('#modal-card [data-act="1"]').click()]);
  assert.ok(doPdfUrl.endsWith(`/api/outbound-documents/${doId}/pdf?disposition=attachment`), `unexpected "Download PDF" target: ${doPdfUrl || '(none)'}`);
  assert.equal(doDl.suggestedFilename(), `freightledger-${doTitle.split(' ').find((w) => w.startsWith('DO-'))}-${job}.pdf`, `unexpected "Download PDF" filename: ${doDl.suggestedFilename()}`);
  await page.locator('#modal-card [data-act="2"]').click(); // Close
  log(`outbound documents: House B/L ${hblTitle.replace(/ — generated$/, '')} generated from the UI, PDF download (${pdfBuf.length} bytes) + cancel from the register OK`);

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

  // Acquisition cost posting & one-way drop-off settlement: one-way lease fee -> lessor owner charge + Job COST line;
  // purchase cost -> capitalised to 1400 Container Fleet (3200 USD >= 2500 parks in the approval matrix); drop-off alerts.
  await page.locator('#acqCostCard').waitFor({ state: 'attached' });
  await page.locator('#acqCostCard').scrollIntoViewIfNeeded();
  assert.match(await page.locator('#acqCostCard').innerText(), /Acquisition cost posting register/i);
  assert.match(await page.locator('#acqCostCard').innerText(), new RegExp(`JRNU${stamp}`), 'acquisition posting register missing the journey container');
  assert.match(await page.locator('#oneWayDropOffCard').innerText(), /One-way drop-off alerts/i);

  await openForm('cntrAcqPreview');
  await fill({ container_id: journeyC.id });
  const acqPreview1 = await submitForm('preview one-way acquisition cost');
  assert.match(acqPreview1, /"kind"\s*:\s*"LEASE_FEE"/);
  assert.match(acqPreview1, /"charge_code"\s*:\s*"OWF"/);
  assert.match(acqPreview1, /"owner_charge"\s*:\s*"TO_OWNER"/);
  assert.match(acqPreview1, /"owner_code"\s*:\s*"OWN-VEN-ROTTERDAM"/);
  assert.match(acqPreview1, /"already_posted"\s*:\s*false/);

  await openForm('cntrAcqPost');
  await fill({ container_id: journeyC.id, due_date: '2026-03-01', reference_no: `OWF-SMOKE-${stamp}`, push_to_job: false, notes: `Smoke one-way fee ${stamp}` });
  const owPost = await submitForm('post one-way lease fee');
  assert.match(owPost, /"status"\s*:\s*"POSTED"/);
  assert.match(owPost, /"charge_type"\s*:\s*"LEASE_RENT"/);
  assert.match(owPost, /"direction"\s*:\s*"TO_OWNER"/);
  assert.match(owPost, /"owner_code"\s*:\s*"OWN-VEN-ROTTERDAM"/);
  assert.match(owPost, /"owner_charge"\s*:\s*\{[\s\S]*"reference_no"\s*:\s*"OWF-SMOKE-/);
  assert.match(owPost, /"amount"\s*:\s*"450/);
  assert.match(owPost, /"owner_code"\s*:\s*"OWN-VEN-ROTTERDAM"/);
  assert.match(owPost, /"job_charge"\s*:\s*null/);

  // the journey container now shows the acquisition journey as POSTED on its timeline and in its acquisition summary
  const journeyAfterPost = await (await apiFetch(`/api/containers/journey/${journeyC.id}`)).json();
  assert.equal(journeyAfterPost.acquisition.posting_status, 'POSTED', 'journey acquisition summary missing POSTED posting status');
  assert.equal(journeyAfterPost.acquisition.owner_charge_ref, `OWF-SMOKE-${stamp}`);
  assert.ok(journeyAfterPost.timeline.some((e) => e.source === 'ACQUISITION' && /Posted · owner charge/.test(e.detail || '')), 'journey timeline missing the acquisition posted note');

  // POSTED is guarded: posting the same one-way fee again is refused with a clear message
  await openForm('cntrAcqPost');
  await fill({ container_id: journeyC.id, push_to_job: false });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await page.locator('#toast.error:not(.hidden)').waitFor({ timeout: 15000 });
  assert.match(await page.locator('#toast').innerText(), /already charged/i);
  await closeModal();

  // purchase 3,200 USD (>= 2,500 threshold) parks in the maker-checker approval queue
  const purC = purchase.container;
  assert.equal(purC.container_no, `PURU${stamp}`, 'purchase container missing from journey start response');
  await openForm('cntrAcqPost');
  await fill({ container_id: purC.id, method: 'CREDIT', notes: `Smoke purchase ${stamp}` });
  const purPost = await submitForm('post purchase acquisition cost');
  assert.match(purPost, /"status"\s*:\s*"PENDING_APPROVAL"/);
  assert.match(purPost, /"approval_required"\s*:\s*true/);
  assert.match(purPost, /"method"\s*:\s*"CREDIT"/);
  const purVoucherNo = (/"voucher_no"\s*:\s*"([^"]+)"/.exec(purPost) || [])[1];
  assert.ok(purVoucherNo, 'parked purchase voucher number missing');
  const acqRegAfter = await (await apiFetch(`/api/containers/acquisition-cost?limit=200`)).json();
  const purRow = acqRegAfter.containers.find((c) => c.container_no === `PURU${stamp}`);
  assert.equal(purRow?.posting_status, 'PENDING_APPROVAL', 'purchase container not parked as PENDING_APPROVAL');
  assert.equal(purRow?.voucher_no, purVoucherNo);
  const owRow = acqRegAfter.containers.find((c) => c.container_no === `JRNU${stamp}`);
  assert.equal(owRow?.posting_status, 'POSTED');
  assert.equal(Number(owRow?.owner_charge_amount), 450);
  assert.equal(owRow?.return_office_code, 'ROT');

  // on the containers tab the cards list both containers with their posting state
  await page.waitForFunction((no) => (document.querySelector('#acqCostCard')?.innerText || '').includes(no), purVoucherNo, { timeout: 10000 });
  const acqCardText = await page.locator('#acqCostCard').innerText();
  assert.match(acqCardText, new RegExp(`PURU${stamp}`));
  assert.match(acqCardText, /PENDING APPROVAL/i);
  assert.match(acqCardText, new RegExp(`JRNU${stamp}`));
  assert.match(acqCardText, /OWN-VEN-ROTTERDAM/);
  assert.match(acqCardText, /450\.00 USD OPEN/);
  await page.locator('#acqCostCard').screenshot({ path: path.join(ROOT, 'preview/container-acquisition.png') });

  // one-way drop-off window: as of 2026-03-01 the 2026-02-10 one-way container (14-day allowance, due 2026-02-24) is OVERDUE
  const dropOffApi = await (await apiFetch(`/api/containers/one-way-dropoff?as_of=2026-03-01&flag=0`)).json();
  const journeyDrop = dropOffApi.containers.find((x) => x.container_no === `JRNU${stamp}`);
  assert.ok(journeyDrop, 'one-way drop-off report missing the journey container');
  assert.equal(journeyDrop.bucket, 'OVERDUE');
  assert.equal(journeyDrop.dropoff_due_date, '2026-02-24');
  assert.equal(journeyDrop.overdue_days, 5);
  assert.equal(journeyDrop.return_office_code, 'ROT');
  assert.equal(dropOffApi.overdue_count, dropOffApi.containers.filter((x) => x.bucket === 'OVERDUE').length);
  await openForm('cntrDropOffEdit');
  await fill({ within_days: 7, allowed_days: 14, as_of: '2026-03-01', include_all: true });
  const dropOffResult = await submitForm('apply one-way drop-off window');
  assert.match(dropOffResult, /"as_of"\s*:\s*"2026-03-01"/);
  assert.match(dropOffResult, /"bucket"\s*:\s*"OVERDUE"/);
  await page.waitForFunction((no) => (document.querySelector('#oneWayDropOffCard')?.innerText || '').includes(no), `JRNU${stamp}`, { timeout: 10000 });
  const dropCardText = await page.locator('#oneWayDropOffCard').innerText();
  assert.match(dropCardText, /OVERDUE/i);
  assert.match(dropCardText, /2026-02-24/);
  assert.match(dropCardText, /overdue/i);
  await page.locator('#oneWayDropOffCard').scrollIntoViewIfNeeded();
  await page.locator('#oneWayDropOffCard').screenshot({ path: path.join(ROOT, 'preview/container-dropoff.png') });
  await page.locator('#cntrDropOffReset').click();
  await page.waitForFunction(() => !document.querySelector('#cntrDropOffReset'), null, { timeout: 10000 });
  log('acquisition cost posting: one-way fee -> lessor owner charge (LEASE_RENT / TO_OWNER, OWF) + journey POSTED event, duplicate guard, purchase parked PENDING_APPROVAL, drop-off window filter -> OVERDUE alert');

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

  // Owner statement opens the printable statement; its JSON view is still reachable from the modal toolbar.
  await openForm('cntrOwnerStatement');
  await fill({ owner_id: ownerId });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await page.waitForSelector('#ownerStatementFrame', { timeout: 15000 });
  const stmtText0 = await page.frameLocator('#ownerStatementFrame').locator('body').innerText();
  assert.match(stmtText0, /Statement of account/);
  assert.match(stmtText0, /OWN-VEN-EMIR/);
  assert.match(stmtText0, /Open balances/i);
  await page.locator('#stmtJson').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const statementResult = await page.locator('#modal-card').innerText();
  assert.match(statementResult, /"open_balances"/);
  assert.match(statementResult, /"stock"/);
  assert.match(statementResult, /"lease_accrued_vs_charged"/);
  log('owner statement: printable view + JSON data both available from the statement dialog');
  await closeModal();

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
  await page.waitForFunction(() => !!document.querySelector('#globalStockCard canvas, #globalStockCard table'), null, { timeout: 10000 }).catch(() => {});
  await page.waitForFunction(() => !!document.querySelector('#globalStockCard') && document.querySelector('#globalStockCard').isConnected && getComputedStyle(document.querySelector('#globalStockCard')).opacity !== '0', null, { timeout: 10000 }).catch(() => {});
  await delay(400);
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
  await delay(300); // let the refresh that follows the projection run finish rendering before the card is photographed
  await page.locator('#bookingProjectionCard').screenshot({ path: path.join(ROOT, 'preview/container-projection.png') });
  log('booking projection: demand vs available stock, surplus/shortfall and purchase/lease/rent/one-way decision');
  const agentStock = await (await apiFetch(`/api/containers/agent-stock`)).json();
  assert.ok(!agentStock.agents.find((a) => a.agent_code === 'AG-DUBAI'), 'returned container still counted as agent stock');
  const movementStatus = await (await apiFetch(`/api/containers/movement-status`)).json();
  const moved = movementStatus.containers.find((c) => c.container_no === `SMCU${stamp}`);
  assert.ok(moved?.owner_stock_since, 'movement status missing owner-stock date');
  assert.equal(moved?.owner_partner_code, 'VEN-EMIR', 'movement status missing owner');
  assert.equal(moved?.job_no, job, 'movement status missing last job');
  log('container owners: charges, settlement, refund and owner-stock return posted per branch');

  await page.locator('[data-cntrtab="owners"]').click();
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-owners.png') });

  // Owner statement printable (HTML -> PDF via browser print) + CSV export, and container register CSV download
  await closeModal().catch(() => {});
  await page.locator('#cntrOwnerStmtCsv').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  await fill({ owner_id: ownerId });
  await page.locator('#modal-card [data-act="1"]').click();
  await page.waitForSelector('#ownerStatementFrame', { timeout: 10000 });
  const stmtFrameText = await page.frameLocator('#ownerStatementFrame').locator('body').innerText();
  assert.match(stmtFrameText, /Statement of account/);
  assert.match(stmtFrameText, /OWN-VEN-EMIR/);
  assert.ok(stmtFrameText.includes('SMCU' + stamp), 'statement must list the owner container');
  assert.match(stmtFrameText, /CHARGES \(\d+\)/i);
  assert.match(stmtFrameText, /SETTLEMENTS \(\d+\)/i);
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/owner-statement-print.png') });
  const [stmtDl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.locator('#stmtCsv').click()]);
  assert.match(stmtDl.suggestedFilename(), /^owner-statement-OWN-VEN-EMIR-\d{4}-\d{2}-\d{2}\.csv$/);
  const stmtCsvText = (await (await apiFetch(`/api/containers/owner-statement/export?owner_id=${ownerId}&format=csv`)).text()).replace(/^\uFEFF/, '');
  assert.match(stmtCsvText, /\r\nCHARGES\r\n/);
  assert.match(stmtCsvText, new RegExp('SMCU' + stamp));
  assert.match(stmtCsvText, /\r\nSETTLEMENTS\r\n/);
  const stmtHtmlRes = await apiFetch(`/api/containers/owner-statement/export?owner_id=${ownerId}&format=html`);
  assert.match(stmtHtmlRes.headers.get('content-type') || '', /text\/html/);
  const stmtHtml = await stmtHtmlRes.text();
  assert.match(stmtHtml, /Statement of account/);
  assert.match(stmtHtml, /window\.print\(\)/);
  await page.locator('#stmtClose').click();
  log('owner statement: printable HTML view opens in the modal (Print / Save as PDF), CSV download + HTML export carry charges, settlements, stock and balances');

  await page.locator('[data-cntrtab="containers"]').click();
  await page.locator('#cntrExportCsv').waitFor();
  await page.locator('#cntrExportCsv').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const [regDl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.locator('#modal-card [data-act="1"]').click()]);
  assert.match(regDl.suggestedFilename(), /^containers-\d{4}-\d{2}-\d{2}\.csv$/);
  const regRes = await apiFetch('/api/containers/export?register=containers');
  assert.match(regRes.headers.get('content-type') || '', /text\/csv/);
  assert.match(regRes.headers.get('content-disposition') || '', /^attachment; filename="containers-\d{4}-\d{2}-\d{2}\.csv"$/);
  const regText = (await regRes.text()).replace(/^\uFEFF/, '');
  assert.match(regText.split('\r\n')[0], /container_no,container_type,status/);
  assert.match(regText, new RegExp('SMCU' + stamp));
  const stmtMeta = await (await apiFetch(`/api/containers/owner-statement?owner_id=${ownerId}`)).json();
  const ocRes = await apiFetch(`/api/containers/export?register=owner-containers&owner_partner_id=${stmtMeta.owner.partner_id}`);
  const ocText = (await ocRes.text()).replace(/^\uFEFF/, '');
  assert.match(ocText.split('\r\n')[0], /owner_code,owner_name/);
  assert.match(ocText, new RegExp('SMCU' + stamp));
  log('container register CSV download from the UI and API (containers, owner-containers) with RFC 4180 quoting + attachment headers');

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
    office_id: 1, container_id: containerId, charge_type: 'DETENTION', start_date: '2026-03-02', end_date: '2026-03-04',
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

  // ---------------------------------------------------------------- free-time expiry alerts / exposure
  const pastDate = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const futureDate = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  // Container numbers are capped at 11 chars (ISO 6346 is 4 letters + 7 digits): the stamp itself is the 7 digits.
  const expNo = (suffix) => `EX${suffix}${stamp}`.slice(0, 4 + suffix.length) + String(stamp).slice(-(7 - suffix.length));
  const expReg = async (suffix, extra) => {
    const r = await apiFetch('/api/containers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        container_no: expNo(suffix), container_type: '40GP', status: 'GATED_OUT',
        owner_type: 'LEASED', owner_partner_id: ownerId, current_office_id: extra.office_id || 2,
        record_movement: false, ...extra,
      }),
    });
    const body = await r.json();
    assert.equal(r.status, 200, `register exposure container ${suffix} failed: ${JSON.stringify(body)}`);
    return body;
  };
  // the smoke run serves web/app.js from disk — make sure the browser has the det-exposure wiring (no stale cache)
  assert.ok((await (await apiFetch('/app.js')).text()).includes('/api/containers/det-exposure'), 'web/app.js served by the smoke server lacks the det-exposure call');
  // Register the overdue container on a job that actually names the JEA port: SHP-3001 is CNSHA -> AEJEA (UN/LOCODE
  // of JEA). (SHP-3007's pol/pod are city names, so it never names a tariff port.)
  const jeaJob = (await (await apiFetch('/api/shipments')).json()).shipments.find((s) => s.job_no === 'SHP-3001');
  assert.ok(jeaJob, 'SHP-3001 missing from seeded shipments');
  await expReg('OV8', { free_until: pastDate(8), shipment_id: jeaJob.id });
  // A container without a job (no port hint) — still listed, with a pricing note explaining the ambiguous detention port.
  await expReg('OV8B', { free_until: pastDate(8), office_id: 2 });
  // Rotterdam branch (NL) with ROT as the single NL tariff port -> prices without a job.
  await expReg('OV5', { free_until: pastDate(5), office_id: 3 });
  await expReg('SO2', { free_until: futureDate(2), office_id: 3 });
  await expReg('RET', { free_until: pastDate(3), office_id: 3, status: 'EMPTY_RETURNED' });
  // Also register a container whose free time has NOT ended (free_until 10 days out): it must stay out of the default
  // exposure list, but its free_until still has to be remembered (regression: the insert used to drop free_until).
  const UPNO = expNo('UP10');
  const upReg = await expReg('UP10', { free_until: futureDate(10), office_id: 3 });
  assert.equal(String(upReg.free_until ?? '').slice(0, 10), futureDate(10), 'register container dropped free_until');
  // Outside the window a container is only listed with include_all=1, bucketed UPCOMING; inside the window it is DUE_SOON.
  const upAll = await (await apiFetch('/api/containers/det-exposure?include_all=1')).json();
  const upItem = upAll.containers.find((c) => c.container_no === UPNO);
  assert.equal(upItem?.bucket, 'UPCOMING', 'include_all=1 must list the container still within free time as UPCOMING');
  assert.equal(upItem?.days_left, 10);
  assert.equal(upItem?.estimated_exposure_usd, '0.0000');
  const upExp = await (await apiFetch('/api/containers/det-exposure?include_all=1&within_days=30')).json();
  assert.equal(upExp.containers.find((c) => c.container_no === UPNO)?.bucket, 'DUE_SOON', 'a container 10 days out is DUE_SOON in a 30-day window');
  const exp = await (await apiFetch('/api/containers/det-exposure')).json();
  assert.equal(exp.exposure_currency, undefined);
  assert.equal(exp.within_days, 7);
  assert.ok(exp.count >= 4 && exp.overdue_count >= 2 && exp.due_soon_count >= 1, `det-exposure summary wrong: ${JSON.stringify({ count: exp.count, overdue: exp.overdue_count, due_soon: exp.due_soon_count })}`);
  // JEA (AE) DEMURRAGE 1-5d @80, 6-15d @140, 16+ @220; DETENTION 1-5d @60, 6+ @110 (seed).
  // Overdue 8 days (40GP, ALL slabs): DEM 5x80 + 3x140 = 820, DET 5x60 + 3x110 = 630 -> 1450.0000 USD.
  const OV8NO = expNo('OV8');
  const SO2NO = expNo('SO2');
  const ov8 = exp.containers.find((c) => c.container_no === OV8NO);
  assert.ok(ov8, 'overdue container missing from det-exposure');
  assert.equal(ov8.bucket, 'OVERDUE');
  assert.equal(ov8.overdue_days, 8);
  assert.equal(ov8.country_code, 'AE');
  assert.equal(ov8.job_no, 'SHP-3001');
  const ov8Dem = ov8.legs.find((l) => l.charge_type === 'DEMURRAGE');
  const ov8Det = ov8.legs.find((l) => l.charge_type === 'DETENTION');
  assert.equal(ov8Dem?.port_code, 'JEA');
  assert.equal(ov8Dem?.chargeable_days, 8);
  assert.equal(ov8Dem?.amount, '820.0000');
  assert.equal(ov8Det?.port_code, 'JEA');
  assert.equal(ov8Det?.amount, '630.0000');
  assert.equal(ov8.legs.length, 2);
  assert.equal(ov8.estimated_exposure_usd, '1450.0000');
  assert.equal(ov8.pricing_note, null);
  // Rotterdam (NL): DEM 1-5d @90; DET 1-3d @75, 4+ @130. Overdue 5 days: DEM 5x90 = 450, DET 3x75 + 2x130 = 485 -> 935.
  const ov5 = exp.containers.find((c) => c.container_no === expNo('OV5'));
  assert.ok(ov5, 'Rotterdam overdue container missing from det-exposure');
  assert.equal(ov5.overdue_days, 5);
  assert.equal(ov5.legs.find((l) => l.charge_type === 'DEMURRAGE')?.port_code, 'ROT');
  assert.equal(ov5.estimated_exposure_usd, '935.0000');
  // No job hint -> AE has two detention tariff ports (AUH from the new slab, JEA): DEM still prices to JEA (single demurrage port) and the DET leg is skipped with a note.
  const ov8b = exp.containers.find((c) => c.container_no === expNo('OV8B'));
  assert.ok(ov8b, 'container without job hint missing from det-exposure');
  assert.equal(ov8b.estimated_exposure_usd, '820.0000');
  assert.match(String(ov8b.pricing_note || ''), /multiple DETENTION tariff ports for AE/i);
  assert.equal(ov8b.legs.length, 1);
  assert.ok(exp.containers.every((c) => c.bucket !== 'UPCOMING' && c.status !== 'RETIRED' && c.status !== 'EMPTY_RETURNED'), 'det-exposure listed an upcoming/returned container');
  for (let i = 1; i < exp.containers.length; i++) assert.ok(Number(exp.containers[i - 1].estimated_exposure_usd) >= Number(exp.containers[i].estimated_exposure_usd), 'det-exposure not sorted by exposure');
  const so2 = exp.containers.find((c) => c.container_no === SO2NO);
  assert.equal(so2?.bucket, 'DUE_SOON');
  assert.equal(so2?.estimated_exposure_usd, '0.0000');
  // filters are validated server-side and the POST twin accepts the same options
  assert.equal((await apiFetch('/api/containers/det-exposure?within_days=-1')).status, 422);
  assert.equal((await apiFetch('/api/containers/det-exposure?charge_type=INVALID')).status, 422);
  const expPost = await (await apiFetch('/api/containers/det-exposure', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ within_days: 0, charge_type: 'DETENTION' }) })).json();
  assert.equal(expPost.within_days, 0);
  assert.ok(expPost.containers.every((c) => c.bucket === 'OVERDUE'), 'within_days=0 returned a due-soon container');
  assert.ok(expPost.containers.some((c) => c.container_no === OV8NO));

  // DEM/DET tab renders the alert card; the window/filter modal narrows it to a single container
  // Fetch the page's own current view of the exposure (the browser's state) through the refresh button:
  // the containers above were registered through the API, so the page only re-reads them on refresh.
  await page.locator('#refreshBtn').click();
  await page.waitForFunction((no) => (document.querySelector('#detExposureTabCard')?.innerText || '').includes(no), OV8NO, { timeout: 15000 });
  const expTabText = await page.locator('#detExposureTabCard').innerText();
  assert.ok(expTabText.includes(OV8NO), `DEM/DET free-time card never listed ${OV8NO}: ${expTabText.slice(0, 400)}`);
  assert.match(expTabText, /Free-time expiry alerts/i);
  assert.match(expTabText, /OVERDUE/);
  assert.match(expTabText, /DUE SOON/);
  assert.match(expTabText, /DEM 8d: 5d×80\.00 \+ 3d×140\.00 = 820\.00 USD · DET 8d: 5d×60\.00 \+ 3d×110\.00 = 630\.00 USD/);
  assert.ok(await page.locator('.detApplyFromExposure').count() >= 1, 'overdue alert row has no apply-tariff shortcut');
  assert.equal(await page.locator('#detExposureReset').count(), 0, 'reset filters button should only show when filters are applied');
  await page.locator('#detExposureEdit').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  await fill({ within_days: 0, charge_type: 'DETENTION', as_of: '' });
  const expEditResult = await submitForm('apply free-time filters');
  // The modal narrowed the card to overdue-only DETENTION. Expected rows (plus the smoke's first container
  // SMCU…, free_until 2026-03-01 in AE, which is overdue by a few hundred days — so assert on rows, not totals):
  //   SMCU   (AE, job = EUR job of the smoke, no AE port hint -> detention port ambiguous): note, 0 priced
  //   EXOV8  (AE/JEA, job SHP-3001, 8d overdue): 5d x 60 + 3d x 110 = 630.0000
  //   EXOV5  (NL/ROT, 5d overdue): 3d x 75 + 2d x 130 = 485.0000
  //   EXOV8B (AE, no job hint -> detention port ambiguous): 0.0000 with a pricing note
  //   EXSO2  (due soon) excluded because within_days=0
  assert.match(expEditResult, /"within_days"\s*:\s*0/);
  assert.match(expEditResult, /"charge_type"\s*:\s*"DETENTION"/);
  assert.match(expEditResult, /"due_soon_count"\s*:\s*0\b/);
  assert.match(expEditResult, /"overdue_count"\s*:\s*\d+\b/);
  assert.ok(!expEditResult.includes(SO2NO), 'DETENTION-only overdue filter still lists a due-soon container');
  assert.ok(!expEditResult.includes(UPNO), 'UPCOMING container listed by default exposure');
  const expEditBody = await (await apiFetch('/api/containers/det-exposure?within_days=0&charge_type=DETENTION')).json();
  const legsOf = (no) => Number(expEditBody.containers.find((c) => c.container_no === no)?.estimated_exposure_usd);
  assert.equal(legsOf(OV8NO), 630, `DETENTION-only exposure of ${OV8NO} must be 630.0000`);
  assert.equal(legsOf(expNo('OV5')), 485, `DETENTION-only exposure of ${expNo('OV5')} must be 485.0000`);
  assert.equal(legsOf(expNo('OV8B')), 0, 'ambiguous detention port must price to 0');
  assert.equal(expEditBody.total_exposure_usd, expEditBody.overdue_exposure_usd);
  assert.equal(Number(expEditBody.total_exposure_usd), expEditBody.containers.reduce((s, c) => s + Number(c.estimated_exposure_usd), 0), 'DETENTION-only total must equal the sum of container exposures');
  assert.match(expEditResult, new RegExp(`"container_no"\\s*:\\s*"${OV8NO}`));
  assert.equal(await page.locator('#detExposureReset').count(), 1, 'reset filters button missing after applying filters');
  const filteredTab = await page.locator('#detExposureTabCard').innerText();
  assert.match(filteredTab, /DETENTION only/);
  assert.match(filteredTab, /DET [0-9]+d: 5d×60\.00 \+ 3d×110\.00 = 630\.00 USD/);
  assert.match(filteredTab, /DET [0-9]+d: 3d×75\.00 \+ 2d×130\.00 = 485\.00 USD/);
  assert.match(filteredTab, /multiple DETENTION tariff ports for AE/i);
  assert.ok(!filteredTab.includes(SO2NO), 'DETENTION-only overdue filter still lists a due-soon container');
  await page.locator('#detExposureReset').click();
  await page.waitForFunction((no) => (document.querySelector('#detExposureTabCard')?.innerText || '').includes(no), SO2NO, { timeout: 10000 });

  // the alert row can jump straight into applying the tariff for that container
  const expApplyBtn = page.locator(`.detApplyFromExposure[data-id="${ov8.container_id}"]`);
  await expApplyBtn.scrollIntoViewIfNeeded();
  await expApplyBtn.click();
  await page.locator('#modal:not(.hidden)').waitFor();
  assert.match(await page.locator('#modal-card h2').innerText(), /Apply DEM\/DET tariff/i);
  await closeModal();

  // dashboard: metric card + free-time expiry alerts card, anomaly feed rows
  await page.locator('[data-view="dashboard"]').click();
  await page.locator('#view-dashboard:not(.hidden)').waitFor();
  await page.waitForFunction(() => /FREE-TIME ALERTS|Free-time alerts/i.test(document.querySelector('#view-dashboard')?.innerText || '') && document.querySelector('#detExposureCard'), null, { timeout: 20000 });
  const dashText = await page.locator('#view-dashboard').innerText();
  assert.match(dashText, /Free-time alerts/i);
  assert.match(dashText, /Overdue \d+ · due soon \d+ · exposure/i);
  const expCard = await page.locator('#detExposureCard').innerText();
  assert.match(expCard, /Free-time expiry alerts/i);
  assert.match(expCard, new RegExp(OV8NO));
  assert.match(expCard, /OVERDUE/i);
  assert.match(expCard, /DUE SOON/i);
  assert.match(expCard, /estimated exposure/i);
  await page.locator('#detExposureCard').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(ROOT, 'preview/dashboard-free-time.png'), fullPage: false });
  await page.locator('#view-dashboard').screenshot({ path: path.join(ROOT, 'preview/dashboard.png') });
  // follow the card's call-to-action: Containers opens straight on the DEM/DET tab
  await page.locator('#detExposureCard [data-go="containers"]').scrollIntoViewIfNeeded();
  await page.locator('#detExposureCard [data-go="containers"]').click();
  await page.locator('#view-containers:not(.hidden)').waitFor();
  await page.locator('#view-containers:not(.hidden)').waitFor();
  // the new view re-renders asynchronously after its refresh() — retry the scroll until the card element is stable
  await page.locator('#detExposureTabCard').waitFor({ state: 'attached' });
  for (let i = 0; ; i++) {
    try { await page.locator('#detExposureTabCard').scrollIntoViewIfNeeded({ timeout: 2000 }); break; } catch (e) { if (i >= 10) throw e; await delay(200); }
  }
  assert.match(await page.locator('[data-cntrtab="det"]').getAttribute('class'), /active/, 'dashboard CTA did not open the DEM/DET tab');
  await page.waitForFunction((no) => (document.querySelector('#detExposureTabCard')?.innerText || '').includes(no), OV8NO, { timeout: 15000 });
  await delay(300); // let the last re-render settle before scrolling/screenshotting
  for (let i = 0; ; i++) {
    try { await page.locator('#detExposureTabCard').scrollIntoViewIfNeeded({ timeout: 2000 }); break; } catch (e) { if (i >= 10) throw e; await delay(200); }
  }
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-det-exposure.png') });
  log('free-time expiry alerts: det-exposure API, dashboard card + metric, DEM/DET tab card, window/filter modal, apply-tariff shortcut');
  log('DEM/DET: slab quote, owner charge, container tariff application and new port slab');

  // ---------------------------------------------------------------- DEM/DET waiver workflow (maker-checker)
  // A second operator (manager role) is created through the admin user API so the waiver request (made by the
  // signed-in admin in the UI) can be approved by SOMEONE ELSE, and the self-approval guard can be exercised too.
  const wvManagerUser = `wvapprover.${stamp}`;
  const wvManagerPw = `WvApprove${stamp}!9`;
  const wvMkRes = await apiFetch(`/api/auth/users`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: wvManagerUser, full_name: 'Smoke Waiver Approver', role: 'MANAGER', office_id: 1, password: wvManagerPw }),
  });
  const wvMk = await wvMkRes.json();
  assert.equal(wvMkRes.status, 200, `create waiver approver failed: ${JSON.stringify(wvMk)}`);
  const wvLoginRes = await apiFetch(`/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: wvManagerUser, password: wvManagerPw }),
  });
  const wvLogin = await wvLoginRes.json();
  assert.equal(wvLoginRes.ok, true, `waiver approver login failed: ${JSON.stringify(wvLogin)}`);
  const wvChgRes = await fetch(`${base}/api/auth/change-password`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wvLogin.token}` },
    body: JSON.stringify({ current_password: wvManagerPw, new_password: `WvChanged${stamp}#7` }),
  });
  assert.equal(wvChgRes.status, 200, `waiver approver forced password change failed: ${await wvChgRes.text()}`);
  const wvManagerToken = wvLogin.token;
  const wvManagerHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${wvManagerToken}` };

  // the applied BOTH application is still WIP on the customer leg -> request a PARTIAL waiver of its open owner charge
  const wvAppRow = (await (await apiFetch(`/api/containers/det-applications`)).json()).applications.find((a) => a.id === applied.id);
  assert.ok(wvAppRow && wvAppRow.charge_id, 'applied tariff has no owner charge to waive');
  const wvChargeBefore = wvAppRow.charge_amount;
  const wvBtn = page.locator(`.detWaive[data-id="${applied.id}"]`);
  await wvBtn.waitFor({ state: 'visible' });
  await wvBtn.click();
  await page.locator('#modal:not(.hidden)').waitFor();
  await fill({ mode: 'PARTIAL', amount: 30, reason: `Smoke waiver ${stamp}` });
  const wvReqResult = await submitForm('request waiver');
  assert.match(wvReqResult, /"status"\s*:\s*"REQUESTED"/);
  assert.match(wvReqResult, /"mode"\s*:\s*"PARTIAL"/);
  assert.match(wvReqResult, /"requested_amount"\s*:\s*"30\.0000"/);
  await page.waitForSelector('#detWaiverPendingCard', { timeout: 10000 });
  const wvPending = await (await apiFetch(`/api/containers/det-waivers`)).json();
  assert.ok(wvPending.pending.some((p) => p.id === applied.id), 'waiver request missing from the pending queue');
  const wvAnom = (await (await apiFetch(`/api/anomalies`)).json()).anomalies.find((a) => a.code === 'DET_WAIVER_PENDING' && a.application_id === applied.id);
  assert.ok(wvAnom, 'DET_WAIVER_PENDING anomaly missing for the requested waiver');
  // the admin (same user who requested it) is refused by maker-checker on approval
  const wvSelfRes = await apiFetch(`/api/containers/det-applications/${applied.id}/waive/approve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'self' }),
  });
  assert.equal(wvSelfRes.status, 403, 'self-approval of a waiver must be refused with 403');
  // a different manager approves via the API (the UI request already proved the request leg)
  const wvAppRes = await fetch(`${base}/api/containers/det-applications/${applied.id}/waive/approve`, {
    method: 'POST', headers: wvManagerHeaders, body: JSON.stringify({ note: 'Approved in smoke' }),
  });
  const wvApp = await wvAppRes.json();
  assert.equal(wvAppRes.status, 200, `waiver approval failed: ${JSON.stringify(wvApp)}`);
  assert.equal(wvApp.status, 'APPROVED');
  assert.equal(wvApp.approved_amount, '30.0000');
  assert.equal(wvApp.owner_charge.amount_after, (Number(wvChargeBefore) - 30).toFixed(4), 'owner charge not reduced by the approved waiver');
  assert.ok(wvApp.voucher && wvApp.voucher.status === 'POSTED', 'waiver write-off voucher not posted');
  // this application was invoiced earlier (customer SELL is INVOICED) -> the waiver must credit the customer
  assert.ok(wvApp.customer_charge, 'waiver approval returned no customer_charge breakdown');
  assert.ok(Number(wvApp.customer_charge.amount_after) < Number(wvApp.customer_charge.amount_before), 'invoiced customer SELL line was not reduced by the waiver');
  assert.ok(wvApp.customer_charge.credit_note && wvApp.customer_charge.credit_note.status === 'POSTED', `credit note for the invoiced customer leg not posted: ${JSON.stringify(wvApp.customer_charge)}`);
  const wvCnNo = wvApp.customer_charge.credit_note.voucher_no;
  assert.match(wvCnNo, /^CRN-/, 'waiver credit note number expected');
  // UI: register shows APPROVED + the pending queue is empty again; audit trail captured
  // The approval was made out-of-band (API by a manager), so pull the fresh data into the SPA: click Refresh (R)
  // and re-open the DEM/DET tab; wait until the applied row itself shows the APPROVED waiver pill.
  await page.locator('#refreshBtn').click();
  await page.locator('[data-cntrtab="det"]').click();
  // textContent (not innerText): the register is very long and innerText clips to the rendered viewport.
  // Wait until the applied row itself shows the APPROVED waiver pill with the USD 30.00 reduction.
  await page.waitForFunction(() => /APPROVED[\s\S]{0,40}30\.00 USD/i.test(document.querySelector('#view-containers')?.textContent || ''), null, { timeout: 15000 });
  const wvTabText = await page.locator('#view-containers').textContent();
  assert.match(wvTabText, /APPROVED/, 'register does not show the APPROVED waiver status');
  const wvAfterList = await (await apiFetch(`/api/containers/det-waivers?applied_no=${encodeURIComponent(appliedNo)}`)).json();
  const wvAuditActions = wvAfterList.audit.map((a) => a.action).sort();
  assert.deepEqual(wvAuditActions, ['DET_WAIVER_APPROVE', 'DET_WAIVER_REQUEST'], 'waiver audit trail incomplete');
  assert.equal(wvAfterList.pending.filter((p) => p.id === applied.id).length, 0, 'approved waiver still in the pending queue');
  // textContent (not innerText): the register is very long and innerText clips to the rendered viewport
  assert.match(wvTabText, /APPROVED[\s\S]{0,40}30\.00 USD/i, 'register does not show the approved waiver amount');
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-det-waiver.png') });
  log('DEM/DET waiver: PARTIAL request in the UI -> maker-checker queue + anomaly -> self-approval 403 -> manager approval reduces owner charge, scales customer SELL line, posts write-off voucher + audit trail');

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

  // ---------------------------------------------------------------- damage repair approval threshold (maker-checker)
  // A repair at/above the USD threshold (default 1000) starts PENDING: no post button, queue card + anomaly,
  // the requester cannot approve, a different manager approves via the API, then it posts to SETTLED.
  const bigDmgRes = await apiFetch(`/api/containers/damage-repairs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      container_id: containerId, owner_id: '', agent_partner_id: 11, shipment_id: sid,
      report_date: '2026-02-24', damage_type: 'CORROSION', severity: 'MAJOR', description: `Heavy corrosion ${stamp}`,
      location: 'Jebel Ali CY', status: 'REPORTED', repair_vendor: 'Smoke Workshop', currency: 'USD',
      cost_amount: 1500, revenue_amount: 1500, payer_role: 'OWNER', collector_role: 'OWNER', notes: `Big repair ${stamp}`,
    }),
  });
  const bigDmg = await bigDmgRes.json();
  assert.equal(bigDmgRes.status, 200, `big damage record failed: ${JSON.stringify(bigDmg)}`);
  assert.equal(bigDmg.approval_status, 'PENDING', 'repair above the USD threshold must start PENDING');
  assert.equal(bigDmg.approval_amount_usd, '1500.0000');
  assert.equal(bigDmg.approval_threshold, '1000.0000');
  // the UI must not offer Post on a PENDING record; the approval queue card + anomaly must show it
  // (the record was created through the API, so ask the SPA to reload its data first)
  await page.locator('#refreshBtn').click();
  await page.locator('[data-cntrtab="damage"]').click();
  await page.waitForFunction((no) => (document.querySelector('#view-containers')?.textContent || '').includes(no), bigDmg.record_no, { timeout: 10000 });
  assert.equal(await page.locator(`.dmgPost[data-id="${bigDmg.id}"]`).count(), 0, 'PENDING damage record must not expose a Post button');
  assert.ok(await page.locator(`.dmgApprove[data-id="${bigDmg.id}"]`).count() >= 1, 'PENDING damage record has no Approve button');
  await page.waitForSelector('#dmgApprovalPendingCard', { timeout: 10000 });
  const bigDmgAnom = (await (await apiFetch(`/api/anomalies`)).json()).anomalies.find((a) => a.code === 'DAMAGE_APPROVAL_PENDING' && a.record_id === bigDmg.id);
  assert.ok(bigDmgAnom, 'DAMAGE_APPROVAL_PENDING anomaly missing for the big damage record');
  const bigDmgList = await (await apiFetch(`/api/containers/damage-approvals`)).json();
  assert.ok(bigDmgList.pending.some((d) => d.id === bigDmg.id), 'big damage record missing from the approval queue');
  assert.equal(bigDmgList.threshold_usd, '1000.0000');
  // posting while PENDING is refused (409), self-approval is refused (403)
  const bigDmgPostEarly = await apiFetch(`/api/containers/damage-repairs/${bigDmg.id}/post`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(bigDmgPostEarly.status, 409, 'posting a PENDING damage record must be refused');
  const bigDmgSelfRes = await apiFetch(`/api/containers/damage-repairs/${bigDmg.id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'self' }) });
  assert.equal(bigDmgSelfRes.status, 403, 'self-approval of a damage repair must be refused with 403');
  // a different manager approves via the API, then the record posts through the UI
  const bigDmgAppRes = await fetch(`${base}/api/containers/damage-repairs/${bigDmg.id}/approve`, { method: 'POST', headers: wvManagerHeaders, body: JSON.stringify({ note: 'Approved in smoke' }) });
  const bigDmgApp = await bigDmgAppRes.json();
  assert.equal(bigDmgAppRes.status, 200, `damage approval failed: ${JSON.stringify(bigDmgApp)}`);
  assert.equal(bigDmgApp.approval_status, 'APPROVED');
  // approval was out-of-band (API): pull the approved state into the SPA (Refresh) before the Post button appears
  await page.locator('#refreshBtn').click();
  await page.locator(`.dmgPost[data-id="${bigDmg.id}"]`).waitFor({ state: 'visible', timeout: 10000 });
  await page.locator(`.dmgPost[data-id="${bigDmg.id}"]`).click();
  await page.locator('#modal:not(.hidden)').waitFor();
  const bigDmgPostResult = await submitForm('post approved damage cost and revenue');
  assert.match(bigDmgPostResult, /"status"\s*:\s*"SETTLED"/);
  const bigDmgDone = (await (await apiFetch(`/api/containers/damage-repairs?limit=200`)).json()).records.find((d) => d.id === bigDmg.id);
  assert.equal(bigDmgDone.status, 'SETTLED');
  assert.equal(bigDmgDone.approval_status, 'APPROVED');
  const bigDmgQueue = await (await apiFetch(`/api/containers/damage-approvals`)).json();
  assert.equal(bigDmgQueue.pending.filter((d) => d.id === bigDmg.id).length, 0, 'approved damage record still in the approval queue');
  await page.locator('#view-containers').screenshot({ path: path.join(ROOT, 'preview/container-damage-approval.png') });
  log('damage repair approval: 1500 USD repair starts PENDING (no post button, queue card + anomaly), self-approval 403, manager approves -> posts SETTLED');

  // ---------------------------------------------------------------- Phase 4.5: multi-container job list (job sheet)
  // Create a SEA job through the form with a multi-line container list (number + type per line)…
  // 4 letters + 7 digits, unique within the run: the first 6 digits of the stamp + a fixed last digit.
  const mjBase = String(stamp).padStart(7, '0').slice(0, 6);
  const mjNo = `MCJU${mjBase}0`;
  const mjNo2 = `MCJU${mjBase}1`;
  const mjNo3 = `MCJU${mjBase}2`;
  await page.keyboard.press('8');
  await page.locator('#view-operations').waitFor({ state: 'visible' });
  await page.locator('[data-optab="bookings"]').click();
  await openForm('opCreateJob');
  await page.locator('#jobMode').selectOption('SEA');
  await fill({
    direction: 'EXPORT', customer_id: 1, office_id: 1, shipper: `MCJ Shipper ${stamp}`, consignee: `MCJ Consignee ${stamp}`,
    notify_party: '', carrier_id: '', service_type: 'OCEAN_FCL', vessel_flight: 'MSC MCJ', voyage: 'V-777', mbl_no: `MBL-MCJ-${stamp}`, hbl_no: `HBL-MCJ-${stamp}`,
    container_no: `${mjNo} 40HC | SL-MCJ | first seal\n${mjNo2} 40HC\n${mjNo3} 20GP`,
    container_type: '40HC', packages: 30, gross_weight: 9000, volume_cbm: 55, pol: 'Jebel Ali', pod: 'Rotterdam',
    cargo_desc: `Multi-container cargo ${stamp}`, incoterm: 'FOB', currency: 'USD', fx_rate: 1, est_sell_freight: 6000, est_buy_freight: 3000,
    est_sell_local: 100, est_buy_local: 40, booking_date: '2026-02-10', override: true, notes: `MCJ ${stamp}`,
  });
  const mjResult = await submitForm('multi-container job');
  assert.match(mjResult, /"job_no"\s*:\s*"SE-[0-9]{6}-\d{4}"/, 'multi-container job number missing');
  assert.match(mjResult, /"container_list"\s*:\s*\[/, 'container_list missing from booking result');
  for (const no of [mjNo, mjNo2, mjNo3]) assert.ok(mjResult.includes(no), `created job result does not mention ${no}`);
  const mjJobs = await (await apiFetch(`/api/shipments?limit=5`)).json();
  const mjJob = mjJobs.shipments.find((s) => String(s.job_no).startsWith('SE-') && s.container_no && s.container_no.includes(mjNo));
  assert.ok(mjJob, 'multi-container job not found in shipment list');
  const mjList = await (await apiFetch(`/api/shipments/${mjJob.id}/containers`)).json();
  assert.equal(mjList.count, 3, `job ${mjJob.job_no} should list 3 containers, got ${mjList.count}`);
  assert.deepEqual(mjList.containers.map((c) => c.container_no), [mjNo, mjNo2, mjNo3]);
  assert.deepEqual(mjList.containers.map((c) => c.container_type), ['40HC', '40HC', '20GP']);
  assert.equal(mjList.containers[0].seal_no, 'SL-MCJ');
  assert.equal(mjJob.container_no, [mjNo, mjNo2, mjNo3].join(', '));
  log(`multi-container job ${mjJob.job_no}: 3 containers registered from one booking line list, summary synced`);

  // …then open the job on the shipment sheet → Containers tab shows the list editor.
  await page.keyboard.press('2');
  await page.locator('#view-shipments').waitFor({ state: 'visible' });
  await page.locator(`.ship-row[data-job="${mjJob.job_no}"]`).click();
  await page.locator('#shipment-detail .tabs [data-tab="containers"]').waitFor({ state: 'visible' });
  await page.locator('#shipment-detail .tabs [data-tab="containers"]').click();
  await page.locator('#jobContainerListInput').waitFor({ state: 'visible' });
  const inputBefore = await page.locator('#jobContainerListInput').inputValue();
  assert.match(inputBefore, new RegExp(`${mjNo} 40HC \\| SL-MCJ`));
  assert.match(inputBefore, new RegExp(`${mjNo2} 40HC`));
  assert.match(inputBefore, new RegExp(`${mjNo3} 20GP`));
  assert.equal(await page.locator('.jobCntrDetach').count(), 3, 'detach button per container expected');
  // edit the list: keep #1, drop #2, add a new #4 with a seal and a remark
  const mjNo4 = `MCJU${mjBase}3`;
  await page.locator('#jobContainerListInput').fill(`${mjNo} 40HC | SL-MCJ | first seal\n${mjNo4} 45HC | SL-MCJ-D | added later`);
  await page.locator('#btnSaveContainerList').click();
  // The save re-renders the sheet: wait for the success toast, then for the editor to be re-drawn from the API (no pending message).
  await page.waitForFunction(() => { const t = document.querySelector('#toast')?.textContent || ''; const m = document.querySelector('#jobContainerListMsg')?.textContent || ''; return /Container list saved/.test(t) || /Save failed/.test(m) || document.querySelector('#toast.error:not(.hidden)'); }, null, { timeout: 15000 });
  assert.equal((await page.locator('#toast.error:not(.hidden)').count()), 0, `container list save failed: ${await page.locator('#jobContainerListMsg').innerText().catch(() => '')} ${await page.locator('#toast').innerText().catch(() => '')}`);
  // The editor is re-drawn from the API after refresh() + loadShipment(): wait until it shows the new line rendered by the server
  // ("NUMBER TYPE | SEAL | NOTE") and the table has 2 rows.
  await page.waitForFunction((no) => (document.querySelector('#jobContainerListInput')?.value || '').includes(no) && /45HC \| SL-MCJ-D \| added later/.test(document.querySelector('#jobContainerListInput')?.value || '') && document.querySelectorAll('.jobCntrDetach').length === 2, mjNo4, { timeout: 15000 });
  const inputAfter = await page.locator('#jobContainerListInput').inputValue();
  assert.ok(!inputAfter.includes(mjNo2), 'removed container still in the list editor');
  assert.match(inputAfter, new RegExp(`${mjNo4} 45HC \\| SL-MCJ-D \\| added later`));
  assert.equal(await page.locator('.jobCntrDetach').count(), 2, 'expected 2 containers after editing the list');
  const mjAfter = await (await apiFetch(`/api/shipments/${mjJob.id}/containers`)).json();
  assert.deepEqual(mjAfter.containers.map((c) => c.container_no), [mjNo, mjNo4]);
  assert.deepEqual(mjAfter.containers.map((c) => c.container_type), ['40HC', '45HC']);
  assert.equal(mjAfter.containers[1].notes, 'added later');
  const mjSummary = await (await apiFetch(`/api/shipments/${mjJob.id}`)).json();
  assert.equal(mjSummary.shipment.container_no, [mjNo, mjNo4].join(', '), 'job container summary not re-synced after list edit');
  // the detached container stays in the master, no longer on the job
  const mjMaster = await (await apiFetch(`/api/containers?limit=300`)).json();
  const detachedC = mjMaster.containers.find((c) => c.container_no === mjNo2);
  assert.ok(detachedC, 'detached container disappeared from the container master');
  assert.equal(detachedC.shipment_id, null);
  const addedC = mjMaster.containers.find((c) => c.container_no === mjNo4);
  assert.equal(addedC.container_type, '45HC'); assert.equal(addedC.seal_no, 'SL-MCJ-D');
  // detach through the UI button
  await page.locator(`.jobCntrDetach[data-no="${mjNo4}"]`).click();
  await page.waitForFunction((no) => /detached from/.test(document.querySelector('#toast')?.textContent || '') && !(document.querySelector('#jobContainerListInput')?.value || '').includes(no) && document.querySelectorAll('.jobCntrDetach').length === 1, mjNo4, { timeout: 15000 });
  await delay(150);
  assert.equal(await page.locator('.jobCntrDetach').count(), 1);
  const mjFinal = await (await apiFetch(`/api/shipments/${mjJob.id}/containers`)).json();
  assert.deepEqual(mjFinal.containers.map((c) => c.container_no), [mjNo]);
  assert.equal(mjFinal.text, `${mjNo} 40HC | SL-MCJ | first seal`);
  await page.locator('#shipment-detail').screenshot({ path: path.join(ROOT, 'preview/job-containers.png') });
  // invalid token is rejected without touching the list
  await page.locator('#jobContainerListInput').fill(`${mjNo} 40HC\nBADTOKEN`);
  await page.locator('#btnSaveContainerList').click();
  await page.waitForFunction(() => /Save failed|not a valid ISO container/i.test(document.querySelector('#jobContainerListMsg')?.textContent || ''), null, { timeout: 10000 });
  assert.match(await page.locator('#jobContainerListMsg').innerText(), /not a valid ISO container/i);
  const mjStill = await (await apiFetch(`/api/shipments/${mjJob.id}/containers`)).json();
  assert.equal(mjStill.count, 1, 'invalid list edit must not change the job containers');
  log('job sheet container list: list editor renders, save adds/detaches + re-syncs summary, detach button, invalid token rejected');
  // The next block expects the Containers view (keyboard 9) to be open.
  await page.keyboard.press('9');
  await page.locator('#view-containers').waitFor({ state: 'visible' });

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

  // ---------------------------------------------------------------- LCL consolidation / co-load
  // The UI books an SEA LCL house job through the Create job form (the seeded LCL jobs carry no measures); used as the consol house.
  await page.locator('[data-optab="bookings"]').click();
  await openForm('opCreateJob');
  await page.locator('#jobMode').selectOption('SEA');
  // est_sell_freight covers the house's own buy + the allocated master SELL OFR/THC shares (the DB margin guard rejects cost > sell on post)
  await fill({ ...commonJob('IMPORT'), service_type: 'OCEAN_LCL', vessel_flight: 'HANSA LCL', voyage: 'V-LCL', mbl_no: `MBL-LCL-${stamp}`, hbl_no: `HBL-LCL-${stamp}`, pol: 'Shenzhen', pod: 'Jebel Ali', packages: 20, gross_weight: 800, volume_cbm: 14, cargo_desc: `LCL smoke house ${stamp}`, est_sell_freight: 2600, est_buy_freight: 500 });
  const lclText = await submitForm('SEA IMPORT OCEAN_LCL house job');
  const lclJobNo = (/\"job_no\"\s*:\s*\"(SI-\d{6}-\d+)\"/.exec(lclText) || [])[1];
  assert.ok(lclJobNo, 'OCEAN_LCL house job has no generated job number: ' + lclText.slice(0, 900));
  log(`SEA LCL house job ${lclJobNo} booked through the UI (14 CBM / 800 kg)`);
  await page.locator('[data-optab="consolidations"]').click();
  await openForm('opConsolNew');
  await fill({ title: `JEA-SIN smoke ${stamp}`, office_id: 1, carrier_id: 7, container_type: '40HC', capacity_cbm: 60, max_weight_kg: 0, vessel_flight: 'MV CONSOL', voyage: 'V-77', mbl_no: `MBL-CL-${stamp}`, pol: 'Jebel Ali', pod: 'Singapore', etd: '2026-03-12', eta: '2026-03-19', currency: 'USD', fx_rate: 1, notes: 'smoke' });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await page.waitForFunction(() => /New LCL consolidation — result/.test(document.querySelector('#modal-card h2')?.textContent || ''), null, { timeout: 20000 });
  await delay(150);
  // closing the "result" modal lands directly on the new consolidation's detail view
  await page.locator('#modal-card [data-act="0"]').first().click();
  await page.waitForFunction(() => /CL-\d{4}-\d{4}/.test(document.querySelector('#modal-card h2')?.textContent || '') && !!document.querySelector('#cAddHouse'), null, { timeout: 20000 });
  assert.match(await page.locator('#modal-card h2').innerText(), /CL-\d{4}-\d{4}/);
  log('consolidation created through the UI form and detail modal opened');
  // add the SEA LCL house job booked through the UI above (measures left blank -> job defaults 14 CBM / 800 kg)
  await page.locator('#cAddHouse').click();
  await page.locator('#modal:not(.hidden) #f_shipment_id').waitFor({ state: 'visible' });
  await page.waitForFunction((jobNo) => [...document.querySelectorAll('#f_shipment_id option')].some((o) => o.textContent.includes(jobNo)), lclJobNo, { timeout: 10000 });
  const candidateNo = await page.locator('#f_shipment_id option').filter({ hasText: lclJobNo }).first().getAttribute('value');
  assert.ok(candidateNo, `LCL house job ${lclJobNo} is not offered as a consolidation candidate`);
  await fill({ shipment_id: candidateNo, hbl_no: `HBL-CL-${stamp}`, volume_cbm: '', gross_weight: '', packages: '', cargo_desc: 'LCL smoke cargo', notes: '' });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  // the "Add house job — result" modal follows; once it is dismissed the detail modal re-opens on the refreshed consol
  await page.waitForFunction((needle) => {
    const h = document.querySelector('#modal-card h2')?.textContent || '';
    const t = document.querySelector('#toast');
    return h.includes(needle) || Boolean(t && t.classList.contains('error') && !t.classList.contains('hidden'));
  }, 'Add house job to CL-', { timeout: 20000 });
  const errToast = await page.locator('#toast.error:not(.hidden)').innerText().catch(() => '');
  assert.equal(errToast, '', `add house rejected: ${errToast}`);
  await delay(150);
  await page.locator('#modal-card [data-act="0"]').first().click();
  await page.waitForFunction(() => /CL-\d{4}-\d{4}/.test(document.querySelector('#modal-card h2')?.textContent || '') && !!document.querySelector('#cAddHouse'), null, { timeout: 10000 });
  await delay(150);
  await page.waitForFunction(() => /House jobs \(1\)/.test(document.querySelector('#modal-card')?.innerText || ''), null, { timeout: 15000 });
  log('OCEAN_LCL house job added from the candidate picker with its job-default measures');
  // edit a house (corrected CFS weighing) -> W/M recomputed
  await page.locator('.cEditHouse').first().click();
  await page.locator('#modal:not(.hidden) #f_volume_cbm').waitFor({ state: 'visible' });
  await fill({ volume_cbm: 2, gross_weight: 2500 });
  await clearToast();
  await page.locator('#modal-card [data-act="1"]').click();
  await page.waitForFunction(() => /Edit house SI-.* — result/.test(document.querySelector('#modal-card h2')?.textContent || ''), null, { timeout: 20000 });
  await delay(150);
  await page.locator('#modal-card [data-act="0"]').first().click();
  await page.waitForFunction(() => /CL-\d{4}-\d{4}/.test(document.querySelector('#modal-card h2')?.textContent || '') && !!document.querySelector('#cAddHouse'), null, { timeout: 10000 });
  await page.waitForFunction(() => /2\.50/.test(document.querySelector('#modal-card')?.innerText || ''), null, { timeout: 15000 });
  log('house measures edited (2 CBM / 2500 kg -> 2.5 W/M)');
  // create the master job
  await page.locator('#cMasterJob').click();
  await page.waitForFunction(() => /master job\s+SC-\d{4}-\d{4}/.test(document.querySelector('#modal-card')?.innerText || ''), null, { timeout: 20000 });
  const masterNo = (await page.locator('#modal-card').innerText()).match(/SC-\d{4}-\d{4}/)[0];
  log(`master job ${masterNo} created`);
  // master job carrier costs via the API (same as the Job sheet charge form; SELL first: the margin guard needs the sell estimate to cover the carrier costs), then allocate from master in the UI
  const masterList = await (await apiFetch('/api/consolidations')).json();
  const created = masterList.consolidations.find((x) => x.title === `JEA-SIN smoke ${stamp}`);
  assert.ok(created && created.master_shipment_id, 'consolidation with master job missing from the register');
  for (const [layer, code, amount, desc] of [['SELL', 'OFR', 1100, 'consol sell internal'], ['COST', 'OFR', 900, 'Carrier OFR 40HC'], ['COST', 'THC', 150, 'THC origin 40HC']]) {
    const r = await apiFetch(`/api/shipments/${created.master_shipment_id}/charges`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ charge_code: code, layer, amount, description: desc, vendor_id: 7 }) });
    assert.equal(r.ok, true, `master charge ${layer} ${code}: ${r.status} ${await r.text()}`);
  }
  // reload the detail modal so the master charges appear, then allocate from master
  await closeModal();
  await page.locator('[data-optab="consolidations"]').click();
  await page.waitForFunction(() => (document.querySelector('#view-operations')?.innerText || '').includes('CL-'), null, { timeout: 10000 });
  await page.locator(`.openConsol[data-id="${created.id}"]`).click();
  await page.locator('.cEditHouse').first().waitFor({ state: 'visible' });
  await page.locator('#cAllocMaster').click();
  // the detail modal reloads after the allocation — wait for the confirmation toast, then for the POSTED reload to settle
  await page.waitForFunction(() => /master cost line\(s\) allocated/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 20000 });
  await page.waitForFunction(() => /ALLOCATED/.test(document.querySelector('#modal-card')?.innerText || ''), null, { timeout: 20000 });
  await delay(400);
  const allocText = await page.locator('#modal-card').innerText();
  assert.match(allocText, /OFR/, 'OFR allocation missing');
  assert.match(allocText, /THC/, 'THC allocation missing');
  assert.match(allocText, /master job/, 'allocation source should be the master job');
  log('master COST lines allocated to the houses by W/M');
  // post the allocations to the house jobs (the modal reloads: wait for the confirmation toast, then for posting to finish)
  await page.locator('#cPost').click();
  await page.waitForFunction(() => /allocation\(s\) posted/.test(document.querySelector('#toast')?.textContent || '') || Boolean(document.querySelector('#toast.error:not(.hidden)')), null, { timeout: 20000 });
  await delay(600);
  await page.waitForFunction(() => /\bPOSTED\b/.test(document.querySelector('#modal-card')?.innerText || ''), null, { timeout: 20000 });
  await delay(200);
  await closeModal();
  const afterPost = await (await apiFetch(`/api/consolidations/${created.id}`)).json();
  assert.equal(afterPost.status, 'OPEN');
  assert.equal(afterPost.costs.filter((x) => x.status === 'POSTED').length, 2, 'both allocations must be POSTED');
  for (const h of afterPost.houses) {
    const job = await (await apiFetch(`/api/shipments/${h.job_no}`)).json();
    const consolLines = (job.charges || []).filter((x) => x.source_type === 'CONSOL');
    assert.equal(consolLines.length, 2, `house ${h.job_no}: expected OFR + THC CONSOL cost lines on the job`);
    assert.ok(consolLines.every((x) => x.layer === 'COST'), 'consolidation shares must be COST lines on the house');
  }
  // posted: house edits/removals blocked in the UI state (buttons hidden) -> reverse in UI, lines cancelled
  await page.locator(`.openConsol[data-id="${created.id}"]`).click();
  await page.locator('#cReverse').waitFor({ state: 'visible' });
  await page.locator('#cReverse').click();
  await page.waitForFunction(() => /REVERSED/.test(document.querySelector('#modal-card')?.innerText || ''), null, { timeout: 20000 });
  log('allocations posted to house jobs as CONSOL cost lines and reversed from the UI');
  await closeModal();
  await page.locator('[data-optab="consolidations"]').click();
  await page.waitForFunction(() => (document.querySelector('#view-operations')?.innerText || '').includes('CL-'), null, { timeout: 10000 });
  await page.locator('#view-operations').screenshot({ path: path.join(ROOT, 'preview/lcl-consolidations.png') });
  await page.locator(`.openConsol[data-id="${created.id}"]`).click();
  await page.locator('#cAllocMaster').waitFor({ state: 'visible' });
  await page.locator('#modal-card').screenshot({ path: path.join(ROOT, 'preview/lcl-consolidation-detail.png') });
  await closeModal();

  // ---------------------------------------------------------------- CSV imports: preview -> commit (tariff slabs)
  await page.locator('[data-optab="logistics"]').click();
  await openForm('opImportCsv');
  assert.equal(await page.locator('#imp_kind').inputValue(), 'det-slabs', 'import dialog opens on the tariff-slab type');
  assert.equal(await page.locator('#imp_commit').evaluate((el) => el.classList.contains('hidden')), true, 'Import is hidden before a preview');
  await page.locator('#imp_csv').fill('country_code,country_name,port_code,port_name,applies_to,container_type,from_day,to_day,daily_rate,currency,unlocode\n'
    + 'NO,Norway,OSL,Oslo,DEMURRAGE,40HC,1,7,1200,NOK,NOOSL\n'
    + 'NO,Norway,OSL,Oslo,BOGUS,ALL,1,,10,NOK,NOOSL\n');
  await page.locator('#imp_preview').click();
  await page.waitForFunction(() => /Preview/.test(document.querySelector('#imp_result')?.innerText || ''), null, { timeout: 20000 });
  const preText = await page.locator('#imp_result').innerText();
  assert.match(preText, /1\s+valid/);
  assert.match(preText, /1\s+failed/);
  assert.equal(await page.locator('#imp_commit').evaluate((el) => el.classList.contains('hidden')), false, 'Import is offered after a preview with valid rows');
  // preview wrote nothing
  const before = await (await apiFetch('/api/containers/det-slabs?limit=200')).json();
  assert.ok(!(before.slabs || before.rows || []).some((s) => s.country_code === 'NO' && s.port_code === 'OSL'), 'preview must not create the slab');
  await page.locator('#imp_commit').click();
  await page.waitForFunction(() => /Committed/.test(document.querySelector('#imp_result')?.innerText || ''), null, { timeout: 20000 });
  const comText = await page.locator('#imp_result').innerText();
  assert.match(comText, /1\s+created/);
  assert.match(comText, /1\s+failed/);
  await closeModal();
  const after = await (await apiFetch('/api/containers/det-slabs?limit=200')).json();
  assert.ok((after.slabs || after.rows || []).some((s) => s.country_code === 'NO' && s.port_code === 'OSL' && s.applies_to === 'DEMURRAGE' && Number(s.from_day) === 1), 'committed slab must exist');
  log('CSV import dialog: preview wrote nothing, commit created the valid slab row and reported the bad row');
  // ---------------------------------------------------------------- Carrier EDI movements: sample -> preview -> commit; endpoints register
  await page.locator('[data-optab="logistics"]').click();
  await openForm('opImportEdi');
  assert.equal(await page.locator('#imp_kind').inputValue(), 'edi-movements', 'EDI card opens the dialog on the carrier EDI type');
  await page.waitForFunction(() => (document.querySelector('#importBody')?.innerText || '').includes('EDIFACT CODECO'));
  await page.locator('#imp_sample_edifact').click();
  await page.waitForFunction(() => (document.querySelector('#imp_csv')?.value || '').startsWith('UNB+'), null, { timeout: 10000 });
  // unique container for this run so the EDI arrival is clearly the thing that registers it
  {
    const ediRaw = await page.locator('#imp_csv').inputValue();
    await page.locator('#imp_csv').fill(ediRaw.replaceAll('MSCU1234567', 'QEUU5432109').replace(/RFF\+BN:[^']*'/g, '').replace(/UNT\+13\+1'/, "UNT+12+1'"));
  }
  await page.locator('#imp_preview').click();
  await page.waitForFunction(() => /Preview/.test(document.querySelector('#imp_result')?.innerText || ''), null, { timeout: 20000 });
  const ediPre = await page.locator('#imp_result').innerText();
  assert.match(ediPre, /1\s+valid/);
  assert.match(ediPre, /QEUU5432109/);
  const noBox = await (await apiFetch('/api/containers?limit=100')).json();
  assert.ok(!(noBox.containers || []).some((c) => c.container_no === 'QEUU5432109'), 'EDI preview must not register the container');
  assert.equal(await page.locator('#imp_commit').evaluate((el) => el.classList.contains('hidden')), false, 'Import is offered after a clean EDI preview');
  await page.locator('#imp_commit').click();
  await page.waitForFunction(() => /Committed/.test(document.querySelector('#imp_result')?.innerText || ''), null, { timeout: 20000 });
  const ediCom = await page.locator('#imp_result').innerText();
  assert.match(ediCom, /1\s+updated/);
  assert.match(ediCom, /QEUU5432109/);
  assert.match(ediCom, /QUARANTINE|hold SET/);
  assert.match(ediCom, /tariff/);
  log('EDI dialog: EDIFACT sample previewed (nothing written), commit created the arrival hold + DEM/DET tariff on the container');
  await closeModal();
  const boxes2 = await (await apiFetch('/api/containers?limit=100')).json();
  const ediBox = (boxes2.containers || []).find((c) => c.container_no === 'QEUU5432109');
  assert.ok(ediBox, 'the container is registered after the EDI arrival commit');
  assert.equal(ediBox.hold_type, 'ARRIVAL');
  // JSON sample: release of the same container, committed through the dialog
  await page.locator('[data-optab="logistics"]').click();
  await openForm('opImportEdi');
  await page.locator('#imp_sample_json').click();
  await page.waitForFunction(() => (document.querySelector('#imp_csv')?.value || '').startsWith('{'), null, { timeout: 10000 });
  {
    const jRaw = await page.locator('#imp_csv').inputValue();
    await page.locator('#imp_csv').fill(jRaw.replaceAll('MSCU1234567', 'QEUU5432109'));
  }
  await page.locator('#imp_preview').click();
  await page.waitForFunction(() => /Preview/.test(document.querySelector('#imp_result')?.innerText || ''), null, { timeout: 20000 });
  await page.locator('#imp_commit').click();
  await page.waitForFunction(() => /Committed/.test(document.querySelector('#imp_result')?.innerText || ''), null, { timeout: 20000 });
  await closeModal();
  const boxes3 = await (await apiFetch('/api/containers?limit=100')).json();
  const relBox = (boxes3.containers || []).find((c) => c.container_no === 'QEUU5432109');
  assert.equal(relBox.hold_type, null, 'the JSON release message lifted the arrival hold');
  log('EDI dialog: JSON sample release committed — the arrival hold is lifted');
  // endpoints register: create an endpoint through the form, the receive URL + key dialog is shown once
  await page.locator('[data-optab="logistics"]').click();
  await page.locator('#opEdiNew').waitFor({ state: 'visible' });
  await page.locator('#opEdiNew').click();
  await page.locator('#modal:not(.hidden)').waitFor();
  await fill({ name: 'MSC JEA smoke', slug: 'msc-jea-smoke', carrier_id: '6', office_id: '1', format: 'auto', auto_post: true });
  await page.locator('#modal-card [data-act="1"]').click();
  await page.locator('#ediKeyVal').waitFor({ state: 'visible', timeout: 20000 });
  const epKey = await page.locator('#ediKeyVal').inputValue();
  assert.match(epKey, /^edi_/);
  assert.ok((await page.locator('#ediKeyUrl').inputValue()).endsWith('/api/edi/in/msc-jea-smoke'));
  await closeModal();
  await page.waitForFunction(() => (document.querySelector('#view-operations')?.innerText || '').includes('msc-jea-smoke'), null, { timeout: 10000 });
  const logBox = await (await apiFetch('/api/edi/messages?limit=50')).json();
  assert.ok((logBox.messages || []).some((m) => m.message_ref && m.status === 'PROCESSED'), 'EDI message log lists the committed messages');
  log('EDI endpoints register: created msc-jea-smoke, key shown once, message log rendered');
  await page.locator('#view-operations').screenshot({ path: path.join(ROOT, 'preview/edi-endpoints.png') });
  await closeModal();
  // the same card (opened from the logistics tab) can switch to the container-list import type; the template button downloads the CSV
  await page.locator('[data-optab="logistics"]').click();
  await openForm('opImportCsv');
  await page.locator('#imp_kind').selectOption('containers');
  await page.waitForFunction(() => (document.querySelector('#importBody')?.innerText || '').includes('job_no, container_no'));
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.locator('#imp_template').click()]);
  assert.equal(dl.suggestedFilename(), 'freightledger-import-containers.csv');
  log('import type switch shows the container-list columns and Download template saves freightledger-import-containers.csv');
  await closeModal();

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
  log('saved preview/operations.png, operations-form.png, logistics.png, trade-document-form.png, containers.png, container-movements.png, container-form.png, container-acquisition.png, container-dropoff.png, container-owners.png, container-reports.png, container-det.png, container-det-exposure.png, container-det-waiver.png, container-damage.png, container-damage-approval.png, dashboard-free-time.png and dashboard.png');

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
