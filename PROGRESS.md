# PROGRESS.md — FreightLedger ERP

> Status snapshot: **2026-12-19** · branch `main` · latest commit *(this commit)* (pushed to `CFI21/freightledger-erp`)
> Verification: `npm test` **24/24 passed** · `npm run smoke:ops` **PASS** · live server on `http://127.0.0.1:3000` (DB `erp/data/pgdb_live`)
> This file is the single source of truth for what is completed vs. pending. Update it in the same commit as any shipped feature. See `ROADMAP.md` for what comes next and `AGENTS.md` for how to work in this repo.

## 1. Milestones shipped

| # | Milestone | Commit | Notes |
|---|---|---|---|
| 1 | Foundation: schema + CoA, GL engine, credit gate, events/accruals, settlements, inter-office/SOA, reports, AI extraction, bank recon, Fastify API, SPA console | `e8254b4` | 54 accounts, BigInt money, DB balance triggers, 16 acceptance checks |
| 2 | Operations Forms workspace (keyboard `8`): quotes, WMS, fleet/HR, JV/FX/period control, inter-office, sub-agents | `932867b` | Every form posts through the real transactional API |
| 3 | SEA/AIR × IMPORT/EXPORT booking creation + job register | `da9418b` | `POST /api/bookings/freight`, `GET /api/bookings` |
| 4 | Logistics forms: milestones, container operations, BL/AWB/vessel document updates | `254ce0e` | Three forms on the Logistics tab |
| 5 | Unified **Create Job** form (SEA, AIR, LOGISTICS, WM, CUSTOMS × IMPORT/EXPORT) | `f451a7d` | Mode-specific fields, prefixes and auto WMS receipt for WM |
| 6 | Trade documents (customs declaration, packing list, manifest, delivery order) | `c9079ec` | Dynamic form, auto document numbers, optional fee -> job charge |
| 7 | Container Management view (`9`): depots, container master, movements, agent tasks, branch summary | `7b31b0b` | Movement/task fees post billable charges to the Job ID |
| 8 | Container owners: owner register, owner charges/refunds, settlements, stock return, statement, agent stock, movement status reports | `ec1ad5b` | `TO_OWNER` -> COST job line, `FROM_OWNER` -> SELL job line |
| 9 | NVOCC extension round (see §2) | `6a43301` | Partner history, DEM/DET slabs + apply engine, damage/repair, copilot skills, full shipment charge form, auto-registration, docs |
| 10 | Customer-side DEM/DET billing on tariff applications | `b84879a` | `bill_to: OWNER / CUSTOMER / BOTH`, customer SELL `DEM`/`DET` on Job ID, customer invoice endpoint + UI action, copilot "bill customer" |
| 11 | Project docs: `AGENTS.md`, `PROGRESS.md`, `ROADMAP.md` | `1ea4fb2` | Working guide, status board, roadmap |
| 12 | Global container stock & availability by branch, country, region and continent | `14bf61d` | `geo_country_map` reference, `GET /api/containers/global-stock`, Reports tab roll-ups, copilot `nvocc_global_stock` |
| 13 | Container journey starting from acquisition: purchase, exchange, lease or one-way lease | `14bf61d` | `container_journey.sql`, `POST /api/containers/journey/start`, `GET /api/containers/journey/:id`, timeline modal, copilot `nvocc_container_journey` |
| 14 | Booking projection & sourcing decision engine (demand vs available stock, surplus/shortfall, purchase/lease/rent/one-way recommendations) | `77e4ea3` | `src/services/container_projection.mjs`, `GET /api/containers/booking-projection`, Reports tab `#bookingProjectionCard`, copilot `nvocc_booking_projection` |
| 15 | **Production authentication, RBAC, user management & security hardening** | `4596a10` | `src/core/security.mjs`, `src/db/auth_sessions.sql`, login form, user management on Governance view, security headers, lockout, session revocation, audit log |
| 16 | Customer DEM/DET FX conversion (Phase 3, item 2) | `d9da78c` | `src/db/det_customer_fx.sql`; shelf-currency tariff converted to Job currency at the `fx_rates` rate (or exact 8dp reciprocal); both amounts shown on the application; `fxRate` reciprocal bug fixed (`invRate`) |
| 17 | Deployment files: Dockerfile, docker-compose (app + Caddy HTTPS + volume), Caddyfile, .env.example, README Deployment guide | `4fe4a92` | Cold start verified on a temp DB; persistent `freighter_data` volume |
| 18 | **Zero-cost / free edition**: no hard-coded passwords (random one-time bootstrap), free AI layer (offline rules + optional free Gemini Flash), Render Blueprint | `80025ef` | `src/services/ai_free.mjs`, `render.yaml`, `ensureSeedCredentials`, `isFirstRun`, public `GET /api/auth/bootstrap-status`, `GET /api/ai/status` |
| 19 | Render deploy: 1 GB persistent disk enabled (superseded — reverted to free-only in milestone 21) | `44aad26` | `render.yaml`; README Deployment guide updated |
| 20 | **Lease accrual automation** (Phase 3, item 3): monthly lease-rent accrual per owner from `daily_lease_rate` × days held, idempotent per container/period, push to Job COST, "accrued vs charged" on owner statement | *(this commit)* | `src/db/lease_accrual.sql`, `src/services/lease_accrual.mjs`, `POST/GET /api/containers/lease-accrual`, `GET /api/containers/lease-accrual/report`, UI `#leaseAccrualCard` + `cntrLeaseAccrue` form, copilot `nvocc_lease_accrual` |

| 21 | **Free-only Render Blueprint**: `plan: free`, paid disk removed, docs re-aligned with "need only free version" | `8351687` | `render.yaml`; README / ROADMAP / PROGRESS |
| 22 | **First-run login fix**: self-service admin password claim from the sign-in screen (`POST /api/auth/claim-admin`, `#claimAdminBtn`), server-side 428 gate for the forced first-login password change, env-password lockout unlock, claim/unlock audit rows that do not flip `first_run` | `eac68c9` | `src/core/security.mjs`, `src/server.mjs`, `web/index.html` + `web/app.js` + `web/app.css`, test #21 + smoke |
| 23 | **Free-time expiry alerts / dashboard** (Phase 3, item 4): estimated DEM/DET exposure for containers whose `free_until` is within N days or overdue, dashboard metric + `#detExposureCard`, DEM/D
| 24 | **Owner container statement PDF/CSV export** (Phase 3, item 5): printable owner statement (stock, open balances, lease accrued-vs-charged, charges, settlements, containers) + CSV download, plus CSV exports of container registers | *(this commit)* | `src/services/container_exports.mjs`, owner-statement HTML/CSV endpoints, `GET /api/containers/export` register CSV download, printable statement modal in UI, check #23, smoke assertions + `preview/owner-statement-print.png` |
| 25 | **Acquisition cost posting & one-way drop-off settlement** (Phase 3, item 6): `PURCHASE`/`EXCHANGE` cost capitalised to 1400 Container Fleet (asset) vs 1220 Bank / 2100 AP, maker-checker ≥ 2,500; `ONE_WAY` lease fee → `LEASE_RENT` TO_OWNER owner charge to the lessor (charge code `OWF`, optional Job COST line); one-way drop-off alerts past `return_office_id` deadline + `ONE_WAY_DROPOFF_OVERDUE`/`DUE_SOON` anomalies | *(this commit)* | `src/db/container_acq_cost.sql`, `src/services/container_acquisition.mjs`, `POST/GET /api/containers/acquisition-cost`, `POST /api/containers/acquisition-cost/preview`, `GET/POST /api/containers/one-way-dropoff`, UI `#acqCostCard` + `#oneWayDropOffCard` + dashboard `#oneWayDropoffCard` + Governance `#acqPendingCard`, test #24, smoke + `preview/container-acquisition.png`, `preview/container-dropoff.png` |
ET tab `#detExposureTabCard` with window/filter modal and apply-tariff shortcut, `nvocc_det_exposure` copilot skill, `DET_EXPOSURE_OVERDUE`/`DUE_SOON` anomalies | *(this commit)* | `src/services/detention_demurrage.mjs` (`freeTimeExposure`), `src/services/copilot.mjs`, `src/services/ops.mjs`, `src/server.mjs` (`/api/containers/det-exposure`), `web/app.js`, test #22 + smoke |
## 2. Feature status (latest round — acquisition cost posting & one-way drop-off settlement)

### 2.12 Production authentication, RBAC, user management & security hardening — DONE

- New module `src/core/security.mjs`:
  - scrypt password hashes (`scrypt$<salt>$<hash>`) with timing-safe verify.
  - Opaque random session tokens; only SHA-256 `token_hash` is stored in `auth_sessions` (no plain tokens).
  - `checkLogin` / `login`: verify credentials, clear failed counters on success, increment/lock on failure.
  - `changePassword`: requires current password, hashes new password, clears lockout, revokes all other sessions.
  - `permissionFor(method, path)` maps every route to a permission; `can(role, perm)` enforces it (ADMIN always true).
  - `ensureSeedCredentials` / `defaultCredentialCount`: first-run hashing of demo passwords; warns when demo passwords remain.
- Migration `src/db/auth_sessions.sql`:
  - Adds `password_hash`, `must_change_password`, `failed_login_count`, `locked_until`, `last_login_at` to `users`.
  - Creates `auth_sessions` (id, token_hash, user_id, created_at, expires_at, revoked_at).
  - Creates `auth_login_log` (username, user_id, success, ip, user_agent, created_at).
- Server changes (`src/server.mjs`):
  - Removed `X-User` header auth; every route resolves the user from `Authorization: Bearer <token>` or the `fl_session` HttpOnly cookie.
  - Security headers on every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Permissions-Policy`, `Content-Security-Policy`, `Cache-Control: no-store`.
  - CSRF hook blocks cross-origin POSTs unless `CORS_ORIGIN` explicitly allows the origin.
  - Public routes: `GET /api/health` (minimal when anonymous), `GET /api/auth/me`, `POST /api/auth/login`, `POST /api/auth/logout`.
  - Auth routes: login, logout, me, change-password, sessions/revoke, users (CRUD + reset), login-log.
  - `/api/meta` exposes the full user directory only to admins; other signed-in users see only themselves.
- Frontend (`web/app.js`, `web/index.html`, `web/app.css`):
  - Sign-in overlay (`#login-card`) with user ID + password; `boot()` probes `/api/auth/me` and shows login when needed.
  - `afterLogin()` loads meta, renders UI and forces a password-change modal when `must_change_password` is set.
  - Governance view (`7`) now contains **Users & roles**: table of users with status/lock/last-login, Create user button, Edit user modal, Change my password, Sessions button.
- Lockout & throttling:
  - Per-user failed login counter: `LOGIN_MAX_FAILS` (default 5) → account locked for `LOGIN_LOCK_MINUTES` (default 15).
  - In-memory IP+username throttle: 10 attempts / 15 min → HTTP 429.
  - Login log records every success and failure.
- Verification:
  - `npm test` security check covers: anonymous rejection, public health minimal, X-User spoof rejected, security headers, bad password 401, good login returns cookie + token, plain token never stored, password hash format, RBAC 403s, manager-vs-operator permissions, CSRF 403, admin user CRUD, self-deactivation guard, change password invalidates old password, lockout after 5 failures, login audit log, logout revokes session. Browser E2E covers forced password change, dashboard, shipment sheet and settlement matrix.
  - `npm run smoke:ops` signs in through the real login flow (demo password → forced change to `SmokeAdmin#12345`), uses the new Bearer token for API calls and exercises all forms.
- Passwords: no hard-coded demo credentials since the zero-cost/free-hosting round (see §2.14). `DEV_DEMO_PASSWORDS=1` re-enables the old demo passwords for tests only.

### 2.13 Customer DEM/DET FX conversion (Phase 3, item 2) — DONE

- **FX lookup fix** — `fxRate(tx, from, to, date)` in `src/core/gl.mjs` previously inverted a missing pair with `fmtRate(divRate('1', inv.rate))`, which treated the 8dp `fx_rates` value as a 4dp amount (USD→EUR at 1.08 returned `0.00009259`). New `invRate(r)` in `src/core/dec.mjs` returns the exact 8dp reciprocal half-up: USD→EUR = `0.92592593`, USD→AED = `3.67249904`. Unit test "FX rate lookup: direct rate, 8dp reciprocal (1/rate) and same currency" added (`npm test` now 18/18).
- **Conversion helper** — `convertTariffForJob(tx, tariffCurrency, tariffTotal, jobCurrency, dateStr)` in `src/services/detention_demurrage.mjs`: same currency → fx `1`, no change; different currency → `fxRate(tariff → job, end_date)` then `mulRate(tariff_total, fx)` (raw 4dp text, not a scaled BigInt).
- **Service** — `applyDetentionDemurrageTariff`: customer leg is always posted in the Job currency; when the slab currency differs the converted amount is the SELL `DEM`/`DET` charge (`unit_rate` = converted amount, `base_fx_rate` = the job's `exchange_rate_cust`, `doc_currency` = Job currency, `doc_fx_rate` = conversion fx, with `USD 180.0000 × 0.92592593 = EUR 166.6666` in the description). Application stores both sides. `customer_fx` `{ tariff_currency, tariff_amount, job_currency, amount, fx, converted }` is returned by `/det-apply`; `customer_charge` carries `currency`, `tariff_amount`, `tariff_currency`, `fx_rate`.
- **Migration** `src/db/det_customer_fx.sql`: `customer_tariff_amount`, `customer_tariff_currency`, `customer_fx_rate` on `cntr_det_applications`; backfills existing rows (`= customer_amount / customer_currency / 1`).
- **addShipmentCharge** (`src/services/ops.mjs`) accepts `doc_currency` (default Job currency), `doc_fx_rate` (default 1) and `base_fx_rate` so cross-currency charges can be booked without re-multiplying by the job's rate.
- **Invoice** — `POST /api/containers/det-applications/:id/invoice` returns `application.customer_tariff_amount / customer_tariff_currency / customer_fx_rate`; the AR invoice is in the Job currency and its subtotal equals the converted amount.
- **Register / UI** — applied tariff register adds a **Tariff / FX** column (`USD 180.0000 × 0.92592593`) next to **Customer charge (Job ccy)**.
- **Copilot** (`nvocc_container_tariff`) — customer leg message shows the Job-currency amount and `(converted from USD … × fx)`; response includes `customer_fx`.
- **Verified** (`test/ops-forms-smoke.mjs`): `BOTH` apply on the seeded EUR job `SHP-3007` converts USD 180 → EUR 166.6666 (fx `0.92592593`), invoice subtotal `166.6666`; an EUR booking + `det-apply` `CUSTOMER` checks `customer_fx`, the register row and the invoice; copilot "apply detention tariff … for SHP-3007 and bill customer" produces SELL DET `111.1111 EUR` from USD 120. `npm test` **18/18**, `npm run smoke:ops` **PASS**.

### 2.15 Lease accrual automation (Phase 3, item 3) — DONE

- **Goal (ROADMAP Phase 3):** accrue daily lease rent per owner from `cntr_owners.daily_lease_rate` and the container holding period; expose **lease accrued vs charged** in the owner statement. Acceptance: a period job generates lease charges for containers held by an agent; idempotent per container/period.
- **Migration** `src/db/lease_accrual.sql`: `cntr_owners.lease_start_date` (contract start, optional — falls back to `acquisition_date` → `owner_stock_since` → first movement date); table `cntr_lease_accruals` (period, owner, container, shipment, agent, office, holding_start/end, days, daily_rate, amount, currency, charge_id → `cntr_owner_charges`, created_by/at) with `UNIQUE (period, container_id)` and indexes on owner + charge. No DML on existing rows.
- **Service** `src/services/lease_accrual.mjs`:
  - `normalisePeriod()` — `YYYY-MM` (also `YYYY-MM-DD` / Date; blank = current month); anything else → 422.
  - `periodBounds(period)` — first/last day of month; the current month is accrued only up to today; future months are flagged `future_month` and rejected by the post (422).
  - `previewLeaseAccrual(tx, { period, owner_id?, container_id?, charge_start?, charge_end? })` — read-only: lists leased candidates (owner `daily_lease_rate > 0`, not `OWNED`, not `PURCHASE`/`EXCHANGE`, not `RETIRED`), each line computed as `days = holding_end − max(holding_start, period start) + 1` and `amount = daily_lease_rate × days`, with status `CHARGEABLE` / `ALREADY_ACCRUED` / `SKIPPED` + reason; `summary` (`candidates, chargeable, already_accrued, skipped, days, total_amount`) and `by_owner`.
  - `postLeaseAccrual(tx, p, user)` — the **period job**: for every chargeable container calls `createOwnerCharge` with `charge_type: 'LEASE_RENT'`, `direction: 'TO_OWNER'`, `amount: fmt(days × rate)` in the owner currency, `charge_date: period end`, `due_date: period end + payment_terms`, `reference_no: 'LEASE-<period>-<container_no>'`, `charge_code` default `STOR`; pushes the amount to the Job as a COST line when the container is on a job (`push_to_job !== false`, container must have a `shipment_id` — containers sitting in owner stock have none, so they post to the owner ledger only). Writes `cntr_lease_accruals` linked to the charge; a second run for the same period skips those containers as `ALREADY_ACCRUED` (idempotent per container/period; backed by the UNIQUE constraint).
  - `leaseAccrualReport(tx, { period?, owner_id?, limit? })` — `summary: { accruals, containers, days, total_accrued, total_charged_lease, charged_manually, accrued_open }`, `by_period`, `accruals` (joined with owner / container / job / agent / charge status + settled amount) and `lease_charges`.
  - `leaseSummaryForOwner(tx, ownerId)` — `{ accrued, outstanding, paid, charged_manually, manual_outstanding, manual_charges, by_period[] }` returned by `ownerStatement` as **`lease_accrued_vs_charged`**.
- **API:** `POST /api/containers/lease-accrual` (post; permission `approve` — ADMIN/MANAGER, same gate as owner settlements), `GET /api/containers/lease-accrual` (preview, any signed-in user), `GET /api/containers/lease-accrual/report` (report). `registerOwner` accepts `lease_start_date`.
- **UI (Container Management → Owners):** new **Accrue lease rent** action (`#cntrLeaseAccrue`) with period, owner, container, optional charge from/to, branch, "push to Job" and notes, showing the posted charges (incl. the job COST line) in the result modal; new **Lease accrual — accrued vs charged** card (`#leaseAccrualCard`) with summary line, by-period table and accrual register; the owner form gained **Lease start date**; the owner statement result now carries `lease_accrued_vs_charged`.
- **Copilot:** `nvocc_lease_accrual` skill — "accrue / post lease rent for 2026-02" posts the period and summarizes the charges; "preview / show lease accrual 2026-02" returns the preview lines; "lease accrued vs charged" routes to the owner statement.
- **Verified:** new 20th check in `test/run-tests.mjs` (**Lease accrual automation**): 28 days × 25 = 700.0000 `CHARGEABLE`, post → 1 charge `LEASE-2026-02-<container>`, job COST `STOR` 700.0000, re-post → `posted: 0, already_accrued: 1`, future month 422, report `total_accrued = total_charged_lease = accrued_open = 700.0000`, owner statement `lease_accrued_vs_charged.accrued = 700.0000`. Smoke test (Playwright): registers the owner with `lease_start_date 2026-02-01`, posts the 2026-02 accrual from the UI, re-posts idempotently, reads the report. `npm test` **20/20**, `npm run smoke:ops` **PASS**.

### 2.16 First-run login fix: self-service admin claim, 428 gate, env-password unlock — DONE

- **Root cause of "can't log in":** all five seeded accounts start with `must_change_password = TRUE` and a random one-time password printed once to the server log. Restarting the server overwrote the log, so the one-time passwords were lost; any successful sign-in opened a non-dismissable "Set a new password before continuing" modal, with no way back to the sign-in screen — the operator was stuck.
- **Self-service claim** `POST /api/auth/claim-admin { new_password }` (public) → `claimAdmin(tx, newPassword)` in `src/core/security.mjs`: allowed **only while the `admin` account is active and still has `must_change_password = TRUE`** (i.e. still on an initial one-time password). Sets the new scrypt hash, clears `must_change_password`, resets the failure counter / lockout, revokes old admin sessions, and writes an audit row `auth_login_log(username='admin', success=TRUE, ip='setup', user_agent='claim_admin')`. Refused with 409 `ADMIN_ALREADY_SET` once a real admin password exists (`adminClaimable(tx)` = `FALSE`); 422 for a weak password (reuses `passwordPolicyError`: ≥10 chars, letters + digits).
- **Sign-in screen:** `#claimAdminBtn` — "First-time setup: set the admin password" — is shown only when `bootstrap-status` reports `needs_setup / claim_available` (fetched on every `showLogin()`). Clicking it opens `claimAdminModal()` (`#claimPw`, `#claimPw2`), which on success prefills `admin` and tells the user to sign in with the new password. The first-run hint now says: sign in with the one-time log password **or** use the First-time setup button.
- **`bootstrap-status`** now returns `{ first_run, admin_password_set, needs_setup, claim_available }`; `needs_setup` = claim available, so it is `TRUE` whenever admin has not yet set a real password (previously it required a virgin database with zero logins, which my own diagnostic sign-ins had cleared).
- **`isFirstRun(tx)`** ignores the `claim_admin` and `admin_initial_env` audit rows — they are setup events, not sign-ins.
- **Server-side 428 gate:** a `preHandler` hook in `src/server.mjs` refuses every `/api/*` call from a session whose user still has `must_change_password = TRUE` with **428 `PASSWORD_CHANGE_REQUIRED: set a new password before continuing`** — except `/api/auth/{me,login,logout,change-password,bootstrap-status,claim-admin}`, `/api/health` and `/api/ai/status`. Read-only single query (no transaction opened in preHandler).
- **Lockout unlock:** `checkLogin` — if the admin account is locked but still has `must_change_password = TRUE` and the typed password is the deployed `ADMIN_INITIAL_PASSWORD` (verified against its scrypt hash), the lockout is cleared and the attempt proceeds (audit row `user_agent='admin_initial_env'`). A non-env password stays 423.
- **Client:** `afterLogin()` opens the forced password modal immediately and skips the data load while `must_change_password`; after the password update it calls `afterLogin()` again (meta + refresh). `request()` maps a 428 to `state.me.must_change_password = true`. `.modal` z-index raised 90 → 220 so the claim modal is not hidden under the sign-in card (`.login` is z-index 200).
- **Tests:** new 21st check (**First-run admin claim…**): claimable on a fresh DB, weak passwords rejected, claim works after a one-time sign-in, second claim refused (`already set`), old one-time password stops working, new one works without `must_change_password`, `isFirstRun` stays `TRUE` after a claim row, 5 wrong attempts lock, correct non-env password stays 423, env password unlocks. Security check updated for the 428 gate (asserts 428 on `/api/meta` for an initial session; operator/accountant/manager/auditor change their password via `change-password` before the RBAC probes). E2E + smoke updated: `#claimAdminBtn` visible on the fresh sign-in screen, 409 after the password was set, hidden after sign-out/login.
- **Verified:** `npm test` **21/21**, `npm run smoke:ops` **PASS**, live server restarted on `pgdb_live`: `bootstrap-status` -> `claim_available: true`, claim modal opens from the sign-in screen, manager one-time-password session gets 428 on `/api/meta` and 200 on `/api/auth/me`.

### 2.14 Zero-cost / free edition (security hardening + free AI + free hosting) — DONE

- **Security: no hard-coded passwords anywhere.** `SEED_USERS` in `src/core/security.mjs` now holds roles only; `ensureSeedCredentials(tx)` (run in `src/server.mjs` bootstrap) sets the initial password hash with `must_change_password=TRUE`: `admin` uses `ADMIN_INITIAL_PASSWORD` when set (>= 10 chars), every other seeded account (`manager`, `accountant`, `operator`, `rot.manager`) gets a random 14-char password (upper/lower/digit/symbol, `randomInitialPassword()`). Generated passwords are printed **once** to stdout as `[security] INITIAL PASSWORD for <user>: <pw>  (shown once; must change on first login)` — never stored in plain text, never returned by an API. `DEV_DEMO_PASSWORDS=1` restores the old fixed passwords (test only) and logs a loud warning. Startup warns `[security] N user(s) still use an initial password` while any remain.
- **First-run detection.** `isFirstRun(tx)` = zero successful rows in `auth_login_log`. Public `GET /api/auth/bootstrap-status` returns only `{ first_run, admin_password_set, needs_setup }` (no credentials). The login screen shows a first-run banner pointing at the one-time log password; the published demo-password hint was removed from `web/index.html` and no password is published in README/AGENTS anymore.
- **Zero-cost AI layer** `src/services/ai_free.mjs`: Tier 1 = offline deterministic rule engine (`nlParse`) — always on, no network, no cost. Tier 2 = optional free Google Gemini Flash (`GEMINI_API_KEY`, key format-validated `/^AIza[0-9A-Za-z_-]{35}$/`, 8 s timeout, JSON response), called only when the rules do not cover the text (`rulesCover()`); any failure falls back silently to rules. `parseCommand(text)` is used by `POST /api/ai/parse-command` and the copilot. Public `GET /api/ai/status` -> `{ mode: 'rules-only' | 'rules+gemini', rule_parser, offline_rules, cost: 'free', llm, note }`; an invalid key is ignored with a note (the shell's 22-char `GEMINI_API_KEY` is rejected -> `rules-only`).
- **Render Blueprint** `render.yaml`: **free-only** — `plan: free`, no disk/paid add-ons, `ERP_DB_DIR=/opt/render/project/src/data/pgdb_working`, `COOKIE_SECURE=1`, `ADMIN_INITIAL_PASSWORD` + `GEMINI_API_KEY` as `sync: false`, health check `/api/health`. (History: `80025ef` shipped `plan: free` + commented disk; `44aad26` enabled a 1 GB disk + `plan: starter` when the user chose a Render disk; this commit reverted to `plan: free` because the user clarified **"need only free version"**.) Free tier sleeps after ~15 min idle and has an **ephemeral disk** (PGlite re-seeds on wake — demo/pilot only); for persistent data at zero cost run `docker-compose.yml` on an always-free VPS (persistent `freighter_data` volume, software free).
- **Tests** — `test/run-tests.mjs` and `test/ops-forms-smoke.mjs` spawn their dev servers with `DEV_DEMO_PASSWORDS=1`; new 19th check **Zero-cost edition: no default passwords, random admin bootstrap, offline AI mode** (20 random passwords pass policy; HTML has no demo credentials; `ensureSeedCredentials` generates 5 random passwords and the old demo password is rejected; `ADMIN_INITIAL_PASSWORD` honoured with 4 generated; `isFirstRun` true -> false after a login row; Gemini key format validation; `aiStatus` modes; offline `parseCommand` returns `source: 'rules'`, job `SHP-3007`). `npm test` **19/19**, `npm run smoke:ops` **PASS**.
- **Fresh-DB cold start verified** (temp `ERP_DB_DIR`, port 3222): `bootstrap-status` -> `{"first_run":true,"admin_password_set":true,"needs_setup":true}`; login with `ADMIN_INITIAL_PASSWORD` -> 200 with `must_change_password`; old `Admin@2026!` -> 401.
- **Not done from this machine**: the WorkBuddy built-in publish tool fails every call with `MCP error -32602: Unknown MCP connectionId` (server `connector-proxy` degraded) and no Docker/SSH/free-host CLI is installed here — so the app is **not publicly live yet**; the repo is ready for the Render Blueprint / VPS deploy.

### 2.17 Free-time expiry alerts / DEM/DET exposure dashboard (Phase 3, item 4) — DONE

- **Goal (ROADMAP Phase 3):** list containers whose `free_until` is within N days or already overdue, with estimated exposure using the applicable DEM/DET slabs. Acceptance: `GET /api/containers/det-exposure` returns containers sorted by exposure; Dashboard card shows count.
- **Service** `freeTimeExposure(tx, p)` in `src/services/detention_demurrage.mjs`:
  - Params: `within_days` (default 7, whole number ≥0, else 422), `as_of` (default today), `charge_type` (`DEMURRAGE`/`DETENTION`, else 422), `include_all` (`true`/`1`/`true` — includes UPCOMING containers), `office_id`, `limit`.
  - Excludes `RETIRED`/`EMPTY_RETURNED`; excludes UPCOMING unless `include_all`.
  - Computes `days_left` from `as_of` to `free_until`, `overdue_days`, `bucket` (`OVERDUE`/`DUE_SOON`/`UPCOMING`).
  - Country resolved from `offices.country`; port resolution order: explicit job POL/POD UN/LOCODE hints (3-5-letter codes, including `AEJEA`/`NLRTM`) matched against `cntr_det_slabs.unlocode` and `port_code` → if exactly one matches use it; if the country has a single tariff port use it; otherwise skip the leg with a `pricing_note` (`multiple DETENTION tariff ports for ${country} (...); set the job POL/POD`). Free-text city names (`Jebel Ali`, `Rotterdam`) are ignored.
  - Slab selection: exact `container_type` first, else `ALL`; missing slab returns a note and zero amount for that leg.
  - Returns `{ as_of, within_days, count, overdue_count, due_soon_count, total_exposure_usd, overdue_exposure_usd, containers: [...] }` sorted by exposure desc, then overdue_days desc, then free_until asc, then container_no.
- **API** in `src/server.mjs`: `GET /api/containers/det-exposure` and `POST /api/containers/det-exposure` (query/body merge) both call `freeTimeExposure`.
- **Anomalies** (`src/services/ops.mjs`): `anomalies(tx)` now pushes `DET_EXPOSURE_OVERDUE` (HIGH) and `DET_EXPOSURE_DUE_SOON` (MEDIUM) rows.
- **Copilot** (`src/services/copilot.mjs`): new skill `nvocc_det_exposure` — understands "free time expiry alerts", "DEM/DET exposure", "containers overdue on free time", returns `intent: DET_EXPOSURE`, the service result, and a formatted message.
- **UI** (`web/app.js`):
  - Dashboard metric card **Free-time alerts** + detail card `#detExposureCard` (pill HIGH if overdue, else MEDIUM; table top 15; CTA button opens Container Management on the DEM/DET tab).
  - Container Management → DEM/DET slabs tab now includes `#detExposureTabCard` with summary, filter modal (`#detExposureEdit`), reset (`#detExposureReset`) and per-overdue-row **Apply tariff** shortcut (`.detApplyFromExposure`).
- **Verified:** new 22nd check in `test/run-tests.mjs` (**Free-time expiry alerts / dashboard**): with `as_of: '2026-12-18'`, containers `EXP-OV-0008` (1450.0000), `EXP-OV-0004` (560.0000), `EXP-SO-0003` (DUE_SOON), `EXP-UP-0030` (UPCOMING with `include_all`), `EXP-EX-EMPT` (EMPTY_RETURNED excluded); asserts count 3, overdue_count 2, due_soon_count 1, total 2010.0000, overdue 2010.0000, DEMURRAGE chargeable_days 8; `{ within_days:0, charge_type:'DETENTION' }` returns only OVERDUE and top `EXP-OV-0008` 630.0000; `include_all:true, within_days:5` count ≥4; rejects `within_days:-1` and `charge_type:'INVALID'`. `npm run smoke:ops` registers live containers, opens the DEM/DET tab, clicks **Refresh** to load the alert card, narrows with the filter modal, asserts DETENTION-only row math, resets filters, uses the apply-tariff shortcut, and checks the dashboard card + CTA. `npm test` **22/22**, `npm run smoke:ops` **PASS**.

### 2.18 Owner container statement PDF/CSV export (Phase 3, item 5) — DONE

- **Goal (ROADMAP Phase 3):** printable owner statement (charges, settlements, stock movements) and CSV download of container registers.
- **Service** `src/services/container_exports.mjs`:
  - `csvCell(v)` RFC 4180 field escaping + formula-injection guard for leading `= + - @`.
  - `toCsv(rows)` UTF-8 BOM CSV for Excel.
  - `ownerStatementCsv(tx, p)` returns `{ filename, csv }`: summary, stock by status, open balances, lease accrued-vs-charged, charges, settlements, container register.
  - `ownerStatementHtml(tx, p)` returns `{ filename, html }`: A4 print stylesheet, summary cards, tables, no inline scripts, `window.print()` toolbar.
  - `containerRegisterCsv(tx, p)` supports `containers`, `owner-containers`, `movements`, `owner-charges`, `partner-history` with optional filters (`office_id`, `status`, `job_no`, `owner_partner_id`, `container_id`, `role`).
- **API** in `src/server.mjs`:
  - `GET /api/containers/owner-statement.csv` and `GET /api/containers/owner-statement.html` (JSON wrappers for the UI fetch).
  - `GET /api/containers/owner-statement/export?owner_id=&format=(html|csv)` returns `Content-Disposition: inline/attachment`.
  - `GET /api/containers/export?register=...` returns `text/csv; charset=utf-8` with `Content-Disposition: attachment; filename="..."`.
- **RBAC:** export routes use the same `permissionFor('GET', ...)` path as the container register (currently `read`), authenticated via cookie or Bearer in raw Fastify routes.
- **UI** (`web/app.js`, `web/app.css`):
  - Containers tab: **Download register CSV** button.
  - Owners tab: **Owner statement (PDF / CSV)** button.
  - `ownerStatementModal()` opens a printable HTML iframe, plus **Print / Save as PDF**, **Download CSV**, **Open in new tab**, **JSON data** and **Close**.
  - `registerExportModal()` filter picker for all five register CSVs.
- **Verified:** new 23rd check in `test/run-tests.mjs`: CSV escaping, statement CSV/HTML content, register CSVs, 401/422/404/200/RBAC. Smoke test asserts printable modal, CSV downloads, API headers and owner-containers register.

### 2.19 Acquisition cost posting & one-way drop-off settlement (Phase 3, item 6) — DONE

- **Goal (ROADMAP Phase 3):** capitalise `PURCHASE` cost (asset vs expense) and charge one-way lease fees to the lessor owner (owner charge) and optionally to a Job ID; flag containers that passed their one-way `return_office_id` drop-off branch. Acceptance: purchase creates an asset/expense entry; one-way lease fee posts an owner charge; overdue drop-off appears in alerts.
- **Migration** `src/db/container_acq_cost.sql` (additive): `cntr_containers.acquisition_posting_status` (`UNPOSTED|PENDING_APPROVAL|POSTED|NOT_APPLICABLE`), `acquisition_voucher_id`, `acquisition_posted_at`, `acquisition_owner_charge_id`, `one_way_dropoff_flagged_at` + index; accounts **1400 Container Fleet** (ASSET) and **5175 Container Lease & One-way Cost** (COGS); charge code **OWF** "One-way Lease Fee" (rev 4140, cost 5175, pass-through, non-taxable).
- **Service** `src/services/container_acquisition.mjs`:
  - `postContainerAcquisitionCost(tx, p, user)`:
    - `PURCHASE` / `EXCHANGE` with `acquisition_cost > 0`: idempotent `JOURNAL` voucher (`source_module: 'CONTAINER_ACQ'`, `idempotency_key: acq:<id>:<type>`) — Dr **1400** / Cr **1220** Bank (default, or `bank_account_code`) for `method: 'CASH'` or Cr **2100** Trade Accounts Payable for `method: 'CREDIT'`; non-USD converted through `fxRate`. Voucher ≥ USD 2,500 base parks as `PENDING_APPROVAL` (approval matrix) and the container is marked `PENDING_APPROVAL`; `approveVoucher` / `postVoucher` routes call `syncAcquisitionPosting(tx, voucherId)` to flip the container to `POSTED`. A zero-cost purchase/exchange → 422.
    - `ONE_WAY`: `createOwnerCharge` with `charge_type: 'LEASE_RENT'`, `direction: 'TO_OWNER'`, `charge_code: 'OWF'`, `reference_no` `OWF-<container>`, `push_to_job` (default true → Job COST line on cost account 5175), optional `due_date`; fee = `acquisition_cost`, or `daily_lease_rate × days` when cost is 0. Posts the charge to the lessor owner of the container and stores `acquisition_owner_charge_id`. `charge_fee: false` → `SKIPPED`.
    - `LEASE` → `NOT_APPLICABLE` (monthly rent is the lease accrual job).
    - Guards: already `POSTED` → 409 (`already posted (voucher #N)` / `one-way fee … already charged (owner charge #N)`; `force: true` allows re-post); `PENDING_APPROVAL` with a voucher → 409 (`waiting for approval … approve that voucher instead of posting again`).
  - `previewAcquisitionCost(tx, p)` → `{ plan: { kind: 'CAPITALISE'|'LEASE_FEE'|'NOT_APPLICABLE', … }, owner, posting, already_posted }`.
  - `oneWayDropOffAlerts(tx, { as_of, within_days = 7, allowed_days = 14, flag, include_all, office_id })`: one-way containers with `return_office_id`, not `RETIRED`; due date = `acquisition_date + allowed_days`; buckets `OVERDUE` (HIGH), `DUE_SOON`, `AT_DROP_OFF` (currently at the return branch and overdue → `arrived_at_dropoff`), `UPCOMING` (hidden unless `include_all`); returns `{ as_of, within_days, allowed_days, count, overdue_count, due_soon_count, at_dropoff_count, containers:[{ days_left, overdue, overdue_days, dropoff_due_date, return_office_code, current_office_code, owner_code, … }] }`; `flag: true` stamps `one_way_dropoff_flagged_at`; negative windows → 422.
  - `acquisitionCostRegister(tx, { status, office_id, limit, as_of })` → `{ as_of, counts: { POSTED, PENDING_APPROVAL, … }, total, containers }` with voucher no, owner charge amount/status, return branch, owner code, job no.
- **API** (`src/server.mjs`): `GET /api/containers/acquisition-cost`, `POST /api/containers/acquisition-cost`, `POST /api/containers/acquisition-cost/preview`, `GET/POST /api/containers/one-way-dropoff`; `POST /api/vouchers/:id/approve` and `/post` now call `syncAcquisitionPosting`. RBAC: `acquisition-cost*` → `gl.write` (ADMIN/MANAGER/ACCOUNTANT); `one-way-dropoff` GET → `read`, POST → `write`.
- **Anomalies** (`src/services/ops.mjs`): `ONE_WAY_DROPOFF_OVERDUE` (HIGH) and `ONE_WAY_DROPOFF_DUE_SOON` (MEDIUM) using `oneWayDropOffAlerts(tx, { within_days: 7 })`.
- **Journey**: `containerJourney` now joins the acquisition voucher / owner charge — acquisition summary carries `posting_status`, `voucher_no`, `owner_charge_ref`, and the acquisition timeline event detail ends with `Posted · voucher …` / `Waiting for approval · voucher …`.
- **UI** (`web/app.js`):
  - Containers tab: op cards `cntrAcqPost` ("Post acquisition cost") and `cntrAcqPreview` ("Preview acquisition cost"); card `#acqCostCard` **Acquisition cost posting register** (type, posting status pill, voucher no, owner charge + status, drop-off branch [+ FLAGGED], owner code, job) and card `#oneWayDropOffCard` **One-way drop-off alerts** (window summary, "Change window / filters" `cntrDropOffEdit`, `cntrDropOffReset`, table with days left / overdue days / alert pill / return vs current branch).
  - Dashboard: card `#oneWayDropoffCard` with the alert count and a CTA to Containers → one-way drop-off.
  - Governance: `#acqPendingCard` lists acquisition vouchers awaiting approval so they can be approved in the voucher queue.
- **Verified:** new 24th check in `test/run-tests.mjs` (**Acquisition cost posting & one-way drop-off settlement**): RBAC map; cash purchase 900 → POSTED Dr 1400 / Cr 1220, trial balance +900, duplicate 409; credit purchase 3,200 → PENDING_APPROVAL, manager approve → POSTED Cr 2100; re-post parked → 409; zero-cost exchange → 422; LEASE → NOT_APPLICABLE; one-way 450 on a fresh job → `LEASE_RENT` TO_OWNER owner charge + Job COST `OWF` 450 (account 5175), duplicate 409; one-way without job → `job_charge: null`; alerts as of 2026-01-20 / 2026-01-30 (OVERDUE, DUE_SOON, UPCOMING hidden / `include_all`, AT_DROP_OFF, RETIRED excluded, `allowed_days` 20, `flag`), anomalies `ONE_WAY_DROPOFF_OVERDUE`; register + preview. Smoke (Playwright): preview → post one-way fee from the UI (POSTED, OWF reference, `job_charge: null`), duplicate refused with toast, purchase 3,200 parked PENDING_APPROVAL, `#acqCostCard` rows, drop-off window filter `as_of 2026-03-01` → OVERDUE (due 2026-02-24, 5 days), reset filters, screenshots `preview/container-acquisition.png`, `preview/container-dropoff.png`. `npm test` **24/24**, `npm run smoke:ops` **PASS**.

### 2.1 Container partner history & owner container register — DONE
- Migration `src/db/container_partner_history.sql`: `cntr_partner_history` (container, movement, role OWNER/AGENT, from/to partner, notes) + view `v_owner_containers` (owner code via `cntr_owners`, holding agent, current status, job).
- `postMovement` records AGENT and OWNER changes; `returnToOwnerStock` releases the agent (`current_agent_id = NULL`) and records the owner assignment; `registerContainer` / `attachContainerToJob` record initial OWNER/AGENT.
- API: `GET /api/containers/partner-history`, `GET /api/containers/owner-containers`.
- UI: Movements tab shows "Partner change history"; Reports tab shows "Owner container register — current status".

### 2.2 Detention & demurrage slab tariffs + APPLY engine — DONE
- Migration `src/db/demurrage_detention.sql`: `cntr_det_slabs` (country, port, applies_to DEMURRAGE/DETENTION, container type, day range, daily rate, currency, active), seeded for AE/JEA, NL/ROT, SG/SIN, US/LAX; DEM/DET cost account `5110`.
- Migration `src/db/detention_tariff_apply.sql`: `cntr_det_slabs.unlocode`, `cntr_det_applications` (`DTA-YYYY-00001`, QUOTED/POSTED/CANCELLED, slabs_used JSONB, charge_id).
- Service `src/services/detention_demurrage.mjs`: slab register, quote (free days then day-by-day slabs × containers), post owner charge (`TO_OWNER` COST / `FROM_OWNER` SELL, optional push to job), `previewContainerTariff`, `applyDetentionDemurrageTariff` (resolves country/port from explicit input -> job POL/POD UN/LOCODE -> single port of country; free time from container `free_until`; posts DEM/DET owner charge and marks POSTED), `listApplications`.
- API: `GET/POST /api/containers/det-slabs`, `POST /det-quote`, `/det-owner-charge`, `/det-preview`, `/det-apply`, `GET /det-applications`, `POST /det-applications/:id/invoice` (see §2.8).
- UI: DEM/DET tab with Apply tariff, Preview, Quote, Post to owner, Add slab cards, "Applied tariff register" and slab register (with UN/LOCODE).

### 2.8 Customer-side DEM/DET billing (Phase 3, item 1) — DONE (`b84879a`)
- Migration `src/db/det_customer_billing.sql`: adds `bill_to` (default `OWNER`), `customer_id`, `customer_charge_id`, `customer_amount`, `customer_currency` to `cntr_det_applications`.
- `applyDetentionDemurrageTariff` accepts `bill_to: OWNER | CUSTOMER | BOTH`:
  - `OWNER` (default, backward compatible): owner charge `TO_OWNER` COST / `FROM_OWNER` SELL, optional push to Job ID.
  - `CUSTOMER`: posts a SELL `DEM`/`DET` charge (WIP) on the Job ID for the job's customer; no owner charge.
  - `BOTH`: one application produces both legs (owner cost + customer SELL).
  - `shipment_id` may be an id or Job number and is always resolved to the numeric id; customer billing requires a Job ID.
- `POST /api/containers/det-applications/:id/invoice` → `invoiceDetentionApplication`: issues the AR invoice for **only** the customer leg (`charge_ids` + `skip_outlays: true` on `invoiceShipment`), respecting VAT, margin guard and manager override; the register shows the customer charge as `INVOICED`.
- `GET /api/containers/det-applications` now returns customer code/name, customer charge code/amount/status.
- UI: `bill_to` selector in the Apply tariff form; applied tariff register shows **Bill to**, **Customer charge** and an **Invoice customer** action (`.detInvoice`, opens a small override form); card description updated.
- Copilot `nvocc_container_tariff`: understands "bill customer" / "bill both" (and optional `for SHP-xxxx`), returns `bill_to`, `charge` (owner leg, nullable) and `customer_charge`.
- Verified: smoke applies `BOTH` (DET 180 owner COST + customer SELL DET 180 WIP), invoices the customer leg (`INV-`, subtotal 180, charge becomes INVOICED, no unbilled DET sell left on the job), and copilot "apply detention tariff … for SHP-3007 and bill customer" posts a customer-only application (SELL DET 120). `npm test` 16/16.

### 2.9 Global container stock & availability by branch / country / region / continent — DONE (`14bf61d`)
- Migration `src/db/geo_regions.sql`: `geo_country_map` (country code, name, region code/name, continent code/name) seeded for ~95 countries (Middle East, Africa, Europe, Asia, North America, South America, Oceania) with `ON CONFLICT DO NOTHING`.
- `globalStockReport(tx, q)` in `src/services/containers.mjs`: every non-retired container is located by its current office country (fallback: depot office country) and rolled up into `totals`, `by_continent`, `by_region`, `by_country`, `by_branch` and `by_status`, each with `containers`, `available` (`AVAILABLE | AT_DEPOT | EMPTY_RETURNED`), `allocated` (`GATED_OUT | IN_TRANSIT | AT_CUSTOMS | AT_FACILITY`), `blocked` (`HOLD | DAMAGED`), `in_owner_stock`, `available_in_stock`, `with_agent`, `share_pct`, `availability_pct`, `utilisation_pct`. Optional filters: `office_id`, `country_code`, `region_code`, `continent_code`, `status`.
- API: `GET /api/containers/global-stock`.
- UI: Reports tab opens with the **Global container stock & availability** card `#globalStockCard` (KPI cards, status mix pills, four roll-up tables by continent / region / country / branch).
- Copilot: `nvocc_global_stock` ("global stock", "stock by country", "available by continent", ...) returns `{ report }` with totals and roll-ups.

### 2.10 Container journey — starts from purchase, exchange, lease or one-way lease — DONE (`14bf61d`)
- Migration `src/db/container_journey.sql`: `acquisition_type`, `acquisition_date`, `acquired_from_partner_id`, `acquisition_location`, `acquisition_ref`, `acquisition_cost`, `acquisition_currency`, `return_office_id`, `journey_started_at` on `cntr_containers`.
- `startContainerJourney(tx, p, user)` (`POST /api/containers/journey/start`): `PURCHASE` / `EXCHANGE` -> `owner_type = 'OWNED'` (partner stored as `acquired_from_partner_id`, not as owner); `LEASE` / `ONE_WAY` -> `owner_type = 'LEASED'`, lessor required and auto-registered via `ensureOwner` (`OWN-<code>`); `ONE_WAY` records the drop-off branch `return_office_id`. Works for a new container or adopts an existing container without an acquisition; `409` if the journey already started. Records OWNER/AGENT partner history.
- `containerJourney(tx, ref)` (`GET /api/containers/journey/:id`, id or container number): returns `{ container, acquisition, current, timeline, counts }`; timeline derives the acquisition event, movements, partner changes, owner charges, DEM/DET applications and damage records sorted by date.
- UI: Containers tab card **Start container journey** (`cntrJourneyStart`), "Acquired by" column in the container register, and a **Journey** row action (`.cntrJourney`) opening `journeyModal` with KPI chips, acquisition summary and the full timeline.
- Copilot: `nvocc_container_journey` — "journey of MSCU1234567" returns the timeline; "start container journey for MSCU1234567 by lease from VEN-MSC at JEA" (purchase / exchange / one-way also understood) starts the journey.
- Verified: smoke starts a one-way lease journey (`JRNU…`, lessor `VEN-ROTTERDAM` -> `OWN-VEN-ROTTERDAM`, drop-off `ROT`, cost 450 USD) and a purchase journey (`PURU…`, owned, no owner partner, seller `VEN-MAERSK`), checks the journey of a moved container contains the `GATE_OUT` movement and `AGENT` partner change, opens the journey modal, and runs both copilot commands.

### 2.11 Booking projection & sourcing decision engine — DONE (`77e4ea3`)
- `src/services/container_projection.mjs` -> `bookingProjection(tx, params)`: projects open container demand for a date window (`from_date`, `to_date`, `holding_days`) against available stock by branch / country / continent, computes **surplus** and **shortfall** and, per branch × container type, recommends **LEASE | RENT | ONE_WAY | PURCHASE** (or `USE_STOCK` when surplus covers demand). Assumptions default from history (`cntr_containers` acquisition/one-way data) or built-in defaults: lease 25/day, rent +25% premium, one-way 14 days, purchase cost per type; overridable via query params (`purchase_cost`, `lease_daily_rate`, `rent_daily_rate`, `one_way_cost`).
- API: `GET /api/containers/booking-projection` (`from_date`, `to_date`, `holding_days`, optional assumptions).
- UI: Reports tab card `#bookingProjectionCard` (KPI cards: jobs in window, containers to source, available stock, expected releases, surplus, shortfall; sourcing mix pills; monthly projection table; recommendations table) + "Projection settings" form modal.
- Copilot: `nvocc_booking_projection` ("booking projection", "surplus stock", "purchase or lease", ...).

### 2.3 Damage & repair with payer / collector roles — DONE
- Migration `src/db/container_damage_repair.sql`: `cntr_damage_repairs` (`DR-YYYY-00001`, damage type, severity, vendor, cost/revenue, payer_role, collector_role, linked charge ids, status) + charge code `REP` (revenue 4140 / cost 5160).
- Service `src/services/container_damage.mjs`: record, post (COMPANY -> `REP` COST/SELL job charges; OWNER -> owner charge `REPAIR` FROM_OWNER for cost / `DAMAGE` TO_OWNER for revenue; AGENT -> agent receivable/payable), summary by owner and by agent.
- API: `GET/POST /api/containers/damage-repairs`, `POST /damage-repairs/:id/post`, `GET /damage-summary`.
- UI: Damage & repair tab with register, Post button and "Cost & revenue by owner / by agent" tables.

### 2.4 Shipment sheet inline charge form — DONE
- All fields active: charge code (with description), layer, description, qty, unit rate, amount (auto = qty × unit rate, editable), currency, vendor.
- E2E covers it (`#chQty` 2 × `#chRate` 35 -> `#chAmount` 70.00 -> posted charge visible).

### 2.5 AI copilot — NVOCC skills — DONE
- `src/services/copilot.mjs` returns `{ skill, title, message, ... }`: `nvocc_container_tariff` (preview or apply), `nvocc_booking_projection`, `nvocc_container_journey`, `nvocc_damage_repair`, `nvocc_container_status`, `nvocc_global_stock`, `nvocc_agent_stock`, `nvocc_owner_containers`, `nvocc_owner_statement`, `nvocc_job_house_bill`, plus existing SOA and draft vendor bill flows.
- UI command bar displays the skill message and result.

### 2.6 "ALL REGISTER" — automatic registration across all container registers — DONE
- `parseContainerNumbers`, `attachContainerToJob` (container master + `ensureOwner` `OWN-<partner code>` + OWNER/AGENT history + initial `GATE_OUT` movement), `backfillContainerRegisters` in `src/services/containers.mjs`.
- Wired into: `createBooking`, `createFreightBooking`, `updateShippingDocuments`, `postContainerOperation` (registers job containers, logs `LOADING` for stuffing / `DISCHARGE` for destuffing per container), seed end, server startup.
- API: `POST /api/containers/attach`, `POST /api/containers/backfill`; `GET /api/containers?job_no=...`; `GET /api/shipments/:id` now includes `containers`.
- UI: Containers register shows an **Owner** column and a "Sync from bookings" card; shipment sheet has a **Containers (n)** tab.
- Live DB result: 2 demo containers auto-registered on startup (`MSCU7788123` -> `OWN-VEN-MSC`, SHP-3001; `MAEU4455661` -> `OWN-VEN-MAERSK`, SHP-3003).

### 2.7 Documentation — DONE (this commit)
- `AGENTS.md` (working guide + decision log + quirks), `PROGRESS.md` (this file), `ROADMAP.md` (next phases), updated `README.md`.

## 3. Earlier features (still passing)

- Double-entry GL with immutable posted vouchers, reversals, approval matrix (>= USD 2,500 base), period locks, audit log.
- Credit control gate (open AR + unbilled WIP + new exposure) with manager override on booking and DO release.
- Event engine: BOOKING, VESSEL_DEPARTURE/AIR_UPLIFT (WIP + accrual), VENDOR_BILL (accrual reversal + >5% variance flag), AR invoicing with VAT 5% and pass-through outlays.
- Settlement engine: receipts/payments, partial allocation, advances, discounts, WHT, bank charges, short-pay disputes, realized FX, approval routing.
- Inter-office charges/settlements/reconciliation, sub-agent SOA + netting, profit share.
- Reports: TB, P&L, BS, cash flow, shipment profitability, AR/AP aging, tax/VAT, HQ consolidation.
- Bank statement import (CSV/MT940) + fuzzy auto-reconciliation; anomalies/guardrails.
- AI document extraction (PDF/XLSX/TXT) with confidence scores and NL command parsing.
- Container management: depots, master, movements, agent tasks, branch summary, reports (global stock by branch/country/region/continent, booking projection & sourcing decision, agent stock, owners report, movement status, owner containers, container journey timeline).
- Container owners: owner register, charges/refunds, settlements, stock return, statement.
- **Production authentication & RBAC**: scrypt password hashes, opaque session tokens, lockout, CSRF protection, security headers, user management.
- 9 container tabs: Containers, Movements, Depots, Agent tasks, Owners & refunds, DEM/DET slabs, Damage & repair, Branch summary, Reports.

## 4. Verification log (latest run)

| Check | Command | Result |
|---|---|---|
| Acceptance suite (15 DB/API + FX reciprocal + Security + Zero-cost edition + Lease accrual + First-run admin claim + Free-time det-exposure + Owner statement PDF/CSV export + Acquisition cost posting + Playwright E2E) | `npm test` | **24/24 passed** |
| Browser smoke of all Operations + Container Management forms incl. real login + first-run claim assertions | `npm run smoke:ops` | **PASS** (screenshots refreshed in `preview/`, incl. `container-global-stock.png`, `container-journey.png`, `container-projection.png`, `container-acquisition.png`, `container-dropoff.png`; acquisition block: one-way fee → owner charge OWF, purchase 3,200 parked `PENDING_APPROVAL`, drop-off window `as_of 2026-03-01` → `OVERDUE`) |
| Live server | `http://127.0.0.1:3000/api/health` | 200 OK, DB `erp/data/pgdb_live`; `bootstrap-status` -> `{"first_run":false,"admin_password_set":true,"needs_setup":true,"claim_available":true}`; initial-password session gets 428 on `/api/meta`; claim button + modal visible on the sign-in screen |

Notes from the last round of fixes:
- Login failure counter is committed inside the login transaction so a 401 response no longer rolls back the lockout state.
- Security check reads the spawned server's on-disk DB file (`openDb(dbDir)`) for ground-truth assertions about sessions/password hashes/login log; the in-memory PGlite used by the test process is not reliable for cross-process state checks.
- Initial passwords are hashed at first startup via `ensureSeedCredentials` (random one-time, or `ADMIN_INITIAL_PASSWORD` for `admin`; `DEV_DEMO_PASSWORDS=1` only for tests); every seeded account has `must_change_password=TRUE` and is forced to set a personal password on first UI login.
- Governance view is rendered to `#view-governance` and includes Users & roles, role permissions table, Change my password and active sessions (ADMIN only).
- `do` is a reserved SQL word — table aliases must not use it (global stock query uses `doff`).
- ~~Acquisition cost (`PURCHASE` price, one-way fee, exchange value) is recorded on the container only; no GL/owner-charge posting yet~~ — **done** (§2.19): purchase/exchange cost is capitalised to 1400 Container Fleet (cash 1220 / credit 2100, ≥ 2,500 parks for approval); one-way fee posts a `LEASE_RENT` TO_OWNER owner charge (`OWF`) with optional Job COST; `LEASE` containers stay on the lease accrual job. Exchange differences are not posted separately yet (exchange value = `acquisition_cost`, capitalised like a purchase).
- Backfill query does not reference a non-existent `shipment_booking_details.id`.
- Smoke registers its own test owner against `VEN-EMIR` because `VEN-MSC` is auto-registered as owner from seeded bookings.
- E2E waits for the shipment sheet content (`LIVE MARGIN`) and closes Chromium in `finally` (prevents Windows hangs on failure); it now also waits for the settlement matrix content instead of a fixed 300 ms sleep.

## 5. Open questions — answered

| Question | Answer |
|---|---|
| Create `AGENTS.md`, `PROGRESS.md`, `ROADMAP.md`? | Yes — all three created in this commit (repo root `erp/`). |
| Finish, test and commit uncommitted work first, or start with Booking -> Containers link? | Both are done: work was tested and committed as `6a43301`, and the Booking -> Containers link is implemented and verified. |
| Should a SEA booking with a container no auto-create `cntr_containers`? Which defaults? | Yes, automatic. Owner = explicit `owner_partner_id` else booking `carrier_id` (auto-registered as `OWN-<code>`); agent = optional `current_agent_id`/`agent_id`; status = `AT_DEPOT` when a depot is supplied else `GATED_OUT`; writes partner history + a `GATE_OUT` movement. Manual "link/create" also available via `POST /api/containers/attach` / "Sync from bookings". |
| NVOCC: keep `OCEAN_FCL`/`OCEAN_LCL` or add `NVOCC_FCL`/`NVOCC_LCL`? | Keep `OCEAN_FCL`/`OCEAN_LCL` with HBL/MBL as-is. No change to the `shipments.service_type` CHECK constraint. Explicit NVOCC types remain an optional roadmap item. |
| How should authentication and user rights work? | **Production sign-in with user ID + password**: scrypt hashes, opaque session tokens, RBAC permission map (`read`, `write`, `gl.write`, `approve`, `master`, `users.manage`, `session.revoke`, `self`), user management UI under Governance. The old `X-User` header is removed. |

## 6. Known gaps / not implemented yet

- No explicit `NVOCC_FCL` / `NVOCC_LCL` service types (deliberately deferred; see `ROADMAP.md`).
- DEM/DET customer billing converts the slab-currency tariff into the Job currency with the `fx_rates` rate on/before the tariff end date (direct pair or exact 8dp reciprocal via `invRate()`); the converted amount is what is posted and invoiced, both amounts are stored on the application; no customer-side payment tracking beyond the standard AR open item. The owner leg stays in the slab currency (`cntr_owner_charges.currency`).
- Tariff slabs are seeded for 4 ports (AE/JEA, NL/ROT, SG/SIN, US/LAX); more ports/countries are added through the form or SQL.
- ~~No lease accrual automation~~ — **done** (§2.15): monthly period job accrues `daily_lease_rate × days`, idempotent per container/period.
- Global stock geography is derived from the container's current branch (office) country, falling back to its depot's branch; there is no per-container location-country override or container-level lat/long.
- Booking projection assumptions are USD per-day/per-unit defaults or historical-derived; the projection is a planning view only (it does not create containers, charges or POs).
- Container acquisition cost is metadata only (no asset capitalisation or owner charge); a container created by booking auto-registration has no acquisition origin until "Start container journey" adopts it (journey then shows a "registered, origin not recorded" event).
- Single-process PGlite (no server PostgreSQL deployment guide yet); `src/core/security.mjs` uses scrypt, so migrations are compatible with server PostgreSQL when the connection layer is swapped.
- `src/routes/` and `src/seed/` are empty placeholder directories (all routes live in `src/server.mjs`, seed in `src/seed.mjs`).
