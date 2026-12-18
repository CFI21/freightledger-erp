// Demo / reference data: multi-office hierarchy, dual-role sub-agents, FX rates, credit limits, approval matrix
import { openDb } from './db/pool.mjs';
import { Db, json } from './core/db.mjs';
import {
  createShipment, addShipmentCharge, createQuote, createBooking, releaseDo,
  wmsReceipt, wmsStorageQuote, postFleetTrip, postPayroll, fxRevaluation, postCreditNote, anomalies, autoReconcile,
} from './services/ops.mjs';
import { emitEvent, invoiceShipment, getJobCosting } from './services/events.mjs';
import { interOfficeCharge, interOfficeSettle, subAgentSoa, netSubAgentSoa } from './services/interoffice.mjs';
import { approveVoucher } from './core/gl.mjs';
import { postSettlement, applyAdvance } from './services/settlement.mjs';
import { backfillContainerRegisters } from './services/containers.mjs';
import { fmt } from './core/dec.mjs';

export const DEMO = {
  users: { admin: { id: 1, username: 'admin', role: 'ADMIN', full_name: 'System Administrator' }, manager: { id: 2, username: 'manager', role: 'MANAGER', full_name: 'Fatima Al-Mansoori' }, accountant: { id: 3, username: 'accountant', role: 'ACCOUNTANT', full_name: 'Ravi Menon' }, operator: { id: 4, username: 'operator', role: 'OPERATOR', full_name: 'Sara Khalid' } },
};

export async function seedAll(db, { verbose = true } = {}) {
  const tx = db;
  const log = (...a) => { if (verbose) console.log(...a); };
  const exists = await tx.val(`SELECT COUNT(*)::int FROM offices`);
  if (Number(exists) > 0) return;

  // --- Offices (HQ + branches) ---
  await tx.run(`INSERT INTO offices(code,name,kind,parent_office_id,country,city,base_currency,vat_rate,wht_rate,address,trn) VALUES
    ('HQ','Head Office - Dubai','HQ',NULL,'AE','Dubai','AED',0.0500,0.0000,'Dubai Logistics City, Tower A','100123456700003'),
    ('JEA','Jebel Ali Branch','BRANCH',1,'AE','Jebel Ali','AED',0.0500,0.0000,'Jebel Ali Free Zone, Block 6','100123456700009'),
    ('ROT','Rotterdam Branch','BRANCH',1,'NL','Rotterdam','EUR',0.2100,0.0000,'Waalhaven Oostzijde 81','NL823456789B01'),
    ('SIN','Singapore Branch','BRANCH',1,'SG','Singapore','SGD',0.0900,0.0000,'1 HarbourFront Avenue','SG201945678K')`);
  await tx.run(`INSERT INTO cost_centers(office_id, code, name) VALUES (1,'HQ-OPS','HQ Operations'),(2,'JEA-WH','JEA Warehouse'),(3,'ROT-OPS','Rotterdam Operations'),(4,'SIN-OPS','Singapore Operations')`);
  await tx.run(`INSERT INTO users(id, username, full_name, role, office_id) VALUES (1,'admin','System Administrator','ADMIN',1),(2,'manager','Fatima Al-Mansoori','MANAGER',1),(3,'accountant','Ravi Menon','ACCOUNTANT',1),(4,'operator','Sara Khalid','OPERATOR',2),(5,'rot.manager','Pieter van Dijk','MANAGER',3) ON CONFLICT (id) DO NOTHING`);
  await tx.run(`SELECT setval(pg_get_serial_sequence('users','id'), 5)`);

  // --- Partners ---
  await tx.run(`INSERT INTO partners(code,name,partner_type,is_dual_role,country,city,email,trn,currency,credit_limit,credit_hold,payment_terms,profit_share_pct,office_id) VALUES
    ('CUS-ALN','Al Noor Trading LLC','CUSTOMER',FALSE,'AE','Dubai','ap@alnoor.ae','100300400500001','USD',150000,FALSE,30,0,1),
    ('CUS-GTC','Gulf Tech Imports FZE','CUSTOMER',FALSE,'AE','Sharjah','fin@gulftech.ae','100300400500002','USD',40000,FALSE,30,0,1),
    ('CUS-EUR','EuroMarine GmbH','CUSTOMER',FALSE,'DE','Hamburg','ap@euromarine.de','DE123456789','USD',250000,FALSE,45,0,3),
    ('CUS-HOR','Horizon Retail Co','CUSTOMER',FALSE,'AE','Dubai','ap@horizonretail.ae','100300400500004','USD',120000,FALSE,30,0,1),
    ('CUS-RISK','Risky Ventures LLC','CUSTOMER',FALSE,'AE','Dubai','x@risky.ae','100300400500005','USD',15000,FALSE,30,0,1),
    ('VEN-MSC','MSC Mediterranean Shipping Co','VENDOR',FALSE,'CH','Geneva','ar@msc.ch','CHE1234','USD',0,FALSE,15,0,1),
    ('VEN-MAERSK','Maersk Line A/S','VENDOR',FALSE,'DK','Copenhagen','ar@maersk.com','DK5678','USD',0,FALSE,15,0,1),
    ('VEN-EMIR','Emirates SkyCargo','VENDOR',FALSE,'AE','Dubai','cargo@emirates.ae','100300400500009','USD',0,FALSE,15,0,1),
    ('VEN-JAFZA','JAFZA Terminal Handling','VENDOR',FALSE,'AE','Jebel Ali','billing@jafza.ae','100300400500010','AED',0,FALSE,15,0,2),
    ('VEN-ROTTERDAM','Rotterdam Port Services B.V.','VENDOR',FALSE,'NL','Rotterdam','billing@rps.nl','NL9988','EUR',0,FALSE,15,0,3),
    ('AG-DUBAI','Dubai Freight Agency LLC','SUB_AGENT',TRUE,'AE','Dubai','finance@dubaifreight.ae','100300400500012','USD',50000,FALSE,30,50,1),
    ('AG-ROTTERDAM','Rotterdam Overseas Partner B.V.','OVERSEAS_PARTNER',TRUE,'NL','Rotterdam','soa@rop.nl','NL7766','USD',0,FALSE,30,50,3),
    ('AG-SING','Southeast Asia Agency Pte Ltd','SUB_AGENT',TRUE,'SG','Singapore','accounts@seasia.sg','SG8899','USD',0,FALSE,30,50,4)`);

  // --- FX rates ---
  await tx.run(`INSERT INTO fx_rates(from_currency,to_currency,rate,effective_date) VALUES
    ('USD','USD',1.00000000,'2025-01-01'),('AED','USD',0.27229415,'2025-01-01'),('EUR','USD',1.08000000,'2025-01-01'),('SGD','USD',0.74500000,'2025-01-01'),('AED','USD',0.27190000,'2026-12-31'),('EUR','USD',1.09500000,'2026-12-31')`);
  await tx.run(`INSERT INTO approved_rates(service_type, scope, partner_id, buy_rate, sell_rate, currency) VALUES
    ('OCEAN_FCL','SPOT',6,1850.0000,2400.0000,'USD'),('OCEAN_FCL','SPOT',7,1900.0000,2400.0000,'USD'),('AIR','SPOT',8,1450.0000,1950.0000,'USD')`);
  // --- Approval matrix: manager approval for vouchers >= USD 2,500 base ---
  await tx.run(`INSERT INTO approval_rules(voucher_type, office_id, threshold_base, enabled, description) VALUES (NULL, NULL, 2500.0000, TRUE, 'Manager approval required for any voucher >= USD 2,500 (base)')`);

  // ================= DEMO TRANSACTIONS =================
  const U = (id) => ({ id, username: ['', 'admin', 'manager', 'accountant', 'operator', 'rot.manager'][id], role: ['', 'ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR', 'MANAGER'][id] });
  const admin = U(1), manager = U(2), accountant = U(3), operator = U(4), rotManager = U(5);

  // 1. Quote -> accepted -> booking -> departure -> accrual / WIP (SHP-3001: Al Noor, Ocean FCL, JEA branch)
  const s1 = await createShipment(tx, { job_no: 'SHP-3001', customer_id: 'CUS-ALN', office_id: 'JEA', service_type: 'OCEAN_FCL', origin: 'Shanghai', destination: 'Jebel Ali', mbl_no: 'MSCU1234567', container_no: 'MSCU7788123', container_type: '40HC', vessel: 'MSC Aria', pol: 'CNSHA', pod: 'AEJEA', etd: '2026-11-28', eta: '2026-12-10', incoterm: 'FOB', currency: 'USD', exchange_rate_cust: '1' }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'OFR', layer: 'SELL', description: 'Ocean freight Shanghai - Jebel Ali', qty: 1, unit_rate: '2400' }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'THC', layer: 'SELL', description: 'Terminal handling - origin', qty: 1, unit_rate: '350' }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'DOC', layer: 'SELL', description: 'BL / documentation fee', qty: 1, unit_rate: '150' }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'TRK', layer: 'SELL', description: 'Delivery Jebel Ali -> Al Quoz', qty: 1, unit_rate: '250' }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'OFR', layer: 'COST', description: 'MSC buy rate ocean freight', qty: 1, unit_rate: '1850', vendor_id: 6 }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'THC', layer: 'COST', description: 'THC origin', qty: 1, unit_rate: '180', vendor_id: 9 }, operator);
  await addShipmentCharge(tx, s1.id, { charge_code: 'TRK', layer: 'COST', description: 'Trucking Jebel Ali -> Al Quoz', qty: 1, unit_rate: '180', vendor_id: 9 }, operator);
  await createBooking(tx, { shipment_id: s1.id, carrier_id: 6, booking_date: '2026-11-20', goods_desc: 'Electronics - 1x40HC', gross_weight: 18500, volume_cbm: 62 }, operator);
  await emitEvent(tx, { event_type: 'VESSEL_DEPARTURE', shipment_id: s1.id, payload: { date: '2026-11-28' }, user: operator });

  // 2. SHP-3002: Gulf Tech (credit limit 40k), Air, HQ. Departure creates accrual + WIP.
  const s2 = await createShipment(tx, { job_no: 'SHP-3002', customer_id: 'CUS-GTC', office_id: 'HQ', service_type: 'AIR', origin: 'Hong Kong', destination: 'Dubai', awb_no: '176-88223344', mbl_no: '176-88223344', vessel: 'EK982', pol: 'HKG', pod: 'DXB', etd: '2026-12-02', eta: '2026-12-03', currency: 'USD', exchange_rate_cust: '1' }, operator);
  await addShipmentCharge(tx, s2.id, { charge_code: 'AFR', layer: 'SELL', description: 'Air freight HKG-DXB 420kg', qty: 1, unit_rate: '3200' }, operator);
  await addShipmentCharge(tx, s2.id, { charge_code: 'CLR', layer: 'SELL', description: 'Customs clearance', qty: 1, unit_rate: '300' }, operator);
  await addShipmentCharge(tx, s2.id, { charge_code: 'DOC', layer: 'SELL', description: 'AWB / doc fee', qty: 1, unit_rate: '120' }, operator);
  await addShipmentCharge(tx, s2.id, { charge_code: 'AFR', layer: 'COST', description: 'Emirates SkyCargo buy rate', qty: 1, unit_rate: '2400', vendor_id: 8 }, operator);
  await addShipmentCharge(tx, s2.id, { charge_code: 'CLR', layer: 'COST', description: 'Broker clearance cost', qty: 1, unit_rate: '150', vendor_id: 9 }, operator);
  await createBooking(tx, { shipment_id: s2.id, carrier_id: 8, booking_date: '2026-12-01' }, operator);
  await emitEvent(tx, { event_type: 'AIR_UPLIFT', shipment_id: s2.id, payload: { date: '2026-12-02' }, user: operator });

  // 3. SHP-3003: EuroMarine (Rotterdam branch), Ocean FCL, job currency EUR (-> USD 1.08)
  const s3 = await createShipment(tx, { job_no: 'SHP-3003', customer_id: 'CUS-EUR', office_id: 'ROT', service_type: 'OCEAN_FCL', origin: 'Jebel Ali', destination: 'Rotterdam', mbl_no: 'MAEU9876543', container_no: 'MAEU4455661', container_type: '20GP', vessel: 'Maersk Sealand', pol: 'AEJEA', pod: 'NLRTM', etd: '2026-12-05', eta: '2027-01-04', incoterm: 'CIF', currency: 'EUR', fx_rate: '1.08000000', exchange_rate_cust: '1.08000000' }, rotManager);
  await addShipmentCharge(tx, s3.id, { charge_code: 'OFR', layer: 'SELL', description: 'Ocean freight JEA-RTM', qty: 1, unit_rate: '2100' }, rotManager);
  await addShipmentCharge(tx, s3.id, { charge_code: 'THC', layer: 'SELL', description: 'THC destination', qty: 1, unit_rate: '420' }, rotManager);
  await addShipmentCharge(tx, s3.id, { charge_code: 'OFR', layer: 'COST', description: 'Maersk buy rate', qty: 1, unit_rate: '1700', vendor_id: 7 }, rotManager);
  await addShipmentCharge(tx, s3.id, { charge_code: 'THC', layer: 'COST', description: 'Rotterdam port services', qty: 1, unit_rate: '260', vendor_id: 10 }, rotManager);
  await createBooking(tx, { shipment_id: s3.id, carrier_id: 7, booking_date: '2026-12-01', mbl_no: 'MAEU9876543', container_no: 'MAEU4455661' }, rotManager);
  await emitEvent(tx, { event_type: 'VESSEL_DEPARTURE', shipment_id: s3.id, payload: { date: '2026-12-05' }, user: rotManager });

  // 4. SHP-3004: Horizon Retail, warehouse (WMS) storage demonstration
  const s4 = await createShipment(tx, { job_no: 'SHP-3004', customer_id: 'CUS-HOR', office_id: 'JEA', service_type: 'WAREHOUSE', origin: 'Jebel Ali CFS', destination: 'Dubai', currency: 'USD', exchange_rate_cust: '1' }, operator);
  const q4 = await createQuote(tx, { customer_id: 'CUS-HOR', office_id: 'JEA', service_type: 'WAREHOUSE', cargo_desc: 'Warehousing 120 CBM, 14 days', est_sell: '2400', est_buy: '1100' }, operator);
  await tx.run(`UPDATE quotes SET status='ACCEPTED', shipment_id=$2 WHERE id=$1`, [q4.quote.id, s4.id]);

  // 5. SHP-3005: Risky Ventures (limit 15k) — quote that pushes exposure over limit -> blocked at booking until override
  const s5 = await createShipment(tx, { job_no: 'SHP-3005', customer_id: 'CUS-RISK', office_id: 'HQ', service_type: 'OCEAN_FCL', origin: 'Mumbai', destination: 'Dubai', currency: 'USD', exchange_rate_cust: '1' }, operator);
  await addShipmentCharge(tx, s5.id, { charge_code: 'OFR', layer: 'SELL', description: 'Ocean freight NHA-DXB', qty: 1, unit_rate: '19500' }, operator);
  await addShipmentCharge(tx, s5.id, { charge_code: 'OFR', layer: 'COST', description: 'Carrier buy rate', qty: 1, unit_rate: '14200', vendor_id: 6 }, operator);

  // ---------------- Postings -----------------
  // Vendor bill on SHP-3001 (MSC, $1,850, matches accrual -> variance 0). 1850 < 2500 auto-posts.
  const bill1 = await emitEvent(tx, { event_type: 'VENDOR_BILL', shipment_id: s1.id, payload: { vendor_id: 6, bill_no: 'MSC-INV-88421', bill_date: '2026-12-01', currency: 'USD', fx_rate: '1', lines: [{ charge_code: 'OFR', description: 'Ocean freight Shanghai - Jebel Ali (SHP-3001)', amount: '1850' }] }, user: accountant });
  log('bill1', JSON.stringify(bill1));
  // Customs duty outlay paid on behalf: COST ACTUAL pass-through -> auto-pushed to SELL on invoice
  const duty = await tx.one(`INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, vendor_id, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, created_by) VALUES ($1,'DUTY','Dubai Customs duty paid on behalf of Al Noor (CN# 10234)','COST','ACTUAL','CUSTOMS','CD-2026-008812',1,'5120',1,1450,394.84,1450,'AED',0.2723,394.84,1,'ACCRUED',$2) RETURNING *`, [s1.id, accountant.id]);
  const dutySell = await tx.one(`INSERT INTO shipment_charges(shipment_id, charge_code, description, layer, charge_type, source_type, source_ref, vendor_id, account_code, qty, unit_rate, amount, amount_ccy, doc_currency, doc_fx_rate, amount_base, base_fx_rate, status, accrual_charge_id, created_by) VALUES ($1,'DUTY','Pass-through: Dubai Customs duty outlay (CN# 10234)','SELL','ACTUAL','PASSTHROUGH','CD-2026-008812',1,'4140',1,394.84,394.84,394.84,'USD',1,394.84,1,'WIP',$2,$3) RETURNING *`, [s1.id, duty.id, accountant.id]);
  void dutySell;
  // invoice SHP-3001 (all WIP -> AR with VAT 5%)
  const inv1 = await invoiceWithApproval(tx, s1, accountant, manager);
  log('inv1', JSON.stringify(inv1));
  // Invoice SHP-3002 as well (GTC)
  const inv2 = await invoiceWithApproval(tx, s2, accountant, manager);
  log('inv2', JSON.stringify(inv2));
  // Release DO for SHP-3001 (credit gate passes: exposure far below limit)
  const dorelease = await releaseDo(tx, s1.id, operator, { notes: 'Telex release on vessel arrival' });
  log('DO', dorelease.status);

  // ---------------- SETTLEMENT ENGINE DEMO ----------------
  const oi1 = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [inv1.open_item_id]);
  const oi2 = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [inv2.open_item_id]);
  const ap1 = await tx.one(`SELECT * FROM open_items WHERE voucher_id=$1 AND item_type='AP' ORDER BY id LIMIT 1`, [bill1.ap_voucher_id]);
  log('open items', fmt(oi1.amount), fmt(oi2.amount), fmt(ap1.amount));

  // (a) RECEIPT on INV-…-0001 with early-payment discount, bank charges, WHT and a short-paid DISPUTE kept open
  //     3702.34 gross = 3520.00 settled (cash 3420 + discount 60 + bank charge 10 + WHT 30) + 182.34 disputed
  //     Approval threshold 2500 -> routed PENDING_APPROVAL, approved by manager (maker-checker).
  const rcp1 = await settleWithApproval(tx, {
    kind: 'RECEIPT', settlement_date: '2026-12-10', office_id: 'JEA', partner_id: 1, settlement_currency: 'USD', settlement_fx_rate: '1',
    bank_account_code: '1220', instrument_ref: 'TT-ALNOOR-9931',
    allocations: [{ open_item_id: oi1.id, allocated_amount: '3702.34', discount_amount: '60.00', wht_amount: '30.00', dispute_amount: '182.34', bank_charge_amount: '10.00', note: 'Short-paid: disputed TRK surcharge' }],
    notes: 'Al Noor partial receipt — discount/WHT/bank charge/dispute', idempotency_key: 'seed-rcp-1',
  }, accountant, manager);
  log('rcp1', JSON.stringify({ no: rcp1.settlement_no, voucher: rcp1.voucher_no, status: rcp1.status, fx: rcp1.realized_fx_total, totals: rcp1.totals, pending: rcp1.pending_approval }));
  // (b) RECEIPT for SHP-3002 invoice with bank charge only (clears it), USD
  const rcp2 = await settleWithApproval(tx, {
    kind: 'RECEIPT', settlement_date: '2026-12-12', office_id: 'HQ', partner_id: 2, settlement_currency: 'USD', settlement_fx_rate: '1',
    bank_account_code: '1220', instrument_ref: 'WIRE-GTC-4412',
    allocations: [{ open_item_id: oi2.id, allocated_amount: '3801.00', bank_charge_amount: '10.00' }],
    notes: 'Gulf Tech full settlement of SHP-3002 invoice', idempotency_key: 'seed-rcp-2',
  }, accountant, manager);
  log('rcp2', JSON.stringify({ no: rcp2.settlement_no, voucher: rcp2.voucher_no, status: rcp2.status, pending: rcp2.pending_approval }));

  // (c) PAYMENT to MSC against AP item (1850) — 2% early-pay discount = 37.00
  const pay1 = await postSettlement(tx, {
    kind: 'PAYMENT', settlement_date: '2026-12-14', office_id: 'JEA', partner_id: 6, settlement_currency: 'USD', settlement_fx_rate: '1',
    bank_account_code: '1220', instrument_ref: 'SWIFT-MSC-77120',
    payments: [{ open_item_id: ap1.id, amount: '1850.00', discount_amount: '37.00' }],
    notes: 'Pay MSC bill MSC-INV-88421 net of 2% discount', idempotency_key: 'seed-pay-1',
  }, accountant);
  log('pay1', JSON.stringify({ no: pay1.settlement_no, status: pay1.status, pending: pay1.pending_approval }));
  if (pay1.pending_approval) { const a = await approveSettlementVoucher(tx, pay1.voucher_id, manager); log('pay1 approved ->', a); }

  // (d) Advance from Horizon Retail (on account) then apply to a new invoice on SHP-3004
  const advRcp = await settleWithApproval(tx, {
    kind: 'RECEIPT', settlement_date: '2026-12-08', office_id: 'JEA', partner_id: 4, settlement_currency: 'USD', settlement_fx_rate: '1',
    bank_account_code: '1220', instrument_ref: 'ADV-HOR-511', unapplied_amount: '3000.00',
    notes: 'Customer advance on account — Horizon Retail', idempotency_key: 'seed-adv-1',
  }, accountant, manager);
  log('advance', JSON.stringify({ no: advRcp.settlement_no, advance_id: advRcp.advance_id, status: advRcp.status, pending: advRcp.pending_approval }));

  // ---------------- WMS storage billing (free-time slabs) ----------------
  const r4 = await wmsReceipt(tx, { shipment_id: s4.id, goods_desc: 'Retail cartons on 4 pallets', pallets: 4, cbm: 120, weight_kg: 9800, qty_pieces: 2400, received_at: '2026-11-26', free_days: 7, storage_rate: '2.5' }, operator);
  const sq4 = await wmsStorageQuote(tx, r4.id, '2026-12-29'); // 33 days in store, 26 chargeable (slabs 1+2) -> 120 cbm * (7*2.5 + 19*3.5)
  log('storage quote', JSON.stringify({ receipt: sq4.receipt_no, days: sq4.days_in_store, chargeable: sq4.chargeable_days, total: sq4.total, lines: sq4.lines.map((l) => [l.slab, l.days, l.amount]) }));
  // Storage revenue pushed as billable SELL estimated line onto the shipment (one-click invoice picks it up)
  await addShipmentCharge(tx, s4.id, { charge_code: 'STOR', layer: 'SELL', description: `Warehouse storage ${sq4.receipt_no} — ${sq4.chargeable_days} chargeable days (slabs 1-2)`, qty: 1, unit_rate: sq4.total, amount: sq4.total, source_type: 'WMS' }, operator);
  await addShipmentCharge(tx, s4.id, { charge_code: 'STOR', layer: 'COST', description: `Warehouse handling cost ${sq4.receipt_no}`, qty: 1, unit_rate: '540', amount: '540', source_type: 'WMS', vendor_id: 9 }, operator);
  const inv4 = await invoiceWithApproval(tx, s4, accountant, manager);
  log('inv4', JSON.stringify(inv4));
  const oi4 = await tx.one(`SELECT * FROM open_items WHERE id=$1`, [inv4.open_item_id]);
  const advApply = await applyAdvance(tx, { advance_id: advRcp.advance_id, open_item_id: oi4.id, amount: '1500.00', date: '2026-12-20' }, accountant);
  log('advance applied', JSON.stringify(advApply));

  // ---------------- SUB-AGENT (dual-role) flows: SOA netting ----------------
  // Dubai Freight Agency acts as destination agent on a new shipment (SHP-3006): we pay them a cost share AND bill them freight
  const s6 = await createShipment(tx, { job_no: 'SHP-3006', customer_id: 'AG-DUBAI', office_id: 'HQ', service_type: 'OCEAN_LCL', origin: 'Singapore', destination: 'Dubai', mbl_no: 'SITG0099881', vessel: 'SITC Haiphong', pol: 'SGSIN', pod: 'AEDXB', etd: '2026-12-03', eta: '2026-12-15', currency: 'USD', exchange_rate_cust: '1' }, operator);
  await addShipmentCharge(tx, s6.id, { charge_code: 'OFR', layer: 'SELL', description: 'LCL freight SIN-DXB (agent buy/sell)', qty: 1, unit_rate: '900' }, operator);
  await addShipmentCharge(tx, s6.id, { charge_code: 'THC', layer: 'SELL', description: 'Dest THC & handling handled by Dubai Freight Agency', qty: 1, unit_rate: '180' }, operator);
  await addShipmentCharge(tx, s6.id, { charge_code: 'THC', layer: 'COST', description: 'Dubai Freight Agency destination THC', qty: 1, unit_rate: '120', vendor_id: 11 }, operator);
  await addShipmentCharge(tx, s6.id, { charge_code: 'OFR', layer: 'COST', description: 'Dubai Freight Agency origin co-load share', qty: 1, unit_rate: '620', vendor_id: 11 }, operator);
  await createBooking(tx, { shipment_id: s6.id, carrier_id: 6, booking_date: '2026-12-02' }, operator);
  await emitEvent(tx, { event_type: 'VESSEL_DEPARTURE', shipment_id: s6.id, payload: { date: '2026-12-03' }, user: operator });
  const inv6 = await invoiceWithApproval(tx, s6, accountant, manager);
  log('inv6', JSON.stringify(inv6));
  // AP bill from the sub-agent (actual costs) — small enough to auto-post
  const bill6 = await emitEvent(tx, { event_type: 'VENDOR_BILL', shipment_id: s6.id, payload: { vendor_id: 11, bill_no: 'DFA-2026-0455', bill_date: '2026-12-05', currency: 'USD', fx_rate: '1', lines: [{ charge_code: 'THC', description: 'Destination THC SHP-3006', amount: '120' }, { charge_code: 'OFR', description: 'Origin co-load share SHP-3006', amount: '620' }] }, user: accountant });
  log('bill6', JSON.stringify(bill6));
  const soa = await subAgentSoa(tx, 'AG-DUBAI', '2026-12-20');
  log('SOA AG-DUBAI', JSON.stringify(soa.totals_usd));
  const net1 = await netSubAgentSoa(tx, 'AG-DUBAI', accountant, { date: '2026-12-20', idempotency_key: 'seed-net-ag-dubai' });
  log('netting', JSON.stringify({ no: net1.settlement_no, status: net1.status, pending: net1.pending_approval, allocs: net1.allocations.length, pays: net1.payments.length }));
  if (net1.pending_approval) { const a = await approveSettlementVoucher(tx, net1.voucher_id, manager); log('net1 approved ->', a); }

  // ---------------- INTER-OFFICE (HQ bills on behalf of JEA branch) ----------------
  const io1 = await interOfficeCharge(tx, { billing_office: 'HQ', performing_office: 'JEA', amount: '420.00', currency: 'USD', fx_rate: '1', description: 'Customs clearance service rendered by JEA for HQ customer', customer_id: 3, date: '2026-12-09', ref: 'SHP-3003' }, accountant);
  log('interoffice', JSON.stringify(io1));
  // HQ pays JEA the due-to amount -> both sides clear the inter-office balance to zero
  const ios = await interOfficeSettle(tx, { paying_office: 'HQ', receiving_office: 'JEA', amount: '420.00', currency: 'USD', fx_rate: '1', date: '2026-12-15', bank_account_code: '1220' }, manager);
  log('interoffice settle', JSON.stringify(ios));

  // ---------------- CREDIT NOTE ----------------
  const cn1 = await postCreditNote(tx, { shipment_id: s1.id, amount: '50.00', currency: 'USD', fx_rate: '1', reason: 'Goodwill — delivery delay Jebel Ali', cn_no: 'CN-2026-0001', date: '2026-12-16' }, accountant);
  log('credit note', JSON.stringify(cn1));

  // ---------------- FLEET TRIP ----------------
  const trp = await postFleetTrip(tx, { shipment_id: s1.id, office_id: 'JEA', driver_name: 'Mohammed Ali', vehicle_plate: 'DXB F 44120', origin: 'Jebel Ali Port', destination: 'Al Quoz', trip_date: '2026-12-11', fuel_cost: '140', toll_cost: '20', per_diem: '30', currency: 'USD', fx_rate: '1' }, operator);
  log('fleet trip', JSON.stringify(trp));

  // ---------------- PAYROLL (sub-office GL) ----------------
  const prl = await postPayroll(tx, { office_id: 'JEA', period: '2026-12', headcount: 14, gross_salary: '48000', allowances: '6000', deductions: '2500', currency: 'USD', fx_rate: '1', date: '2026-12-28' }, manager);
  log('payroll', JSON.stringify({ no: prl.voucher_no, status: prl.status }));

  // ---------------- BANK STATEMENT IMPORT + AI AUTO-RECONCILIATION ----------------
  // STEP (i): create the EUR receivable first so period-end FX revaluation has an open foreign-currency item to restate.
  const s7 = await createShipment(tx, { job_no: 'SHP-3007', customer_id: 'CUS-EUR', office_id: 'ROT', service_type: 'AIR', origin: 'Amsterdam', destination: 'Dubai', awb_no: '074-10022030', vessel: 'EK148', pol: 'AMS', pod: 'DXB', etd: '2026-12-10', eta: '2026-12-11', currency: 'EUR', fx_rate: '1.08000000', exchange_rate_cust: '1.08000000' }, rotManager);
  await addShipmentCharge(tx, s7.id, { charge_code: 'AFR', layer: 'SELL', description: 'Air freight AMS-DXB 820kg', qty: 1, unit_rate: '2600' }, rotManager);
  await addShipmentCharge(tx, s7.id, { charge_code: 'AFR', layer: 'COST', description: 'KLM Cargo buy rate', qty: 1, unit_rate: '1900', vendor_id: 8 }, rotManager);
  await createBooking(tx, { shipment_id: s7.id, carrier_id: 8, booking_date: '2026-12-09' }, rotManager);
  await emitEvent(tx, { event_type: 'AIR_UPLIFT', shipment_id: s7.id, payload: { date: '2026-12-10' }, user: rotManager });
  const inv7 = await invoiceWithApproval(tx, s7, rotManager, manager);
  log('inv7', JSON.stringify(inv7));

  // STEP (ii): FX REVALUATION (period 2026-12 at closing rates) — EUR closing 0.9129/USD vs 1.08 booked => EUR receivable restated
  const fxr = await fxRevaluation(tx, { period: '2026-12', closing_rates: { USD: 1, AED: 3.6725, EUR: 0.9129, SGD: 1.3423 }, office_id: 3 }, manager);
  log('fx revaluation', JSON.stringify(fxr));

  // STEP (iii): Bank statement. EUR collection account (1230) at the branch: the credit equals the EUR invoice 3146.00.
  const bs = await tx.one(`INSERT INTO bank_statements(statement_no, office_id, bank_account_code, account_number, currency, opening_balance, closing_balance, statement_date, status, created_by) VALUES ('BS-ROT-2026-12',3,'1230','NL12RABO0111223344','EUR',12450.00,15231.00,'2026-12-20','IMPORTED',$1) RETURNING *`, [rotManager.id]);
  const stmtLines = [
    ['2026-12-18', 'SEPA CREDIT EUROMARINE GMBH INVOICE REF', 'INV-2026-12-0005', '0', '3146.00'],
    ['2026-12-19', 'Bank charges December acct fee', 'FEE-12', '45.00', '0'],
    ['2026-12-19', 'CARD PURCHASE OFFICE SUPPLIES', 'POS-993', '120.00', '0'],
  ];
  for (const [d, desc, ref, dr, cr] of stmtLines) {
    await tx.run(`INSERT INTO bank_statement_lines(statement_id, line_date, description, reference, debit, credit) VALUES ($1,$2,$3,$4,$5,$6)`, [bs.id, d, desc, ref, dr, cr]);
  }
  const recon = await autoReconcile(tx, { statement_id: bs.id });
  log('bank recon', JSON.stringify(recon.summary), recon.lines.map((l) => [l.description, l.direction, l.amount, l.matched?.label || l.bank_fee?.reason || 'none']));
  // post the suggested receipt for the matched EUR line (settled at the new closing rate 1.095 => FX gain)
  const matchedCredit = recon.lines.find((l) => l.matched?.kind === 'INVOICE');
  if (matchedCredit) {
    const rcp7 = await settleWithApproval(tx, {
      kind: 'RECEIPT', settlement_date: '2026-12-18', office_id: 'ROT', partner_id: 3, settlement_currency: 'EUR', settlement_fx_rate: '1.095',
      bank_account_code: '1230', instrument_ref: 'SEPA-EUR-0005',
      allocations: [{ open_item_id: matchedCredit.matched.open_item_id, allocated_amount: matchedCredit.amount }],
      notes: 'EuroMarine EUR receipt per bank statement BS-ROT-2026-12', idempotency_key: 'seed-rcp-eur-1',
    }, accountant, manager);
    log('rcp7 (EUR @1.095)', JSON.stringify({ no: rcp7.settlement_no, voucher: rcp7.voucher_no, status: rcp7.status, pending: rcp7.pending_approval, fx: rcp7.realized_fx_total }));
  }

  // ---------------- ANOMALIES / GUARDRAILS SNAPSHOT ----------------
  const an = await anomalies(tx);
  log('anomalies', JSON.stringify(an));

  // ---------------- Job costing snapshot ----------------
  for (const id of [s1.id, s2.id, s3.id, s4.id, s5.id, s6.id, s7.id]) {
    const c = await getJobCosting(tx, id);
    log('costing', c.job_no, 'rev', c.revenue_total, 'cost', c.cost_total, 'margin', c.margin, c.margin_pct + '%');
  }

  // ---------------- Container registers: every booked container is auto-registered ----------------
  const autoContainers = await backfillContainerRegisters(tx, operator);
  log('containers auto-registered', JSON.stringify(autoContainers));
  return { seeded: true };
}


/** Invoice a shipment; when the approval matrix routes the AR invoice to PENDING_APPROVAL, the manager
 *  approves it (maker-checker, approver != submitter) and the AR open item is raised. */
async function invoiceWithApproval(tx, shipment, submitter, approver) {
  let inv;
  try {
    inv = await invoiceShipment(tx, shipment.id, submitter);
  } catch (e) {
    if (e.status !== 409 || e.extra?.code !== 'APPROVAL_REQUIRED') throw e;
    // Manager reviews the parked invoice and releases it: the same voucher number is posted (no duplicate).
    inv = await invoiceShipment(tx, shipment.id, approver, { approved_voucher_id: e.extra.voucher_id });
  }
  return inv;
}

/** Run a settlement; if the approval matrix parks its voucher, the manager approves it and the SAME
 *  settlement document is issued under the same voucher number (approval gates, it does not restart). */
async function settleWithApproval(tx, doc, submitter, approver) {
  let res = await postSettlement(tx, doc, submitter);
  if (res.pending_approval) {
    res = await postSettlement(tx, { ...doc, approved_voucher_id: res.voucher_id }, approver);
  }
  return res;
}

/** Approve a settlement whose voucher was routed to the approval matrix (maker-checker). */
async function approveSettlementVoucher(tx, voucherId, approver) {
  const v = await approveVoucher(tx, voucherId, approver, true);
  if (v.id) await tx.run(`UPDATE settlements SET status='POSTED', posted_at=now() WHERE voucher_id=$1 AND status='DRAFT'`, [voucherId]);
  return v.status || 'POSTED';
}

// CLI entry
if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('seed.mjs')) {
  const dirArg = process.argv.find((a) => a.startsWith('--db='));
  const { client } = await openDb(dirArg ? dirArg.slice(5) : undefined);
  const db = new Db(client);
  await db.tx(async (t) => { await seedAll(t); });
  console.log('Seed complete.');
  await client.close();
}
