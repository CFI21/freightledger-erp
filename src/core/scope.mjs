// Phase 5: per-office data scoping helpers.
// ADMIN sees everything. Any other role with an office_id is locked to that office:
//   - list/read routes get q.office_id forced to the user's office (api() wrapper)
//   - detail/mutation routes call assertOffice(user, target.office_id, what) -> 403 OFFICE_SCOPE
//   - create payloads are pinned to the user's office (pinOffice)
// Roles without an office_id (legacy/unscoped service calls) are treated as unscoped so service-level tests
// and background tasks keep working unchanged.
import { fail } from './db.mjs';

export const isAdmin = (user) => user?.role === 'ADMIN';
export const officeScoped = (user) => Boolean(user && user.role !== 'ADMIN' && user.office_id != null);
/** The office id a user is locked to, or null when the user may see every office. */
export const scopeOffice = (user) => (officeScoped(user) ? Number(user.office_id) : null);

/** Throw 403 OFFICE_SCOPE when a scoped user targets a record that belongs to another office. */
export function assertOffice(user, targetOfficeId, what = 'record') {
  if (!officeScoped(user)) return;
  const tid = targetOfficeId == null ? null : Number(targetOfficeId);
  if (tid !== Number(user.office_id)) fail(403, `OFFICE_SCOPE: ${what} belongs to another office`);
}

/** Pin a create payload's office to the user's office for scoped users (returns a shallow copy). */
export function pinOffice(user, payload, field = 'office_id') {
  if (!officeScoped(user)) return payload;
  return { ...payload, [field]: Number(user.office_id) };
}

/** Combined query object from URL query + params as the api() wrapper hands it to handlers. */
export function scopedQuery(user, req) {
  const q = { ...(req?.query || {}), ...(req?.params || {}) };
  if (officeScoped(user)) q.office_id = Number(user.office_id);
  return q;
}
