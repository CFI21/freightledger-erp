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
import {
  ensureSeedCredentials, defaultCredentialCount, checkLogin, login, sessionUser, revokeSession, revokeUserSessions,
  changePassword, listSessions, permissionFor, can, isApprover, scryptHash, hashToken, isFirstRun,
  claimAdmin, adminClaimable,
} from './core/security.mjs';
import { checkCredit } from './core/credit.mjs';
import { officeScoped, assertOffice, scopeOffice } from './core/scope.mjs';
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
  listJobContainers, setJobContainers, detachContainerFromJob, containerListText,
} from './services/containers.mjs';
import { bookingProjection } from './services/container_projection.mjs';
import {
  listOwners, registerOwner, listOwnerCharges, createOwnerCharge,
  settleOwnerCharges, returnToOwnerStock, ownerStatement,
} from './services/container_owners.mjs';
import { previewLeaseAccrual, postLeaseAccrual, leaseAccrualReport } from './services/lease_accrual.mjs';
import {
  postContainerAcquisitionCost, previewAcquisitionCost, oneWayDropOffAlerts, acquisitionCostRegister, syncAcquisitionPosting,
} from './services/container_acquisition.mjs';
import { ownerStatementCsv, ownerStatementHtml, containerRegisterCsv, CONTAINER_REGISTERS } from './services/container_exports.mjs';
import { runImport, importTemplateCsv, IMPORT_KINDS, IMPORT_HEADERS, ediSample } from './services/imports.mjs';
import { listEdiEndpoints, getEdiEndpoint, createEdiEndpoint, updateEdiEndpoint, deleteEdiEndpoint, listEdiMessages, receiveEdiMessage } from './services/edi.mjs';
import {
  listSlabs, createSlab, listSlabLocations, quoteDetentionDemurrage, postOwnerDetentionDemurrage,
  previewContainerTariff, applyDetentionDemurrageTariff, listApplications, invoiceDetentionApplication,
  freeTimeExposure, requestDetentionWaiver, approveDetentionWaiver, rejectDetentionWaiver, listWaiverAudit, listPendingWaivers,
} from './services/detention_demurrage.mjs';
import {
  listDamageRepairs, createDamageRepair, postDamageRepair, damageSummaryReport,
  approveDamageRepair, rejectDamageRepair, listPendingDamageApprovals, damageApprovalThreshold,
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
import { parseCommand, aiStatus } from './services/ai_free.mjs';
import {
  createRateCard, cancelRateCard, listRateCards, getRateCard, previewRateCards, previewRateCardsForJob,
  applyRateCardsToJob, RATE_MODES, RATE_SERVICES,
} from './services/rate_cards.mjs';
import {
  createConsolidation, listConsolidations, getConsolidation, addHouseToConsolidation, removeHouseFromConsolidation,
  updateHouse, createMasterJob, allocateCost, allocateMasterCosts, deleteAllocation, postAllocations, reverseAllocations,
  closeConsolidation, cancelConsolidation, listLclHouseCandidates, consolidationProfitability, CONSOL_TYPES, CONSOL_ALLOC_BASES,
} from './services/lcl_consolidation.mjs';
import { dec, fmt, today } from './core/dec.mjs';
import {
  generateOutboundDocument, listOutboundDocuments, getOutboundDocument, cancelOutboundDocument, OUTBOUND_TYPES,
} from './services/outbound_documents.mjs';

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

// Production credentials: no password is hard-coded in source. On an empty database the initial hashes are created
// here: `admin` uses ADMIN_INITIAL_PASSWORD when set, every other seeded user gets a random one-time password that is
// printed ONCE to this log (never persisted in plaintext). DEV_DEMO_PASSWORDS=1 keeps the old published demo
// passwords for local development and automated tests only.
try {
  const out = await db.tx(async (tx) => ensureSeedCredentials(tx));
  if (out.usedAdminEnv) console.log('[security] admin initial password taken from ADMIN_INITIAL_PASSWORD (must change on first login)');
  for (const g of out.generated) console.log(`[security] INITIAL PASSWORD for ${g.username}: ${g.password}  (shown once; must change on first login)`);
  const n = await db.tx(async (tx) => defaultCredentialCount(tx));
  if (n) console.warn(`[security] ${n} user(s) still use an initial password (must change on next login)`);
  if (process.env.DEV_DEMO_PASSWORDS === '1') console.warn('[security] DEV_DEMO_PASSWORDS=1: published demo passwords are in use - never do this on a public host');
} catch (e) {
  console.warn('[security] credential init skipped:', e.message);
}

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, bodyLimit: 30 * 1024 * 1024, trustProxy: true });

// Production security defaults: same-origin CORS (override with CORS_ORIGIN), security headers, no X-Powered-By.
const CORS_ORIGIN = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
await app.register(cors, {
  origin: CORS_ORIGIN.length ? CORS_ORIGIN : (origin, cb) => cb(null, !origin || origin === `http://${HOST}:${PORT}` || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)),
  credentials: true,
  exposedHeaders: ['X-Request-Id'],
});
app.addHook('onSend', async (req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'same-origin');
  reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  reply.header('Cache-Control', 'no-store');
  return payload;
});
// File routes sent by the browser on its own (PDF tabs / downloads / print views): their body is not a document of
// this origin, so the HTML CSP above is not applied. The documents themselves are static, nosniff-checked files.
app.addHook('onSend', async (req, reply, payload) => {
  if (/^\/api\/outbound-documents\/[^/]+\/pdf$/.test(req.url.split('?')[0])) reply.removeHeader('Content-Security-Policy');
  return payload;
});

const num = (v, d = null) => (v === undefined || v === null || v === '' ? d : Number(v));
const clean = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

// ---- Authentication: hashed session token in an httpOnly cookie or Authorization: Bearer.
const COOKIE_NAME = 'fl_session';
const parseCookies = (h) => Object.fromEntries(String(h || '').split(';').map((p) => p.trim()).filter(Boolean).map((p) => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), decodeURIComponent(p.slice(i + 1))]; }));
function sessionToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie)[COOKIE_NAME] || null;
}
function setSessionCookie(reply, token) {
  reply.header('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Number(process.env.SESSION_HOURS || 12) * 3600}${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`);
}
function clearSessionCookie(reply) {
  reply.header('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}
async function resolveUser(tx, req) {
  const token = sessionToken(req);
  if (token) {
    const u = await sessionUser(tx, token);
    if (u) return u;
  }
  return null;
}

// ---- Simple in-memory rate limiter for login attempts (per IP+username) and AI/copilot calls.
const loginAttempts = new Map();
function loginThrottled(ip, username) {
  const key = `${ip}:${String(username || '').toLowerCase()}`;
  const now = Date.now();
  const rec = loginAttempts.get(key) || { count: 0, at: now };
  if (now - rec.at > 15 * 60 * 1000) { rec.count = 0; rec.at = now; }
  return { key, rec, blocked: rec.count >= 10 };
}
function loginFailed(key, rec) { loginAttempts.set(key, { count: rec.count + 1, at: rec.at }); }

// ---- Public routes (no session needed). Everything else requires a valid session.
const PUBLIC_ROUTES = new Set(['GET /api/health', 'POST /api/auth/login', 'POST /api/auth/logout', 'GET /api/auth/me', 'GET /api/auth/bootstrap-status', 'POST /api/auth/claim-admin', 'GET /api/ai/status']);
const isPublic = (method, path) => PUBLIC_ROUTES.has(`${method} ${path}`) || (method === 'GET' && (path === '/api/auth/login' || path === '/api/auth/logout'));

/** Register a transactional JSON route. Every route is authenticated + permission-checked before it runs. */
function api(method, url, handler, opts = {}) {
  const publicRoute = opts.public === true || isPublic(method, url);
  app.route({
    method, url,
    handler: async (req, reply) => {
      return db.tx(async (tx) => {
        const user = await resolveUser(tx, req);
        if (!publicRoute) {
          if (!user) fail(401, 'AUTH_REQUIRED: sign in to access this resource');
          const perm = permissionFor(method, url);
          const allowed = perm === 'self' ? true : can(user.role, perm);
          if (!allowed) fail(403, `FORBIDDEN: role ${user.role} cannot ${method} ${url}`);
        }
        let body = req.body && typeof req.body === 'object' ? req.body : {};
        // Per-office scoping: non-ADMIN users with an office always read and write their own office.
        // Reads: the office filter is forced server-side (any client-supplied office_id is ignored).
        // Writes: creates are pinned to the user's office; UPDATE-style POSTs keep the body as-is.
        if (!publicRoute && officeScoped(user)) {
          const own = Number(user.office_id);
          if ((method === 'POST' || method === 'PUT' || method === 'PATCH') && !(opts.pin === false) && !/\/(submit|approve|reject|post|reverse|cancel|close|waive|apply|status|accept|reconcile|invoice|release-do|events|settle|netting|charge|houses|allocate|master-job)\b/.test(url)) {
            body = { ...body, office_id: own };
          }
        }
        const q = { ...(req.query || {}), ...(req.params || {}) };
        if (!publicRoute && officeScoped(user)) q.office_id = Number(user.office_id);
        return handler(tx, body, q, user, req, reply);
      });
    },
  });
}
const GET = (u, h) => api('GET', u, h);
const POST = (u, h) => api('POST', u, h);
const DELETE = (u, h) => api('DELETE', u, h);

// ---------------------------------------------------------------- AUTH & USER MANAGEMENT
// The /api/auth/login route is registered explicitly so the generic api() wrapper does not shadow it.
app.post('/api/auth/login', async (req, reply) => {
  const ip = req.ip || 'unknown';
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const throttle = loginThrottled(ip, body.username);
  if (throttle.blocked) return reply.code(429).send({ error: { message: 'Too many login attempts. Try again later.', status: 429 } });
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  let r;
  try {
    r = await db.tx(async (tx) => {
      const out = await checkLogin(tx, body.username, body.password);
      if (!out.ok) {
        // Commit the failure counter / lockout and the audit row (do NOT throw inside the tx).
        loginFailed(throttle.key, throttle.rec);
        await tx.run(`INSERT INTO auth_login_log(username, success, ip, user_agent) VALUES ($1,FALSE,$2,$3)`, [String(body.username || '').slice(0, 100), ip, ua]);
        return out;
      }
      await tx.run(`INSERT INTO auth_login_log(username, user_id, success, ip, user_agent) VALUES ($1,$2,TRUE,$3,$4)`, [String(body.username || '').slice(0, 100), out.user.id, ip, ua]);
      return out;
    });
  } catch (e) {
    const status = Number(e.status || e.statusCode || 500);
    if (status >= 500) req.log.error(e);
    return reply.code(status).send({ error: { message: e.message || 'Login failed', status } });
  }
  if (!r.ok) return reply.code(r.status).send({ error: { message: r.message, status: r.status } });
  setSessionCookie(reply, r.token);
  return { token: r.token, expires_at: r.expires_at, user: r.user };
});
POST('/api/auth/logout', async (tx, b, q, user, req, reply) => {
  const token = sessionToken(req);
  await revokeSession(tx, token);
  clearSessionCookie(reply);
  return { ok: true };
});
GET('/api/auth/me', async (tx, b, q, user) => ({ user: user ? { id: user.id, username: user.username, full_name: user.full_name, role: user.role, office_id: user.office_id, must_change_password: !!user.must_change_password } : null }), { public: true });
// Sign-in screen hint: tells whether the system was ever used (first-run claim banner) - never reveals credentials.
GET('/api/auth/bootstrap-status', async (tx, b, q, user) => {
  const first = await isFirstRun(tx);
  const adm = await tx.one(`SELECT must_change_password FROM users WHERE username='admin'`);
  const claimable = await adminClaimable(tx);
  return { first_run: first, admin_password_set: !!adm?.must_change_password, needs_setup: claimable, claim_available: claimable };
}, { public: true });
// First-run self-service admin claim: set the admin password from the sign-in screen while the account still holds
// an initial one-time password (must_change_password=TRUE). Refused (409) once an admin password has been set.
POST('/api/auth/claim-admin', async (tx, b, q, user, req) => {
  const r = await claimAdmin(tx, b.new_password?.length ? b.new_password : b.password);
  req.log?.info?.({ ip: req.ip }, 'first-run admin password set from sign-in screen');
  return r;
});
POST('/api/auth/change-password', async (tx, b, q, user) => changePassword(tx, user.id, b.current_password, b.new_password));
GET('/api/auth/sessions', async (tx, b, q, user) => ({ sessions: await listSessions(tx, user) }));
POST('/api/auth/sessions/:id/revoke', async (tx, b, q, user) => {
  const s = await tx.one(`SELECT * FROM auth_sessions WHERE id=$1`, [num(q.id)]);
  if (!s) fail(404, 'session not found');
  if (s.user_id !== user.id && !can(user.role, 'users.manage')) fail(403, 'FORBIDDEN: cannot revoke another user session');
  await tx.run(`UPDATE auth_sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL`, [s.id]);
  return { id: s.id, revoked: true };
});
GET('/api/auth/users', async (tx) => ({
  users: await tx.q(`SELECT u.id, u.username, u.full_name, u.role, u.office_id, o.code AS office_code, u.active, u.must_change_password, u.last_login_at, u.failed_login_count, u.locked_until
                       FROM users u LEFT JOIN offices o ON o.id=u.office_id ORDER BY u.id`),
}));
POST('/api/auth/users', async (tx, b, q, user) => {
  const username = String(b.username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail(422, 'username must be 3-40 chars: letters, digits, dot, dash, underscore');
  if (!['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR', 'VIEWER'].includes(b.role)) fail(422, 'invalid role');
  if (String(b.password || '').length < 10 || !/[A-Za-z]/.test(b.password) || !/\d/.test(b.password)) fail(422, 'password must be at least 10 characters with letters and digits');
  if (await tx.one(`SELECT id FROM users WHERE username=$1`, [username])) fail(409, `username ${username} already exists`);
  const u = await tx.one(
    `INSERT INTO users(username, full_name, role, office_id, active, password_hash, must_change_password) VALUES ($1,$2,$3,$4,TRUE,$5,TRUE) RETURNING id, username, full_name, role, office_id, active, must_change_password`,
    [username, String(b.full_name || username), b.role, num(b.office_id), scryptHash(b.password)]
  );
  return u;
});
POST('/api/auth/users/:id', async (tx, b, q, user) => {
  const id = num(q.id);
  const u = await tx.one(`SELECT * FROM users WHERE id=$1`, [id]);
  if (!u) fail(404, 'user not found');
  if (u.id === user.id && b.active === false) fail(422, 'cannot deactivate your own account');
  if (b.role && !['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR', 'VIEWER'].includes(b.role)) fail(422, 'invalid role');
  if (b.role === undefined && b.active === undefined && b.full_name === undefined && b.office_id === undefined && b.reset_password === undefined) fail(422, 'nothing to update');
  const newRole = b.role || u.role;
  const newActive = b.active === undefined ? u.active : !!b.active;
  const newName = b.full_name || u.full_name;
  const newOffice = b.office_id === undefined ? u.office_id : (b.office_id === '' || b.office_id === null ? null : num(b.office_id));
  await tx.run(`UPDATE users SET role=$2, active=$3, full_name=$4, office_id=$5 WHERE id=$1`, [u.id, newRole, newActive, newName, newOffice]);
  if (b.reset_password !== undefined) {
    const pw = String(b.reset_password || '');
    if (pw.length < 10 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) fail(422, 'new password must be at least 10 characters with letters and digits');
    await tx.run(`UPDATE users SET password_hash=$2, must_change_password=TRUE, failed_login_count=0, locked_until=NULL WHERE id=$1`, [u.id, scryptHash(pw)]);
    await revokeUserSessions(tx, u.id);
  }
  if (newActive === false) await revokeUserSessions(tx, u.id);
  return await tx.one(`SELECT id, username, full_name, role, office_id, active, must_change_password FROM users WHERE id=$1`, [u.id]);
});
GET('/api/auth/login-log', async (tx) => ({ entries: await tx.q(`SELECT * FROM auth_login_log ORDER BY id DESC LIMIT 100`) }));

app.addHook('preHandler', async (req, reply) => {
  if (!req.url.startsWith('/api/')) return;
  if (req.method === 'POST' && (req.headers.origin || req.headers['sec-fetch-site'])) {
    const origin = req.headers.origin || '';
    const sameOrigin = !origin || origin === `${req.protocol}://${req.headers.host}` || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    if (!sameOrigin && !CORS_ORIGIN.includes(origin)) return reply.code(403).send({ error: { message: 'CSRF: cross-origin request blocked', status: 403 } });
    if (req.headers['sec-fetch-site'] === 'cross-site') return reply.code(403).send({ error: { message: 'CSRF: cross-site request blocked', status: 403 } });
  }
  // Server-side guard for the forced first-login password change: while a user's account still uses an initial
  // password, every API call except the auth/session/logout routes is refused with 428 until the password is changed.
  // Read-only lookup (no transaction opened here; preHandler may run inside a route's open transaction).
  const pathOnly = String(req.url || '').split('?')[0];
  if (pathOnly.startsWith('/api/') && req.method !== 'OPTIONS' && req.method !== 'HEAD'
      && !/^\/api\/(auth\/(me|login|logout|change-password|bootstrap-status|claim-admin)|health|ai\/status)$/.test(pathOnly)) {
    try {
      const token = sessionToken(req);
      if (token) {
        const r = await db.client.query('SELECT u.must_change_password FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.active=TRUE', [hashToken(token)]);
        if (r.rows[0] && r.rows[0].must_change_password) {
          return reply.code(428).send({ error: { message: 'PASSWORD_CHANGE_REQUIRED: set a new password before continuing', status: 428 } });
        }
      }
    } catch { /* auth/DB errors are handled by the route itself */ }
  }
});
app.setErrorHandler((e, req, reply) => {
  const status = Number(e.status || e.statusCode || 500);
  if (status >= 500) req.log.error(e);
  reply.code(status).send({
    error: { message: e.message || 'Internal error', status, ...(e.extra ? { details: e.extra } : {}) },
  });
});

// ---------------------------------------------------------------- HEALTH / META
api('GET', '/api/health', async (tx, b, q, user) => user ? ({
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
}) : ({ ok: true, time: new Date().toISOString() }), { public: true });

GET('/api/meta', async (tx, b, q, user) => ({
  offices: await tx.q('SELECT * FROM offices ORDER BY id'),
  // The user directory is admin-only (/api/auth/users); everyone else gets the list without other accounts.
  users: can(user?.role, 'users.manage') ? await tx.q('SELECT id, username, full_name, role, office_id FROM users WHERE active=TRUE ORDER BY id') : (user ? [{ id: user.id, username: user.username, full_name: user.full_name, role: user.role, office_id: user.office_id }] : []),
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
      WHERE ($1::int IS NULL OR a.partner_id=$1) AND ($2::text IS NULL OR a.status=$2) AND ($3::int IS NULL OR a.office_id=$3) ORDER BY a.id`,
    [num(q.partner_id), q.status || null, num(q.office_id)]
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
GET('/api/shipments/:id', async (tx, b, q, user) => {
  const s = await getShipment(tx, q.id);
  if (!s) fail(404, 'shipment not found');
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const containers = await listContainers(tx, { job_no: s.job_no, limit: 100 });
  const ordered = await listJobContainers(tx, s.id); // first-class list, id ASC (stable editor order)
  return {
    shipment: s,
    customer: await tx.one('SELECT * FROM partners WHERE id=$1', [s.customer_id]),
    office: await tx.one('SELECT * FROM offices WHERE id=$1', [s.office_id]),
    charges: await tx.q(`SELECT sc.*, p.name AS vendor_name FROM shipment_charges sc LEFT JOIN partners p ON p.id=sc.vendor_id WHERE sc.shipment_id=$1 ORDER BY sc.layer, sc.charge_type, sc.id`, [s.id]),
    costing: await getJobCosting(tx, s.id),
    milestones: await tx.q('SELECT * FROM shipment_milestones WHERE shipment_id=$1 ORDER BY occurred_at, id', [s.id]),
    events: await tx.q('SELECT * FROM shipment_events WHERE shipment_id=$1 ORDER BY id DESC LIMIT 50', [s.id]),
    bookings: await tx.q('SELECT * FROM bookings WHERE shipment_id=$1 ORDER BY id', [s.id]),
    containers,
    container_list: { count: ordered.length, text: containerListText(ordered) },
    vouchers: await tx.q(`SELECT id, voucher_no, voucher_type, status, currency, description, posted_at FROM journal_vouchers WHERE shipment_id=$1 ORDER BY id`, [s.id]),
    open_items: await tx.q(`SELECT * FROM open_items WHERE shipment_id=$1 ORDER BY id`, [s.id]),
  };
});
GET('/api/shipments/:id/containers', async (tx, b, q, user) => {
  const s = await getShipment(tx, q.id);
  if (!s) fail(404, 'shipment not found');
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  const containers = await listJobContainers(tx, s.id);
  return { shipment_id: s.id, job_no: s.job_no, count: containers.length, containers, text: containerListText(containers) };
});
POST('/api/shipments/:id/containers', async (tx, b, q, user) => setJobContainers(tx, { ...b, shipment_id: q.id }, user));
DELETE('/api/shipments/:id/containers/:container_no', async (tx, b, q, user) => detachContainerFromJob(tx, { shipment_id: q.id, container_no: q.container_no }, user));
POST('/api/shipments', async (tx, b, q, user) => createShipment(tx, b, user));
POST('/api/bookings/freight', async (tx, b, q, user) => createFreightBooking(tx, b, user));

// ---------------------------------------------------------------- RATE CARDS & TARIFF AGREEMENTS
GET('/api/rate-cards', async (tx, b, q) => ({
  rate_cards: await listRateCards(tx, q),
  modes: RATE_MODES,
  services: RATE_SERVICES,
  as_of: q.as_of || today(),
}));
POST('/api/rate-cards', async (tx, b, q, user) => createRateCard(tx, b, user));
GET('/api/rate-cards/:id', async (tx, b, q, user) => {
  const card = await getRateCard(tx, q.id);
  if (officeScoped(user) && card.office_id != null && Number(card.office_id) !== Number(user.office_id)) fail(403, `OFFICE_SCOPE: rate card ${card.card_no} belongs to another office`);
  return { rate_card: card };
});
POST('/api/rate-cards/:id/cancel', async (tx, b, q, user) => cancelRateCard(tx, q.id, user));
// Price a prospective job payload from the active rate cards (Create Job form preview).
POST('/api/rate-cards/preview', async (tx, b) => previewRateCards(tx, b));
// Apply the matched rate cards to an existing job (adds the missing estimated lines; idempotent).
POST('/api/shipments/:id/rate-cards', async (tx, b, q, user) => applyRateCardsToJob(tx, q.id, b, user));
GET('/api/shipments/:id/rate-card-preview', async (tx, b, q) => previewRateCardsForJob(tx, q.id));

// ---------------------------------------------------------------- LCL CONSOLIDATION (CO-LOAD)
GET('/api/consolidations', async (tx, b, q) => ({
  consolidations: await listConsolidations(tx, q),
  container_types: CONSOL_TYPES,
  alloc_bases: CONSOL_ALLOC_BASES,
}));
POST('/api/consolidations', async (tx, b, q, user) => createConsolidation(tx, b, user));
GET('/api/consolidations/house-candidates', async (tx, b, q) => ({ candidates: await listLclHouseCandidates(tx, q) }));
GET('/api/consolidations/:id', async (tx, b, q, user) => getConsolidation(tx, q.id, user));
GET('/api/consolidations/:id/profitability', async (tx, b, q, user) => consolidationProfitability(tx, q.id, user));
POST('/api/consolidations/:id/houses', async (tx, b, q, user) => addHouseToConsolidation(tx, q.id, b, user));
POST('/api/consolidations/:id/houses/:shipment_id', async (tx, b, q, user) => updateHouse(tx, q.id, q.shipment_id, b, user));
DELETE('/api/consolidations/:id/houses/:shipment_id', async (tx, b, q, user) => removeHouseFromConsolidation(tx, q.id, q.shipment_id, user));
POST('/api/consolidations/:id/master-job', async (tx, b, q, user) => createMasterJob(tx, q.id, b, user));
POST('/api/consolidations/:id/allocate', async (tx, b, q, user) => allocateCost(tx, q.id, b, user));
POST('/api/consolidations/:id/allocate-from-master', async (tx, b, q, user) => allocateMasterCosts(tx, q.id, b, user));
DELETE('/api/consolidations/:id/allocations/:alloc_id', async (tx, b, q, user) => deleteAllocation(tx, q.id, q.alloc_id, user));
POST('/api/consolidations/:id/post', async (tx, b, q, user) => postAllocations(tx, q.id, b, user));
POST('/api/consolidations/:id/reverse', async (tx, b, q, user) => reverseAllocations(tx, q.id, b, user));
POST('/api/consolidations/:id/close', async (tx, b, q, user) => closeConsolidation(tx, q.id, b, user));
POST('/api/consolidations/:id/cancel', async (tx, b, q, user) => cancelConsolidation(tx, q.id, b, user));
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
      WHERE ($2::int IS NULL OR s.office_id=$2)
      ORDER BY b.id DESC LIMIT $1`, [num(q.limit, 100), num(q.office_id)]
  ),
}));
POST('/api/shipments/:id/charges', async (tx, b, q, user) => addShipmentCharge(tx, q.id, b, user));
POST('/api/shipments/:id/invoice', async (tx, b, q, user) => invoiceShipment(tx, q.id, user, b));
POST('/api/shipments/:id/bookings', async (tx, b, q, user) => createBooking(tx, { ...b, shipment_id: q.id }, user));
POST('/api/shipments/:id/release-do', async (tx, b, q, user) => releaseDo(tx, q.id, user, b));
POST('/api/shipments/:id/events', async (tx, b, q, user) => emitEvent(tx, { ...b, shipment_id: q.id, user }));
POST('/api/events', async (tx, b, q, user) => emitEvent(tx, { ...b, user }));
GET('/api/shipments/:id/costing', async (tx, b, q, user) => {
  const s = await getShipment(tx, q.id);
  if (!s) fail(404, 'shipment not found');
  assertOffice(user, s.office_id, `job ${s.job_no}`);
  return getJobCosting(tx, s.id);
});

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
GET('/api/vouchers/:id', async (tx, b, q, user) => {
  const v = await getVoucher(tx, q.id);
  if (!v) fail(404, 'voucher not found');
  assertOffice(user, v.office_id, `voucher ${v.voucher_no}`);
  return v;
});
POST('/api/vouchers', async (tx, b, q, user) => {
  // Per-office scoping: scoped users book vouchers only in their own office (lines follow the header office).
  const pinned = officeScoped(user) ? { ...b, office_id: Number(user.office_id), lines: (b.lines || []).map((l) => ({ ...l, office_id: Number(user.office_id) })) } : b;
  const draft = await createDraftVoucher(tx, { ...pinned, created_by: user.id }, pinned.lines || []);
  return b.post === true ? postVoucher(tx, draft.id, user) : draft;
});
POST('/api/vouchers/:id/submit', async (tx, b, q, user) => submitVoucher(tx, num(q.id), user, b));
POST('/api/vouchers/:id/approve', async (tx, b, q, user) => {
  const r = await approveVoucher(tx, num(q.id), user, b.approve !== false, b.note);
  await syncAcquisitionPosting(tx, num(q.id));
  return r;
});
POST('/api/vouchers/:id/post', async (tx, b, q, user) => {
  const r = await postVoucher(tx, num(q.id), user);
  await syncAcquisitionPosting(tx, num(q.id));
  return r;
});
POST('/api/vouchers/:id/reverse', async (tx, b, q, user) => reverseVoucher(tx, num(q.id), user, b));
POST('/api/periods/:period/lock', async (tx, b, q, user) => lockPeriod(tx, q.period, user, b.lock !== false));
GET('/api/audit', async (tx, b, q) => ({
  entries: await tx.q(`SELECT a.*, u.username FROM voucher_audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE ($1::bigint IS NULL OR a.voucher_id=$1) AND ($2::text IS NULL OR a.action=$2)
      AND ($4::int IS NULL OR EXISTS (SELECT 1 FROM journal_vouchers jv WHERE jv.id=a.voucher_id AND jv.office_id=$4))
    ORDER BY a.id DESC LIMIT $3`, [num(q.voucher_id), q.action || null, num(q.limit, 200), num(q.office_id)]),
}));

// ---------------------------------------------------------------- SETTLEMENTS
GET('/api/settlements/matrix', async (tx, b, q) => ({
  open_items: await tx.q(`SELECT oi.*, p.name AS partner_name, s.job_no FROM open_items oi
    JOIN partners p ON p.id=oi.partner_id LEFT JOIN shipments s ON s.id=oi.shipment_id
    WHERE oi.status <> 'CLOSED' AND ($1::text IS NULL OR oi.item_type=$1) AND ($2::int IS NULL OR oi.office_id=$2) ORDER BY oi.due_date`, [q.type || null, num(q.office_id)]),
  advances: await tx.q(`SELECT a.*, p.name AS partner_name FROM settlement_advances a JOIN partners p ON p.id=a.partner_id
    WHERE a.status <> 'CLOSED' AND ($1::int IS NULL OR a.office_id=$1) ORDER BY a.id`, [num(q.office_id)]),
  settlements: await tx.q(`SELECT s.*, p.name AS partner_name FROM settlements s LEFT JOIN partners p ON p.id=s.partner_id
    WHERE ($1::int IS NULL OR s.office_id=$1) ORDER BY s.id DESC LIMIT 50`, [num(q.office_id)]),
}));
POST('/api/settlements/preview', async (tx, b, q, user) => previewSettlement(tx, b, user));
POST('/api/settlements', async (tx, b, q, user) => postSettlement(tx, b, user));
POST('/api/settlements/:id/approve', async (tx, b, q, user) => {
  const st = await tx.one('SELECT * FROM settlements WHERE id=$1', [num(q.id)]);
  if (!st) fail(404, 'settlement not found');
  assertOffice(user, st.office_id, `settlement ${st.settlement_no}`);
  const v = await tryApproveParked(tx, st.voucher_id, user);
  if (v.status === 'POSTED') await tx.run(`UPDATE settlements SET status='POSTED', posted_at=now() WHERE id=$1`, [st.id]);
  return { settlement_id: st.id, settlement_no: st.settlement_no, status: v.status === 'POSTED' ? 'POSTED' : st.status, voucher: v.voucher_no };
});
POST('/api/advances/:id/apply', async (tx, b, q, user) => applyAdvance(tx, { ...b, advance_id: num(q.id) }, user));
GET('/api/settlements/:id', async (tx, b, q, user) => {
  const st = await tx.one(`SELECT s.*, p.name AS partner_name, o.code AS office_code FROM settlements s
    LEFT JOIN partners p ON p.id=s.partner_id JOIN offices o ON o.id=s.office_id WHERE s.id=$1`, [num(q.id)]);
  if (!st) fail(404, 'settlement not found');
  assertOffice(user, st.office_id, `settlement ${st.settlement_no}`);
  return { settlement: st, allocations: await tx.q('SELECT * FROM settlement_allocations WHERE settlement_id=$1 ORDER BY id', [st.id]), adjustments: await tx.q('SELECT * FROM settlement_adjustments WHERE settlement_id=$1 ORDER BY id', [st.id]) };
});

// ---------------------------------------------------------------- INTER-OFFICE / SUB-AGENTS
POST('/api/interoffice/charge', async (tx, b, q, user) => interOfficeCharge(tx, b, user));
POST('/api/interoffice/settle', async (tx, b, q, user) => interOfficeSettle(tx, b, user));
GET('/api/interoffice/reconciliation', async (tx, b, q) => interOfficeReconciliation(tx, q));
GET('/api/subagents/:id/soa', async (tx, b, q) => subAgentSoa(tx, q.id, q.as_of || today(), num(q.office_id)));
POST('/api/subagents/:id/netting', async (tx, b, q, user) => netSubAgentSoa(tx, q.id, user, b));
GET('/api/subagents/:id/profit-share', async (tx, b, q, user) => profitShare(tx, num(q.shipment_id), q.id, user));
GET('/api/subagents', async (tx) => ({
  partners: await tx.q(`SELECT * FROM partners WHERE is_dual_role=TRUE ORDER BY code`),
}));

// ---------------------------------------------------------------- LOGISTICS FORMS
POST('/api/logistics/milestones', async (tx, b, q, user) => postLogisticsMilestone(tx, b, user));
POST('/api/logistics/container-operations', async (tx, b, q, user) => postContainerOperation(tx, b, user));
GET('/api/logistics/container-operations', async (tx, b, q) => ({
  operations: await tx.q(
    `SELECT o.*, s.job_no FROM wh_operations o JOIN shipments s ON s.id=o.shipment_id WHERE ($2::int IS NULL OR s.office_id=$2) ORDER BY o.id DESC LIMIT $1`,
    [num(q.limit, 100), num(q.office_id)]
  ),
}));
POST('/api/logistics/documents', async (tx, b, q, user) => updateShippingDocuments(tx, b, user));
POST('/api/logistics/trade-documents', async (tx, b, q, user) => createTradeDocument(tx, b, user));
GET('/api/logistics/trade-documents', async (tx, b, q) => ({
  documents: await listTradeDocuments(tx, num(q.limit, 100), num(q.office_id)),
}));

// ---------------------------------------------------------------- OUTBOUND DOCUMENTS (PDF)
// Generated PDFs (House B/L, Arrival Notice, Delivery Order, Debit/Credit Note) persisted per Job ID.
GET('/api/outbound-documents', async (tx, b, q) => ({
  documents: await listOutboundDocuments(tx, { ...q, office_id: num(q.office_id) }),
  types: Object.entries(OUTBOUND_TYPES).map(([k, v]) => ({ type: k, label: v.label, prefix: v.prefix })),
}));
POST('/api/outbound-documents', async (tx, b, q, user) => generateOutboundDocument(tx, b, user));
GET('/api/outbound-documents/:id', async (tx, b, q, user) => ({ document: await getOutboundDocument(tx, q.id, user) }));
POST('/api/outbound-documents/:id/cancel', async (tx, b, q, user) => cancelOutboundDocument(tx, q.id, user));
// Raw PDF download: same session/RBAC gate as the JSON routes (GET = read, any signed-in role).
app.get('/api/outbound-documents/:id/pdf', async (req, reply) => {
  const sendErr = (status, message) => reply.code(status).send({ error: { message, status } });
  try {
    const id = Number(req.params?.id);
    const d = await db.tx(async (tx) => {
      const user = await resolveUser(tx, req);
      if (!user) { const e = new Error('AUTH_REQUIRED: sign in to access this resource'); e.status = 401; throw e; }
      const perm = permissionFor('GET', '/api/outbound-documents/:id/pdf');
      if (!can(user.role, perm)) { const e = new Error(`FORBIDDEN: role ${user.role} cannot GET /api/outbound-documents/:id/pdf`); e.status = 403; throw e; }
      return getOutboundDocument(tx, id, user, { withPdf: true });
    });
    const buf = Buffer.isBuffer(d.pdf) ? d.pdf : Buffer.from(d.pdf);
    const disposition = String(req.query?.disposition || 'inline').toLowerCase() === 'attachment' ? 'attachment' : 'inline';
    reply.header('Content-Disposition', `${disposition}; filename="${d.filename}"`);
    reply.header('Content-Length', buf.length);
    reply.type('application/pdf');
    return reply.send(buf);
  } catch (e) {
    return sendErr(Number(e.status || 500), e.message || 'pdf download failed');
  }
});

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
GET('/api/containers/branch-summary', async (tx, b, q) => ({ branches: await branchSummary(tx, num(q.office_id)) }));

// ---------------------------------------------------------------- CONTAINER OWNERS / REFUNDS
POST('/api/containers/owners', async (tx, b, q, user) => registerOwner(tx, b, user));
GET('/api/containers/owners', async (tx, b, q) => ({ owners: await listOwners(tx, q) }));
POST('/api/containers/owner-charges', async (tx, b, q, user) => createOwnerCharge(tx, b, user));
GET('/api/containers/owner-charges', async (tx, b, q) => ({ charges: await listOwnerCharges(tx, q) }));
POST('/api/containers/owner-settlements', async (tx, b, q, user) => settleOwnerCharges(tx, b, user));
POST('/api/containers/owner-stock-return', async (tx, b, q, user) => returnToOwnerStock(tx, b, user));
GET('/api/containers/owner-statement', async (tx, b, q) => ownerStatement(tx, q));
GET('/api/containers/owner-statement.csv', async (tx, b, q) => {
  const out = await ownerStatementCsv(tx, q);
  return { filename: out.filename, csv: out.csv };
});
GET('/api/containers/owner-statement.html', async (tx, b, q) => {
  const out = await ownerStatementHtml(tx, q);
  return { filename: out.filename, html: out.html };
});
// File downloads: same session/RBAC gate as the JSON routes (permissionFor -> GET = read, any signed-in role).
app.get('/api/containers/export', async (req, reply) => {
  const sendErr = (status, message) => reply.code(status).send({ error: { message, status } });
  const q = req.query || {};
  const register = String(q.register || '').toLowerCase();
  if (!CONTAINER_REGISTERS.includes(register)) return sendErr(422, `register must be one of ${CONTAINER_REGISTERS.join(', ')}`);
  try {
    const out = await db.tx(async (tx) => {
      const user = await resolveUser(tx, req);
      if (!user) { const e = new Error('AUTH_REQUIRED: sign in to access this resource'); e.status = 401; throw e; }
      const perm = permissionFor('GET', '/api/containers/export');
      if (!can(user.role, perm)) { const e = new Error(`FORBIDDEN: role ${user.role} cannot GET /api/containers/export`); e.status = 403; throw e; }
      return containerRegisterCsv(tx, officeScoped(user) ? { ...q, office_id: Number(user.office_id) } : q);
    });
    reply.header('Content-Disposition', `attachment; filename="${out.filename}"`);
    reply.header('Content-Length', Buffer.byteLength(out.csv, 'utf8'));
    reply.type('text/csv; charset=utf-8');
    return reply.send(out.csv);
  } catch (e) {
    return sendErr(Number(e.status || 500), e.message || 'export failed');
  }
});
app.get('/api/containers/owner-statement/export', async (req, reply) => {
  const sendErr = (status, message) => reply.code(status).send({ error: { message, status } });
  const q = req.query || {};
  const format = String(q.format || 'html').toLowerCase();
  if (!['html', 'csv'].includes(format)) return sendErr(422, 'format must be html or csv');
  try {
    const out = await db.tx(async (tx) => {
      const user = await resolveUser(tx, req);
      if (!user) { const e = new Error('AUTH_REQUIRED: sign in to access this resource'); e.status = 401; throw e; }
      const perm = permissionFor('GET', '/api/containers/owner-statement/export');
      if (!can(user.role, perm)) { const e = new Error(`FORBIDDEN: role ${user.role} cannot GET /api/containers/owner-statement/export`); e.status = 403; throw e; }
      const q2 = officeScoped(user) ? { ...q, office_id: Number(user.office_id) } : q;
      return format === 'csv' ? ownerStatementCsv(tx, q2) : ownerStatementHtml(tx, q2);
    });
    if (format === 'csv') {
      reply.header('Content-Disposition', `attachment; filename="${out.filename}"`);
      reply.header('Content-Length', Buffer.byteLength(out.csv, 'utf8'));
      reply.type('text/csv; charset=utf-8');
      return reply.send(out.csv);
    }
    reply.header('Content-Disposition', `inline; filename="${out.filename}"`);
    reply.type('text/html; charset=utf-8');
    return reply.send(out.html);
  } catch (e) {
    return sendErr(Number(e.status || 500), e.message || 'export failed');
  }
});
POST('/api/containers/lease-accrual', async (tx, b, q, user) => postLeaseAccrual(tx, b, user));
GET('/api/containers/lease-accrual', async (tx, b, q) => previewLeaseAccrual(tx, q));
GET('/api/containers/lease-accrual/report', async (tx, b, q) => leaseAccrualReport(tx, q));
GET('/api/containers/agent-stock', async (tx, b, q) => ({ agents: await agentStockReport(tx, num(q.office_id)) }));
GET('/api/containers/global-stock', async (tx, b, q) => globalStockReport(tx, q));
GET('/api/containers/booking-projection', async (tx, b, q) => bookingProjection(tx, q));
GET('/api/containers/movement-status', async (tx, b, q) => ({ containers: await movementStatusReport(tx, num(q.office_id)) }));
GET('/api/containers/partner-history', async (tx, b, q) => ({ history: await listPartnerHistory(tx, q) }));
GET('/api/containers/owner-containers', async (tx, b, q) => ({ containers: await listOwnerContainers(tx, q) }));
POST('/api/containers/attach', async (tx, b, q, user) => attachContainerToJob(tx, b, user));
POST('/api/containers/backfill', async (tx, b, q, user) => ({ registered: await backfillContainerRegisters(tx, user) }));
POST('/api/containers/journey/start', async (tx, b, q, user) => startContainerJourney(tx, b, user));
GET('/api/containers/journey/:id', async (tx, b, q, user) => containerJourney(tx, q.id, user));

// ---------------------------------------------------------------- ACQUISITION COST POSTING / ONE-WAY DROP-OFF
GET('/api/containers/acquisition-cost', async (tx, b, q) => acquisitionCostRegister(tx, q));
POST('/api/containers/acquisition-cost/preview', async (tx, b, q) => previewAcquisitionCost(tx, b));
POST('/api/containers/acquisition-cost', async (tx, b, q, user) => postContainerAcquisitionCost(tx, b, user));
GET('/api/containers/one-way-dropoff', async (tx, b, q) => oneWayDropOffAlerts(tx, { ...q, flag: false }));
POST('/api/containers/one-way-dropoff', async (tx, b, q) => oneWayDropOffAlerts(tx, { ...q, ...b }));

// ---------------------------------------------------------------- DAMAGE & REPAIR
GET('/api/containers/damage-repairs', async (tx, b, q) => ({ records: await listDamageRepairs(tx, q) }));
POST('/api/containers/damage-repairs', async (tx, b, q, user) => createDamageRepair(tx, b, user));
POST('/api/containers/damage-repairs/:id/post', async (tx, b, q, user) => postDamageRepair(tx, q.id, b, user));
POST('/api/containers/damage-repairs/:id/approve', async (tx, b, q, user) => approveDamageRepair(tx, q.id, b, user));
POST('/api/containers/damage-repairs/:id/reject', async (tx, b, q, user) => rejectDamageRepair(tx, q.id, b, user));
GET('/api/containers/damage-approvals', async (tx, b, q) => ({ pending: await listPendingDamageApprovals(tx, num(q.office_id)), threshold_usd: fmt(await damageApprovalThreshold(tx)) }));
GET('/api/containers/damage-summary', async (tx, b, q) => damageSummaryReport(tx, num(q.office_id)));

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
POST('/api/containers/det-exposure', async (tx, b, q) => freeTimeExposure(tx, { ...q, ...b }));
GET('/api/containers/det-exposure', async (tx, b, q) => freeTimeExposure(tx, q));
POST('/api/containers/det-applications/:id/invoice', async (tx, b, q, user) => invoiceDetentionApplication(tx, q.id, b, user));
POST('/api/containers/det-applications/:id/waive', async (tx, b, q, user) => requestDetentionWaiver(tx, q.id, b, user));
POST('/api/containers/det-applications/:id/waive/approve', async (tx, b, q, user) => approveDetentionWaiver(tx, q.id, b, user));
POST('/api/containers/det-applications/:id/waive/reject', async (tx, b, q, user) => rejectDetentionWaiver(tx, q.id, b, user));
GET('/api/containers/det-waivers', async (tx, b, q) => ({ pending: await listPendingWaivers(tx, num(q.office_id)), audit: await listWaiverAudit(tx, q) }));

// ---------------------------------------------------------------- WMS / FLEET / PAYROLL / ADJUSTMENTS
POST('/api/wms/receipts', async (tx, b, q, user) => wmsReceipt(tx, b, user));
GET('/api/wms/receipts', async (tx, b, q) => ({ receipts: await tx.q(`SELECT r.*, s.job_no FROM wh_receipts r JOIN shipments s ON s.id=r.shipment_id WHERE ($2::int IS NULL OR s.office_id=$2) ORDER BY r.id DESC LIMIT $1`, [num(q.limit, 100), num(q.office_id)]) }));
POST('/api/wms/storage/quote', async (tx, b) => wmsStorageQuote(tx, num(b.receipt_id), b.release_date));
POST('/api/wms/storage/post', async (tx, b, q, user) => wmsPostStorage(tx, num(b.receipt_id), b.release_date, user, b));
POST('/api/demurrage/quote', async (tx, b) => demurrageQuote(tx, b));
POST('/api/fleet/trips', async (tx, b, q, user) => postFleetTrip(tx, b, user));
GET('/api/fleet/trips', async (tx, b, q) => ({ trips: await tx.q('SELECT * FROM fleet_trips WHERE ($1::int IS NULL OR office_id=$1) ORDER BY id DESC LIMIT 100', [num(q.office_id)]) }));
POST('/api/payroll', async (tx, b, q, user) => postPayroll(tx, b, user));
GET('/api/payroll', async (tx, b, q) => ({ runs: await tx.q('SELECT * FROM payroll_runs WHERE ($1::int IS NULL OR office_id=$1) ORDER BY id DESC LIMIT 100', [num(q.office_id)]) }));
POST('/api/credit-notes', async (tx, b, q, user) => postCreditNote(tx, b, user));
POST('/api/fx-revaluation', async (tx, b, q, user) => fxRevaluation(tx, b, user));

// ---------------------------------------------------------------- BANK RECONCILIATION
POST('/api/bank/statements', async (tx, b, q, user) => {
  const office = await tx.one('SELECT * FROM offices WHERE id=$1', [scopeOffice(user) || num(b.office_id) || 1]);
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
GET('/api/bank/statements', async (tx, b, q) => ({ statements: await tx.q('SELECT * FROM bank_statements WHERE ($1::int IS NULL OR office_id=$1) ORDER BY id DESC LIMIT 100', [num(q.office_id)]) }));
GET('/api/bank/statements/:id', async (tx, b, q, user) => {
  const st = await tx.one('SELECT * FROM bank_statements WHERE id=$1', [num(q.id)]);
  if (!st) fail(404, 'bank statement not found');
  assertOffice(user, st.office_id, `bank statement ${st.statement_no}`);
  return { statement: st, lines: await tx.q('SELECT * FROM bank_statement_lines WHERE statement_id=$1 ORDER BY id', [st.id]) };
});
POST('/api/bank/statements/:id/reconcile', async (tx, b, q, user) => autoReconcile(tx, { ...b, statement_id: num(q.id) }, user));
POST('/api/bank/parse', async (tx, b) => parseBankStatement(String(b.text || '')));

// ---------------------------------------------------------------- REPORTS / DASHBOARD
GET('/api/reports/trial-balance', async (tx, b, q) => trialBalance(tx, q));
GET('/api/reports/profit-and-loss', async (tx, b, q) => profitAndLoss(tx, q));
GET('/api/reports/balance-sheet', async (tx, b, q) => balanceSheet(tx, q));
GET('/api/reports/cash-flow', async (tx, b, q) => cashFlow(tx, q));
GET('/api/reports/shipment-profitability', async (tx, b, q) => shipmentProfitability(tx, q));
GET('/api/reports/aging', async (tx, b, q) => arApAging(tx, q));
GET('/api/reports/tax', async (tx, b, q) => taxVatRegister(tx, q));
GET('/api/reports/consolidation', async (tx, b, q, user) => {
  // Group-consolidated financials span every office: ADMIN (or unscoped accounts) only.
  if (officeScoped(user)) fail(403, `OFFICE_SCOPE: consolidated group report is restricted to ADMIN (your booked office is ${user.office_id})`);
  return consolidation(tx, q);
});
GET('/api/anomalies', async (tx, b, q) => ({ anomalies: await anomalies(tx, num(q.office_id)) }));

// ---------------------------------------------------------------- CSV IMPORTS (Phase 5: carrier / agent EDI & imports)
// Dry-run preview (default) and commit (`{ commit: true }`) for tariff slabs, bookings and container lists.
// det-slabs import writes the slab master, so the permission map requires `master` (like POST /api/containers/det-slabs).
GET('/api/imports', async () => ({ kinds: IMPORT_KINDS, headers: IMPORT_HEADERS }));
POST('/api/imports/:kind', async (tx, b, q, user) => runImport(tx, String(q.kind), b, user));
// EDI endpoints registry (manager / admin). The inbound carrier endpoint /api/edi/in/:slug is a raw route (below).
POST('/api/edi/endpoints', async (tx, b, q, user) => createEdiEndpoint(tx, b, user));
GET('/api/edi/endpoints', async (tx, b, q, user) => listEdiEndpoints(tx, q, user));
GET('/api/edi/endpoints/:id', async (tx, b, q, user) => getEdiEndpoint(tx, q.id, user), { pin: false });
POST('/api/edi/endpoints/:id/update', async (tx, b, q, user) => updateEdiEndpoint(tx, q.id, b, user), { pin: false });
POST('/api/edi/endpoints/:id/delete', async (tx, b, q, user) => deleteEdiEndpoint(tx, q.id, user), { pin: false });
GET('/api/edi/messages', async (tx, b, q, user) => listEdiMessages(tx, q, user));
/** Office-level performance dashboard: one row per office (revenue, GP, margin, open AR, jobs, anomalies). */
async function officePerformance(tx, f, user) {
  const own = scopeOffice(user);
  const offices = own != null
    ? await tx.q('SELECT id, code, name, base_currency, city, country FROM offices WHERE id=$1', [own])
    : await tx.q('SELECT id, code, name, base_currency, city, country FROM offices ORDER BY id');
  const rows = [];
  for (const o of offices) {
    const of = { from: f.from, to: f.to, office_id: o.id, currency: o.base_currency || f.currency };
    const [pl, ar, jobs, flags] = await Promise.all([
      profitAndLoss(tx, of), arApAging(tx, { ...of, type: 'AR' }), shipmentProfitability(tx, of), anomalies(tx, o.id),
    ]);
    const rev = Number(pl.totals.revenue || 0), gp = Number(pl.totals.gross_profit || 0);
    rows.push({
      office_id: o.id, office_code: o.code, office_name: o.name, base_currency: o.base_currency, city: o.city, country: o.country,
      revenue: pl.totals.revenue, cogs: pl.totals.cogs, gross_profit: pl.totals.gross_profit, opex: pl.totals.opex, net_profit: pl.totals.net_profit,
      gross_margin_pct: rev ? Number(((gp / rev) * 100).toFixed(2)) : null,
      open_ar: ar.total_usd, shipments_count: (jobs.shipments || []).length,
      shipment_margin_usd: jobs.totals_usd?.margin_usd ?? '0', anomalies: Array.isArray(flags) ? flags.length : 0,
    });
  }
  return { basis: 'USD', from: f.from || '1900-01-01', to: f.to || today(), scope: own != null ? 'office' : 'group', offices: rows };
}
GET('/api/dashboard/offices', async (tx, b, q, user) => officePerformance(tx, { from: q.from, to: q.to }, user));
GET('/api/dashboard', async (tx, b, q, user) => {
  const f = { from: q.from, to: q.to, office_id: num(q.office_id), shipment_id: num(q.shipment_id), currency: q.currency };
  const [tb, pl, bs, ar, ap, profit, flags, perf] = await Promise.all([
    trialBalance(tx, f), profitAndLoss(tx, f), balanceSheet(tx, f),
    arApAging(tx, { ...f, type: 'AR' }), arApAging(tx, { ...f, type: 'AP' }),
    shipmentProfitability(tx, f), anomalies(tx, num(q.office_id)), officePerformance(tx, { from: q.from, to: q.to }, user),
  ]);
  return { trial_balance: tb.totals, profit_and_loss: pl.totals, balance_sheet: bs.totals, ar_aging: ar.buckets, ap_aging: ap.buckets, shipment_profitability: profit.totals_usd, anomalies: flags, offices: perf.offices, office_scope: perf.scope };
});

// ---------------------------------------------------------------- AI LAYER
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
async function receiveFile(req) {
  return new Promise((resolve, reject) => {
    upload.single('file')(req.raw, {}, (err) => (err ? reject(err) : resolve(req.raw.file)));
  });
}
app.post('/api/ai/extract', async (req, reply) => {
  return db.tx(async (tx) => {
    const user = await resolveUser(tx, req);
    if (!user) fail(401, 'AUTH_REQUIRED: sign in to access this resource');
    if (!can(user.role, 'write')) fail(403, `FORBIDDEN: role ${user.role} cannot upload documents`);
    const file = await receiveFile(req);
    if (!file) return reply.code(400).send({ error: { message: 'Upload a file in the "file" field', status: 400 } });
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
GET('/api/ai/documents', async (tx, b, q, user) => ({ documents: await tx.q(`SELECT id, filename, doc_type, status, confidence, created_at FROM ai_documents WHERE ($1::int IS NULL OR created_by=$1) ORDER BY id DESC LIMIT 100`, [officeScoped(user) ? user.id : null]) }));
GET('/api/ai/documents/:id', async (tx, b, q, user) => {
  const document = await tx.one('SELECT * FROM ai_documents WHERE id=$1', [num(q.id)]);
  if (!document) fail(404, 'document not found');
  if (officeScoped(user) && document.created_by !== user.id) fail(403, 'OFFICE_SCOPE: document was uploaded by another user');
  return { document, fields: await tx.q('SELECT * FROM ai_extractions WHERE document_id=$1 ORDER BY id', [document.id]) };
});
POST('/api/ai/draft', async (tx, b, q, user) => copilot(tx, String(b.text || ''), user));
POST('/api/ai/confirm', async (tx, b, q, user) => copilotConfirm(tx, b.draft || b, user));
GET('/api/ai/status', async () => aiStatus(), { public: true });
POST('/api/ai/parse-command', async (tx, b) => {
  const parsed = await parseCommand(String(b.text || ''));
  const partner = parsed.vendor_query ? await findPartnerByQuery(tx, parsed.vendor_query) : null;
  return { ...parsed, partner: partner ? { id: partner.id, code: partner.code, name: partner.name } : null };
});

// Template download (raw CSV): same session/RBAC gate as the JSON routes (GET = read, any signed-in role).
// Registered after the JSON routes so the JSON GET routes minted inside api() are never shadowed.
app.get('/api/imports/:kind/template', async (req, reply) => {
  const sendErr = (status, message) => reply.code(status).send({ error: { message, status } });
  try {
    const kind = String(req.params?.kind || '');
    const csv = await db.tx(async (tx) => {
      const user = await resolveUser(tx, req);
      if (!user) { const e = new Error('AUTH_REQUIRED: sign in to access this resource'); e.status = 401; throw e; }
      const perm = permissionFor('GET', '/api/imports/:kind/template');
      if (!can(user.role, perm)) { const e = new Error(`FORBIDDEN: role ${user.role} cannot GET /api/imports/:kind/template`); e.status = 403; throw e; }
      return importTemplateCsv(kind);
    });
    reply.header('Content-Disposition', `attachment; filename="freightledger-import-${kind}.csv"`);
    reply.header('Content-Length', Buffer.byteLength(csv, 'utf8'));
    reply.type('text/csv; charset=utf-8');
    return reply.send(csv);
  } catch (e) {
    return sendErr(Number(e.status || 500), e.message || 'template download failed');
  }
});

// ---------------------------------------------------------------- EDI INBOUND (raw carrier messages)
// A carrier / overseas agent posts one EDIFACT CODECO or JSON message to /api/edi/in/:slug. The body is the raw
// message text (text/plain, application/edifact or a JSON wrapper { message | content | csv, format?, key? }).
// The endpoint key travels in ?key= or X-EDI-Key; the message is only posted (import commit) when the endpoint is
// active, auto_post is on and the key matches — otherwise it is validated as a preview. No session is used.
app.addContentTypeParser(['text/plain', 'application/edifact', 'text/edifact'], { parseAs: 'string', bodyLimit: 10 * 1024 * 1024 }, (req, body, done) => done(null, body));
app.post('/api/edi/in/:slug', async (req, reply) => {
  const sendErr = (status, message, extra = {}) => reply.code(status).send({ error: { message, status }, ...extra });
  try {
    const slug = String(req.params?.slug || '').toLowerCase();
    const raw = req.body;
    let content = ''; let key = ''; let keyProvided = false; let format = ''; let commit = false;
    if (typeof raw === 'string') content = raw;
    else if (raw && typeof raw === 'object') {
      content = raw.message ?? raw.content ?? raw.csv ?? raw.edifact ?? raw.edi ?? '';
      if (typeof content !== 'string') content = JSON.stringify(content);
      key = raw.key || raw.api_key || ''; keyProvided = !!key;
      format = raw.format || ''; commit = raw.commit === true || raw.post === true || raw.auto_post === true;
    }
    const hdrKey = req.headers['x-edi-key'] || '';
    if (!key && hdrKey) { key = String(hdrKey); keyProvided = true; }
    if (!key && req.query?.key) { key = String(req.query.key); keyProvided = true; }
    if (!format && req.query?.format) format = String(req.query.format);
    if (req.query?.commit === '1' || req.query?.commit === 'true') commit = true;
    // Fastify rejects non-text JSON bodies sent with a text content type (raw EDIFACT text is the common case above).
    const out = await db.tx(async (tx) => receiveEdiMessage(tx, slug, content, { key, keyProvided, format, commit, isolation: true }));
    return reply.code(out.http_status || 200).send(out);
  } catch (e) {
    return sendErr(Number(e.status || 500), e.message || 'EDI message failed');
  }
});
app.get('/api/edi/in/:slug', async (req, reply) => {
  try {
    const slug = String(req.params?.slug || '').toLowerCase();
    const info = await db.tx(async (tx) => {
      const e = await tx.one(`SELECT slug, name, format, auto_post, active, last_call_at, last_status, last_message FROM edi_endpoints WHERE slug=$1`, [slug]);
      if (!e) fail(404, `EDI endpoint "${slug}" not found`);
      return e;
    });
    return info;
  } catch (e) {
    return reply.code(Number(e.status || 500)).send({ error: { message: e.message || 'EDI endpoint lookup failed', status: Number(e.status || 500) } });
  }
});
// Readable sample messages for the EDI import dialog: /api/imports/edi-movements/sample?format=edifact|json
app.get('/api/imports/edi-movements/sample', async (req, reply) => {
  const fmt = String(req.query?.format || 'edifact').toLowerCase();
  return reply.type('text/plain; charset=utf-8').send(ediSample(fmt));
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
