// FreightLedger ERP — HTTP API (Fastify) + static keyboard-first UI
// Every route runs inside Db.tx(), so GL invariants, approvals and audit logging are atomic.
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { openDb, DATA_DIR } from './db/pool.mjs';
import { Db, fail } from './core/db.mjs';
import { checkCredit } from './core/credit.mjs';
import { getUser as lookupUser, getShipment } from './core/masters.mjs';
import {
  createDraftVoucher, getVoucher, submitVoucher, approveVoucher, postVoucher,
  reverseVoucher, lockPeriod, tryApproveParked,
} from './core/gl.mjs';
import {
  createQuote, acceptQuote, createShipment, addShipmentCharge, createBooking, releaseDo,
  wmsReceipt, wmsStorageQuote, wmsPostStorage, demurrageQuote, postFleetTrip, postPayroll,
  postCreditNote, fxRevaluation, anomalies, autoReconcile, parseBankStatement, createFreightBooking,
  postLogisticsMilestone, postContainerOperation, updateShippingDocuments,
  createTradeDocument, listTradeDocuments,
} from './services/ops.mjs';
import {
  listContainers, registerContainer, listDepots, createDepot,
  listMovements, postMovement, listTasks, createTask, setTaskStatus, branchSummary,
  agentStockReport, movementStatusReport, listPartnerHistory, listOwnerContainers,
  globalStockReport, attachContainerToJob, backfillContainerRegisters,
  startContainerJourney, containerJourney,
} from './services/containers.mjs';
import { bookingProjection } from './services/container_projection.mjs';
import {
  listOwners, registerOwner, listOwnerCharges, createOwnerCharge,
  settleOwnerCharges, returnToOwnerStock, ownerStatement,
} from './services/container_owners.mjs';
import {
  listSlabs, createSlab, listSlabLocations, quoteDetentionDemurrage, postOwnerDetentionDemurrage,
  previewContainerTariff, applyDetentionDemurrageTariff, listApplications, invoiceDetentionApplication,
} from './services/detention_demurrage.mjs';
import {
  listDamageRepairs, createDamageRepair, postDamageRepair, damageSummaryReport,
} from './services/container_damage.mjs';
import { emitEvent, invoiceShipment, getJobCosting } from './services/events.mjs';
import { previewSettlement, postSettlement, applyAdvance } from './services/settlement.mjs';
import {
  interOfficeCharge, interOfficeReconciliation, interOfficeSettle,
  subAgentSoa, profitShare, netSubAgentSoa,
} from './services/interoffice.mjs';
import {
  trialBalance, profitAndLoss, balanceSheet, cashFlow, shipmentProfitability,
  arApAging, taxVatRegister, consolidation,
} from './services/reports.mjs';
import { extractText, extractVendorBill, nlParse, findPartnerByQuery } from './services/ai_extract.mjs';
import { copilot, copilotConfirm } from './services/copilot.mjs';
import { dec, fmt, today } from './core/dec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_DIR = process.env.ERP_DB_DIR || DATA_DIR;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const { client } = await openDb(DB_DIR);
const db = new Db(client);

// Seed demo master data on an empty database so `npm start` is immediately usable.
try {
  const { seedAll } = await import('./seed.mjs');
  await db.tx(async (tx) => { await seedAll(tx, { verbose: false }); });
} catch (e) {
  console.warn('[seed] skipped:', e.message);
}

// Auto-register any container referenced on a booked job that is not yet in the container register.
try {
  const added = await db.tx(async (tx) => backfillContainerRegisters(tx, { id: 1, username: 'admin', role: 'ADMIN' }));
  if (added.length) console.log(`[containers] auto-registered ${added.length} container(s) from job bookings`);
} catch (e) {
  console.warn('[containers] backfill skipped:', e.message);
}

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, bodyLimit: 30 * 1024 * 1024 });
await app.register(cors, { origin: true, exposedHeaders: ['X-Request-Id'] });

const num = (v, d = null) => (v === undefined || v === null || v === '' ? d : Number(v));
const userRef = (req) => req.headers['x-user'] || req.headers['x-user-id'] || 'admin';

async function resolveUser(tx, req) {
  const ref = userRef(req);
  const u = await lookupUser(tx, ref);
  if (u) return u;
  return { id: null, username: String(ref), role: 'VIEWER', full_name: String(ref) };
}
const clean = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

/** Register a transactional JSON route. */
function api(method, url, handler) {
  app.route({
    method, url,
    handler: async (req) => db.tx(async (tx) => {
      const user = await resolveUser(tx, req);
      return handler(tx, req.body || {}, { ...(req.query || {}), ...(req.params || {}) }, user, req);
    }),
  });
}
const GET = (u, h) => api('GET', u, h);
const POST = (u, h) => api('POST', u, h);

app.setErrorHandler((e, req, reply) => {
  const status = Number(e.status || e.statusCode || 500);
  if (status >= 500) req.log.error(e);
  reply.code(status).send({
    error: { message: e.message || 'Internal error', status, ...(e.extra ? { details: e.extra } : {}) },
  });
});

// ---------------------------------------------------------------- HEALTH / META
GET('/api/health', async (tx) => ({
  ok: true,
  database: DB_DIR,
  time: new Date().toISOString(),
  counts: {
    offices: await tx.val('SELECT COUNT(*)::int FROM offices'),
    shipments: await tx.val('SELECT COUNT(*)::int FROM shipments'),
    vouchers: await tx.val('SELECT COUNT(*)::int FROM journal_vouchers'),
    posted: await tx.val(`SELECT COUNT(*)::int FROM journal_vouchers WHERE status='POSTED'`),
    open_items: await tx.val(`SELECT COUNT(*)::int FROM open_items WHERE status <> 'CLOSED'`),
  },
}));

GET('/api/meta', async (tx) => ({
  offices: await tx.q('SELECT * FROM offices ORDER BY id'),
  users: await tx.q('SELECT id, username, full_name, role, office_id FROM users ORDER BY id'),
  partners: await tx.q('SELECT * FROM partners ORDER BY code'),
  chart_of_accounts: await tx.q('SELECT * FROM chart_of_accounts ORDER BY account_code'),
  charge_codes: await tx.q('SELECT * FROM charge_codes ORDER BY code'),
  fx_rates: await tx.q('SELECT * FROM fx_rates ORDER BY effective_date DESC, from_currency'),
  approval_rules: await tx.q('SELECT * FROM approval_rules ORDER BY threshold_base'),
  fiscal_periods: await tx.q('SELECT * FROM fiscal_periods ORDER BY period'),
  free_time_slabs: await tx.q('SELECT * FROM free_time_slabs ORDER BY applies_to, from_day'),
  currencies: await tx.q('SELECT * FROM currencies ORDER BY code'),
}));

GET('/api/open-items', async (tx, body, q) => {
  const type = q.type || null;
  const status = q.status || null;
  const officeId = num(q.office_id);
  const partnerId = num(q.partner_id);
  const rows = await tx.q(
    `SELECT oi.*, p.name AS partner_name, p.code AS partner_code, o.code AS office_code, s.job_no,
            (o.amount - o.settled_amount - o.disputed_amount) AS outstanding_raw
       FROM open_items oi JOIN partners p ON p.id=oi.partner_id JOIN offices o ON o.id=oi.office_id
       LEFT JOIN shipments s ON s.id=oi.shipment_id
      WHERE ($1::text IS NULL OR oi.item_type=$1) AND ($2::text IS NULL OR oi.status=$2)
        AND ($3::int IS NULL OR oi.office_id=$3) AND ($4::int IS NULL OR oi.partner_id=$4)
      ORDER BY oi.due_date, oi.id`, [type, status, officeId, partnerId]
  );
  return { items: rows, total: rows.length };
});

GET('/api/advances', async (tx, body, q) => ({
  advances: await tx.q(
    `SELECT a.*, p.name AS partner_name FROM settlement_advances a JOIN partners p ON p.id=a.partner_id
      WHERE ($1::int IS NULL OR a.partner_id=$1) AND ($2::text IS NULL OR a.status=$2) ORDER BY a.id`,
    [num(q.partner_id), q.status || null]
  ),
}));

GET('/api/credit/check', async (tx, body, q) => {
  const partner = num(q.partner_id);
  const exposure = await checkCredit(tx, partner || (await tx.val(`SELECT id FROM partners WHERE code=$1`, [q.partner_code])), q.amount || '0');
  return exposure;
});

// ---------------------------------------------------------------- QUOTES / SHIPMENTS
POST('/api/quotes', async (tx, b, q, user) => createQuote(tx, b, user));
POST('/api/quotes/:id/accept', async (tx, b, q, user) => acceptQuote(tx, num(q.id), user, b));
GET('/api/quotes', async (tx, b, q) => ({
  quotes: await tx.q(`SELECT q.*, c.name AS customer_name FROM quotes q JOIN partners c ON c.id=q.customer_id
    WHERE ($1::int IS NULL OR q.office_id=$1) AND ($2::text IS NULL OR q.status=$2) ORDER BY q.id DESC LIMIT $3`,
    [num(q.office_id), q.status || null, num(q.limit, 200)]),
}));

GET('/api/shipments', async (tx, b, q) => ({
  shipments: await tx.q(
    `SELECT s.*, p.name AS customer_name, o.code AS office_code FROM shipments s
      JOIN partners p ON p.id=s.customer_id JOIN offices o ON o.id=s.office_id
     WHERE ($1::int IS NULL OR s.office_id=$1) AND ($2::text IS NULL OR s.status=$2)
       AND ($3::text IS NULL OR s.job_no ILIKE '%' || $3 || '%' OR p.name ILIKE '%' || $3 || '%')
     ORDER BY s.id DESC LIMIT $4`, [num(q.office_id), q.status || null, q.q || null, num(q.limit, 200)]
  ),
}));
GET('/api/shipments/:id', async (tx, b, q) => {
  const s = await getShipment(tx, q.id);
  if (!s) fail(404, 'shipment not found');
  return {
    shipment: s,
    customer: await tx.one('SELECT * FROM partners WHERE id=$1', [s.customer_id]),
    office: await tx.one('SELECT * FROM offices WHERE id=$1', [s.office_id]),
    charges: await tx.q(`SELECT sc.*, p.name AS vendor_name FROM shipment_charges sc LEFT JOIN partners p ON p.id=sc.vendor_id WHERE sc.shipment_id=$1 ORDER BY sc.layer, sc.charge_type, sc.id`, [s.id]),
    costing: await getJobCosting(tx, s.id),
    milestones: await tx.q('SELECT * FROM shipment_milestones WHERE shipment_id=$1 ORDER BY occurred_at, id', [s.id]),
    events: await tx.q('SELECT * FROM shipment_events WHERE shipment_id=$1 ORDER BY id DESC LIMIT 50', [s.id]),
    bookings: await tx.q('SELECT * FROM bookings WHERE shipment_id=$1 ORDER BY id', [s.id]),
    containers: await listContainers(tx, { job_no: s.job_no, limit: 100 }),
    vouchers: await tx.q(`SELECT id, voucher_no, voucher_type, status, currency, description, posted_at FROM journal_vouchers WHERE shipment_id=$1 ORDER BY id`, [s.id]),
    open_items: await tx.q(`SELECT * FROM open_items WHERE shipment_id=$1 ORDER BY id`, [s.id]),
  };
});
POST('/api/shipments', async (tx, b, q, user) => createShipment(tx, b, user));
POST('/api/bookings/freight', async (tx, b, q, user) => createFreightBooking(tx, b, user));
GET('/api/bookings', async (tx, b, q) => ({
  bookings: await tx.q(
    `SELECT b.id, b.booking_no, b.booking_date, b.status, b.gross_weight, b.volume_cbm,
            s.id AS shipment_id, s.job_no, s.service_type, s.origin, s.destination, s.etd, s.eta,
            p.name AS customer_name, d.mode, d.direction, d.vessel_flight,
            (SELECT SUM(sc.amount) FROM shipment_charges sc WHERE sc.shipment_id=s.id AND sc.layer='SELL' AND sc.charge_type='ESTIMATED') AS est_sell
       FROM bookings b
       JOIN shipments s ON s.id=b.shipment_id
       JOIN partners p ON p.id=s.customer_id
       LEFT JOIN shipment_booking_details d ON d.shipment_id=s.id
      ORDER BY b.id DESC LIMIT $1`, [num(q.limit, 100)]
  ),
}));
POST('/api/shipments/:id/charges', async (tx, b, q, user) => addShipmentCharge(tx, q.id, b, user));
POST('/api/shipments/:id/invoice', async (tx, b, q, user) => invoiceShipment(tx, q.id, user, b));
POST('/api/shipments/:id/bookings', async (tx, b, q, user) => createBooking(tx, { ...b, shipment_id: q.id }, user));
POST('/api/shipments/:id/release-do', async (tx, b, q, user) => releaseDo(tx, q.id, user, b));
POST('/api/shipments/:id/events', async (tx, b, q, user) => emitEvent(tx, { ...b, shipment_id: q.id, user }));
POST('/api/events', async (tx, b, q, user) => emitEvent(tx, { ...b, user }));
GET('/api/shipments/:id/costing', async (tx, b, q) => getJobCosting(tx, (await getShipment(tx, q.id)).id));

// ---------------------------------------------------------------- GL / VOUCHERS
GET('/api/vouchers', async (tx, b, q) => ({
  vouchers: await tx.q(
    `SELECT v.id, v.voucher_no, v.voucher_type, v.voucher_date, v.period, v.office_id, o.code AS office_code,
            v.currency, v.fx_rate, v.description, v.status, v.shipment_id, v.partner_id, v.created_by, v.posted_at,
            (SELECT SUM(l.debit) FROM journal_lines l WHERE l.voucher_id=v.id) AS total_debit
       FROM journal_vouchers v JOIN offices o ON o.id=v.office_id
      WHERE ($1::text IS NULL OR v.status=$1) AND ($2::text IS NULL OR v.voucher_type=$2)
        AND ($3::int IS NULL OR v.office_id=$3) AND ($4::int IS NULL OR v.shipment_id=$4)
        AND ($5::date IS NULL OR v.voucher_date >= $5::date) AND ($6::date IS NULL OR v.voucher_date <= $6::date)
      ORDER BY v.id DESC LIMIT $7`,
    [q.status || null, q.type || null, num(q.office_id), num(q.shipment_id), q.from || null, q.to || null, num(q.limit, 200)]
  ),
}));
GET('/api/vouchers/:id', async (tx, b, q) => {
  const v = await getVoucher(tx, q.id);
  if (!v) fail(404, 'voucher not found');
  return v;
});
POST('/api/vouchers', async (tx, b, q, user) => {
  const draft = await createDraftVoucher(tx, { ...b, created_by: user.id }, b.lines || []);
  return b.post === true ? postVoucher(tx, draft.id, user) : draft;
});
POST('/api/vouchers/:id/submit', async (tx, b, q, user) => submitVoucher(tx, num(q.id), user, b));
POST('/api/vouchers/:id/approve', async (tx, b, q, user) => approveVoucher(tx, num(q.id), user, b.approve !== false, b.note));
POST('/api/vouchers/:id/post', async (tx, b, q, user) => postVoucher(tx, num(q.id), user));
POST('/api/vouchers/:id/reverse', async (tx, b, q, user) => reverseVoucher(tx, num(q.id), user, b));
POST('/api/periods/:period/lock', async (tx, b, q, user) => lockPeriod(tx, q.period, user, b.lock !== false));
GET('/api/audit', async (tx, b, q) => ({
  entries: await tx.q(`SELECT a.*, u.username FROM voucher_audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE ($1::bigint IS NULL OR a.voucher_id=$1) AND ($2::text IS NULL OR a.action=$2)
    ORDER BY a.id DESC LIMIT $3`, [num(q.voucher_id), q.action || null, num(q.limit, 200)]),
}));

// ---------------------------------------------------------------- SETTLEMENTS
GET('/api/settlements/matrix', async (tx, b, q) => ({
  open_items: await tx.q(`SELECT oi.*, p.name AS partner_name, s.job_no FROM open_items oi
    JOIN partners p ON p.id=oi.partner_id LEFT JOIN shipments s ON s.id=oi.shipment_id
    WHERE oi.status <> 'CLOSED' AND ($1::text IS NULL OR oi.item_type=$1) ORDER BY oi.due_date`, [q.type || null]),
  advances: await tx.q(`SELECT a.*, p.name AS partner_name FROM settlement_advances a JOIN partners p ON p.id=a.partner_id
    WHERE a.status <> 'CLOSED' ORDER BY a.id`),
  settlements: await tx.q(`SELECT s.*, p.name AS partner_name FROM settlements s LEFT JOIN partners p ON p.id=s.partner_id ORDER BY s.id DESC LIMIT 50`),
}));
POST('/api/settlements/preview', async (tx, b) => previewSettlement(tx, b));
POST('/api/settlements', async (tx, b, q, user) => postSettlement(tx, b, user));
POST('/api/settlements/:id/approve', async (tx, b, q, user) => {
  const st = await tx.one('SELECT * FROM settlements WHERE id=$1', [num(q.id)]);
  if (!st) fail(404, 'settlement not found');
  const v = await tryApproveParked(tx, st.voucher_id, user);
  if (v.status === 'POSTED') await tx.run(`UPDATE settlements SET status='POSTED', posted_at=now() WHERE id=$1`, [st.id]);
  return { settlement_id: st.id, settlement_no: st.settlement_no, status: v.status === 'POSTED' ? 'POSTED' : st.status, voucher: v.voucher_no };
});
POST('/api/advances/:id/apply', async (tx, b, q, user) => applyAdvance(tx, { ...b, advance_id: num(q.id) }, user));
GET('/api/settlements/:id', async (tx, b, q) => {
  const st = await tx.one(`SELECT s.*, p.name AS partner_name, o.code AS office_code FROM settlements s
    LEFT JOIN partners p ON p.id=s.partner_id JOIN offices o ON o.id=s.office_id WHERE s.id=$1`, [num(q.id)]);
  if (!st) fail(404, 'settlement not found');
  return { settlement: st, allocations: await tx.q('SELECT * FROM settlement_allocations WHERE settlement_id=$1 ORDER BY id', [st.id]), adjustments: await tx.q('SELECT * FROM settlement_adjustments WHERE settlement_id=$1 ORDER BY id', [st.id]) };
});

// ---------------------------------------------------------------- INTER-OFFICE / SUB-AGENTS
POST('/api/interoffice/charge', async (tx, b, q, user) => interOfficeCharge(tx, b, user));
POST('/api/interoffice/settle', async (tx, b, q, user) => interOfficeSettle(tx, b, user));
GET('/api/interoffice/reconciliation', async (tx, b, q) => interOfficeReconciliation(tx, q));
GET('/api/subagents/:id/soa', async (tx, b, q) => subAgentSoa(tx, q.id, q.as_of || today()));
POST('/api/subagents/:id/netting', async (tx, b, q, user) => netSubAgentSoa(tx, q.id, user, b));
GET('/api/subagents/:id/profit-share', async (tx, b, q) => profitShare(tx, num(q.shipment_id), q.id));
GET('/api/subagents', async (tx) => ({
  partners: await tx.q(`SELECT * FROM partners WHERE is_dual_role=TRUE ORDER BY code`),
}));

// ---------------------------------------------------------------- LOGISTICS FORMS
POST('/api/logistics/milestones', async (tx, b, q, user) => postLogisticsMilestone(tx, b, user));
POST('/api/logistics/container-operations', async (tx, b, q, user) => postContainerOperation(tx, b, user));
GET('/api/logistics/container-operations', async (tx, b, q) => ({
  operations: await tx.q(
    `SELECT o.*, s.job_no FROM wh_operations o JOIN shipments s ON s.id=o.shipment_id ORDER BY o.id DESC LIMIT $1`,
    [num(q.limit, 100)]
  ),
}));
POST('/api/logistics/documents', async (tx, b, q, user) => updateShippingDocuments(tx, b, user));
POST('/api/logistics/trade-documents', async (tx, b, q, user) => createTradeDocument(tx, b, user));
GET('/api/logistics/trade-documents', async (tx, b, q) => ({
  documents: await listTradeDocuments(tx, num(q.limit, 100)),
}));

// ---------------------------------------------------------------- CONTAINER MANAGEMENT
POST('/api/containers/depots', async (tx, b, q, user) => createDepot(tx, b, user));
GET('/api/containers/depots', async (tx, b, q) => ({ depots: await listDepots(tx, q) }));
POST('/api/containers', async (tx, b, q, user) => registerContainer(tx, b, user));
GET('/api/containers', async (tx, b, q) => ({ containers: await listContainers(tx, q) }));
POST('/api/containers/movements', async (tx, b, q, user) => postMovement(tx, b, user));
GET('/api/containers/movements', async (tx, b, q) => ({ movements: await listMovements(tx, q) }));
POST('/api/containers/tasks', async (tx, b, q, user) => createTask(tx, b, user));
GET('/api/containers/tasks', async (tx, b, q) => ({ tasks: await listTasks(tx, q) }));
POST('/api/containers/tasks/:id/status', async (tx, b, q, user) => setTaskStatus(tx, q.id, b, user));
GET('/api/containers/branch-summary', async (tx) => ({ branches: await branchSummary(tx) }));

// ---------------------------------------------------------------- CONTAINER OWNERS / REFUNDS
POST('/api/containers/owners', async (tx, b, q, user) => registerOwner(tx, b, user));
GET('/api/containers/owners', async (tx, b, q) => ({ owners: await listOwners(tx, q) }));
POST('/api/containers/owner-charges', async (tx, b, q, user) => createOwnerCharge(tx, b, user));
GET('/api/containers/owner-charges', async (tx, b, q) => ({ charges: await listOwnerCharges(tx, q) }));
POST('/api/containers/owner-settlements', async (tx, b, q, user) => settleOwnerCharges(tx, b, user));
POST('/api/containers/owner-stock-return', async (tx, b, q, user) => returnToOwnerStock(tx, b, user));
GET('/api/containers/owner-statement', async (tx, b, q) => ownerStatement(tx, q));
GET('/api/containers/agent-stock', async (tx) => ({ agents: await agentStockReport(tx) }));
GET('/api/containers/global-stock', async (tx, b, q) => globalStockReport(tx, q));
GET('/api/containers/booking-projection', async (tx, b, q) => bookingProjection(tx, q));
GET('/api/containers/movement-status', async (tx) => ({ containers: await movementStatusReport(tx) }));
GET('/api/containers/partner-history', async (tx, b, q) => ({ history: await listPartnerHistory(tx, q) }));
GET('/api/containers/owner-containers', async (tx, b, q) => ({ containers: await listOwnerContainers(tx, q) }));
POST('/api/containers/attach', async (tx, b, q, user) => attachContainerToJob(tx, b, user));
POST('/api/containers/backfill', async (tx, b, q, user) => ({ registered: await backfillContainerRegisters(tx, user) }));
POST('/api/containers/journey/start', async (tx, b, q, user) => startContainerJourney(tx, b, user));
GET('/api/containers/journey/:id', async (tx, b, q) => containerJourney(tx, q.id));

// ---------------------------------------------------------------- DAMAGE & REPAIR
GET('/api/containers/damage-repairs', async (tx, b, q) => ({ records: await listDamageRepairs(tx, q) }));
POST('/api/containers/damage-repairs', async (tx, b, q, user) => createDamageRepair(tx, b, user));
POST('/api/containers/damage-repairs/:id/post', async (tx, b, q, user) => postDamageRepair(tx, q.id, b, user));
GET('/api/containers/damage-summary', async (tx) => damageSummaryReport(tx));

// ---------------------------------------------------------------- DEMURRAGE / DETENTION SLABS
GET('/api/containers/det-slabs', async (tx, b, q) => ({
  slabs: await listSlabs(tx, q), locations: await listSlabLocations(tx),
}));
POST('/api/containers/det-slabs', async (tx, b, q) => createSlab(tx, b));
POST('/api/containers/det-quote', async (tx, b, q) => quoteDetentionDemurrage(tx, b));
POST('/api/containers/det-owner-charge', async (tx, b, q, user) => postOwnerDetentionDemurrage(tx, b, user));
POST('/api/containers/det-preview', async (tx, b, q) => previewContainerTariff(tx, b));
POST('/api/containers/det-apply', async (tx, b, q, user) => applyDetentionDemurrageTariff(tx, b, user));
GET('/api/containers/det-applications', async (tx, b, q) => ({ applications: await listApplications(tx, q) }));
POST('/api/containers/det-applications/:id/invoice', async (tx, b, q, user) => invoiceDetentionApplication(tx, q.id, b, user));

// ---------------------------------------------------------------- WMS / FLEET / PAYROLL / ADJUSTMENTS
POST('/api/wms/receipts', async (tx, b, q, user) => wmsReceipt(tx, b, user));
GET('/api/wms/receipts', async (tx, b, q) => ({ receipts: await tx.q(`SELECT r.*, s.job_no FROM wh_receipts r JOIN shipments s ON s.id=r.shipment_id ORDER BY r.id DESC LIMIT $1`, [num(q.limit, 100)]) }));
POST('/api/wms/storage/quote', async (tx, b) => wmsStorageQuote(tx, num(b.receipt_id), b.release_date));
POST('/api/wms/storage/post', async (tx, b, q, user) => wmsPostStorage(tx, num(b.receipt_id), b.release_date, user, b));
POST('/api/demurrage/quote', async (tx, b) => demurrageQuote(tx, b));
POST('/api/fleet/trips', async (tx, b, q, user) => postFleetTrip(tx, b, user));
GET('/api/fleet/trips', async (tx) => ({ trips: await tx.q('SELECT * FROM fleet_trips ORDER BY id DESC LIMIT 100') }));
POST('/api/payroll', async (tx, b, q, user) => postPayroll(tx, b, user));
GET('/api/payroll', async (tx) => ({ runs: await tx.q('SELECT * FROM payroll_runs ORDER BY id DESC LIMIT 100') }));
POST('/api/credit-notes', async (tx, b, q, user) => postCreditNote(tx, b, user));
POST('/api/fx-revaluation', async (tx, b, q, user) => fxRevaluation(tx, b, user));

// ---------------------------------------------------------------- BANK RECONCILIATION
POST('/api/bank/statements', async (tx, b, q, user) => {
  const office = await tx.one('SELECT * FROM offices WHERE id=$1', [num(b.office_id) || 1]);
  const st = await tx.one(
    `INSERT INTO bank_statements(statement_no, office_id, bank_account_code, account_number, currency,
       opening_balance, closing_balance, statement_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'IMPORTED',$9) RETURNING *`,
    [b.statement_no || `BS-${Date.now()}`, office.id, b.bank_account_code || '1220', b.account_number || null,
     b.currency || office.base_currency || 'USD', b.opening_balance || '0', b.closing_balance || '0', b.statement_date || today(), user.id]
  );
  for (const l of b.lines || []) {
    await tx.run(`INSERT INTO bank_statement_lines(statement_id, line_date, description, reference, debit, credit, balance)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [st.id, l.line_date || today(), l.description || '', l.reference || null, l.debit || '0', l.credit || '0', l.balance || null]);
  }
  return st;
});
GET('/api/bank/statements', async (tx) => ({ statements: await tx.q('SELECT * FROM bank_statements ORDER BY id DESC LIMIT 100') }));
GET('/api/bank/statements/:id', async (tx, b, q) => ({
  statement: await tx.one('SELECT * FROM bank_statements WHERE id=$1', [num(q.id)]),
  lines: await tx.q('SELECT * FROM bank_statement_lines WHERE statement_id=$1 ORDER BY id', [num(q.id)]),
}));
POST('/api/bank/statements/:id/reconcile', async (tx, b, q) => autoReconcile(tx, { statement_id: num(q.id), ...b }));
POST('/api/bank/parse', async (tx, b) => parseBankStatement(String(b.text || '')));

// ---------------------------------------------------------------- REPORTS / DASHBOARD
GET('/api/reports/trial-balance', async (tx, b, q) => trialBalance(tx, q));
GET('/api/reports/profit-and-loss', async (tx, b, q) => profitAndLoss(tx, q));
GET('/api/reports/balance-sheet', async (tx, b, q) => balanceSheet(tx, q));
GET('/api/reports/cash-flow', async (tx, b, q) => cashFlow(tx, q));
GET('/api/reports/shipment-profitability', async (tx, b, q) => shipmentProfitability(tx, q));
GET('/api/reports/aging', async (tx, b, q) => arApAging(tx, q));
GET('/api/reports/tax', async (tx, b, q) => taxVatRegister(tx, q));
GET('/api/reports/consolidation', async (tx, b, q) => consolidation(tx, q));
GET('/api/anomalies', async (tx) => ({ anomalies: await anomalies(tx) }));
GET('/api/dashboard', async (tx, b, q) => {
  const f = { from: q.from, to: q.to, office_id: num(q.office_id), shipment_id: num(q.shipment_id), currency: q.currency };
  const [tb, pl, bs, ar, ap, profit, flags] = await Promise.all([
    trialBalance(tx, f), profitAndLoss(tx, f), balanceSheet(tx, f),
    arApAging(tx, { ...f, type: 'AR' }), arApAging(tx, { ...f, type: 'AP' }),
    shipmentProfitability(tx, f), anomalies(tx),
  ]);
  return { trial_balance: tb.totals, profit_and_loss: pl.totals, balance_sheet: bs.totals, ar_aging: ar.buckets, ap_aging: ap.buckets, shipment_profitability: profit.totals_usd, anomalies: flags };
});

// ---------------------------------------------------------------- AI LAYER
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
async function receiveFile(req) {
  return new Promise((resolve, reject) => {
    upload.single('file')(req.raw, {}, (err) => (err ? reject(err) : resolve(req.raw.file)));
  });
}
app.post('/api/ai/extract', async (req, reply) => {
  const file = await receiveFile(req);
  if (!file) return reply.code(400).send({ error: { message: 'Upload a file in the "file" field', status: 400 } });
  return db.tx(async (tx) => {
    const user = await resolveUser(tx, req);
    const docType = String(req.raw.body?.doc_type || req.body?.doc_type || 'VENDOR_BILL');
    const text = await extractText(file.buffer, file.originalname, file.mimetype);
    const extracted = await extractVendorBill(tx, text, docType);
    const doc = await tx.one(
      `INSERT INTO ai_documents(filename, mime_type, doc_type, status, extracted_json, unified_json, confidence, created_by)
       VALUES ($1,$2,$3,'EXTRACTED',$4,$5,$6,$7) RETURNING *`,
      [file.originalname, file.mimetype, docType, JSON.stringify({ text: text.slice(0, 100000), ...extracted }), JSON.stringify(extracted.unified), extracted.unified.confidence, user.id]
    );
    for (const f of extracted.fields) {
      await tx.run(`INSERT INTO ai_extractions(document_id, field_key, field_label, value, confidence) VALUES ($1,$2,$3,$4,$5)`,
        [doc.id, f.field_key, f.field_label, f.value, f.confidence]);
    }
    return { document_id: doc.id, text_preview: text.slice(0, 4000), ...extracted, fields: await tx.q('SELECT * FROM ai_extractions WHERE document_id=$1 ORDER BY id', [doc.id]) };
  });
});
GET('/api/ai/documents', async (tx) => ({ documents: await tx.q('SELECT id, filename, doc_type, status, confidence, created_at FROM ai_documents ORDER BY id DESC LIMIT 100') }));
GET('/api/ai/documents/:id', async (tx, b, q) => ({
  document: await tx.one('SELECT * FROM ai_documents WHERE id=$1', [num(q.id)]),
  fields: await tx.q('SELECT * FROM ai_extractions WHERE document_id=$1 ORDER BY id', [num(q.id)]),
}));
POST('/api/ai/draft', async (tx, b, q, user) => copilot(tx, String(b.text || ''), user));
POST('/api/ai/confirm', async (tx, b, q, user) => copilotConfirm(tx, b.draft || b, user));
POST('/api/ai/parse-command', async (tx, b) => {
  const parsed = await nlParse(String(b.text || ''));
  const partner = parsed.vendor_query ? await findPartnerByQuery(tx, parsed.vendor_query) : null;
  return { ...parsed, partner: partner ? { id: partner.id, code: partner.code, name: partner.name } : null };
});

// ---------------------------------------------------------------- STATIC UI
const webRoot = path.resolve(__dirname, '../web');
fs.mkdirSync(webRoot, { recursive: true });
await app.register(fastifyStatic, { root: webRoot, prefix: '/' });
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/')) return reply.code(404).send({ error: { message: 'Not found', status: 404 } });
  return reply.sendFile('index.html');
});

await app.listen({ port: PORT, host: HOST });
console.log(`FreightLedger ERP API listening on http://${HOST}:${PORT} (db: ${DB_DIR})`);
