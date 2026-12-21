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
  view: 'dashboard', authenticated: false, me: null, office: '', currency: '', from: '', to: '',
  meta: null, dashboard: null, shipments: [], shipmentIndex: 0, selectedShipment: null,
  extraction: null, pdfUrl: null, matrix: null, statements: [], report: 'trial-balance', reportData: null,
  authUsers: [], vouchers: [], anomalies: [], profitability: [], quotes: [], receipts: [], bookings: [], containerOps: [], tradeDocs: [], outboundDocs: [], rateCards: [], consolidations: [], operationsTab: 'bookings',
  cntrContainers: [], cntrMovements: [], cntrDepots: [], cntrTasks: [], cntrBranches: [], cntrOwners: [], cntrOwnerCharges: [], cntrAgentStock: [], cntrGlobalStock: null, cntrProjection: null, cntrProjectionParams: {}, cntrMovementStatus: [], cntrDetSlabs: [], cntrDetLocations: [], cntrDetApplications: [], cntrDetExposure: null, cntrDetExposureParams: {}, cntrPartnerHistory: [], cntrOwnerContainers: [], cntrLeaseAccrual: null, cntrLeaseResult: null, cntrAcqRegister: null, cntrDropOff: null, cntrDropOffParams: {}, cntrDamage: [], cntrDamageSummary: { by_owner: [], by_agent: [] }, cntrDetWaivers: { pending: [], audit: [] }, cntrDamageApprovals: { pending: [], threshold_usd: '1000' }, containerTab: 'containers',
  ediEndpoints: [], ediEndpointsDenied: false, ediMessages: [],
};

async function request(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { credentials: 'same-origin', ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data?.error?.message || `HTTP ${res.status}`);
    e.status = res.status;
    e.details = data?.error?.details;
    // Session expired or missing: go back to the sign-in screen (except for the session probe itself).
    if (res.status === 401 && !url.startsWith('/api/auth/login') && !url.startsWith('/api/auth/me')) { state.mustChangePending = false; showLogin('Your session expired. Sign in again.'); }
    if (res.status === 428 && state.me) { state.me.must_change_password = true; state.mustChangePending = true; } // forced password change pending: the UI opens the modal
    throw e;
  }
  return data;
}
const get = (url) => request(url);
const post = (url, body) => request(url, { method: 'POST', body: JSON.stringify(body || {}) });
// Like post(), but keeps the server's structured error details instead of flattening them into the message
// (detail = { __apiError: true, error: { message, status, details } }); re-thrown so callers can toast the message.
const postApi = (url, body) => request(url, { method: 'POST', body: JSON.stringify(body || {}) }).catch((e) => { throw { __apiError: true, api_error: e }; });
const apiErrorText = (e) => { const a = e?.api_error || e; return `${a.message || e}${a.details ? ' ' + JSON.stringify(a.details).slice(0, 180) : ''}`; };
const del = (url) => request(url, { method: 'DELETE' });

let toastTimer;
function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 5200);
}
function modal(title, content, actions = []) {
  modal.seq = (modal.seq || 0) + 1; // every new dialog owns the modal from here on
  $('#modal-card').classList.remove('modal-wide');
  $('#modal-card').innerHTML = `<h2>${esc(title)}</h2><div>${content}</div><div class="actions" style="margin-top:16px;justify-content:flex-end">${actions.map((a, i) => `<button class="btn ${a.class || ''}" data-act="${i}">${esc(a.label)}</button>`).join('')}</div>`;
  $('#modal').classList.remove('hidden');
  $$('#modal-card [data-act]').forEach((b) => b.onclick = () => actions[Number(b.dataset.act)].run?.());
}
/** Open a dialog only if it is still the newest dialog since `seq` was taken (a list refresh that finishes late
 * must not replace a dialog the user opened in the meantime). */
function modalIf(seq, title, content, actions = []) {
  if (seq !== undefined && seq !== modal.seq) return false;
  modal(title, content, actions);
  return true;
}
function closeModal() {
  modal.seq = (modal.seq || 0) + 1; // a closed dialog never re-opens itself
  $('#modal').classList.add('hidden');
}
function resultModal(title, result) {
  modal(title, `<pre>${esc(JSON.stringify(result, null, 2))}</pre>`, [{ label: 'Close', class: 'quiet', run: closeModal }]);
}
/** Resolves once the #modal overlay is hidden (i.e. the operator dismissed the modal currently on screen). */
function whenModalDismissed(timeoutMs = 60000) {
  const root = $('#modal');
  const seq = modal.seq;
  return new Promise((resolve) => {
    if (root.classList.contains('hidden') || modal.seq !== seq) return resolve(); // already dismissed / replaced
    let t; // (the state can move on between taking `seq` and the first look above, which is why the check is first)
    const finish = () => { clearInterval(timer); clearTimeout(t); obs.disconnect(); resolve(); };
    const done = () => root.classList.contains('hidden') || modal.seq !== seq; // dismissed, or replaced by a newer dialog
    const obs = new MutationObserver(() => { if (done()) finish(); });
    obs.observe(root, { attributes: true, attributeFilter: ['class'] });
    const timer = setInterval(() => { if (done()) finish(); }, 100);
    t = setTimeout(finish, timeoutMs);
  });
}
/** Fetch a file download (CSV) and save it through the browser; shows a toast when the server refuses. */
async function downloadFile(url) {
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j?.error?.message || `HTTP ${res.status}`); }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const name = (/filename="([^"]+)"/.exec(cd) || [])[1] || 'export.csv';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.dataset.filename = name;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(`Downloaded ${name}`, '');
    return { filename: name, size: blob.size };
  } catch (e) { toast(e.message, 'error'); return null; }
}
/** Open a same-origin PDF in a new tab: the tab gets a tiny viewer shell (blocked from navigating straight to a file
 * URL, and the PDF itself is served with nosniff) and embeds the file in an iframe; the tab has no opener. */
function openPdfTab(url, title = 'Outbound document') {
  const t = String(title);
  // about:blank tab opened synchronously so the popup blocker lets it through; the PDF is embedded by the blank tab
  const o = window.open('', '_blank');
  if (o) {
    o.opener = null; // do not hand the opener window to the document
    o.document.write(`<!doctype html><meta charset="utf-8"><title>${esc(t)}</title><iframe src="${esc(url)}" style="position:fixed;inset:0;width:100%;height:100%;border:0" title="${esc(t)}"></iframe>`);
    o.document.close();
    return;
  }
  // popup blocked: show the PDF in a dialog with Open in new tab / Download instead
  modal(t, `<iframe src="${esc(url)}" style="width:100%;height:70vh;border:1px solid var(--line);border-radius:8px" title="${esc(t)}"></iframe>`, [
    { label: 'Open in new tab', run: () => { window.open(url, '_blank', 'noopener'); } },
    { label: 'Download', run: () => { downloadFile(url.replace(/disposition=inline/, 'disposition=attachment')); } },
    { label: 'Close', class: 'quiet', run: closeModal },
  ]);
}
/** Owner statement: live printable view (print / Save as PDF from the browser), CSV and raw JSON. */
async function ownerStatementModal(ownerId) {
  try {
    const [st, doc] = await Promise.all([
      get(`/api/containers/owner-statement?owner_id=${encodeURIComponent(ownerId)}`),
      get(`/api/containers/owner-statement.html?owner_id=${encodeURIComponent(ownerId)}`),
    ]);
    const base = `/api/containers/owner-statement/export?owner_id=${encodeURIComponent(ownerId)}&format=`;
    $('#modal-card').classList.add('modal-wide');
    $('#modal-card').innerHTML = `<h2>Owner statement — ${esc(st.owner.owner_code)}</h2>
      <iframe id="ownerStatementFrame" class="stmt-frame" sandbox="allow-same-origin allow-modals" title="Owner statement ${esc(st.owner.owner_code)}" srcdoc="${esc(doc.html)}"></iframe>
      <div class="actions" style="margin-top:14px;justify-content:flex-end">
        <button class="btn quiet" id="stmtPrint">Print / Save as PDF</button>
        <button class="btn quiet" id="stmtCsv">Download CSV</button>
        <button class="btn quiet" id="stmtOpen">Open in new tab</button>
        <button class="btn quiet" id="stmtJson">JSON data</button>
        <button class="btn" id="stmtClose">Close</button>
      </div>`;
    // Show the dialog first (it takes focus), then bring the print frame to the front.
    $('#modal-card').classList.remove('modal-wide');
    $('#modal').classList.remove('hidden');
    $('#modal-card').classList.add('modal-wide');
    $('#modal-card').focus?.();
    const frame = $('#ownerStatementFrame');
    frame.contentWindow.focus();
    $('#stmtPrint').onclick = () => { try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (e) { toast(e.message, 'error'); } };
    $('#stmtCsv').onclick = () => downloadFile(`${base}csv`);
    $('#stmtOpen').onclick = () => window.open(`${base}html`, '_blank', 'noopener');
    $('#stmtJson').onclick = () => { $('#modal-card').classList.remove('modal-wide'); closeModal(); resultModal(`Owner statement — ${st.owner.owner_code}`, st); };
    $('#stmtClose').onclick = () => { $('#modal-card').classList.remove('modal-wide'); closeModal(); };
  } catch (e) { toast(e.message, 'error'); }
}
/** Container register export picker: register + optional filters -> CSV download. */
function registerExportModal(register = 'containers') {
  const regs = [['containers', 'Container register (all containers)'], ['owner-containers', 'Owner container register'], ['movements', 'Movement register'], ['owner-charges', 'Owner charges & refunds'], ['partner-history', 'Owner / agent change history']];
  modal('Download container register (CSV)', `<div class="form-row">
      <label class="field">Register<select id="f_register">${regs.map(([v, l]) => `<option value="${v}" ${v === register ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label class="field">Branch (optional)<select id="f_office_id"><option value="">— all branches —</option>${officeOpts().map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select></label>
      <label class="field">Status (optional)<input id="f_status" placeholder="e.g. GATED_OUT"></label>
      <label class="field">Job no (optional)<input id="f_job_no" placeholder="SHP-3001"></label>
    </div>`, [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Download CSV', run: () => {
      const p = new URLSearchParams({ register: $('#f_register')?.value || 'containers' });
      for (const [k, id] of [['office_id', 'f_office_id'], ['status', 'f_status'], ['job_no', 'f_job_no']]) { const v = ($(`#${id}`)?.value || '').trim(); if (v) p.set(k, v); }
      closeModal();
      downloadFile(`/api/containers/export?${p.toString()}`);
    } },
  ]);
}

// ---------------------------------------------------------------- CSV IMPORTS (Phase 5: carrier / agent EDI & imports)
/** CSV import kinds: label, required role, help text, required columns and a sample row for the paste box. */
const IMPORT_KINDS = {
  'det-slabs': {
    label: 'DEM/DET tariff slabs', role: 'manager',
    help: 'Loads the DEM/DET tariff master (country, port, applies to, container type, day range, daily rate). Preview first: nothing is written until you press Import.',
    required: 'country_code, country_name, port_code, port_name, applies_to, from_day, daily_rate',
    sample: 'country_code,country_name,port_code,port_name,applies_to,container_type,from_day,to_day,daily_rate,currency,active,unlocode,notes\r\nGB,United Kingdom,SOU,Southampton,DEMURRAGE,ALL,1,4,55,GBP,TRUE,GBSOU,example row',
  },
  bookings: {
    label: 'Bookings (create jobs)', role: 'operator',
    help: 'Each row creates a Job ID through the same path as the Create Job form (mode prefix, booking, estimates, container registration, credit gate). Optional columns: direction, service_type, office, pol, pod, carrier, containers (SEA: a plain list "MSCU1234567, TCLU7654321", or structured "NUMBER TYPE | SEAL | NOTE" entries separated by line breaks inside a quoted cell), container_type, packages, gross_weight, volume_cbm, est_sell_freight, est_buy_freight, est_sell_local, est_buy_local, booking_date, etd, eta, incoterm, notes, use_rate_card, override (true overrides a credit block for a manager/admin); customer_ref is the customer\'s own PO reference, kept in the job notes.',
    required: 'mode, customer',
    sample: 'mode,customer,direction,pol,pod,carrier,containers,container_type,packages,gross_weight,volume_cbm,cargo_desc,currency,est_sell_freight,est_buy_freight,booking_date\r\nSEA,CUS-ALN,EXPORT,Jebel Ali,Rotterdam,VEN-MSC,"MSCU1234567 40HC",40HC,120,18500,28,General cargo,USD,2500,1900,2026-05-10',
  },
  containers: {
    label: 'Container lists (link to jobs)', role: 'operator',
    help: 'Links containers to jobs by Job no. A new container is registered with owner / agent, seal, free-until date and a GATE_OUT movement; use movement=NONE to register it without a movement (then a status such as AT_DEPOT or AT_CUSTOMS applies). An existing container already on the job is updated (seal, type, owner, agent, free until, notes) or skipped when nothing changed.',
    required: 'job_no, container_no',
    sample: 'job_no,container_no,container_type,seal_no,owner,agent,status,free_until,notes,movement\r\nSHP-3001,MSCU1234567,40HC,SL12345,VEN-MSC,,GATED_OUT,2026-05-20,loaded on board,',
  },
  'edi-movements': {
    label: 'Carrier EDI container movements (EDIFACT CODECO / JSON)', role: 'operator', edi: true,
    help: 'Paste a carrier / agent container-movement message: a UN/EDIFACT CODECO (D.95B — reference layout or full guide layout, UNB … UNZ) or a JSON movement report. Status 5 (import clearance given) creates the import job when no booking is bound, registers the container, applies the DEM/DET arrival tariff and opens an arrival hold; 1–4 / 7 raise a customs / carrier hold; 6 / 9 release the hold; 8 records the empty return. Preview validates and writes nothing.',
    required: 'carrier, pod (or discharge port), arrival date, container_no, container_type, status (8249 code 1–9 or text)',
    sample: '',
  },
};
/** The signed-in user ({ id, username, role, office_id }) is kept in state.me (set by afterLogin / /api/auth/me). */
const importUserRole = () => state.me?.role || state.user?.role || null;
const importRoleOk = (role) => role === 'manager' ? ['ADMIN', 'MANAGER'].includes(importUserRole()) : ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR'].includes(importUserRole());
const importStatusTone = (s) => s === 'created' || s === 'valid' ? 'ACTIVE' : s === 'error' ? 'HIGH' : s === 'updated' ? 'SCHEDULED' : 'CLOSED';
const importRowDetail = (r) => {
  if (r.status === 'error') return r.error || '';
  if (r.status === 'skipped') return r.reason || '';
  // EDI container movements: per-container outcome after a commit (job, hold, tariff) on top of the label.
  if (Array.isArray(r.containers) && r.containers.length) {
    const parts = r.containers.map((c) => c.error
      ? `${c.container_no}: ${c.error}`
      : `${c.container_no} ${c.action}${c.job_no ? ` → ${c.job_no}${c.job_created ? ' (new job)' : ''}` : ''}${c.hold ? ` · hold ${c.hold}` : ''}${c.tariff ? ` · tariff ${c.tariff.applied_no || 'n/a'} ${c.tariff.total ?? ''} ${c.tariff.currency || ''}${c.tariff.posted ? ' posted' : ''}` : ''}`);
    return `${r.label || ''} — ${parts.join(' · ')}`;
  }
  if (r.label) return r.label;
  if (r.data) return Object.entries(r.data).filter(([, v]) => v !== null && v !== '' && v !== undefined).map(([k, v]) => `${k}: ${v}`).join(' · ');
  return '';
};
/** The import dialog keeps its draft (type, CSV text, last result) across re-renders. */
const importDraft = { kind: 'det-slabs', byKind: {} };
/** Render the preview / commit result of a CSV import inside the import dialog. */
function importResultHtml(res) {
  const tone = res.failed ? (res.created + res.updated + res.valid ? 'MEDIUM' : 'HIGH') : 'ACTIVE';
  const counts = res.dry_run
    ? `<div class="pill ${tone}" style="margin-right:6px">Preview</div> <b>${res.valid}</b> valid · <b>${res.skipped}</b> skipped · <b>${res.failed}</b> failed · ${res.total} row(s) — nothing written`
    : `<div class="pill ${tone}" style="margin-right:6px">Committed</div> <b>${res.created}</b> created · <b>${res.updated}</b> updated · <b>${res.skipped}</b> skipped · <b>${res.failed}</b> failed · ${res.total} row(s)`;
  const rows = (res.rows || []).map((r) => `<tr><td class="num">${esc(r.line)}</td><td><span class="pill ${importStatusTone(r.status)}">${esc(r.status)}</span></td><td style="word-break:break-word">${esc(importRowDetail(r))}</td></tr>`).join('');
  const lists = res.job_lists && Object.keys(res.job_lists).length ? `<p style="font-size:12px;color:var(--muted);margin:8px 0 0">Job container lists now: ${Object.entries(res.job_lists).map(([j, l]) => `<b>${esc(j)}</b> → ${esc((l || []).join(', ') || '—')}`).join(' · ')}</p>` : '';
  return `<p style="margin:0 0 8px">${counts}</p><div class="scroll" style="max-height:44vh"><table><thead><tr><th class="num">Line</th><th>Status</th><th>Detail</th></tr></thead><tbody>${rows || '<tr><td colspan="3">No rows</td></tr>'}</tbody></table></div>${lists}`;
}
/** (Re)render the import dialog body and its footer state from importDraft. The dialog token (modal.seq) is untouched. */
function importRender() {
  const el = $('#importBody');
  if (!el) return;
  const k = importDraft.kind;
  const meta = IMPORT_KINDS[k];
  const def = importDraft.byKind[k] || { csv: '', filename: '', result: null };
  importDraft.byKind[k] = def;
  const allowed = importRoleOk(meta.role);
  const isEdi = meta.edi === true;
  el.innerHTML = `
    <div class="form-row">
      <label class="field">Import type<select id="imp_kind">${Object.entries(IMPORT_KINDS).map(([key, m]) => `<option value="${key}" ${key === k ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
      <label class="field">${isEdi ? 'Message file (optional)' : 'CSV file'}<input id="imp_file" type="file" accept="${isEdi ? '.edi,.txt,.json,text/plain,application/json' : '.csv,text/csv'}"></label>
      ${isEdi
        ? `<button class="btn quiet" id="imp_sample_edifact" type="button" style="align-self:flex-end">Load EDIFACT sample</button><button class="btn quiet" id="imp_sample_json" type="button" style="align-self:flex-end">Load JSON sample</button>`
        : `<button class="btn quiet" id="imp_template" type="button" style="align-self:flex-end">Download template</button>`}
    </div>
    <p style="color:var(--muted);font-size:12px;margin:6px 0">${esc(meta.help)}</p>
    <p style="color:var(--muted);font-size:11px;margin:0 0 6px">${isEdi ? 'Message must include' : 'Required columns'}: <b>${esc(meta.required)}</b>${def.filename ? ` · loaded from <b>${esc(def.filename)}</b>` : ''}</p>
    <label class="field" style="display:block">${isEdi ? 'EDI message (EDIFACT CODECO or JSON)' : 'CSV content'}<textarea id="imp_csv" rows="${isEdi ? 9 : 7}" style="width:100%;font:12px var(--mono)" placeholder="${isEdi ? 'Paste the EDIFACT CODECO interchange (UNB … UNZ) or the JSON movement report here' : 'Pick a CSV file above or paste the CSV text here (first row = column headers)'}" spellcheck="false">${esc(def.csv || '')}</textarea></label>
    <div id="imp_result" style="margin-top:10px">${def.result ? importResultHtml(def.result) : ''}</div>`;
  $('#imp_kind').onchange = () => { importDraft.kind = $('#imp_kind').value; importRender(); };
  $('#imp_file').onchange = async () => {
    const f = $('#imp_file').files?.[0];
    if (!f) return;
    const text = await f.text();
    const cur = importDraft.byKind[importDraft.kind] || {};
    importDraft.byKind[importDraft.kind] = { ...cur, csv: text, filename: f.name, result: null };
    importRender();
  };
  $('#imp_csv').oninput = (e) => {
    const cur = importDraft.byKind[importDraft.kind] || {};
    importDraft.byKind[importDraft.kind] = { ...cur, csv: e.target.value, filename: cur.filename || '', result: null };
    $('#imp_result').innerHTML = '';
    importButtons();
  };
  if (isEdi) {
    const loadSample = async (fmt) => {
      try {
        const r = await fetch(`/api/imports/edi-movements/sample?format=${fmt}`, { credentials: 'same-origin' });
        const text = await r.text();
        const cur = importDraft.byKind[importDraft.kind] || {};
        importDraft.byKind[importDraft.kind] = { ...cur, csv: text, filename: `sample.${fmt === 'json' ? 'json' : 'edi'}`, result: null };
        importRender();
      } catch (e) { toast(apiErrorText(e), 'error'); }
    };
    $('#imp_sample_edifact').onclick = () => loadSample('edifact');
    $('#imp_sample_json').onclick = () => loadSample('json');
  } else {
    $('#imp_template').onclick = () => downloadFile(`/api/imports/${encodeURIComponent(k)}/template`);
  }
  importButtons();
}
/** Footer buttons: Preview always (when the role allows), Import only after a clean preview with valid rows. */
function importButtons() {
  const k = importDraft.kind;
  const meta = IMPORT_KINDS[k];
  const def = importDraft.byKind[k] || {};
  const allowed = importRoleOk(meta.role);
  const preview = $('#imp_preview'), commit = $('#imp_commit'), hint = $('#imp_hint');
  if (preview) preview.disabled = !allowed;
  const showImport = allowed && def.result && def.result.dry_run === true && def.result.valid > 0;
  if (commit) { commit.classList.toggle('hidden', !showImport); commit.disabled = importDraft.busy === true; }
  if (preview) preview.disabled = !allowed || importDraft.busy === true;
  if (hint) hint.textContent = allowed ? `Preview validates every row and writes nothing; Import writes the valid rows (each row is independent — bad rows are reported, not fatal).` : `Your role (${importUserRole() || '—'}) cannot import ${meta.label}: ${meta.role === 'manager' ? 'a manager or admin' : 'an operator or above'} is required.`;
}
/** Preview (commit=false) or commit (commit=true) the CSV currently in the import dialog. */
async function importRun(commit) {
  const k = importDraft.kind;
  const def = importDraft.byKind[k] || (importDraft.byKind[k] = { csv: '', filename: '', result: null });
  const text = $('#imp_csv')?.value ?? def.csv ?? '';
  def.csv = text;
  if (!text.trim()) { toast('Paste CSV text or choose a CSV file first', 'error'); return; }
  const dialog = modal.seq; // the dialog this request belongs to
  importDraft.busy = true; importButtons();
  try {
    const eb = IMPORT_KINDS[k]?.edi === true;
    const r = await post(`/api/imports/${k}`, eb ? { content: text, filename: def.filename || undefined, ...(commit ? { commit: true } : {}) } : { csv: text, filename: def.filename || undefined, ...(commit ? { commit: true } : {}) });
    if (modal.seq !== dialog) { if (commit) refreshAndPaint().catch(() => {}); return; } // dialog closed meanwhile: commit happened server-side, repaint when possible
    importDraft.busy = false;
    def.result = r;
    importRender();
    if (commit) {
      toast(`${r.created} created · ${r.updated} updated · ${r.skipped} skipped · ${r.failed} failed`);
      refreshWhenClosed().catch(() => {}); // reload the lists behind the dialog; they paint once it is closed
    } else {
      toast(r.failed ? r.summary : `Preview OK — ${r.valid} valid row(s), nothing written`);
    }
  } catch (e) {
    importDraft.busy = false;
    if (modal.seq === dialog) { importButtons(); toast(apiErrorText(e), 'error'); }
  }
}
/** Import CSV dialog: choose the import type, load or paste a CSV, Preview (validates, writes nothing), then Import. */
function importModal(kind = 'det-slabs') {
  importDraft.kind = IMPORT_KINDS[kind] ? kind : 'det-slabs';
  importDraft.busy = false;
  const def = importDraft.byKind[importDraft.kind] || {};
  if (!def.result) { importDraft.byKind[importDraft.kind] = { ...def, result: null }; }
  modal('Import CSV', '<div id="importBody"></div><p id="imp_hint" style="font-size:11px;color:var(--muted);margin:8px 0 0"></p>', [
    { label: 'Close', class: 'quiet', run: closeModal },
    { label: 'Preview', class: 'quiet', run: () => importRun(false) },
    { label: 'Import', run: () => importRun(true) },
  ]);
  $('#modal-card').classList.add('modal-wide');
  const acts = $$('#modal-card [data-act]');
  acts[1].id = 'imp_preview'; acts[2].id = 'imp_commit';
  importRender();
}
function journeyModal(j) {
  const a = j.acquisition || {};
  const cur = j.current || {};
  const chip = (label, val) => `<div class="card"><div class="metric-label">${esc(label)}</div><div class="metric small">${esc(String(val ?? '—'))}</div></div>`;
  const acqLine = a.type
    ? `<b>${esc(a.label)}</b>${a.partner_code ? ` from ${esc(a.partner_code)} — ${esc(a.partner_name || '')}` : ''} on ${esc(a.date || '—')}${a.location ? ` at ${esc(a.location)}` : ''}${a.reference ? ` · ref ${esc(a.reference)}` : ''}${a.cost && Number(a.cost) ? ` · cost ${esc(money(a.cost, a.currency || ''))}` : ''}${a.return_office_code ? ` · one-way drop-off ${esc(a.return_office_code)}` : ''}${a.posting_status && a.posting_status !== 'UNPOSTED' ? ` · <span class="pill ${esc(String(a.posting_status).toLowerCase())}">${esc(String(a.posting_status).replace(/_/g, ' '))}</span>${a.voucher_no ? ` voucher ${esc(a.voucher_no)}` : ''}${a.owner_charge_ref ? ` owner charge ${esc(a.owner_charge_ref)}` : ''}` : ''}`
    : 'Acquisition origin not recorded';
  modal(`Container journey — ${j.container.container_no}`, `
    <div class="grid cards">
      ${chip('Acquired by', a.label || 'Not recorded')}
      ${chip('Current stage', String(cur.stage || '').replace(/_/g, ' '))}
      ${chip('Branch', cur.office_code || '—')}
      ${chip('Owner', cur.owner_code || '—')}
      ${chip('Job', cur.job_no || '—')}
      ${chip('Journey events', (j.timeline || []).length)}
    </div>
    <p style="margin:12px 0 8px;font-size:13px">${acqLine}</p>
    <div class="scroll"><table><thead><tr><th>#</th><th>Date</th><th>Stage</th><th>Event</th><th>Detail</th><th class="num">Amount</th><th>Reference</th></tr></thead><tbody>
      ${(j.timeline || []).map((e) => `<tr><td>${e.seq}</td><td>${esc(e.event_date || '—')}</td><td><span class="pill">${esc(String(e.stage).replace(/_/g, ' '))}</span></td><td><b>${esc(e.title)}</b></td><td>${esc(e.detail || '—')}</td><td class="num">${e.amount && Number(e.amount) ? esc(money(e.amount, e.currency || '')) : '—'}</td><td>${esc(e.reference || '—')}</td></tr>`).join('') || '<tr><td colspan="7">No journey events yet</td></tr>'}
    </tbody></table></div>`, [{ label: 'Close', class: 'quiet', run: closeModal }]);
}
function formFieldsHtml(fields) {
  return `<div class="form-row">${fields.map((f) => {
    const id = `f_${f.id}`;
    if (f.type === 'checkbox') return `<label class="checkline"><input id="${id}" type="checkbox" ${f.value ? 'checked' : ''}> ${esc(f.label)}</label>`;
    if (f.type === 'select') return `<label class="field">${esc(f.label)}<select id="${id}" ${f.disabled ? 'disabled' : ''}>${(f.options || []).map(([v, l]) => `<option value="${esc(v)}" ${String(f.value ?? '') === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    if (f.type === 'textarea') return `<label class="field" style="flex:1;min-width:260px">${esc(f.label)}<textarea id="${id}" rows="3" ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}>${esc(f.value || '')}</textarea></label>`;
    return `<label class="field">${esc(f.label)}<input id="${id}" type="${f.type || 'text'}" step="${f.step || 'any'}" value="${esc(f.value ?? '')}" ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}></label>`;
  }).join('')}</div>`;
}
function collectFormFields(fields) {
  const body = {};
  for (const f of fields) {
    const el = $(`#f_${f.id}`);
    if (!el) continue;
    if (f.type === 'checkbox') body[f.id] = el.checked;
    else if (f.type === 'number') body[f.id] = el.value === '' ? '' : Number(el.value);
    else if (f.type === 'json') {
      try { body[f.id] = JSON.parse(el.value || '{}'); }
      catch { toast(`${f.label} must be valid JSON`, 'error'); return null; }
    } else body[f.id] = el.value;
  }
  return body;
}
/** Generic transactional form: fields -> JSON payload -> API call, with result shown in a modal. */
function formModal(title, fields, onSubmit, submitLabel = 'Submit', onResult = null) {
  modal(title, formFieldsHtml(fields), [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: submitLabel, run: async () => {
      const body = collectFormFields(fields);
      if (!body) return;
      const dialog = modal.seq; // the dialog token this submit belongs to
      try {
        const r = await onSubmit(body);
        if (modal.seq !== dialog) { // the dialog was closed or replaced while the request was in flight
          if (r !== undefined) refreshAndPaint().catch(() => {}); // the server side happened: bring the lists up to date (paint skipped while a dialog holds the screen)
          return;
        }
        // An onSubmit that already opened its own view (e.g. the printable owner statement) returns undefined: keep that view open.
        if (r === undefined) { if (onSubmit.length < 2) await refresh(); return; }
        // Lists first (render skipped), then swap the form for its result: when the operator closes the result the
        // screen is already up to date, and no late refresh can replace the result or a dialog opened meanwhile.
        await refresh().catch(() => {});
        if (modal.seq !== dialog) return;
        // Lists are loaded: hold renders until the result dialog is on screen, then render the loaded state
        render.suppress++;
        modal(`${title} — result`, `<pre>${esc(JSON.stringify(r, null, 2))}</pre>`, [{ label: 'Close', class: 'quiet', run: closeModal }]);
        render.suppress--;
        render();
        // Per-form follow-up after the "result" modal is dismissed (e.g. re-open the consolidation detail view).
        if (onResult) onResult(await whenModalDismissed(), r);
      }
      catch (e) {
        if (modal.seq === dialog) toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 180) : ''}`, 'error');
      }
    } },
  ]);
}

function projQuery() {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(state.cntrProjectionParams || {})) {
    if (v !== '' && v !== null && v !== undefined) p.set(k, v);
  }
  const s = p.toString();
  return s ? '?' + s : '';
}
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
function showLogin(message = '') {
  document.body.classList.add('pre-auth');
  closeModal();
  $('#login-card').classList.remove('hidden');
  $('#loginError').classList.toggle('hidden', !message);
  $('#loginError').textContent = message;
  setTimeout(() => $('#loginUser')?.focus?.(), 50);
  loadLoginHints();
}

/** Sign-in screen hints: first-run claim link + one-time password guidance. Optional - never blocks sign-in. */
async function loadLoginHints() {
  try {
    const bs = await get('/api/auth/bootstrap-status');
    state.bootstrap = bs;
    const el = $('#firstRunHint');
    const claimBtn = $('#claimAdminBtn');
    if (bs.needs_setup) {
      claimBtn.classList.remove('hidden');
      el.textContent = 'No admin password set yet. Either sign in as admin with the one-time password shown once in the server log (or ADMIN_INITIAL_PASSWORD), or use "First-time setup" above to set the admin password now.';
      el.classList.remove('hidden');
    } else {
      claimBtn.classList.add('hidden');
      if (bs.first_run) {
        el.textContent = 'First run: use the initial password printed once in the server log, then set your own password.';
        el.classList.remove('hidden');
      } else {
        el.classList.add('hidden');
      }
    }
  } catch (e) { /* hint is optional */ }
}

/** First-run self-service: set the admin password from the sign-in screen (works only while the admin still uses an initial password). */
function claimAdminModal() {
  modal('First-time setup: set the admin password', `
    <p class="delta">The <b>admin</b> account still uses its one-time initial password. Set the admin password now (10+ characters with letters and digits). This option disappears after the first admin login and password change.</p>
    <label class="field">New admin password<input id="claimPw" type="password" autocomplete="new-password"></label>
    <label class="field">Confirm new admin password<input id="claimPw2" type="password" autocomplete="new-password"></label>
    <div id="claimErr" class="login-error hidden"></div>`, [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Set admin password', run: async () => {
      const dialogSeq = modal.seq; // the setup dialog this click belongs to
      const err = $('#claimErr');
      try {
        if ($('#claimPw').value !== $('#claimPw2').value) throw new Error('Passwords do not match');
        await post('/api/auth/claim-admin', { new_password: $('#claimPw').value });
        if (modal.seq !== dialogSeq) return; // closed / replaced meanwhile
        closeModal();
        showLogin('');
        const userEl = $('#loginUser'); if (userEl) userEl.value = 'admin';
        const passEl = $('#loginPass'); if (passEl) { passEl.value = ''; passEl.focus(); }
        const le = $('#loginError'); le.textContent = 'Admin password set. Sign in as admin with your new password.'; le.classList.remove('hidden');
      } catch (ex) { if (modal.seq === dialogSeq) { err.textContent = ex.message; err.classList.remove('hidden'); } }
    } },
  ]);
}

/** Load everything after a successful sign-in. `overSeq`: the dialog token that must still be the newest one for this
 * sign-in to take over the screen (a dialog opened meanwhile — e.g. the first-run setup — keeps the screen). */
async function afterLogin(overSeq) {
  // Forced first-login password change: show the (non-dismissable) modal right away. The server refuses data calls
  // with 428 until the password is changed, so skip the data load; refresh() runs again after the password update.
  if (state.me?.must_change_password) {
    state.mustChangePending = true;
    if (overSeq !== undefined && modal.seq !== overSeq) return; // another dialog took over meanwhile: it reports the outcome
    $('#login-card').classList.add('hidden');
    document.body.classList.remove('pre-auth');
    state.authenticated = true;
    setTimeout(() => { if (state.me?.must_change_password && $('#modal').classList.contains('hidden')) pwdModal(true); }, 100);
    return;
  }
  state.meta = await get('/api/meta');
  if (officeScoped()) {
    state.office = String(state.me.office_id);
    const o = myOffice();
    $('#officeFilter').innerHTML = `<option value="${esc(String(state.me.office_id))}">${esc(o ? `${o.code} — ${o.name}` : 'My office')}</option>`;
    $('#officeFilter').value = state.office;
    $('#officeFilter').disabled = true;
    $('#officeFilter').title = 'Your account is scoped to your own office';
  } else {
    state.office = '';
    $('#officeFilter').disabled = false; $('#officeFilter').title = '';
    $('#officeFilter').innerHTML = '<option value="">All offices</option><option value="1">HQ</option>' + state.meta.offices.filter((o) => Number(o.id) !== 1).map((o) => `<option value="${o.id}">${o.code} — ${o.name.replace(/[&<>"]/g, '')}</option>`).join('');
  }
  const myO = myOffice();
  $('#whoami').innerHTML = `${esc(state.me.full_name)} <small>${esc(state.me.role)}${myO ? ` · ${esc(myO.code)}` : ''}</small>`;
  $('#login-card').classList.add('hidden');
  document.body.classList.remove('pre-auth');
  state.authenticated = true;
  // A forced password change (or a first-run setup dialog) owns the screen: the first data load runs once it is done
  // (pwdModal(true) / the setup dialog call afterLogin() again), so a refresh that resolves late cannot replace it.
  if (state.mustChangePending) return;
  try {
    const paint = await refresh();
    paint(); // sign-in has no dialog to wait for: paint the loaded state now (skipped if a dialog took over meanwhile)
  } catch (e) { toast(e.message, 'error'); }
  $('#health').innerHTML = '<span class="dot ok"></span> Connected to PostgreSQL';
}

async function boot() {
  try {
    const me = await get('/api/auth/me');
    if (me.user) {
      state.me = me.user;
      await afterLogin();
    } else {
      showLogin('');
    }
  } catch (e) {
    $('#health').innerHTML = `<span class="dot"></span> ${esc(e.message)}`;
    showLogin(e.message);
  }
}

$('#claimAdminBtn').addEventListener('click', () => claimAdminModal());

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#loginError');
  err.classList.add('hidden');
  try {
    const r = await post('/api/auth/login', { username: $('#loginUser').value.trim(), password: $('#loginPass').value });
    const loginSeq = modal.seq; // the sign-in screen as it was when the credentials were sent: a dialog opened meanwhile (e.g. first-run setup) wins
    state.me = r.user;
    state.mustChangePending = !!r.user.must_change_password;
    $('#loginPass').value = '';
    await afterLogin(loginSeq);
    if (r.user.must_change_password && modal.seq === loginSeq) toast(`Signed in as ${r.user.username}. Set a new password before continuing (first login).`, 'error');
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
  }
});

/** Change own password (also forced on first login when must_change_password is set). */
function pwdModal(forced = false) {
  modal(forced ? 'Set a new password before continuing' : 'Change your password', `
    <p class="delta">${forced ? 'Your account still uses the initial/demo password. Set a personal password (10+ characters with letters and digits).' : 'Passwords are hashed with scrypt and never stored in plain text.'}</p>
    <label class="field">Current password<input id="pwdCur" type="password" autocomplete="current-password"></label>
    <label class="field">New password<input id="pwdNew" type="password" autocomplete="new-password"></label>
    <label class="field">Confirm new password<input id="pwdNew2" type="password" autocomplete="new-password"></label>
    <div id="pwdErr" class="login-error hidden"></div>`, [
    ...(forced ? [] : [{ label: 'Cancel', class: 'quiet', run: closeModal }]),
    { label: forced ? 'Save password' : 'Update password', run: async () => {
      const dialogSeq = modal.seq; // the dialog this click belongs to (the operator cannot leave it, but the setup modal may take over)
      try {
        if ($('#pwdNew').value !== $('#pwdNew2').value) throw new Error('New passwords do not match');
        await post('/api/auth/change-password', { current_password: $('#pwdCur').value, new_password: $('#pwdNew').value });
        state.me.must_change_password = false;
        state.mustChangePending = false;
        if (modal.seq === dialogSeq) closeModal();
        toast('Password updated');
        if (forced) await afterLogin();
      } catch (ex) {
        if (modal.seq !== dialogSeq) return; // the dialog was replaced meanwhile (e.g. setup): the error is not shown on another dialog
        if (forced) { const el = $('#pwdErr'); el.textContent = ex.message; el.classList.remove('hidden'); } else { $('#pwdErr').textContent = ex.message; $('#pwdErr').classList.remove('hidden'); toast(ex.message, 'error'); }
      }
    } },
  ]);
}
function detExposureQuery() {
  const p = state.cntrDetExposureParams || {};
  const q = new URLSearchParams();
  if (p.within_days !== undefined && p.within_days !== '') q.set('within_days', p.within_days);
  if (p.as_of) q.set('as_of', p.as_of);
  if (p.charge_type) q.set('charge_type', p.charge_type);
  if (p.include_all) q.set('include_all', '1');
  const s = q.toString();
  return s ? `?${s}` : '';
}
function dropOffQuery() {
  const p = state.cntrDropOffParams || {};
  const q = new URLSearchParams();
  if (p.within_days !== undefined && p.within_days !== '') q.set('within_days', p.within_days);
  if (p.allowed_days !== undefined && p.allowed_days !== '') q.set('allowed_days', p.allowed_days);
  if (p.as_of) q.set('as_of', p.as_of);
  if (p.include_all) q.set('include_all', '1');
  const s = q.toString();
  return s ? `?${s}` : '';
}
/** Reload every list. The lists are loaded into `state` and a paint closure is RETURNED: `paint()` renders when no
 * dialog owner is holding the screen (`render.suppress === 0`); while a dialog is open the hold skips the paint, so a
 * background reload never pulls the dialog off the screen. Callers that change what is on screen right away invoke
 * the closure (`(await refresh())()` / `refresh().then((paint) => paint())`); callers that are about to open a dialog
 * leave rendering to it. */
async function refresh() {
  let jobs = [ // (re-assigned below: Promise.all result)
    get('/api/dashboard' + filterQuery()).then((d) => state.dashboard = d),
    get('/api/shipments' + filterQuery()).then((d) => state.shipments = d.shipments),
    get('/api/anomalies').then((d) => state.anomalies = d.anomalies),
    get('/api/vouchers?limit=100').then((d) => state.vouchers = d.vouchers),
    get('/api/reports/shipment-profitability' + filterQuery()).then((d) => state.profitability = d.shipments),
    get('/api/quotes?limit=50').then((d) => state.quotes = d.quotes),
    get('/api/wms/receipts?limit=50').then((d) => state.receipts = d.receipts),
    get('/api/bookings?limit=50').then((d) => state.bookings = d.bookings).catch(() => { state.bookings = []; }),
    get('/api/logistics/container-operations?limit=50').then((d) => state.containerOps = d.operations).catch(() => { state.containerOps = []; }),
    get('/api/logistics/trade-documents?limit=50').then((d) => state.tradeDocs = d.documents).catch(() => { state.tradeDocs = []; }),
    get('/api/outbound-documents?limit=100').then((d) => state.outboundDocs = d.documents || []).catch(() => { state.outboundDocs = []; }),
    get('/api/rate-cards?limit=200').then((d) => state.rateCards = d.rate_cards).catch(() => { state.rateCards = []; }),
    get('/api/consolidations?limit=200').then((d) => state.consolidations = d.consolidations || []).catch(() => { state.consolidations = []; }),
    get('/api/containers?limit=100').then((d) => state.cntrContainers = d.containers).catch(() => { state.cntrContainers = []; }),
    get('/api/containers/movements?limit=100').then((d) => state.cntrMovements = d.movements).catch(() => { state.cntrMovements = []; }),
    get('/api/containers/depots?limit=100').then((d) => state.cntrDepots = d.depots).catch(() => { state.cntrDepots = []; }),
    get('/api/containers/tasks?limit=100').then((d) => state.cntrTasks = d.tasks).catch(() => { state.cntrTasks = []; }),
    get('/api/containers/branch-summary').then((d) => state.cntrBranches = d.branches).catch(() => { state.cntrBranches = []; }),
    get('/api/containers/owners?limit=100').then((d) => state.cntrOwners = d.owners).catch(() => { state.cntrOwners = []; }),
    get('/api/containers/owner-charges?limit=100').then((d) => state.cntrOwnerCharges = d.charges).catch(() => { state.cntrOwnerCharges = []; }),
    get('/api/containers/lease-accrual/report?limit=50').then((d) => state.cntrLeaseAccrual = d).catch(() => { state.cntrLeaseAccrual = null; }),
    get('/api/containers/agent-stock').then((d) => state.cntrAgentStock = d.agents).catch(() => { state.cntrAgentStock = []; }),
    get('/api/containers/global-stock').then((d) => state.cntrGlobalStock = d).catch(() => { state.cntrGlobalStock = { totals: {}, by_continent: [], by_region: [], by_country: [], by_branch: [], by_status: [] }; }),
    get('/api/containers/booking-projection' + projQuery()).then((d) => state.cntrProjection = d).catch(() => { state.cntrProjection = null; }),
    get('/api/containers/movement-status').then((d) => state.cntrMovementStatus = d.containers).catch(() => { state.cntrMovementStatus = []; }),
    get('/api/containers/det-slabs?limit=200').then((d) => { state.cntrDetSlabs = d.slabs; state.cntrDetLocations = d.locations; }).catch(() => { state.cntrDetSlabs = []; state.cntrDetLocations = []; }),
    get('/api/containers/partner-history?limit=100').then((d) => state.cntrPartnerHistory = d.history).catch(() => { state.cntrPartnerHistory = []; }),
    get('/api/containers/det-applications?limit=100').then((d) => state.cntrDetApplications = d.applications).catch(() => { state.cntrDetApplications = []; }),
    get('/api/containers/det-exposure' + detExposureQuery()).then((d) => state.cntrDetExposure = d).catch(() => { state.cntrDetExposure = null; }),
    get('/api/containers/owner-containers?limit=200').then((d) => state.cntrOwnerContainers = d.containers).catch(() => { state.cntrOwnerContainers = []; }),
    get('/api/containers/damage-repairs?limit=100').then((d) => state.cntrDamage = d.records).catch(() => { state.cntrDamage = []; }),
    get('/api/containers/damage-summary').then((d) => state.cntrDamageSummary = d).catch(() => { state.cntrDamageSummary = { by_owner: [], by_agent: [] }; }),
    get('/api/containers/acquisition-cost?limit=200').then((d) => state.cntrAcqRegister = d).catch(() => { state.cntrAcqRegister = { containers: [], counts: {}, total: 0 }; }),
    get('/api/containers/one-way-dropoff' + dropOffQuery()).then((d) => state.cntrDropOff = d).catch(() => { state.cntrDropOff = { containers: [], count: 0, overdue_count: 0 }; }),
    get('/api/containers/det-waivers?limit=100').then((d) => state.cntrDetWaivers = d).catch(() => { state.cntrDetWaivers = { pending: [], audit: [] }; }),
    get('/api/containers/damage-approvals').then((d) => state.cntrDamageApprovals = d).catch(() => { state.cntrDamageApprovals = { pending: [], threshold_usd: '1000' }; }),
    get('/api/edi/endpoints').then((d) => { state.ediEndpoints = d.endpoints || []; state.ediEndpointsDenied = false; }).catch(() => { state.ediEndpoints = []; state.ediEndpointsDenied = true; }),
    get('/api/edi/messages?limit=50').then((d) => state.ediMessages = d.messages || []).catch(() => { state.ediMessages = []; }),
  ];
  if (state.view === 'governance') jobs.push(get('/api/auth/users').then((d) => state.authUsers = d.users).catch(() => { state.authUsers = []; }));
  if (state.view === 'settlement') jobs.push(get('/api/settlements/matrix').then((d) => state.matrix = d));
  if (state.view === 'bank') jobs.push(get('/api/bank/statements').then((d) => state.statements = d.statements));
  jobs = await Promise.all(jobs).then(() => {}); // wait for every list first: no render() while some list is still loading (and calls the old render)
  // Reconciling render: the lists became newer state; paint only when the caller did not take over rendering (a
  // refresh that was suppressed while the lists loaded does not paint either: its caller shows a dialog and renders).
  return () => {
    refresh.seq = (refresh.seq || 0) + 1;
    if (render.suppress === 0) render();
  };
}
/** Reload every list and then paint — the common "something changed on the server, show it" call. While a dialog holds
 * the screen (`render.suppress > 0`) the paint is skipped, exactly like the closure refresh() returns. */
const refreshAndPaint = () => refresh().then((paint) => paint());
/** Reload every list in the background: the paint is held back while a dialog is on screen and applied once it closes
 * (so a list row changed by an action inside a dialog is current when the operator gets back to the list).
 * If no dialog is open the lists are painted as soon as they arrive. */
function refreshWhenClosed() {
  return refresh().then((paint) => {
    if (render.suppress === 0) return paint();
    // a dialog holds the screen: paint the loaded lists once it is gone (dismissed or replaced; the newer dialog, if
    // any, owns the screen and keeps the paint held through render.suppress — then the paint is a no-op)
    whenModalDismissed().then(() => { if (render.suppress === 0 || $('#modal').classList.contains('hidden')) paint(); });
  }).catch(() => {});
}
/** Show an action's result dialog, refresh the lists behind it and render once they are in.
 * `refresh.suppress` (a counter) is raised for the whole load so that no refresh's render (this one's or one that
 * finishes late) can pull the dialog — or a dialog opened meanwhile — off the screen. */
function withDialog(open) {
  open();
  render.suppress++;
  return refresh().catch(() => {}).finally(() => {
    // The refresh's own render was skipped (suppressed); render the loaded lists now unless another dialog's refresh
    // is still current (inside its dialog, render.suppress > 0): the open dialog stays on the screen either way.
    render.suppress--;
    render();
  });
}
function setView(view) {
  if (state.view === view) return; // re-clicking the active tab must not re-issue requests (text inputs would lose focus)
  state.view = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${view}`));
  render();
  // the view is painted above from the state already loaded; the lists the new view needs (e.g. the settlement matrix)
  // come in with the reload, whose paint is the reconcile step. A dialog that is on screen meanwhile (render.suppress > 0)
  // keeps the screen as it is.
  refresh().then((paint) => paint()).catch((e) => toast(e.message, 'error'));
}
$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (b) setView(b.dataset.view);
});
$('#refreshBtn').onclick = () => refresh().then((paint) => paint()).catch((e) => toast(e.message, 'error'));
$('#officeFilter').onchange = (e) => { if (officeScoped()) { e.target.value = String(state.me.office_id); return; } state.office = e.target.value; refresh().then((paint) => paint()).catch((e) => toast(e.message, 'error')); };
$('#currencyFilter').onchange = (e) => { state.currency = e.target.value; refresh().then((paint) => paint()).catch((e) => toast(e.message, 'error')); };
$('#logoutBtn').onclick = async () => {
  try { await post('/api/auth/logout', {}); } catch { /* ignore */ }
  // reset the session state completely: a stale must_change_password from the previous user must not lock the
  // next sign-in behind the forced password modal (the next /api/auth/login response sets the real flag)
  state.authenticated = false; state.me = null; state.mustChangePending = false;
  state.authUsers = [];
  showLogin('');
};

function render() {
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${state.view}`));
  ({ dashboard: renderDashboard, shipments: renderShipments, voucher: renderVoucher, settlement: renderSettlement,
     bank: renderBank, reports: renderReports, governance: renderGovernance, operations: renderOperations,
     containers: renderContainers }[state.view] || (() => {}))();
}
// How many dialog owners are currently suppressing paints (0 = none). Must be a number: withDialog/formModal raise it
// around a dialog's refresh and the paint gate below compares it to 0.
render.suppress = 0;

// ---------------------------------------------------------------- DASHBOARD
function renderDashboard() {
  const d = state.dashboard;
  if (!d) return;
  const tb = d.trial_balance, pl = d.profit_and_loss, bs = d.balance_sheet;
  const exp = state.cntrDetExposure || { count: 0, overdue_count: 0, due_soon_count: 0, total_exposure_usd: '0', overdue_exposure_usd: '0', within_days: 7, containers: [] };
  const cards = [
    ['Revenue (USD)', money(pl.revenue), 'Posted AR invoices & WIP release'],
    ['Gross Profit', money(pl.gross_profit), `Margin ${pct(pl.revenue ? Number(pl.gross_profit) / Number(pl.revenue) * 100 : 0)}`],
    ['Net Profit', money(pl.net_profit), 'Includes FX & overheads'],
    ['Total Assets', money(bs.assets), bs.balanced ? 'Balance sheet balanced ✓' : '⚠ Out of balance'],
    ['Open AR', money(Object.values(d.ar_aging).reduce((a, b) => a + Number(b || 0), 0)), 'Aged 0 / 30 / 60 / 90 / 120+'],
    ['Job Margin', money(d.shipment_profitability.margin_usd), 'Across all shipments'],
    ['Free-time alerts', String(exp.count), `Overdue ${exp.overdue_count} · due soon ${exp.due_soon_count} · exposure ${money(exp.total_exposure_usd)} USD`],
  ];
  $('#view-dashboard').innerHTML = `
    <div class="page-head"><div><h1>Financial Command Center</h1><p>${d.office_scope === 'office' ? `Office ${esc((state.meta.offices.find((o) => Number(o.id) === Number(state.me.office_id)) || {}).code || state.me.office_id)} ${esc((state.meta.offices.find((o) => Number(o.id) === Number(state.me.office_id)) || {}).name || '')} — data scoped to your office` : 'HQ consolidated — all offices'} · base currency USD · as of ${new Date().toLocaleDateString()}</p></div>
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
    </tbody></table></div></div>
    <div class="card" id="detExposureCard" style="margin-top:14px"><h2>Free-time expiry alerts <span class="pill ${exp.overdue_count ? 'HIGH' : (exp.count ? 'MEDIUM' : '')}">${exp.count} container(s)</span></h2>
      <p class="delta">As of ${esc(exp.as_of || '')} · free time ending within ${exp.within_days ?? 7} day(s) or already overdue · <b>${exp.overdue_count}</b> overdue (${esc(money(exp.overdue_exposure_usd))} USD) · <b>${exp.due_soon_count}</b> due soon · total estimated exposure <b>${esc(money(exp.total_exposure_usd))} USD</b> — priced on the applicable DEM/DET slabs (demurrage + detention tiers per chargeable day).</p>
      <div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Free until</th><th class="num">Days left</th><th class="num">Overdue days</th><th>Alert</th><th>Job</th><th>Branch</th><th>Country / port</th><th class="num">Est. exposure (USD)</th><th>Pricing</th></tr></thead><tbody>
        ${(exp.containers || []).slice(0, 15).map((x) => `<tr><td><b>${esc(x.container_no)}</b></td><td>${esc(x.container_type)}</td><td>${esc(String(x.status).replace(/_/g, ' '))}</td><td>${esc(x.free_until)}</td><td class="num">${x.days_left < 0 ? '—' : x.days_left}</td><td class="num">${x.overdue_days || 0}</td><td><span class="pill ${x.overdue ? 'HIGH' : 'MEDIUM'}">${esc(x.bucket.replace('_', ' '))}</span></td><td>${esc(x.job_no || '—')}</td><td>${esc(x.office_code || '—')}</td><td>${esc((x.legs || []).map((l) => `${l.country_code}/${l.port_code}`).filter((v, i, a) => a.indexOf(v) === i).join(' ') || '—')}</td><td class="num"><b>${esc(money(x.estimated_exposure_usd))}</b></td><td class="delta">${esc(x.pricing_note || (x.legs || []).map((l) => `${l.charge_type.slice(0, 3)} ${esc(l.chargeable_days)}d × tier = ${esc(money(l.amount))} ${esc(l.currency)}`).join(' · ') || '—')}</td></tr>`).join('') || '<tr><td colspan="12">No containers are overdue or approaching free-time expiry.</td></tr>'}
      </tbody></table></div>
      <p class="delta" style="margin-top:8px"><button class="btn quiet" data-go="containers">Open Containers → DEM/DET</button></p></div>
    <div class="card" id="officePerfCard" style="margin-top:14px"><h2>Office performance <span class="pill">${d.office_scope === 'office' ? 'my office' : 'all offices'}</span></h2>
      <p class="delta">Per-office P&L (USD), open AR, shipment margin and anomaly count. ${d.office_scope === 'office' ? 'Scoped users only see their own office.' : 'Click an office to filter the whole dashboard.'}</p>
      <div class="scroll"><table><thead><tr><th>Office</th><th>City</th><th>Base ccy</th><th class="num">Revenue</th><th class="num">COGS</th><th class="num">Gross profit</th><th class="num">Margin %</th><th class="num">Opex</th><th class="num">Net profit</th><th class="num">Open AR (USD)</th><th class="num">Shipments</th><th class="num">Job margin (USD)</th><th class="num">Anomalies</th></tr></thead><tbody>
        ${(d.offices || []).map((o) => `<tr data-office="${esc(String(o.office_id))}" style="${d.office_scope === 'office' ? '' : 'cursor:pointer'}"><td><b>${esc(o.office_code)}</b> ${esc(o.office_name)}</td><td>${esc(o.city || '—')}</td><td>${esc(o.base_currency)}</td><td class="num">${esc(money(o.revenue))}</td><td class="num">${esc(money(o.cogs))}</td><td class="num ${Number(o.gross_profit) < 0 ? 'neg' : 'pos'}">${esc(money(o.gross_profit))}</td><td class="num">${esc(pct(o.gross_margin_pct))}</td><td class="num">${esc(money(o.opex))}</td><td class="num ${Number(o.net_profit) < 0 ? 'neg' : 'pos'}"><b>${esc(money(o.net_profit))}</b></td><td class="num">${esc(money(o.open_ar))}</td><td class="num">${esc(String(o.shipments_count ?? 0))}</td><td class="num">${esc(money(o.shipment_margin_usd))}</td><td class="num">${o.anomalies ? `<span class="pill HIGH">${esc(String(o.anomalies))}</span>` : '0'}</td></tr>`).join('') || '<tr><td colspan="13">No offices</td></tr>'}
      </tbody></table></div></div>
    <div class="card" id="oneWayDropoffCard" style="margin-top:14px"><h2>One-way container drop-off alerts <span class="pill ${state.cntrDropOff?.overdue_count ? 'HIGH' : (state.cntrDropOff?.count ? 'MEDIUM' : '')}">${state.cntrDropOff?.count ?? 0} container(s)</span></h2>
      <p class="delta">${(() => {
        const ow = state.cntrDropOff;
        if (!ow) return 'Drop-off data not loaded yet.';
        return `As of ${esc(ow.as_of || '')} · one-way lease containers past or approaching the ${ow.allowed_days ?? 14}-day drop-off allowance to their return branch · <b>${ow.overdue_count ?? 0}</b> overdue · <b>${ow.due_soon_count ?? 0}</b> due soon${ow.at_dropoff_count ? ` · <b>${ow.at_dropoff_count}</b> at drop-off branch` : ''} — flagged in the anomaly feed as ONE_WAY_DROPOFF_OVERDUE.`;
      })()}</p>
      <div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Acquired</th><th>Drop-off due</th><th class="num">Days left</th><th class="num">Overdue days</th><th>Alert</th><th>Return branch</th><th>Current branch</th><th>Owner</th><th>Job</th></tr></thead><tbody>
        ${((state.cntrDropOff?.containers) || []).slice(0, 15).map((x) => `<tr><td><b>${esc(x.container_no)}</b></td><td>${esc(x.container_type)}</td><td>${esc(String(x.status).replace(/_/g, ' '))}</td><td>${esc(x.acquisition_date)}</td><td>${esc(x.dropoff_due_date)}</td><td class="num">${x.days_left < 0 ? '—' : x.days_left}</td><td class="num">${x.overdue_days || 0}</td><td><span class="pill ${x.bucket === 'OVERDUE' ? 'HIGH' : (x.bucket === 'DUE_SOON' ? 'MEDIUM' : '')}">${esc(String(x.bucket).replace('_', ' '))}</span></td><td>${esc(x.return_office_code || '—')}</td><td>${esc(x.current_office_code || '—')}${x.arrived_at_dropoff ? ' ✓' : ''}</td><td>${esc(x.owner_code || x.owner_partner_code || '—')}</td><td>${esc(x.job_no || '—')}</td></tr>`).join('') || '<tr><td colspan="12">No one-way containers are overdue or approaching their drop-off branch.</td></tr>'}
      </tbody></table></div>
      <p class="delta" style="margin-top:8px"><button class="btn quiet" data-go="oneway">Open Containers → one-way drop-off</button></p></div>`;
  $$('[data-go]').forEach((b) => b.onclick = () => {
    const go = b.dataset.go;
    if (go === 'containers') state.containerTab = 'det';
    if (go === 'oneway') state.containerTab = 'containers';
    setView(go === 'oneway' ? 'containers' : go);
  });
  $$('[data-job]').forEach((tr) => tr.onclick = () => { state.selectedShipment = tr.dataset.job; setView('shipments'); });
  if (d.office_scope !== 'office') $$('#officePerfCard [data-office]').forEach((tr) => tr.onclick = () => {
    state.office = state.office === tr.dataset.office ? '' : tr.dataset.office;
    $('#officeFilter').value = state.office;
    refresh().then((paint) => paint()).catch((e) => toast(e.message, 'error'));
  });
}

// ---------------------------------------------------------------- SHIPMENTS
function renderShipments() {
  if (!state.shipments.length) return;
  if (state.selectedShipment) {
    const i = state.shipments.findIndex((s) => s.job_no === state.selectedShipment);
    if (i >= 0) state.shipmentIndex = i;
    state.selectedShipment = null;
  }
  state.shipmentIndex = Math.min(state.shipmentIndex, state.shipments.length - 1);
  const list = state.shipments.map((s, i) => `
    <div class="ship-row ${i === state.shipmentIndex ? 'active' : ''}" data-i="${i}" data-job="${esc(s.job_no)}">
      <b>${esc(s.job_no)}</b> <span class="pill ${esc(s.status)}">${esc(s.status)}</span>
      <small>${esc(s.customer_name)} · ${esc(s.service_type)} · ${esc(s.office_code)} ${s.booking_blocked ? '· ⚠ CREDIT HOLD' : ''}</small>
    </div>`).join('');
  const selected = state.shipments[state.shipmentIndex];
  $('#view-shipments').innerHTML = `
    <div class="page-head"><div><h1>Operational Shipment Sheet</h1><p>Estimated → Accrued → Actual revenue & cost on one Job ID spine</p></div>
      <div class="actions"><button class="btn quiet" id="newShipment">+ New shipment</button><button class="btn quiet" id="newBooking">+ Create job</button><button class="btn" id="openShipment">Open ${esc(selected.job_no)} ↵</button></div></div>
    <div class="grid split">
      <div class="card ship-list"><h2>Jobs <span class="delta">J/K to move</span></h2><div class="scroll">${list}</div></div>
      <div id="shipment-detail" class="card"><div class="spinner"></div> Loading ${esc(selected.job_no)}…</div>
    </div>`;
  $$('.ship-row').forEach((r) => r.onclick = () => {
    state.shipmentIndex = Number(r.dataset.i);
    state.selectedShipment = r.dataset.job; // keep the picked job selected across the background refresh that follows a load
    renderShipments(); loadShipment(r.dataset.job);
  });
  $('#openShipment').onclick = () => { state.selectedShipment = selected.job_no; loadShipment(selected.id); };
  $('#newShipment').onclick = newShipmentDialog;
  $('#newBooking').onclick = () => { state.operationsTab = 'bookings'; setView('operations'); };
  loadShipment(selected.job_no);
}
async function loadShipment(idOrJob) {
  const el = $('#shipment-detail');
  if (!el) return;
  const token = (loadShipment.token = (loadShipment.token || 0) + 1);
  try {
    const d = await get(`/api/shipments/${encodeURIComponent(idOrJob)}`);
    if (token !== loadShipment.token || !el.isConnected) return; // a newer selection (or a re-render) superseded this load
    const jobContainers = d.containers || [];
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
      <div class="form-row" style="margin-bottom:12px" id="chargeForm">
        <label class="field">Charge code<select id="chCode">${state.meta.charge_codes.map((x) => `<option value="${esc(x.code)}">${esc(x.code)} — ${esc(x.description)}</option>`).join('')}</select></label>
        <label class="field">Layer<select id="chLayer"><option value="SELL">SELL</option><option value="COST">COST</option></select></label>
        <label class="field">Description<input id="chDesc" placeholder="auto from charge code" style="width:190px"></label>
        <label class="field">Qty<input id="chQty" type="number" step="any" min="0" value="1" style="width:78px"></label>
        <label class="field">Unit rate<input id="chRate" type="number" step="any" placeholder="0.00" style="width:104px"></label>
        <label class="field">Amount<input id="chAmount" type="number" step="any" placeholder="0.00" style="width:104px"></label>
        <label class="field">Currency<input id="chCcy" value="${esc(d.shipment.currency)}" readonly style="width:62px"></label>
        <label class="field">Vendor<select id="chVendor"><option value="">—</option>${state.meta.partners.filter((p) => p.partner_type !== 'CUSTOMER').map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
        <button class="btn quiet" id="btnCharge">+ Charge</button>
      </div>
      <div class="tabs"><button class="tab active" data-tab="charges">Charges (${d.charges.length})</button><button class="tab" data-tab="containers">Containers (${jobContainers.length})</button><button class="tab" data-tab="timeline">Timeline</button><button class="tab" data-tab="docs">Documents & Ledger</button></div>
      <div id="tab-body" style="margin-top:10px"></div>`;
    const showCharges = () => {
      $('#tab-body').innerHTML = `<div class="scroll"><table><thead><tr><th>Layer</th><th>Type</th><th>Code</th><th>Description</th><th class="num">Amount</th><th class="num">Base USD</th><th>Status</th></tr></thead><tbody>
        ${d.charges.map((x) => `<tr><td>${esc(x.layer)}</td><td>${esc(x.charge_type)}</td><td>${esc(x.charge_code)}</td><td>${esc(x.description)}</td><td class="num">${esc(money(x.amount))}</td><td class="num">${esc(money(x.amount_base))}</td><td><span class="pill ${esc(x.status)}">${esc(x.status)}</span></td></tr>`).join('')}
      </tbody></table></div>`;
    };
    const showContainers = () => {
      // Prefer the server-rendered list text (order + "NUMBER TYPE | SEAL | NOTE" + auto-note suppressed); fall back to a local rendering.
      const rows = [...(jobContainers || [])].sort((x, y) => Number(x.id) - Number(y.id)); // same order as the server-rendered list (id ASC)
      const listText = d.container_list?.text || rows.map((c) => `${c.container_no} ${c.container_type || ''}`.trim() + (c.seal_no ? ` | ${c.seal_no}` : '')).join('\n');
      $('#tab-body').innerHTML = `<div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Owner</th><th>Agent</th><th>Depot</th><th>Free until</th><th>Last location</th><th class="actions">Actions</th></tr></thead><tbody>
        ${rows.map((c) => `<tr><td><b>${esc(c.container_no)}</b>${c.seal_no ? ` <span class="delta">seal ${esc(c.seal_no)}</span>` : ''}</td><td>${esc(c.container_type)}</td><td><span class="pill ${esc(String(c.status).toLowerCase())}">${esc(String(c.status).replace(/_/g, ' '))}</span></td><td>${esc(c.owner_code || '—')}</td><td>${esc(c.agent_code || '—')}</td><td>${esc(c.depot_code || '—')}</td><td>${esc(c.free_until ? String(c.free_until).slice(0, 10) : '—')}</td><td>${esc(c.last_location || '—')}</td><td class="actions"><button class="btn quiet jobCntrDetach" data-no="${esc(c.container_no)}" title="Detach from this job (container stays in the master)">Detach</button></td></tr>`).join('') || '<tr><td colspan="9">No containers on this job yet — list container numbers below (one per line) and press Save list; each one is registered in the container master, owner register and movements automatically.</td></tr>'}
      </tbody></table></div>
      <div class="card" style="margin-top:12px" id="jobContainerListCard">
        <h3 style="margin:0 0 6px">Container list (${jobContainers.length})</h3>
        <p class="delta" style="margin:0 0 8px">One container per line: <b>NUMBER TYPE | SEAL | NOTE</b> (type and note optional). Saving attaches the listed containers to this Job ID, detaches ones removed from the list and re-syncs the job's container summary. The container master stays the single source of truth.</p>
        <textarea id="jobContainerListInput" rows="3" style="width:100%;font-family:monospace" placeholder="MSCU1234567 40HC | SL123456 | shipper seal&#10;TCLU7654321 40HC">${esc(listText)}</textarea>
        <div class="actions" style="margin-top:8px"><button class="btn" id="btnSaveContainerList">Save container list</button><span class="delta" id="jobContainerListMsg"></span></div>
      </div>`;
      const msg = (t, ok = true) => { const el = $('#jobContainerListMsg'); if (el) { el.textContent = t; el.style.color = ok ? '' : 'var(--red, #b00020)'; } };
      $('#btnSaveContainerList').onclick = async () => {
        try {
          const r = await post(`/api/shipments/${encodeURIComponent(d.shipment.id)}/containers`, { containers: $('#jobContainerListInput').value });
          toast(`Container list saved: ${r.count} container(s)${r.added.length ? ` · added ${r.added.join(', ')}` : ''}${r.removed.length ? ` · detached ${r.removed.join(', ')}` : ''}`);
          (await refresh())();
          await loadShipment(idOrJob);
          const tabBtn = $$('[data-tab]').find((x) => x.dataset.tab === 'containers'); if (tabBtn) tabBtn.click();
        } catch (e) { msg(`Save failed: ${e.message}`, false); toast(`Save container list failed: ${e.message}`, 'error'); }
      };
      $$('.jobCntrDetach').forEach((b) => b.onclick = async () => {
        const no = b.dataset.no;
        try {
          const r = await del(`/api/shipments/${encodeURIComponent(d.shipment.id)}/containers/${encodeURIComponent(no)}`);
          toast(`Container ${no} detached from ${r.job_no} (${r.count} left on job)`);
          (await refresh())();
          await loadShipment(idOrJob);
          const tabBtn = $$('[data-tab]').find((x) => x.dataset.tab === 'containers'); if (tabBtn) tabBtn.click();
        } catch (e) { msg(`Detach failed: ${e.message}`, false); toast(`Detach ${no} failed: ${e.message}`, 'error'); }
      });
    };
    showCharges();
    $$('[data-tab]').forEach((t) => t.onclick = () => {
      $$('[data-tab]').forEach((x) => x.classList.toggle('active', x === t));
      if (t.dataset.tab === 'charges') return showCharges();
      if (t.dataset.tab === 'containers') return showContainers();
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
    const syncChargeAmount = () => {
      const rate = $('#chRate').value;
      if (rate === '') return;
      $('#chAmount').value = (Number($('#chQty').value || 0) * Number(rate)).toFixed(2);
    };
    $('#chQty').oninput = syncChargeAmount;
    $('#chRate').oninput = syncChargeAmount;
    $('#btnCharge').onclick = () => {
      const rate = $('#chRate').value, amount = $('#chAmount').value;
      const qty = Number($('#chQty').value || 1);
      if (rate === '' && amount === '') return toast('Enter a unit rate or amount', 'error');
      if (!(qty > 0)) return toast('Qty must be greater than 0', 'error');
      const computed = rate !== '' ? qty * Number(rate) : null;
      const useAmount = amount !== '' && (computed === null || Math.abs(computed - Number(amount)) > 0.005);
      const body = {
        charge_code: $('#chCode').value,
        layer: $('#chLayer').value,
        description: $('#chDesc').value.trim() || undefined,
        vendor_id: $('#chVendor').value ? Number($('#chVendor').value) : null,
        ...(useAmount ? { amount: Number(amount) } : { qty, unit_rate: rate }),
      };
      run(`/api/shipments/${d.shipment.id}/charges`, body, 'Charge added');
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
        closeModal(); toast(`Created ${s.job_no}`); (await refresh())(); state.selectedShipment = s.job_no; loadShipment(s.job_no);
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
    try { const r = await post(`/api/advances/${b.dataset.id}/apply`, { open_item_id: Number(b.dataset.item), amount: $('#view-settlement .alloc').value }); toast(`Advance applied: ${r.voucher_no}`); (await refresh())(); }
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
    try { const r = await post('/api/settlements', collect()); toast(`${r.settlement_no} · ${r.status} · FX ${r.realized_fx_total}`); (await refresh())(); }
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
      toast(`Imported ${parsed.lines.length} lines`); (await refresh())();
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
    <div class="card"><div class="tabs">${REPORTS.filter(([k]) => !(k === 'consolidation' && officeScoped())).map(([k, l]) => `<button class="tab ${state.report === k ? 'active' : ''}" data-report="${k}">${esc(l)}</button>`).join('')}</div>
      <div class="form-row" style="margin:12px 0">
        <label class="field">From<input id="repFrom" type="date" value="${esc(state.from)}"></label>
        <label class="field">To<input id="repTo" type="date" value="${esc(state.to)}"></label>
        <label class="field">Office<select id="repOffice" ${officeScoped() ? 'disabled' : ''}>${officeScoped() ? '' : '<option value="">Consolidated</option>'}${(officeScoped() ? state.meta.offices.filter((o) => Number(o.id) === Number(state.me.office_id)) : state.meta.offices).map((o) => `<option value="${o.id}" ${String(state.office) === String(o.id) ? 'selected' : ''}>${esc(o.code)}</option>`).join('')}</select></label>
        <label class="field">Currency<select id="repCur"><option value="">All</option><option>USD</option><option>EUR</option><option>AED</option></select></label>
        <button class="btn" id="repRun">Run report</button>
      </div>
      <div id="repBody" class="scroll">${state.reportData ? reportTable(state.reportData) : '<p class="delta">Choose a report and run it.</p>'}</div>
    </div>`;
  if (state.report === 'consolidation' && officeScoped()) { state.report = 'profit-and-loss'; state.reportData = null; }
  $$('[data-report]').forEach((b) => b.onclick = () => { state.report = b.dataset.report; state.reportData = null; renderReports(); runReport(); });
  $('#repRun').onclick = () => {
    state.from = $('#repFrom').value; state.to = $('#repTo').value; state.currency = $('#repCur').value;
    if (!officeScoped()) { state.office = $('#repOffice').value; $('#officeFilter').value = state.office; }
    $('#currencyFilter').value = state.currency;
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
  const acqPending = (state.cntrAcqRegister?.containers || []).filter((c) => c.posting_status === 'PENDING_APPROVAL' || c.posting_status === 'REJECTED');
  const acqNote = acqPending.length
    ? `<div class="card" style="margin-bottom:14px" id="acqPendingCard"><h2>Acquisition vouchers awaiting approval <span class="pill MEDIUM">${acqPending.length}</span></h2><p class="delta" style="margin:0 0 8px">Purchase / exchange acquisition postings of USD 2,500 or more park here (maker-checker). Approve the voucher in the queue below to post it — the container's posting register flips to POSTED automatically.</p><div class="scroll"><table><thead><tr><th>Container</th><th>Acquired by</th><th class="num">Cost</th><th>Voucher</th><th>Posting</th></tr></thead><tbody>${acqPending.map((c) => `<tr><td><b>${esc(c.container_no)}</b></td><td>${esc(String(c.acquisition_type || '').replace('_', '-'))}</td><td class="num">${esc(money(c.acquisition_cost, c.acquisition_currency || ''))}</td><td>${c.voucher_no ? `<b>${esc(c.voucher_no)}</b>` : '—'}</td><td><span class="pill ${esc(String(c.posting_status).toLowerCase())}">${esc(String(c.posting_status).replace(/_/g, ' '))}</span></td></tr>`).join('')}</tbody></table></div></div>`
    : '';
  const wvPending = state.cntrDetWaivers?.pending || [];
  const dmgPending = state.cntrDamageApprovals?.pending || [];
  const wvNote = wvPending.length
    ? `<div class="card" style="margin-bottom:14px" id="govWaiverCard"><h2>DEM/DET waivers awaiting approval <span class="pill MEDIUM">${wvPending.length}</span></h2><p class="delta" style="margin:0 0 8px">Requested in the Containers → DEM/DET tab. Open that tab to approve or reject (a different manager / admin).</p><div class="scroll"><table><thead><tr><th>Applied no</th><th>Container</th><th>Type</th><th>Mode</th><th class="num">Requested</th><th>Reason</th><th>Requested by</th></tr></thead><tbody>${wvPending.map((w) => `<tr><td><b>${esc(w.applied_no)}</b></td><td>${esc(w.container_no)}</td><td>${esc(w.charge_type)}</td><td>${esc(w.waiver_mode || '')}</td><td class="num">${esc(money(w.waiver_requested_amount, w.currency))}</td><td>${esc(w.waiver_reason || '—')}</td><td>${esc(w.requested_by_name || '—')}</td></tr>`).join('')}</tbody></table></div></div>`
    : '';
  const dmgNote = dmgPending.length
    ? `<div class="card" style="margin-bottom:14px" id="govDamageCard"><h2>Damage repairs awaiting approval <span class="pill MEDIUM">${dmgPending.length}</span></h2><p class="delta" style="margin:0 0 8px">Repair cost / recharge at or above USD ${esc(state.cntrDamageApprovals?.threshold_usd || '1000')} (USD-equivalent) needs a manager decision before posting. Open Containers → Damage &amp; repair to approve or reject.</p><div class="scroll"><table><thead><tr><th>Record</th><th>Container</th><th>Damage</th><th class="num">Cost</th><th class="num">≈ USD</th><th>Requested by</th></tr></thead><tbody>${dmgPending.map((d) => `<tr><td><b>${esc(d.record_no)}</b></td><td>${esc(d.container_no)}</td><td>${esc(String(d.damage_type).replace(/_/g, ' '))}</td><td class="num">${esc(money(d.cost_amount, d.currency))}</td><td class="num">${esc(money(d.approval_amount_usd))}</td><td>${esc(d.approval_requested_by_name || '—')}</td></tr>`).join('')}</tbody></table></div></div>`
    : '';
  $('#view-governance').innerHTML = `
    <div class="page-head"><div><h1>Governance & Audit</h1><p>Maker-checker · immutable posted vouchers · period locks · full before/after diff</p></div></div>
    ${acqNote}
    ${wvNote}
    ${dmgNote}
    <div class="grid two">
      <div class="card"><h2>Voucher queue</h2><div class="scroll"><table><thead><tr><th>No</th><th>Type</th><th>Status</th><th class="num">Debit</th><th></th></tr></thead><tbody>${state.vouchers.slice(0, 60).map((v) => `<tr><td><a href="#" class="vlink" data-id="${v.id}">${esc(v.voucher_no)}</a></td><td>${esc(v.voucher_type)}</td><td><span class="pill ${esc(v.status)}">${esc(v.status)}</span></td><td class="num">${esc(money(v.total_debit))}</td><td class="actions">${v.status === 'PENDING_APPROVAL' ? `<button class="btn approve" data-id="${v.id}">Approve</button>` : ''}${v.status === 'POSTED' ? `<button class="btn quiet reverse" data-id="${v.id}">Reverse</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>
      <div class="card"><h2>Period control</h2><div class="form-row"><label class="field">Period<select id="period">${state.meta.fiscal_periods.map((p) => `<option value="${esc(p.period)}">${esc(p.period)} — ${esc(p.status)}</option>`).join('')}</select></label><button class="btn quiet" id="lockPeriod">Lock</button><button class="btn quiet" id="unlockPeriod">Reopen</button></div>
        <h3 style="margin-top:18px">Anomalies</h3>${state.anomalies.map((a) => `<div class="bar-row"><span class="pill ${esc(a.severity)}">${esc(a.code)}</span><span>${esc(a.message)}</span></div>`).join('') || '<p class="delta">None</p>'}
      </div>
    </div>`;
  const isAdminRole = state.me?.role === 'ADMIN';
  const roles = ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR', 'VIEWER'];
  const users = state.authUsers || [];
  const gv = $('#view-governance');
  gv.insertAdjacentHTML('beforeend', `
    <div class="grid two" style="margin-top:16px">
      <div class="card"><h2>Users &amp; roles</h2>
        <p class="delta" style="margin:0 0 10px">Signed in as <b>${esc(state.me?.username || '')}</b> (${esc(state.me?.role || '')}). ${isAdminRole ? 'Manage user IDs, roles, active status and password resets. New and reset accounts must change password on next login.' : 'Only ADMIN can create users or change roles.'}</p>
        ${isAdminRole ? `<div class="form-row" style="margin-bottom:10px"><button class="btn" id="userNew">Create user</button><button class="btn quiet" id="pwdChange">Change my password</button><button class="btn quiet" id="sessBtn">Sessions</button></div>` : `<div class="form-row" style="margin-bottom:10px"><button class="btn quiet" id="pwdChange">Change my password</button></div>`}
        <div class="scroll"><table><thead><tr><th>User ID</th><th>Name</th><th>Role</th><th>Branch</th><th>Status</th><th>Last login</th><th></th></tr></thead><tbody>
        ${users.map((u) => `<tr><td><b>${esc(u.username)}</b></td><td>${esc(u.full_name)}</td><td><span class="pill">${esc(u.role)}</span></td><td>${esc(u.office_code || '—')}</td><td>${u.active ? (u.must_change_password ? '<span class="pill hold">Must change pwd</span>' : '<span class="pill available">Active</span>') : '<span class="pill damaged">Disabled</span>'}${u.locked_until && new Date(u.locked_until) > new Date() ? ' <span class="pill hold">Locked</span>' : ''}</td><td>${esc(when(u.last_login_at))}</td><td class="actions">${isAdminRole && u.id !== state.me.id ? `<button class="btn quiet uEdit" data-id="${u.id}">Edit</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7">No users yet</td></tr>'}</tbody></table></div>
      </div>
      <div class="card"><h2>Role permissions</h2><div class="scroll"><table><thead><tr><th>Capability</th><th>Allowed roles</th></tr></thead><tbody>
        <tr><td>Read all screens &amp; reports</td><td>All signed-in users</td></tr>
        <tr><td>Create / edit operations (jobs, bookings, containers, owners, DEM/DET, damage, AI draft)</td><td>ADMIN, MANAGER, ACCOUNTANT, OPERATOR</td></tr>
        <tr><td>Post / approve / reverse vouchers, settle, lock periods, invoice DEM/DET, backfill, netting</td><td>ADMIN, MANAGER, ACCOUNTANT</td></tr>
        <tr><td>Manager overrides (credit block, margin guard), user management, tariff slabs, depots, revoke sessions</td><td>ADMIN, MANAGER (users: ADMIN only)</td></tr>
        <tr><td>Change own password</td><td>All signed-in users</td></tr>
      </tbody></table></div>
      <p class="delta" style="margin-top:10px">Sessions are opaque random tokens stored as SHA-256 hashes; the cookie is HttpOnly + SameSite=Strict. Sign-in is throttled and accounts lock after 5 bad passwords.</p></div>
    </div>`);
  $('#pwdChange').onclick = () => pwdModal(false);
  if (isAdminRole) {
    $('#sessBtn').onclick = async () => {
      try { const r = await get('/api/auth/sessions'); modal('Active sessions', `<div class="scroll"><table><thead><tr><th>User</th><th>Created</th><th>Expires</th><th>Status</th></tr></thead><tbody>${r.sessions.map((x) => `<tr><td>${esc(x.username)}</td><td>${esc(when(x.created_at))}</td><td>${esc(when(x.expires_at))}</td><td>${x.active ? '<span class="pill available">Active</span>' : '<span class="pill">Revoked</span>'}</td></tr>`).join('')}</tbody></table></div>`, [{ label: 'Close', class: 'quiet', run: closeModal }]); } catch (e) { toast(e.message, 'error'); }
    };
    $('#userNew').onclick = () => formModal('Create user', [
      { id: 'username', label: 'User ID' }, { id: 'full_name', label: 'Full name' },
      { id: 'role', label: 'Role', type: 'select', options: roles.map((r) => [r, r]) },
      { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts() },
      { id: 'password', label: 'Initial password (10+ chars, letters + digits)' },
    ], async (b) => { const r = await post('/api/auth/users', b); state.authUsers = (await get('/api/auth/users')).users; return r; }, 'Create user');
    $$('.uEdit').forEach((b) => b.onclick = () => {
      const u = users.find((x) => x.id === Number(b.dataset.id));
      formModal(`Edit user — ${u.username}`, [
        { id: 'full_name', label: 'Full name', value: u.full_name },
        { id: 'role', label: 'Role', type: 'select', options: roles.map((r) => [r, r]), value: u.role },
        { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts(), value: u.office_id ?? '' },
        { id: 'active', label: 'Active', type: 'checkbox', value: !!u.active },
        { id: 'reset_password', label: 'Reset password (blank = keep)' },
      ], async (b) => { const r = await post(`/api/auth/users/${u.id}`, b); state.authUsers = (await get('/api/auth/users')).users; return r; }, 'Save user');
    });
  }
  $$('.vlink').forEach((a) => a.onclick = async (e) => {
    e.preventDefault();
    try { const v = await get(`/api/vouchers/${a.dataset.id}`); modal(`${v.voucher_no} · ${v.status}`, `<pre>${esc(JSON.stringify(v, null, 2).slice(0, 9000))}</pre>`, [{ label: 'Close', class: 'quiet', run: closeModal }]); }
    catch (err) { toast(err.message, 'error'); }
  });
  $$('.approve').forEach((b) => b.onclick = async () => { try { const r = await post(`/api/vouchers/${b.dataset.id}/approve`, {}); toast(`Approved ${r.voucher_no || b.dataset.id}`); (await refresh())(); } catch (e) { toast(e.message, 'error'); } });
  $$('.reverse').forEach((b) => b.onclick = () => modal('Reverse voucher?', '<p>A mirror reversal voucher will be posted; the original stays immutable.</p><label class="field">Reason<input id="revReason" placeholder="Correction reason"></label>', [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Post reversal', run: async () => { try { const r = await post(`/api/vouchers/${b.dataset.id}/reverse`, { reason: $('#revReason').value }); closeModal(); toast(`Reversal ${r.voucher_no} posted`); (await refresh())(); } catch (e) { toast(e.message, 'error'); } } },
  ]));
  $('#lockPeriod').onclick = async () => { try { await post(`/api/periods/${$('#period').value}/lock`, { lock: true }); toast('Period locked'); } catch (e) { toast(e.message, 'error'); } };
  $('#unlockPeriod').onclick = async () => { try { await post(`/api/periods/${$('#period').value}/lock`, { lock: false }); toast('Period reopened'); } catch (e) { toast(e.message, 'error'); } };
}


// ---------------------------------------------------------------- OPERATIONS FORMS
const TODAY = () => new Date().toISOString().slice(0, 10);
/** Non-admin users with an office are locked to that office; admins / unscoped users can pick any office. */
const officeScoped = (me = state.me) => !!(me && me.role !== 'ADMIN' && me.office_id != null);
const officeOpts = () => {
  const list = officeScoped() ? state.meta.offices.filter((o) => Number(o.id) === Number(state.me.office_id)) : state.meta.offices;
  return list.map((o) => [o.id, `${o.code} — ${o.name}`]);
};
const myOffice = () => state.meta.offices.find((o) => Number(o.id) === Number(state.me?.office_id));
const officeField = () => {
  const scoped = officeScoped();
  const o = myOffice();
  return { id: 'office_id', label: scoped ? `Office (locked to ${o ? o.code : 'own office'})` : 'Office', type: 'select', value: scoped ? Number(state.me.office_id) : undefined,
    options: scoped ? officeOpts() : [['', '— HQ (group) —'], ...officeOpts()], disabled: scoped };
};
const customerOpts = () => state.meta.partners.filter((p) => p.partner_type === 'CUSTOMER').map((p) => [p.id, `${p.code} — ${p.name}`]);
const vendorOpts = () => state.meta.partners.filter((p) => p.partner_type !== 'CUSTOMER').map((p) => [p.id, `${p.code} — ${p.name}`]);
const agentOpts = () => state.meta.partners.filter((p) => p.is_dual_role).map((p) => [p.id, `${p.code} — ${p.name}`]);
const shipmentOpts = () => state.shipments.map((x) => [x.id, `${x.job_no} · ${x.customer_name}`]);
const accountOpts = () => state.meta.chart_of_accounts.map((a) => [a.account_code, `${a.account_code} — ${a.name}`]);
const chargeOpts = () => state.meta.charge_codes.map((c) => [c.code, `${c.code} — ${c.description}`]);
const ccyOpts = () => [['USD', 'USD'], ['AED', 'AED'], ['EUR', 'EUR']];
const opCard = (id, title, desc, label) => `<div class="card op-card"><h3>${esc(title)}</h3><p>${esc(desc)}</p><button class="btn" id="${id}">${esc(label)}</button></div>`;

const JOB_MODES = [
  ['SEA', 'SEA — ocean FCL / LCL'], ['AIR', 'AIR — air freight'], ['LOGISTICS', 'LOGISTICS — road haulage'],
  ['WM', 'WM — warehouse'], ['CUSTOMS', 'CUSTOMS — clearance'],
];
const JOB_FREIGHT_LABEL = { SEA: 'ocean freight', AIR: 'air freight', LOGISTICS: 'road haulage', WM: 'warehouse handling', CUSTOMS: 'clearance' };

/** Fields for one job mode. The mode selector re-renders this set dynamically. */
function jobModeFields(mode, direction) {
  const fixed = (code, label) => ({ id: 'service_type', label: 'Service', type: 'select', options: [[code, label]] });
  const fields = [
    { id: 'customer_id', label: 'Customer', type: 'select', options: customerOpts() },
    { id: 'office_id', label: 'Office', type: 'select', options: officeOpts() },
    { id: 'direction', label: 'Flow', type: 'select', options: [['EXPORT', 'Export / outbound'], ['IMPORT', 'Import / inbound']], value: direction },
    { id: 'shipper', label: 'Shipper' },
    { id: 'consignee', label: 'Consignee' },
    { id: 'notify_party', label: 'Notify party' },
    { id: 'carrier_id', label: mode === 'AIR' ? 'Airline' : mode === 'CUSTOMS' ? 'Customs broker' : 'Carrier / line', type: 'select', options: [['', '— none —'], ...vendorOpts()] },
  ];
  if (mode === 'SEA') fields.push(
    { id: 'service_type', label: 'Service', type: 'select', options: [['OCEAN_FCL', 'FCL'], ['OCEAN_LCL', 'LCL']] },
    { id: 'vessel_flight', label: 'Vessel' }, { id: 'voyage', label: 'Voyage' },
    { id: 'mbl_no', label: 'MBL no' }, { id: 'hbl_no', label: 'HBL no' },
    { id: 'container_no', label: 'Container no(s) — one per line or comma separated', type: 'textarea', placeholder: 'MSCU1234567, TCLU7654321' },
    { id: 'container_type', label: 'Default container type', type: 'select', options: [['', '— none —'], ['20GP', '20GP'], ['40GP', '40GP'], ['40HC', '40HC'], ['45HC', '45HC'], ['20RF', '20RF'], ['40RF', '40RF'], ['LCL', 'LCL'], ['OTHER', 'OTHER']] },
    { id: 'packages', label: 'Packages', type: 'number', value: 0 },
    { id: 'gross_weight', label: 'Gross weight (kg)', type: 'number', value: 0 },
    { id: 'volume_cbm', label: 'Volume (CBM)', type: 'number', value: 0 }
  );
  if (mode === 'AIR') fields.push(
    fixed('AIR', 'Air freight'),
    { id: 'vessel_flight', label: 'Flight no' },
    { id: 'mbl_no', label: 'MAWB no' }, { id: 'hbl_no', label: 'HAWB no' }, { id: 'awb_no', label: 'AWB no' },
    { id: 'packages', label: 'Packages', type: 'number', value: 0 },
    { id: 'gross_weight', label: 'Gross weight (kg)', type: 'number', value: 0 },
    { id: 'chargeable_weight', label: 'Chargeable weight (kg)', type: 'number', value: 0 }
  );
  if (mode === 'LOGISTICS') fields.push(
    fixed('ROAD', 'Road haulage'),
    { id: 'vessel_flight', label: 'Vehicle / driver' },
    { id: 'pickup_place', label: 'Pickup location' }, { id: 'delivery_place', label: 'Delivery location' },
    { id: 'packages', label: 'Packages', type: 'number', value: 0 },
    { id: 'gross_weight', label: 'Gross weight (kg)', type: 'number', value: 0 },
    { id: 'volume_cbm', label: 'Volume (CBM)', type: 'number', value: 0 }
  );
  if (mode === 'WM') fields.push(
    fixed('WAREHOUSE', 'Warehouse'),
    { id: 'warehouse', label: 'Warehouse', value: 'JEBEL_ALI_CFS' },
    { id: 'received_at', label: 'Received date', type: 'date', value: TODAY() },
    { id: 'free_days', label: 'Free days', type: 'number', value: 7 },
    { id: 'packages', label: 'Pallets', type: 'number', value: 0 },
    { id: 'volume_cbm', label: 'Volume (CBM)', type: 'number', value: 0 }
  );
  if (mode === 'CUSTOMS') fields.push(
    fixed('CUSTOMS', 'Customs clearance'),
    { id: 'mbl_no', label: 'Declaration / entry no' },
    { id: 'vessel_flight', label: 'Vessel / flight' },
    { id: 'eta', label: 'Clearance date', type: 'date' },
    { id: 'packages', label: 'Packages', type: 'number', value: 0 },
    { id: 'gross_weight', label: 'Gross weight (kg)', type: 'number', value: 0 }
  );
  const freight = JOB_FREIGHT_LABEL[mode] || 'freight';
  fields.push(
    { id: 'pol', label: direction === 'EXPORT' ? 'Loading point / origin (POL)' : 'Foreign origin (POL)' },
    { id: 'pod', label: direction === 'EXPORT' ? 'Destination (POD)' : 'Local destination (POD)' },
    { id: 'cargo_desc', label: 'Cargo description' },
    { id: 'incoterm', label: 'Incoterm', type: 'select', options: [['', '— none —'], ['EXW', 'EXW'], ['FCA', 'FCA'], ['FOB', 'FOB'], ['CIF', 'CIF'], ['DAP', 'DAP'], ['DDP', 'DDP']] },
    { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
    { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
    { id: 'est_sell_freight', label: `Est. sell ${freight}`, type: 'number', value: 0 },
    { id: 'est_buy_freight', label: `Est. buy ${freight}`, type: 'number', value: 0 },
    { id: 'est_sell_local', label: 'Est. sell local charges', type: 'number', value: 0 },
    { id: 'est_buy_local', label: 'Est. buy local charges', type: 'number', value: 0 },
    { id: 'booking_date', label: 'Job date', type: 'date', value: TODAY() },
    { id: 'override', label: 'Manager credit override', type: 'checkbox' },
    { id: 'notes', label: 'Notes', type: 'textarea' }
  );
  return fields;
}

/** One job-creation form: job mode drives the fields and the job prefix. */
function jobModeForm() {
  let rcTimer;
  let lastMode = null; // mode whose field set is currently in the DOM (its DOM values are read before a re-render)
  // direction switches the POL/POD labels + the "freight" label: re-render keeping what the user typed
  state.jobModeDraft = {};
  state.jobRatePrefillValues = {};
  const wire = (prevMode) => {
    const mode = $('#jobMode').value;
    // carry over everything the user already typed; fields absent from the previous mode keep their value from
    // the previous field set's defaults (e.g. direction is not part of the AIR field set's DOM)
    if (prevMode) for (const f of jobModeFields(prevMode, 'EXPORT')) if (state.jobModeDraft[f.id] === undefined && f.value !== undefined) state.jobModeDraft[f.id] = f.value;
    for (const el of $$('#jobModeFields [id^="f_"]')) if (el.value !== '' || el.type !== 'checkbox') state.jobModeDraft[el.id.slice(2)] = el.type === 'checkbox' ? el.checked : el.value;
    const direction = state.jobModeDraft.direction || 'EXPORT';
    lastMode = mode;
    $('#jobModeFields').innerHTML = formFieldsHtml(jobModeFields(mode, direction).map((f) => {
      if (!state.jobModeDraft || state.jobModeDraft[f.id] === undefined) return f;
      const v = state.jobModeDraft[f.id];
      if (f.type === 'select' && !(f.options || []).some(([ov]) => String(ov) === String(v))) return f;
      return { ...f, value: v };
    }));
    const trigger = () => { clearTimeout(rcTimer); rcTimer = setTimeout(() => { const modeEl = $('#jobMode'); if (modeEl) jobRateCardPreview(modeEl.value, $('#f_direction')?.value || 'EXPORT'); }, 180); }; // the dialog may be closed when the timer fires
    for (const id of ['direction', 'service_type', 'carrier_id', 'pol', 'pod', 'container_type', 'container_no', 'gross_weight', 'volume_cbm', 'chargeable_weight', 'currency', 'fx_rate', 'booking_date']) {
      const el = $(`#f_${id}`); if (el) { el.onchange = trigger; el.oninput = trigger; }
    }
    trigger();
  };
  modal('Create job — choose job mode',
    `<div class="form-row"><label class="field">Job mode<select id="jobMode">${JOB_MODES.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></label></div>
     <div id="jobModeFields" style="margin-top:12px"></div>
     <div id="jobRateCardBox" class="card" style="margin-top:12px"></div>`, [
    { label: 'Cancel', class: 'quiet', run: () => { state.jobModeDraft = null; closeModal(); } },
    { label: 'Create job', run: async () => {
      const mode = $('#jobMode').value;
      const body = collectFormFields(jobModeFields(mode, $('#f_direction')?.value || 'EXPORT'));
      if (!body) return;
      const dialogSeq = modal.seq; // the choose-mode dialog this click belongs to
      const direction = body.direction || 'EXPORT';
      delete body.direction;
      // estimate inputs still holding the rate-card preview amount are not manual overrides: send them as 0 so the
      // server prices the matching cards (manual entries typed by the user stay > 0 and are posted as MANUAL lines)
      const pv = state.jobRatePrefillValues || {};
      for (const k of Object.keys(pv)) if (String(Number(body[k] || 0)) === String(Number(pv[k] || 0))) body[k] = 0;
      try {
        const r = await post('/api/bookings/freight', { ...body, mode, direction });
        if (modal.seq !== dialogSeq) { refreshAndPaint().catch(() => {}); return; } // the dialog was closed / replaced meanwhile: just sync the lists
        state.jobModeDraft = null;
        closeModal(); withDialog(() => resultModal(`Create ${mode} job — result`, r));
      } catch (e) { if (modal.seq === dialogSeq) toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 180) : ''}`, 'error'); }
    } },
  ]);
  $('#jobMode').onchange = () => wire(lastMode);
  wire(null);
}

// ---------------------------------------------------------------- RATE CARDS & TARIFF AGREEMENTS
const RATE_CARD_BASES = [['UNIT', 'UNIT — per container / per shipment / per kg (air)'], ['W_M', 'W/M — per CBM (LCL)'], ['KG', 'KG — per chargeable kg'], ['BL', 'BL — per bill of lading']];
const RATE_CARD_SERVICES = {
  SEA: [['OCEAN_FCL', 'FCL — ocean full container'], ['OCEAN_LCL', 'LCL — ocean consolidation']],
  AIR: [['AIR', 'AIR — air freight']],
  LOGISTICS: [['ROAD', 'ROAD — road haulage']],
  WM: [['WAREHOUSE', 'WAREHOUSE — warehouse handling']],
  CUSTOMS: [['CUSTOMS', 'CUSTOMS — clearance']],
};
/** Fields of the rate card form for one job mode (mode switches the service list). */
function rateCardFields(mode) {
  return [
    officeField(),
    { id: 'service_type', label: 'Service', type: 'select', options: RATE_CARD_SERVICES[mode] || RATE_CARD_SERVICES.SEA },
    { id: 'layer', label: 'Layer', type: 'select', options: [['SELL', 'SELL — what we charge the customer'], ['COST', 'COST — what the carrier / agent charges us']] },
    { id: 'partner_id', label: 'Carrier / agent (blank = generic market card)', type: 'select', options: [['', '— generic (any partner) —'], ...vendorOpts()] },
    { id: 'charge_code', label: 'Charge code', type: 'select', options: chargeOpts() },
    { id: 'direction', label: 'Direction', type: 'select', options: [['ANY', 'ANY'], ['EXPORT', 'EXPORT'], ['IMPORT', 'IMPORT']] },
    { id: 'pol', label: 'POL / origin (blank = any)', placeholder: 'Jebel Ali' },
    { id: 'pod', label: 'POD / destination (blank = any)', placeholder: 'Rotterdam' },
    { id: 'container_type', label: 'Container type (blank = any)', type: 'select', options: [['', '— any —'], ['20GP', '20GP'], ['40GP', '40GP'], ['40HC', '40HC'], ['45HC', '45HC'], ['20RF', '20RF'], ['40RF', '40RF'], ['LCL', 'LCL'], ['OTHER', 'OTHER']] },
    { id: 'pricing_basis', label: 'Pricing basis', type: 'select', options: RATE_CARD_BASES },
    { id: 'qty', label: 'Price covers N units (weight basis only; UNIT = 1)', type: 'number', value: 1 },
    { id: 'unit_rate', label: 'Unit rate', type: 'number', value: 0 },
    { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
    { id: 'min_charge', label: 'Minimum charge (0 = none)', type: 'number', value: 0 },
    { id: 'valid_from', label: 'Valid from', type: 'date', value: TODAY() },
    { id: 'valid_to', label: 'Valid to (blank = open-ended)', type: 'date' },
    { id: 'title', label: 'Title (blank = auto)' },
    { id: 'description', label: 'Description (blank = charge code description)' },
    { id: 'notes', label: 'Notes', type: 'textarea' },
  ];
}

function rateCardForm() {
  const renderFields = (mode) => { $('#rateCardFields').innerHTML = formFieldsHtml(rateCardFields(mode)); };
  modal('New rate card — buy / sell tariff',
    `<div class="form-row"><label class="field">Mode<select id="rcMode">${JOB_MODES.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></label></div>
     <div id="rateCardFields" style="margin-top:12px"></div>`, [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Save rate card', run: async () => {
      const mode = $('#rcMode').value;
      const body = collectFormFields(rateCardFields(mode));
      if (!body) return;
      if (body.pricing_basis === 'UNIT') body.qty = 1;
      if (body.valid_to === '') body.valid_to = null;
      if (body.partner_id === '') body.partner_id = null;
      body.office_id = body.office_id === '' || body.office_id == null ? null : Number(body.office_id);
      const dialogSeq = modal.seq; // the rate-card dialog this click belongs to
      try {
        const r = await post('/api/rate-cards', { ...body, mode });
        if (modal.seq !== dialogSeq) { refreshAndPaint().catch(() => {}); return; } // closed / replaced meanwhile: just sync the lists
        closeModal(); withDialog(() => resultModal(`Rate card ${r.card_no}`, r));
      } catch (e) { if (modal.seq === dialogSeq) toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 180) : ''}`, 'error'); }
    } },
  ]);
  $('#rcMode').onchange = (e) => renderFields(e.target.value);
  renderFields('SEA');
}

/** Rate-card prefill on the Create Job form: live preview of matched cards and the four estimate buckets. */
async function jobRateCardPreview(mode, direction) {
  const box = $('#jobRateCardBox');
  if (!box) return;
  // the dialog this preview belongs to (a debounce timer may fire after the job dialog was closed or replaced; modal.seq tells the dialogs apart)
  const dialogSeq = modal.seq;
  const num = (id) => Number($(`#f_${id}`)?.value || 0) || 0;
  const cnos = ($('#f_container_no')?.value || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const payload = {
    mode, service_type: $('#f_service_type')?.value || undefined,
    direction, carrier_id: $('#f_carrier_id')?.value || null,
    pol: $('#f_pol')?.value || null, pod: $('#f_pod')?.value || null,
    container_type: $('#f_container_type')?.value || null,
    containers: cnos.length || num('container_count'),
    chargeable_weight: num('chargeable_weight'), gross_weight: num('gross_weight'), volume_cbm: num('volume_cbm'),
    currency: $('#f_currency')?.value || 'USD', fx_rate: $('#f_fx_rate')?.value || '1',
    booking_date: $('#f_booking_date')?.value || TODAY(),
  };
  if (payload.carrier_id === '') payload.carrier_id = null;
  box.innerHTML = '<span style="color:var(--muted)">Matching rate cards…</span>';
  try {
    const r = await post('/api/rate-cards/preview', payload);
    if (modal.seq !== dialogSeq || !box.isConnected) return; // the job dialog was closed / replaced meanwhile: never write into another dialog's box
    state.jobRatePreview = r;
    const est = r.estimates || {};
    const fill = (id, v) => { const el = $(`#f_${id}`); if (el && document.activeElement !== el) el.value = String(Number(v || 0)); };
    const manual = (id) => Number($(`#f_${id}`)?.value || 0) > 0;
    for (const k of Object.keys(est)) if (!manual(k)) fill(k, est[k]);
    // the amounts written into the inputs are previews of the cards — on submit they are NOT sent as manual
    // estimates (manual estimates would post MANUAL lines and block the card); the server prices the same
    // cards again at booking time. Typing a different number in an estimate input makes it a real manual override.
    state.jobRatePrefillValues = {};
    for (const k of Object.keys(est)) state.jobRatePrefillValues[k] = String(Number(est[k] || 0));
    const lines = r.lines.length ? `<table><thead><tr><th>Bucket</th><th>Card</th><th>Charge</th><th>Basis</th><th class="num">Qty</th><th class="num">Unit rate</th><th class="num">Amount (job ccy)</th></tr></thead><tbody>${r.lines.map((l) => `<tr><td>${esc(l.bucket)}</td><td>${esc(l.card_no)}${l.partner_name ? ` · ${esc(l.partner_name)}` : ''}</td><td><b>${esc(l.charge_code)}</b> ${esc(l.description || '')}${l.min_charge_applied ? ' <span class="pill WIP">min charge</span>' : ''}</td><td>${esc(l.pricing_basis)}</td><td class="num">${esc(Number(l.qty))}</td><td class="num">${esc(money(l.unit_rate, l.currency))}</td><td class="num">${l.fx_missing ? '<span class="pill HIGH">FX missing</span>' : esc(money(l.amount))}</td></tr>`).join('')}</tbody></table>` : '<p style="margin:4px 0;font-size:11px;color:var(--muted)">No rate card matches this lane / date — type the estimates manually.</p>';
    box.innerHTML = `<h3 style="margin:0 0 6px;font-size:12px">Rate cards — ${r.lines.length} matched line(s), prefilling empty estimates (manual values win)</h3>${lines}${r.warnings.length ? `<p style="margin:6px 0 0;font-size:11px;color:var(--danger)">${r.warnings.map(esc).join('<br>')}</p>` : ''}`;
  } catch (e) { box.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
}

// ---------------------------------------------------------------- LCL CONSOLIDATION / CO-LOAD
async function consolNewForm() {
  formModal('New LCL consolidation', [
    { id: 'title', label: 'Title (e.g. JEA-SIN week 20)' },
    officeField(),
    { id: 'carrier_id', label: 'Carrier / co-loader', type: 'select', options: [['', '— none —'], ...agentOpts(), ...state.meta.partners.filter((p) => p.partner_type !== 'CUSTOMER' && !p.is_dual_role).map((p) => [p.id, `${p.code} — ${p.name}`])] },
    { id: 'container_type', label: 'Container type', type: 'select', options: [['40HC', '40HC'], ['40GP', '40GP'], ['20GP', '20GP'], ['45HC', '45HC'], ['OTHER', 'OTHER']] },
    { id: 'capacity_cbm', label: 'Capacity CBM (0 = unlimited)', type: 'number', value: 60 },
    { id: 'max_weight_kg', label: 'Max weight kg (0 = unlimited)', type: 'number', value: 0 },
    { id: 'vessel_flight', label: 'Vessel / flight' },
    { id: 'voyage', label: 'Voyage' },
    { id: 'mbl_no', label: 'Master BL (MBL)' },
    { id: 'pol', label: 'Port of loading' },
    { id: 'pod', label: 'Port of discharge' },
    { id: 'etd', label: 'ETD', type: 'date' },
    { id: 'eta', label: 'ETA', type: 'date' },
    { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
    { id: 'fx_rate', label: 'FX rate (to USD)', type: 'number', value: 1 },
    { id: 'notes', label: 'Notes', type: 'textarea' },
  ], async (b) => {
    if (b.carrier_id === '') b.carrier_id = null;
    b.office_id = b.office_id === '' || b.office_id == null ? null : Number(b.office_id);
    for (const k of ['etd', 'eta']) if (!b[k]) delete b[k];
    const r = await post('/api/consolidations', b);
    // the generic "result" modal follows; when the operator closes it (only then) land on the new consolidation
    return r;
  }, 'Create consolidation', async (dismissed, r) => { await dismissed; consolDetailModal(r.id); });
}

let consolViewToken = 0; // monotonic: only the newest detail/reload render may paint (older in-flight fetches are dropped)
// `afterDismiss(seq)`: the re-opening only happens when the dialog that is closing is still the one that opened this
// view chain (the generic form follows up with whenModalDismissed()); pass null to re-open unconditionally.
const consolReload = (id, afterDismiss) => { refreshWhenClosed(); consolDetailModal(id, afterDismiss); };
async function consolDetailModal(id, afterDismiss) {
  const token = ++consolViewToken;
  try {
    const c = await get(`/api/consolidations/${id}`);
    if (token !== consolViewToken) return; // a newer open/reload superseded this render
    if (afterDismiss != null && modal.seq !== afterDismiss) return; // the dialog that asked for this view was closed or replaced meanwhile
    const isOpen = c.status === 'OPEN';
    const caps = `${Number(c.capacity_cbm) > 0 ? c.capacity_cbm + ' CBM' : 'no CBM cap'}${Number(c.max_weight_kg) > 0 ? ' / ' + c.max_weight_kg + ' kg' : ''}`;
    const util = c.totals.utilization_cbm_pct != null ? `${c.totals.utilization_cbm_pct}% used · ${c.totals.capacity_left_cbm} CBM left` : 'no capacity cap';
    const houses = c.houses.map((h) => `<tr>
        <td><b>${esc(h.job_no)}</b>${h.hbl_no ? ` <span class="pill">${esc(h.hbl_no)}</span>` : ''}<div style="font-size:10px;color:var(--muted)">${esc(h.customer_name || '')} · ${esc(h.shipment_status)}</div></td>
        <td class="num">${esc(Number(h.volume_cbm).toFixed(2))}</td><td class="num">${esc(Number(h.gross_weight).toFixed(0))}</td><td class="num"><b>${esc(Number(h.wm).toFixed(2))}</b></td><td class="num">${esc(Number(h.share_pct).toFixed(2))}%</td>
        <td>${esc(h.cargo_desc || '—')}</td>
        <td class="actions">${isOpen ? `<button class="btn quiet cEditHouse" data-sid="${h.shipment_id}">Edit</button><button class="btn quiet cRemoveHouse" data-sid="${h.shipment_id}">Remove</button>` : '—'}</td></tr>`).join('');
    const costs = c.costs.map((a) => `<tr>
        <td><b>${esc(a.charge_code)}</b> <span class="pill ${esc(a.layer)}">${esc(a.layer)}</span><div style="font-size:10px;color:var(--muted)">${esc(a.description || '')}${a.vendor_name ? ` · ${esc(a.vendor_name)}` : ''}</div></td>
        <td class="num">${esc(money(a.total_amount, a.currency))}</td><td>${esc(a.basis)}</td><td>${esc(a.source_ref ? (String(a.source_ref).startsWith('CONSOL_MASTER') ? 'master job' : 'manual') : '')}</td>
        <td><span class="pill ${esc(a.status)}">${esc(a.status)}</span></td>
        <td>${a.lines.map((l) => `${esc(l.job_no)} <span class="num">${esc(money(l.amount))}</span> <span style="color:var(--muted)">(${esc(Number(l.share_pct).toFixed(1))}%)</span>`).join('<br>')}</td>
        <td class="actions">${isOpen && a.status === 'ALLOCATED' ? `<button class="btn quiet cDelAlloc" data-id="${a.id}">Delete</button>` : '—'}</td></tr>`).join('');
    const masterRows = c.master ? c.master.charges.map((x) => `<tr><td><span class="pill ${esc(x.layer)}">${esc(x.layer)}</span></td><td><b>${esc(x.charge_code)}</b> ${esc(x.description || '')}</td><td><span class="pill ${esc(x.status)}">${esc(x.status)}</span></td><td class="num">${esc(money(x.amount, c.currency))}</td></tr>`).join('') : '';
    $('#modal-card').classList.add('modal-wide');
    modal(`${c.consol_no} — ${c.title || 'LCL consolidation'}`,
      `<div class="grid cards" style="grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:10px">
        <div class="card"><div class="metric-label">Status</div><div><span class="pill ${esc(c.status)}">${esc(c.status)}</span></div></div>
        <div class="card"><div class="metric-label">Container</div><div><b>${esc(c.container_type)}</b> · ${esc(caps)}</div></div>
        <div class="card"><div class="metric-label">Loaded</div><div><b>${esc(Number(c.totals.volume_cbm).toFixed(2))}</b> CBM · ${esc(Number(c.totals.gross_weight).toFixed(0))} kg · <b>${esc(Number(c.totals.wm).toFixed(2))}</b> W/M</div><div style="font-size:10px;color:var(--muted)">${esc(util)}</div></div>
        <div class="card"><div class="metric-label">Cost allocated / posted</div><div><b>${esc(money(c.totals.allocated_cost, c.currency))}</b> / ${esc(money(c.totals.posted_cost, c.currency))}</div></div>
      </div>
      <p style="margin:0 0 8px;font-size:12px">${esc(c.carrier_name || 'no carrier')} · MBL <b>${esc(c.mbl_no || '—')}</b> · ${esc(c.vessel_flight || '')} ${esc(c.voyage || '')} · ${esc(c.pol || '?')} → ${esc(c.pod || '?')} · ETD ${esc(c.etd || '—')}${c.master_job_no ? ` · master job <b>${esc(c.master_job_no)}</b>` : ''}</p>
      <div class="actions" style="flex-wrap:wrap;gap:6px;margin-bottom:10px">
        ${isOpen ? `<button class="btn" id="cAddHouse">Add house job</button><button class="btn quiet" id="cMasterJob" ${c.master_job_no || !c.house_count ? 'disabled' : ''}>Create master job</button><button class="btn quiet" id="cAllocMaster" ${c.master_job_no ? '' : 'disabled'}>Allocate master COST lines</button><button class="btn quiet" id="cAllocManual" ${c.house_count ? '' : 'disabled'}>Manual allocation</button><button class="btn quiet" id="cPost">Post allocations</button><button class="btn quiet" id="cReverse">Reverse posted</button><button class="btn" id="cClose">Close &amp; accrue</button><button class="btn quiet" id="cCancel">Cancel consol</button>` : ''}
      </div>
      <h3 style="margin:8px 0 4px;font-size:12px">House jobs (${c.house_count}) — W/M share ${c.house_count ? c.houses.map((h) => Number(h.share_pct).toFixed(1) + '%').join(' / ') : '—'}</h3>
      <div class="scroll"><table><thead><tr><th>Job / HBL</th><th class="num">CBM</th><th class="num">Kg</th><th class="num">W/M</th><th class="num">Share</th><th>Cargo</th><th></th></tr></thead><tbody>${houses || '<tr><td colspan="7">No house jobs yet — add OCEAN_LCL jobs</td></tr>'}</tbody></table></div>
      ${c.master ? `<h3 style="margin:12px 0 4px;font-size:12px">Master job ${esc(c.master.job_no)} charges (carrier-side)</h3><div class="scroll"><table><thead><tr><th>Layer</th><th>Charge</th><th>Status</th><th class="num">Amount (${esc(c.currency)})</th></tr></thead><tbody>${masterRows || '<tr><td colspan="4">No live charges on the master job yet</td></tr>'}</tbody></table></div>` : ''}
      <h3 style="margin:12px 0 4px;font-size:12px">Cost allocations (${c.costs.length})</h3>
      <div class="scroll"><table><thead><tr><th>Charge</th><th class="num">Total</th><th>Basis</th><th>Source</th><th>Status</th><th>Split by house</th><th></th></tr></thead><tbody>${costs || '<tr><td colspan="7">No allocations — click “Allocate master COST lines” or “Manual allocation”</td></tr>'}</tbody></table></div>`,
      [{ label: 'Close', class: 'quiet', run: () => { $('#modal-card').classList.remove('modal-wide'); closeModal(); } }]);
    $('#modal-card h2').dataset.consolId = String(c.id); // lets handlers behind this dialog reload it
    $('#modal-card').classList.add('modal-wide');
    const fail = (e) => toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 160) : ''}`, 'error');
    const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
    const detailSeq = modal.seq; // the token of THIS detail dialog: anything it opens is only shown while it is still the newest dialog
    let confirmSeq = null; // token of the "Close <consol>?" confirmation opened from here (the cancel action reloads under it)
    // A dialog this detail view opened may only replace THIS detail dialog: if the operator closed it or another dialog
    // took over while the request / re-open was in flight, the late dialog is dropped (and the error reported as a toast).
    const showIfOwner = (open) => { if (modal.seq === detailSeq) open(); else if ($('#modal').classList.contains('hidden')) toast('Dialog closed — nothing changed'); };
    on('#cAddHouse', async () => {
      try {
        const d = await get('/api/consolidations/house-candidates?limit=200');
        const opts = (d.candidates || []).map((x) => [x.id, `${x.job_no} · ${x.customer_name || ''} · ${Number(x.volume_cbm || 0).toFixed(2)} CBM / ${Number(x.gross_weight || 0).toFixed(0)} kg`]);
        if (!opts.length) { toast('No OCEAN_LCL jobs available — create an SEA LCL job first', 'error'); return; }
        showIfOwner(() => formModal('Add house job to ' + c.consol_no, [
          { id: 'shipment_id', label: 'OCEAN_LCL job', type: 'select', options: opts },
          { id: 'hbl_no', label: 'House BL (blank = job default)' },
          { id: 'volume_cbm', label: 'CBM (blank = job default)', type: 'number' },
          { id: 'gross_weight', label: 'Gross weight kg (blank = job default)', type: 'number' },
          { id: 'packages', label: 'Packages (blank = job default)', type: 'number' },
          { id: 'cargo_desc', label: 'Cargo description' },
          { id: 'notes', label: 'Notes' },
        ], async (b) => { const r = await post(`/api/consolidations/${id}/houses`, b); refreshWhenClosed(); return r; }, 'Add house', (dismissed) => consolDetailModal(id, dismissed)));
      } catch (e) {
        if (modal.seq === detailSeq) closeModal(); // the candidates failed: drop the detail so the error toast is visible
        fail(e);
      }
    });
    $$('.cEditHouse').forEach((b) => b.onclick = () => {
      const h = c.houses.find((x) => String(x.shipment_id) === b.dataset.sid);
      formModal('Edit house ' + h.job_no, [
        { id: 'volume_cbm', label: 'CBM', type: 'number', value: Number(h.volume_cbm) },
        { id: 'gross_weight', label: 'Gross weight kg', type: 'number', value: Number(h.gross_weight) },
        { id: 'packages', label: 'Packages', type: 'number', value: h.packages },
        { id: 'hbl_no', label: 'House BL', value: h.hbl_no || '' },
        { id: 'cargo_desc', label: 'Cargo description', value: h.cargo_desc || '' },
        { id: 'notes', label: 'Notes', value: h.notes || '' },
      ], async (body) => { const r = await post(`/api/consolidations/${id}/houses/${h.shipment_id}`, body); refreshWhenClosed(); return r; }, 'Save house', (dismissed) => consolDetailModal(id, dismissed));
    });
    $$('.cRemoveHouse').forEach((b) => b.onclick = async () => {
      try { const r = await del(`/api/consolidations/${id}/houses/${b.dataset.sid}`); toast(`Removed ${r.removed} from ${r.consol_no}`); consolReload(id, detailSeq); } catch (e) { fail(e); }
    });
    $$('.cDelAlloc').forEach((b) => b.onclick = async () => {
      try { await del(`/api/consolidations/${id}/allocations/${b.dataset.id}`); toast('Allocation deleted'); consolReload(id, detailSeq); } catch (e) { fail(e); }
    });
    on('#cMasterJob', async () => {
      try { const r = await post(`/api/consolidations/${id}/master-job`, {}); toast(`Master job ${r.master_job_no} created`); consolReload(id, detailSeq); } catch (e) { fail(e); }
    });
    on('#cAllocMaster', async () => {
      try {
        const r = await post(`/api/consolidations/${id}/allocate-from-master`, { basis: 'W_M' });
        toast(`${r.allocated.length} master cost line(s) allocated, ${r.skipped.length} skipped`); consolReload(id, detailSeq);
      } catch (e) { fail(e); }
    });
    on('#cAllocManual', () => {
      formModal('Manual cost allocation — ' + c.consol_no, [
        { id: 'charge_code', label: 'Charge code', type: 'select', options: chargeOpts() },
        { id: 'layer', label: 'Layer', type: 'select', options: [['COST', 'COST (cost to houses)'], ['SELL', 'SELL']] },
        { id: 'description', label: 'Description' },
        { id: 'total_amount', label: `Total amount (${c.currency})`, type: 'number' },
        { id: 'basis', label: 'Allocation basis', type: 'select', options: [['W_M', 'W/M = max(CBM, tonnes)'], ['CBM', 'CBM'], ['KG', 'KG'], ['EQUAL', 'EQUAL per house']] },
        { id: 'vendor_id', label: 'Vendor', type: 'select', options: [['', '— none —'], ...vendorOpts()] },
        { id: 'dry_run', label: 'Dry run (preview only)', type: 'checkbox' },
      ], async (b) => {
        if (b.vendor_id === '') b.vendor_id = null;
        const r = await post(`/api/consolidations/${id}/allocate`, b);
        if (!r.dry_run) refreshWhenClosed();
        return r;
      }, 'Allocate', (dismissed) => consolDetailModal(id, dismissed));
    });
    on('#cPost', async () => {
      try {
        const r = await postApi(`/api/consolidations/${id}/post`, {}).catch((e) => { throw e.api_error; });
        if (r.failed_count) { toast(`${r.posted_count} allocation(s) posted, ${r.failed_count} NOT posted — ${r.failed[0]?.error || ''}`.slice(0, 400), 'error'); }
        else toast(`${r.posted_count} allocation(s) posted to house jobs`);
        consolReload(id, detailSeq);
      } catch (e) { fail(e); }
    });
    on('#cReverse', async () => {
      try { const r = await postApi(`/api/consolidations/${id}/reverse`, {}).catch((e) => { throw e.api_error; }); toast(`${r.reversed.length} allocation(s) reversed`); consolReload(id, detailSeq); } catch (e) { fail(e); }
    });
    on('#cClose', async () => {
      try {
        const p = await post(`/api/consolidations/${id}/close`, {});
        if (modal.seq !== detailSeq) return; // the detail dialog was closed / replaced while the preview loaded
        modal(`Close ${c.consol_no}?`, `<p>Closing stamps the MBL / vessel on <b>${p.would_close}</b> house job(s) and accrues their open estimated COST lines into the GL:</p><ul>${p.houses.map((j) => `<li>${esc(j)}</li>`).join('')}</ul><p style="font-size:11px;color:var(--muted)">${esc(p.note || '')}</p>`, [
          { label: 'Cancel', class: 'quiet', run: closeModal },
          { label: 'Confirm close', run: async () => {
            try { const r = await postApi(`/api/consolidations/${id}/close`, { confirm: true }).catch((e) => { throw e.api_error; }); closeModal(); toast(`${r.consol_no} closed — ${r.accrued.filter((a) => a.voucher_no).length} accrual voucher(s)`); consolReload(id); }
            catch (e) { closeModal(); fail(e); }
          } },
        ]);
        confirmSeq = modal.seq; // a cancellation from the confirm dialog only reloads if that dialog is still the newest
      } catch (e) { fail(e); }
    });
    on('#cCancel', async () => {
      try { const r = await post(`/api/consolidations/${id}/cancel`, {}); toast(`${r.consol_no} cancelled — houses released`); consolReload(id, confirmSeq ?? detailSeq); } catch (e) { fail(e); }
    });
  } catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------- TRADE DOCUMENTS
const TRADE_DOCS = [
  ['CUSTOMS_DECLARATION', 'Customs declaration'], ['PACKING_LIST', 'Packing list'],
  ['MANIFEST', 'Manifest'], ['DELIVERY_ORDER', 'Delivery order'],
];
function tradeDocFields(type, values = {}) {
  const v = (id, fallback = '') => values[id] !== undefined && values[id] !== null ? values[id] : fallback;
  const fields = [
    { id: 'shipment_id', label: 'Shipment / Job', type: 'select', options: shipmentOpts(), value: v('shipment_id') },
    { id: 'doc_no', label: 'Document no (blank = auto)', value: v('doc_no') },
    { id: 'issue_date', label: 'Issue date', type: 'date', value: v('issue_date', TODAY()) },
    { id: 'status', label: 'Status', type: 'select', options: [['ISSUED', 'Issued'], ['DRAFT', 'Draft'], ['SURRENDERED', 'Surrendered'], ['CLEARED', 'Cleared'], ['CANCELLED', 'Cancelled']], value: v('status', 'ISSUED') },
    { id: 'port', label: 'Port / location', value: v('port') },
    { id: 'reference_no', label: 'BL / AWB reference', value: v('reference_no') },
  ];
  if (type === 'CUSTOMS_DECLARATION') fields.push(
    { id: 'entry_type', label: 'Entry type', type: 'select', options: [['EXPORT', 'Export'], ['IMPORT', 'Import'], ['TRANSIT', 'Transit']], value: v('entry_type', 'EXPORT') },
    { id: 'customs_code', label: 'HS / customs code', value: v('customs_code') },
    { id: 'packages', label: 'Packages', type: 'number', value: v('packages', 0) },
    { id: 'gross_weight', label: 'Gross weight (kg)', type: 'number', value: v('gross_weight', 0) },
    { id: 'release_date', label: 'Clearance date', type: 'date', value: v('release_date') }
  );
  if (type === 'PACKING_LIST') fields.push(
    { id: 'packing_marks', label: 'Packing marks', value: v('packing_marks') },
    { id: 'packages', label: 'Packages', type: 'number', value: v('packages', 0) },
    { id: 'gross_weight', label: 'Gross weight (kg)', type: 'number', value: v('gross_weight', 0) },
    { id: 'volume_cbm', label: 'Volume (CBM)', type: 'number', value: v('volume_cbm', 0) },
    { id: 'container_no', label: 'Container no', value: v('container_no') }
  );
  if (type === 'MANIFEST') fields.push(
    { id: 'vessel_flight', label: 'Vessel / flight', value: v('vessel_flight') },
    { id: 'voyage', label: 'Voyage', value: v('voyage') },
    { id: 'bl_count', label: 'BL / AWB count', type: 'number', value: v('bl_count', 0) },
    { id: 'container_no', label: 'Container no', value: v('container_no') }
  );
  if (type === 'DELIVERY_ORDER') fields.push(
    { id: 'container_no', label: 'Container no', value: v('container_no') },
    { id: 'consignee', label: 'Release to', value: v('consignee') },
    { id: 'packages', label: 'Packages', type: 'number', value: v('packages', 0) },
    { id: 'release_date', label: 'Release date', type: 'date', value: v('release_date') }
  );
  fields.push(
    { id: 'cargo_desc', label: 'Cargo description', value: v('cargo_desc') },
    { id: 'fee_amount', label: 'Fee (job currency)', type: 'number', value: v('fee_amount', 0) },
    { id: 'notes', label: 'Notes', type: 'textarea', value: v('notes') }
  );
  return fields;
}

/** One dynamic trade-document form: the document type switches the field set. */
function tradeDocForm() {
  const readValues = () => {
    const out = {};
    for (const f of tradeDocFields($('#tradeDocType')?.value || 'CUSTOMS_DECLARATION')) {
      const el = $(`#f_${f.id}`);
      if (el) out[f.id] = el.value;
    }
    return out;
  };
  const renderFields = (type) => {
    const values = $('#f_shipment_id') ? readValues() : {};
    $('#tradeDocFields').innerHTML = formFieldsHtml(tradeDocFields(type, values));
  };
  modal('Trade documents — issue against Job ID',
    `<div class="form-row"><label class="field">Document type<select id="tradeDocType">${TRADE_DOCS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></label></div>
     <div id="tradeDocFields" style="margin-top:12px"></div>`, [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Issue document', run: async () => {
      const type = $('#tradeDocType').value;
      const body = collectFormFields(tradeDocFields(type));
      if (!body) return;
      const dialogSeq = modal.seq; // the trade-document dialog this click belongs to
      try {
        const r = await post('/api/logistics/trade-documents', { ...body, doc_type: type });
        if (modal.seq !== dialogSeq) { refreshAndPaint().catch(() => {}); return; } // closed / replaced meanwhile: just sync the lists
        closeModal(); withDialog(() => resultModal(`Issue ${TRADE_DOCS.find(([v]) => v === type)?.[1] || type} — result`, r));
      } catch (e) { if (modal.seq === dialogSeq) toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 180) : ''}`, 'error'); }
    } },
  ]);
  $('#tradeDocType').onchange = (e) => renderFields(e.target.value);
  renderFields('CUSTOMS_DECLARATION');
}

// ---------------------------------------------------------------- OUTBOUND DOCUMENTS (PDF)
const OUTBOUND_DOCS = [
  ['HOUSE_BL', 'House Bill of Lading'], ['ARRIVAL_NOTICE', 'Arrival Notice'], ['DELIVERY_ORDER', 'Delivery Order'],
  ['DEBIT_NOTE', 'Debit Note'], ['CREDIT_NOTE', 'Credit Note'],
];
const outboundLabel = (t) => OUTBOUND_DOCS.find(([k]) => k === t)?.[1] || t;
function outboundDocForm() {
  const fieldsFor = (docType) => [
    { id: 'shipment_id', label: 'Shipment / Job', type: 'select', options: shipmentOpts() },
    { id: 'doc_no', label: 'Document no (blank = auto)' },
    { id: 'issue_date', label: 'Issue date', type: 'date', value: TODAY() },
    ...(docType === 'DELIVERY_ORDER' ? [{ id: 'release_to', label: 'Release to (blank = consignee)' }] : []),
    { id: 'reason', label: 'Reason (debit / credit note)' },
    { id: 'notes', label: 'Notes', type: 'textarea' },
  ];
  const renderFields = () => {
    $('#outboundDocFields').innerHTML = formFieldsHtml(fieldsFor($('#f_doc_type').value));
  };
  modal('Outbound documents — generate PDF against Job ID',
    `<div class="form-row"><label class="field">Document type<select id="f_doc_type">${OUTBOUND_DOCS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></label></div>
     <div id="outboundDocFields" style="margin-top:12px"></div>`, [
    { label: 'Cancel', class: 'quiet', run: closeModal },
    { label: 'Generate PDF', run: async () => {
      const docType = $('#f_doc_type').value;
      const body = collectFormFields(fieldsFor(docType));
      if (!body) return;
      const dialogSeq = modal.seq; // the outbound-document dialog this click belongs to
      try {
        const r = await post('/api/outbound-documents', { ...body, doc_type: docType });
        if (modal.seq !== dialogSeq) { toast(`${outboundLabel(docType)} ${r.document.doc_no} generated (${r.document.pdf_size} bytes)`); refreshAndPaint().catch(() => {}); return; } // closed / replaced meanwhile: the document is in the register
        closeModal();
        toast(`${outboundLabel(docType)} ${r.document.doc_no} generated (${r.document.pdf_size} bytes)`);
        withDialog(() => modal(`${outboundLabel(docType)} ${r.document.doc_no} — generated`, `
          <div class="kv-list">
            <div><span>Job</span><b>${esc(r.job_no)}</b></div>
            <div><span>Document no</span><b>${esc(r.document.doc_no)}</b></div>
            <div><span>Currency</span><b>${esc(r.document.currency)}</b></div>
            <div><span>Total</span><b>${esc(money(r.document.total_amount, r.document.currency))}</b></div>
            <div><span>File</span><b>${esc(r.document.filename)} (${esc(r.document.pdf_size)} bytes)</b></div>
          </div>`, [
          { label: 'Open PDF', run: () => { openPdfTab(`/api/outbound-documents/${r.document.id}/pdf?disposition=inline`, r.document.doc_no); } },
          { label: 'Download PDF', class: 'quiet', run: () => { downloadFile(`/api/outbound-documents/${r.document.id}/pdf?disposition=attachment`); } },
          { label: 'Close', class: 'quiet', run: closeModal },
        ]));
      } catch (e) { if (modal.seq === dialogSeq) toast(`${e.message}${e.details ? ' ' + JSON.stringify(e.details).slice(0, 180) : ''}`, 'error'); }
    } },
  ]);
  $('#f_doc_type').onchange = renderFields;
  renderFields();
}

/** Cancel an issued outbound document from the register. Bound as the click handler of every .outboundCancel button
 * (data-id = document id) and re-bound after each register repaint, so the button always maps to the current list. */
async function outboundCancelHandler(b) {
  const label = b.textContent;
  b.textContent = 'Cancelling…';
  let ok = false; // a successful cancel repaints the row at once
  try {
    const r = await post(`/api/outbound-documents/${b.dataset.id}/cancel`, {});
    ok = true;
    // optimistic: the row shows CANCELLED at once (the reload below confirms it; if the register view was left in the
    // meantime the id/status are picked up by the next list load anyway)
    state.outboundDocs = state.outboundDocs.map((x) => (Number(x.id) === Number(r.id ?? b.dataset.id) ? { ...x, status: 'CANCELLED' } : x));
    toast(`Document ${r.doc_no} cancelled`);
    // the register repaints from the optimistic state now; the reload below refreshes every list (its render is skipped
    // while a dialog is open — the dialog on the screen, e.g. a consolidation detail, stays exactly as it is)
    if (state.view === 'operations') opsTabPaint();
    refresh().then((paint) => { if (state.view !== 'operations') paint(); }).catch(() => {});
  }
  catch (e) { toast(e.message, 'error'); }
  if (!ok && b.isConnected) b.textContent = label;
}
let opsTabPaint = () => {}; // repaints the operations view with the current tab (same state: list refreshes and actions use it)
// Long-lived handler registry for the list-row buttons of the operations view (cancel rate card, accept quote, open
// consolidation, outbound PDF/cancel, …): registered ONCE per kind from the current render, wrapped so the handler
// receives the element that is on screen (the freshly painted one after a repaint replaced the clicked one).
const opsBound = Object.create(null);
const opsBind = (sel, fn) => { opsBound[sel] = fn; $$(sel).forEach((b) => b.onclick = (e) => opsBound[sel](b, e)); };
const bindOps = () => { for (const sel of Object.keys(opsBound)) $$(sel).forEach((b) => b.onclick = (e) => opsBound[sel](b, e)); };
/** Carrier EDI register (Operations -> Logistics): inbound endpoints with their receive URL, last call and the message log. */
function ediRegisterHtml() {
  if (state.ediEndpointsDenied) {
    return `<div class="card" style="margin-top:14px"><h3>Carrier EDI endpoints</h3><p style="font-size:12px;color:var(--muted)">EDI endpoints (receive URL, API key, auto-post) are managed by a manager or admin. You can still use "Carrier EDI movements" above to preview and import a pasted CODECO / JSON message.</p></div>`;
  }
  const eps = state.ediEndpoints || [];
  const origin = window.location.origin;
  const rows = eps.map((e) => {
    const url = `${origin}/api/edi/in/${e.slug}`;
    return `<tr><td><b>${esc(e.slug)}</b><div style="font-size:10px;color:var(--muted)">${esc(e.name)}</div></td><td>${esc(e.carrier_code || '—')}</td><td>${esc(e.office_code || '—')}</td><td>${esc(e.format)}</td>`
      + `<td>${e.has_key ? '<span class="pill ACTIVE">key set</span>' : '<span class="pill HIGH">no key</span>'}</td><td>${e.auto_post ? '<span class="pill ACTIVE">on</span>' : '<span class="pill CLOSED">off</span>'}</td><td><code style="font-size:11px">POST ${esc(url)}</code><div style="font-size:10px;color:var(--muted)">key: <code>X-EDI-Key</code> or <code>?key=</code> · <code>?commit=1</code></div></td>`
      + `<td class="num">${esc(e.processed_count ?? 0)} / ${esc(e.message_count ?? 0)}</td><td>${e.last_call_at ? `<span class="pill ${e.last_status === 'PROCESSED' ? 'ACTIVE' : e.last_status === 'PREVIEWED' ? 'SCHEDULED' : 'HIGH'}">${esc(e.last_status || '—')}</span><div style="font-size:10px;color:var(--muted)">${esc(when(e.last_call_at))}</div>` : '—'}</td>`
      + `<td class="actions"><button class="btn quiet ediToggle" data-slug="${esc(e.slug)}" data-auto="${e.auto_post ? '1' : '0'}">${e.auto_post ? 'Stop auto-post' : 'Enable auto-post'}</button><button class="btn quiet ediRotate" data-slug="${esc(e.slug)}">Rotate key</button><button class="btn danger ediDelete" data-slug="${esc(e.slug)}">Delete</button></td></tr>`;
  }).join('');
  const msgs = (state.ediMessages || []).slice(0, 30).map((m) => `<tr><td>${esc(when(m.created_at))}</td><td>${esc(m.endpoint_slug || '—')}</td><td>${esc(m.message_ref || '—')}</td><td>${esc(m.carrier || '—')}</td><td>${esc(m.format)}</td><td><span class="pill ${m.status === 'PROCESSED' ? 'ACTIVE' : m.status === 'PREVIEWED' ? 'SCHEDULED' : m.status === 'PARTIAL' ? 'MEDIUM' : 'HIGH'}">${esc(m.status)}</span>${m.dry_run ? ' <span style="font-size:10px;color:var(--muted)">preview</span>' : ''}</td><td style="font-size:11px">${esc(m.summary || '—')}</td></tr>`).join('');
  return `<div class="card" style="margin-top:14px"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><h3 style="margin:0">Carrier EDI endpoints</h3><button class="btn quiet" id="opEdiNew" type="button">New EDI endpoint</button></div>
    <p style="font-size:12px;color:var(--muted);margin:6px 0 8px">A carrier or overseas agent posts one EDIFACT CODECO or JSON container-movement message to its endpoint URL (<code>POST /api/edi/in/&lt;slug&gt;</code>, body = the raw message). With a matching key (<code>X-EDI-Key</code> header or <code>?key=</code>) and auto-post on, the message is imported (arrival 5 → import job + tariff, 1–4 / 7 → hold, 6 / 9 → release, 8 → empty return); without a key it is only validated.</p>
    <div class="scroll"><table><thead><tr><th>Slug</th><th>Carrier</th><th>Office</th><th>Format</th><th>Key</th><th>Auto-post</th><th>Receive URL</th><th class="num">Processed</th><th>Last call</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="10">No EDI endpoints yet — create one above</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>EDI message log (latest 30)</h3><div class="scroll"><table><thead><tr><th>Received</th><th>Endpoint</th><th>Message ref</th><th>Carrier</th><th>Format</th><th>Status</th><th>Summary</th></tr></thead><tbody>${msgs || '<tr><td colspan="7">No EDI messages yet</td></tr>'}</tbody></table></div></div>`;
}
/** Show the one-time receive URL + API key of a new / rotated endpoint (the key is never listed again). */
function ediKeyModal(endpoint, apiKey, dialogSeq) {
  const e = endpoint || {};
  const url = `${window.location.origin}/api/edi/in/${e.slug}`;
  const body = `<p style="font-size:13px;margin:0 0 8px">Endpoint <b>${esc(e.slug)}</b> (${esc(e.name)}) is ready. Copy the API key now — it is shown once and cannot be read back; rotate it if you lose it.</p>`
    + `<label class="field" style="display:block">Receive URL<input id="ediKeyUrl" type="text" readonly value="${esc(url)}" style="width:100%;font:12px var(--mono)"></label>`
    + `<label class="field" style="display:block;margin-top:8px">API key${apiKey ? '' : ' (not changed)'}<input id="ediKeyVal" type="text" readonly value="${esc(apiKey || '')}" style="width:100%;font:12px var(--mono)"></label>`
    + `<pre style="font-size:11px;white-space:pre-wrap;margin-top:10px">curl -X POST "${esc(url)}?commit=1" -H "Content-Type: text/plain" -H "X-EDI-Key: ${esc(apiKey || '<key>')}" --data-binary @message.edi</pre>`;
  if (!modalIf(dialogSeq, `EDI endpoint ${e.slug || ''} — receive URL & key`, body, [{ label: 'Close', class: 'quiet', run: closeModal }])) return;
  const urlEl = $('#ediKeyUrl'); const keyEl = $('#ediKeyVal');
  if (urlEl) urlEl.onfocus = () => urlEl.select();
  if (keyEl) keyEl.onfocus = () => keyEl.select();
}
/** New EDI endpoint (managers / admins): name, optional slug, carrier, office, format, auto-post. */
function ediEndpointForm() {
  formModal('New EDI endpoint', [
    { id: 'name', label: 'Name', placeholder: 'e.g. MSC Jebel Ali EDI' },
    { id: 'slug', label: 'Slug (URL)', placeholder: 'auto from the name (lowercase, dashes)' },
    { id: 'carrier_id', label: 'Carrier / agent', type: 'select', options: [['', '— none —'], ...vendorOpts(), ...agentOpts()] },
    { id: 'office_id', label: 'Receiving office', type: 'select', options: officeOpts() },
    { id: 'format', label: 'Message format', type: 'select', options: [['auto', 'Auto-detect (EDIFACT / JSON)'], ['edifact', 'EDIFACT CODECO'], ['json', 'JSON']] },
    { id: 'auto_post', label: 'Auto-post messages with a valid key (off = always preview)', type: 'checkbox', value: true },
    { id: 'notes', label: 'Notes' },
  ], async (b) => {
    const r = await post('/api/edi/endpoints', b);
    // the key is shown once: open the receive-URL/key dialog ourselves (returning undefined keeps this dialog as the result)
    if (r?.endpoint) {
      await refresh().catch(() => {});
      ediKeyModal(r.endpoint, r.api_key);
      render();
    }
    return undefined;
  }, 'Create endpoint');
}
function renderOperations() {
  const tabs = [
    ['bookings', 'Create Job · Modes'], ['logistics', 'Logistics'], ['quotes', 'Quotes'], ['warehouse', 'Warehouse'], ['fleet', 'Fleet & HR'],
    ['ratecards', 'Rate cards'], ['consolidations', 'LCL Consolidation'], ['adjustments', 'Vouchers & FX'], ['interoffice', 'Inter-Office'], ['agents', 'Sub-Agents'],
  ];
  const t = state.operationsTab;
  let body = '';
  if (t === 'bookings') {
    body = `<div class="grid ops">
      ${opCard('opCreateJob', 'Create job', 'One form for AIR, SEA, LOGISTICS, WM and CUSTOMS. Mode switches the fields, service and job prefix.', 'New job')}
      <div class="card op-card"><h3>Job modes</h3><p><b>SEA</b> SE- / SI- · <b>AIR</b> AE- / AI- · <b>LOGISTICS</b> LE- / LI- · <b>WM</b> WE- / WI- · <b>CUSTOMS</b> CE- / CI-. Each job carries estimated sell/buy, credit gate and a confirmed booking on the same Job ID spine.</p></div>
    </div><div class="card" style="margin-top:14px"><h3>Job register</h3><div class="scroll"><table><thead><tr><th>Booking</th><th>Job</th><th>Mode</th><th>Direction</th><th>Route</th><th class="num">Est. sell</th><th>Status</th><th></th></tr></thead><tbody>
      ${state.bookings.map((b) => `<tr><td>${esc(b.booking_no)}</td><td><b>${esc(b.job_no)}</b></td><td>${esc(b.mode || (String(b.service_type).startsWith('OCEAN') ? 'SEA' : b.service_type === 'AIR' ? 'AIR' : '—'))}</td><td>${esc(b.direction || '—')}</td><td>${esc(b.origin || '—')} → ${esc(b.destination || '—')}</td><td class="num">${esc(money(b.est_sell))}</td><td><span class="pill ${esc(b.status)}">${esc(b.status)}</span></td><td class="actions"><button class="btn quiet openBooking" data-job="${esc(b.job_no)}">Open job</button></td></tr>`).join('') || '<tr><td colspan="8">No bookings yet — create one above</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'logistics') {
    body = `<div class="grid ops">
      ${opCard('opMilestone', 'Logistics milestone', 'Departure, arrival, customs cleared, DO release, POD or job close.', 'Post milestone')}
      ${opCard('opContainerOp', 'Container stuffing', 'Stuffing / destuffing with billable handling charge on the Job ID.', 'Post operation')}
      ${opCard('opDocs', 'BL / AWB references', 'Update master and house BL/AWB, vessel/flight, container and routing.', 'Save references')}
      ${opCard('opTradeDoc', 'Trade documents', 'One form for customs declaration, packing list, manifest and delivery order — fee posts to the Job ID.', 'Issue document')}
      ${opCard('opOutboundDoc', 'Outbound documents (PDF)', 'Generate a House B/L, Arrival Notice, Delivery Order, Debit Note or Credit Note as a PDF for the Job ID.', 'New PDF document')}
      ${opCard('opImportCsv', 'Import CSV', 'Bulk-load DEM/DET tariff slabs, bookings (creates jobs) or container lists (links containers to jobs). Preview validates every row first; nothing is written until Import.', 'Import CSV')}
      ${opCard('opImportEdi', 'Carrier EDI movements', 'Paste an EDIFACT CODECO or JSON container-movement message from a carrier / agent: arrival (status 5) creates the import job and applies the DEM/DET tariff, refused (1–4/7) raises a hold, release (6/9) lifts it, 8 records the empty return. Preview first.', 'Import EDI')}
    </div>
    <div class="card" style="margin-top:14px"><h3>Outbound documents (PDF)</h3><div class="scroll"><table><thead><tr><th>Document no</th><th>Type</th><th>Job</th><th>Customer</th><th class="num">Total</th><th>Status</th><th>Issued</th><th></th></tr></thead><tbody>
      ${state.outboundDocs.slice(0, 40).map((d) => `<tr><td><b>${esc(d.doc_no)}</b></td><td>${esc(outboundLabel(d.doc_type))}</td><td>${esc(d.job_no)}</td><td>${esc(d.partner_name || '—')}</td><td class="num">${esc(money(d.total_amount, d.currency))}</td><td><span class="pill ${esc(String(d.status).toLowerCase())}">${esc(d.status)}</span></td><td>${esc(String(d.created_at).slice(0, 10))}</td><td class="actions"><button class="btn quiet outboundPdf" data-id="${esc(d.id)}" data-mode="inline">PDF</button><button class="btn quiet outboundPdf" data-id="${esc(d.id)}" data-mode="attachment">Download</button>${d.status !== 'CANCELLED' ? `<button class="btn quiet outboundCancel" data-id="${esc(d.id)}">Cancel</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="8">No outbound documents yet — generate one above</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Trade documents</h3><div class="scroll"><table><thead><tr><th>Job</th><th>Type</th><th>Document no</th><th>Issued</th><th>Status</th><th class="num">Fee</th><th>Port</th></tr></thead><tbody>
      ${state.tradeDocs.map((d) => `<tr><td><b>${esc(d.job_no)}</b></td><td>${esc(d.doc_type.replace(/_/g, ' '))}</td><td>${esc(d.doc_no)}</td><td>${esc(String(d.issue_date).slice(0, 10))}</td><td><span class="pill ${esc(d.status.toLowerCase())}">${esc(d.status)}</span></td><td class="num">${esc(money(d.fee_amount))}</td><td>${esc(d.port || '—')}</td></tr>`).join('') || '<tr><td colspan="7">No trade documents yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Container operations</h3><div class="scroll"><table><thead><tr><th>Job</th><th>Type</th><th class="num">Containers</th><th class="num">Rate</th><th class="num">Amount</th><th>Executed</th><th>Billed</th></tr></thead><tbody>
      ${state.containerOps.map((o) => `<tr><td><b>${esc(o.job_no)}</b></td><td>${esc(o.op_type)}</td><td class="num">${esc(o.containers)}</td><td class="num">${esc(money(o.rate_per_container))}</td><td class="num">${esc(money(o.amount))}</td><td>${esc(String(o.executed_at).slice(0, 10))}</td><td>${o.billed ? '✓' : '—'}</td></tr>`).join('') || '<tr><td colspan="7">No container operations yet</td></tr>'}</tbody></table></div></div>`;
    body += ediRegisterHtml();
  } else if (t === 'quotes') {
    body = `<div class="grid ops">
      ${opCard('opCreateQuote', 'Create quote', 'CRM quote with live credit control check.', 'New quote')}
      <div class="card"><h3>Quote register</h3><div class="scroll"><table><thead><tr><th>No</th><th>Customer</th><th class="num">Est. sell</th><th>Status</th><th></th></tr></thead><tbody>
      ${state.quotes.slice(0, 30).map((q) => `<tr><td>${esc(q.quote_no)}</td><td>${esc(q.customer_name || q.customer_id)}</td><td class="num">${esc(money(q.est_sell))}</td><td><span class="pill ${esc(q.status)}">${esc(q.status)}</span></td><td class="actions">${q.status !== 'ACCEPTED' ? `<button class="btn quiet acceptQuote" data-id="${q.id}" data-override="0">Accept</button><button class="btn quiet acceptQuote" data-id="${q.id}" data-override="1">Override</button>` : '—'}</td></tr>`).join('') || '<tr><td colspan="5">No quotes yet</td></tr>'}</tbody></table></div></div>
    </div>`;
  } else if (t === 'warehouse') {
    body = `<div class="grid ops">
      ${opCard('opReceipt', 'Receive cargo', 'Create a WMS receipt with free-time days.', 'New receipt')}
      ${opCard('opStorageQuote', 'Storage slab quote', 'Calculate chargeable days and free-time slabs.', 'Calculate')}
      ${opCard('opStoragePost', 'Post storage bill', 'Post warehouse cost and push billable storage to the job.', 'Post bill')}
      ${opCard('opDemurrage', 'Demurrage / detention', 'Quote container free-time slabs.', 'Calculate')}
    </div><div class="card" style="margin-top:14px"><h3>WMS receipts</h3><div class="scroll"><table><thead><tr><th>No</th><th>Job</th><th>CBM</th><th>Received</th><th>Free days</th></tr></thead><tbody>${state.receipts.map((r) => `<tr><td>${esc(r.receipt_no)}</td><td>${esc(r.job_no || r.shipment_id)}</td><td class="num">${esc(r.cbm)}</td><td>${esc(r.received_at)}</td><td>${esc(r.free_days)}</td></tr>`).join('') || '<tr><td colspan="5">No receipts yet</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'fleet') {
    body = `<div class="grid ops">
      ${opCard('opFleet', 'Fleet trip', 'Fuel, tolls, per-diem and billable haulage to a Shipment ID.', 'Post trip')}
      ${opCard('opPayroll', 'Payroll run', 'Branch salary, allowance and deduction posting.', 'Run payroll')}
      ${opCard('opCreditNote', 'Credit note', 'AR credit note / goodwill adjustment against a job.', 'Post credit note')}
    </div>`;
  } else if (t === 'ratecards') {
    body = `<div class="grid ops">
      ${opCard('opRateCardNew', 'New rate card', 'Buy (COST) or sell (SELL) tariff per carrier / agent, lane, container type and validity window. Matched cards prefill the estimated charges on the Create Job form.', 'New rate card')}
      <div class="card op-card"><h3>How matching works</h3><p>Active cards valid on the job date, same mode / service / direction and lane (blank port = any), container type exact or blank. The carrier's own card wins over a generic card; a card priced in a currency without an FX rate is skipped with a warning. Manual estimates typed on the booking always win over the card.</p></div>
    </div><div class="card" style="margin-top:14px"><h3>Rate card register</h3><div class="scroll"><table><thead><tr><th>Card</th><th>Layer</th><th>Mode / service</th><th>Dir</th><th>Partner</th><th>Lane</th><th>Type</th><th>Charge</th><th>Basis</th><th class="num">Rate</th><th class="num">Min</th><th>Valid</th><th>Status</th><th></th></tr></thead><tbody>
      ${state.rateCards.map((c) => `<tr><td><b>${esc(c.card_no)}</b><div style="font-size:10px;color:var(--muted)">${esc(c.title)}</div></td><td><span class="pill ${esc(c.layer)}">${esc(c.layer)}</span></td><td>${esc(c.mode)} · ${esc(c.service_type)}</td><td>${esc(c.direction)}</td><td>${esc(c.partner_name || 'any')}</td><td>${esc(c.pol || 'any')} → ${esc(c.pod || 'any')}</td><td>${esc(c.container_type || 'any')}</td><td><b>${esc(c.charge_code)}</b></td><td>${esc(c.pricing_basis)}${c.pricing_basis !== 'UNIT' ? ` × ${esc(Number(c.qty))}` : ''}</td><td class="num">${esc(money(c.unit_rate, c.currency))}</td><td class="num">${Number(c.min_charge) ? esc(money(c.min_charge, c.currency)) : '—'}</td><td>${esc(c.valid_from)} → ${esc(c.valid_to || 'open')}</td><td><span class="pill ${esc(c.status)}">${esc(c.status)}</span></td><td class="actions">${c.status === 'CANCELLED' ? '—' : `<button class="btn quiet cancelRateCard" data-id="${c.id}" data-card="${esc(c.card_no)}">Cancel</button>`}</td></tr>`).join('') || '<tr><td colspan="14">No rate cards yet — create one above</td></tr>'}
      </tbody></table></div></div>`;
  } else if (t === 'consolidations') {
    body = `<div class="grid ops">
      ${opCard('opConsolNew', 'New consolidation', 'A master container (MBL, vessel, type, capacity) that groups OCEAN_LCL house jobs and splits the carry cost by W/M.', 'New consolidation')}
      <div class="card op-card"><h3>How it works</h3><p>Add house jobs → create the master job → its carrier COST lines are allocated to the houses (W/M = max(CBM, tonnes); or CBM / KG / EQUAL) → post the shares as estimated CONSOL cost lines on each house → close accrues them into the GL. Close preview first; reversal is always possible while OPEN.</p></div>
    </div>
    <div class="card" style="margin-top:14px"><h3>Consolidation register</h3><div class="scroll"><table><thead><tr><th>Consol</th><th>Status</th><th>MBL / carrier</th><th>Container</th><th class="num">Houses</th><th class="num">CBM</th><th class="num">W/M</th><th class="num">Allocated cost</th><th></th></tr></thead><tbody>
      ${state.consolidations.map((c) => `<tr><td><b>${esc(c.consol_no)}</b><div style="font-size:10px;color:var(--muted)">${esc(c.title || '')}</div></td><td><span class="pill ${esc(c.status)}">${esc(c.status)}</span></td><td>${esc(c.mbl_no || '—')}<div style="font-size:10px;color:var(--muted)">${esc(c.carrier_name || '')}${c.etd ? ` · ETD ${esc(String(c.etd).slice(0, 10))}` : ''}</div></td><td>${esc(c.container_type)}</td><td class="num">${esc(c.house_count)}</td><td class="num">${esc(Number(c.volume_cbm || 0).toFixed(2))}</td><td class="num">${esc(Number(c.wm || 0).toFixed(2))}</td><td class="num">${esc(money(c.allocated_cost, c.currency))}</td><td class="actions"><button class="btn quiet openConsol" data-id="${c.id}">Open</button></td></tr>`).join('') || '<tr><td colspan="9">No consolidations yet — create one above</td></tr>'}
      </tbody></table></div></div>`;
  } else if (t === 'adjustments') {
    body = `<div class="grid ops">
      ${opCard('opJV', 'Journal voucher', 'Manual two-line journal with full GL validation and approval routing.', 'Create JV')}
      ${opCard('opFx', 'FX revaluation', 'Restate open foreign-currency items at closing rates.', 'Revalue')}
      ${opCard('opLock', 'Period control', 'Lock or reopen an accounting period.', 'Manage period')}
    </div>`;
  } else if (t === 'interoffice') {
    body = `<div class="grid ops">
      ${opCard('opIOCharge', 'Inter-office charge', 'HQ bills a branch; dual vouchers + Due-To/Due-From.', 'Post charge')}
      ${opCard('opIOSettle', 'Inter-office settlement', 'Clear inter-office balances between two offices.', 'Settle')}
      ${opCard('opIORecon', 'Reconciliation', 'View all inter-office balances and elimination status.', 'Run')}
    </div>`;
  } else {
    body = `<div class="grid ops">
      ${opCard('opSoa', 'Sub-Agent SOA', 'Statement of account for dual-role agent / overseas partner.', 'Generate')}
      ${opCard('opNet', 'Net balances', 'One-voucher AR/AP contra netting on a sub-agent SOA.', 'Post netting')}
      ${opCard('opProfit', 'Profit share', 'Calculate partner share of shipment margin.', 'Calculate')}
    </div>`;
  }
  $('#view-operations').innerHTML = `
    <div class="page-head"><div><h1>Operations Forms</h1><p>Every operational action posts to the same GL spine — no disconnected forms</p></div></div>
    <div class="tabs">${tabs.map(([k, l]) => `<button class="tab ${t === k ? 'active' : ''}" data-optab="${k}">${esc(l)}</button>`).join('')}</div>
    ${body}`;
  opsTabPaint = renderOperations; // repaint the current tab from the current state (callers that reload lists behind themselves)
  $$('[data-optab]').forEach((b) => b.onclick = () => { state.operationsTab = b.dataset.optab; renderOperations(); });
  const bind = (id, fn) => { const el = $(`#${id}`); if (el) el.onclick = fn; };

  bindOps();
  if (t === 'bookings') {
    bind('opCreateJob', jobModeForm);
    $$('.openBooking').forEach((b) => b.onclick = () => { state.selectedShipment = b.dataset.job; setView('shipments'); });
  }
  if (t === 'ratecards') {
    bind('opRateCardNew', rateCardForm);
    opsBind('.cancelRateCard', async (b) => {
      const dialogSeq = modal.seq; // the result dialog only replaces the dialog that was open at click time
      try {
        const r = await post(`/api/rate-cards/${b.dataset.id}/cancel`, {});
        toast(`Rate card ${r.card_no} cancelled`);
        // the list row flips to CANCELLED from the reload; the result dialog (when the operator is still on the dialog that
        // was open at click time) holds the screen and the lists are painted when it closes
        if (modal.seq === dialogSeq) withDialog(() => resultModal(`Rate card ${r.card_no} cancelled`, r));
        else refreshWhenClosed();
      } catch (e) { toast(e.message, 'error'); }
    });
  }
  if (t === 'consolidations') {
    bind('opConsolNew', consolNewForm);
    opsBind('.openConsol', (b) => { refreshWhenClosed(); consolDetailModal(Number(b.dataset.id)); });
  }
  if (t === 'logistics') {
    bind('opMilestone', () => formModal('Logistics milestone', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: shipmentOpts() },
      { id: 'event_type', label: 'Milestone', type: 'select', options: [
        ['VESSEL_DEPARTURE', 'Vessel departure (posts WIP/accrual)'], ['AIR_UPLIFT', 'Air uplift (posts WIP/accrual)'],
        ['ARRIVAL', 'Arrival'], ['CUSTOMS_CLEARED', 'Customs cleared'],
        ['DO_RELEASE', 'DO release / POD (credit gate)'], ['POD', 'POD'], ['CLOSED', 'Close job'],
      ] },
      { id: 'occurred_at', label: 'Occurred', type: 'date', value: TODAY() },
      { id: 'notes', label: 'Notes', type: 'textarea' },
      { id: 'override', label: 'Manager credit override', type: 'checkbox' },
    ], (b) => post('/api/logistics/milestones', b), 'Post milestone'));
    bind('opContainerOp', () => formModal('Container stuffing / destuffing', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: shipmentOpts() },
      { id: 'receipt_id', label: 'WMS receipt', type: 'select', options: [['', '— none —'], ...state.receipts.map((r) => [r.id, `${r.receipt_no} · ${r.job_no || ''}`])] },
      { id: 'op_type', label: 'Operation', type: 'select', options: [['STUFFING', 'Stuffing'], ['DESTUFFING', 'Destuffing']] },
      { id: 'containers', label: 'Containers', type: 'number', value: 1 },
      { id: 'rate_per_container', label: 'Rate / container', type: 'number', value: 0 },
      { id: 'executed_at', label: 'Executed', type: 'date', value: TODAY() },
    ], (b) => post('/api/logistics/container-operations', b), 'Post operation'));
    bind('opDocs', () => formModal('BL / AWB document references', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: shipmentOpts() },
      { id: 'mbl_no', label: 'Master BL / MAWB' },
      { id: 'hbl_no', label: 'House BL / HAWB' },
      { id: 'awb_no', label: 'AWB no' },
      { id: 'vessel', label: 'Vessel / flight' },
      { id: 'container_no', label: 'Container no' },
      { id: 'container_type', label: 'Container type', type: 'select', options: [['', '— none —'], ['20GP', '20GP'], ['40GP', '40GP'], ['40HC', '40HC'], ['LCL', 'LCL']] },
      { id: 'pol', label: 'POL / origin' },
      { id: 'pod', label: 'POD / destination' },
      { id: 'etd', label: 'ETD', type: 'date' },
      { id: 'eta', label: 'ETA', type: 'date' },
      { id: 'incoterm', label: 'Incoterm', type: 'select', options: [['', '— none —'], ['EXW', 'EXW'], ['FCA', 'FCA'], ['FOB', 'FOB'], ['CIF', 'CIF'], ['DAP', 'DAP'], ['DDP', 'DDP']] },
    ], (b) => post('/api/logistics/documents', b), 'Save references'));
    bind('opTradeDoc', tradeDocForm);
    bind('opOutboundDoc', outboundDocForm);
    bind('opImportCsv', () => importModal('det-slabs'));
    bind('opImportEdi', () => importModal('edi-movements'));
    bind('opEdiNew', ediEndpointForm);
    opsBind('.ediToggle', async (b) => {
      const cur = b.dataset.auto === '1' ? false : true;
      try {
        await post(`/api/edi/endpoints/${encodeURIComponent(b.dataset.slug)}/update`, { auto_post: cur });
        toast(`Endpoint ${b.dataset.slug}: auto-post ${cur ? 'on' : 'off'}`);
        refreshWhenClosed();
      } catch (e) { toast(apiErrorText(e), 'error'); }
    });
    opsBind('.ediRotate', async (b) => {
      if (!window.confirm(`Rotate the API key of EDI endpoint ${b.dataset.slug}? The carrier must switch to the new key.`)) return;
      closeModal(); // the register dialog goes away first: the key dialog owns the screen whether it is shown now or when the reload lands
      try {
        const r = await post(`/api/edi/endpoints/${encodeURIComponent(b.dataset.slug)}/update`, { rotate_key: true });
        refreshWhenClosed();
        ediKeyModal(r.endpoint, r.api_key, modal.seq);
      } catch (e) { toast(apiErrorText(e), 'error'); }
    });
    opsBind('.ediDelete', async (b) => {
      if (!window.confirm(`Delete EDI endpoint ${b.dataset.slug}? Its message log is removed too.`)) return;
      try {
        await post(`/api/edi/endpoints/${encodeURIComponent(b.dataset.slug)}/delete`, {});
        toast(`EDI endpoint ${b.dataset.slug} deleted`);
        refreshWhenClosed();
      } catch (e) { toast(apiErrorText(e), 'error'); }
    });
    opsBind('.outboundPdf', (b) => {
      const url = `/api/outbound-documents/${b.dataset.id}/pdf?disposition=${b.dataset.mode || 'inline'}`;
      if ((b.dataset.mode || 'inline') === 'attachment') { downloadFile(url); return; }
      openPdfTab(url, b.closest('tr')?.querySelector('td b')?.textContent || 'Outbound document');
    });
    opsBind('.outboundCancel', outboundCancelHandler); // stays bound to the Cancel buttons a repaint of the register puts back
  }
  if (t === 'quotes') {
    bind('opCreateQuote', () => formModal('Create quote', [
      { id: 'customer_id', label: 'Customer', type: 'select', options: customerOpts() },
      { id: 'office_id', label: 'Office', type: 'select', options: officeOpts() },
      { id: 'service_type', label: 'Service', type: 'select', options: [['OCEAN_FCL','Ocean FCL'],['OCEAN_LCL','Ocean LCL'],['AIR','Air'],['ROAD','Road'],['CUSTOMS','Customs'],['WAREHOUSE','Warehouse']] },
      { id: 'cargo_desc', label: 'Cargo description' },
      { id: 'est_sell', label: 'Estimated sell', type: 'number' },
      { id: 'est_buy', label: 'Estimated buy', type: 'number' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
    ], (b) => post('/api/quotes', b), 'Create'));
    opsBind('.acceptQuote', async (b) => {
      const dialogSeq = modal.seq; // the result dialog only replaces the dialog that was open at click time
      try {
        const r = await post(`/api/quotes/${b.dataset.id}/accept`, { override: b.dataset.override === '1' });
        if (modal.seq === dialogSeq) withDialog(() => resultModal('Quote accepted', r));
        else refreshWhenClosed();
      } catch (e) { toast(`${e.message}${e.details?.credit ? ' — manager override available' : ''}`, 'error'); }
    });
  }
  if (t === 'warehouse') {
    bind('opReceipt', () => formModal('Receive cargo', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: shipmentOpts() },
      { id: 'goods_desc', label: 'Goods description' },
      { id: 'cbm', label: 'CBM', type: 'number' },
      { id: 'pallets', label: 'Pallets', type: 'number', value: 0 },
      { id: 'free_days', label: 'Free days', type: 'number', value: 7 },
      { id: 'received_at', label: 'Received', type: 'date', value: TODAY() },
    ], (b) => post('/api/wms/receipts', b), 'Receive'));
    const receiptField = () => ({ id: 'receipt_id', label: 'Receipt', type: 'select', options: state.receipts.map((r) => [r.id, `${r.receipt_no} · ${r.job_no || ''}`]) });
    bind('opStorageQuote', () => formModal('Storage slab quote', [receiptField(), { id: 'release_date', label: 'Release date', type: 'date', value: TODAY() }], (b) => post('/api/wms/storage/quote', b), 'Calculate'));
    bind('opStoragePost', () => formModal('Post storage bill', [receiptField(), { id: 'release_date', label: 'Release date', type: 'date', value: TODAY() }], (b) => post('/api/wms/storage/post', b), 'Post'));
    bind('opDemurrage', () => formModal('Demurrage / detention quote', [
      { id: 'applies_to', label: 'Applies to', type: 'select', options: [['DEMURRAGE','Demurrage'],['DETENTION','Detention']] },
      { id: 'units', label: 'Containers', type: 'number', value: 1 },
      { id: 'free_days', label: 'Free days', type: 'number', value: 7 },
      { id: 'days_total', label: 'Total days', type: 'number', value: 0 },
    ], (b) => post('/api/demurrage/quote', b), 'Calculate'));
  }
  if (t === 'fleet') {
    bind('opFleet', () => formModal('Fleet trip', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: [['', '— none —'], ...shipmentOpts()] },
      { id: 'office_id', label: 'Office', type: 'select', options: officeOpts() },
      { id: 'trip_date', label: 'Trip date', type: 'date', value: TODAY() },
      { id: 'driver_name', label: 'Driver', value: 'Driver' },
      { id: 'vehicle_plate', label: 'Vehicle plate', value: 'N/A' },
      { id: 'fuel_cost', label: 'Fuel', type: 'number' },
      { id: 'toll_cost', label: 'Tolls', type: 'number' },
      { id: 'per_diem', label: 'Per diem', type: 'number' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
    ], (b) => post('/api/fleet/trips', b), 'Post trip'));
    bind('opPayroll', () => formModal('Payroll run', [
      { id: 'office_id', label: 'Office', type: 'select', options: officeOpts() },
      { id: 'period', label: 'Period (YYYY-MM)', placeholder: TODAY().slice(0, 7) },
      { id: 'headcount', label: 'Headcount', type: 'number' },
      { id: 'gross_salary', label: 'Gross salary', type: 'number' },
      { id: 'allowances', label: 'Allowances', type: 'number' },
      { id: 'deductions', label: 'Deductions', type: 'number' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
    ], (b) => post('/api/payroll', b), 'Run payroll'));
    bind('opCreditNote', () => formModal('Credit note', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: shipmentOpts() },
      { id: 'partner_id', label: 'Customer', type: 'select', options: [['', 'from shipment'], ...customerOpts()] },
      { id: 'amount', label: 'Amount', type: 'number' },
      { id: 'reason', label: 'Reason' },
      { id: 'cn_no', label: 'Credit note no' },
      { id: 'date', label: 'Date', type: 'date', value: TODAY() },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
    ], (b) => post('/api/credit-notes', b), 'Post note'));
  }
  if (t === 'adjustments') {
    bind('opJV', () => formModal('Journal voucher', [
      { id: 'voucher_date', label: 'Date', type: 'date', value: TODAY() },
      { id: 'office_id', label: 'Office', type: 'select', options: officeOpts() },
      { id: 'description', label: 'Description' },
      { id: 'debit_account', label: 'Debit account', type: 'select', options: accountOpts() },
      { id: 'credit_account', label: 'Credit account', type: 'select', options: accountOpts() },
      { id: 'amount', label: 'Amount', type: 'number' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: [['', '— none —'], ...shipmentOpts()] },
      { id: 'partner_id', label: 'Partner', type: 'select', options: [['', '— none —'], ...vendorOpts()] },
    ], async (b) => post('/api/vouchers', {
      voucher_type: 'JOURNAL', voucher_date: b.voucher_date, office_id: Number(b.office_id), currency: b.currency,
      fx_rate: b.fx_rate, description: b.description, shipment_id: b.shipment_id || null, partner_id: b.partner_id || null, post: true,
      lines: [
        { account_code: b.debit_account, debit: String(b.amount), credit: '0', shipment_id: b.shipment_id || null, partner_id: b.partner_id || null },
        { account_code: b.credit_account, debit: '0', credit: String(b.amount), shipment_id: b.shipment_id || null, partner_id: b.partner_id || null },
      ],
    }), 'Post JV'));
    bind('opFx', () => formModal('FX revaluation', [
      { id: 'period', label: 'Period', placeholder: TODAY().slice(0, 7) },
      { id: 'office_id', label: 'Office', type: 'select', options: officeOpts() },
      { id: 'closing_rates', label: 'Closing rates (foreign per USD)', type: 'textarea', value: '{"USD":1,"AED":3.6725,"EUR":0.9129,"SGD":1.3423}' },
    ], async (b) => post('/api/fx-revaluation', { ...b, closing_rates: typeof b.closing_rates === 'string' ? JSON.parse(b.closing_rates) : b.closing_rates }), 'Revalue'));
    bind('opLock', () => formModal('Period control', [
      { id: 'period', label: 'Period', type: 'select', options: state.meta.fiscal_periods.map((p) => [p.period, `${p.period} — ${p.status}`]) },
      { id: 'lock', label: 'Lock period', type: 'checkbox', value: true },
    ], async (b) => { const r = await post(`/api/periods/${b.period}/lock`, { lock: b.lock }); (await refresh())(); return r; }, 'Apply'));
  }
  if (t === 'interoffice') {
    bind('opIOCharge', () => formModal('Inter-office charge', [
      { id: 'billing_office', label: 'Billing office', type: 'select', options: officeOpts() },
      { id: 'performing_office', label: 'Performing office', type: 'select', options: officeOpts() },
      { id: 'amount', label: 'Amount', type: 'number' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
      { id: 'customer_id', label: 'Customer', type: 'select', options: [['', '— none —'], ...customerOpts()] },
      { id: 'date', label: 'Date', type: 'date', value: TODAY() },
      { id: 'ref', label: 'Reference / Shipment' },
      { id: 'description', label: 'Description' },
    ], (b) => post('/api/interoffice/charge', b), 'Post charge'));
    bind('opIOSettle', () => formModal('Inter-office settlement', [
      { id: 'paying_office', label: 'Paying office', type: 'select', options: officeOpts() },
      { id: 'receiving_office', label: 'Receiving office', type: 'select', options: officeOpts() },
      { id: 'amount', label: 'Amount', type: 'number' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'fx_rate', label: 'FX rate → USD', value: '1' },
      { id: 'date', label: 'Date', type: 'date', value: TODAY() },
      { id: 'bank_account_code', label: 'Bank account', value: '1220' },
    ], (b) => post('/api/interoffice/settle', b), 'Settle'));
    bind('opIORecon', async () => {
      const dialogSeq = modal.seq; // the result dialog only replaces the dialog that was open at click time
      try { const r = await get('/api/interoffice/reconciliation'); if (modal.seq === dialogSeq) withDialog(() => resultModal('Inter-office reconciliation', r)); } catch (e) { toast(e.message, 'error'); }
    });
  }
  if (t === 'agents') {
    bind('opSoa', () => formModal('Sub-Agent SOA', [
      { id: 'id', label: 'Sub-agent', type: 'select', options: agentOpts() },
      { id: 'as_of', label: 'As of', type: 'date', value: TODAY() },
    ], async (b) => get(`/api/subagents/${encodeURIComponent(b.id)}/soa?as_of=${b.as_of}`), 'Generate'));
    bind('opNet', () => formModal('Net sub-agent balances', [
      { id: 'id', label: 'Sub-agent', type: 'select', options: agentOpts() },
      { id: 'date', label: 'Date', type: 'date', value: TODAY() },
      { id: 'idempotency_key', label: 'Idempotency key', value: `net-${Date.now()}` },
    ], async (b) => post(`/api/subagents/${encodeURIComponent(b.id)}/netting`, { date: b.date, idempotency_key: b.idempotency_key }), 'Post netting'));
    bind('opProfit', () => formModal('Profit share', [
      { id: 'shipment_id', label: 'Shipment', type: 'select', options: shipmentOpts() },
      { id: 'id', label: 'Partner', type: 'select', options: agentOpts() },
    ], async (b) => get(`/api/subagents/${encodeURIComponent(b.id)}/profit-share?shipment_id=${b.shipment_id}`), 'Calculate'));
  }
}

// ---------------------------------------------------------------- CONTAINER MANAGEMENT
const cntrOpts = () => state.cntrContainers.map((c) => [c.id, `${c.container_no} · ${c.status}`]);
const cntrDepotOpts = () => [['', '— none —'], ...state.cntrDepots.map((d) => [d.id, `${d.code} · ${d.name}`])];
const cntrAgentOpts = () => [['', '— none —'], ...state.meta.partners.filter((p) => p.partner_type !== 'CUSTOMER').map((p) => [p.id, `${p.code} — ${p.name}`])];
const ownerOpts = () => state.cntrOwners.map((o) => [o.id, `${o.owner_code} · ${o.partner_name}`]);
const cntrChargeOpts = () => [['', '— none —'], ...state.meta.charge_codes.map((c) => [c.code, `${c.code} — ${c.description}`])];
const shipmentWithNone = () => { const list = officeScoped() ? state.shipments.filter((x) => Number(x.office_id ?? state.me.office_id) === Number(state.me.office_id)) : state.shipments; return [['', '— unlinked —'], ...list.map((x) => [x.id, `${x.job_no} · ${x.customer_name}`])]; };
const detCountryOpts = () => [...new Map(state.cntrDetLocations.map((l) => [l.country_code, `${l.country_code} — ${l.country_name}`])).entries()];
const detPortOpts = () => [...new Map(state.cntrDetLocations.map((l) => [l.port_code, `${l.port_code} — ${l.port_name}`])).entries()];
const detSlabFields = (extra = []) => [
  { id: 'charge_type', label: 'Charge type', type: 'select', options: [['DEMURRAGE', 'Demurrage'], ['DETENTION', 'Detention']] },
  { id: 'country_code', label: 'Country', type: 'select', options: detCountryOpts() },
  { id: 'port_code', label: 'Port', type: 'select', options: detPortOpts() },
  { id: 'container_type', label: 'Container type', type: 'select', options: ['ALL', '20GP', '40GP', '40HC', '45HC', '20RF', '40RF'].map((v) => [v, v]) },
  { id: 'free_days', label: 'Free days', type: 'number', value: 5 },
  { id: 'start_date', label: 'Start date', type: 'date', value: TODAY() },
  { id: 'end_date', label: 'End date', type: 'date' },
  { id: 'containers', label: 'Containers', type: 'number', value: 1 },
  ...extra,
];

// ---------------------------------------------------------------- DEM/DET waiver (maker-checker) + damage approval helpers
function waiverCell(a) {
  const st = a.waiver_status || 'NONE';
  if (st === 'NONE') return '<span class="delta">—</span>';
  const amt = st === 'APPROVED' ? a.waiver_approved_amount : a.waiver_requested_amount;
  const mode = (a.waiver_mode || '').toLowerCase();
  const pill = st === 'REQUESTED' ? 'MEDIUM' : (st === 'APPROVED' ? 'LOW' : 'HIGH');
  return `<span class="pill ${pill}">${esc(st)}</span>${amt ? ` ${esc(money(amt, a.currency))}` : ''}${mode ? ` <small>${esc(mode)}</small>` : ''}${a.waiver_reason ? `<br><small class="delta">${esc(String(a.waiver_reason).slice(0, 80))}</small>` : ''}`;
}
function waiverActions(a) {
  const st = a.waiver_status || 'NONE';
  if (a.status !== 'POSTED' || !a.charge_id) return '';
  if (st === 'REQUESTED') return `<button class="btn detWaiveApprove" data-id="${a.id}">Approve waiver</button><button class="btn quiet detWaiveReject" data-id="${a.id}">Reject</button>`;
  if (st === 'APPROVED') return '';
  return `<button class="btn quiet detWaive" data-id="${a.id}">${st === 'REJECTED' ? 'Re-request waiver' : 'Request waiver'}</button>`;
}
function renderPendingWaiversCard() {
  const pend = state.cntrDetWaivers?.pending || [];
  if (!pend.length) return '';
  return `<div class="card" style="margin-top:14px" id="detWaiverPendingCard"><h3>Waiver requests awaiting approval <span class="pill MEDIUM">${pend.length}</span></h3>
    <p class="delta" style="margin:0 0 8px">Maker-checker: a different MANAGER / ADMIN must approve or reject each request. Approving reduces the owner charge, the open customer SELL line and posts a write-off voucher.</p>
    <div class="scroll"><table><thead><tr><th>Applied no</th><th>Container</th><th>Type</th><th>Mode</th><th class="num">Requested</th><th>Reason</th><th>Requested by</th><th></th></tr></thead><tbody>
      ${pend.map((w) => `<tr><td><b>${esc(w.applied_no)}</b></td><td>${esc(w.container_no)}</td><td>${esc(w.charge_type)}</td><td>${esc(w.waiver_mode || '')}</td><td class="num">${esc(money(w.waiver_requested_amount, w.currency))}</td><td>${esc(w.waiver_reason || '—')}</td><td>${esc(w.requested_by_name || '—')}</td><td class="actions"><button class="btn detWaiveApprove" data-id="${w.id}">Approve waiver</button><button class="btn quiet detWaiveReject" data-id="${w.id}">Reject</button></td></tr>`).join('')}
    </tbody></table></div></div>`;
}

function damageApprovalCell(d) {
  const st = d.approval_status || 'NOT_REQUIRED';
  if (st === 'NOT_REQUIRED') return '<span class="delta">—</span>';
  const pill = st === 'PENDING' ? 'MEDIUM' : (st === 'APPROVED' ? 'LOW' : 'HIGH');
  const who = st === 'PENDING' ? (d.approval_requested_by_name || '') : (d.approval_decided_by_name || '');
  return `<span class="pill ${pill}">${esc(st)}</span>${who ? ` <small>${esc(who)}</small>` : ''}${d.approval_note ? `<br><small class="delta">${esc(String(d.approval_note).slice(0, 60))}</small>` : ''}`;
}
function renderPendingDamageCard() {
  const pend = state.cntrDamageApprovals?.pending || [];
  const thr = state.cntrDamageApprovals?.threshold_usd || '1000';
  if (!pend.length) return '';
  return `<div class="card" style="margin-top:14px" id="dmgApprovalPendingCard"><h3>Damage repairs awaiting manager approval <span class="pill MEDIUM">${pend.length}</span></h3>
    <p class="delta" style="margin:0 0 8px">Repair cost / recharge at or above USD ${esc(thr)} (USD-equivalent) needs a manager decision before posting (maker-checker: the requester cannot approve).</p>
    <div class="scroll"><table><thead><tr><th>Record</th><th>Container</th><th>Damage</th><th class="num">Cost</th><th class="num">Revenue</th><th class="num">≈ USD</th><th>Requested by</th><th></th></tr></thead><tbody>
      ${pend.map((d) => `<tr><td><b>${esc(d.record_no)}</b></td><td>${esc(d.container_no)}</td><td>${esc(String(d.damage_type).replace(/_/g, ' '))}</td><td class="num">${esc(money(d.cost_amount, d.currency))}</td><td class="num">${esc(money(d.revenue_amount, d.currency))}</td><td class="num">${esc(money(d.approval_amount_usd))}</td><td>${esc(d.approval_requested_by_name || '—')}</td><td class="actions"><button class="btn dmgApprove" data-id="${d.id}">Approve</button><button class="btn quiet dmgReject" data-id="${d.id}">Reject</button></td></tr>`).join('')}
    </tbody></table></div></div>`;
}

function renderContainers() {
  const tabs = [
    ['containers', 'Containers'], ['movements', 'Movements'], ['depots', 'Depots'],
    ['tasks', 'Agent tasks'], ['owners', 'Owners & refunds'], ['det', 'DEM/DET slabs'],
    ['damage', 'Damage & repair'], ['branches', 'Branch summary'], ['reports', 'Reports'],
  ];
  const t = state.containerTab;
  let body = '';
  if (t === 'containers') {
    body = `<div class="grid ops">
      ${opCard('cntrNew', 'Register container', 'Master record with type, owner, status, branch, depot, agent and Job ID.', 'Register container')}
      ${opCard('cntrJourneyStart', 'Start container journey', 'How the container entered the fleet — purchase, exchange, lease or one-way lease — opens its journey timeline.', 'Start journey')}
      ${opCard('cntrBackfill', 'Sync from bookings', 'Scan every Job ID with a container number and auto-register missing containers, lessor owners and gate-out movements.', 'Sync now')}
      ${opCard('cntrExport', 'Download container register', 'CSV export of the container register, owner containers, movements, owner charges or partner change history.', 'Download CSV')}
      ${opCard('cntrImport', 'Import container list', 'Link containers to jobs from a CSV list (job_no, container_no, type, seal, owner, agent, status, free until, movement). Preview first, then import.', 'Import CSV')}
      ${opCard('cntrAcqPost', 'Post acquisition cost', 'Capitalise a purchase / exchange cost to Container Fleet (asset 1400) or charge a one-way lease fee to the lessor owner (TO_OWNER, optional Job COST).', 'Post acquisition')}
      ${opCard('cntrAcqPreview', 'Preview acquisition cost', 'See the posting plan (capitalise or one-way lease fee), amount, currency and GL accounts before posting.', 'Preview plan')}
    </div>
    ${(() => {
      const reg = state.cntrAcqRegister || { containers: [], counts: {}, total: 0 };
      const ow = state.cntrDropOff || { containers: [], count: 0, overdue_count: 0, due_soon_count: 0 };
      const countTxt = Object.entries(reg.counts || {}).map(([k, n]) => `${String(k).replace(/_/g, ' ').toLowerCase()} ${n}`).join(' · ') || 'none';
      const prm = state.cntrDropOffParams || {};
      return `<div class="card" style="margin-top:14px" id="acqCostCard"><h3>Acquisition cost posting register</h3>
      <p style="color:#667;font-size:13px;margin:0 0 8px">Purchase / exchange costs are capitalised — Dr <b>1400 Container Fleet (asset)</b>, Cr <b>1220 Bank</b> (cash) or <b>2100 Trade Accounts Payable</b> (credit). One-way lease fees are charged to the lessor owner (<b>LEASE_RENT</b>, TO_OWNER, charge code <b>OWF</b>) and optionally pushed to the Job ID as COST. Postings of USD 2,500 or more park in the approval matrix until a second approver posts them. <b>${reg.total ?? 0}</b> container(s) with an acquisition journey — ${esc(countTxt)}.</p>
      <div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Acquired by</th><th>Acquired</th><th class="num">Acquisition cost</th><th>Posting</th><th>Voucher</th><th>Owner charge</th><th>Drop-off branch</th><th>Owner</th><th>Job</th></tr></thead><tbody>
        ${(reg.containers || []).map((c) => `<tr><td><b>${esc(c.container_no)}</b></td><td>${esc(c.container_type)}</td><td>${esc(String(c.status).replace(/_/g, ' '))}</td><td><span class="pill">${esc(String(c.acquisition_type || '').replace('_', '-'))}</span></td><td>${esc(c.acquisition_date || '—')}</td><td class="num">${esc(money(c.acquisition_cost, c.acquisition_currency || ''))}</td><td><span class="pill ${esc(String(c.posting_status || 'UNPOSTED').toLowerCase())}">${esc(String(c.posting_status || 'UNPOSTED').replace(/_/g, ' '))}</span></td><td>${c.voucher_no ? `<b>${esc(c.voucher_no)}</b>` : '—'}</td><td>${c.owner_charge_id ? `${esc(money(c.owner_charge_amount, c.owner_charge_currency || ''))} <span class="pill ${esc(String(c.owner_charge_status || '').toLowerCase())}">${esc(c.owner_charge_status || '')}</span>` : '—'}</td><td>${esc(c.return_office_code || '—')}${c.one_way_dropoff_flagged_at ? ' <span class="pill HIGH">FLAGGED</span>' : ''}</td><td>${esc(c.owner_code || c.owner_partner_code || '—')}</td><td>${esc(c.job_no || '—')}</td></tr>`).join('') || '<tr><td colspan="12">No containers with an acquisition journey yet — use Start container journey to record a purchase, exchange, lease or one-way lease.</td></tr>'}
      </tbody></table></div></div>
    <div class="card" style="margin-top:14px" id="oneWayDropOffCard"><h3>One-way drop-off alerts</h3>
      <p style="color:#667;font-size:13px;margin:0 0 8px">One-way lease containers must be dropped off at their <b>return branch</b> within the allowed days of acquisition (default ${ow.allowed_days ?? 14} days). Overdue containers are flagged and raised in the anomaly feed (ONE_WAY_DROPOFF_OVERDUE). As of <b>${esc(ow.as_of || '')}</b> · <b>${ow.count ?? 0}</b> container(s): ${ow.overdue_count ?? 0} overdue, ${ow.due_soon_count ?? 0} due soon${ow.at_dropoff_count ? `, ${ow.at_dropoff_count} at drop-off branch` : ''}${prm.include_all ? ' · including containers still within the allowance' : ''}.</p>
      <div class="actions" style="margin:6px 0 10px"><button class="btn quiet" id="cntrDropOffEdit">Change window / filters</button>${prm.within_days !== undefined || prm.allowed_days !== undefined || prm.include_all || prm.as_of ? '<button class="btn quiet" id="cntrDropOffReset">Reset filters</button>' : ''}</div>
      <div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Acquired</th><th>Drop-off due</th><th class="num">Days left</th><th class="num">Overdue days</th><th>Alert</th><th>Return branch</th><th>Current branch</th><th>Owner</th><th>Job</th></tr></thead><tbody>
        ${(ow.containers || []).map((x) => `<tr><td><b>${esc(x.container_no)}</b></td><td>${esc(x.container_type)}</td><td>${esc(String(x.status).replace(/_/g, ' '))}</td><td>${esc(x.acquisition_date)}</td><td>${esc(x.dropoff_due_date)}</td><td class="num">${x.days_left < 0 ? '—' : x.days_left}</td><td class="num">${x.overdue_days || 0}</td><td><span class="pill ${x.bucket === 'OVERDUE' ? 'HIGH' : (x.bucket === 'DUE_SOON' ? 'MEDIUM' : '')}">${esc(String(x.bucket).replace('_', ' '))}</span></td><td>${esc(x.return_office_code || '—')}</td><td>${esc(x.current_office_code || '—')}${x.arrived_at_dropoff ? ' ✓' : ''}</td><td>${esc(x.owner_code || x.owner_partner_code || '—')}</td><td>${esc(x.job_no || '—')}</td></tr>`).join('') || '<tr><td colspan="12">No one-way containers are overdue or approaching their drop-off branch.</td></tr>'}
      </tbody></table></div></div>`;
    })()}
    <div class="card" style="margin-top:14px"><h3>Container register</h3><p style="color:#667;font-size:13px;margin:0 0 8px">Booked containers are registered automatically from the booking / BL screen together with their owner and gate-out movement. Use <b>Journey</b> to follow a container from its acquisition origin through every movement.</p><div class="actions" style="margin-bottom:10px"><button class="btn quiet" id="cntrExportCsv" type="button">Download register CSV</button></div><div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Owner</th><th>Acquired by</th><th>Branch</th><th>Depot</th><th>Agent</th><th>Job</th><th>Last location</th><th>Free until</th><th>Actions</th></tr></thead><tbody>
      ${state.cntrContainers.map((c) => `<tr><td><b>${esc(c.container_no)}</b></td><td>${esc(c.container_type)}</td><td><span class="pill ${esc(c.status.toLowerCase())}">${esc(c.status.replace(/_/g, ' '))}</span></td><td>${esc(c.owner_code || '—')}</td><td>${c.acquisition_type ? `<span class="pill">${esc(String(c.acquisition_type).replace('_', '-'))}</span>` : '—'}</td><td>${esc(c.office_code || '—')}</td><td>${esc(c.depot_code || '—')}</td><td>${esc(c.agent_code || '—')}</td><td>${esc(c.job_no || '—')}</td><td>${esc(c.last_location || '—')}</td><td>${esc(c.free_until ? String(c.free_until).slice(0, 10) : '—')}</td><td class="actions"><button class="btn quiet cntrJourney" data-id="${c.id}">Journey</button></td></tr>`).join('') || '<tr><td colspan="12">No containers registered yet</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'movements') {
    body = `<div class="grid ops">
      ${opCard('cntrMove', 'Post movement', 'Gate in/out, loading, discharge, transfer, depot, agent handover, empty return and customs events.', 'Post movement')}
    </div>
    <div class="card" style="margin-top:14px"><h3>Movement ledger</h3><div class="scroll"><table><thead><tr><th>Date</th><th>Container</th><th>Type</th><th>Branch flow</th><th>Depot flow</th><th>Agent flow</th><th>Job</th><th class="num">Fee</th><th>Reference</th></tr></thead><tbody>
      ${state.cntrMovements.map((m) => `<tr><td>${esc(String(m.move_date).slice(0, 16).replace('T', ' '))}</td><td><b>${esc(m.container_no)}</b></td><td>${esc(m.movement_type.replace(/_/g, ' '))}</td><td>${esc(m.from_office_code || '—')} → ${esc(m.to_office_code || '—')}</td><td>${esc(m.from_depot_code || '—')} → ${esc(m.to_depot_code || '—')}</td><td>${esc(m.from_agent_code || '—')} → ${esc(m.to_agent_code || '—')}</td><td>${esc(m.job_no || '—')}</td><td class="num">${esc(money(m.fee_amount))}</td><td>${esc(m.reference_no || '—')}</td></tr>`).join('') || '<tr><td colspan="9">No movements posted yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Partner change history</h3><p style="color:#667;font-size:13px;margin:0 0 8px">Every movement or stock return that changed the container's owner or holding agent.</p><div class="scroll"><table><thead><tr><th>Changed at</th><th>Container</th><th>Role</th><th>From</th><th>To</th><th>Movement</th><th>Notes</th></tr></thead><tbody>
      ${state.cntrPartnerHistory.map((h) => `<tr><td>${esc(String(h.changed_at).slice(0, 16).replace('T', ' '))}</td><td><b>${esc(h.container_no)}</b></td><td><span class="pill">${esc(h.role)}</span></td><td>${esc(h.from_partner_code ? `${h.from_partner_code} — ${h.from_partner_name}` : '—')}</td><td>${esc(h.to_partner_code ? `${h.to_partner_code} — ${h.to_partner_name}` : '—')}</td><td>${esc(h.movement_type ? h.movement_type.replace(/_/g, ' ') : '—')}</td><td>${esc(h.notes || '—')}</td></tr>`).join('') || '<tr><td colspan="7">No partner changes recorded yet</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'depots') {
    body = `<div class="grid ops">
      ${opCard('cntrDepot', 'Add depot', 'Register a CY/CFS depot under a branch with contact details.', 'Add depot')}
    </div>
    <div class="card" style="margin-top:14px"><h3>Depot network</h3><div class="scroll"><table><thead><tr><th>Code</th><th>Name</th><th>Branch</th><th>Address</th><th>Contact</th><th>Active</th></tr></thead><tbody>
      ${state.cntrDepots.map((d) => `<tr><td><b>${esc(d.code)}</b></td><td>${esc(d.name)}</td><td>${esc(d.office_code)}</td><td>${esc(d.address || '—')}</td><td>${esc(d.contact || '—')}</td><td>${d.active ? '✓' : '—'}</td></tr>`).join('') || '<tr><td colspan="6">No depots registered yet</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'tasks') {
    body = `<div class="grid ops">
      ${opCard('cntrTask', 'Assign agent task', 'Pickup, delivery, stuffing, customs, empty return, inspection and more — per branch and agent.', 'Assign task')}
    </div>
    <div class="card" style="margin-top:14px"><h3>Agent task board</h3><div class="scroll"><table><thead><tr><th>Task</th><th>Container</th><th>Job</th><th>Branch</th><th>Agent</th><th>Type</th><th>Status</th><th>Due</th><th class="num">Fee</th><th>Actions</th></tr></thead><tbody>
      ${state.cntrTasks.map((x) => `<tr>
        <td><b>${esc(x.task_no)}</b></td><td>${esc(x.container_no)}</td><td>${esc(x.job_no || '—')}</td><td>${esc(x.office_code || '—')}</td><td>${esc(x.agent_code || '—')}</td><td>${esc(x.task_type.replace(/_/g, ' '))}</td>
        <td><span class="pill ${esc(x.status.toLowerCase())}">${esc(x.status.replace(/_/g, ' '))}</span></td><td>${esc(x.due_date || '—')}</td><td class="num">${esc(money(x.fee_amount))}</td>
        <td class="actions">${x.status === 'DONE' || x.status === 'CANCELLED' ? '—' : `<button class="btn quiet taskAct" data-id="${x.id}" data-status="IN_PROGRESS">Start</button><button class="btn taskAct" data-id="${x.id}" data-status="DONE">Complete</button>`}</td></tr>`).join('') || '<tr><td colspan="10">No agent tasks assigned yet</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'branches') {
    body = `<div class="card"><h3>Movements and tasks by branch</h3><div class="scroll"><table><thead><tr><th>Branch</th><th class="num">Containers</th><th class="num">Movements in</th><th class="num">Movements out</th><th class="num">Depots</th><th class="num">Tasks open</th><th class="num">Tasks done</th><th>Container status</th></tr></thead><tbody>
      ${state.cntrBranches.map((b) => `<tr><td><b>${esc(b.code)}</b> ${esc(b.name)}</td><td class="num">${b.containers}</td><td class="num">${b.movements_in}</td><td class="num">${b.movements_out}</td><td class="num">${b.depots}</td><td class="num">${b.tasks_open}</td><td class="num">${b.tasks_done}</td><td>${esc(Object.entries(b.container_status).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(' · ') || '—')}</td></tr>`).join('') || '<tr><td colspan="8">No branch data</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'owners') {
    body = `<div class="grid ops">
      ${opCard('cntrOwnerNew', 'Register owner', 'Lessor / owner master with lease rate, deposit and payment terms.', 'Register owner')}
      ${opCard('cntrOwnerCharge', 'Add owner charge', 'Lease, detention, damage, refund and other owner charges, optionally pushed to the Job ID.', 'Add charge')}
      ${opCard('cntrOwnerSettle', 'Settle / refund', 'Allocate a payment to an owner or receive a refund from an owner.', 'Post settlement')}
      ${opCard('cntrOwnerReturn', 'Return to owner stock', 'Close the job link, move the container into owner stock and post the refund or damage charge.', 'Return to stock')}
      ${opCard('cntrOwnerStatement', 'Owner statement', 'Stock, open balances, charges and settlements for one owner.', 'View statement')}
      ${opCard('cntrLeaseAccrue', 'Accrue lease rent', 'Monthly lease rent per container from the owner daily rate and the days held in the period. Idempotent per container and period.', 'Preview / post accrual')}
    </div>
    <div class="card" style="margin-top:14px"><h3>Container owners</h3><div class="scroll"><table><thead><tr><th>Code</th><th>Partner</th><th>Currency</th><th class="num">Lease/day</th><th class="num">Deposit</th><th class="num">Containers</th><th class="num">In stock</th><th class="num">Payable open</th><th class="num">Refundable open</th></tr></thead><tbody>
      ${state.cntrOwners.map((o) => `<tr><td><b>${esc(o.owner_code)}</b></td><td>${esc(o.partner_code)} — ${esc(o.partner_name)}</td><td>${esc(o.currency)}</td><td class="num">${esc(money(o.daily_lease_rate))}</td><td class="num">${esc(money(o.deposit_required))}</td><td class="num">${o.containers}</td><td class="num">${o.in_stock}</td><td class="num">${esc(money(o.payable_open))}</td><td class="num">${esc(money(o.refundable_open))}</td></tr>`).join('') || '<tr><td colspan="9">No owners registered yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px" id="leaseAccrualCard"><h3>Lease accrual — accrued vs charged</h3>
      ${(() => {
        const la = state.cntrLeaseAccrual;
        if (!la) return '<p class="delta">No lease accrual data yet.</p>';
        const sUm = la.summary || {};
        return `<p class="delta">Accrued <b>${esc(money(sUm.total_accrued))}</b> over ${sUm.accruals || 0} accrual(s) / ${sUm.containers || 0} container(s) / ${sUm.days || 0} day(s) · lease charges total <b>${esc(money(sUm.total_charged_lease))}</b> · open accrued <b>${esc(money(sUm.accrued_open))}</b> · manual lease charges <b>${esc(money(sUm.charged_manually))}</b></p>
        <div class="scroll"><table><thead><tr><th>Period</th><th class="num">Containers</th><th class="num">Days</th><th class="num">Accrued</th></tr></thead><tbody>
          ${(la.by_period || []).map((b) => `<tr><td><b>${esc(b.period)}</b></td><td class="num">${b.containers}</td><td class="num">${b.days}</td><td class="num">${esc(money(b.amount))}</td></tr>`).join('') || '<tr><td colspan="4">No lease accrued yet — run Accrue lease rent.</td></tr>'}
        </tbody></table></div>
        <div class="scroll" style="margin-top:10px"><table><thead><tr><th>Period</th><th>Container</th><th>Owner</th><th>Job</th><th>Agent</th><th>From</th><th>To</th><th class="num">Days</th><th class="num">Rate</th><th class="num">Amount</th><th>Charge</th></tr></thead><tbody>
          ${(la.accruals || []).slice(0, 30).map((a) => `<tr><td>${esc(a.period)}</td><td><b>${esc(a.container_no)}</b></td><td>${esc(a.owner_code)}</td><td>${esc(a.job_no || '—')}</td><td>${esc(a.agent_code || '—')}</td><td>${esc(String(a.holding_start).slice(0, 10))}</td><td>${esc(String(a.holding_end).slice(0, 10))}</td><td class="num">${a.days}</td><td class="num">${esc(money(a.daily_rate))}</td><td class="num">${esc(money(a.amount, a.currency))}</td><td><span class="pill ${esc(String(a.charge_status || '').toLowerCase())}">${esc(a.charge_status || '—')}</span></td></tr>`).join('') || '<tr><td colspan="11">No lease accrual rows yet</td></tr>'}
        </tbody></table></div>`;
      })()}
    </div>
    <div class="card" style="margin-top:14px"><h3>Owner charges & refunds</h3><div class="actions" style="margin-bottom:10px"><button class="btn quiet" id="cntrOwnerStmtCsv" type="button">Owner statement (PDF / CSV)</button></div><div class="scroll"><table><thead><tr><th>Date</th><th>Owner</th><th>Container</th><th>Job</th><th>Type</th><th>Direction</th><th class="num">Amount</th><th>Status</th><th class="num">Settled</th><th>Reference</th></tr></thead><tbody>
      ${state.cntrOwnerCharges.map((c) => `<tr><td>${esc(String(c.charge_date).slice(0, 10))}</td><td>${esc(c.owner_code)}</td><td>${esc(c.container_no || '—')}</td><td>${esc(c.job_no || '—')}</td><td>${esc(c.charge_type.replace(/_/g, ' '))}</td><td><span class="pill ${esc(c.direction.toLowerCase())}">${esc(c.direction.replace(/_/g, ' '))}</span></td><td class="num">${esc(money(c.amount, c.currency))}</td><td><span class="pill ${esc(c.status.toLowerCase())}">${esc(c.status)}</span></td><td class="num">${esc(money(c.settled_amount))}</td><td>${esc(c.reference_no || '—')}</td></tr>`).join('') || '<tr><td colspan="10">No owner charges yet</td></tr>'}</tbody></table></div></div>`;
  } else if (t === 'det') {
    body = `<div class="grid ops">
      ${opCard('cntrDetApply', 'Apply tariff to container', 'Auto-resolve the country/port tariff for a container, apply its free time and bill the DEM/DET to the owner (cost), the customer (SELL on the Job ID) or both.', 'Apply tariff')}
      ${opCard('cntrDetPreview', 'Preview container tariff', 'See which country/port tariff applies to a container and the resulting slab amount without posting.', 'Preview tariff')}
      ${opCard('cntrDetQuote', 'Quote demurrage / detention', 'Tiered free-time slabs by country and port, calculated per container.', 'Quote DEM/DET')}
      ${opCard('cntrDetCharge', 'Post DEM/DET to owner', 'Quote against a container and post the result as an owner charge on the Job ID.', 'Post to owner')}
      ${opCard('cntrDetSlab', 'Add slab', 'Register a country / port slab band with daily rate for demurrage or detention.', 'Add slab')}
    </div>
    <div class="card" style="margin-top:14px" id="detExposureTabCard"><h3>Free-time expiry alerts — estimated DEM/DET exposure</h3>
      ${(() => {
        const ex = state.cntrDetExposure;
        if (!ex) return '<p class="delta">Exposure data not loaded yet.</p>';
        const prm = state.cntrDetExposureParams || {};
        return `<p class="delta">As of <b>${esc(ex.as_of)}</b> · free time ending within <b>${ex.within_days}</b> day(s) or already overdue · <b>${ex.count}</b> container(s): ${ex.overdue_count} overdue, ${ex.due_soon_count} due soon · estimated exposure <b>${esc(money(ex.total_exposure_usd))} USD</b> (overdue part ${esc(money(ex.overdue_exposure_usd))} USD)${prm.include_all ? ' · including containers still within free time' : ''}${prm.charge_type ? ` · ${esc(prm.charge_type)} only` : ''}</p>
        <div class="actions" style="margin:6px 0 10px"><button class="btn quiet" id="detExposureEdit">Change window / filters</button>${prm.within_days !== undefined || prm.include_all || prm.charge_type || prm.as_of ? '<button class="btn quiet" id="detExposureReset">Reset filters</button>' : ''}</div>
        <div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Free until</th><th class="num">Days left</th><th class="num">Overdue days</th><th>Alert</th><th>Job</th><th>Branch</th><th>Country / port</th><th class="num">Est. exposure (USD)</th><th>Slab estimate</th><th>Actions</th></tr></thead><tbody>
          ${(ex.containers || []).map((x) => `<tr><td><b>${esc(x.container_no)}</b></td><td>${esc(x.container_type)}</td><td>${esc(String(x.status).replace(/_/g, ' '))}</td><td>${esc(x.free_until)}</td><td class="num">${x.days_left < 0 ? '—' : x.days_left}</td><td class="num">${x.overdue_days || 0}</td><td><span class="pill ${x.overdue ? 'HIGH' : 'MEDIUM'}">${esc(x.bucket.replace('_', ' '))}</span></td><td>${esc(x.job_no || '—')}</td><td>${esc(x.office_code || '—')}</td><td>${esc((x.legs || []).map((l) => `${l.country_code}/${l.port_code}`).filter((v, i, a) => a.indexOf(v) === i).join(' ') || '—')}</td><td class="num"><b>${esc(money(x.estimated_exposure_usd))}</b></td><td class="delta">${esc(x.pricing_note || (x.legs || []).map((l) => `${l.charge_type.slice(0, 3)} ${l.chargeable_days}d: ${(l.slab_breakdown || []).map((b) => `${b.days}d×${money(b.daily_rate)}`).join(' + ') || 'within free time'} = ${money(l.amount)} ${l.currency}`).join(' · ') || '—')}</td><td class="actions">${x.overdue ? `<button class="btn quiet detApplyFromExposure" data-id="${x.container_id}" data-no="${esc(x.container_no)}" data-type="${esc(x.container_type)}">Apply tariff</button>` : '—'}</td></tr>`).join('') || '<tr><td colspan="13">No containers are overdue or approaching free-time expiry.</td></tr>'}
        </tbody></table></div>`;
      })()}
    </div>
    <div class="card" style="margin-top:14px"><h3>Applied tariff register</h3><div class="scroll"><table><thead><tr><th>Applied no</th><th>Container</th><th>Owner</th><th>Type</th><th>Country / port</th><th>Period</th><th class="num">Free days</th><th class="num">Chargeable</th><th class="num">Total</th><th>Bill to</th><th>Customer charge (Job ccy)</th><th>Tariff / FX</th><th>Slabs applied</th><th>Status</th><th>Waiver</th><th>Job</th><th>Actions</th></tr></thead><tbody>
      ${state.cntrDetApplications.map((a) => `<tr><td style="white-space:nowrap"><b>${esc(a.applied_no)}</b></td><td>${esc(a.container_no)}</td><td>${esc(a.owner_code || '—')}</td><td>${esc(a.charge_type)}</td><td><b>${esc(a.country_code)}</b> / ${esc(a.port_code)}</td><td>${esc(String(a.start_date).slice(0, 10))} → ${esc(String(a.end_date).slice(0, 10))}</td><td class="num">${a.free_days}</td><td class="num">${a.chargeable_days}</td><td class="num">${esc(money(a.total, a.currency))}</td><td><span class="pill">${esc(a.bill_to || 'OWNER')}</span></td><td>${a.customer_charge_id ? `<b>${esc(a.customer_charge_code || '')}</b> ${esc(money(a.customer_charge_amount, a.customer_currency))} <span class="pill ${esc(String(a.customer_charge_status || '').toLowerCase())}">${esc(a.customer_charge_status || '')}</span>` : '—'}</td><td>${a.customer_charge_id && a.customer_tariff_currency ? `${esc(money(a.customer_tariff_amount, a.customer_tariff_currency))}${Number(a.customer_fx_rate) !== 1 ? ` × ${esc(String(Number(a.customer_fx_rate)))}` : ''}` : '—'}</td><td>${esc((Array.isArray(a.slabs_used) ? a.slabs_used : []).map((s) => `${s.days}d × ${money(s.daily_rate)}`).join(' + ') || '—')}</td><td><span class="pill ${esc(String(a.status).toLowerCase())}">${esc(a.status)}${a.charge_status ? ` · ${esc(a.charge_status)}` : ''}</span></td><td>${waiverCell(a)}</td><td class="actions">${a.customer_charge_id && !['INVOICED', 'CANCELLED'].includes(a.customer_charge_status) ? `<button class="btn quiet detInvoice" data-id="${a.id}">Invoice customer</button>` : (a.customer_charge_status === 'INVOICED' ? '✓ invoiced' : '—')}${waiverActions(a)}</td></tr>`).join('') || '<tr><td colspan="17">No tariffs applied to containers yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>DEM/DET slab register</h3><div class="scroll"><table><thead><tr><th>Country</th><th>Port</th><th>UN/LOCODE</th><th>Applies to</th><th>Container type</th><th class="num">From day</th><th class="num">To day</th><th class="num">Daily rate</th><th>Currency</th><th>Active</th></tr></thead><tbody>
      ${state.cntrDetSlabs.map((s) => `<tr><td><b>${esc(s.country_code)}</b> ${esc(s.country_name)}</td><td><b>${esc(s.port_code)}</b> ${esc(s.port_name)}</td><td>${esc(s.unlocode || '—')}</td><td>${esc(s.applies_to)}</td><td>${esc(s.container_type)}</td><td class="num">${s.from_day}</td><td class="num">${s.to_day ?? '∞'}</td><td class="num">${esc(money(s.daily_rate))}</td><td>${esc(s.currency)}</td><td>${s.active ? '✓' : '—'}</td></tr>`).join('') || '<tr><td colspan="10">No slabs configured</td></tr>'}</tbody></table></div></div>
    ${renderPendingWaiversCard()}`;
  } else if (t === 'damage') {
    body = `<div class="grid ops">
      ${opCard('cntrDamageNew', 'Record damage / repair', 'Log the damage, repair cost and recharge, and define who pays and who collects.', 'Record damage')}
    </div>
    <div class="card" style="margin-top:14px"><h3>Damage & repair register</h3><div class="scroll"><table><thead><tr><th>Record</th><th>Date</th><th>Container</th><th>Owner</th><th>Agent</th><th>Damage</th><th>Severity</th><th>Status</th><th class="num">Cost</th><th class="num">Revenue</th><th>Payer</th><th>Collector</th><th>Approval</th><th>Job</th><th>Actions</th></tr></thead><tbody>
      ${state.cntrDamage.map((d) => `<tr>
        <td style="white-space:nowrap"><b>${esc(d.record_no)}</b></td><td>${esc(String(d.report_date).slice(0, 10))}</td><td>${esc(d.container_no)}</td><td>${esc(d.owner_code || '—')}</td><td>${esc(d.agent_code || '—')}</td><td>${esc(d.damage_type.replace(/_/g, ' '))}</td><td>${esc(d.severity.replace(/_/g, ' '))}</td>
        <td><span class="pill ${esc(d.status.toLowerCase())}">${esc(d.status)}</span></td><td class="num">${esc(money(d.cost_amount, d.currency))}</td><td class="num">${esc(money(d.revenue_amount, d.currency))}</td>
        <td><span class="pill">${esc(d.payer_role)}</span></td><td><span class="pill">${esc(d.collector_role)}</span></td>
        <td>${damageApprovalCell(d)}</td><td>${esc(d.job_no || '—')}</td>
        <td class="actions">${d.status === 'SETTLED' || d.status === 'WAIVED' ? '—' : `${d.approval_status === 'PENDING' ? `<button class="btn dmgApprove" data-id="${d.id}">Approve</button><button class="btn quiet dmgReject" data-id="${d.id}">Reject</button>` : (d.approval_status === 'REJECTED' ? '<span class="pill HIGH">rejected — cannot post</span>' : `<button class="btn dmgPost" data-id="${d.id}">Post cost & revenue</button>`)}`}</td></tr>`).join('') || '<tr><td colspan="15">No damage or repair records yet</td></tr>'}</tbody></table></div></div>
    ${renderPendingDamageCard()}
    <div class="card" style="margin-top:14px"><h3>Cost & revenue by owner</h3><div class="scroll"><table><thead><tr><th>Owner</th><th>Partner</th><th class="num">Records</th><th class="num">Cost total</th><th class="num">Revenue total</th><th class="num">Cost borne by owner</th><th class="num">Revenue collected by owner</th></tr></thead><tbody>
      ${state.cntrDamageSummary.by_owner.map((o) => `<tr><td><b>${esc(o.owner_code)}</b></td><td>${esc(o.partner_code || '—')} ${esc(o.owner_name || '')}</td><td class="num">${o.records}</td><td class="num">${esc(money(o.cost_total))}</td><td class="num">${esc(money(o.revenue_total))}</td><td class="num">${esc(money(o.cost_paid_by_owner))}</td><td class="num">${esc(money(o.revenue_collected_by_owner))}</td></tr>`).join('') || '<tr><td colspan="7">No owner damage totals yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Cost & revenue by agent</h3><div class="scroll"><table><thead><tr><th>Agent</th><th class="num">Records</th><th class="num">Cost total</th><th class="num">Revenue total</th><th class="num">Recovered from agent</th><th class="num">Payable to agent</th></tr></thead><tbody>
      ${state.cntrDamageSummary.by_agent.map((a) => `<tr><td><b>${esc(a.agent_code)}</b> ${esc(a.agent_name || '')}</td><td class="num">${a.records}</td><td class="num">${esc(money(a.cost_total))}</td><td class="num">${esc(money(a.revenue_total))}</td><td class="num">${esc(money(a.recovered_from_agent))}</td><td class="num">${esc(money(a.payable_to_agent))}</td></tr>`).join('') || '<tr><td colspan="6">No agent damage totals yet</td></tr>'}</tbody></table></div></div>`;
  } else {
    const pr = state.cntrProjection;
    const prs = pr?.summary || {};
    const prPct = (v) => `${Number(v || 0).toFixed(1)}%`;
    const prMetric = (label, val, sub = '') => `<div class="card"><div class="metric-label">${esc(label)}</div><div class="metric">${esc(String(val))}</div>${sub ? `<div class="metric-label" style="margin-top:4px">${esc(sub)}</div>` : ''}</div>`;
    const prHead = '<tr><th>Required</th><th class="num">Assigned</th><th class="num">To source</th><th class="num">Available</th><th class="num">Exp. releases</th><th class="num">Supply</th><th class="num">Surplus</th><th class="num">Shortfall</th><th class="num">Coverage</th></tr>';
    const prCells = (b) => `<td class="num">${b.required}</td><td class="num">${b.assigned}</td><td class="num"><b>${b.demand}</b></td><td class="num">${b.available}</td><td class="num">${b.expected_releases}</td><td class="num">${b.supply}</td><td class="num">${b.surplus}</td><td class="num">${b.shortfall ? `<b>${b.shortfall}</b>` : 0}</td><td class="num">${prPct(b.coverage_pct)}</td>`;
    const prDecisions = Object.entries(prs.by_decision || {}).filter(([, n]) => n > 0);
    const prGeoRows = pr ? [
      ...(pr.by_continent || []).map((x) => ({ level: 'Continent', name: x.continent_name, b: x })),
      ...(pr.by_region || []).map((x) => ({ level: 'Region', name: `${x.region_name} (${x.continent_name})`, b: x })),
      ...(pr.by_country || []).map((x) => ({ level: 'Country', name: `${x.country_code} ${x.country_name}`, b: x })),
    ] : [];
    const projHtml = pr ? `
    <div class="card" id="bookingProjectionCard"><h3>Booking projection &amp; sourcing decision — surplus vs available stock</h3>
      <p style="color:#667;font-size:13px;margin:0 0 8px">Window ${esc(pr.params.from_date)} → ${esc(pr.params.to_date)} · holding ${pr.params.holding_days} day(s) · assumptions in USD (lease ${esc(String(pr.assumptions.lease_daily_rate))}/day from ${esc(pr.assumptions.lease_rate_source)}, rent ${esc(String(pr.assumptions.rent_daily_rate))}/day, purchase/one-way from history or defaults) <button class="btn quiet projRun" style="margin-left:8px">Projection settings</button></p>
      <div class="grid cards">
        ${prMetric('Jobs in window', prs.demand_jobs || 0, `${prs.open_jobs || 0} with open demand`)}
        ${prMetric('Containers to source', prs.demand || 0, `${prs.required || 0} required · ${prs.assigned || 0} assigned`)}
        ${prMetric('Available stock', prs.available_now || 0, `${prs.in_owner_stock || 0} in owner stock`)}
        ${prMetric('Expected releases', prs.expected_releases || 0, 'ETA inside window')}
        ${prMetric('Surplus', prs.surplus || 0, `${prPct(prs.coverage_pct)} coverage`)}
        ${prMetric('Shortfall', prs.shortfall || 0, `${prs.recommendation_count || 0} sourcing decision(s)`)}
      </div>
      <div style="margin-top:12px"><div class="metric-label" style="margin-bottom:6px">Sourcing mix</div>${prDecisions.map(([k, n]) => `<span class="pill ${k === 'USE_STOCK' ? 'POSTED' : 'WIP'}" style="margin-right:6px">${esc(String(k).replace('_', '-'))} ${n} unit(s)</span>`).join('') || '—'}</div>
    </div>
    <div class="card" style="margin-top:14px"><h3>Sourcing decision per shortfall — purchase / lease / rent / one-way</h3><div class="scroll"><table><thead><tr><th>Branch</th><th>Country / region</th><th>Type</th><th class="num">Shortfall</th><th>Recommended</th><th>Cost options (USD per unit)</th><th class="num">Total cost</th><th>Rationale</th></tr></thead><tbody>
      ${(pr.recommendations || []).map((r) => `<tr><td><b>${esc(r.office_code)}</b> ${esc(r.office_name)}</td><td>${esc(r.country_code)} ${esc(r.country_name)} · ${esc(r.region_name)}</td><td>${esc(r.container_type)}</td><td class="num"><b>${r.shortfall}</b></td><td><span class="pill WIP">${esc(r.recommended_label)}</span>${r.one_way_lane ? ' <span class="pill">ONE-WAY LANE</span>' : ''}</td><td>${(r.options || []).map((o) => `<span class="pill ${o.recommended ? 'POSTED' : ''}" title="${esc(o.notes)}">${esc(o.label)} ${esc(money(o.total_cost, 'USD'))}${o.eligible ? '' : ' ✕'}</span>`).join(' ')}</td><td class="num">${esc(money(r.total_cost, 'USD'))}</td><td style="font-size:12px;color:#556">${esc(r.rationale)}</td></tr>`).join('') || '<tr><td colspan="8">No shortfall — available stock covers every upcoming booking in this window</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Demand vs available stock by branch</h3><div class="scroll"><table><thead><tr><th>Branch</th><th>Country</th><th>Region</th><th>Continent</th>${prHead}</tr></thead><tbody>
      ${(pr.by_branch || []).map((b) => `<tr><td><b>${esc(b.office_code)}</b> ${esc(b.office_name)}</td><td>${esc(b.country_code)} ${esc(b.country_name)}</td><td>${esc(b.region_name)}</td><td>${esc(b.continent_name)}</td>${prCells(b)}</tr>`).join('') || '<tr><td colspan="13">No demand or stock in this window</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Demand &amp; supply by container type</h3><div class="scroll"><table><thead><tr><th>Container type</th>${prHead}</tr></thead><tbody>
      ${(pr.by_type || []).map((b) => `<tr><td><b>${esc(b.container_type)}</b></td>${prCells(b)}</tr>`).join('') || '<tr><td colspan="10">No container types in this window</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Projection by continent / region / country</h3><div class="scroll"><table><thead><tr><th>Level</th><th>Name</th>${prHead}</tr></thead><tbody>
      ${prGeoRows.map((x) => `<tr><td><span class="pill">${esc(x.level)}</span></td><td>${esc(x.name)}</td>${prCells(x.b)}</tr>`).join('') || '<tr><td colspan="11">No demand or stock in this window</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Monthly booking projection</h3><div class="scroll"><table><thead><tr><th>Month</th><th class="num">Jobs</th><th class="num">Open jobs</th><th class="num">Required</th><th class="num">Assigned</th><th class="num">To source</th><th class="num">Available now</th><th class="num">Exp. releases</th><th class="num">Surplus</th><th class="num">Shortfall</th></tr></thead><tbody>
      ${(pr.by_period || []).map((p) => `<tr><td><b>${esc(p.period)}</b></td><td class="num">${p.jobs}</td><td class="num">${p.open_jobs}</td><td class="num">${p.required}</td><td class="num">${p.assigned}</td><td class="num"><b>${p.demand}</b></td><td class="num">${p.available}</td><td class="num">${p.expected_releases}</td><td class="num">${p.surplus}</td><td class="num">${p.shortfall ? `<b>${p.shortfall}</b>` : 0}</td></tr>`).join('') || '<tr><td colspan="10">No upcoming container demand in this window</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Upcoming booking demand</h3><div class="scroll"><table><thead><tr><th>Job</th><th>Customer</th><th>Branch</th><th>Country</th><th>Demand date</th><th>ETD</th><th>Type(s)</th><th class="num">Required</th><th class="num">Assigned</th><th class="num">To source</th><th>Source</th><th>Destination</th></tr></thead><tbody>
      ${(pr.demand || []).map((j) => `<tr><td><b>${esc(j.job_no)}</b></td><td>${esc(j.customer_code)} — ${esc(j.customer_name)}</td><td>${esc(j.office_code)}</td><td>${esc(j.country_code)}</td><td>${esc(j.demand_date)}</td><td>${esc(j.etd || '—')}</td><td>${esc((j.types || []).join(', '))}</td><td class="num">${j.required}</td><td class="num">${j.assigned}</td><td class="num">${j.open ? `<b>${j.open}</b>` : 0}</td><td><span class="pill">${esc(String(j.source).replace(/_/g, ' '))}</span></td><td>${esc(j.destination || '—')}</td></tr>`).join('') || '<tr><td colspan="12">No upcoming container demand in this window</td></tr>'}</tbody></table></div></div>
    ${(pr.rebalance || []).length ? `<div class="card" style="margin-top:14px"><h3>Rebalance surplus stock before sourcing</h3><div class="scroll"><table><thead><tr><th>Type</th><th class="num">Units</th><th>From branch (surplus)</th><th>To branch (shortfall)</th><th>Note</th></tr></thead><tbody>
      ${pr.rebalance.map((r) => `<tr><td><b>${esc(r.container_type)}</b></td><td class="num">${r.units}</td><td>${esc(r.from_office_code)} (${esc(r.from_country_code)})</td><td>${esc(r.to_office_code)} (${esc(r.to_country_code)})</td><td>${esc(r.note)}</td></tr>`).join('')}</tbody></table></div></div>` : ''}` : '';
    const gs = state.cntrGlobalStock || { totals: {}, by_continent: [], by_region: [], by_country: [], by_branch: [], by_status: [] };
    const gt = gs.totals || {};
    const gpct = (v) => `${Number(v || 0).toFixed(1)}%`;
    const gMetric = (label, val, sub = '') => `<div class="card"><div class="metric-label">${esc(label)}</div><div class="metric">${esc(String(val))}</div>${sub ? `<div class="metric-label" style="margin-top:4px">${esc(sub)}</div>` : ''}</div>`;
    const gsHead = '<tr><th>Active</th><th class="num">Available</th><th class="num">Allocated</th><th class="num">Blocked</th><th class="num">Owner stock</th><th class="num">Avail. in stock</th><th class="num">With agent</th><th class="num">Share</th><th class="num">Availability</th><th class="num">Utilisation</th></tr>';
    const gsCells = (b) => `<td class="num"><b>${b.containers}</b></td><td class="num">${b.available}</td><td class="num">${b.allocated}</td><td class="num">${b.blocked}</td><td class="num">${b.in_owner_stock}</td><td class="num">${b.available_in_stock}</td><td class="num">${b.with_agent}</td><td class="num">${gpct(b.share_pct)}</td><td class="num">${gpct(b.availability_pct)}</td><td class="num">${gpct(b.utilisation_pct)}</td>`;
    body = `${projHtml}<div class="card" style="margin-top:14px" id="globalStockCard"><h3>Global container stock &amp; availability — by branch, country, region and continent</h3>
      <div class="grid cards">
        ${gMetric('Active containers', gt.containers || 0)}
        ${gMetric('Available', gt.available || 0, `${gpct(gt.availability_pct)} of fleet`)}
        ${gMetric('Allocated / in transit', gt.allocated || 0, `${gpct(gt.utilisation_pct)} utilisation`)}
        ${gMetric('Blocked (hold / damaged)', gt.blocked || 0)}
        ${gMetric('In owner stock', gt.in_owner_stock || 0, `${gt.available_in_stock || 0} available in stock`)}
        ${gMetric('With agent', gt.with_agent || 0)}
      </div>
      <div style="margin-top:12px"><div class="metric-label" style="margin-bottom:6px">Status mix</div>${(gs.by_status || []).filter((s) => s.containers > 0).map((s) => `<span class="pill ${esc(String(s.status).toLowerCase())}" style="margin-right:6px">${esc(String(s.status).replace(/_/g, ' '))} ${s.containers} · ${gpct(s.share_pct)}</span>`).join('') || '—'}</div>
    </div>
    <div class="card" style="margin-top:14px"><h3>Stock &amp; availability by continent</h3><div class="scroll"><table><thead><tr><th>Continent</th>${gsHead}</tr></thead><tbody>
      ${(gs.by_continent || []).map((b) => `<tr><td><b>${esc(b.continent_name)}</b> <span class="pill">${esc(b.continent_code)}</span></td>${gsCells(b)}</tr>`).join('') || `<tr><td colspan="11">No active containers</td></tr>`}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Stock &amp; availability by region</h3><div class="scroll"><table><thead><tr><th>Continent</th><th>Region</th>${gsHead}</tr></thead><tbody>
      ${(gs.by_region || []).map((b) => `<tr><td>${esc(b.continent_name)}</td><td><b>${esc(b.region_name)}</b> <span class="pill">${esc(b.region_code)}</span></td>${gsCells(b)}</tr>`).join('') || `<tr><td colspan="12">No active containers</td></tr>`}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Stock &amp; availability by country</h3><div class="scroll"><table><thead><tr><th>Continent</th><th>Region</th><th>Country</th>${gsHead}</tr></thead><tbody>
      ${(gs.by_country || []).map((b) => `<tr><td>${esc(b.continent_name)}</td><td>${esc(b.region_name)}</td><td><b>${esc(b.country_code)}</b> ${esc(b.country_name)}</td>${gsCells(b)}</tr>`).join('') || `<tr><td colspan="13">No active containers</td></tr>`}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Stock &amp; availability by branch</h3><div class="scroll"><table><thead><tr><th>Continent</th><th>Region</th><th>Country</th><th>Branch</th>${gsHead}</tr></thead><tbody>
      ${(gs.by_branch || []).map((b) => `<tr><td>${esc(b.continent_name)}</td><td>${esc(b.region_name)}</td><td>${esc(b.country_code)} ${esc(b.country_name)}</td><td><b>${esc(b.office_code)}</b> ${esc(b.office_name)}</td>${gsCells(b)}</tr>`).join('') || `<tr><td colspan="14">No active containers</td></tr>`}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Agent stock report</h3><div class="scroll"><table><thead><tr><th>Agent</th><th>Branch</th><th class="num">Containers held</th><th>Status breakdown</th></tr></thead><tbody>
      ${state.cntrAgentStock.map((a) => `<tr><td><b>${esc(a.agent_code)}</b> ${esc(a.agent_name)}</td><td>${esc(a.office_code)}</td><td class="num">${a.total}</td><td>${esc(Object.entries(a.by_status).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(' · '))}</td></tr>`).join('') || '<tr><td colspan="4">No agent stock yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Container owners report</h3><div class="scroll"><table><thead><tr><th>Owner</th><th>Partner</th><th class="num">Containers</th><th class="num">In stock</th><th class="num">Payable open</th><th class="num">Refundable open</th></tr></thead><tbody>
      ${state.cntrOwners.map((o) => `<tr><td><b>${esc(o.owner_code)}</b></td><td>${esc(o.partner_code)} — ${esc(o.partner_name)}</td><td class="num">${o.containers}</td><td class="num">${o.in_stock}</td><td class="num">${esc(money(o.payable_open))}</td><td class="num">${esc(money(o.refundable_open))}</td></tr>`).join('') || '<tr><td colspan="6">No owners yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Owner container register — current status</h3><div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Owner</th><th>Status</th><th>Branch</th><th>Depot</th><th>Agent</th><th>Job</th><th>Owner stock since</th><th>Last movement</th><th>Location</th></tr></thead><tbody>
      ${state.cntrOwnerContainers.map((c) => `<tr><td><b>${esc(c.container_no)}</b></td><td>${esc(c.container_type)}</td><td>${esc(c.owner_code || '—')} ${esc(c.owner_name || '')}</td><td><span class="pill ${esc(String(c.status).toLowerCase())}">${esc(String(c.status).replace(/_/g, ' '))}</span></td><td>${esc(c.office_code || '—')}</td><td>${esc(c.depot_code || '—')}</td><td>${esc(c.agent_code || '—')}</td><td>${esc(c.job_no || '—')}</td><td>${esc(c.owner_stock_since ? String(c.owner_stock_since).slice(0, 10) : '—')}</td><td>${esc(c.last_movement ? c.last_movement.replace(/_/g, ' ') : '—')}</td><td>${esc(c.last_location || '—')}</td></tr>`).join('') || '<tr><td colspan="11">No owner containers yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:14px"><h3>Container movement status</h3><div class="scroll"><table><thead><tr><th>Container</th><th>Type</th><th>Status</th><th>Branch</th><th>Depot</th><th>Agent</th><th>Owner</th><th>Job</th><th>Last movement</th><th>Last at</th><th>Owner stock</th></tr></thead><tbody>
      ${state.cntrMovementStatus.map((c) => `<tr><td><b>${esc(c.container_no)}</b></td><td>${esc(c.container_type)}</td><td><span class="pill ${esc(c.status.toLowerCase())}">${esc(c.status.replace(/_/g, ' '))}</span></td><td>${esc(c.office_code || '—')}</td><td>${esc(c.depot_code || '—')}</td><td>${esc(c.agent_code || '—')}</td><td>${esc(c.owner_partner_code || '—')}</td><td>${esc(c.job_no || '—')}</td><td>${esc(c.last_movement ? c.last_movement.replace(/_/g, ' ') : '—')}</td><td>${esc(c.last_movement_at ? String(c.last_movement_at).slice(0, 16).replace('T', ' ') : '—')}</td><td>${esc(c.owner_stock_since ? String(c.owner_stock_since).slice(0, 10) : '—')}</td></tr>`).join('') || '<tr><td colspan="11">No container status yet</td></tr>'}</tbody></table></div></div>`;
  }
  $('#view-containers').innerHTML = `
    <div class="page-head"><div><h1>Container Management</h1><p>Depot network, container movements and agent tasks — consolidated per branch and posted to the Job ID</p></div></div>
    <div class="tabs">${tabs.map(([k, l]) => `<button class="tab ${t === k ? 'active' : ''}" data-cntrtab="${k}">${esc(l)}</button>`).join('')}</div>
    ${body}`;
  $$('[data-cntrtab]').forEach((b) => b.onclick = () => { state.containerTab = b.dataset.cntrtab; renderContainers(); });
  const bind = (id, fn) => { const el = $(`#${id}`); if (el) el.onclick = fn; };
  const projBtn = $('.projRun');
  if (projBtn) projBtn.onclick = () => {
    const pp = state.cntrProjectionParams || {};
    const cur = state.cntrProjection?.params || {};
    formModal('Booking projection settings', [
      { id: 'from_date', label: 'Window from', type: 'date', value: pp.from_date || cur.from_date || TODAY() },
      { id: 'to_date', label: 'Window to', type: 'date', value: pp.to_date || cur.to_date || '' },
      { id: 'holding_days', label: 'Holding days per container', type: 'number', value: pp.holding_days ?? 30 },
      { id: 'lease_min_days', label: 'Minimum lease days', type: 'number', value: pp.lease_min_days ?? 30 },
      { id: 'one_way_days', label: 'One-way lease max days', type: 'number', value: pp.one_way_days ?? 14 },
      { id: 'rent_premium_pct', label: 'Rent premium over lease (%)', type: 'number', value: pp.rent_premium_pct ?? 25 },
      { id: 'lease_daily_rate', label: 'Lease USD/day (blank = owner rates)', type: 'number', value: pp.lease_daily_rate ?? '' },
      { id: 'rent_daily_rate', label: 'Rent USD/day (blank = lease + premium)', type: 'number', value: pp.rent_daily_rate ?? '' },
      { id: 'purchase_cost', label: 'Purchase USD (blank = history/default)', type: 'number', value: pp.purchase_cost ?? '' },
      { id: 'one_way_cost', label: 'One-way fee USD (blank = history/default)', type: 'number', value: pp.one_way_cost ?? '' },
    ], async (b) => {
      state.cntrProjectionParams = b;
      const r = await get('/api/containers/booking-projection' + projQuery());
      state.cntrProjection = r;
      return r;
    }, 'Run projection');
  };

  if (t === 'containers') { bind('cntrExportCsv', () => registerExportModal('containers')); bind('cntrImport', () => importModal('containers')); }
  if (t === 'containers') {
    const acqForm = () => formModal('Post acquisition cost', [
      { id: 'container_id', label: 'Container (with an acquisition journey)', type: 'select', options: cntrOpts() },
      { id: 'method', label: 'If purchase / exchange — paid by', type: 'select', options: [['CASH', 'Cash — Cr 1220 Bank (or bank account below)'], ['CREDIT', 'Credit — Cr 2100 Trade Accounts Payable']] },
      { id: 'bank_account_code', label: 'Bank account code (cash only, blank = 1220)', placeholder: '1220' },
      { id: 'posting_date', label: 'Posting date (blank = acquisition date)', type: 'date' },
      { id: 'due_date', label: 'Owner fee due date (one-way only)', type: 'date' },
      { id: 'reference_no', label: 'Reference (blank = OWF-<container>)' },
      { id: 'push_to_job', label: 'One-way fee: post to Job ID as COST', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/acquisition-cost', b), 'Post cost');
    bind('cntrAcqPost', acqForm);
    bind('cntrAcqPreview', () => formModal('Preview acquisition cost posting', [
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'method', label: 'If purchase / exchange — paid by', type: 'select', options: [['CASH', 'Cash — Cr 1220 Bank'], ['CREDIT', 'Credit — Cr 2100 AP']] },
      { id: 'posting_date', label: 'Posting date (blank = acquisition date)', type: 'date' },
    ], (b) => post('/api/containers/acquisition-cost/preview', b), 'Preview'));
    // One-way drop-off alerts: change the look-ahead window / allowance, or include containers still within the allowance.
    const dropOffModal = () => {
      const cur = state.cntrDropOffParams || {};
      formModal('One-way drop-off window', [
        { id: 'within_days', label: 'Drop-off due within (days)', type: 'number', value: cur.within_days === undefined ? 7 : cur.within_days },
        { id: 'allowed_days', label: 'Allowed days from acquisition to drop-off', type: 'number', value: cur.allowed_days === undefined ? 14 : cur.allowed_days },
        { id: 'as_of', label: 'As of date (blank = today)', type: 'date', value: cur.as_of || '' },
        { id: 'include_all', label: 'Also list containers still within the allowance', type: 'checkbox', value: !!cur.include_all },
      ], async (body) => {
        const numOr = (v, d) => { const n = v === '' || v === undefined || v === null ? d : Number(v); return Number.isFinite(n) ? n : d; };
        state.cntrDropOffParams = { within_days: numOr(body.within_days, 7), allowed_days: numOr(body.allowed_days, 14), as_of: body.as_of || '', include_all: !!body.include_all };
        await refresh(); // the lists are loaded when the result dialog (formModal) paints them
        const ow = state.cntrDropOff || {};
        return { within_days: ow.within_days, allowed_days: ow.allowed_days, as_of: ow.as_of || null, count: ow.count ?? null, overdue_count: ow.overdue_count ?? null, due_soon_count: ow.due_soon_count ?? null, at_dropoff_count: ow.at_dropoff_count ?? null, containers: (ow.containers || []).map((x) => ({ container_no: x.container_no, bucket: x.bucket, dropoff_due_date: x.dropoff_due_date, days_left: x.days_left, overdue_days: x.overdue_days, return_office_code: x.return_office_code })) };
      }, 'Apply filters');
    };
    bind('cntrDropOffEdit', dropOffModal);
    bind('cntrDropOffReset', async () => { state.cntrDropOffParams = {}; (await refresh())(); toast('Drop-off filters reset'); });
  }
  if (t === 'owners') bind('cntrOwnerStmtCsv', () => formModal('Owner statement (printable / PDF / CSV)', [{ id: 'owner_id', label: 'Owner', type: 'select', options: ownerOpts() }], (b) => ownerStatementModal(b.owner_id), 'Open statement'));
  if (t === 'containers') bind('cntrNew', () => formModal('Register container', [
    { id: 'container_no', label: 'Container no', placeholder: 'MSCU1234567' },
    { id: 'container_type', label: 'Type', type: 'select', options: [['20GP', '20GP'], ['40GP', '40GP'], ['40HC', '40HC'], ['45HC', '45HC'], ['20RF', '20RF'], ['40RF', '40RF'], ['LCL', 'LCL'], ['OTHER', 'OTHER']] },
    { id: 'owner_type', label: 'Owner', type: 'select', options: [['LEASED', 'Leased'], ['OWNED', 'Owned'], ['CUSTOMER', 'Customer']] },
    { id: 'owner_partner_id', label: 'Owner partner', type: 'select', options: [['', '— none —'], ...state.meta.partners.map((p) => [p.id, `${p.code} — ${p.name}`])] },
    { id: 'status', label: 'Status', type: 'select', options: ['AVAILABLE', 'AT_DEPOT', 'GATED_OUT', 'IN_TRANSIT', 'AT_CUSTOMS', 'AT_FACILITY', 'EMPTY_RETURNED', 'HOLD', 'DAMAGED', 'RETIRED'].map((v) => [v, v.replace(/_/g, ' ')]) },
    { id: 'current_office_id', label: 'Branch', type: 'select', options: officeOpts() },
    { id: 'current_depot_id', label: 'Depot', type: 'select', options: cntrDepotOpts() },
    { id: 'current_agent_id', label: 'Agent / holder', type: 'select', options: cntrAgentOpts() },
    { id: 'shipment_id', label: 'Job', type: 'select', options: shipmentWithNone() },
    { id: 'last_location', label: 'Last location' },
    { id: 'seal_no', label: 'Seal no' },
    { id: 'free_until', label: 'Free until', type: 'date' },
    { id: 'notes', label: 'Notes', type: 'textarea' },
  ], (b) => post('/api/containers', b), 'Register container'));
  bind('cntrJourneyStart', () => formModal('Start container journey', [
    { id: 'container_no', label: 'Container no', placeholder: 'MSCU1234567' },
    { id: 'container_type', label: 'Type', type: 'select', options: [['20GP', '20GP'], ['40GP', '40GP'], ['40HC', '40HC'], ['45HC', '45HC'], ['20RF', '20RF'], ['40RF', '40RF'], ['LCL', 'LCL'], ['OTHER', 'OTHER']] },
    { id: 'acquisition_type', label: 'Acquired by', type: 'select', options: [['PURCHASE', 'Purchase'], ['EXCHANGE', 'Exchange'], ['LEASE', 'Lease'], ['ONE_WAY', 'One-way lease']] },
    { id: 'acquisition_date', label: 'Acquisition date', type: 'date', value: TODAY() },
    { id: 'partner_id', label: 'Lessor / seller / exchange partner', type: 'select', options: [['', '— none —'], ...state.meta.partners.map((p) => [p.id, `${p.code} — ${p.name}`])] },
    { id: 'current_office_id', label: 'Pick-up branch', type: 'select', options: officeOpts() },
    { id: 'current_depot_id', label: 'Pick-up depot', type: 'select', options: cntrDepotOpts() },
    { id: 'return_office_id', label: 'One-way drop-off branch', type: 'select', options: [['', '— n/a —'], ...officeOpts()] },
    { id: 'current_agent_id', label: 'Agent / holder', type: 'select', options: cntrAgentOpts() },
    { id: 'acquisition_location', label: 'Pick-up location' },
    { id: 'acquisition_ref', label: 'Contract / exchange ref' },
    { id: 'acquisition_cost', label: 'Acquisition cost', type: 'number', value: 0 },
    { id: 'acquisition_currency', label: 'Currency', type: 'select', options: ccyOpts() },
    { id: 'status', label: 'Status', type: 'select', options: ['AVAILABLE', 'AT_DEPOT', 'GATED_OUT', 'IN_TRANSIT', 'AT_CUSTOMS', 'AT_FACILITY', 'EMPTY_RETURNED', 'HOLD', 'DAMAGED'].map((v) => [v, v.replace(/_/g, ' ')]) },
    { id: 'last_location', label: 'Last location' },
    { id: 'notes', label: 'Notes', type: 'textarea' },
  ], (b) => post('/api/containers/journey/start', b), 'Start journey'));
  $$('.cntrJourney').forEach((b) => b.onclick = async () => {
    try { journeyModal(await get(`/api/containers/journey/${b.dataset.id}`)); } catch (e) { toast(e.message, 'error'); }
  });
  bind('cntrBackfill', async () => {
    const dialogSeq = modal.seq; // the result dialog only replaces the dialog that was open at click time
    try { const r = await post('/api/containers/backfill', {}); if (modal.seq === dialogSeq) withDialog(() => resultModal('Sync containers from bookings', r)); else refreshAndPaint().catch(() => {}); } catch (e) { toast(e.message, 'error'); }
  });

  if (t === 'movements') bind('cntrMove', () => formModal('Post container movement', [
    { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
    { id: 'movement_type', label: 'Movement', type: 'select', options: ['GATE_IN', 'GATE_OUT', 'LOADING', 'DISCHARGE', 'TRANSFER', 'DEPOT_IN', 'DEPOT_OUT', 'AGENT_HANDOVER', 'EMPTY_RETURN', 'CUSTOMS_HOLD', 'RELEASE', 'INSPECTION'].map((v) => [v, v.replace(/_/g, ' ')]) },
    { id: 'move_date', label: 'Date', type: 'date', value: TODAY() },
    { id: 'from_office_id', label: 'From branch', type: 'select', options: [['', '— none —'], ...officeOpts()] },
    { id: 'to_office_id', label: 'To branch', type: 'select', options: [['', '— none —'], ...officeOpts()] },
    { id: 'from_depot_id', label: 'From depot', type: 'select', options: cntrDepotOpts() },
    { id: 'to_depot_id', label: 'To depot', type: 'select', options: cntrDepotOpts() },
    { id: 'from_agent_id', label: 'From agent', type: 'select', options: cntrAgentOpts() },
    { id: 'to_agent_id', label: 'To agent', type: 'select', options: cntrAgentOpts() },
    { id: 'to_owner_id', label: 'New owner (if changed)', type: 'select', options: cntrAgentOpts() },
    { id: 'shipment_id', label: 'Job', type: 'select', options: shipmentWithNone() },
    { id: 'reference_no', label: 'Reference / DO / BL' },
    { id: 'seal_no', label: 'Seal no' },
    { id: 'charge_code', label: 'Charge code', type: 'select', options: cntrChargeOpts() },
    { id: 'fee_amount', label: 'Fee (job currency)', type: 'number', value: 0 },
    { id: 'last_location', label: 'Last location' },
    { id: 'notes', label: 'Notes', type: 'textarea' },
  ], (b) => post('/api/containers/movements', b), 'Post movement'));

  if (t === 'depots') bind('cntrDepot', () => formModal('Add depot', [
    { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts() },
    { id: 'code', label: 'Depot code', placeholder: 'JEA-CY1' },
    { id: 'name', label: 'Depot name' },
    { id: 'address', label: 'Address' },
    { id: 'contact', label: 'Contact' },
    { id: 'active', label: 'Active', type: 'checkbox', value: true },
  ], (b) => post('/api/containers/depots', b), 'Add depot'));

  if (t === 'owners') {
    bind('cntrOwnerNew', () => formModal('Register container owner', [
      { id: 'partner_id', label: 'Owner partner', type: 'select', options: cntrAgentOpts().filter(([v]) => v !== '') },
      { id: 'owner_code', label: 'Owner code (blank = auto)', placeholder: 'OWN-MSC' },
      { id: 'currency', label: 'Settlement currency', type: 'select', options: ccyOpts() },
      { id: 'payment_terms', label: 'Payment terms (days)', type: 'number', value: 30 },
      { id: 'daily_lease_rate', label: 'Daily lease rate', type: 'number', value: 0 },
      { id: 'lease_start_date', label: 'Lease start date (blank = from container journey/stock)', type: 'date' },
      { id: 'deposit_required', label: 'Deposit required', type: 'number', value: 0 },
      { id: 'active', label: 'Active', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/owners', b), 'Register owner'));

    bind('cntrOwnerCharge', () => formModal('Add owner charge / refund', [
      { id: 'owner_id', label: 'Owner', type: 'select', options: ownerOpts() },
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'shipment_id', label: 'Job', type: 'select', options: shipmentWithNone() },
      { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts() },
      { id: 'charge_type', label: 'Charge type', type: 'select', options: ['LEASE_RENT', 'DETENTION', 'DEMURRAGE', 'DAMAGE', 'REPAIR', 'CLEANING', 'LOST_SEAL', 'STORAGE', 'HANDLING', 'DEPOSIT', 'REFUND', 'OTHER'].map((v) => [v, v.replace(/_/g, ' ')]) },
      { id: 'direction', label: 'Direction', type: 'select', options: [['TO_OWNER', 'Payable / refundable TO owner'], ['FROM_OWNER', 'Refundable FROM owner to us']] },
      { id: 'amount', label: 'Amount', type: 'number', value: 0 },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'charge_date', label: 'Charge date', type: 'date', value: TODAY() },
      { id: 'due_date', label: 'Due date', type: 'date' },
      { id: 'reference_no', label: 'Reference' },
      { id: 'charge_code', label: 'Job charge code', type: 'select', options: cntrChargeOpts() },
      { id: 'push_to_job', label: 'Post to Job ID', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/owner-charges', b), 'Add charge'));

    bind('cntrOwnerSettle', () => formModal('Settle / refund owner charges', [
      { id: 'owner_id', label: 'Owner', type: 'select', options: ownerOpts() },
      { id: 'direction', label: 'Direction', type: 'select', options: [['TO_OWNER', 'Pay TO owner'], ['FROM_OWNER', 'Receive refund FROM owner']] },
      { id: 'amount', label: 'Settlement amount', type: 'number', value: 0 },
      { id: 'settlement_date', label: 'Date', type: 'date', value: TODAY() },
      { id: 'charge_ids', label: 'Charge IDs (blank = all open)', placeholder: 'e.g. 1,2,3' },
      { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts() },
      { id: 'reference_no', label: 'Payment / refund ref' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/owner-settlements', b), 'Post settlement'));

    bind('cntrOwnerReturn', () => formModal('Return container to owner stock', [
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'owner_id', label: 'Owner (blank = from container)', type: 'select', options: [['', '— from container —'], ...ownerOpts()] },
      { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts() },
      { id: 'depot_id', label: 'Depot / yard', type: 'select', options: cntrDepotOpts() },
      { id: 'return_date', label: 'Return date', type: 'date', value: TODAY() },
      { id: 'condition', label: 'Condition', type: 'select', options: [['GOOD', 'Good — deposit refund'], ['DAMAGED', 'Damaged — charge to owner job']] },
      { id: 'direction', label: 'Refund direction', type: 'select', options: [['FROM_OWNER', 'Owner refunds us'], ['TO_OWNER', 'We pay owner']] },
      { id: 'amount', label: 'Refund / damage amount', type: 'number', value: 0 },
      { id: 'reference_no', label: 'Return reference' },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/owner-stock-return', b), 'Return to stock'));

    bind('cntrOwnerStatement', () => formModal('Owner statement', [
      { id: 'owner_id', label: 'Owner', type: 'select', options: ownerOpts() },
    ], (b) => ownerStatementModal(b.owner_id), 'Print / save PDF'));


    bind('cntrLeaseAccrue', () => formModal('Accrue lease rent for a period', [
      { id: 'period', label: 'Period (YYYY-MM, blank = this month)', placeholder: '2026-02' },
      { id: 'owner_id', label: 'Owner (blank = all owners)', type: 'select', options: [['', '— all owners —'], ...ownerOpts()] },
      { id: 'container_id', label: 'Container (blank = all containers)', type: 'select', options: [['', '— all containers —'], ...cntrOpts()] },
      { id: 'charge_start', label: 'Charge from (optional, overrides start)', type: 'date' },
      { id: 'charge_end', label: 'Charge to (optional, overrides end)', type: 'date' },
      { id: 'office_id', label: 'Branch for the charge (blank = container branch)', type: 'select', options: [['', '— container branch —'], ...officeOpts()] },
      { id: 'push_to_job', label: 'Push to Job ID as COST when the container is on a job', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], async (b) => {
      const out = await post('/api/containers/lease-accrual', b);
      state.cntrLeaseResult = out;
      return out;
    }, 'Post accrual'));
  }

  if (t === 'det') {
    bind('cntrDetApply', () => formModal('Apply DEM/DET tariff to container', [
      ...(officeScoped() ? [] : [{ id: 'office_id', label: 'Office (blank = container office)', type: 'select', options: [['', '— container / job office —'], ...officeOpts()] }]),
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'charge_type', label: 'Charge type', type: 'select', options: [['DETENTION', 'Detention'], ['DEMURRAGE', 'Demurrage']] },
      { id: 'start_date', label: 'Start date (blank = container free-until)', type: 'date' },
      { id: 'end_date', label: 'End date (blank = today)', type: 'date' },
      { id: 'free_days', label: 'Free days (blank = from container)', type: 'number', value: '' },
      { id: 'country_code', label: 'Country (blank = auto)', type: 'select', options: [['', '— auto from container —'], ...detCountryOpts()] },
      { id: 'port_code', label: 'Port (blank = auto)', type: 'select', options: [['', '— auto from job/branch —'], ...detPortOpts()] },
      { id: 'containers', label: 'Containers', type: 'number', value: 1 },
      { id: 'owner_id', label: 'Owner (blank = from container)', type: 'select', options: [['', '— from container —'], ...ownerOpts()] },
      { id: 'shipment_id', label: 'Job (blank = from container)', type: 'select', options: shipmentWithNone() },
      { id: 'bill_to', label: 'Bill DEM/DET to', type: 'select', options: [['OWNER', 'Owner — cost / refund'], ['CUSTOMER', 'Customer — SELL on Job ID'], ['BOTH', 'Both — owner cost + customer SELL']] },
      { id: 'direction', label: 'Direction (owner leg)', type: 'select', options: [['TO_OWNER', 'Payable TO owner'], ['FROM_OWNER', 'Refundable FROM owner']] },
      { id: 'due_date', label: 'Due date', type: 'date' },
      { id: 'reference_no', label: 'Reference' },
      { id: 'push_to_job', label: 'Post to Job ID', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/det-apply', b), 'Apply tariff'));

    bind('cntrDetPreview', () => formModal('Preview applicable container tariff', [
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'charge_type', label: 'Charge type', type: 'select', options: [['DETENTION', 'Detention'], ['DEMURRAGE', 'Demurrage']] },
      { id: 'start_date', label: 'Start date (blank = container free-until)', type: 'date' },
      { id: 'end_date', label: 'End date (blank = today)', type: 'date' },
      { id: 'free_days', label: 'Free days (blank = from container)', type: 'number', value: '' },
      { id: 'country_code', label: 'Country (blank = auto)', type: 'select', options: [['', '— auto from container —'], ...detCountryOpts()] },
      { id: 'port_code', label: 'Port (blank = auto)', type: 'select', options: [['', '— auto from job/branch —'], ...detPortOpts()] },
      { id: 'containers', label: 'Containers', type: 'number', value: 1 },
    ], (b) => post('/api/containers/det-preview', b), 'Preview tariff'));

    bind('cntrDetQuote', () => formModal('Quote demurrage / detention', detSlabFields(), (b) => post('/api/containers/det-quote', b), 'Quote DEM/DET'));

    bind('cntrDetCharge', () => formModal('Post demurrage / detention to owner', detSlabFields([
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'owner_id', label: 'Owner (blank = from container)', type: 'select', options: [['', '— from container —'], ...ownerOpts()] },
      { id: 'shipment_id', label: 'Job', type: 'select', options: shipmentWithNone() },
      { id: 'direction', label: 'Direction', type: 'select', options: [['TO_OWNER', 'Payable TO owner'], ['FROM_OWNER', 'Refundable FROM owner']] },
      { id: 'due_date', label: 'Due date', type: 'date' },
      { id: 'reference_no', label: 'Reference' },
      { id: 'push_to_job', label: 'Post to Job ID', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ]), (b) => post('/api/containers/det-owner-charge', b), 'Post to owner'));

    bind('cntrDetSlab', () => formModal('Add DEM/DET slab', [
      { id: 'country_code', label: 'Country code', placeholder: 'AE' },
      { id: 'country_name', label: 'Country name', placeholder: 'United Arab Emirates' },
      { id: 'port_code', label: 'Port code', placeholder: 'AUH' },
      { id: 'port_name', label: 'Port name', placeholder: 'Abu Dhabi' },
      { id: 'applies_to', label: 'Applies to', type: 'select', options: [['DEMURRAGE', 'Demurrage'], ['DETENTION', 'Detention']] },
      { id: 'container_type', label: 'Container type', type: 'select', options: ['ALL', '20GP', '40GP', '40HC', '45HC', '20RF', '40RF'].map((v) => [v, v]) },
      { id: 'from_day', label: 'From day', type: 'number', value: 1 },
      { id: 'to_day', label: 'To day (blank = open)', type: 'number', value: '' },
      { id: 'daily_rate', label: 'Daily rate', type: 'number', value: 0 },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'active', label: 'Active', type: 'checkbox', value: true },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/det-slabs', b), 'Add slab'));

    $$('.detInvoice').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const app = state.cntrDetApplications.find((x) => x.id === Number(id)) || {};
      formModal(`Invoice customer DEM/DET — ${app.applied_no || ''}`, [
        { id: 'override', label: 'Manager override (negative margin)', type: 'checkbox', value: false },
      ], (body) => post(`/api/containers/det-applications/${id}/invoice`, body), 'Invoice customer');
    });

    // Free-time expiry alerts: change the look-ahead window / filters, or jump straight to applying the tariff.
    const detExposureModal = () => {
      const cur = state.cntrDetExposureParams || {};
      formModal('Free-time expiry window', [
        { id: 'within_days', label: 'Free time ending within (days)', type: 'number', value: cur.within_days === undefined ? 7 : cur.within_days },
        { id: 'as_of', label: 'As of date (blank = today)', type: 'date', value: cur.as_of || '' },
        { id: 'charge_type', label: 'Charge type', type: 'select', options: [['', 'Demurrage + detention'], ['DEMURRAGE', 'Demurrage only'], ['DETENTION', 'Detention only']], value: cur.charge_type || '' },
        { id: 'include_all', label: 'Also list containers still within free time', type: 'checkbox', value: !!cur.include_all },
      ], async (body) => {
        const wd = body.within_days === '' || body.within_days === undefined || body.within_days === null ? 7 : Number(body.within_days);
        state.cntrDetExposureParams = { within_days: Number.isFinite(wd) ? wd : 7, as_of: body.as_of || '', charge_type: body.charge_type || '', include_all: !!body.include_all };
        await refresh(); // the lists are loaded when the result dialog (formModal) paints them
        const ex = state.cntrDetExposure || null;
        return { within_days: state.cntrDetExposureParams.within_days, charge_type: state.cntrDetExposureParams.charge_type || 'ALL', as_of: ex?.as_of || null, count: ex?.count ?? null, overdue_count: ex?.overdue_count ?? null, due_soon_count: ex?.due_soon_count ?? null, total_exposure_usd: ex?.total_exposure_usd ?? null, overdue_exposure_usd: ex?.overdue_exposure_usd ?? null, containers: (ex?.containers || []).map((x) => ({ container_no: x.container_no, bucket: x.bucket, days_left: x.days_left, overdue_days: x.overdue_days, estimated_exposure_usd: x.estimated_exposure_usd })) };
      }, 'Apply filters');
    };
    bind('detExposureEdit', detExposureModal);
    bind('detExposureReset', async () => { state.cntrDetExposureParams = {}; (await refresh())(); toast('Free-time filters reset'); });
    $$('.detApplyFromExposure').forEach((b) => b.onclick = () => {
      const containerId = Number(b.dataset.id);
      const legs = (state.cntrDetExposure?.containers || []).find((x) => x.container_id === containerId)?.legs || [];
      const type = legs[0]?.charge_type || 'DEMURRAGE';
      formModal(`Apply DEM/DET tariff — ${b.dataset.no}`, [
        { id: 'container_id', label: 'Container', type: 'select', options: [[containerId, `${b.dataset.no} (${b.dataset.type})`]], value: containerId },
        { id: 'charge_type', label: 'Charge type', type: 'select', options: [['DETENTION', 'Detention'], ['DEMURRAGE', 'Demurrage']], value: type },
        { id: 'start_date', label: 'Start date (blank = container free-until)', type: 'date' },
        { id: 'end_date', label: 'End date (blank = today)', type: 'date' },
        { id: 'free_days', label: 'Free days (blank = from container)', type: 'number', value: '' },
        { id: 'country_code', label: 'Country (blank = auto)', type: 'select', options: [['', '— auto from container —'], ...detCountryOpts()] },
        { id: 'port_code', label: 'Port (blank = auto)', type: 'select', options: [['', '— auto from job/branch —'], ...detPortOpts()] },
        { id: 'containers', label: 'Containers', type: 'number', value: 1 },
        { id: 'bill_to', label: 'Bill DEM/DET to', type: 'select', options: [['OWNER', 'Owner — cost / refund'], ['CUSTOMER', 'Customer — SELL on Job ID'], ['BOTH', 'Both — owner cost + customer SELL']] },
        { id: 'direction', label: 'Direction (owner leg)', type: 'select', options: [['TO_OWNER', 'Payable TO owner'], ['FROM_OWNER', 'Refundable FROM owner']] },
        { id: 'due_date', label: 'Due date', type: 'date' },
        { id: 'reference_no', label: 'Reference' },
        { id: 'push_to_job', label: 'Post to Job ID', type: 'checkbox', value: true },
        { id: 'notes', label: 'Notes', type: 'textarea' },
      ], (body) => post('/api/containers/det-apply', { ...body, container_id: containerId, charge_type: body.charge_type }), 'Apply tariff');
    });

    // ---- waiver / reduction workflow (maker-checker)
    $$('.detWaive').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const app = state.cntrDetApplications.find((x) => x.id === Number(id)) || {};
      formModal(`Request DEM/DET waiver — ${app.applied_no || ''}`, [
        { id: 'mode', label: 'Waive', type: 'select', options: [['FULL', 'Full waiver — waive the whole open owner charge'], ['PARTIAL', 'Partial reduction — waive a specific amount']], value: 'FULL' },
        { id: 'amount', label: 'Reduction amount (PARTIAL only)', type: 'number', value: '' },
        { id: 'reason', label: 'Reason (required)', type: 'textarea' },
      ], (body) => post(`/api/containers/det-applications/${id}/waive`, body), 'Request waiver');
    });
    $$('.detWaiveApprove').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const app = state.cntrDetApplications.find((x) => x.id === Number(id)) || (state.cntrDetWaivers?.pending || []).find((x) => x.id === Number(id)) || {};
      formModal(`Approve waiver — ${app.applied_no || ''}`, [
        { id: 'note', label: 'Manager note', type: 'textarea' },
      ], (body) => post(`/api/containers/det-applications/${id}/waive/approve`, body), 'Approve waiver');
    });
    $$('.detWaiveReject').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const app = state.cntrDetApplications.find((x) => x.id === Number(id)) || (state.cntrDetWaivers?.pending || []).find((x) => x.id === Number(id)) || {};
      formModal(`Reject waiver — ${app.applied_no || ''}`, [
        { id: 'note', label: 'Rejection reason', type: 'textarea' },
      ], (body) => post(`/api/containers/det-applications/${id}/waive/reject`, body), 'Reject waiver');
    });
  }

  if (t === 'damage') {
    bind('cntrDamageNew', () => formModal('Record container damage / repair', [
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'owner_id', label: 'Owner (blank = from container)', type: 'select', options: [['', '— from container —'], ...ownerOpts()] },
      { id: 'agent_partner_id', label: 'Agent (blank = current holder)', type: 'select', options: cntrAgentOpts() },
      { id: 'shipment_id', label: 'Job', type: 'select', options: shipmentWithNone() },
      ...(officeScoped() ? [] : [{ id: 'office_id', label: 'Branch (blank = job / container branch)', type: 'select', options: [['', '— job / container branch —'], ...officeOpts()] }]),
      { id: 'report_date', label: 'Report date', type: 'date', value: TODAY() },
      { id: 'damage_type', label: 'Damage type', type: 'select', options: ['DENT', 'CRACK', 'HOLE', 'CORROSION', 'LEAK', 'BROKEN_DOOR', 'BROKEN_LOCK', 'FLOOR_DAMAGE', 'CLEANING', 'LOST_SEAL', 'OTHER'].map((v) => [v, v.replace(/_/g, ' ')]) },
      { id: 'severity', label: 'Severity', type: 'select', options: ['MINOR', 'MAJOR', 'TOTAL_LOSS'].map((v) => [v, v.replace(/_/g, ' ')]) },
      { id: 'description', label: 'Description', type: 'textarea' },
      { id: 'location', label: 'Location' },
      { id: 'status', label: 'Status', type: 'select', options: ['REPORTED', 'ASSESSED', 'APPROVED', 'IN_REPAIR', 'REPAIRED'].map((v) => [v, v.replace(/_/g, ' ')]) },
      { id: 'repair_vendor', label: 'Repair vendor / workshop' },
      { id: 'currency', label: 'Currency', type: 'select', options: ccyOpts() },
      { id: 'cost_amount', label: 'Repair cost', type: 'number', value: 0 },
      { id: 'revenue_amount', label: 'Recharge / revenue', type: 'number', value: 0 },
      { id: 'payer_role', label: 'Who pays the cost', type: 'select', options: [['OWNER', 'Owner — recovered from owner'], ['AGENT', 'Agent — recovered from agent'], ['COMPANY', 'Company — our own cost']] },
      { id: 'collector_role', label: 'Who collects the revenue', type: 'select', options: [['COMPANY', 'Company — we recharge the Job'], ['OWNER', 'Owner — owner collects (payable to owner)'], ['AGENT', 'Agent — agent collects (payable to agent)']] },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/damage-repairs', b), 'Record damage'));

    $$('.dmgPost').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const rec = state.cntrDamage.find((x) => x.id === Number(id)) || {};
      formModal(`Post cost & revenue — ${rec.record_no || ''}`, [
        { id: 'notes', label: 'Posting notes', type: 'textarea', value: rec.notes || '' },
      ], (body) => post(`/api/containers/damage-repairs/${id}/post`, body), 'Post cost & revenue');
    });

    // ---- manager approval for damage / repair records above the USD threshold (maker-checker)
    $$('.dmgApprove').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const rec = state.cntrDamage.find((x) => x.id === Number(id)) || (state.cntrDamageApprovals?.pending || []).find((x) => x.id === Number(id)) || {};
      formModal(`Approve damage repair — ${rec.record_no || ''}`, [
        { id: 'note', label: 'Manager note', type: 'textarea' },
      ], (body) => post(`/api/containers/damage-repairs/${id}/approve`, body), 'Approve damage repair');
    });
    $$('.dmgReject').forEach((b) => b.onclick = () => {
      const id = b.dataset.id;
      const rec = state.cntrDamage.find((x) => x.id === Number(id)) || (state.cntrDamageApprovals?.pending || []).find((x) => x.id === Number(id)) || {};
      formModal(`Reject damage repair — ${rec.record_no || ''}`, [
        { id: 'note', label: 'Rejection reason', type: 'textarea' },
      ], (body) => post(`/api/containers/damage-repairs/${id}/reject`, body), 'Reject damage repair');
    });
  }

  if (t === 'tasks') {
    bind('cntrTask', () => formModal('Assign agent task', [
      { id: 'container_id', label: 'Container', type: 'select', options: cntrOpts() },
      { id: 'office_id', label: 'Branch', type: 'select', options: officeOpts() },
      { id: 'agent_id', label: 'Agent', type: 'select', options: cntrAgentOpts().filter(([v]) => v !== '') },
      { id: 'task_type', label: 'Task', type: 'select', options: ['PICKUP', 'DELIVERY', 'STUFFING', 'DESTUFFING', 'CUSTOMS_CLEARANCE', 'EMPTY_RETURN', 'INSPECTION', 'REPAIR', 'DOCUMENTATION'].map((v) => [v, v.replace(/_/g, ' ')]) },
      { id: 'status', label: 'Status', type: 'select', options: [['OPEN', 'Open'], ['ASSIGNED', 'Assigned'], ['IN_PROGRESS', 'In progress']] },
      { id: 'due_date', label: 'Due date', type: 'date' },
      { id: 'shipment_id', label: 'Job', type: 'select', options: shipmentWithNone() },
      { id: 'reference_no', label: 'Reference' },
      { id: 'charge_code', label: 'Charge code', type: 'select', options: cntrChargeOpts() },
      { id: 'fee_amount', label: 'Fee if completed', type: 'number', value: 0 },
      { id: 'notes', label: 'Notes', type: 'textarea' },
    ], (b) => post('/api/containers/tasks', b), 'Assign task'));

    $$('.taskAct').forEach((b) => b.onclick = async () => {
      const id = b.dataset.id, status = b.dataset.status;
      const dialog = modal.seq; // the dialog token this click belongs to (nothing may replace a dialog opened meanwhile)
      if (status === 'DONE') {
        const task = state.cntrTasks.find((x) => x.id === Number(id)) || {};
        formModal(`Complete task ${task.task_no || ''}`, [
          { id: 'fee_amount', label: 'Fee (job currency)', type: 'number', value: task.fee_amount || 0 },
          { id: 'charge_code', label: 'Charge code', type: 'select', options: cntrChargeOpts(), value: task.charge_code || 'OPT' },
          { id: 'notes', label: 'Completion notes', type: 'textarea', value: task.notes || '' },
        ], (body) => post(`/api/containers/tasks/${id}/status`, { ...body, status: 'DONE' }), 'Complete task');
        return;
      }
      try { const r = await post(`/api/containers/tasks/${id}/status`, { status }); if (modal.seq === dialog) withDialog(() => resultModal('Task updated', r)); else refreshAndPaint().catch(() => {}); }
      catch (e) { toast(e.message, 'error'); }
    });
  }
}

// ---------------------------------------------------------------- COMMAND BAR / KEYS
async function runCommand() {
  const input = $('#cmd'), status = $('#cmd-status'), text = input.value.trim();
  if (!text) return;
  status.innerHTML = '<span class="spinner"></span> interpreting';
  try {
    const result = await post('/api/ai/draft', { text });
    if (result.skill) {
      status.textContent = `skill: ${result.skill}`;
      const detail = result.preview || result.statement || result.summary || result.agents || result.containers || result.records || result.partner_history || result.application || result.shipment || null;
      modal(result.title || 'AI copilot skill', `<p>${esc(result.message || '')}</p>${detail ? `<pre>${esc(JSON.stringify(detail, null, 2))}</pre>` : ''}`, [{ label: 'Close', class: 'quiet', run: closeModal }]);
      await refresh();
      return;
    }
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
        const dialogSeq = modal.seq; // the draft dialog this confirm belongs to
        try { const r = await post('/api/ai/confirm', { draft: d }); if (modal.seq !== dialogSeq) return; closeModal(); withDialog(() => modal('Posted', `<pre>${esc(JSON.stringify(r, null, 2))}</pre>`, [{ label: 'Done', class: 'quiet', run: closeModal }])); }
        catch (e) { if (modal.seq === dialogSeq) toast(e.message, 'error'); }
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
  // A forced initial-password change is the only modal that blocks hotkeys; ordinary form modals still let
  // you switch views with number keys (closing the modal first) so the keyboard-first workflow is preserved.
  if (typing) return;
  if (!$('#modal').classList.contains('hidden')) {
    if (state.mustChangePending || state.me?.must_change_password) return;
    closeModal();
  }
  if (e.key === '/') { e.preventDefault(); $('#cmd').focus(); return; }
  if (/^[1-9]$/.test(e.key)) { setView(['dashboard', 'shipments', 'voucher', 'settlement', 'bank', 'reports', 'governance', 'operations', 'containers'][Number(e.key) - 1]); return; }
  if (e.key.toLowerCase() === 'r') { refreshAndPaint().catch((err) => toast(err.message, 'error')); return; }
  if (state.view === 'shipments' && (e.key === 'j' || e.key === 'k')) {
    e.preventDefault();
    state.shipmentIndex = Math.max(0, Math.min(state.shipments.length - 1, state.shipmentIndex + (e.key === 'j' ? 1 : -1)));
    renderShipments(); return;
  }
  if (e.key === 'Enter' && state.view === 'shipments') { e.preventDefault(); loadShipment(state.shipments[state.shipmentIndex]?.job_no); }
});

boot();
