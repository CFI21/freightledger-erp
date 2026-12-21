// Carrier / agent EDI endpoints: the registry a carrier or overseas agent posts container-movement messages to.
//   - an endpoint is a slug URL (POST /api/edi/in/:slug) with a format, a carrier (partner), the receiving office,
//     an API key and an auto_post switch;
//   - every inbound call runs the same `edi-movements` importer (preview unless auto_post AND the key matches),
//     writes one edi_messages row with the outcome and updates the endpoint's last_call_* columns.
import crypto from 'node:crypto';
import { fail, json } from '../core/db.mjs';
import { audit } from '../core/gl.mjs';
import { assertOffice } from '../core/scope.mjs';
import { runImport, detectEdiFormat } from './imports.mjs';
import { getPartner, getOffice } from '../core/masters.mjs';

const FORMATS = ['auto', 'edifact', 'json'];
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

const hashKey = (s) => crypto.createHash('sha256').update(String(s ?? ''), 'utf8').digest();
/** Constant-time comparison of two secrets (hash both to equal-length buffers first). */
export function keyMatches(given, expected) {
  if (!expected || !given) return false;
  const a = hashKey(given); const b = hashKey(expected);
  return crypto.timingSafeEqual(a, b);
}

function newApiKey() {
  return `edi_${crypto.randomBytes(18).toString('base64url')}`;
}

function endpointView(e) {
  if (!e) return null;
  const { api_key, ...rest } = e;
  return { ...rest, has_key: !!api_key };
}

async function getEndpointRow(tx, idOrSlug) {
  const e = await tx.one(`SELECT * FROM edi_endpoints WHERE id = $1 OR slug = $2`, [Number(idOrSlug) || -1, String(idOrSlug || '')]);
  if (!e) fail(404, `EDI endpoint "${idOrSlug}" not found`);
  return e;
}

/** Endpoints with carrier / office names, message counts and last call. Scoped users see their office's endpoints. */
export async function listEdiEndpoints(tx, q = {}, user) {
  if (!['MANAGER', 'ADMIN'].includes(String(user?.role || '').toUpperCase())) fail(403, 'EDI endpoints are managed by managers / admins');
  const scoped = String(user.role) !== 'ADMIN' && user.office_id != null;
  const rows = await tx.q(
    `SELECT e.id, e.slug, e.name, e.format, e.carrier_id, e.office_id, e.auto_post, e.has_key, e.active, e.notes,
            e.last_call_at, e.last_status, e.last_message, e.created_at, e.updated_at,
            p.code AS carrier_code, p.name AS carrier_name, o.code AS office_code, o.name AS office_name,
            (SELECT COUNT(*)::int FROM edi_messages m WHERE m.endpoint_id = e.id) AS message_count,
            (SELECT COUNT(*)::int FROM edi_messages m WHERE m.endpoint_id = e.id AND m.status = 'PROCESSED') AS processed_count,
            (SELECT COUNT(*)::int FROM edi_messages m WHERE m.endpoint_id = e.id AND m.status IN ('ERROR','REJECTED','PARTIAL')) AS error_count
       FROM (SELECT *, (api_key IS NOT NULL AND api_key <> '') AS has_key FROM edi_endpoints) e
       LEFT JOIN partners p ON p.id = e.carrier_id
       LEFT JOIN offices o ON o.id = e.office_id
      WHERE ($1::boolean = FALSE OR e.office_id = $2)
      ORDER BY e.slug`,
    [scoped, scoped ? Number(user.office_id) : -1]
  );
  return { endpoints: rows };
}

/** One endpoint with its most recent messages. */
export async function getEdiEndpoint(tx, idOrSlug, user) {
  if (!['MANAGER', 'ADMIN'].includes(String(user?.role || '').toUpperCase())) fail(403, 'EDI endpoints are managed by managers / admins');
  const e = await getEndpointRow(tx, idOrSlug);
  assertOffice(user, e.office_id, `EDI endpoint ${e.slug}`);
  const [view] = await tx.q(
    `SELECT e.id, e.slug, e.name, e.format, e.carrier_id, e.office_id, e.auto_post, e.has_key, e.active, e.notes,
            e.last_call_at, e.last_status, e.last_message, e.created_at, e.updated_at,
            p.code AS carrier_code, p.name AS carrier_name, o.code AS office_code, o.name AS office_name
       FROM (SELECT *, (api_key IS NOT NULL AND api_key <> '') AS has_key FROM edi_endpoints) e
       LEFT JOIN partners p ON p.id = e.carrier_id LEFT JOIN offices o ON o.id = e.office_id WHERE e.id = $1`, [e.id]);
  const messages = await listEdiMessages(tx, { endpoint_id: e.id, limit: qLimit(20) }, user);
  return { endpoint: view, messages: messages.messages };
}
const qLimit = (n) => Math.min(200, Math.max(1, Number(n) || 20));

async function validateEndpointInput(tx, p, existing) {
  const name = String(p.name ?? existing?.name ?? '').trim();
  if (!name) fail(422, 'name is required');
  let slug = String(p.slug ?? existing?.slug ?? '').trim().toLowerCase();
  if (!slug) slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!SLUG_RE.test(slug)) fail(422, 'slug must be 2-48 characters: lowercase letters, digits and dashes');
  const dup = await tx.one(`SELECT id FROM edi_endpoints WHERE slug = $1 AND id <> $2`, [slug, existing?.id || -1]);
  if (dup) fail(409, `EDI endpoint slug "${slug}" is already in use`);
  const format = String(p.format ?? existing?.format ?? 'auto').toLowerCase();
  if (!FORMATS.includes(format)) fail(422, 'format must be auto, edifact or json');
  let carrierId = p.carrier_id !== undefined ? (p.carrier_id === '' || p.carrier_id == null ? null : Number(p.carrier_id)) : (existing?.carrier_id ?? null);
  if (p.carrier_code !== undefined && p.carrier_code !== '') {
    const c = await tx.one(`SELECT id FROM partners WHERE UPPER(code) = UPPER($1)`, [String(p.carrier_code).trim()]);
    if (!c) fail(422, `carrier "${p.carrier_code}" not found`);
    carrierId = c.id;
  }
  if (carrierId != null) { const c = await getPartner(tx, carrierId); carrierId = c.id; }
  let officeId = p.office_id !== undefined ? (p.office_id === '' || p.office_id == null ? null : Number(p.office_id)) : (existing?.office_id ?? null);
  if (officeId != null) { const o = await getOffice(tx, officeId); officeId = o.id; }
  const autoPost = p.auto_post === undefined ? (existing ? !!existing.auto_post : true) : !!(p.auto_post === true || p.auto_post === 'true' || p.auto_post === 1);
  const active = p.active === undefined ? (existing ? !!existing.active : true) : !!(p.active === true || p.active === 'true' || p.active === 1);
  const notes = p.notes !== undefined ? (String(p.notes || '').trim() || null) : (existing?.notes ?? null);
  // key: explicit api_key rotates it; rotate_key generates a fresh one; clear_key removes it
  let apiKey = existing?.api_key ?? null;
  if (p.clear_key) apiKey = null;
  else if (p.api_key !== undefined && p.api_key !== null && String(p.api_key) !== '') {
    apiKey = String(p.api_key).trim();
    if (apiKey.length < 8) fail(422, 'api_key must be at least 8 characters');
  } else if (p.rotate_key || (!existing && p.with_key !== false)) apiKey = newApiKey();
  return { slug, name, format, carrier_id: carrierId, office_id: officeId, auto_post: autoPost, active, notes, api_key: apiKey };
}

/** Create an EDI endpoint. Returns the endpoint plus the plain API key once (only the owner of the key sees it here). */
export async function createEdiEndpoint(tx, p, user) {
  if (!['MANAGER', 'ADMIN'].includes(String(user?.role || '').toUpperCase())) fail(403, 'EDI endpoints are managed by managers / admins');
  const v = await validateEndpointInput(tx, p, null);
  // the receiving office defaults to the user's office (HQ for an admin); a manager is always pinned to their office
  if (user.office_id != null && v.office_id == null) v.office_id = Number(user.office_id);
  if (v.office_id != null) assertOffice(user, v.office_id, 'EDI endpoint');
  const e = await tx.one(
    `INSERT INTO edi_endpoints(slug, name, format, carrier_id, office_id, auto_post, api_key, active, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [v.slug, v.name, v.format, v.carrier_id, v.office_id, v.auto_post, v.api_key, v.active, v.notes, user?.id || null]
  );
  await audit(tx, null, 'EDI_ENDPOINT_CREATE', user?.id, null, { id: e.id, slug: e.slug }, `EDI endpoint ${e.slug} created`);
  const view = endpointView(e);
  return { endpoint: view, api_key: v.api_key && !p.api_key ? v.api_key : undefined };
}

/** Update an EDI endpoint (any subset of fields). */
export async function updateEdiEndpoint(tx, idOrSlug, p, user) {
  if (!['MANAGER', 'ADMIN'].includes(String(user?.role || '').toUpperCase())) fail(403, 'EDI endpoints are managed by managers / admins');
  const ex = await getEndpointRow(tx, idOrSlug);
  assertOffice(user, ex.office_id, `EDI endpoint ${ex.slug}`);
  const v = await validateEndpointInput(tx, p, ex);
  if (v.office_id != null) assertOffice(user, v.office_id, 'EDI endpoint');
  const e = await tx.one(
    `UPDATE edi_endpoints SET slug=$2, name=$3, format=$4, carrier_id=$5, office_id=$6, auto_post=$7, api_key=$8, active=$9, notes=$10, updated_at=now() WHERE id=$1 RETURNING *`,
    [ex.id, v.slug, v.name, v.format, v.carrier_id, v.office_id, v.auto_post, v.api_key, v.active, v.notes]
  );
  await audit(tx, null, 'EDI_ENDPOINT_UPDATE', user?.id, null, { id: e.id, slug: e.slug }, `EDI endpoint ${e.slug} updated`);
  const view = endpointView(e);
  return { endpoint: view, api_key: v.api_key && !p.api_key && p.rotate_key ? v.api_key : undefined };
}

export async function deleteEdiEndpoint(tx, idOrSlug, user) {
  if (!['MANAGER', 'ADMIN'].includes(String(user?.role || '').toUpperCase())) fail(403, 'EDI endpoints are managed by managers / admins');
  const ex = await getEndpointRow(tx, idOrSlug);
  assertOffice(user, ex.office_id, `EDI endpoint ${ex.slug}`);
  await tx.run(`DELETE FROM edi_endpoints WHERE id=$1`, [ex.id]);
  await audit(tx, null, 'EDI_ENDPOINT_DELETE', user?.id, null, { id: ex.id, slug: ex.slug }, `EDI endpoint ${ex.slug} deleted`);
  return { deleted: true, slug: ex.slug };
}

/** Message log (newest first), optional endpoint_id / status / limit filters. */
export async function listEdiMessages(tx, q = {}, user) {
  if (!['MANAGER', 'ADMIN', 'OPERATOR', 'SALES'].includes(String(user?.role || '').toUpperCase())) fail(403, 'not allowed');
  const scoped = String(user?.role || '') !== 'ADMIN' && user?.office_id != null;
  const limit = qLimit(q.limit || 50);
  const rows = await tx.q(
    `SELECT m.id, m.endpoint_id, m.direction, m.format, m.message_ref, m.carrier, m.vessel, m.voyage, m.kind, m.status,
            m.dry_run, m.http_status, m.summary, m.bytes, m.created_at, m.result_json, e.slug AS endpoint_slug, e.office_id
       FROM edi_messages m LEFT JOIN edi_endpoints e ON e.id = m.endpoint_id
      WHERE ($1::int IS NULL OR m.endpoint_id = $1)
        AND ($2::text IS NULL OR m.status = $2)
        AND ($3::boolean = FALSE OR e.office_id = $4)
      ORDER BY m.id DESC LIMIT $5`,
    [q.endpoint_id ? Number(q.endpoint_id) : null, q.status ? String(q.status).toUpperCase() : null, scoped, scoped ? Number(user.office_id) : -1, limit]
  );
  return { messages: rows };
}

/** Public inbound call: POST /api/edi/in/:slug with the raw message text (EDIFACT or JSON) and the endpoint key.
 * Always parses + validates; posts only when the endpoint is active, auto_post is on and the key matches. */
export async function receiveEdiMessage(tx, slug, rawText, opts = {}) {
  const e = await tx.one(`SELECT * FROM edi_endpoints WHERE slug = $1`, [String(slug || '').toLowerCase()]);
  if (!e) fail(404, `EDI endpoint "${slug}" not found`);
  if (!e.active) fail(403, 'EDI endpoint is disabled');
  const content = String(rawText ?? '');
  if (!content.trim()) fail(422, 'message body is empty — post the raw EDIFACT CODECO or JSON message');
  const by = opts.keyProvided ? (keyMatches(opts.key, e.api_key) ? 'key' : 'bad_key') : 'none';
  const keyOk = by === 'key';
  const wantsCommit = opts.commit === true;
  // Commit needs auto_post AND a valid key. An explicit commit request without the key is a 403 (nothing is posted).
  if (wantsCommit && !keyOk) {
    const msg = opts.keyProvided ? 'EDI key does not match this endpoint' : 'an endpoint key is required to post messages (?key= or X-EDI-Key)';
    await tx.run(`UPDATE edi_endpoints SET last_call_at=now(), last_status='REJECTED', last_message=$2, updated_at=now() WHERE id=$1`, [e.id, msg]);
    fail(opts.keyProvided ? 403 : 401, msg);
  }
  const commit = wantsCommit && e.auto_post === true;
  const formatWanted = opts.format && FORMATS.includes(String(opts.format).toLowerCase()) ? String(opts.format).toLowerCase() : e.format;
  let res = null; let errMsg = null; let httpStatus = 200;
  const detached = opts.isolation === true; // run on a savepoint so a failing message never poisons the caller's transaction
  try {
    const run = () => runImport(tx, 'edi-movements', { content, format: formatWanted, filename: `edi-${e.slug}`, commit, endpoint_id: e.id, source: 'endpoint' }, null);
    res = detached ? await tx.atomic(run) : await run();
    httpStatus = res.ok ? 200 : (res.rows?.length ? 200 : 422);
  } catch (err) {
    errMsg = String(err.message || err); httpStatus = Number(err.status) || 422;
    res = { ok: false, error: errMsg };
  }
  const status = errMsg ? 'ERROR' : commit ? (res.message_status || (res.ok ? 'PROCESSED' : 'ERROR')) : 'PREVIEWED';
  const first = res.rows?.[0];
  await tx.run(
    `INSERT INTO edi_messages(endpoint_id, direction, format, message_ref, carrier, vessel, voyage, kind, status, dry_run, http_status, summary, result_json, raw, bytes, created_by)
     VALUES ($1,'IN',$2,$3,$4,$5,$6,'CODECO',$7,$8,$9,$10,$11::jsonb,$12,$13,NULL)`,
    [e.id, String(formatWanted || 'auto'), first?.data?.message_ref || null, first?.data?.carrier || null, first?.data?.vessel || null, first?.data?.voyage || null, status, commit ? false : true, httpStatus, res.summary || errMsg || null, json(res.rows ? { rows: res.rows, summary: res.summary } : { error: errMsg }), content.slice(0, 200000), Buffer.byteLength(content, 'utf8')]
  );
  await tx.run(`UPDATE edi_endpoints SET last_call_at=now(), last_status=$2, last_message=$3, updated_at=now() WHERE id=$1`, [e.id, status, (res.summary || errMsg || '').slice(0, 500)]);
  return { ok: !!res.ok, posted: commit && !!res.ok, status, http_status: httpStatus, endpoint: e.slug, summary: res.summary || null, error: errMsg || undefined, rows: res.rows || [], summary_meta: res.summary_meta, message_status: res.message_status, format: res.format || res.summary_meta?.format || detectEdiFormat(content) };
}
