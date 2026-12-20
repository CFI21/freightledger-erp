// CSV imports (Phase 5 "Carrier / agent EDI & imports"): bulk-load master registers from a CSV file.
//   - det-slabs   : DEM/DET tariff slabs (cntr_det_slabs)                -> master permission
//   - bookings    : freight bookings -> jobs via createFreightBooking     -> write permission
//   - containers  : container lists linked to jobs (cntr_containers.shipment_id) -> write permission
// Every importer is a dry-run preview first (validate every row, change nothing) and then commits with
// `commit: true`. Each row runs in its own savepoint so a bad row is reported in `errors[]` / `skipped[]`
// without rolling back the rows around it.
import { fail } from '../core/db.mjs';
import { audit } from '../core/gl.mjs';
import { createFreightBooking } from './ops.mjs';
import { attachContainerToJob, listJobContainers, syncJobContainerSummary } from './containers.mjs';
import { createSlab, listSlabs } from './detention_demurrage.mjs';

export const IMPORT_KINDS = ['det-slabs', 'bookings', 'containers'];
const MAX_ROWS = 2000;
const DET_TYPES = ['DEMURRAGE', 'DETENTION'];
const CONTAINER_TYPES = ['20GP', '40GP', '40HC', '45HC', '20RF', '40RF', 'LCL', 'OTHER'];
const CONTAINER_STATUSES = ['AVAILABLE', 'AT_DEPOT', 'GATED_OUT', 'IN_TRANSIT', 'AT_CUSTOMS', 'AT_FACILITY', 'EMPTY_RETURNED', 'HOLD', 'DAMAGED', 'RETIRED'];
const MODES = { SEA: 'SEA', AIR: 'AIR', LOGISTICS: 'LOGISTICS', ROAD: 'LOGISTICS', WM: 'WM', WAREHOUSE: 'WM', CUSTOMS: 'CUSTOMS' };

// ---------------------------------------------------------------- CSV parsing (RFC 4180)
/** Split CSV text into rows of cells: quoted fields, doubled quotes, embedded commas / line breaks, CRLF or LF.
 * Strips the UTF-8 BOM. A blank line yields an empty row (dropped by the importer). */
export function parseCsv(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (inQuotes) fail(422, 'CSV is malformed: a quoted field is not closed');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const normHeader = (h) => String(h ?? '').trim().toLowerCase().replace(/[\s\-/]+/g, '_').replace(/[^a-z0-9_]/g, '');
/** Parse CSV text with a header row into { headers, rows: [{ line, data: { header: value } }] }. Blank lines are skipped.
 * Unknown columns are accepted and ignored; missing required columns fail with 422. */
function readTable(text, required) {
  if (!String(text ?? '').trim()) fail(422, 'CSV content is empty');
  const raw = parseCsv(text);
  if (!raw.length) fail(422, 'CSV content is empty');
  const headers = raw[0].map(normHeader);
  const missing = required.filter((h) => !headers.includes(h));
  if (missing.length) fail(422, `CSV header is missing required column(s): ${missing.join(', ')}. Required: ${required.join(', ')}`);
  const rows = [];
  for (let i = 1; i < raw.length; i++) {
    const cells = raw[i];
    if (cells.every((c) => String(c).trim() === '')) continue; // blank line
    if (cells.length > headers.length && cells.slice(headers.length).some((c) => String(c).trim() !== '')) {
      rows.push({ line: i + 1, _error: `row has ${cells.length} cells but the header has ${headers.length} columns` });
      continue;
    }
    const data = {};
    headers.forEach((h, j) => { if (h) data[h] = String(cells[j] ?? '').trim(); });
    // Tolerate spreadsheet-exported booleans (TRUE / FALSE, 1 / 0) on the boolean columns.
    for (const h of ['use_rate_card', 'override', 'active']) {
      if (data[h] !== undefined && /^(true|false|yes|no|1|0)$/i.test(data[h])) data[h] = /^(true|yes|1)$/i.test(data[h]) ? 'TRUE' : 'FALSE';
    }
    rows.push({ line: i + 1, data });
  }
  if (!rows.length) fail(422, 'CSV has a header but no data rows');
  if (rows.length > MAX_ROWS) fail(422, `CSV has ${rows.length} rows; the limit is ${MAX_ROWS} rows per import`);
  return { headers, rows };
}

// ---------------------------------------------------------------- shared validation helpers
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v) => {
  if (!ISO_DATE.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
};
const isInt = (v) => /^-?\d+$/.test(String(v));
const isNonNeg = (v) => /^\d+(\.\d+)?$/.test(String(v)) && Number(v) >= 0;
const upper = (v) => String(v ?? '').trim().toUpperCase();
/** DATE columns come back as a JS Date (or an ISO string depending on the driver): compare as YYYY-MM-DD. */
const dateOnly = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '').slice(0, 10));

/** Resolve a partner reference from a cell: partner code, exact name, numeric id, or a unique name fragment.
 * `filter` narrows the lookup (customers for bookings, vendors / carriers / agents for carriers and owners).
 * Returns the partner row, or `{ _wrong_role: true }` when a partner with that code / name exists but is filtered
 * out of the pool, or null when nothing matches. A bare number that is not a partner id is never guessed as a
 * name fragment (a random reference number must not silently resolve to an unrelated partner). */
async function findPartner(tx, value, filter = null) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  const all = await tx.q(`SELECT id, code, name, partner_type, is_dual_role, office_id, currency, credit_limit FROM partners ORDER BY id`);
  const pool = filter ? all.filter(filter) : all;
  const up = v.toUpperCase();
  const isNum = /^\d+$/.test(v);
  const nameOf = (p) => String(p.name).toUpperCase();
  let hit = pool.find((p) => String(p.code).toUpperCase() === up) || pool.find((p) => nameOf(p) === up);
  if (!hit && isNum) hit = pool.find((p) => Number(p.id) === Number(v));
  if (!hit && !isNum) { const part = pool.filter((p) => nameOf(p).includes(up)); if (part.length === 1) hit = part[0]; }
  if (hit) return hit;
  const byKey = all.find((p) => String(p.code).toUpperCase() === up || nameOf(p) === up);
  if (byKey) return { ...byKey, _wrong_role: true }; // right partner, wrong role (e.g. a vendor used as the customer)
  if (isNum) { const byId = all.find((p) => Number(p.id) === Number(v)); if (byId) return { ...byId, _wrong_role: true }; }
  return null;
}
const partnerLabel = (p) => `${p.code} — ${p.name}`;

// ---------------------------------------------------------------- result shape
function summarize(kind, total, dryRun, rows, extra = {}) {
  const created = rows.filter((r) => r.status === 'created').length;
  const updated = rows.filter((r) => r.status === 'updated').length;
  const skipped = rows.filter((r) => r.status === 'skipped').length;
  const failed = rows.filter((r) => r.status === 'error').length;
  const valid = rows.filter((r) => r.status === 'valid' || r.status === 'created' || r.status === 'updated').length;
  return {
    kind, dry_run: dryRun, total, valid, created: dryRun ? 0 : created, updated: dryRun ? 0 : updated, skipped, failed,
    ok: failed === 0,
    summary: dryRun
      ? `${valid} of ${total} row(s) are valid — nothing was written (preview)`
      : `${created} created, ${updated} updated, ${skipped} skipped, ${failed} failed (of ${total})`,
    rows, ...extra,
  };
}

// ---------------------------------------------------------------- 1. DEM/DET tariff slabs
const SLAB_REQUIRED = ['country_code', 'country_name', 'port_code', 'port_name', 'applies_to', 'from_day', 'daily_rate'];
const SLAB_OPTIONAL = ['container_type', 'to_day', 'currency', 'active', 'notes', 'unlocode'];
export const SLAB_TEMPLATE = ['country_code', 'country_name', 'port_code', 'port_name', 'applies_to', 'container_type', 'from_day', 'to_day', 'daily_rate', 'currency', 'active', 'unlocode', 'notes']
  .join(',') + '\r\nAE,United Arab Emirates,JEA,Jebel Ali,DEMURRAGE,40HC,1,5,80,USD,TRUE,AEJEA,example row\r\n';

export async function importDetSlabs(tx, p, user) {
  const dryRun = p.commit !== true;
  const { rows } = readTable(p.csv, SLAB_REQUIRED);
  const existing = await listSlabs(tx, { limit: 100000 });
  const seen = new Set(existing.map((s) => `${s.country_code}|${s.port_code}|${s.applies_to}|${s.container_type}|${Number(s.from_day)}`));
  const out = [];
  for (const r of rows) {
    if (r._error) { out.push({ line: r.line, status: 'error', error: r._error }); continue; }
    const d = r.data;
    const country = upper(d.country_code);
    const port = upper(d.port_code);
    const appliesTo = upper(d.applies_to);
    const type = upper(d.container_type) || 'ALL';
    const fromDay = Number(d.from_day);
    const toDayTxt = d.to_day ?? '';
    const toDay = toDayTxt === '' ? null : Number(toDayTxt);
    const currency = upper(d.currency) || 'USD';
    const unlocode = upper(d.unlocode) || null;
    const active = !/^(false|0|no|n|inactive)$/i.test(d.active ?? '');
    const errs = [];
    if (!/^[A-Z]{2}$/.test(country)) errs.push('country_code must be a 2-letter ISO country code');
    if (!d.country_name) errs.push('country_name is required');
    if (!/^[A-Z0-9]{3,5}$/.test(port)) errs.push('port_code must be 3-5 letters/digits (e.g. JEA)');
    if (!d.port_name) errs.push('port_name is required');
    if (!DET_TYPES.includes(appliesTo)) errs.push('applies_to must be DEMURRAGE or DETENTION');
    if (type !== 'ALL' && !CONTAINER_TYPES.includes(type)) errs.push(`container_type must be ALL or one of ${CONTAINER_TYPES.join(', ')}`);
    if (!isInt(d.from_day) || fromDay < 1) errs.push('from_day must be a whole number >= 1');
    if (toDayTxt !== '' && (!isInt(toDayTxt) || toDay < fromDay)) errs.push('to_day must be blank or a whole number >= from_day');
    if (!isNonNeg(d.daily_rate)) errs.push('daily_rate must be a non-negative number');
    if (unlocode && !/^[A-Z]{2}[A-Z0-9]{3}$/.test(unlocode)) errs.push('unlocode must be 5 characters (e.g. AEJEA)');
    if (!/^[A-Z]{3}$/.test(currency)) errs.push('currency must be a 3-letter ISO code');
    const input = { country_code: country, country_name: d.country_name, port_code: port, port_name: d.port_name, applies_to: appliesTo, container_type: type, from_day: fromDay, to_day: toDay, daily_rate: d.daily_rate, currency, active, unlocode, notes: d.notes || null };
    if (errs.length) { out.push({ line: r.line, status: 'error', error: errs.join('; '), data: { country_code: country, port_code: port, applies_to: appliesTo, container_type: type, from_day: d.from_day } }); continue; }
    const label = `${country} ${port} ${appliesTo} ${type} day ${fromDay}${toDay != null ? '-' + toDay : '+'} @ ${d.daily_rate} ${currency}`;
    const key = `${country}|${port}|${appliesTo}|${type}|${fromDay}`;
    if (seen.has(key)) { out.push({ line: r.line, status: 'skipped', reason: 'duplicate: a slab with the same country / port / type / container / from_day already exists', label }); continue; }
    if (dryRun) { seen.add(key); out.push({ line: r.line, status: 'valid', new: true, label }); continue; }
    try {
      const slab = await tx.atomic(async () => {
        const s = await createSlab(tx, input);
        if (unlocode) await tx.run(`UPDATE cntr_det_slabs SET unlocode=$2 WHERE id=$1`, [s.id, unlocode]);
        return s;
      });
      seen.add(key);
      out.push({ line: r.line, status: 'created', id: slab.id, label });
    } catch (e) { out.push({ line: r.line, status: 'error', error: e.message, label }); }
  }
  if (!dryRun) await audit(tx, null, 'IMPORT_DET_SLABS', user?.id, null, { total: rows.length, created: out.filter((r) => r.status === 'created').length, failed: out.filter((r) => r.status === 'error').length }, `CSV import DEM/DET slabs (${p.filename || 'pasted'})`);
  return summarize('det-slabs', rows.length, dryRun, out, { columns: [...SLAB_REQUIRED, ...SLAB_OPTIONAL] });
}

// ---------------------------------------------------------------- 2. Bookings (create jobs)
const BOOKING_REQUIRED = ['mode', 'customer'];
const BOOKING_OPTIONAL = ['customer_ref', 'direction', 'service_type', 'office', 'pol', 'pod', 'shipper', 'consignee', 'notify_party', 'carrier', 'vessel_flight', 'voyage', 'mbl_no', 'hbl_no', 'awb_no', 'container_type', 'containers', 'packages', 'gross_weight', 'volume_cbm', 'chargeable_weight', 'cargo_desc', 'incoterm', 'currency', 'fx_rate', 'est_sell_freight', 'est_buy_freight', 'est_sell_local', 'est_buy_local', 'booking_date', 'etd', 'eta', 'notes', 'use_rate_card', 'override'];
export const BOOKING_TEMPLATE = ['mode', 'customer', 'direction', 'pol', 'pod', 'carrier', 'containers', 'container_type', 'packages', 'gross_weight', 'volume_cbm', 'cargo_desc', 'currency', 'est_sell_freight', 'est_buy_freight', 'booking_date']
  .join(',') + '\r\nSEA,CUS-ALN,EXPORT,Jebel Ali,Rotterdam,VEN-MSC,MSCU1234567 40HC,40HC,120,18500,28,General cargo,USD,2500,1900,2026-05-10\r\nAIR,CUS-ALN,EXPORT,DXB,AMS,VEN-EMIR,,,10,450,1.2,Documents,USD,900,600,2026-05-10\r\n';
const MODE_SERVICES = { AIR: ['AIR'], SEA: ['OCEAN_FCL', 'OCEAN_LCL'], LOGISTICS: ['ROAD'], WM: ['WAREHOUSE'], CUSTOMS: ['CUSTOMS'] };

/** Bookings CSV -> jobs. Each row goes through createFreightBooking (the same path as the Create Job form):
 * credit gate, duplicate-container guard and the SELL-before-COST margin guard all apply per row. When a row
 * is credit-blocked the failed attempt rolls back on its own savepoint (no orphan job), then the row is
 * optionally retried with a manager override and reported either way. */
export async function importBookings(tx, p, user) {
  const dryRun = p.commit !== true;
  const { rows } = readTable(p.csv, BOOKING_REQUIRED);
  const offices = await tx.q(`SELECT id, code, name FROM offices ORDER BY id`);
  const isCustomer = (x) => String(x.partner_type).toUpperCase() === 'CUSTOMER' || x.is_dual_role === true;
  const isVendor = (x) => ['VENDOR', 'SUB_AGENT', 'OVERSEAS_PARTNER'].includes(String(x.partner_type).toUpperCase());
  const isApprover = ['MANAGER', 'ADMIN'].includes(String(user?.role || ''));
  const findOffice = (v) => {
    const up = upper(v);
    return offices.find((o) => upper(o.code) === up || upper(o.name) === up) || offices.find((o) => /^\d+$/.test(v) && Number(o.id) === Number(v)) || null;
  };
  const out = [];
  for (const r of rows) {
    if (r._error) { out.push({ line: r.line, status: 'error', error: r._error }); continue; }
    const d = r.data;
    const errs = [];
    const rawMode = upper(d.mode);
    const mode = MODES[rawMode];
    if (!mode) errs.push(`mode must be one of ${['SEA', 'AIR', 'LOGISTICS', 'WM', 'CUSTOMS'].join(', ')}`);
    const direction = upper(d.direction) || 'EXPORT';
    if (!['IMPORT', 'EXPORT'].includes(direction)) errs.push('direction must be IMPORT or EXPORT');
    // customer (code, exact name, id or unique name fragment); customer_ref is the customer's own PO / reference kept on the job.
    let customer = null;
    if (!d.customer) errs.push('customer is required');
    else {
      const cust = await findPartner(tx, d.customer, isCustomer);
      if (!cust) errs.push(`customer "${d.customer}" not found (use the customer code, name or id)`);
      else if (cust._wrong_role) errs.push(`partner "${d.customer}" is not a customer`);
      else customer = cust;
    }
    if (d.customer_ref && !d.notes) d.notes = `Customer ref: ${d.customer_ref}`;
    let carrier = null;
    if (d.carrier) {
      const c = await findPartner(tx, d.carrier, isVendor);
      if (!c) errs.push(`carrier "${d.carrier}" not found`);
      else if (c._wrong_role) errs.push(`carrier "${d.carrier}" is not a vendor / carrier / agent`);
      else carrier = c;
    }
    // Office: explicit column > the customer's home office > the first office. A scoped user may only book their own office.
    let office = null;
    if (d.office) {
      office = findOffice(d.office);
      if (!office) errs.push(`office "${d.office}" not found`);
    } else if (customer) {
      office = offices.find((o) => Number(o.id) === Number(customer.office_id)) || null;
      if (!office && customer._wrong_role) office = null;
    }
    if (!office && !d.office && customer && !customer._wrong_role) office = offices[0] || null;
    if (!office && !d.office && !customer) errs.push('no office available');
    if (office && user && String(user.role) !== 'ADMIN' && user.office_id != null && Number(office.id) !== Number(user.office_id)) errs.push(`office ${office.code} is not your office`);
    const serviceType = upper(d.service_type) || null;
    if (serviceType && mode && !MODE_SERVICES[mode].includes(serviceType)) errs.push(`service_type ${serviceType} is not valid for ${mode} (use ${MODE_SERVICES[mode].join(' / ')})`);
    const ctype = upper(d.container_type) || null;
    if (ctype && !CONTAINER_TYPES.includes(ctype)) errs.push(`container_type must be one of ${CONTAINER_TYPES.join(', ')}`);
    let containerList = null;
    if (mode === 'SEA' && d.containers) {
      // Either a structured list (one entry per line: "MSCU1234567 40HC | SEAL | NOTE") or a plain list of numbers
      // separated by commas / semicolons / spaces ("MSCU1234567, TCLU7654321"). A plain list is pre-checked token by
      // token so every typo is reported at once; a structured line is validated by normalizeContainerList itself.
      const lines = d.containers.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const structured = lines.length > 1 || lines.some((l) => l.includes('|'));
      if (structured) containerList = lines;
      else {
        const tokens = upper(d.containers).split(/[\s,;]+/).filter(Boolean);
        const bad = tokens.filter((t) => !/^[A-Z]{2,5}\d{4,8}$/.test(t));
        if (bad.length) errs.push(...bad.map((t) => `containers: "${t}" is not a valid ISO container number (e.g. MSCU1234567)`));
        else containerList = tokens.join(', ');
      }
    }
    for (const k of ['packages', 'gross_weight', 'volume_cbm', 'chargeable_weight', 'est_sell_freight', 'est_buy_freight', 'est_sell_local', 'est_buy_local']) {
      if (d[k] !== '' && d[k] !== undefined && !isNonNeg(d[k])) errs.push(`${k} must be a non-negative number`);
    }
    if (d.packages && isNonNeg(d.packages) && !isInt(d.packages)) errs.push('packages must be a whole number');
    const currency = upper(d.currency) || 'USD';
    if (!/^[A-Z]{3}$/.test(currency)) errs.push('currency must be a 3-letter ISO code');
    if (d.fx_rate && !(isNonNeg(d.fx_rate) && Number(d.fx_rate) > 0)) errs.push('fx_rate must be a positive number');
    const bookingDate = d.booking_date || '';
    if (bookingDate && !validDate(bookingDate)) errs.push('booking_date must be YYYY-MM-DD');
    for (const k of ['etd', 'eta']) if (d[k] && !validDate(d[k])) errs.push(`${k} must be YYYY-MM-DD`);
    const preview = { mode: rawMode, direction, customer: customer && !customer._wrong_role ? partnerLabel(customer) : (d.customer || ''), route: `${d.pol || '—'} → ${d.pod || '—'}`, carrier: carrier?.name || null, currency, containers: d.containers || null, booking_date: bookingDate || null };
    if (errs.length) { out.push({ line: r.line, status: 'error', error: errs.join('; '), data: preview }); continue; }
    const body = {
      mode, direction, service_type: serviceType || undefined, customer_id: customer.id, office_id: office.id,
      carrier_id: carrier?.id || null, pol: d.pol || null, pod: d.pod || null, shipper: d.shipper || null, consignee: d.consignee || null,
      notify_party: d.notify_party || null, vessel_flight: d.vessel_flight || null, voyage: d.voyage || null, mbl_no: d.mbl_no || null,
      hbl_no: d.hbl_no || null, awb_no: d.awb_no || null, container_type: ctype || undefined, containers: containerList || undefined,
      packages: d.packages === '' ? undefined : d.packages === '0' ? 0 : Number(d.packages), gross_weight: d.gross_weight || undefined, volume_cbm: d.volume_cbm || undefined,
      chargeable_weight: d.chargeable_weight || undefined, cargo_desc: d.cargo_desc || null, incoterm: d.incoterm || null, currency,
      fx_rate: d.fx_rate || undefined, est_sell_freight: d.est_sell_freight || undefined, est_buy_freight: d.est_buy_freight || undefined,
      est_sell_local: d.est_sell_local || undefined, est_buy_local: d.est_buy_local || undefined,
      booking_date: bookingDate || undefined, etd: d.etd || undefined, eta: d.eta || undefined, notes: d.notes || undefined,
      use_rate_card: !/^(false|0|no)$/i.test(d.use_rate_card || ''),
    };
    if (dryRun) { out.push({ line: r.line, status: 'valid', new: true, data: preview }); continue; }
    const wantOverride = /^(true|1|yes|y)$/i.test(d.override || '');
    const runOne = (override) => tx.atomic(() => createFreightBooking(tx, override ? { ...body, override: true } : body, user));
    let res;
    try { res = await runOne(false); }
    catch (e) {
      if (wantOverride && /^CREDIT_BLOCK/.test(String(e.message || '')) && isApprover) {
        try { res = await runOne(true); } catch (e2) { out.push({ line: r.line, status: 'error', error: e2.message, data: preview }); continue; }
      } else { out.push({ line: r.line, status: 'error', error: e.message, data: preview }); continue; }
    }
    const sell = (res.charges || []).filter((c) => c.layer === 'SELL').length;
    const cost = (res.charges || []).filter((c) => c.layer === 'COST').length;
    out.push({ line: r.line, status: 'created', job_no: res.shipment.job_no, shipment_id: res.shipment.id, charges: (res.charges || []).length, containers: (res.container_list || []).length, label: `${res.shipment.job_no} · ${preview.customer} · ${preview.route} · ${sell} sell / ${cost} cost estimate line(s)` });
  }
  if (!dryRun) await audit(tx, null, 'IMPORT_BOOKINGS', user?.id, null, { total: rows.length, created: out.filter((r) => r.status === 'created').length, failed: out.filter((r) => r.status === 'error').length }, `CSV import bookings (${p.filename || 'pasted'})`);
  return summarize('bookings', rows.length, dryRun, out, { columns: [...BOOKING_REQUIRED, ...BOOKING_OPTIONAL] });
}

// ---------------------------------------------------------------- 3. Container lists linked to jobs
const CONTAINER_REQUIRED = ['job_no', 'container_no'];
const CONTAINER_OPTIONAL = ['container_type', 'seal_no', 'owner', 'agent', 'status', 'free_until', 'notes', 'movement'];
export const CONTAINER_TEMPLATE = ['job_no', 'container_no', 'container_type', 'seal_no', 'owner', 'agent', 'status', 'free_until', 'notes']
  .join(',') + '\r\nSHP-3001,MSCU1234567,40HC,SL12345,VEN-MSC,,GATED_OUT,2026-05-20,loaded on board\r\n';

export async function importContainers(tx, p, user) {
  const dryRun = p.commit !== true;
  const { rows } = readTable(p.csv, CONTAINER_REQUIRED);
  const jobs = await tx.q(`SELECT id, job_no, office_id, status FROM shipments ORDER BY id`);
  const isVendor = (x) => ['VENDOR', 'SUB_AGENT', 'OVERSEAS_PARTNER'].includes(String(x.partner_type).toUpperCase());
  const out = [];
  const jobIds = new Map(); // job id -> job_no for jobs that received at least one container in this run (summary sync)
  for (const r of rows) {
    if (r._error) { out.push({ line: r.line, status: 'error', error: r._error }); continue; }
    const d = r.data;
    const errs = [];
    const jobNo = upper(d.job_no);
    const no = upper(d.container_no);
    const job = jobs.find((j) => upper(j.job_no) === jobNo);
    if (!d.job_no) errs.push('job_no is required');
    else if (!job) errs.push(`job ${d.job_no} not found`);
    if (!no) errs.push('container_no is required');
    else if (!/^[A-Z]{2,5}\d{4,8}$/.test(no)) errs.push(`container_no "${no}" is not a valid ISO container number (e.g. MSCU1234567)`);
    const type = upper(d.container_type) || null;
    if (type && !CONTAINER_TYPES.includes(type)) errs.push(`container_type must be one of ${CONTAINER_TYPES.join(', ')}`);
    const status = upper(d.status) || null;
    if (status && !CONTAINER_STATUSES.includes(status)) errs.push(`status must be one of ${CONTAINER_STATUSES.join(', ')}`);
    if (d.free_until && !validDate(d.free_until)) errs.push('free_until must be YYYY-MM-DD');
    const movement = upper(d.movement || '');
    const gateOut = !['NONE', 'NO', 'FALSE', '0'].includes(movement);
    if (movement && gateOut && movement !== 'GATE_OUT') errs.push('movement must be GATE_OUT (default) or NONE (link without a gate-out movement)');
    let owner = null;
    if (d.owner) {
      owner = await findPartner(tx, d.owner, isVendor);
      if (!owner) errs.push(`owner "${d.owner}" not found`);
      else if (owner._wrong_role) errs.push(`owner "${d.owner}" is not a vendor / lessor partner`);
    }
    let agent = null;
    if (d.agent) {
      agent = await findPartner(tx, d.agent, isVendor);
      if (!agent) errs.push(`agent "${d.agent}" not found`);
      else if (agent._wrong_role) errs.push(`agent "${d.agent}" is not a vendor / agent partner`);
    }
    if (job && user && user.office_id != null && String(user.role) !== 'ADMIN' && Number(job.office_id) !== Number(user.office_id)) errs.push(`job ${job.job_no} belongs to another office`);
    const preview = { job_no: job ? job.job_no : jobNo, container_no: no, container_type: type, seal_no: d.seal_no || null, owner: owner ? partnerLabel(owner) : null, agent: agent ? partnerLabel(agent) : null, status, free_until: d.free_until || null, movement: gateOut ? 'GATE_OUT' : 'none' };
    if (errs.length) { out.push({ line: r.line, status: 'error', error: errs.join('; '), data: preview }); continue; }
    const existing = await tx.one(`SELECT id, container_no, shipment_id, container_type, seal_no, free_until, notes, status, current_agent_id, owner_partner_id FROM cntr_containers WHERE container_no=$1`, [no]);
    const onJob = existing && Number(existing.shipment_id) === Number(job.id);
    // A new container linked WITH a gate-out movement always ends up GATED_OUT (the movement drives the status);
    // link without a movement (movement=NONE) to register it in another status (AT_DEPOT, AT_CUSTOMS, ...).
    // The status of a container already linked to the job is owned by the movement ledger and never overwritten here.
    if (status && gateOut && status !== 'GATED_OUT') errs.push('status can only be set when the container is linked without a gate-out movement (use movement=NONE), or leave it blank for GATED_OUT');
    if (errs.length) { out.push({ line: r.line, status: 'error', error: errs.join('; '), data: preview }); continue; }
    if (onJob) {
      const same = (!type || type === existing.container_type) && (!d.seal_no || d.seal_no === existing.seal_no) && (!d.free_until || existing.free_until == null || dateOnly(existing.free_until) === d.free_until) && (!d.notes || d.notes === existing.notes) && (!d.agent || Number(existing.current_agent_id) === Number(agent.id)) && (!d.owner || Number(existing.owner_partner_id) === Number(owner.id));
      if (same) { out.push({ line: r.line, status: 'skipped', reason: `container ${no} is already on job ${job.job_no} with the same values`, data: preview }); continue; }
    }
    if (dryRun) { out.push({ line: r.line, status: 'valid', new: !onJob, data: preview }); continue; }
    try {
      const res = await tx.atomic(() => attachContainerToJob(tx, {
        container_no: no, container_type: type, seal_no: d.seal_no || null, notes: d.notes || null, shipment_id: job.id,
        office_id: job.office_id, owner_partner_id: owner?.id || null, current_agent_id: agent?.id || null, free_until: d.free_until || null,
        container_status: status || undefined, record_movement: gateOut,
      }, user));
      jobIds.set(job.id, job.job_no);
      out.push({ line: r.line, status: res.created ? 'created' : 'updated', container_no: no, job_no: job.job_no, movement: res.movement ? res.movement.movement_type : null, label: `${res.created ? 'new' : 'existing'} ${no}${type ? ' ' + type : ''} → ${job.job_no}${res.movement ? ' (GATE_OUT)' : ''}` });
    } catch (e) { out.push({ line: r.line, status: 'error', error: e.message, data: preview }); }
  }
  if (!dryRun) {
    // re-sync the derived summary columns (shipments.container_no / container_type) for every job touched
    for (const id of jobIds.keys()) { try { await tx.atomic(() => syncJobContainerSummary(tx, id)); } catch { /* summary best-effort */ } }
    await audit(tx, null, 'IMPORT_CONTAINERS', user?.id, null, { total: rows.length, created: out.filter((r) => r.status === 'created').length, updated: out.filter((r) => r.status === 'updated').length, failed: out.filter((r) => r.status === 'error').length }, `CSV import container lists (${p.filename || 'pasted'})`);
  }
  const lists = {};
  for (const [id, jobNo] of jobIds) { try { lists[jobNo] = (await listJobContainers(tx, id)).map((c) => c.container_no); } catch { /* ignore */ } }
  return summarize('containers', rows.length, dryRun, out, { columns: [...CONTAINER_REQUIRED, ...CONTAINER_OPTIONAL], job_lists: lists });
}

// ---------------------------------------------------------------- dispatcher + templates
/** Preview (default) or commit a CSV import for `kind` ('det-slabs' | 'bookings' | 'containers'). */
export async function runImport(tx, kind, p, user) {
  const k = String(kind || p?.kind || '').toLowerCase();
  if (k === 'det-slabs') return importDetSlabs(tx, p, user);
  if (k === 'bookings') return importBookings(tx, p, user);
  if (k === 'containers') return importContainers(tx, p, user);
  fail(422, `unknown import kind "${kind || ''}" — use one of ${IMPORT_KINDS.join(', ')}`);
}
export const IMPORT_TEMPLATES = { 'det-slabs': SLAB_TEMPLATE, bookings: BOOKING_TEMPLATE, containers: CONTAINER_TEMPLATE };
export const IMPORT_HEADERS = {
  'det-slabs': [...SLAB_REQUIRED, ...SLAB_OPTIONAL],
  bookings: [...BOOKING_REQUIRED, ...BOOKING_OPTIONAL],
  containers: [...CONTAINER_REQUIRED, ...CONTAINER_OPTIONAL],
};
export const importTemplateCsv = (kind) => { const t = IMPORT_TEMPLATES[kind]; if (!t) fail(422, `unknown import kind "${kind}"`); return t; };
