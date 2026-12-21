// CSV + EDI imports (Phase 5 "Carrier / agent EDI & imports"): bulk-load master registers and post carrier
// container-movement reports.
//   - det-slabs   : DEM/DET tariff slabs (cntr_det_slabs)                -> master permission
//   - bookings    : freight bookings -> jobs via createFreightBooking     -> write permission
//   - containers  : container lists linked to jobs (cntr_containers.shipment_id) -> write permission
//   - edi-movements : container movement report (UN/EDIFACT CODECO D.95B, EDIFACT CODECO D.96A / ORDERS-like
//                   generic CODECO layout, or JSON) -> DEM/DET/TRANSFER/RELEASE/re-inventory movements -> write
// Every importer is a dry-run preview first (validate every row / message, change nothing) and then commits with
// `commit: true`. Each row runs in its own savepoint so a bad row is reported without rolling back the rows around it.
import { fail } from '../core/db.mjs';
import { today } from '../core/dec.mjs';
import { audit } from '../core/gl.mjs';
import { createFreightBooking } from './ops.mjs';
import { attachContainerToJob, registerContainer, listJobContainers, syncJobContainerSummary, postMovement } from './containers.mjs';
import { createSlab, listSlabs, applyDetentionDemurrageTariff } from './detention_demurrage.mjs';
import { packageIdentifier } from './edi_codes.mjs';

export const IMPORT_KINDS = ['det-slabs', 'bookings', 'containers', 'edi-movements'];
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

// ---------------------------------------------------------------- 4. Container movement EDI (UN/EDIFACT CODECO / JSON)
// Carrier container-movement messages are accepted in two EDIFACT CODECO layouts ("container movement" message):
//   (a) reference layout (one flat block per container):
//       UNB+UNOA:2+SENDER+RECIPIENT+YYMMDD:HHMM+REF'   UNH+MREF+CODECO:D:95B:UN'   BGM+34+<msg no>+9'
//       RFF+BN:<booking / job no>'   RFF+CR:<carrier ref: BL / AWB>'
//       TDT+++1+++10++<carrier>+++<vessel name>+++<voyage no>'          transport details
//       LOC+5+<discharge UN/LOCODE>+++<final destination UN/LOCODE>'     DTM+132:<ETA YYYYMMDD>:102'
//       EQD+CN+<container no>+<8053 type code>+++<8249 status code>'     SEL+<seal>'   CNT+16:<packages>'
//       MEA+WT++KGM:<marker>:<gross weight>'   FTX+AAA+++<goods description>'
//       DTM+7:<from YYYYMMDD>:102'   DTM+11:<to YYYYMMDD>:102'   UNT<n>+MREF'   UNZ<count>+REF'
//   (b) the full UN/EDIFACT CODECO D.95B guide layout:
//       GID++<count>+<type>+...' / EQD+CN+<no>+++2+42P0' / RFF+ZUT:<8249 status>' / MEA+WT+KGM:<weight>'   (container group)
//       EQD+CN+<no>+42P0' / RFF+ZUT:<8249 status>'   /   TDT+20+...+1+++11+<vessel>:<voyage>' ... / LOC+9 / LOC+11
// 8249 movement status codes: 1 container not available, 2 export clearance refused, 3 import clearance refused,
// 4 import clearance refusal, 5 import clearance given, 6 empty release given, 7 empty return refused,
// 8 empty returned, 9 full release given.  8053 type codes: 22G1=20GP, 42P0=40HC, 42G1=40GP, 45G1=40HC, 22R1=20RF ...
// Several messages may be carried in one UNB..UNZ interchange (UNZ count > 1). JSON movement reports are accepted as
// an alternative carrier format (see parseJsonMovements).
const EDI_ACTION = {
  // 8249 container movement status code -> what the carrier message does in FreightLedger
  '1': { action: 'REFUSED', text: 'Container not available', hold: 'CARRIER' },
  '2': { action: 'REFUSED', text: 'Export clearance refused', hold: 'CUSTOMS' },
  '3': { action: 'REFUSED', text: 'Import clearance refused', hold: 'CUSTOMS' },
  '4': { action: 'REFUSED', text: 'Import clearance refusal', hold: 'CUSTOMS' },
  '5': { action: 'QUARANTINE', text: 'Import clearance given', hold: 'ARRIVAL' },
  '6': { action: 'RELEASE', text: 'Empty release given' },
  '7': { action: 'REFUSED', text: 'Empty return refused', hold: 'CARRIER' },
  '8': { action: 'RETURN', text: 'Empty returned' },
  '9': { action: 'RELEASE', text: 'Full release given' },
};
const EDI_REQUIRED = ['message_ref', 'carrier', 'vessel', 'voyage', 'pol', 'pod', 'arrival', 'container_no', 'container_type', 'status'];
const EDI_OPTIONAL = ['booking_ref', 'carrier_ref', 'before_arrival', 'seal_no', 'item_type', 'packages', 'gross_weight', 'volume_cbm', 'goods_desc', 'location', 'free_from', 'free_until', 'format'];
/** ':' inside an EDIFACT field was kept as \u001f by parseEdifact: split it back into components. */
function splitParts(v) { return String(v == null ? '' : v).split('\u001f'); }
/** 8053 type code (42P0) or readable type (40HC) -> FreightLedger container type, or '' when unknown. */
const mapContainerType = (raw) => { const k = String(raw || '').trim().toUpperCase(); if (!k) return ''; if (CONTAINER_TYPES.includes(k)) return k; const hit = packageIdentifier(k); return CONTAINER_TYPES.includes(hit) ? hit : ''; };
const jsonStatusAction = (value) => {
  const s = String(value ?? '').trim().toUpperCase();
  if (EDI_ACTION[s]) return { ...EDI_ACTION[s], raw: s };
  if (/REFUS|UNAVAIL|HOLD/.test(s)) return { action: 'REFUSED', text: String(value), hold: 'CUSTOMS', raw: s };
  if (/EMPTY.*RETURN|^RETURN/.test(s)) return { action: 'RETURN', text: String(value), raw: s };
  if (/IMPORT.*CLEAR|QUARANTINE/.test(s)) return { ...EDI_ACTION['5'], raw: s };
  if (/RELEAS|DELIVER|PICK/.test(s)) return { action: 'RELEASE', text: String(value), raw: s };
  return { action: '', text: String(value), raw: s };
};

function ediIso(raw, fmt) {
  const s = String(raw == null ? '' : raw).trim();
  const m = s.match(/^(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/);
  if (!m) return '';
  const y = m[1]; const mo = m[2] || '01'; const d = m[3] || '01'; const h = m[4] || '00'; const mi = m[5] || '00';
  return y + '-' + mo + '-' + d + 'T' + h + ':' + mi + ':00';
}
const ediTs = (iso) => String(iso).replace('T', ' ').slice(0, 19);

/** EDIFACT syntax check: UNB..UNZ envelope, every UNH answered by a matching UNT (with the right segment count),
 * a 3-letter tag on every segment, the '?' release character, and the UNB syntax identifier.
 * Returns { segments: [{ tag, el: [], line }], errors }. `:` (component separator) inside a field is kept as \u001f. */
export function parseEdifact(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  const errors = [];
  const segs = [];
  if (!s.trim()) return { segments: segs, errors: ['message is empty'] };
  if (!/^\s*UNB/.test(s)) errors.push('EDIFACT interchange must start with the UNB header');
  const body = s.replace(/\r?\n/g, '');
  let el = [];
  let cur = '';
  let line = 1;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '?') { if (i + 1 < body.length) cur += body[++i]; else errors.push('dangling release character (?) at the end of the message'); }
    else if (ch === '+') { el.push(cur); cur = ''; }
    else if (ch === ':') cur += '\u001f';
    else if (ch === "'") {
      el.push(cur);
      const tag = String(el[0] ?? '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(tag)) errors.push(`segment ${segs.length + 1} has an invalid tag "${tag}"`);
      segs.push({ tag, el: el.slice(1), line });
      el = []; cur = ''; line++;
    } else cur += ch;
  }
  if (cur.trim() || el.length) errors.push('the message does not end with a segment terminator (\') — the last segment is incomplete');
  for (const sg of segs) if (sg.tag === 'UNB') { const syn = splitParts(sg.el[0])[0] || ''; if (!/^UNO[A-Z]$/.test(syn.toUpperCase())) errors.push(`UNB syntax identifier "${syn}" is not an EDIFACT syntax (use UNOA / UNOB / UNOC)`); }
  const unz = segs.filter((x) => x.tag === 'UNZ');
  if (segs.some((x) => x.tag === 'UNB') && !unz.length) errors.push('the UNB interchange is not closed by a UNZ segment');
  if (unz.length) {
    const declared = Number(String(unz[unz.length - 1].el[0] ?? '').trim());
    const msgs = segs.filter((x) => x.tag === 'UNH').length;
    if (!Number.isInteger(declared) || declared !== msgs) errors.push(`UNZ declares ${unz[unz.length - 1].el[0] ?? ''} message(s) but the interchange contains ${msgs}`);
  }
  const open = [];
  for (const sg of segs) {
    if (sg.tag === 'UNH') open.push({ ref: String(sg.el[0] ?? '').trim(), count: 2 }); // UNH + UNT are counted
    else if (sg.tag === 'UNT') {
      const h = open.pop();
      if (!h) { errors.push('UNT without a matching UNH'); continue; }
      const declared = String(sg.el[0] ?? '').trim();
      const count = String(sg.el[1] ?? '').trim();
      if (count !== h.ref) errors.push(`UNT message reference ${count} does not match UNH ${h.ref}`);
      if (Number(declared) !== h.count) errors.push(`UNT declares ${declared} segment(s) but message ${h.ref} has ${h.count}`);
    } else if (open.length && !['UNB', 'UNZ'].includes(sg.tag)) open[open.length - 1].count++;
  }
  if (open.length) errors.push(`UNH ${open.map((h) => h.ref).join(', ')} is not closed by a UNT segment`);
  return { segments: segs, errors };
}

/** EDIFACT CODECO interchange -> messages [{ message_ref, type, version, carrier, carrier_ref, booking_ref, vessel,
 * voyage, pol, pod, pol_unlocode, pod_unlocode, arrival, before_arrival, goods_desc, containers: [{ container_no,
 * container_type (resolved), container_type_code (raw 8053 code), status (8249 code or text), seals, packages,
 * package_type, gross_weight, volume_cbm, goods_desc, location, free_from, free_until }] }].
 * Accepted layouts (both carry the same information):
 *   - reference layout:  EQD+CN+<no>+<8053 type code>+++<8249 status code>',  TDT+++1+++10++CARRIER+++VESSEL+++VOYAGE',
 *                        LOC+5+<discharge UN/LOCODE>+++<destination UN/LOCODE>', DTM+132 (ETA), DTM+7 / DTM+11 (free days)
 *   - full UN/EDIFACT CODECO D.95B:  GID++<count>+<type>+...' / EQD+CN+<no>+++2+42P0' / RFF+ZUT:<8249 status>' /
 *                        MEA+WT+KGM:<weight>' / MEA+VGM+... (inside the GID group), EQD+CN+<no>+42P0' / RFF+ZUT:<status>',
 *                        TDT+20+++++...', LOC+9 (origin) / LOC+11 (destination), DTM+132.
 * The result also carries the EDIFACT syntax errors (UNB/UNZ envelope, UNT segment count, ...). */
export function parseEdifactMessages(text) {
  const { segments, errors } = parseEdifact(text);
  const messages = [];
  let cur = null;
  let eqd = null; // container of the open EQD segment (reference layout)
  // A message opened by a bare UNH (no UNB envelope) is closed by the next UNH.
  const closeBare = () => { if (cur && cur._bare) { const { _bare, ...rest } = cur; messages.push(rest); cur = null; } };
  const fresh = (bare) => ({
    _bare: bare, _inGroup: false, _inContainer: false, _flat: false, message_ref: '', type: '', version: '', message_no: '',
    carrier: '', carrier_code: '', carrier_ref: '', booking_ref: '', vessel: '', voyage: '', pol: '', pod: '',
    pol_unlocode: '', pod_unlocode: '', destination: '', arrival: '', before_arrival: '', goods_desc: '', packages: null, containers: [],
  });
  const unitValue = (parts) => {
    // parts = [unit, ...numbers/signs]; the measure is the last numeric component (KGM:120:18500' / KGM:18500')
    const unit = String(parts[0] || '').toUpperCase();
    const nums = parts.slice(1).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 0);
    if (!['KGM', 'TNE', 'LBR', 'MTQ', 'LTR'].includes(unit) || !nums.length) return null;
    const v = parts.length >= 3 ? Number(parts[parts.length - 1]) : nums[nums.length - 1];
    if (!Number.isFinite(v)) return null;
    return { unit, value: unit === 'TNE' ? v * 1000 : v };
  };
  for (const sg of segments) {
    let el = Array.isArray(sg.el) ? sg.el : [];
    // a/b/c/d are DATA elements 1..4 (el[0]..el[3]).
    const a = el[0] ?? ''; const b = el[1] ?? ''; const c = el[2] ?? ''; const d = el[3] ?? '';
    const first = (v) => splitParts(v)[0] || '';
    if (sg.tag === 'UNB') { closeBare(); cur = fresh(false); cur.unb_ref = el[4] || ''; cur.unb_date = el[3] || ''; continue; }
    if (sg.tag === 'UNZ') { closeBare(); continue; }
    if (sg.tag === 'UNH') {
      closeBare();
      const bare = !cur;
      if (bare) cur = fresh(true);
      cur.message_ref = a || '';
      const p = splitParts(b);
      cur.type = (p[0] || '').toUpperCase(); cur.version = p.slice(1).join(':');
      continue;
    }
    if (sg.tag === 'UNT') { if (cur) { const { _bare, ...rest } = cur; messages.push(rest); cur = null; } continue; }
    if (!cur) continue;
    if (sg.tag === 'BGM') { cur.message_type_code = a || ''; cur.message_no = b || ''; continue; }
    if (sg.tag === 'RFF') {
      // NOTE: the loop destructures [a, b, c, d] = el, so a is the FIRST DATA ELEMENT (el[0]); the composite
      // RFF key/value (C506, e.g. ZUT:5 / BN:SHP-3001) is el[1].
      const q = splitParts(a); const code = (q[0] || '').toUpperCase(); const val = q[1] || '';
      if (code === 'ZUT') { // CODECO edition 2: container movement status (8249), belongs to the open container
        const z = val.trim();
        if (eqd && /^\d$/.test(z) && EDI_ACTION[z]) eqd.status = z;
      }
      else if ((code === 'BN' || code === 'BI' || code === 'MQ') && !cur.booking_ref) cur.booking_ref = val;
      else if (code === 'BM' && !cur.message_no) cur.message_no = val;
      else if ((code === 'CR' || code === 'ON' || code === 'AWB' || code === 'MB') && !cur.carrier_ref) cur.carrier_ref = val;
      continue;
    }
    if (sg.tag === 'TDT') {
      // UN/EDIFACT TDT with the implicit journey-number group:
      //   TDT+20+<journey no>+<ref>+<stage code>+<mode>+<carrier>+<voyage no>+<C222 vessel>:<line>:<call sign>+<C224 vessel name>'
      //   e.g.  TDT+20+++1+1+VEN-MSC+FV615W+MSC GULSUN:LIN:9333+VESSEL+'
      // Reference layout (as in the SMDG CODECO reference message):
      //   TDT+++1+++10++VEN-MSC+++MSC GULSUN+++FV615W'     stage 1, mode 10 = sea, carrier, vessel name, voyage no
      // Rule: anchor on the stage code "1" (it sits right after the header dummy components); the non-empty values
      // that follow are [mode?] <carrier> <vessel / voyage ...>. The carrier is the first value that is not a mode code.
      const el2 = el.map((x) => String(x ?? '').trim());
      let carrierName = ''; let vesselName = ''; let voyage = '';
      const stage = el2.findIndex((x, i) => i >= 4 && x === '1');
      if (stage >= 0) {
        const tail = el2.slice(stage + 1).filter((x) => x !== '');
        const isMode = (x) => /^\d{1,2}$/.test(x) && Number(x) >= 1 && Number(x) <= 99 && !/^0/.test(x);
        let i = 0;
        if (isMode(tail[0] || '') && tail.length > 1) i = 1; // mode of transport code (none of the carriers is a bare number)
        carrierName = splitParts(tail[i] || '')[0]; i++;
        const after = tail.slice(i);
        const c222 = after.find((x) => splitParts(x).length >= 2);
        const plain = after.filter((x) => splitParts(x).length === 1).map((x) => splitParts(x)[0]);
        if (c222) {
          const parts = splitParts(c222);
          vesselName = parts[0];
          const plainPos = after.findIndex((x) => splitParts(x).length === 1);
          voyage = (plainPos >= 0 && plainPos < after.indexOf(c222) ? plain[0] : '') || parts[2] || '';
        } else { vesselName = plain[0] || ''; voyage = plain[1] || ''; }
      } else {
        // TDT++10++CARRIER+VESSEL+VOYAGE' (no stage code): skip a leading mode code
        const plain = el2.slice(3).filter((x) => x !== '').map((x) => splitParts(x)[0]);
        if (plain.length && /^\d{1,2}$/.test(plain[0]) && plain.length > 1) plain.shift();
        carrierName = plain[0] || ''; vesselName = plain[1] || ''; voyage = plain[2] || '';
      }
      if (carrierName && !cur.carrier) cur.carrier = carrierName;
      if (vesselName && !cur.vessel) cur.vessel = vesselName;
      if (voyage && !cur.voyage) cur.voyage = voyage;
      continue;
    }
    if (sg.tag === 'LOC') {
      // Function codes: 5 = place of delivery, 7 = place of loading, 8 = place of discharge, 9 = place of departure
      // (origin), 10 = place of acceptance, 11 = place of arrival (destination).
      // Reference layout LOC+5+<discharge port>:139:6+++<destination>:139:6' -> discharge (unloading) port in el[1],
      // final destination in el[3].  Full CODECO D.95B: LOC+9+<origin>' / LOC+11+<destination>'.
      // Inside a GID group (with a container location) the location belongs to the container.
      const fn = first(a);
      if (cur._inGroup) {
        if (eqd && ['5', '6', '7', '8', '9', '11', '12', '13'].includes(fn)) eqd.location = first(b) || eqd.location;
        continue;
      }
      if (cur._flat && eqd) { if (fn === '5' || fn === '11' || fn === '13') eqd.location = first(b) || eqd.location; continue; }
      // the destination UN/LOCODE rides in the first component of the last element (el[4] for LOC+5+<port>:139:6+++<dest>:139:6')
      const loc = first(b) || ''; const loc2 = first(el[el.length - 1]) || '';
      if (fn === '5') { if (loc && !cur.pod) cur.pod = loc; if (loc2 && !cur.destination) cur.destination = loc2; }
      else if (fn === '7' || fn === '9' || fn === '10') { if (loc && !cur.pol) cur.pol = loc; }
      else if (fn === '8' || fn === '11') { if (loc && !cur.pod) cur.pod = loc; }
      continue;
    }
    if (sg.tag === 'DTM') {
      // DTM+132 = ETA (message header; DTM+7 / DTM+178 = before arrival). Inside a flat EQD section: DTM+7 free-time from,
      // DTM+11 / DTM+12 free-time until, DTM+132 ETA. C507 composite in el[1]: qualifier : value : format.
      const parts = splitParts(a); const fn = parts[0] || ''; const iso = ediIso(parts[1], parts[2]);
      if (cur._flat) {
        if (eqd) {
          if (fn === '7') eqd.free_from = iso.slice(0, 10);
          else if (fn === '11' || fn === '12') eqd.free_until = iso.slice(0, 10);
          else if (fn === '132' && !eqd.arrival) eqd.arrival = iso;
          else if (fn === '178' && !eqd.before_arrival) eqd.before_arrival = iso;
        }
      } else if (fn === '132') cur.arrival = iso;
      else if (fn === '7' || fn === '178') cur.before_arrival = iso;
      continue;
    }
    if (sg.tag === 'GID') {
      // GID goods item group: GID+<item no>+<count>+<package type>'. When it opens right after an EQD container
      // (CODECO D.95B: EQD+CN+<no>+++2+5+42P0:45G1:4' / RFF+ZUT+5' / GID+1+80+PK'), keep that container open so the
      // package count and the MEA / FTX / SEL segments of the group attach to it.
      const cnt = /^\d+$/.test(String(b ?? '').trim()) ? Number(b) : null;
      if (eqd && (cur._flat || cur._inGroup)) {
        if (cnt !== null) { eqd.packages = cnt; cur.packages = cnt; }
        cur._inGroup = true;
      } else {
        cur._inGroup = true; cur._inContainer = false; cur._flat = false; eqd = null;
      }
      continue;
    }
    if (sg.tag === 'CNT') {
      // CNT+16:<n>' is a total package count and does not close the flat container section (SEL / MEA / FTX /
      // DTM may still follow in the reference layout). Any other CNT (e.g. CNT+7 = equipment units) closes it;
      // the next EQD or GID always starts a new section.
      const q = splitParts(a);
      if (q[0] === '16' && /^\d+$/.test(String(q[1] ?? ''))) { cur.packages = Number(q[1]); if (eqd) eqd.packages = Number(q[1]); continue; }
      if (cur._flat) { cur._flat = false; if (eqd) eqd._inContainer = false; }
      continue;
    }
    if (sg.tag === 'EQD') {
      // Reference layout:  EQD+CN+<no>+<8053 type code>+++<8249 status code>'   (el[2] type, el[5] 8249 status; opens a
      //                     flat section: SEL / CNT / MEA / FTX / DTM follow directly; CNT or the next EQD closes it)
      // CODECO D.95B:      EQD+CN+<no>+++2+5+42P0:45G1:4'  inside a GID group: el[3] = 2 equipment group ("2" = container),
      //                     el[4] = 8249 status code, el[5] = C224 equipment size/type (42P0:45G1:4 or plain 42P0).
      //                     A status coming from RFF+ZUT:<code>' later in the same group overrides the EQD one.
      // An EQD without a container number (EQD+++1' = number of containers) is skipped.
      const no = first(b).toUpperCase();
      if (!no) { eqd = null; continue; }
      let typeCode = ''; let status = ''; let pkg = null;
      const pick = (v) => { const k = splitParts(v)[0].trim().toUpperCase(); return mapContainerType(k) ? k : ''; };
      const typeAt = (v) => { for (const p of splitParts(v)) { const k = String(p || '').trim().toUpperCase(); if (mapContainerType(k)) return k; } return ''; };
      // CODECO D.95B equipment group: el = [type, no, '', '', '2', status, '42P0:45G1:4'] — the equipment qualifier "2"/"3"
      // sits at el[4], the 8249 status in el[5], the size/type in el[6]. Treat it as a group container even when the
      // GID segment comes later.
      const eqGroup = cur._inGroup || el.length >= 6 && /^[23]$/.test(String(el[4] ?? '').trim());
      if (eqGroup) {
        cur._inGroup = true;
        // equipment size/type descriptor: the first element holding a known 8053 code, in one component or a C224 composite
        for (let i = 5; i < el.length && !typeCode; i++) typeCode = typeAt(el[i]);
        const st = el.slice(5).find((x) => /^\d$/.test(String(x).trim()) && EDI_ACTION[String(x).trim()]);
        if (st !== undefined) status = String(st).trim();
        cur._inGroup = true;
      } else {
        typeCode = pick(c) || '';
        const st = el.slice(3).find((x) => /^\d$/.test(String(x)) && EDI_ACTION[String(x)]);
        if (st !== undefined) status = st;
        const after = el.slice(3).filter((x) => /^\d+$/.test(String(x ?? '')) && x !== st && String(x) !== String(typeCode));
        if (after.length) pkg = Number(after[after.length - 1]);
        cur._flat = true;
      }
      eqd = {
        container_no: no, container_type: mapContainerType(typeCode) || '', container_type_code: typeCode,
        status, item_type: 'CN', seals: [], packages: pkg, package_type: 'PK', gross_weight: null, volume_cbm: null,
        goods_desc: '', location: '', free_from: '', free_until: '', arrival: '', before_arrival: '',
      };
      cur.containers.push(eqd);
      cur._inContainer = true;
      continue;
    }
    if (sg.tag === 'SEL') {
      // Reference layout: SEL+<seal>+<issuer>'   CODECO D.95B: SEL+<seal number>:<issuer>+<status>'
      if ((cur._flat || cur._inGroup) && eqd && a && !eqd.seals.includes(first(a))) eqd.seals.push(first(a));
      continue;
    }
    if (sg.tag === 'MEA') {
      // UN/EDIFACT MEA (measurements): MEA+<qualifier>+<measure type code>+<value>+<unit code>'
      //   MEA+WT+AAE+18500+KGM'           gross weight 18500 kg   (qualifier WT, type AAE, value in el[3], unit el[4])
      //   MEA+WT+K+MSCU1234567:18500:KGM' value components: container id : weight : unit (value in the middle)
      //   MEA+WT++KGM:120:18500'          unit KGM : marker 120 : value 18500
      //   MEA+VOL+AAE+28.5+MTQ'           volume 28.5 m3
      // Units: KGM / TNE (tonnes x1000) / LBR for weight, MTQ / LTR for volume. Only the open container is updated.
      if (!cur._inGroup && !cur._flat) continue;
      const a2 = String(a || '').toUpperCase(); const b1 = String(b ?? '').trim(); const c1 = String(c ?? '').trim();
      const d1 = String(d ?? '').trim(); const e1 = String(el[4] ?? '').trim();
      const UNITS = ['KGM', 'TNE', 'LBR', 'MTQ', 'LTR'];
      const unitOf = (v) => { const u = String(v || '').trim().toUpperCase(); return UNITS.includes(u) ? u : ''; };
      const numOf = (v) => (/^\d+(\.\d+)?$/.test(String(v).trim()) ? Number(v) : null);
      let unit = ''; let value = null;
      const byColumn = numOf(c1) !== null && unitOf(d1);
      if (byColumn) { value = numOf(c1); unit = unitOf(d1); }
      else if (numOf(b1) !== null && unitOf(c1)) { value = numOf(b1); unit = unitOf(c1); }
      if (value === null && unitOf(e1) && numOf(d1) !== null) { value = numOf(d1); unit = unitOf(e1); } // value in el[3], unit in el[4]
      if (value === null) {
        // compound C174 in el[2]: either unit first (KGM:120:18500) or container id first (MSCU..:18500:KGM)
        const parts = splitParts(c1).map((x) => String(x).trim());
        const uIdx = parts.findIndex((x) => unitOf(x));
        const nums = parts.map(numOf).filter((x) => x !== null);
        if (uIdx >= 0 && nums.length) {
          unit = unitOf(parts[uIdx]);
          // the value is the numeric component that is not the leading container id
          value = uIdx === 0 ? nums[nums.length - 1] : nums[nums.length - 1];
        }
        if (!unit && parts.length === 2 && unitOf(parts[1]) && numOf(parts[0]) !== null) { value = numOf(parts[0]); unit = unitOf(parts[1]); }
      }
      if (value === null && unit && unitOf(e1)) { value = numOf(e1) ?? value; }
      if (value === null && unit && numOf(d1) !== null) value = numOf(d1);
      if (value === null || !Number.isFinite(value) || !unit || !eqd) continue;
      const isVol = unit === 'MTQ' || unit === 'LTR' || a2 === 'VOL';
      const vnum = unit === 'TNE' ? value * 1000 : value;
      if (isVol) eqd.volume_cbm = vnum; else eqd.gross_weight = vnum;
      continue;
    }
    if (sg.tag === 'FTX') {
      const raw = el.slice(3).find((x) => String(x || '').trim()) || '';
      if ((cur._flat || cur._inGroup) && eqd && a === 'AAA' && !eqd.goods_desc) eqd.goods_desc = String(raw).trim();
      else if (!cur._inContainer && a === 'AAA' && !cur.goods_desc) cur.goods_desc = String(raw).trim();
      continue;
    }
  }
  if (cur) { const { _bare, ...rest } = cur; messages.push(rest); }
  if (!messages.length) errors.push('no UNH message found — paste an EDIFACT interchange (UNB ... UNZ)');
  return { messages, errors };
}

/** JSON container-movement report -> the same message shape as an EDIFACT CODECO.
 * Accepts { messages: [...] } | [ ... ] | one message object. Each message: { message_ref?, carrier (partner code),
 * vessel?, voyage?, pol?, pod?, arrival? (ISO), before_arrival?, booking_ref? (job no), carrier_ref? (BL/AWB),
 * containers: [ { container_no, container_type?, status (EDIFACT 8249 code "9", "5", ... or text), item_type?,
 * seal_no, packages, gross_weight, volume_cbm, goods_desc, location?, free_until?, free_from?, ref? } ] }.
 * A single-container message may put container_no / container_type / status on the message itself (reported in
 * `container_no`); `containers` wins when both are given. */
export function parseJsonMovements(text) {
  const errors = [];
  let doc;
  try { doc = JSON.parse(String(text ?? '').replace(/^\uFEFF/, '').trim()); }
  catch (e) { return { messages: [], errors: [`invalid JSON: ${e.message}`] }; }
  if (doc === null || typeof doc !== 'object') return { messages: [], errors: ['JSON must be a message object, an array of messages or { messages: [...] }'] };
  const raw = Array.isArray(doc) ? doc : Array.isArray(doc.messages) ? doc.messages : [doc];
  if (!raw.length) return { messages: [], errors: ['JSON contains no messages'] };
  const messages = raw.map((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) { errors.push(`message ${i + 1} is not an object`); return null; }
    const m = {
      message_ref: String(r.message_ref ?? r.message_no ?? r.ref ?? `JSON-${i + 1}`).trim(), type: 'JSON', version: 'JSON',
      carrier: String(r.carrier ?? r.carrier_code ?? r.operator ?? '').trim(), carrier_code: String(r.carrier_code ?? '').trim(),
      carrier_ref: String(r.carrier_ref ?? r.bl_no ?? r.mbl_no ?? '').trim(), booking_ref: String(r.booking_ref ?? r.job_no ?? '').trim(),
      vessel: String(r.vessel ?? r.vessel_name ?? r.vessel_flight ?? '').trim(), voyage: String(r.voyage ?? r.voyage_no ?? '').trim(),
      pol: String(r.pol ?? r.origin ?? '').trim(), pod: String(r.pod ?? r.destination ?? '').trim(),
      arrival: r.arrival ?? r.arrival_at ?? r.eta_at ?? '', before_arrival: r.before_arrival ?? '',
      containers: [],
    };
    const list = Array.isArray(r.containers) ? r.containers : (r.container_no || r.container) ? [{ ...r, ...(r.container && typeof r.container === 'object' ? r.container : {}) }] : [];
    m.containers = list.map((c0) => {
      const c = typeof c0 === 'string' ? { container_no: c0 } : c0;
      const rawType = String(c.container_type ?? c.type ?? c.size_type ?? '').trim();
      const rawStatus = c.status ?? c.status_code ?? c.eq_status ?? '';
      return {
        container_no: String(c.container_no ?? c.container ?? c.number ?? '').trim().toUpperCase(),
        container_type: mapContainerType(rawType) || rawType.toUpperCase(), container_type_code: rawType.toUpperCase(),
        status: String(rawStatus).trim(), item_type: String(c.item_type ?? c.type_of_container ?? 'CN').trim().toUpperCase(),
        seals: c.seal_no ? [String(c.seal_no)] : [],
        packages: c.packages ?? c.package_count ?? null, package_type: c.package_type ?? 'PK',
        gross_weight: c.gross_weight ?? c.weight_kg ?? c.gross_weight_kg ?? null, volume_cbm: c.volume_cbm ?? c.volume ?? c.cbm ?? null,
        goods_desc: String(c.goods_desc ?? c.description ?? c.goods ?? ''), location: String(c.location ?? r.location ?? '').trim(),
        free_from: String(c.free_from ?? '').slice(0, 10), free_until: String(c.free_until ?? '').slice(0, 10),
      };
    });
    return m;
  }).filter(Boolean);
  return { messages, errors };
}

/** Detect the carrier message format: EDIFACT (starts with U?? and ends with a segment terminator), JSON ({ / [). */
export function detectEdiFormat(text) {
  const t = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!t) return 'empty';
  if (t.startsWith('{') || t.startsWith('[')) return 'json';
  if (/^U[A-Z]{2}/.test(t)) return 'edifact';
  return 'unknown';
}

/** Sample messages for the EDI dialog (EDIFACT CODECO D.95B reference layout / JSON). */
export const EDI_EDIFACT_TEMPLATE = [
  "UNB+UNOA:2+SENDER+JEAAGENT+260612:0830+CODECO0001'",
  "UNH+1+CODECO:D:95B:UN'",
  "BGM+34+CODECO-0001+9'",
  "RFF+BN:SHP-3001'",
  "RFF+CR:MEDU1234567'",
  "TDT+20+++1+1+VEN-MSC+FV615W+MSC GULSUN:LIN:9333+VESSEL+'",
  "LOC+5+AEJEA:139:6+++NLRTM:139:6'",
  "DTM+132:20260612:102'",
  "EQD+CN+MSCU1234567+42P0+++5'",
  "SEL+SL12345+22'",
  "CNT+16:120'",
  "MEA+WT+AAE+18500+KGM'",
  "FTX+AAA+++General cargo'",
  "UNT+13+1'",
  "UNZ+1+CODECO0001'",
].join('\n') + '\n';
export const EDI_JSON_TEMPLATE = JSON.stringify({
  message_ref: 'CODECO-0001', carrier: 'VEN-MSC', vessel: 'MSC GULSUN', voyage: 'FV615W', pol: 'AEJEA', pod: 'NLRTM',
  arrival: '2026-06-12T08:30:00', booking_ref: 'SHP-3001', carrier_ref: 'MEDU1234567',
  containers: [
    { container_no: 'MSCU1234567', container_type: '40HC', status: '9', seal_no: 'SL12345', packages: 120, gross_weight: 18500, volume_cbm: 28, goods_desc: 'General cargo', free_until: '2026-06-12' },
  ],
}, null, 2) + '\n';

/** Normalise one parsed message (EDIFACT or JSON) into the fields the importer works with; collects the errors. */
function normaliseEdiMessage(m) {
  const errs = [];
  const ref = m.message_ref || '';
  const containers = (m.containers || []).map((c, i) => {
    const no = String(c.container_no || '').trim().toUpperCase();
    if (!no) errs.push(`container line ${i + 1} has no container number`);
    else if (!/^[A-Z]{2,5}\d{4,8}$/.test(no)) errs.push(`container_no "${no}" is not a valid ISO container number (e.g. MSCU1234567)`);
    const st = c.status ?? '';
    const act = /^\d$/.test(String(st).trim()) ? EDI_ACTION[String(st).trim()] : jsonStatusAction(st);
    if (!act || !act.action) errs.push(`${no || `container line ${i + 1}`}: status "${st}" is not a recognised container status (use the EDIFACT 8249 code 1-9 or a text like "Full release given")`);
    if (c.container_type_code && !c.container_type) errs.push(`${no}: container type code "${c.container_type_code}" is not a known 8053 code (e.g. 22G1, 42P0, 45G1) or type`);
    if (c.gross_weight != null && c.gross_weight !== '' && !isNonNeg(String(c.gross_weight))) errs.push(`${no}: gross_weight must be a non-negative number`);
    if (c.volume_cbm != null && c.volume_cbm !== '' && !isNonNeg(String(c.volume_cbm))) errs.push(`${no}: volume_cbm must be a non-negative number`);
    return { ...c, container_no: no, action: act?.action || '', action_text: act?.text || '', hold: act?.hold || null };
  });
  if (!containers.length) errs.push('the message reports no containers (EQD segment / containers array)');
  const arrival = m.arrival ? String(m.arrival).trim() : '';
  // EDIFACT dates arrive as ISO already; JSON may carry a date-time in any ISO form; date-only is also accepted.
  if (arrival && !Number.isFinite(Date.parse(arrival.length <= 10 ? `${arrival}T00:00:00` : arrival))) errs.push(`arrival date "${m.arrival}" is not a valid date/time`);
  const before = m.before_arrival ? String(m.before_arrival).trim() : '';
  if (before && !Number.isFinite(Date.parse(before.length <= 10 ? `${before}T00:00:00` : before))) errs.push(`before_arrival "${m.before_arrival}" is not a valid date`);
  const arrivalDate = arrival ? arrival.slice(0, 10) : '';
  const beforeDate = before ? before.slice(0, 10) : '';
  const hasArrivalAction = containers.some((c) => c.action === 'QUARANTINE' || c.action === 'RELEASE');
  // Quarantine needs the arrival date (it is the end date of the import-season tariff). A release that lifts a hold
  // (status 6 / 9 as the second message) may omit it, but the first message always carries DTM 132 per the layout.
  if (hasArrivalAction && !arrivalDate) errs.push('the estimated arrival date (EDIFACT DTM 132) is missing — it is the end date of the import tariff');
  if (!arrivalDate && !beforeDate && containers.some((c) => c.action === 'QUARANTINE')) errs.push('the tariff needs the arrival date (DTM 132)');
  if (!m.carrier && !m.carrier_code) errs.push('the carrier is missing (TDT carrier: vendor / carrier partner code such as VEN-MSC)');
  return { ref, carrier: String(m.carrier || m.carrier_code || '').trim(), carrier_ref: String(m.carrier_ref || '').trim(), booking_ref: String(m.booking_ref || '').trim(), vessel: String(m.vessel || '').trim(), voyage: String(m.voyage || '').trim(), pol: String(m.pol || '').trim(), pod: String(m.pod || '').trim(), pol_unlocode: String(m.pol_unlocode || '').trim(), pod_unlocode: String(m.pod_unlocode || '').trim(), arrival, arrival_date: arrivalDate, before_arrival: before, before_date: beforeDate, version: m.version || '', containers, errs };
}

/** Office that owns an arrival / discharge: a port UN/LOCODE (e.g. AEJEA → AE country + port code JEA) maps to the
 * office whose country matches and (when the offices have a code) whose code is the port code (JEA = Jebel Ali,
 * ROT = Rotterdam, SIN = Singapore). Falls back to the ONLY office of that country. Returns null when ambiguous. */
async function officeForPort(tx, locode) {
  const lc = String(locode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (lc.length < 5) return null;
  const cc = lc.slice(0, 2); const port = lc.slice(2);
  const offices = await tx.q(`SELECT id, code, name, country FROM offices ORDER BY id`);
  const byCode = offices.find((o) => String(o.code).toUpperCase() === port && (!o.country || String(o.country).toUpperCase() === cc));
  if (byCode) return byCode;
  const same = offices.filter((o) => String(o.country || '').toUpperCase() === cc);
  return same.length === 1 ? same[0] : null;
}

/** Apply the hold / status side of one carrier status to a container: REFUSED (1..4, 7) → customs / carrier hold,
 * QUARANTINE (5) → arrival quarantine hold (container HOLD), RELEASE (6 / 9) → hold released (register status
 * AVAILABLE for the release), RETURN (8) → empty returned. Returns { hold_type, hold_text, hold_released }. */
async function applyEdiHold(tx, container, act, ctx, user) {
  const day = ctx.beforeDate || ctx.arrivalDate || today();
  // close any open hold(S) for `type`, if the hold type is the same one being raised/released
  const release = async (type) => {
    const reg = await tx.run(`UPDATE cntr_holds SET status='RELEASED', released_at=now() WHERE container_id=$1 AND status='SET' AND hold_type=$2`, [container.id, type]);
    return reg;
  };
  if (act.action === 'REFUSED') {
    const type = act.hold || 'CUSTOMS';
    await tx.run(`UPDATE cntr_holds SET status='RELEASED', released_at=now() WHERE container_id=$1 AND status='SET' AND hold_type=$2`, [container.id, type]);
    await tx.run(`INSERT INTO cntr_holds(container_id, hold_type, status, set_date, reason, message_id, message_ref, created_by) VALUES ($1,$2,'SET',$3,$4,$5,$6,$7)`,
      [container.id, type, day, act.text, ctx.message?.id || null, ctx.ref || null, user?.id || null]);
    await tx.run(`UPDATE cntr_containers SET hold_type=$2, hold_since=$3, hold_reason=$4, hold_released_at=NULL, updated_at=now() WHERE id=$1`,
      [container.id, type, day, act.text]);
    return { hold_type: type, hold: 'SET', hold_text: act.text };
  }
  if (act.action === 'QUARANTINE') {
    // Arrival quarantine: the import season (DEM/DET) is quoted at arrival; clearance is given -> hold for tariff.
    const type = act.hold || 'ARRIVAL';
    const since = ctx.arrivalDate || day;
    await tx.run(`UPDATE cntr_holds SET status='RELEASED', released_at=now() WHERE container_id=$1 AND status='SET' AND hold_type=$2`, [container.id, type]);
    await tx.run(`INSERT INTO cntr_holds(container_id, hold_type, status, set_date, reason, message_id, message_ref, created_by) VALUES ($1,$2,'SET',$3,$4,$5,$6,$7)`,
      [container.id, type, since, act.text, ctx.message?.id || null, ctx.ref || null, user?.id || null]);
    await tx.run(`UPDATE cntr_containers SET status='HOLD', hold_type=$2, hold_since=$3, hold_reason=$4, hold_released_at=NULL, updated_at=now() WHERE id=$1`,
      [container.id, type, since, act.text]);
    return { hold_type: type, hold: 'SET', hold_text: act.text };
  }
  // RELEASE / RETURN: the carrier cleared the container — close every open hold on it.
  await tx.run(`UPDATE cntr_holds SET status='RELEASED', released_at=now() WHERE container_id=$1 AND status='SET'`, [container.id]);
  await tx.run(`UPDATE cntr_containers SET hold_type=NULL, hold_since=NULL, hold_reason=NULL, hold_released_at=now(), updated_at=now() WHERE id=$1`, [container.id]);
  return { hold: act.action === 'RETURN' ? 'NONE' : 'RELEASED', hold_text: act.text };
}

/** Carrier EDI container-movement import (UN/EDIFACT CODECO D.95B reference layout or JSON report).
 * One message = one carrier report (one vessel / voyage, one carrier, N containers).
 *   8249 status 1..4 / 7  → refused: container ends up HOLD (customs / carrier), a cntr_holds row is opened; no job.
 *   8249 status 5          → import clearance given (arrival quarantine): the job is created from the arrival data
 *                            (shipper agent = carrier, office by port UN/LOCODE, ETA, free time) when no job is bound
 *                            by booking_ref / carrier_ref; the import DEM/DET tariff is applied up to the arrival
 *                            date (bill to owner; the tariff is kept as the quote) and an arrival-quarantine hold is opened.
 *   8249 status 6 / 9      → release: the hold is lifted (register status per the movement), the container is bound
 *                            to the job (its existing job or the one that carries its discharge landmark, else the job
 *                            created from the booking_ref / carrier_ref).
 *   8249 status 8          → empty returned: EMPTY_RETURN movement, status EMPTY_RETURNED.
 * Every state change is a cntr_movements row (RELEASE for 5/6/9, CUSTOMS_HOLD for 1..4/7, EMPTY_RETURN for 8).
 * Preview (default) validates everything and writes nothing; commit runs every container in its own savepoint. */
export async function importEdiMovements(tx, p, user) {
  const dryRun = p.commit !== true;
  const content = p.content ?? p.csv ?? p.message ?? '';
  const wanted = String(p.format || 'auto').toLowerCase();
  if (!['auto', 'edifact', 'json'].includes(wanted)) fail(422, 'format must be auto, edifact or json');
  const detected = detectEdiFormat(content);
  if (detected === 'empty') fail(422, 'message is empty — paste the carrier EDIFACT CODECO or JSON message');
  const format = wanted === 'auto' ? detected : wanted;
  if (format === 'edifact' && detected !== 'edifact') fail(422, 'format edifact was requested but the message is not a UN/EDIFACT interchange (UNB … UNZ)');
  if (format === 'json' && detected !== 'json') fail(422, 'format json was requested but the message is not JSON (it must start with { or [)');
  const parsed = format === 'edifact' ? parseEdifactMessages(content) : parseJsonMovements(content);
  // Hard syntax failures (envelope, JSON) with no parsable message: 422, nothing imported.
  if (!parsed.messages.length) fail(422, parsed.errors.join('; ') || 'no carrier message found in the EDI content');
  const isVendor = (x) => ['VENDOR', 'SUB_AGENT', 'OVERSEAS_PARTNER'].includes(String(x.partner_type).toUpperCase());
  const scoped = user && String(user.role) !== 'ADMIN' && user.office_id != null;
  const out = [];
  let seq = 0;
  let msgRow = null; // edi_messages row of the message being processed (not persisted on a dry run)
  let firstSyntaxErrors = parsed.errors.slice(); // UNB / UNZ / syntax errors not attributable to one message
  for (const rawMsg of parsed.messages) {
    seq++;
    const m = normaliseEdiMessage(rawMsg);
    const label = `Message ${seq}${m.ref ? ` ${m.ref}` : ''}`;
    const errs = [...m.errs];
    const preview = { message_ref: m.ref || `message-${seq}`, message_type: rawMsg.type || '', version: m.version, format: format.toUpperCase(), carrier: m.carrier, vessel: m.vessel, voyage: m.voyage, pol: m.pol || m.pol_unlocode, pod: m.pod || m.pod_unlocode, arrival: m.arrival || null, containers: m.containers.map((c) => `${c.container_no} [${c.action || '?'}${c.raw ? ' ' + c.raw : ''}]`).join(', ') };
    if (firstSyntaxErrors.length) { errs.unshift(...firstSyntaxErrors); firstSyntaxErrors = []; }
    // Carrier: partner code / exact name / numeric id. The reference layout's TDT carries the carrier name or a code.
    let carrier = null;
    if (m.carrier) {
      const c = await findPartner(tx, m.carrier, isVendor);
      if (!c) errs.push(`carrier "${m.carrier}" not found (use a partner code such as VEN-MSC)`);
      else if (c._wrong_role) errs.push(`carrier "${m.carrier}" is not a vendor / carrier / agent partner`);
      else carrier = c;
    }
    // Office of the arrival: POD / discharge location UN/LOCODE -> office; required for a QUARANTINE (new job). A scoped
    // user may only receive carrier messages for their own office when the message creates a job.
    const arrivalOffice = await officeForPort(tx, m.pod_unlocode || m.pod || '');
    if (errs.length) { out.push({ line: seq, status: 'error', error: errs.join('; '), data: preview }); continue; }
    // Resolve per-container jobs (inside the loop on the dry run, so previews show the target job).
    const plan = [];
    for (const c of m.containers) {
      const ex = await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [c.container_no]);
      let job = null; let jobFrom = null;
      if (m.booking_ref) {
        const j = await tx.one(`SELECT id, job_no, office_id, status FROM shipments WHERE UPPER(job_no)=UPPER($1)`, [m.booking_ref]);
        if (j) { job = j; jobFrom = 'booking_ref'; }
      }
      if (!job && m.carrier_ref) {
        const j = await tx.one(`SELECT id, job_no, office_id, status FROM shipments WHERE UPPER(mbl_no)=UPPER($1) OR UPPER(hbl_no)=UPPER($1) OR UPPER(awb_no)=UPPER($1) LIMIT 1`, [m.carrier_ref]);
        if (j) { job = j; jobFrom = 'carrier_ref'; }
      }
      if (!job && ex?.shipment_id) { job = await tx.one(`SELECT id, job_no, office_id, status FROM shipments WHERE id=$1`, [ex.shipment_id]); jobFrom = 'container'; }
      // A container already known (arrival message earlier) keeps its job even when this message has no reference.
      plan.push({ c, ex, job, jobFrom });
    }
    const errs2 = [];
    for (const { c, ex, job } of plan) {
      if (c.action === 'RELEASE' && !job) errs2.push(`${c.container_no}: no job found — give booking_ref (RFF+BN: job no) or carrier_ref (RFF+CR: MBL/HBL/AWB) in the message, or link the container to its job first`);
      if (c.action === 'RETURN' && !ex) errs2.push(`${c.container_no}: container is not in the register — the empty-return status needs a known container`);
      if (c.action === 'QUARANTINE') {
        // arriver / new job needs an office + arrival date; carrier acts as the shipper agent, the shipper is the container's owner when known
        if (!job && !arrivalOffice) errs2.push(`${c.container_no}: cannot resolve the arrival office from POD "${m.pod || m.pod_unlocode || ''}" — use a port UN/LOCODE of a branch (Jebel Ali AEJEA, Rotterdam NLRTM, Singapore SG SIN)`);
      }
      if (scoped && job && Number(job.office_id) !== Number(user.office_id)) errs2.push(`${c.container_no}: job ${job.job_no} belongs to another office`);
      else if (scoped && c.action === 'QUARANTINE' && !job && arrivalOffice && Number(arrivalOffice.id) !== Number(user.office_id)) errs2.push(`${c.container_no}: the arrival office ${arrivalOffice.code} is not your office`);
      void ex;
    }
    if (errs2.length) { out.push({ line: seq, status: 'error', error: errs2.join('; '), data: preview }); continue; }
    if (dryRun) { msgRow = null; out.push({ line: seq, status: 'valid', label: `${label} · ${m.containers.length} container(s): ${plan.map((x) => `${x.c.container_no} ${x.c.action}${x.job ? ' → ' + x.job.job_no : ''}`).join(', ')}`, data: preview }); continue; }
    // One edi_messages row per received message (status is updated with the outcome after the containers ran)
    msgRow = await tx.one(`INSERT INTO edi_messages(endpoint_id, direction, format, message_ref, carrier, vessel, voyage, kind, status, dry_run, raw, bytes, created_by) VALUES ($1,'IN',$2,$3,$4,$5,$6,$7,'RECEIVED',FALSE,$8,$9,$10) RETURNING *`,
      [p.endpoint_id || null, format, m.ref || null, m.carrier || null, m.vessel || null, m.voyage || null, 'CODECO', String(content), Buffer.byteLength(String(content), 'utf8'), user?.id || null]);
    const done = [];
    for (const item of plan) {
      const { c } = item;
      try {
        const r = await tx.atomic(async () => {
          let ex = item.ex; let job = item.job;
          const ctx = { arrivalDate: m.arrival_date, beforeDate: m.before_date, ref: m.ref || msgRow.message_ref, message: msgRow };
          const ts = m.arrival_date ? ediTs(m.arrival) : (m.before_date ? ediTs(m.before_arrival) : `${today()} 00:00:00`);
          const moveDate = ts;
          // 1) job for an arrival message that has none: create it from the carrier's arrival data
          let jobCreated = false;
          if (!job && c.action === 'QUARANTINE') {
            const created = await createFreightBooking(tx, {
              mode: 'SEA', direction: 'IMPORT', customer_id: carrier.id, office_id: arrivalOffice.id, carrier_id: carrier.id,
              shipper: carrier.code, consignee: m.booking_ref || undefined, vessel_flight: m.vessel || undefined, voyage: m.voyage || undefined,
              mbl_no: m.carrier_ref || undefined, pol: m.pod || m.pod_unlocode || undefined, pod: m.pol_unlocode || m.pol || undefined,
              etd: m.before_date || undefined, eta: m.arrival_date || undefined, cargo_desc: (c.goods_desc || '').slice(0, 200) || undefined,
              packages: c.packages ?? undefined, gross_weight: c.gross_weight != null ? String(c.gross_weight) : undefined, volume_cbm: c.volume_cbm != null ? String(c.volume_cbm) : undefined,
              container_type: c.container_type || undefined, use_rate_card: false, override: true,
              notes: `Created from carrier EDI ${ctx.ref} · ${m.vessel || ''} ${m.voyage || ''} · EDI arrival (origin agent ${carrier.code}, freight collect)`.trim(),
            }, user);
            job = { id: created.shipment.id, job_no: created.shipment.job_no, office_id: arrivalOffice.id, status: created.shipment.status };
            jobCreated = true;
            ex = await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [c.container_no]);
          }
          // 2) the container register row (new container arrives with the message)
          if (!ex) {
            if (!c.container_type) fail(422, `container ${c.container_no} is not in the register — give its container_type so it can be created`);
            if (job) {
              const att = await attachContainerToJob(tx, {
                container_no: c.container_no, container_type: c.container_type, seal_no: c.seals[0] || null, shipment_id: job.id, office_id: job.office_id,
                owner_partner_id: carrier.id, current_agent_id: carrier.id, container_status: 'IN_TRANSIT',
                free_until: c.free_until || m.arrival_date || null, notes: `Registered from carrier EDI ${ctx.ref}`, record_movement: false,
              }, user);
              ex = att.container;
            } else {
              // no job (a refusal for an unknown container, or a carrier report without a job reference): register it
              // in the arrival office (resolved from the POD UN/LOCODE), or the user's office for scoped users.
              ex = await registerContainer(tx, {
                container_no: c.container_no, container_type: c.container_type, status: 'IN_TRANSIT', owner_type: 'LEASED',
                owner_partner_id: carrier.id, current_agent_id: carrier.id, current_office_id: arrivalOffice?.id || user?.office_id || null,
                seal_no: c.seals[0] || null, free_until: c.free_until || m.arrival_date || null, last_location: m.pod || m.pod_unlocode || null,
                notes: `Registered from carrier EDI ${ctx.ref}`,
              }, user);
            }
            if (m.arrival_date && !ex.eta) ex = await tx.one(`UPDATE cntr_containers SET eta=$2::date, updated_at=now() WHERE id=$1 RETURNING *`, [ex.id, m.arrival_date]);
          } else {
            const sets = []; const vals = [ex.id];
            const set = (col, v) => { sets.push(`${col}=$${vals.length + 1}`); vals.push(v); };
            const freeUntil = c.free_until || (m.arrival_date && ex.free_until == null ? m.arrival_date : null);
            if (c.container_type && c.container_type !== ex.container_type) set('container_type', c.container_type);
            if (c.seals[0] && !ex.seal_no) set('seal_no', c.seals[0]);
            if (freeUntil && !ex.free_until) set('free_until', freeUntil);
            if (job && Number(ex.shipment_id || 0) !== Number(job.id)) set('shipment_id', job.id);
            if (m.arrival_date && !ex.eta) set('eta', m.arrival_date);
            if (!ex.current_agent_id) set('current_agent_id', carrier.id);
            if (sets.length) ex = await tx.one(`UPDATE cntr_containers SET ${sets.join(', ')}, updated_at=now() WHERE id=$1 RETURNING *`, vals);
          }
          // 3) movement ledger entry for the carrier status
          const moveType = c.action === 'RETURN' ? 'EMPTY_RETURN' : c.action === 'REFUSED' ? 'CUSTOMS_HOLD' : 'RELEASE';
          const moved = await postMovement(tx, {
            container_id: ex.id, movement_type: moveType, move_date: moveDate,
            from_office_id: ex.current_office_id || job?.office_id || null, to_office_id: job?.office_id || ex.current_office_id || null,
            to_agent_id: carrier.id, shipment_id: job?.id || ex.shipment_id || null,
            reference_no: ctx.ref || null, seal_no: c.seals[0] || null,
            notes: `Carrier EDI ${ctx.ref} · ${m.vessel || ''} ${m.voyage || ''} · status ${c.status} (${c.action_text})`.replace(/\s+/g, ' ').trim(),
            last_location: c.location || m.pod || m.pod_unlocode || null,
          }, user);
          // 4) hold / release side effects
          const hold = await applyEdiHold(tx, moved.container, c, ctx, user);
          // 5) the import-season DEM/DET tariff at arrival (status 5): quoted and recorded, billed to the owner
          let tariff = null;
          if (c.action === 'QUARANTINE') {
            const lc = String(m.pod_unlocode || m.pod || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const portCode = lc.length >= 5 ? lc.slice(2, 5) : lc;
            // Free time runs free_from -> free_until (inclusive); the tariff charges from the day after free_until to
            // the arrival date (free_from/free_until are YYYY-MM-DD date strings).
            const cut = c.free_from && c.free_until ? Math.max(0, Math.round((Date.parse(c.free_until + 'T00:00:00Z') - Date.parse(c.free_from + 'T00:00:00Z')) / 86400000) + 1) : undefined;
            tariff = await applyDetentionDemurrageTariff(tx, {
              container_no: c.container_no, charge_type: 'DEMURRAGE', end_date: m.arrival_date,
              start_date: c.free_from || undefined, free_days: cut !== undefined ? cut : undefined,
              port_code: portCode || undefined, bill_to: 'OWNER',
            }, user);
          }
          if (job && moved.container.shipment_id && Number(moved.container.shipment_id) === Number(job.id)) {
            try { await tx.atomic(() => syncJobContainerSummary(tx, job.id)); } catch { /* best effort */ }
          }
          return { moved, hold, tariff, job, jobCreated };
        });
        done.push({ container_no: c.container_no, action: c.action, status: r.moved.container.status, movement_type: r.moved.movement.movement_type, hold: r.hold.hold || null, job_no: r.job?.job_no || null, job_created: r.jobCreated, tariff: r.tariff ? { applied_no: r.tariff.application?.applied_no || null, total: r.tariff.quote?.total ?? null, chargeable_days: r.tariff.quote?.chargeable_days ?? null, currency: r.tariff.quote?.currency || null, posted: r.tariff.posted === true, reason: r.tariff.reason || null } : null });
      } catch (e) { done.push({ container_no: c.container_no, action: c.action, error: String(e.message || e) }); }
    }
    const failed = done.filter((d) => d.error);
    out.push({ line: seq, status: failed.length ? 'error' : 'processed', label: `${label} · ${done.filter((d) => !d.error).length}/${done.length} container(s) processed${failed.length ? ` · ${failed.length} failed` : ''}`, data: preview, containers: done });
    if (failed.length) out[out.length - 1].error = failed.map((d) => `${d.container_no}: ${d.error}`).join('; ');
    const msgStatus = failed.length === 0 ? 'PROCESSED' : failed.length === done.length ? 'ERROR' : 'PARTIAL';
    await tx.run(`UPDATE edi_messages SET status=$2, summary=$3, result_json=$4::jsonb WHERE id=$1`, [msgRow.id, msgStatus, out[out.length - 1].label, JSON.stringify({ line: seq, status: msgStatus, containers: done })]);
  }
  // message row: attach the result, update the status on the row inserted for the last message
  const allFailed = out.every((r) => r.status === 'error');
  const anyFailed = out.some((r) => r.status === 'error');
  if (!dryRun) {
    const summary = `${out.filter((r) => r.status === 'processed').length}/${out.length} message(s) processed · ${out.reduce((n, r) => n + (r.containers || []).filter((d) => !d.error).length, 0)} container(s) OK · ${out.reduce((n, r) => n + (r.containers || []).filter((d) => d.error).length, 0)} failed`;
    if (msgRow) await tx.run(`UPDATE edi_messages SET summary=$1 WHERE id=$2`, [summary, msgRow.id]);
    await audit(tx, null, 'IMPORT_EDI_MOVEMENTS', user?.id, null, { format, messages: out.length, failed: out.filter((r) => r.status === 'error').length, message_id: msgRow?.id || null }, `Carrier EDI container movements (${p.filename || (format === 'edifact' ? 'EDIFACT' : 'JSON')})`);
  }
  // summary(): processed rows count as "updated" for counted totals; map here so the result shape stays uniform.
  const rows = out.map((r) => (r.status === 'processed' ? { ...r, status: 'updated' } : r));
  return summarize('edi-movements', rows.length, dryRun, rows, { columns: [...EDI_REQUIRED, ...EDI_OPTIONAL], format, message_id: msgRow?.id || null, message_status: dryRun ? 'PREVIEWED' : (allFailed ? 'ERROR' : anyFailed ? 'PARTIAL' : 'PROCESSED') });
}
// ---------------------------------------------------------------- dispatcher + templates
/** Preview (default) or commit a CSV / EDI import for `kind` ('det-slabs' | 'bookings' | 'containers' | 'edi-movements'). */
export async function runImport(tx, kind, p, user) {
  const k = String(kind || p?.kind || '').toLowerCase();
  if (k === 'det-slabs') return importDetSlabs(tx, p, user);
  if (k === 'bookings') return importBookings(tx, p, user);
  if (k === 'containers') return importContainers(tx, p, user);
  if (k === 'edi-movements') return importEdiMovements(tx, p, user);
  fail(422, `unknown import kind "${kind || ''}" — use one of ${IMPORT_KINDS.join(', ')}`);
}
export const IMPORT_TEMPLATES = { 'det-slabs': SLAB_TEMPLATE, bookings: BOOKING_TEMPLATE, containers: CONTAINER_TEMPLATE };
export const IMPORT_HEADERS = {
  'det-slabs': [...SLAB_REQUIRED, ...SLAB_OPTIONAL],
  bookings: [...BOOKING_REQUIRED, ...BOOKING_OPTIONAL],
  containers: [...CONTAINER_REQUIRED, ...CONTAINER_OPTIONAL],
  'edi-movements': [...EDI_REQUIRED, ...EDI_OPTIONAL],
};
export const importTemplateCsv = (kind) => {
  if (kind === 'edi-movements') fail(422, 'edi-movements has no CSV template — paste an EDIFACT CODECO or JSON message (POST /api/imports/edi-movements/sample?format=edifact|json)');
  const t = IMPORT_TEMPLATES[kind]; if (!t) fail(422, `unknown import kind "${kind}"`);
  return t;
};
export const ediSample = (fmt) => (String(fmt || '').toLowerCase() === 'json' ? EDI_JSON_TEMPLATE : EDI_EDIFACT_TEMPLATE);
