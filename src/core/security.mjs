// Production authentication & RBAC: scrypt password hashes, hashed opaque session tokens,
// login lockout, first-run bootstrap, per-route permission enforcement.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { fail } from './db.mjs';

const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, KEY_LEN = 32;
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 12);
const MAX_FAILS = Number(process.env.LOGIN_MAX_FAILS || 5);
const LOCK_MINUTES = Number(process.env.LOGIN_LOCK_MINUTES || 15);

/** Seeded roles created by seed.mjs (no passwords are stored in source). */
export const SEED_ROLES = { admin: 'ADMIN', manager: 'MANAGER', accountant: 'ACCOUNTANT', operator: 'OPERATOR', 'rot.manager': 'MANAGER' };
export const SEED_USERS = Object.fromEntries(Object.keys(SEED_ROLES).map((u) => [u, { role: SEED_ROLES[u] }]));

/** Random initial password: 14 chars, guarantees upper/lower/digit/symbol (meets the change-password policy). */
export function randomInitialPassword() {
  const pick = (set) => set[randomBytes(1)[0] % set.length];
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ', lower = 'abcdefghijkmnopqrstuvwxyz', digits = '23456789', sym = '!@#%^*-_+=?';
  const base = [pick(upper), pick(lower), pick(digits), pick(sym)];
  while (base.length < 14) base.push(pick(upper + lower + digits + sym));
  for (let i = base.length - 1; i > 0; i--) { const j = randomBytes(1)[0] % (i + 1); [base[i], base[j]] = [base[j], base[i]]; }
  return base.join('');
}

export function scryptHash(password, saltHex = randomBytes(16).toString('hex')) {
  const derived = scryptSync(String(password), Buffer.from(saltHex, 'hex'), KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${saltHex}$${derived.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const expected = Buffer.from(parts[2], 'hex');
    const actual = scryptSync(String(password), Buffer.from(parts[1], 'hex'), expected.length, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');

/**
 * Create initial password hashes for seeded users that have none yet (idempotent; never overwrites an existing hash).
 * Passwords are NOT hard-coded in source:
 *  - ADMIN_INITIAL_PASSWORD env (>=10 chars, letters+digits) sets the `admin` password.
 *  - every other seeded user gets a random password returned in `generated` so the server can print it ONCE at boot.
 *  - DEV_DEMO_PASSWORDS=1 (local dev / automated tests only) uses the old published demo passwords.
 * Returns { generated: [{username, password}], usedAdminEnv: boolean }.
 */
export async function ensureSeedCredentials(tx, opts = {}) {
  const env = opts.env || process.env;
  const devPasswords = env.DEV_DEMO_PASSWORDS === '1';
  const adminPw = env.ADMIN_INITIAL_PASSWORD || '';
  if (adminPw && String(adminPw).length < 10) fail(422, 'ADMIN_INITIAL_PASSWORD must be at least 10 characters');
  const generated = [];
  let usedAdminEnv = false;
  for (const [username, spec] of Object.entries(SEED_USERS)) {
    const existing = await tx.one(`SELECT id, password_hash FROM users WHERE username=$1`, [username]);
    if (!existing || existing.password_hash) continue;
    let pw;
    if (username === 'admin' && adminPw) { pw = String(adminPw); usedAdminEnv = true; }
    else if (devPasswords) { pw = DEMO_DEV_PASSWORDS[username]; }
    else { pw = randomInitialPassword(); generated.push({ username, password: pw }); }
    await tx.run(`UPDATE users SET password_hash=$2, must_change_password=TRUE WHERE id=$1`, [existing.id, scryptHash(pw)]);
  }
  return { generated, usedAdminEnv };
}
const DEMO_DEV_PASSWORDS = { admin: 'Admin@2026!', manager: 'Manager@2026!', accountant: 'Accountant@2026!', operator: 'Operator@2026!', 'rot.manager': 'RotManager@2026!' };

/** True while no successful sign-in was ever recorded (fresh deployment: nobody has claimed the system yet).
 *  Setup/unlock audit rows (claim_admin / admin_initial_env) do not count as sign-ins. */
export async function isFirstRun(tx) {
  const successLogins = Number(await tx.val(`SELECT COUNT(*)::int FROM auth_login_log WHERE success=TRUE AND COALESCE(user_agent,'') NOT IN ('claim_admin','admin_initial_env')`));
  return successLogins === 0;
}

/** Admin reset-password generator (used by the user management UI/API). */
export function generatePassword() { return randomInitialPassword(); }

/** Password policy for user-chosen passwords (self-service and admin reset). */
export function passwordPolicyError(pw) {
  if (String(pw || '').length < 10) return 'Password must be at least 10 characters';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Password must contain letters and digits';
  return null;
}

/**
 * First-run admin claim: lets the operator set the admin password from the sign-in screen while the `admin` account
 * still uses an initial password (must_change_password=TRUE). It works even after someone signed in with a one-time
 * password but never completed the forced password change (e.g. the log line with the one-time password was lost).
 * It stops working the moment an admin password is actually set (or the admin is deactivated). The idempotent
 * claim gets its own audit row (claim_admin) so isFirstRun() stays "no real sign-in yet" until someone really logs in.
 */
export async function claimAdmin(tx, newPassword) {
  const pol = passwordPolicyError(newPassword);
  if (pol) fail(422, pol);
  const adm = await tx.one(`SELECT id, must_change_password, active FROM users WHERE username='admin'`);
  if (!adm || !adm.active) fail(409, 'ADMIN_UNAVAILABLE: the admin account is not active');
  if (!adm.must_change_password) fail(409, 'ADMIN_ALREADY_SET: the admin password was already set - ask an admin to reset it');
  await tx.run(`UPDATE users SET password_hash=$2, must_change_password=FALSE, failed_login_count=0, locked_until=NULL WHERE id=$1`, [adm.id, scryptHash(newPassword)]);
  await revokeUserSessions(tx, adm.id);
  await tx.run(`INSERT INTO auth_login_log(username, user_id, success, ip, user_agent) VALUES ('admin',$1,TRUE,'setup','claim_admin')`, [adm.id]);
  return { ok: true, claimed: true, admin_unlocked: true };
}

/** Is the first-run admin claim available right now? */
export async function adminClaimable(tx) {
  const adm = await tx.one(`SELECT must_change_password, active FROM users WHERE username='admin'`);
  return !!(adm && adm.active && adm.must_change_password);
}

/** Number of active users still using an initial/demo password. */
export async function defaultCredentialCount(tx) {
  return Number(await tx.val(`SELECT COUNT(*)::int FROM users WHERE active=TRUE AND must_change_password=TRUE`));
}

export async function createSession(tx, user) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
  await tx.run(`INSERT INTO auth_sessions(token_hash, user_id, expires_at) VALUES ($1,$2,$3)`, [hashToken(token), user.id, expiresAt]);
  return { token, expires_at: expiresAt };
}

export async function revokeSession(tx, token) {
  if (!token) return 0;
  return Number(await tx.run(`UPDATE auth_sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL`, [hashToken(token)]));
}

export async function revokeUserSessions(tx, userId) {
  return Number(await tx.run(`UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL`, [userId]));
}

/** Resolve a session token to an active user. Returns null when invalid / expired / revoked / locked. */
export async function sessionUser(tx, token) {
  if (!token) return null;
  const row = await tx.one(
    `SELECT s.id AS session_id, s.expires_at, u.id, u.username, u.full_name, u.role, u.office_id, u.active, u.must_change_password
       FROM auth_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.active=TRUE`,
    [hashToken(token)]
  );
  return row || null;
}

export async function listSessions(tx, user) {
  const isAdmin = user?.role === 'ADMIN';
  return tx.q(
    `SELECT s.id, s.user_id, u.username, s.created_at, s.expires_at, s.revoked_at,
            (s.expires_at > now() AND s.revoked_at IS NULL) AS active
       FROM auth_sessions s JOIN users u ON u.id=s.user_id
      WHERE ($1::boolean OR s.user_id=$2) ORDER BY s.id DESC LIMIT 100`,
    [isAdmin, user?.id || -1]
  );
}

/** Pure password check: never throws for a wrong password, so the caller can commit the failure counter
 *  (failed_login_count / locked_until) and login log inside its own transaction, then answer 401/423 itself. */
export async function checkLogin(tx, username, password) {
  const u = await tx.one(`SELECT * FROM users WHERE username=$1`, [String(username || '').trim()]);
  // Always run a hash comparison to keep timing uniform for unknown users.
  const ok = verifyPassword(String(password || ''), u?.password_hash || scryptHash('invalid-placeholder'));
  if (!u || !u.active || !u.password_hash || !ok) {
    if (u && u.locked_until && new Date(u.locked_until).getTime() > Date.now()) {
      return { ok: false, status: 423, message: `Account locked until ${u.locked_until}. Too many failed attempts.` };
    }
    if (u) {
      const fails = Number(u.failed_login_count || 0) + 1;
      const lockUntil = fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60000).toISOString() : (u.locked_until || null);
      await tx.run(`UPDATE users SET failed_login_count=$2, locked_until=$3 WHERE id=$1`, [u.id, fails, lockUntil]);
      if (fails >= MAX_FAILS) return { ok: false, status: 423, message: `Account locked for ${LOCK_MINUTES} minutes after ${MAX_FAILS} failed attempts` };
    }
    return { ok: false, status: 401, message: 'Invalid username or password' };
  }
  if (u.locked_until && new Date(u.locked_until).getTime() > Date.now()) {
    // Still locked, BUT the correct password is known: if it matches the deployed ADMIN_INITIAL_PASSWORD and the admin
    // has not set a personal password yet, clear the lockout instead of locking the operator out of first-run setup.
    const adminEnvPw = String(process.env.ADMIN_INITIAL_PASSWORD || '');
    if (u.username === 'admin' && u.must_change_password && adminEnvPw.length >= 10 && verifyPassword(String(password || ''), scryptHash(adminEnvPw))) {
      await tx.run(`UPDATE users SET failed_login_count=0, locked_until=NULL, last_login_at=now() WHERE id=$1`, [u.id]);
      await tx.run(`INSERT INTO auth_login_log(username, user_id, success, ip, user_agent) VALUES ('admin',$1,TRUE,'unlock','admin_initial_env')`, [u.id]);
    } else {
      return { ok: false, status: 423, message: `Account locked until ${u.locked_until}. Too many failed attempts.` };
    }
  }
  await tx.run(`UPDATE users SET failed_login_count=0, locked_until=NULL, last_login_at=now() WHERE id=$1`, [u.id]);
  const session = await createSession(tx, u);
  return {
    ok: true,
    token: session.token, expires_at: session.expires_at,
    user: { id: u.id, username: u.username, full_name: u.full_name, role: u.role, office_id: u.office_id, must_change_password: !!u.must_change_password },
  };
}

/** Throwing variant for direct callers: verifies credentials and returns the session, or throws 401/423. */
export async function login(tx, username, password) {
  const r = await checkLogin(tx, username, password);
  if (!r.ok) fail(r.status, r.message);
  return r;
}

export async function changePassword(tx, userId, currentPassword, newPassword) {
  const u = await tx.one(`SELECT * FROM users WHERE id=$1`, [userId]);
  if (!u) fail(404, 'user not found');
  if (!verifyPassword(String(currentPassword || ''), u.password_hash)) fail(403, 'Current password is incorrect');
  const pol = passwordPolicyError(newPassword);
  if (pol) fail(422, pol.replace(/^Password/, 'New password'));
  await tx.run(`UPDATE users SET password_hash=$2, must_change_password=FALSE, failed_login_count=0, locked_until=NULL WHERE id=$1`, [u.id, scryptHash(newPassword)]);
  await tx.run(`UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL AND id <> (SELECT id FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1)`, [u.id]);
  return { ok: true };
}

// ---------------------------------------------------------------- RBAC
/** Permission map. ADMIN has everything (enforced in can()). */
const WRITE = ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR'];
const APPROVE = ['ADMIN', 'MANAGER'];
const GL_WRITE = ['ADMIN', 'MANAGER', 'ACCOUNTANT'];
const MASTER = ['ADMIN', 'MANAGER'];

export function permissionFor(method, path) {
  const m = String(method || 'GET').toUpperCase();
  const p = String(path || '').split('?')[0];
  // Admin-only surfaces are restricted for reads too (the user directory, login audit log).
  if (/^\/api\/auth\/(users|login-log)(\/|$)/.test(p)) return 'users.manage';
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'read';
  if (/^\/api\/consolidations\/[^/]+\/(post|reverse|close|cancel)$/.test(p)) return 'gl.write';
  if (/^\/(api\/)?(auth\/)?sessions\/\d+\/(revoke|delete)$/.test(p)) return 'session.revoke';
  if (p === '/api/auth/change-password') return 'self';
  if (p === '/api/auth/users' || p.startsWith('/api/auth/users/')) return 'users.manage';
  if (p === '/api/auth/sessions/revoke' || p === '/api/auth/revoke-all') return 'users.manage';
  if (/\/(approve|reject|post|reverse)(\/|$)/.test(p) || /^\/api\/periods\/.+\/lock$/.test(p)) return 'approve';
  if (/^\/api\/(vouchers|settlements|interoffice|advances|bank|fx-revaluation|credit-notes|payroll|wms\/storage\/post|periods|interoffice\/recon|containers\/acquisition-cost)/.test(p)) return 'gl.write';
  if (/\/api\/(ai\/confirm|containers\/owner-settlements|containers\/lease-accrual|containers\/det-applications\/.+\/invoice|containers\/backfill)/.test(p)) return 'approve';
  if (/^\/api\/(auth\/users|containers\/det-slabs|containers\/depots|imports\/det-slabs)/.test(p)) return 'master';
  if (/^\/api\/(quotes|shipments|bookings|events|settlements|interoffice|subagents|logistics|containers|containers\/owner|containers\/attach|containers\/journey|containers\/damage|containers\/det|wms|fleet|payroll|credit-notes|fx-revaluation|bank|ai\/(draft|confirm)|periods)/.test(p)) return 'write';
  return 'write';
}

const PERMS = {
  self: ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR', 'VIEWER'],
  read: ['ADMIN', 'MANAGER', 'ACCOUNTANT', 'OPERATOR', 'VIEWER'],
  write: WRITE,
  'gl.write': GL_WRITE,
  approve: APPROVE,
  master: MASTER,
  'users.manage': ['ADMIN'],
  'session.revoke': ['ADMIN', 'MANAGER'],
};

export function can(role, permission) {
  if (!role) return false;
  if (role === 'ADMIN') return true;
  return (PERMS[permission] || []).includes(role);
}

export function requirePermission(role, permission) {
  if (!can(role, permission)) fail(403, `FORBIDDEN: role ${role || 'anonymous'} lacks permission "${permission}"`);
}

/** Override / maker-checker helper: only MANAGER or ADMIN. */
export const isApprover = (user) => ['ADMIN', 'MANAGER'].includes(user?.role);
