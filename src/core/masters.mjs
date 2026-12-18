// Master data helpers: offices, partners, cost centres, idempotency
import { fail, json } from './db.mjs';

export async function getOffice(tx, idOrCode) {
  const o = await tx.one(`SELECT * FROM offices WHERE id = $1 OR code = $2`, [Number(idOrCode) || -1, String(idOrCode)]);
  if (!o) fail(404, `office ${idOrCode} not found`);
  return o;
}
export async function getPartner(tx, idOrCode) {
  const p = await tx.one(`SELECT * FROM partners WHERE id = $1 OR code = $2`, [Number(idOrCode) || -1, String(idOrCode)]);
  if (!p) fail(404, `partner ${idOrCode} not found`);
  return p;
}
export async function getShipment(tx, idOrJob) {
  const s = await tx.one(`SELECT * FROM shipments WHERE id = $1 OR job_no = $2`, [Number(idOrJob) || -1, String(idOrJob)]);
  if (!s) fail(404, `shipment ${idOrJob} not found`);
  return s;
}
export async function getUser(tx, idOrUsername) {
  const u = await tx.one(`SELECT * FROM users WHERE id = $1 OR username = $2`, [Number(idOrUsername) || -1, String(idOrUsername)]);
  if (!u) fail(404, `user ${idOrUsername} not found`);
  return u;
}

/** Idempotency registry: returns cached response if key already used in same scope. */
export async function idempotent(tx, key, scope, fn) {
  if (!key) return fn();
  const k = `${scope}:${key}`;
  const existing = await tx.one(`SELECT response FROM idempotency_keys WHERE key = $1`, [k]);
  if (existing) return { ...(typeof existing.response === 'string' ? JSON.parse(existing.response) : existing.response), idempotent_replay: true };
  const res = await fn();
  await tx.run(`INSERT INTO idempotency_keys(key, scope, response) VALUES ($1,$2,$3) ON CONFLICT (key) DO NOTHING`, [k, scope, json(res)]);
  return res;
}
