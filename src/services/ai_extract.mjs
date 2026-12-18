// Step 3: AI Document Extraction (deterministic OCR-lite pipeline over PDF text layer / CSV)
// Produces a Unified Document (UD) with per-field confidence + GL account & Shipment mappings.
import fs from 'node:fs';
import path from 'node:path';
import * as pdfParseMod from 'pdf-parse';
import XLSX from 'xlsx';

const DATE_RE = /(20\d{2}-\d{1,2}-\d{1,2})/;
const NUM_RE = /^-?\d{1,3}(,\d{3})*(\.\d+)?$|^-?\d+(\.\d+)?$/;

export async function extractText(buffer, filename, mime) {
  const ext = path.extname(filename || '').toLowerCase();
  if (mime === 'application/pdf' || ext === '.pdf' || buffer.slice(0, 4).toString() === '%PDF') {
    const { PDFParse } = pdfParseMod;
    const parser = new PDFParse({ data: buffer });
    try {
      const res = await parser.getText();
      return res.text || '';
    } finally { try { await parser.destroy(); } catch { /* noop */ } }
  }
  if (ext === '.xlsx' || ext === '.xls') {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    return wb.SheetNames.map((n) => XLSX.utils.sheet_to_csv(wb.Sheets[n])).join('\n');
  }
  return buffer.toString('utf8');
}

function parseNum(s) { return Number(String(s).replace(/,/g, '')); }

function conf(...scores) { return Math.min(...scores); }

function findVendor(text, partners) {
  const up = text.toUpperCase();
  for (const p of partners) {
    const key = p.name.split(' ')[0].toUpperCase();
    if (key.length >= 3 && up.includes(key)) return { partner: p, confidence: p.code ? 0.95 : 0.8 };
  }
  return { partner: null, confidence: 0 };
}

function findJob(tx, text, shipments) {
  const m = text.match(/SHP[-\s]?\d{3,}/i);
  if (m) {
    const job = m[0].toUpperCase().replace(/\s/g, '');
    const hit = shipments.find((s) => s.job_no === job || s.job_no.replace('-', '') === job.replace('-', ''));
    if (hit) return { shipment: hit, confidence: 0.98 };
  }
  // fallback: match container number / MBL against shipments
  const c = text.match(/([A-Z]{4}\d{7})/);
  if (c) { const hit = shipments.find((s) => s.container_no === c[1]); if (hit) return { shipment: hit, confidence: 0.82 }; }
  const b = text.match(/([A-Z]{4}\d{9})|(\d{3}-\d{8})/);
  if (b) { const hit = shipments.find((s) => s.mbl_no === b[0] || s.awb_no === b[0]); if (hit) return { shipment: hit, confidence: 0.78 }; }
  return { shipment: null, confidence: 0 };
}

function mapGlAccount(tx, description, docType, vendor) {
  const d = description.toUpperCase();
  const rules = [
    [/OCEAN|OFR|SEA FREIGHT|FREIGHT/, '5100', 0.92],
    [/THC|TERMINAL/, '5110', 0.9],
    [/CUSTOMS|DUTY|DUTIES/, '5120', 0.88],
    [/PORT|WHARF|MOORING|SLAB/, '5130', 0.85],
    [/BL FEE|DOCUMENTATION|DOC FEE|AWBL|AWB FEE/, '5140', 0.86],
    [/FLEET|TRUCK|HAULAGE|TRIP/, '5150', 0.8],
    [/SUB-AGENT|AGENT FEE|CO-LOADER/, '5160', 0.8],
    [/STORAGE|WAREHOUSE|CFS|PALLET/, '5170', 0.8],
    [/BANK CHARGE|WIRE|TT FEE/, '5240', 0.75],
    [/AIR|AWB|UPLIFT/, '5100', 0.9],
  ];
  for (const [re, code, c] of rules) if (re.test(d)) return { account_code: code, confidence: c };
  return { account_code: '5100', confidence: 0.55 };
}

/** Parse a vendor/carrier bill or customs receipt text into a Unified Document */
export async function extractVendorBill(tx, text, docType = 'VENDOR_BILL') {
  const partners = await tx.q(`SELECT * FROM partners WHERE partner_type IN ('VENDOR','SUB_AGENT','OVERSEAS_PARTNER','CUSTOMER')`);
  const shipments = await tx.q(`SELECT * FROM shipments`);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const fields = [];
  const add = (key, label, value, confidence) => { if (value !== null && value !== undefined && value !== '') fields.push({ field_key: key, field_label: label, value: String(value), confidence: Number(confidence.toFixed(2)) }); };

  const v = findVendor(text, partners);
  const vendor = v.partner;
  add('vendor', 'Vendor Name', vendor?.name || null, v.confidence);
  if (vendor) add('vendor_id', 'Vendor Code', vendor.code, v.confidence);

  // document number: INV-xxxx / BILL-xxxx / CN-xxxx
  const docNo = text.match(/\b(INV[-\s]?[A-Z0-9]{3,}|BILL[-\s]?[A-Z0-9]{3,}|CN[-\s]?[0-9]{3,}|MSKU\d+|CUST-\d+)\b/i);
  add('document_no', 'Vendor Bill No', docNo ? docNo[0].toUpperCase().replace(/\s/g, '') : null, docNo ? 0.9 : 0);

  const dates = [...text.matchAll(new RegExp(DATE_RE.source + '|\\d{2}\\/\\d{2}\\/20\\d{2}', 'g'))].map((m) => m[0]);
  const normDate = (s) => {
    if (!s) return null;
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) { const [d, m, y] = s.split('/'); return `${y}-${m}-${d}`; }
    return s;
  };
  add('bill_date', 'Bill Date', normDate(dates[dates.length - 1]) || null, dates.length ? 0.86 : 0);
  add('due_date', 'Due Date', normDate(dates[dates.length - 2]) || null, dates.length > 1 ? 0.7 : 0);

  const mbl = text.match(/(?:MBL|MAWB|MASTER\s*(?:BL|B\/L|AWB))\s*[#:]*\s*([A-Z0-9-]{6,})/i);
  add('mbl_no', 'Master BL / MAWB', mbl ? mbl[1].toUpperCase() : null, mbl ? 0.93 : 0);
  const hbl = text.match(/(?:HBL|HAWB)\s*[#:]*\s*([A-Z0-9-]{5,})/i);
  add('hbl_no', 'House BL / HAWB', hbl ? hbl[1].toUpperCase() : null, hbl ? 0.9 : 0);
  const cont = text.match(/([A-Z]{4}\d{7})/);
  add('container_no', 'Container No', cont ? cont[1] : null, cont ? 0.95 : 0);
  const shipment = findJob(tx, text, shipments);
  add('shipment_ref', 'Shipment / Job ID', shipment.shipment?.job_no || null, shipment.confidence);

  // currency
  let currency = null;
  if (/USD|US\$|\$/.test(text)) currency = 'USD';
  if (/AED|DHS|DIRHAM/i.test(text)) currency = 'AED';
  if (/EUR|€/.test(text)) currency = 'EUR';
  const cc = text.match(/\b(USD|AED|EUR|GBP|CNY|SAR)\b/);
  if (cc) currency = cc[1];
  add('currency', 'Currency', currency || 'USD', currency ? 0.97 : 0.5);

  // line items for known charge keywords
  const charge = [
    ['OCEAN FREIGHT', 'OFR'], ['OFR', 'OFR'], ['AIR FREIGHT', 'AFR'], ['THC', 'THC'], ['TERMINAL HANDLING', 'THC'],
    ['DOC FEE', 'DOC'], ['BL FEE', 'DOC'], ['CUSTOMS CLEARANCE', 'CLR'], ['DUTY', 'DUTY'], ['DEMURRAGE', 'DEM'], ['DETENTION', 'DET'],
    ['ROAD HAULAGE', 'TRK'], ['TRUCKING', 'TRK'], ['PORT', 'PORT'],
  ];
  const items = [];
  for (const line of lines) {
    for (const [kw, code] of charge) {
      const re = new RegExp('\\b' + kw.replace(/\s+/g, '\\s+') + '\\b', 'i');
      if (re.test(line)) {
        const nums = line.split(/[\s$]+/).map((x) => x.trim()).filter((x) => NUM_RE.test(x.replace(/^[$]/, '')) && Number(x.replace(/,/g, '')) > 0);
        if (nums.length) {
          const qty = nums.length > 1 ? parseNum(nums[0]) : 1;
          const unit = nums.length > 1 ? parseNum(nums[nums.length - 1]) : parseNum(nums[0]);
          const amount = nums.length > 2 ? parseNum(nums[nums.length - 1]) : (nums.length > 1 ? qty * unit : unit);
          const gl = mapGlAccount(tx, line + ' ' + kw, docType, vendor);
          items.push({ description: line, charge_code: code, qty, unit_rate: unit, amount, gl_account: gl.account_code, gl_confidence: gl.confidence });
        }
        break;
      }
    }
  }
  const subtotalMatch = text.match(/TOTAL(?:\s+DUE)?\s*[:$]?\s*(?:USD|AED|EUR)?\s*([\d,]+\.\d{2})/i);
  const subtotal = subtotalMatch ? parseNum(subtotalMatch[1]) : items.reduce((a, b) => a + b.amount, 0);
  add('subtotal', 'Subtotal', subtotal.toFixed(2), subtotalMatch ? 0.94 : (items.length ? 0.7 : 0));
  add('tax', 'Tax / VAT', '0.00', 0.6);
  add('total', 'Total Due', subtotal.toFixed(2), subtotalMatch ? 0.94 : 0.6);

  const avgConf = fields.reduce((a, f) => a + f.confidence, 0) / Math.max(fields.length, 1);
  const ud = {
    doc_type: docType, vendor_id: vendor?.id || null, vendor_name: vendor?.name || null, document_no: docNo ? docNo[0].toUpperCase().replace(/\s/g, '') : null,
    bill_date: normDate(dates[dates.length - 1]) || null, due_date: normDate(dates[dates.length - 2]) || null,
    mbl_no: mbl ? mbl[1].toUpperCase() : null, hbl_no: hbl ? hbl[1].toUpperCase() : null, container_no: cont ? cont[1] : null,
    shipment_id: shipment.shipment?.id || null, job_no: shipment.shipment?.job_no || null,
    currency: currency || 'USD', subtotal: Number(subtotal.toFixed(2)), tax: 0, total: Number(subtotal.toFixed(2)),
    items, confidence: Number(avgConf.toFixed(3)),
    review_flags: buildFlags({ vendor: vendor?.name, document_no: docNo?.[0], shipment_id: shipment.shipment?.id, total: subtotal }),
  };
  return { fields, unified: ud };
}

function buildFlags(ud) {
  const flags = [];
  if (!ud.vendor) flags.push('LOW_CONFIDENCE_VENDOR');
  if (!ud.document_no) flags.push('MISSING_BILL_NUMBER');
  if (!ud.shipment_id) flags.push('UNMAPPED_SHIPMENT');
  return flags;
}

// ---- Natural-language voucher command (copilot) ----
export async function nlParse(text) {
  const t = text.trim();
  const res = { raw: t };
  // "Post ... and reverse accrual" is still a bill creation command; only a standalone
  // "reverse the accrual" instruction is treated as a reversal action.
  const standaloneReverse = /^\s*reverse\b/i.test(t) && !/\bpost\b|\bbill\b|\binvoice\b/i.test(t);
  res.action = /soa|statement/i.test(t) ? 'SOA' : standaloneReverse ? 'REVERSE_ACCRUAL' : 'CREATE_BILL';
  const amt = t.match(/(?:[$€£]|USD|AED|EUR)?\s*([\d,]+(?:\.\d+)?)/);
  res.amount = amt ? Number(amt[1].replace(/,/g, '')) : 0;
  res.currency = /\bAED\b/i.test(t) ? 'AED' : /\bEUR\b/i.test(t) ? 'EUR' : 'USD';
  res.vendor_query = (t.match(/(?:from|to|for)\s+([A-Za-z0-9&]+(?:\s+(?:Shipping|Lines|Logistics|Solutions|Trading|Freight))?)/i) || [])[1] || null;
  res.job_no = (t.match(/SHP[-\s]?\d+/i) || [])[0]?.toUpperCase().replace(/\s/g, '') || null;
  res.office = (t.match(/under\s+([A-Za-z ]+?)\s*(?:branch|office)/i) || [])[1]?.trim() || null;
  res.charge_hint = /ocean freight/i.test(t) ? 'OFR' : /air freight/i.test(t) ? 'AFR' : /customs/i.test(t) ? 'CLR' : /truck|road/i.test(t) ? 'TRK' : /storage/i.test(t) ? 'STOR' : 'OFR';
  res.reverse_accrual = /reverse accrual|reverse/i.test(t);
  res.net_balances = /net|offset/i.test(t);
  return res;
}

/** Fuzzy partner lookup used by the NL copilot ("from MSC", "for Dubai partner"). */
export async function findPartnerByQuery(tx, query) {
  if (!query) return null;
  const q = String(query).trim().toLowerCase();
  const partners = await tx.q(`SELECT * FROM partners`);
  for (const p of partners) {
    const words = p.name.toLowerCase().split(/\s+/);
    const code = p.code.toLowerCase();
    if (code === q || p.name.toLowerCase() === q || p.name.toLowerCase().includes(q) || q.includes(code)) return p;
    if (words.some((w) => w.length >= 3 && (q === w || q.startsWith(w + ' ') || q.includes(' ' + w)))) return p;
    if (words[0].length >= 3 && q.startsWith(words[0])) return p;
  }
  return null;
}
