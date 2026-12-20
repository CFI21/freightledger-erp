// Outbound documents — House Bill of Lading, Arrival Notice, Delivery Order, Debit Note, Credit Note
// generated as real PDF files (pure-JavaScript PDF writer, no external dependency) and persisted in
// outbound_documents so they can be re-downloaded later. Every document is tied to one Job ID.
import { dec, fmt, today, sum, mulRate } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { getShipment, getPartner } from '../core/masters.mjs';
import { assertOffice, officeScoped } from '../core/scope.mjs';
import { getJobCosting } from './events.mjs';

export const OUTBOUND_TYPES = {
  HOUSE_BL: { label: 'House Bill of Lading', prefix: 'HBL', needs_cargo: true },
  ARRIVAL_NOTICE: { label: 'Arrival Notice', prefix: 'AN', needs_cargo: true },
  DELIVERY_ORDER: { label: 'Delivery Order', prefix: 'DO', needs_cargo: true },
  DEBIT_NOTE: { label: 'Debit Note', prefix: 'DN', needs_cargo: false },
  CREDIT_NOTE: { label: 'Credit Note', prefix: 'CN', needs_cargo: false },
};

// ------------------------------------------------------------------------------ PDF writer
// A minimal but standards-compliant PDF 1.4 writer: Helvetica core fonts, one page tree, optional
// font families (regular + bold), WinAnsi text with escaping. Layout is done by the caller in points
// (A4 = 595 x 842, origin top-left, y grows downwards).
const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 40;

function pdfEscape(s) {
  return String(s ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    // WinAnsi-safe transliteration for the common non-Latin-1 punctuation we might print.
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u20AC/g, 'EUR');
}

class PdfDoc {
  constructor({ title = 'Document', subject = '' } = {}) {
    this.pages = [];
    this.page = null;
    this.title = title;
    this.subject = subject;
    this.newPage();
  }
  newPage() {
    this.page = { ops: [] };
    this.pages.push(this.page);
    return this;
  }
  ensure(y, needed = 0) {
    if (y + needed > PAGE_H - MARGIN) { this.newPage(); return MARGIN; }
    return y;
  }
  text(x, y, s, { size = 9, bold = false, color = [0.1, 0.15, 0.2], align = 'left' } = {}) {
    const str = String(s ?? '');
    if (!str) return;
    const font = bold ? 'F2' : 'F1';
    // Rough Helvetica width: 0.52 em average; right/center alignment only needs an estimate.
    const w = str.length * size * 0.5;
    let tx = x;
    if (align === 'right') tx = x - w;
    else if (align === 'center') tx = x - w / 2;
    this.page.ops.push(`BT /${font} ${size} Tf ${color[0]} ${color[1]} ${color[2]} rg ${tx.toFixed(1)} ${(PAGE_H - y).toFixed(1)} Td (${pdfEscape(str)}) Tj ET`);
  }
  line(x1, y1, x2, y2, { width = 0.5, color = [0.75, 0.8, 0.85] } = {}) {
    this.page.ops.push(`${color[0]} ${color[1]} ${color[2]} RG ${width} w ${x1.toFixed(1)} ${(PAGE_H - y1).toFixed(1)} m ${x2.toFixed(1)} ${(PAGE_H - y2).toFixed(1)} l S`);
  }
  rect(x, y, w, h, { fill = null, stroke = null, width = 0.5 } = {}) {
    const op = [];
    if (fill) op.push(`${fill[0]} ${fill[1]} ${fill[2]} rg`);
    if (stroke) op.push(`${stroke[0]} ${stroke[1]} ${stroke[2]} RG ${width} w`);
    op.push(`${x.toFixed(1)} ${(PAGE_H - y - h).toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re`);
    op.push(fill && stroke ? 'B' : fill ? 'f' : 'S');
    this.page.ops.push(op.join(' '));
  }
  wrap(s, maxChars) {
    const words = String(s ?? '').split(/\s+/).filter(Boolean);
    const out = [];
    let cur = '';
    for (const w of words) {
      if ((cur + ' ' + w).trim().length > maxChars) { if (cur) out.push(cur); cur = w; }
      else cur = (cur + ' ' + w).trim();
    }
    if (cur) out.push(cur);
    return out;
  }
  /** Draw a table; returns the y coordinate below the table. Columns: { label, width, align, key }. */
  table(x, y, columns, rows, { size = 8.5, rowH = 16, headerFill = [0.92, 0.95, 0.97] } = {}) {
    const totalW = columns.reduce((a, c) => a + c.width, 0);
    const drawHeader = () => {
      this.rect(x, y, totalW, rowH, { fill: headerFill });
      let cx = x;
      for (const c of columns) {
        const tx = c.align === 'right' ? cx + c.width - 5 : cx + 4;
        this.text(tx, y + rowH - 5, c.label, { size: size - 1, bold: true, color: [0.2, 0.32, 0.42], align: c.align === 'right' ? 'right' : 'left' });
        cx += c.width;
      }
      y += rowH;
      this.line(x, y, x + totalW, y);
    };
    drawHeader();
    for (const r of rows) {
      const cells = columns.map((c) => {
        const v = typeof c.key === 'function' ? c.key(r) : r[c.key];
        return Array.isArray(v) ? v : this.wrap(v ?? '', Math.floor(c.width / (size * 0.5)) - 1);
      });
      const lines = Math.max(1, ...cells.map((c) => (Array.isArray(c) ? c.length : 1)));
      const h = Math.max(rowH, lines * (size + 2) + 4);
      if (y + h > PAGE_H - MARGIN) { this.newPage(); y = MARGIN; drawHeader(); }
      let cx = x;
      columns.forEach((c, i) => {
        const arr = Array.isArray(cells[i]) ? cells[i] : [cells[i]];
        arr.forEach((ln, k) => {
          const tx = c.align === 'right' ? cx + c.width - 5 : cx + 4;
          this.text(tx, y + size + 3 + k * (size + 2), ln, { size, align: c.align === 'right' ? 'right' : 'left' });
        });
        cx += c.width;
      });
      y += h;
      this.line(x, y, x + totalW, y);
    }
    return y;
  }
  toBuffer() {
    const objects = [];
    const add = (body) => { objects.push(body); return objects.length; };
    // 1: catalog, 2: pages, 3: font F1, 4: font F2, 5: font F3 (Courier)
    const fontF1 = add(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`);
    const fontF2 = add(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`);
    const fontF3 = add(`<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>`);
    const pageIds = [];
    const pagesIdx = add(null); // placeholder for the pages tree (object 2)
    for (const p of this.pages) {
      const stream = p.ops.join('\n');
      const contentId = add(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`);
      const pageId = add(`<< /Type /Page /Parent ${pagesIdx} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${fontF1} 0 R /F2 ${fontF2} 0 R /F3 ${fontF3} 0 R >> >> /Contents ${contentId} 0 R >>`);
      pageIds.push(pageId);
    }
    objects[pagesIdx - 1] = `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
    const infoId = add(`<< /Title (${pdfEscape(this.title)}) /Subject (${pdfEscape(this.subject)}) /Producer (FreightLedger ERP) /CreationDate (D:${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z) >>`);
    const catalogId = add(`<< /Type /Catalog /Pages ${pagesIdx} 0 R >>`);
    // The catalog must be the first object of the trailer references; insertion order above puts fonts first,
    // which is fine — the trailer just names the catalog object id.
    const chunks = [];
    const offsets = [];
    let pos = 0;
    const push = (s) => { const b = Buffer.from(s, 'latin1'); chunks.push(b); pos += b.length; };
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    objects.forEach((body, i) => {
      offsets.push(pos);
      push(`${i + 1} 0 obj\n${body}\nendobj\n`);
    });
    const xrefPos = pos;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
    push(xref);
    push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
    return Buffer.concat(chunks);
  }
}

// ------------------------------------------------------------------------------ shared document blocks
function header(doc, brand, title, rightLines = []) {
  let y = MARGIN;
  doc.text(MARGIN, y + 14, 'FreightLedger ERP', { size: 16, bold: true, color: [0.12, 0.31, 0.48] });
  doc.text(MARGIN, y + 28, brand, { size: 9, color: [0.36, 0.42, 0.49] });
  let ry = y + 14;
  for (const ln of rightLines) {
    doc.text(PAGE_W - MARGIN, ry, ln.text, { size: ln.size || 9, bold: !!ln.bold, align: 'right' });
    ry += ln.size ? ln.size + 5 : 14;
  }
  doc.text(PAGE_W - MARGIN, y + 14, title, { size: 15, bold: true, align: 'right', color: [0.12, 0.31, 0.48] });
  y += 44;
  doc.line(MARGIN, y, PAGE_W - MARGIN, y, { width: 2, color: [0.12, 0.31, 0.48] });
  return y + 18;
}

function kvBlock(doc, x, y, items, { cols = 2, colW = 0, labelW = 0 } = {}) {
  // items: [[label, value], ...] laid out in `cols` columns.
  const width = colW || (PAGE_W - 2 * MARGIN) / cols;
  let cy = y;
  for (let i = 0; i < items.length; i += cols) {
    items.slice(i, i + cols).forEach(([k, v], j) => {
      const cx = x + j * width;
      doc.text(cx, cy, k.toUpperCase(), { size: 6.5, color: [0.5, 0.56, 0.62], bold: true });
      doc.text(cx, cy + 11, String(v ?? '—') || '—', { size: 9 });
    });
    cy += 26;
  }
  return cy;
}

function footer(doc, left) {
  const n = doc.pages.length;
  doc.pages.forEach((p, i) => {
    const y = PAGE_H - 22;
    p.ops.push(`0.5 0.56 0.62 RG 0.5 w ${MARGIN} ${PAGE_H - y + 8} m ${PAGE_W - MARGIN} ${PAGE_H - y + 8} l S`);
    p.ops.push(`BT /F1 7 Tf 0.45 0.5 0.55 rg ${MARGIN} ${PAGE_H - y} Td (${pdfEscape(left)}) Tj ET`);
    p.ops.push(`BT /F1 7 Tf 0.45 0.5 0.55 rg ${PAGE_W - MARGIN - 60} ${PAGE_H - y} Td (Page ${i + 1} of ${n}) Tj ET`);
  });
}

const iso = (v) => (v ? String(v).slice(0, 10) : '');
const money = (v, ccy) => `${ccy || ''} ${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();

// ------------------------------------------------------------------------------ helpers
async function nextDocNo(tx, prefix) {
  const n = await tx.val(`SELECT COUNT(*)::int FROM outbound_documents WHERE doc_no LIKE $1`, [`${prefix}-%`]);
  const year = new Date().getFullYear();
  return `${prefix}-${year}-${String(Number(n) + 1).padStart(4, '0')}`;
}

async function loadContext(tx, shipmentIdOrJob) {
  const s = await getShipment(tx, shipmentIdOrJob);
  const customer = await getPartner(tx, s.customer_id);
  const office = await tx.one(`SELECT * FROM offices WHERE id=$1`, [s.office_id]);
  const refs = await tx.one(`SELECT * FROM shipment_booking_details WHERE shipment_id=$1`, [s.id]);
  const booking = await tx.one(`SELECT * FROM bookings WHERE shipment_id=$1 ORDER BY id DESC LIMIT 1`, [s.id]);
  const containers = await tx.q(`SELECT container_no, container_type, seal_no, status FROM cntr_containers WHERE shipment_id=$1 ORDER BY id`, [s.id]).catch(() => []);
  const charges = await tx.q(
    `SELECT sc.*, cc.description AS cc_desc FROM shipment_charges sc LEFT JOIN charge_codes cc ON cc.code=sc.charge_code
      WHERE sc.shipment_id=$1 AND sc.status <> 'CANCELLED' ORDER BY sc.layer, sc.id`, [s.id]);
  return { s, customer, office, refs, booking, containers, charges };
}

// ------------------------------------------------------------------------------ documents
function buildHouseBl(ctx, meta, doc) {
  const { s, customer, office, refs, booking, containers, charges } = ctx;
  let y = header(doc, 'House Bill of Lading · non-negotiable', 'HOUSE BILL OF LADING', [
    { text: `No. ${meta.doc_no}`, size: 11, bold: true },
    { text: `Issued ${meta.issue_date || today()}` },
  ]);
  const shipper = refs?.shipper || customer.name;
  const consignee = refs?.consignee || customer.name;
  const notify = refs?.notify_party || customer.name;
  y = kvBlock(doc, MARGIN, y, [['Shipper', shipper], ['Consignee', consignee]]);
  y = kvBlock(doc, MARGIN, y, [['Notify party', notify], ['Job ID / Booking', `${s.job_no}${booking?.booking_no ? ' · ' + booking.booking_no : ''}`]]);
  y += 4;
  doc.line(MARGIN, y, PAGE_W - MARGIN, y);
  y += 16;
  y = kvBlock(doc, MARGIN, y, [['Port of loading', refs?.pol || s.pol || s.origin], ['Port of discharge', refs?.pod || s.pod || s.destination]]);
  y = kvBlock(doc, MARGIN, y, [['Vessel / voyage', [s.vessel, refs?.voyage].filter(Boolean).join(' · ') || refs?.vessel_flight], ['Master B/L', s.mbl_no || refs?.mbl_no || '—']]);
  y = kvBlock(doc, MARGIN, y, [['House B/L', s.hbl_no || refs?.hbl_no || meta.doc_no], ['Place / date of issue', `${office?.name || office?.code || ''} · ${meta.issue_date || today()}`]]);
  y = kvBlock(doc, MARGIN, y, [['Cargo description', refs?.cargo_desc || meta.cargo_desc || s.origin || 'General cargo'], ['Incoterm', s.incoterm || '—']]);
  y += 6;
  doc.line(MARGIN, y, PAGE_W - MARGIN, y);
  y += 16;
  doc.text(MARGIN, y, 'CONTAINERS', { size: 9, bold: true, color: [0.12, 0.31, 0.48] });
  y += 8;
  const cRows = containers.length
    ? containers.map((c) => ({ container_no: c.container_no, type: c.container_type || '', seal: c.seal_no || '', status: c.status }))
    : [{ container_no: s.container_no || '—', type: s.container_type || '', seal: '', status: '—' }];
  y = doc.table(MARGIN, y, [
    { label: 'Container no', key: 'container_no', width: 150 },
    { label: 'Type', key: 'type', width: 60 },
    { label: 'Seal no', key: 'seal', width: 100 },
    { label: 'Status', key: 'status', width: 100 },
  ], cRows);
  y += 14;
  doc.text(MARGIN, y, 'CHARGES', { size: 9, bold: true, color: [0.12, 0.31, 0.48] });
  y += 8;
  const chargeCols = [
    { label: 'Description', key: 'description', width: 300 },
    { label: 'Charge code', key: 'charge_code', width: 60 },
    { label: 'Qty', key: (r) => String(Number(r.qty || 0)), width: 40, align: 'right' },
    { label: 'Amount', key: (r) => money(r.amount, r.doc_currency || s.currency), width: 75, align: 'right' },
  ];
  const sell = charges.filter((c) => c.layer === 'SELL').map((c) => ({ ...c, description: c.description }));
  const cost = charges.filter((c) => c.layer === 'COST').map((c) => ({ ...c, description: c.description }));
  y = doc.table(MARGIN, y, chargeCols, sell.length ? sell : [{ description: 'No sell charges', charge_code: '', qty: 0, amount: 0, doc_currency: s.currency }]);
  if (cost.length) {
    y += 10;
    doc.text(MARGIN, y, 'COST (not billed to consignee)', { size: 9, bold: true, color: [0.12, 0.31, 0.48] });
    y += 8;
    y = doc.table(MARGIN, y, chargeCols, cost);
  }
  y += 12;
  doc.text(MARGIN, y, 'SHIPPER DECLARATION: The goods are said to be in apparent good order and condition. This House Bill of Lading is not negotiable and is subject to the carrier standard terms & conditions.', { size: 7.5, color: [0.4, 0.45, 0.5] });
  footer(doc, `${doc.title} · ${s.job_no}`);
}

function buildArrivalNotice(ctx, meta, doc) {
  const { s, customer, office, refs, booking } = ctx;
  let y = header(doc, 'Arrival notice', 'ARRIVAL NOTICE', [
    { text: `No. ${meta.doc_no}`, size: 11, bold: true },
    { text: `Issued ${meta.issue_date || today()}` },
  ]);
  y = kvBlock(doc, MARGIN, y, [['Consignee / notify', refs?.consignee || customer.name], ['Job ID', s.job_no]]);
  y = kvBlock(doc, MARGIN, y, [['Vessel / flight', s.vessel || refs?.vessel_flight || '—'], ['Voyage', refs?.voyage || '—']]);
  y = kvBlock(doc, MARGIN, y, [['Port of discharge', s.pod || s.destination || '—'], ['Place of delivery', refs?.delivery_place || s.destination || '—']]);
  y = kvBlock(doc, MARGIN, y, [['Estimated arrival (ETA)', iso(s.eta) || '—'], ['Estimated departure (ETD)', iso(s.etd) || '—']]);
  y = kvBlock(doc, MARGIN, y, [['Containers', s.container_no || '—'], ['Container type', s.container_type || refs?.container_type || '—']]);
  y = kvBlock(doc, MARGIN, y, [['Packages', refs?.packages ?? '—'], ['Gross weight (kg)', refs?.gross_weight ?? '—']]);
  y = kvBlock(doc, MARGIN, y, [['Volume (CBM)', refs?.volume_cbm ?? '—'], ['Chargeable weight (kg)', refs?.chargeable_weight ?? '—']]);
  y += 6;
  doc.line(MARGIN, y, PAGE_W - MARGIN, y);
  y += 16;
  doc.text(MARGIN, y, 'CARGO DESCRIPTION', { size: 9, bold: true, color: [0.12, 0.31, 0.48] });
  y += 12;
  for (const ln of doc.wrap(refs?.cargo_desc || meta.cargo_desc || 'General cargo', 100)) { doc.text(MARGIN, y, ln, { size: 9 }); y += 12; }
  y += 12;
  doc.text(MARGIN, y, 'Please arrange clearance and collection of the cargo. Storage / demurrage charges may apply after free time.', { size: 8, color: [0.4, 0.45, 0.5] });
  footer(doc, `${doc.title} · ${s.job_no}`);
}

function buildDeliveryOrder(ctx, meta, doc) {
  const { s, customer, office, refs, booking, containers } = ctx;
  let y = header(doc, 'Delivery order', 'DELIVERY ORDER', [
    { text: `No. ${meta.doc_no}`, size: 11, bold: true },
    { text: `Issued ${meta.issue_date || today()}` },
  ]);
  const releaseTo = meta.release_to || refs?.consignee || customer.name;
  y = kvBlock(doc, MARGIN, y, [['Release to', releaseTo], ['Consignee', refs?.consignee || customer.name]]);
  y = kvBlock(doc, MARGIN, y, [['Job ID', s.job_no], ['Master / House B/L', s.mbl_no || s.hbl_no || '—']]);
  y = kvBlock(doc, MARGIN, y, [['Port of discharge', s.pod || s.destination || '—'], ['Vessel / voyage', [s.vessel, refs?.voyage].filter(Boolean).join(' · ') || '—']]);
  y = kvBlock(doc, MARGIN, y, [['Delivery place', refs?.delivery_place || s.destination || '—'], ['Pickup place', refs?.pickup_place || s.origin || '—']]);
  y += 6;
  doc.line(MARGIN, y, PAGE_W - MARGIN, y);
  y += 16;
  doc.text(MARGIN, y, 'CONTAINERS RELEASED', { size: 9, bold: true, color: [0.12, 0.31, 0.48] });
  y += 8;
  const cRows = containers.length
    ? containers.map((c) => ({ container_no: c.container_no, type: c.container_type || '', seal: c.seal_no || '', status: c.status }))
    : [{ container_no: s.container_no || '—', type: s.container_type || '', seal: '', status: '—' }];
  y = doc.table(MARGIN, y, [
    { label: 'Container no', key: 'container_no', width: 150 },
    { label: 'Type', key: 'type', width: 60 },
    { label: 'Seal no', key: 'seal', width: 100 },
    { label: 'Status', key: 'status', width: 100 },
  ], cRows);
  y += 16;
  doc.text(MARGIN, y, 'The above cargo is released to the party named above against this Delivery Order. Please return the empty container to the nominated depot before the free-time expiry.', { size: 8, color: [0.4, 0.45, 0.5] });
  footer(doc, `${doc.title} · ${s.job_no}`);
}

function partyBlock(doc, x, y, title, lines) {
  doc.text(x, y, title.toUpperCase(), { size: 7, bold: true, color: [0.5, 0.56, 0.62] });
  let cy = y + 12;
  for (const ln of lines) {
    if (ln) { doc.text(x, cy, ln, { size: 9 }); cy += 11; }
  }
  return cy;
}

function buildNote(ctx, meta, doc, isCredit) {
  const { s, customer, office, charges } = ctx;
  const kind = isCredit ? 'CREDIT NOTE' : 'DEBIT NOTE';
  const noteNo = meta.doc_no;
  const noteDate = meta.issue_date || today();
  let y = header(doc, `${isCredit ? 'Credit' : 'Debit'} note · adjust account`, kind, [
    { text: `No. ${noteNo}`, size: 11, bold: true },
    { text: `Date ${noteDate}` },
  ]);
  // Filter charges: charged-to-customer lines (SELL). The note carries either explicit charge ids or all lines.
  const lines = (meta.charge_ids && meta.charge_ids.length
    ? charges.filter((c) => meta.charge_ids.includes(Number(c.id)))
    : charges.filter((c) => c.layer === 'SELL' && c.charge_type !== 'ESTIMATED')).map((c) => ({ ...c }));
  const total = sum(lines.map((c) => dec(c.amount)));
  const ccy = s.currency;
  y += 4;
  const leftEnd = partyBlock(doc, MARGIN, y, 'From', ['FreightLedger ERP', office?.name || '', office?.code ? `Office ${office.code}` : '', office?.address || '']);
  partyBlock(doc, MARGIN + 280, y, isCredit ? 'Credit to' : 'Charge to', [customer.name, customer.code ? `Code ${customer.code}` : '', customer.email || '', `Currency ${ccy}`]);
  y = Math.max(leftEnd, y + 54) + 12;
  doc.line(MARGIN, y, PAGE_W - MARGIN, y);
  y += 16;
  y = kvBlock(doc, MARGIN, y, [['Job ID', s.job_no], ['Customer', customer.name]]);
  y = kvBlock(doc, MARGIN, y, [['Currency', ccy], ['Note date', noteDate]]);
  y += 10;
  doc.text(MARGIN, y, isCredit ? 'We credit your account with the following' : 'Please debit your account with the following', { size: 9, color: [0.3, 0.36, 0.42] });
  y += 14;
  const cols = [
    { label: 'Description', key: (r) => r.description, width: 300 },
    { label: 'Charge code', key: 'charge_code', width: 60 },
    { label: 'Amount', key: (r) => money(r.amount, ccy), width: 75, align: 'right' },
  ];
  y = doc.table(MARGIN, y, cols, lines.length ? lines : [{ description: 'No billable lines', charge_code: '', amount: 0 }]);
  y += 12;
  doc.rect(MARGIN + 280, y - 4, 235, 34, { fill: [0.92, 0.95, 0.97] });
  doc.text(MARGIN + 290, y + 9, 'TOTAL', { size: 9, bold: true, color: [0.2, 0.32, 0.42] });
  doc.text(PAGE_W - MARGIN - 8, y + 9, money(total, ccy), { size: 12, bold: true, align: 'right', color: [0.12, 0.31, 0.48] });
  y += 30;
  if (meta.reason || meta.notes) {
    doc.text(MARGIN, y, 'REASON / NOTES', { size: 8, bold: true, color: [0.5, 0.56, 0.62] });
    y += 11;
    for (const ln of doc.wrap(meta.reason || meta.notes, 110)) { doc.text(MARGIN, y, ln, { size: 9 }); y += 11; }
  }
  y += 14;
  doc.text(MARGIN, y, isCredit ? 'This credit note reduces the amount payable on your account.' : 'This debit note increases the amount payable on your account.', { size: 8, color: [0.4, 0.45, 0.5] });
  footer(doc, `${doc.title} · ${s.job_no}`);
  return { lines, total };
}

// ------------------------------------------------------------------------------ API
export async function generateOutboundDocument(tx, p, user) {
  const type = String(p.doc_type || '').toUpperCase();
  const meta = OUTBOUND_TYPES[type];
  if (!meta) fail(422, `doc_type must be one of ${Object.keys(OUTBOUND_TYPES).join(', ')}`);
  const shipment = await getShipment(tx, p.shipment_id);
  assertOffice(user, shipment.office_id, `job ${shipment.job_no}`);
  const ctx = await loadContext(tx, shipment.id);
  const s = ctx.s;
  const docNo = String(p.doc_no || '').trim() || await nextDocNo(tx, meta.prefix);
  const existing = await tx.one(`SELECT id FROM outbound_documents WHERE doc_no=$1`, [docNo]);
  if (existing) fail(409, `document ${docNo} already exists`);
  const issueDate = p.issue_date || today();
  const dateTitle = `${meta.label} ${docNo}`;
  const doc = new PdfDoc({ title: dateTitle, subject: `${meta.label} for ${s.job_no}` });
  let amount = 0n;
  let partnerId = s.customer_id;
  let ccy = s.currency;
  let payload = {};
  if (type === 'HOUSE_BL') {
    buildHouseBl(ctx, { ...p, doc_no: docNo, issue_date: issueDate }, doc);
  } else if (type === 'ARRIVAL_NOTICE') {
    buildArrivalNotice(ctx, { ...p, doc_no: docNo, issue_date: issueDate }, doc);
  } else if (type === 'DELIVERY_ORDER') {
    buildDeliveryOrder(ctx, { ...p, doc_no: docNo, issue_date: issueDate }, doc);
  } else if (type === 'DEBIT_NOTE' || type === 'CREDIT_NOTE') {
    const res = buildNote(ctx, { ...p, doc_no: docNo, issue_date: issueDate }, doc, type === 'CREDIT_NOTE');
    amount = res.total;
    payload = { lines: res.lines.map((l) => ({ id: l.id, charge_code: l.charge_code, description: l.description, amount: l.amount })), total: fmt(amount), reason: p.reason || null };
  }
  const pdf = doc.toBuffer();
  // amount_base: job currency -> customer currency (USD) at the job exchange rate.
  const amountBase = amount === 0n ? '0' : fmt(mulRate(amount, s.exchange_rate_cust || '1'));
  const filename = `freightledger-${docNo}-${s.job_no}.pdf`.replace(/[^\w.\-]/g, '_');
  const row = await tx.one(
    `INSERT INTO outbound_documents(doc_type, doc_no, shipment_id, office_id, partner_id, currency, total_amount, total_base, payload, pdf, pdf_size, filename, status, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ISSUED',$13,$14) RETURNING id, doc_type, doc_no, shipment_id, office_id, partner_id, currency, total_amount, total_base, payload, pdf, pdf_size, filename, status, notes, created_by, created_at`,
    [type, docNo, s.id, s.office_id, partnerId, ccy, fmt(amount), amountBase, JSON.stringify(payload), pdf, pdf.length, filename, p.notes || null, user?.id || null]
  );
  return { document: row, job_no: s.job_no };
}

export async function listOutboundDocuments(tx, q = {}) {
  return tx.q(
    `SELECT d.id, d.doc_type, d.doc_no, d.shipment_id, s.job_no, d.office_id, o.code AS office_code, d.partner_id, p.name AS partner_name,
            d.currency, d.total_amount, d.pdf_size, d.filename, d.status, d.notes, d.created_by, d.created_at
       FROM outbound_documents d
       JOIN shipments s ON s.id=d.shipment_id
       JOIN offices o ON o.id=d.office_id
       LEFT JOIN partners p ON p.id=d.partner_id
      WHERE ($1::text IS NULL OR d.doc_type=$1)
        AND ($2::int IS NULL OR d.shipment_id=$2)
        AND ($3::int IS NULL OR d.office_id=$3)
        AND ($4::text IS NULL OR d.status=$4)
      ORDER BY d.id DESC LIMIT $5`,
    [q.doc_type ? String(q.doc_type).toUpperCase() : null, q.shipment_id ? Number(q.shipment_id) : null, q.office_id != null && q.office_id !== '' ? Number(q.office_id) : null, q.status ? String(q.status).toUpperCase() : null, Math.min(Number(q.limit) || 100, 500)]
  );
}

export async function getOutboundDocument(tx, id, user, { withPdf = false } = {}) {
  const d = await tx.one(`SELECT d.*, s.job_no, o.code AS office_code FROM outbound_documents d JOIN shipments s ON s.id=d.shipment_id JOIN offices o ON o.id=d.office_id WHERE d.id=$1`, [Number(id)]);
  if (!d) fail(404, 'outbound document not found');
  assertOffice(user, d.office_id, `document ${d.doc_no}`);
  if (withPdf) return d;
  const { pdf, ...rest } = d;
  return rest;
}

export async function cancelOutboundDocument(tx, id, user) {
  const d = await tx.one(`SELECT * FROM outbound_documents WHERE id=$1`, [Number(id)]);
  if (!d) fail(404, 'outbound document not found');
  assertOffice(user, d.office_id, `document ${d.doc_no}`);
  if (d.status === 'CANCELLED') fail(409, `document ${d.doc_no} is already cancelled`);
  return tx.one(`UPDATE outbound_documents SET status='CANCELLED', cancelled_at=now(), cancelled_by=$2 WHERE id=$1 RETURNING id, doc_type, doc_no, status, cancelled_at`, [d.id, user?.id || null]);
}
