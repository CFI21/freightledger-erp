// FreightLedger ERP — keyboard-first single-page console (no external dependencies)
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v, ccy = '') => {
  const n = Number(v || 0);
  return `${Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00'}${ccy ? ' ' + ccy : ''}`;
};
const pct = (v) => `${Number(v || 0).toFixed(2)}%`;
const when = (v) => v ? new Date(v).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';

const state = {
  view: 'dashboard', user: 'admin', office: '', currency: '', from: '', to: '',
  meta: null, dashboard: null, shipments: [], shipmentIndex: 0, selectedShipment: null,
  extraction: null, pdfUrl: null, matrix: null, statements: [], report: 'trial-balance', reportData: null,
  vouchers: [], anomalies: [], profitability: [],
};

async function request(url, opts = {}) {
  const headers = { 'X-User': state.user, ...(opts.headers || {}) };
  if (opts.body && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data?.error?.message || `HTTP ${res.status}`);
    e.details = data?.error?.details;
    throw e;
  }
  return data;
}
const get = (url) => request(url);
const post = (url, body) => request(url, { method: 'POST', body: JSON.stringify(body || {}) });

let toastTimer;
function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 5200);
}
function modal(title, content, actions = []) {
  $('#modal-card').innerHTML = `<h2>${esc(title)}</h2><div>${content}</div><div class="actions" style="margin-top:16px;justify-content:flex-end">${actions.map((a, i) => `<button class="btn ${a.class || ''}" data-act="${i}">${esc(a.label)}</button>`).join('')}</div>`;
  $('#modal').classList.remove('hidden');
  $$('#modal-card [data-act]').forEach((b) => b.onclick = () => actions[Number(b.dataset.act)].run?.());
}
const closeModal = () => $('#modal').classList.add('hidden');

function filterQuery() {
  const p = new URLSearchParams();
  if (state.office) p.set('office_id', state.office);
  if (state.currency) p.set('currency', state.currency);
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  const s = p.toString();
  return s ? '?' + s : '';
}

// ---------------------------------------------------------------- BOOT / NAV
async function boot() {
  try {
    state.meta = await get('/api/meta');
    const users = state.meta.users;
    $('#userFilter').innerHTML = users.map((u) => `<option value="${esc(u.username)}">${esc(u.full_name)} · ${esc(u.role)}</option>`).join('');
    $('#userFilter').value = state.user;
    $('#officeFilter').innerHTML = '<option value="">All offices</option>' + state.meta.offices.map((o) => `<option value="${o.id}">${esc(o.code)} — ${esc(o.name)}</option>`).join('');
    await refresh();
    $('#health').innerHTML = '<span class="dot ok"></span> Connected to PostgreSQL';
  } catch (e) {
    $('#health').innerHTML = `<span class="dot"></span> ${esc(e.message)}`;
    toast(e.message, 'error');
  }
}
async function refresh() {
  const jobs = [
    get('/api/dashboard' + filterQuery()).then((d) => state.dashboard = d),
    get('/api/shipments' + filterQuery()).then((d) => state.shipments = d.shipments),
    get('/api/anomalies').then((d) => state.anomalies = d.anomalies),
    get('/api/vouchers?limit=100').then((d) => state.vouchers = d.vouchers),
    get('/api/reports/shipment-profitability' + filterQuery()).then((d) => state.profitability = d.shipments),
  ];
  if (state.view === 'settlement') jobs.push(get('/api/settlements/matrix').then((d) => state.matrix = d));
  if (state.view === 'bank') jobs.push(get('/api/bank/statements').then((d) => state.statements = d.statements));
  await Promise.all(jobs);
  render();
}
function setView(view) {
  state.view = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${view}`));
  render();
  refresh().catch((e) => toast(e.message, 'error'));
}
$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (b) setView(b.dataset.view);
});
$('#refreshBtn').onclick = () => refresh();
$('#officeFilter').onchange = (e) => { state.office = e.target.value; refresh(); };
$('#currencyFilter').onchange = (e) => { state.currency = e.target.value; refresh(); };
$('#userFilter').onchange = (e) => { state.user = e.target.value; toast(`Acting as ${e.target.selectedOptions[0].text}`); };

function render() {
  ({ dashboard: renderDashboard, shipments: renderShipments, voucher: renderVoucher, settlement: renderSettlement,
     bank: renderBank, reports: renderReports, governance: renderGovernance }[state.view] || (() => {}))();
}

// ---------------------------------------------------------------- DASHBOARD
function renderDashboard() {
  const d = state.dashboard;
  if (!d) return;
  const tb = d.trial_balance, pl = d.profit_and_loss, bs = d.balance_sheet;
  const cards = [
    ['Revenue (USD)', money(pl.revenue), 'Posted AR invoices & WIP release'],
    ['Gross Profit', money(pl.gross_profit), `Margin ${pct(pl.revenue ? Number(pl.gross_profit) / Number(pl.revenue) * 100 : 0)}`],
    ['Net Profit', money(pl.net_profit), 'Includes FX & overheads'],
    ['Total Assets', money(bs.assets), bs.balanced ? 'Balance sheet balanced ✓' : '⚠ Out of balance'],
    ['Open AR', money(Object.values(d.ar_aging).reduce((a, b) => a + Number(b || 0), 0)), 'Aged 0 / 30 / 60 / 90 / 120+'],
    ['Job Margin', money(d.shipment_profitability.margin_usd), 'Across all shipments'],
  ];
  $('#view-dashboard').innerHTML = `
    <div class="page-head"><div><h1>Financial Command Center</h1><p>HQ consolidated · base currency USD · as of ${new Date().toLocaleDateString()}</p></div>
      <div class="actions"><button class="btn" data-go="shipments">Open Shipment Sheet</button><button class="btn quiet" data-go="reports">View Reports</button></div></div>
    <div class="grid cards">${cards.map(([l, v, s]) => `<div class="card"><div class="metric-label">${esc(l)}</div><div class="metric">${esc(v)}</div><div class="delta">${esc(s)}</div></div>`).join('')}</div>
    <div class="grid two">
      <div class="card"><h2>Trial Balance / Balance Sheet</h2>
        <div class="bar-row"><span>Trial balance Dr</span><div class="bar-track"><i style="width:100%"></i></div><b>${esc(money(tb.debit))}</b></div>
        <div class="bar-row"><span>Trial balance Cr</span><div class="bar-track"><i style="width:100%;background:var(--brand)"></i></div><b>${esc(money(tb.credit))}</b></div>
        <div class="bar-row"><span>Assets</span><div class="bar-track"><i style="width:100%"></i></div><b>${esc(money(bs.assets))}</b></div>
        <div class="bar-row"><span>Liabilities + Equity</span><div class="bar-track"><i style="width:100%;background:var(--brand)"></i></div><b>${esc(money(bs.liabilities_and_equity))}</b></div>
        <p class="delta">Double-entry invariant: <b>${tb.balanced ? 'PASS' : 'FAIL'}</b> · Balance sheet: <b>${bs.balanced ? 'PASS' : 'FAIL'}</b></p>
      </div>
      <div class="card"><h2>AI Guardrails & Anomalies</h2>
        ${state.anomalies.length ? state.anomalies.map((a) => `<div class="bar-row"><span class="pill ${esc(a.severity)}">${esc(a.severity)}</span><div>${esc(a.message)}</div></div>`).join('') : '<p class="delta">No anomalies detected.</p>'}
      </div>
    </div>
    <div class="card"><h2>Shipment Profitability Snapshot</h2><div class="scroll"><table><thead><tr><th>Job</th><th>Customer</th><th>Service</th><th class="num">Revenue</th><th class="num">Cost</th><th class="num">Margin</th><th class="num">%</th></tr></thead><tbody>
      ${(state.profitability.slice(0, 12)).map((s) => `<tr data-job="${esc(s.job_no)}" style="cursor:pointer"><td><b>${esc(s.job_no)}</b></td><td>${esc(s.customer)}</td><td>${esc(s.service_type)}</td><td class="num">${esc(money(s.revenue_total))}</td><td class="num">${esc(money(s.cost_total))}</td><td class="num ${Number(s.margin) < 0 ? 'neg' : 'pos'}">${esc(money(s.margin))}</td><td class="num">${esc(pct(s.margin_pct))}</td></tr>`).join('') || '<tr><td colspan="7">No shipments</td></tr>'}
    </tbody></table></div></div>`;
  $$('[data-go]').forEach((b) => b.onclick = () => setView(b.dataset.go));
  $$('[data-job]').forEach((tr) => tr.onclick = () => { state.selectedShipment = tr.dataset.job; setView('shipments'); });
}

// ---------------------------------------------------------------- SHIPMENTS
function renderShipments() {
  if (!state.shipments.length) return;
  state.shipmentIndex = Math.min(state.shipmentIndex, state.shipments.length - 1);
  const list = state.shipments.map((s, i) => `
    <div class="ship-row ${i === state.shipmentIndex ? 'active' : ''}" data-i="${i}" data-job="${esc(s.job_no)}">
      <b>${esc(s.job_no)}</b> <span class="pill ${esc(s.status)}">${esc(s.status)}</span>
      <small>${esc(s.customer_name)} · ${esc(s.service_type)} · ${esc(s.office_code)} ${s.booking_blocked ? '· ⚠ CREDIT HOLD' : ''}</small>
    </div>`).join('');
  const selected = state.shipments[state.shipmentIndex];
  $('#view-shipments').innerHTML = `
    <div class="page-head"><div><h1>Operational Shipment Sheet</h1><p>Estimated → Accrued → Actual revenue & cost on one Job ID spine</p></div>
      <div class="actions"><button class="btn quiet" id="newShipment">+ New shipment</button><button class="btn" id="openShipment">Open ${esc(selected.job_no)} ↵</button></div></div>
    <div class="grid split">
      <div class="card ship-list"><h2>Jobs <span class="delta">J/K to move</span></h2><div class="scroll">${list}</div></div>
      <div id="shipment-detail" class="card"><div class="spinner"></div> Loading ${esc(selected.job_no)}…</div>
    </div>`;
  $$('.ship-row').forEach((r) => r.onclick = () => { state.shipmentIndex = Number(r.dataset.i); renderShipments(); loadShipment(r.dataset.job); });
  $('#openShipment').onclick = () => loadShipment(selected.job_no);
  $('#newShipment').onclick = newShipmentDialog;
  loadShipment(selected.job_no);
}
async function loadShipment(idOrJob) {
  const el = $('#shipment-detail');
  if (!el) return;
  try {
    const d = await get(`/api/shipments/${encodeURIComponent(idOrJob)}`);
    state.selectedShipment = d.shipment.job_no;
    const c = d.costing;
    el.innerHTML = `
      <div class="page-head"><div><h2 style="text-transform:none;letter-spacing:0;color:var(--ink);font-size:18px">${esc(d.shipment.job_no)} · ${esc(d.customer.name)}</h2>
        <div class="delta">${esc(d.shipment.origin || '—')} → ${esc(d.shipment.destination || '—')} · ${esc(d.shipment.service_type)} · ${esc(d.office.code)} · ${esc(d.shipment.currency)}</div></div>
        <span class="pill ${esc(d.shipment.status)}">${esc(d.shipment.status)}</span></div>
      <div class="grid cards" style="margin:12px 0">
        ${[['Est. revenue', c.sell_estimated], ['Actual revenue', c.sell_actual], ['Accrued cost', c.cost_accrued], ['Actual cost', c.cost_actual], ['Live margin (USD)', c.margin]].map(([l, v]) => `<div><div class="metric-label">${esc(l)}</div><div class="metric small ${l.startsWith('Live') ? (Number(v) < 0 ? 'neg' : 'pos') : ''}">${esc(money(v))}</div></div>`).join('')}
      </div>
      <div class="actions" style="margin-bottom:12px">
        <button class="btn" id="btnInvoice">Generate AR Invoice</button>
        <button class="btn quiet" id="btnDepart">${d.shipment.service_type === 'AIR' ? 'Air Uplift' : 'Vessel Departure'}</button>
        <button class="btn quiet" id="btnDO">Release DO / POD</button>
        <button class="btn quiet" id="btnBook">Confirm Booking</button>
        <button class="btn quiet" id="btnCredit">Credit Check</button>
      </div>
      <div class="form-row" style="margin-bottom:12px">
        <label class="field">Charge code<select id="chCode">${state.meta.charge_codes.map((x) => `<option>${esc(x.code)}</option>`).join('')}</select></label>
        <label class="field">Layer<select id="chLayer"><option>SELL</option><option>COST</option></select></label>
        <label class="field">Amount<input id="chAmount" placeholder="0.00" style="width:110px"></label>
        <label class="field">Vendor<select id="chVendor"><option value="">—</option>${state.meta.partners.filter((p) => p.partner_type !== 'CUSTOMER').map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
        <button class="btn quiet" id="btnCharge">+ Charge</button>
      </div>
      <div class="tabs"><button class="tab active" data-tab="charges">Charges (${d.charges.length})</button><button class="tab" data-tab="timeline">Timeline</button><button class="tab" data-tab="docs">Documents & Ledger</button></div>
      <div id="tab-body" style="margin-top:10px"></div>`;
    const showCharges = () => {
      $('#tab-body').innerHTML = `<div class="scroll"><table><thead><tr><th>Layer</th><th>Type</th><th>Code</th><th>Description</th><th class="num">Amount</th><th class="num">Base USD</th><th>Status</th></tr></thead><tbody>
        ${d.charges.map((x) => `<tr><td>${esc(x.layer)}</td><td>${esc(x.charge_type)}</td><td>${esc(x.charge_code)}</td><td>${esc(x.description)}</td><td class="num">${esc(money(x.amount))}</td><td class="num">${esc(money(x.amount_base))}</td><td><span class="pill ${esc(x.status)}">${esc(x.status)}</span></td></tr>`).join('')}
      </tbody></table></div>`;
    };
    showCharges();
    $$('[data-tab]').forEach((t) => t.onclick = () => {
      $$('[data-tab]').forEach((x) => x.classList.toggle('active', x === t));
      if (t.dataset.tab === 'charges') return showCharges();
      if (t.dataset.tab === 'timeline') {
        $('#tab-body').innerHTML = `<ul class="timeline">${[...d.milestones.map((m) => [m.code, when(m.occurred_at), m.notes]), ...d.events.map((e) => [e.event_type, when(e.created_at), JSON.stringify(e.payload).slice(0, 120)])].map(([c, w, n]) => `<li><b>${esc(c)}</b><time>${esc(w)}</time><div class="delta">${esc(n || '')}</div></li>`).join('')}</ul>`;
      } else {
        $('#tab-body').innerHTML = `<table><thead><tr><th>Voucher</th><th>Type</th><th>Status</th><th>Description</th></tr></thead><tbody>${d.vouchers.map((v) => `<tr><td>${esc(v.voucher_no)}</td><td>${esc(v.voucher_type)}</td><td><span class="pill ${esc(v.status)}">${esc(v.status)}</span></td><td>${esc(v.description)}</td></tr>`).join('') || '<tr><td colspan="4">No postings yet</td></tr>'}</tbody></table>`;
      }
    });
    const run = async (url, body, label) => {
      try { const r = await post(url, body || {}); toast(`${label}: ${JSON.stringify(r).slice(0, 220)}`); await loadShipment(idOrJob); }
      catch (e) { toast(`${label} failed: ${e.message}${e.details?.credit ? ' — manager override available' : ''}`, 'error'); }
    };
    $('#btnInvoice').onclick = () => run(`/api/shipments/${d.shipment.id}/invoice`, {}, 'Invoice');
    $('#btnDepart').onclick = () => run('/api/events', { event_type: d.shipment.service_type === 'AIR' ? 'AIR_UPLIFT' : 'VESSEL_DEPARTURE', shipment_id: d.shipment.id, payload: {} }, 'Milestone posting');
    $('#btnDO').onclick = () => run(`/api/shipments/${d.shipment.id}/release-do`, {}, 'DO release');
    $('#btnBook').onclick = () => run(`/api/shipments/${d.shipment.id}/bookings`, { booking_date: new Date().toISOString().slice(0, 10) }, 'Booking');
    $('#btnCredit').onclick = async () => {
      try { const c = await get(`/api/credit/check?partner_id=${d.shipment.customer_id}&amount=0`); modal('Credit Control Gate', `<pre>${esc(JSON.stringify(c, null, 2))}</pre>`, [{ label: 'Close', class: 'quiet', run: closeModal }]); }
      catch (e) { toast(e.message, 'error'); }
    };
    $('#btnCharge').onclick = () => {
      const amount = $('#chAmount').value;
      if (!amount) return toast('Enter an amount', 'error');
      run(`/api/shipments/${d.shipment.id}/charges`, { charge_code: $('#chCode').value, layer: $('#chLayer').value, amount, qty: 1, vendor_id: $('#chVendor').value ? Number($('#chVendor').value) : null }, 'Charge added');
    };
  } catch (e) { el.innerHTML = `<p style="color:var(--danger)">${esc(e.message)}</p>`; }
}
function newShipmentDialog() {
  modal('New shipment', `<div class="form-row">
    <label class="field">Customer<select id="nsCust">${state.meta.partners.filter((p) => p.partner_type === 'CUSTOMER').map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
    <label class="field">Office<select id="nsOffice">${state.meta.offices.map((o) => `<option value="${o.id}">${esc(o.code)}</option>`).join('')}</select></label>
    <label class="field">Service<select id="nsType"><option>OCEAN_FCL</option><option>OCEAN_LCL</option><option>AIR</option><option>ROAD</option><option>CUSTOMS</option><option>WAREHOUSE</option></select></label>
    <label class="field">Job no<input id="nsJob" placeholder="SHP-3010"></label>
    <label class="field">Currency<select id="nsCur"><option>USD</option><option>AED</option><option>EUR</option></select></label>
  </div>`, [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Create', run: async () => {
      try {
        const s = await post('/api/shipments', { job_no: $('#nsJob').value || undefined, customer_id: Number($('#nsCust').value), office_id: Number($('#nsOffice').value), service_type: $('#nsType').value, currency: $('#nsCur').value, exchange_rate_cust: $('#nsCur').value === 'USD' ? '1' : '1.08000000' });
        closeModal(); toast(`Created ${s.job_no}`); await refresh(); state.selectedShipment = s.job_no; loadShipment(s.job_no);
      } catch (e) { toast(e.message, 'error'); }
    } },
  ]);
}

// ---------------------------------------------------------------- AI VOUCHER ENTRY
function renderVoucher() {
  const x = state.extraction;
  const fields = x?.fields || [];
  $('#view-voucher').innerHTML = `
    <div class="page-head"><div><h1>AI Document → Voucher</h1><p>PDF/image alongside the extracted accounting grid · every field carries a confidence score</p></div>
      <div class="actions"><button class="btn quiet" id="useCommand">Use AI command bar ⌘K</button></div></div>
    <div class="grid split">
      <div class="card">
        <h2>Source document</h2>
        <div class="drop" id="drop">Drop a vendor bill / MBL / customs receipt here<br><small>PDF, XLSX, CSV or TXT · up to 25 MB</small></div>
        <input type="file" id="file" accept=".pdf,.xlsx,.xls,.csv,.txt" hidden>
        <div id="viewer" style="margin-top:12px">${state.pdfUrl ? `<iframe class="viewer" src="${esc(state.pdfUrl)}"></iframe>` : '<p class="delta">No document loaded. Use the command bar for natural-language voucher drafting.</p>'}</div>
      </div>
      <div class="card">
        <h2>Extracted accounting grid ${x ? `· confidence ${(x.unified.confidence * 100).toFixed(1)}%` : ''}</h2>
        ${fields.length ? `<div class="scroll"><table><thead><tr><th>Field</th><th>Value</th><th>Confidence</th></tr></thead><tbody>${fields.map((f) => {
          const p = Number(f.confidence || 0);
          return `<tr><td>${esc(f.field_label)}</td><td><b>${esc(f.value)}</b></td><td><div class="conf ${p < .75 ? 'low' : p < .9 ? 'mid' : ''}"><div class="conf-bar"><i style="width:${p * 100}%"></i></div>${(p * 100).toFixed(0)}%</div></td></tr>`;
        }).join('')}</tbody></table></div>` : '<p class="delta">Upload a document to populate the grid.</p>'}
        ${x ? `<div style="margin-top:14px"><h3>Line items</h3><table><thead><tr><th>Code</th><th>Description</th><th class="num">Amount</th><th>GL</th><th>Conf.</th></tr></thead><tbody>${x.unified.items.map((i) => `<tr><td>${esc(i.charge_code)}</td><td>${esc(i.description)}</td><td class="num">${esc(money(i.amount))}</td><td>${esc(i.gl_account)}</td><td>${(i.gl_confidence * 100).toFixed(0)}%</td></tr>`).join('') || '<tr><td colspan="5">No line items detected</td></tr>'}</tbody></table></div>
        <div class="actions" style="margin-top:14px"><button class="btn" id="postBill">Post vendor bill & reverse accrual</button><button class="btn quiet" id="clearDoc">Clear</button></div>` : ''}
      </div>
    </div>`;
  $('#useCommand').onclick = () => $('#cmd').focus();
  const drop = $('#drop'), fileInput = $('#file');
  drop.onclick = () => fileInput.click();
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) uploadDoc(e.dataTransfer.files[0]); };
  fileInput.onchange = () => fileInput.files[0] && uploadDoc(fileInput.files[0]);
  if (x) {
    $('#postBill').onclick = () => postExtractedBill(x.unified);
    $('#clearDoc').onclick = () => { state.extraction = null; if (state.pdfUrl) URL.revokeObjectURL(state.pdfUrl); state.pdfUrl = null; renderVoucher(); };
  }
}
async function uploadDoc(file) {
  toast(`Extracting ${file.name}…`);
  const fd = new FormData();
  fd.append('file', file);
  fd.append('doc_type', 'VENDOR_BILL');
  try {
    state.extraction = await request('/api/ai/extract', { method: 'POST', body: fd });
    if (state.pdfUrl) URL.revokeObjectURL(state.pdfUrl);
    state.pdfUrl = URL.createObjectURL(file);
    renderVoucher();
    toast(`Extracted ${state.extraction.fields.length} fields · confidence ${(state.extraction.unified.confidence * 100).toFixed(0)}%`);
  } catch (e) { toast(e.message, 'error'); }
}
async function postExtractedBill(u) {
  if (!u.shipment_id || !u.vendor_id) return toast('Review required: vendor or shipment not mapped', 'error');
  const payload = {
    event_type: 'VENDOR_BILL', shipment_id: u.shipment_id,
    payload: { vendor_id: u.vendor_id, bill_no: u.document_no || `AI-${Date.now()}`, bill_date: u.bill_date || new Date().toISOString().slice(0, 10), currency: u.currency, fx_rate: '1',
      lines: u.items.map((i) => ({ charge_code: i.charge_code, description: i.description, amount: String(i.amount), account_code: i.gl_account })) },
  };
  try { const r = await post('/api/events', payload); modal('Vendor bill posted', `<pre>${esc(JSON.stringify(r, null, 2))}</pre>`, [{ label: 'Done', class: 'quiet', run: closeModal }]); }
  catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------- SETTLEMENT MATRIX
function renderSettlement() {
  const m = state.matrix;
  if (!m) return;
  const rows = m.open_items.map((i) => `
    <tr data-id="${i.id}" data-amt="${Number(i.amount - i.settled_amount - i.disputed_amount).toFixed(2)}" data-partner="${i.partner_id}" data-type="${i.item_type}" data-currency="${esc(i.currency)}">
      <td><input type="checkbox" class="pick"></td><td>${esc(i.document_no)}</td><td>${esc(i.partner_name)}</td><td>${esc(i.item_type)}</td>
      <td>${esc(i.job_no || '')}</td><td>${esc(i.currency)}</td><td class="num">${esc(money(i.amount - i.settled_amount - i.disputed_amount))}</td>
      <td><input class="alloc" type="number" step="0.01" style="width:100px" value="${Number(i.amount - i.settled_amount - i.disputed_amount).toFixed(2)}"></td>
      <td><input class="disc" type="number" step="0.01" style="width:70px" value="0"></td>
      <td><input class="wht" type="number" step="0.01" style="width:70px" value="0"></td>
      <td><input class="disp" type="number" step="0.01" style="width:70px" value="0"></td>
      <td><input class="bank" type="number" step="0.01" style="width:70px" value="0"></td>
    </tr>`).join('');
  $('#view-settlement').innerHTML = `
    <div class="page-head"><div><h1>Payment Settlement Matrix</h1><p>Partial / lump-sum · advances · contra netting · FX · deductions & disputes</p></div></div>
    <div class="card"><div class="form-row">
      <label class="field">Kind<select id="stKind"><option value="RECEIPT">Receipt (AR)</option><option value="PAYMENT">Payment (AP)</option></select></label>
      <label class="field">Date<input id="stDate" type="date" value="${new Date().toISOString().slice(0, 10)}"></label>
      <label class="field">Settlement currency<select id="stCcy"><option>USD</option><option>AED</option><option>EUR</option></select></label>
      <label class="field">Settlement FX rate (→ USD)<input id="stFx" value="1" style="width:110px"></label>
      <label class="field">Bank account<select id="stBank"><option>1220</option><option>1210</option><option>1230</option></select></label>
      <button class="btn quiet" id="stPreview">Preview</button><button class="btn" id="stPost">Post settlement</button>
    </div></div>
    <div class="card"><h2>Open AR / AP items</h2><div class="scroll"><table><thead><tr><th></th><th>Document</th><th>Partner</th><th>Type</th><th>Job</th><th>Ccy</th><th class="num">Outstanding</th><th>Allocate</th><th>Disc.</th><th>WHT</th><th>Dispute</th><th>Bank</th></tr></thead><tbody>${rows || '<tr><td colspan="12">No open items</td></tr>'}</tbody></table></div></div>
    <div class="grid two">
      <div class="card"><h2>Customer / vendor advances</h2><table><thead><tr><th>ID</th><th>Partner</th><th>Direction</th><th class="num">Remaining</th><th>Apply</th></tr></thead><tbody>${m.advances.map((a) => `<tr><td>${a.id}</td><td>${esc(a.partner_name)}</td><td>${esc(a.direction)}</td><td class="num">${esc(money(a.remaining_amount))}</td><td><button class="btn quiet applyAdv" data-id="${a.id}" data-item="${m.open_items[0]?.id || ''}">Apply</button></td></tr>`).join('') || '<tr><td colspan="5">No advances held</td></tr>'}</tbody></table></div>
      <div class="card"><h2>Posted settlements</h2><div class="scroll"><table><thead><tr><th>No</th><th>Kind</th><th>Partner</th><th>Status</th></tr></thead><tbody>${m.settlements.map((s) => `<tr><td>${esc(s.settlement_no)}</td><td>${esc(s.kind)}</td><td>${esc(s.partner_name || '')}</td><td><span class="pill ${esc(s.status)}">${esc(s.status)}</span></td></tr>`).join('')}</tbody></table></div></div>
    </div>`;
  $('#stKind').onchange = () => {
    const want = $('#stKind').value === 'RECEIPT' ? 'AR' : 'AP';
    $$('#view-settlement tbody tr[data-type]').forEach((tr) => tr.style.display = tr.dataset.type === want ? '' : 'none');
  };
  $('#stKind').onchange();
  $$('.applyAdv').forEach((b) => b.onclick = async () => {
    if (!b.dataset.item) return toast('No open item to apply against', 'error');
    try { const r = await post(`/api/advances/${b.dataset.id}/apply`, { open_item_id: Number(b.dataset.item), amount: $('#view-settlement .alloc').value }); toast(`Advance applied: ${r.voucher_no}`); await refresh(); }
    catch (e) { toast(e.message, 'error'); }
  });
  const collect = () => {
    const kind = $('#stKind').value;
    const doc = { kind, settlement_date: $('#stDate').value, office_id: Number(state.office || 1), settlement_currency: $('#stCcy').value,
      settlement_fx_rate: $('#stFx').value, bank_account_code: $('#stBank').value, allocations: [], payments: [] };
    $$('#view-settlement tbody tr[data-type]').forEach((tr) => {
      if (!$('.pick', tr).checked || tr.dataset.type !== kind) return;
      const row = { open_item_id: Number(tr.dataset.id), allocated_amount: $('.alloc', tr).value || tr.dataset.amt,
        discount_amount: $('.disc', tr).value || '0', wht_amount: $('.wht', tr).value || '0',
        dispute_amount: $('.disp', tr).value || '0', bank_charge_amount: $('.bank', tr).value || '0' };
      if (kind === 'RECEIPT') doc.allocations.push(row); else doc.payments.push(row);
    });
    doc.partner_id = Number(($('#view-settlement tbody tr:has(.pick:checked)')?.dataset.partner) || 0) || null;
    return doc;
  };
  $('#stPreview').onclick = async () => {
    try { const r = await post('/api/settlements/preview', collect()); modal('Settlement preview', `<pre>${esc(JSON.stringify(r, null, 2))}</pre>`, [{ label: 'Close', class: 'quiet', run: closeModal }]); }
    catch (e) { toast(e.message, 'error'); }
  };
  $('#stPost').onclick = async () => {
    try { const r = await post('/api/settlements', collect()); toast(`${r.settlement_no} · ${r.status} · FX ${r.realized_fx_total}`); await refresh(); }
    catch (e) { toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 180) : ''}`, 'error'); }
  };
}

// ---------------------------------------------------------------- BANK RECON
function renderBank() {
  $('#view-bank').innerHTML = `
    <div class="page-head"><div><h1>AI Bank Reconciliation</h1><p>CSV / MT940 import → fuzzy invoice matching → bank-fee proposals</p></div>
      <button class="btn quiet" id="importToggle">+ Import statement</button></div>
    <div id="importPanel" class="card hidden"><div class="form-row">
      <label class="field">Statement no<input id="bsNo" value="BS-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}"></label>
      <label class="field">Office<select id="bsOffice">${state.meta.offices.map((o) => `<option value="${o.id}">${esc(o.code)}</option>`).join('')}</select></label>
      <label class="field">Bank account<select id="bsAccount"><option>1220</option><option>1230</option><option>1210</option></select></label>
      <label class="field">Currency<select id="bsCcy"><option>USD</option><option>AED</option><option>EUR</option></select></label>
      <label class="field">CSV / MT940<input id="bsFile" type="file" accept=".csv,.txt,.sta"></label>
      <button class="btn" id="bsImport">Import</button>
    </div></div>
    <div class="grid split">
      <div class="card"><h2>Statements</h2><table><thead><tr><th>No</th><th>Ccy</th><th>Status</th><th></th></tr></thead><tbody>${state.statements.map((s) => `<tr><td>${esc(s.statement_no)}</td><td>${esc(s.currency)}</td><td><span class="pill ${esc(s.status)}">${esc(s.status)}</span></td><td><button class="btn quiet recon" data-id="${s.id}">Reconcile</button></td></tr>`).join('')}</tbody></table></div>
      <div class="card"><h2>Reconciliation result</h2><div id="reconResult"><p class="delta">Select a statement and run reconciliation.</p></div></div>
    </div>`;
  $('#importToggle').onclick = () => $('#importPanel').classList.toggle('hidden');
  $('#bsImport').onclick = async () => {
    const f = $('#bsFile').files[0];
    if (!f) return toast('Choose a CSV or MT940 file', 'error');
    try {
      const parsed = await post('/api/bank/parse', { text: await f.text() });
      await post('/api/bank/statements', { statement_no: $('#bsNo').value, office_id: Number($('#bsOffice').value), bank_account_code: $('#bsAccount').value,
        currency: $('#bsCcy').value, lines: parsed.lines });
      toast(`Imported ${parsed.lines.length} lines`); await refresh();
    } catch (e) { toast(e.message, 'error'); }
  };
  $$('.recon').forEach((b) => b.onclick = async () => {
    try {
      const r = await post(`/api/bank/statements/${b.dataset.id}/reconcile`, {});
      $('#reconResult').innerHTML = `<p class="delta">${JSON.stringify(r.summary)}</p><div class="scroll"><table><thead><tr><th>Date</th><th>Description</th><th class="num">Amount</th><th>Match</th><th>Candidates</th></tr></thead><tbody>${r.lines.map((l) => `<tr><td>${esc(l.date)}</td><td>${esc(l.description)}</td><td class="num">${esc(money(l.amount))} ${esc(l.direction)}</td><td>${esc(l.matched?.label || l.bank_fee?.reason || '—')}</td><td>${(l.candidates || []).slice(0, 2).map((c) => `${esc(c.document_no)} (${c.score})`).join(', ')}</td></tr>`).join('')}</tbody></table></div>`;
      toast(`Matched ${r.summary.matched} of ${r.summary.total_lines} lines`);
    } catch (e) { toast(e.message, 'error'); }
  });
}

// ---------------------------------------------------------------- REPORTS
const REPORTS = [
  ['trial-balance', 'Trial Balance'], ['profit-and-loss', 'Profit & Loss'], ['balance-sheet', 'Balance Sheet'],
  ['cash-flow', 'Cash Flow'], ['shipment-profitability', 'Shipment Profitability'], ['aging', 'AR / AP Aging'],
  ['tax', 'Tax / VAT Register'], ['consolidation', 'HQ Consolidation'],
];
function renderReports() {
  $('#view-reports').innerHTML = `
    <div class="page-head"><div><h1>Financial Reports</h1><p>Filter by HQ consolidated, sub-office, shipment ID and currency</p></div></div>
    <div class="card"><div class="tabs">${REPORTS.map(([k, l]) => `<button class="tab ${state.report === k ? 'active' : ''}" data-report="${k}">${esc(l)}</button>`).join('')}</div>
      <div class="form-row" style="margin:12px 0">
        <label class="field">From<input id="repFrom" type="date" value="${esc(state.from)}"></label>
        <label class="field">To<input id="repTo" type="date" value="${esc(state.to)}"></label>
        <label class="field">Office<select id="repOffice"><option value="">Consolidated</option>${state.meta.offices.map((o) => `<option value="${o.id}" ${String(state.office) === String(o.id) ? 'selected' : ''}>${esc(o.code)}</option>`).join('')}</select></label>
        <label class="field">Currency<select id="repCur"><option value="">All</option><option>USD</option><option>EUR</option><option>AED</option></select></label>
        <button class="btn" id="repRun">Run report</button>
      </div>
      <div id="repBody" class="scroll">${state.reportData ? reportTable(state.reportData) : '<p class="delta">Choose a report and run it.</p>'}</div>
    </div>`;
  $$('[data-report]').forEach((b) => b.onclick = () => { state.report = b.dataset.report; state.reportData = null; renderReports(); runReport(); });
  $('#repRun').onclick = () => {
    state.from = $('#repFrom').value; state.to = $('#repTo').value; state.office = $('#repOffice').value; state.currency = $('#repCur').value;
    $('#officeFilter').value = state.office; $('#currencyFilter').value = state.currency;
    runReport();
  };
  if (!state.reportData) runReport();
}
async function runReport() {
  try {
    const q = new URLSearchParams();
    if (state.from) q.set('from', state.from);
    if (state.to) q.set('to', state.to);
    if (state.office) q.set('office_id', state.office);
    if (state.currency) q.set('currency', state.currency);
    if (state.report === 'aging') q.set('type', 'AR');
    state.reportData = await get(`/api/reports/${state.report}?${q}`);
    const el = $('#repBody'); if (el) el.innerHTML = reportTable(state.reportData);
  } catch (e) { toast(e.message, 'error'); }
}
function reportTable(data) {
  if (!data) return '';
  for (const key of ['accounts', 'revenue', 'cogs', 'opex', 'fx', 'assets', 'liabilities', 'equity', 'lines', 'shipments', 'items', 'trial_balance']) {
    if (Array.isArray(data[key]) && data[key].length) return `<table><thead><tr>${Object.keys(data[key][0]).slice(0, 9).map((k) => `<th class="${/amount|total|debit|credit|margin|balance|net|usd/i.test(k) ? 'num' : ''}">${esc(k.replace(/_/g, ' '))}</th>`).join('')}</tr></thead><tbody>${data[key].map((r) => `<tr>${Object.values(r).slice(0, 9).map((v) => `<td>${esc(typeof v === 'object' ? JSON.stringify(v).slice(0, 80) : v)}</td>`).join('')}</tr>`).join('')}</tbody></table><pre style="font-size:11px;color:var(--muted)">${esc(JSON.stringify(data.totals || data.buckets || data.totals_usd || {}, null, 2))}</pre>`;
  }
  if (data.trial_balance) return reportTable({ accounts: data.trial_balance.accounts, totals: data.intercompany_elimination });
  return `<pre>${esc(JSON.stringify(data, null, 2))}</pre>`;
}

// ---------------------------------------------------------------- GOVERNANCE
function renderGovernance() {
  $('#view-governance').innerHTML = `
    <div class="page-head"><div><h1>Governance & Audit</h1><p>Maker-checker · immutable posted vouchers · period locks · full before/after diff</p></div></div>
    <div class="grid two">
      <div class="card"><h2>Voucher queue</h2><div class="scroll"><table><thead><tr><th>No</th><th>Type</th><th>Status</th><th class="num">Debit</th><th></th></tr></thead><tbody>${state.vouchers.slice(0, 60).map((v) => `<tr><td><a href="#" class="vlink" data-id="${v.id}">${esc(v.voucher_no)}</a></td><td>${esc(v.voucher_type)}</td><td><span class="pill ${esc(v.status)}">${esc(v.status)}</span></td><td class="num">${esc(money(v.total_debit))}</td><td class="actions">${v.status === 'PENDING_APPROVAL' ? `<button class="btn approve" data-id="${v.id}">Approve</button>` : ''}${v.status === 'POSTED' ? `<button class="btn quiet reverse" data-id="${v.id}">Reverse</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>
      <div class="card"><h2>Period control</h2><div class="form-row"><label class="field">Period<input id="period" placeholder="YYYY-MM" value="${new Date().toISOString().slice(0, 7)}"></label><button class="btn quiet" id="lockPeriod">Lock</button><button class="btn quiet" id="unlockPeriod">Reopen</button></div>
        <h3 style="margin-top:18px">Anomalies</h3>${state.anomalies.map((a) => `<div class="bar-row"><span class="pill ${esc(a.severity)}">${esc(a.code)}</span><span>${esc(a.message)}</span></div>`).join('') || '<p class="delta">None</p>'}
      </div>
    </div>`;
  $$('.vlink').forEach((a) => a.onclick = async (e) => {
    e.preventDefault();
    try { const v = await get(`/api/vouchers/${a.dataset.id}`); modal(`${v.voucher_no} · ${v.status}`, `<pre>${esc(JSON.stringify(v, null, 2).slice(0, 9000))}</pre>`, [{ label: 'Close', class: 'quiet', run: closeModal }]); }
    catch (err) { toast(err.message, 'error'); }
  });
  $$('.approve').forEach((b) => b.onclick = async () => { try { const r = await post(`/api/vouchers/${b.dataset.id}/approve`, {}); toast(`Approved ${r.voucher_no || b.dataset.id}`); await refresh(); } catch (e) { toast(e.message, 'error'); } });
  $$('.reverse').forEach((b) => b.onclick = () => modal('Reverse voucher?', '<p>A mirror reversal voucher will be posted; the original stays immutable.</p><label class="field">Reason<input id="revReason" placeholder="Correction reason"></label>', [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Post reversal', run: async () => { try { const r = await post(`/api/vouchers/${b.dataset.id}/reverse`, { reason: $('#revReason').value }); closeModal(); toast(`Reversal ${r.voucher_no} posted`); await refresh(); } catch (e) { toast(e.message, 'error'); } } },
  ]));
  $('#lockPeriod').onclick = async () => { try { await post(`/api/periods/${$('#period').value}/lock`, { lock: true }); toast('Period locked'); } catch (e) { toast(e.message, 'error'); } };
  $('#unlockPeriod').onclick = async () => { try { await post(`/api/periods/${$('#period').value}/lock`, { lock: false }); toast('Period reopened'); } catch (e) { toast(e.message, 'error'); } };
}

// ---------------------------------------------------------------- COMMAND BAR / KEYS
async function runCommand() {
  const input = $('#cmd'), status = $('#cmd-status'), text = input.value.trim();
  if (!text) return;
  status.innerHTML = '<span class="spinner"></span> interpreting';
  try {
    const result = await post('/api/ai/draft', { text });
    status.textContent = 'draft ready';
    if (result.intent === 'SOA') {
      modal('Sub-Agent Statement of Account', `<p>${esc(result.message)}</p><pre>${esc(JSON.stringify(result.soa.totals_usd, null, 2))}</pre>`,
        [{ label: 'Close', class: 'quiet', run: closeModal }]);
      return;
    }
    const d = result.draft;
    modal('AI voucher draft — review before posting', `<p>${esc(result.message)}</p><pre>${esc(JSON.stringify(d, null, 2))}</pre>
      <div class="delta">Confidence ${(result.confidence * 100).toFixed(0)}% · nothing is posted until you confirm.</div>`, [
      { label: 'Cancel', class: 'quiet', run: closeModal },
      { label: 'Confirm & post', run: async () => {
        try { const r = await post('/api/ai/confirm', { draft: d }); closeModal(); modal('Posted', `<pre>${esc(JSON.stringify(r, null, 2))}</pre>`, [{ label: 'Done', class: 'quiet', run: closeModal }]); await refresh(); }
        catch (e) { toast(e.message, 'error'); }
      } },
    ]);
  } catch (e) { status.textContent = 'error'; toast(e.message, 'error'); }
  finally { input.value = ''; }
}
$('#cmd').addEventListener('keydown', (e) => { if (e.key === 'Enter') runCommand(); });
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#cmd').focus(); return; }
  if (e.key === 'Escape') { closeModal(); document.activeElement?.blur?.(); return; }
  if (typing || !$('#modal').classList.contains('hidden')) return;
  if (e.key === '/') { e.preventDefault(); $('#cmd').focus(); return; }
  if (/^[1-7]$/.test(e.key)) { setView(['dashboard', 'shipments', 'voucher', 'settlement', 'bank', 'reports', 'governance'][Number(e.key) - 1]); return; }
  if (e.key.toLowerCase() === 'r') { refresh(); return; }
  if (state.view === 'shipments' && (e.key === 'j' || e.key === 'k')) {
    e.preventDefault();
    state.shipmentIndex = Math.max(0, Math.min(state.shipments.length - 1, state.shipmentIndex + (e.key === 'j' ? 1 : -1)));
    renderShipments(); return;
  }
  if (e.key === 'Enter' && state.view === 'shipments') { e.preventDefault(); loadShipment(state.shipments[state.shipmentIndex]?.job_no); }
});

boot();
