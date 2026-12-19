# AGENTS.md — Working guide for AI coding agents

This file tells an AI agent (or a new developer) how this repository is built, how to change it safely, and how to verify work before committing. Read it together with `PROGRESS.md` (what is done) and `ROADMAP.md` (what is planned).

## 1. What this project is

**FreightLedger ERP** — an AI-native NVOCC / freight-forwarding ERP with an integrated double-entry general ledger.

- Runtime: **Node.js 22**, **Fastify 5**, **PGlite** (real PostgreSQL compiled to WASM) persisted on disk under `data/`.
- UI: single-page vanilla JS console in `web/` (no build step, no framework).
- Tests: Node script (`test/run-tests.mjs`) + Playwright browser smoke (`test/ops-forms-smoke.mjs`).
- Git remote: `https://github.com/CFI21/freightledger-erp` branch `main`.

## 2. Commands

```bash
cd erp
npm install
npm run seed          # seed default DB (data/pgdb_working); idempotent, skips if offices exist
npm start             # http://localhost:3000 (default DB data/pgdb_working)
npm test              # 27 acceptance checks (26 API/DB incl. Security + Zero-cost edition + Lease accrual + First-run admin claim + Free-time det-exposure + Owner statement PDF/CSV export + Acquisition cost posting + DEM/DET waiver + Damage repair approval + Multi-container jobs + Rate cards & tariff agreements + 1 Playwright E2E)
npm run smoke:ops     # browser smoke of every Operations / Container Management form (fresh DB)
```

Environment variables:

| Variable | Meaning |
|---|---|
| `ERP_DB_DIR` | Database directory (relative to `erp/`), e.g. `../../data/pgdb_demo1` |
| `PORT` / `HOST` | Listen address (default `3000` / `0.0.0.0`) |
| `LOG_LEVEL` | Fastify log level (`silent` in tests) |
| `SESSION_HOURS` | Session lifetime in hours (default `12`) |
| `COOKIE_SECURE` | Set to `1` to add `Secure` flag to the session cookie (recommended behind HTTPS) |
| `CORS_ORIGIN` | Comma-separated allowed origins for cross-origin API calls; empty = same-origin only |
| `LOGIN_MAX_FAILS` | Failed attempts before account lockout (default `5`) |
| `LOGIN_LOCK_MINUTES` | Lockout duration in minutes (default `15`) |

**Never delete or overwrite anything under `erp/data/*`.** The working database `data/pgdb_working` is the user's live demo data. For experiments use a new directory name (`ERP_DB_DIR=../../data/pgdb_tmp_<name>`) or the in-memory DB used by tests.

## 3. Repository map

```
erp/
  src/
    server.mjs                 Fastify app: every route wrapped in Db.tx(), static web/, startup seed + container backfill
    seed.mjs                   Demo master data + transactions (idempotent)
    core/
      db.mjs                   Db wrapper (tx.one/q/run/val), fail(status,msg), json()
      dec.mjs                  Exact BigInt decimal money: dec(), fmt(), rate(), fmtRate(), mulRate(), divRate(), sum(), today()
      gl.mjs                   Voucher lifecycle: draft/submit/approve/post/reverse, approval matrix, period locks, audit
      credit.mjs               Credit gate: open AR + unbilled WIP + new exposure, manager override
      security.mjs             Production auth/RBAC: scrypt hashes, hashed opaque session tokens, lockout, permission map
      masters.mjs              getOffice/getPartner/getShipment/getUser, idempotent()
    services/
      ops.mjs                  Quotes, shipments, charges, bookings (createBooking, createFreightBooking), milestones,
                               container operations, trade documents, WMS, fleet, payroll, credit notes, FX reval, bank recon
      events.mjs               Event outbox: BOOKING, VESSEL_DEPARTURE/AIR_UPLIFT, VENDOR_BILL, invoicing, job costing
      settlement.mjs           Receipts/payments, allocations, advances, FX, discounts/WHT/bank charges/disputes
      interoffice.mjs          Inter-office charge/settle/recon, sub-agent SOA, netting, profit share
      reports.mjs              Trial balance, P&L, balance sheet, cash flow, aging, tax, consolidation, profitability
      containers.mjs           Depots, container master, movements, agent tasks, partner history, owner-container view,
                               auto-registration (attachContainerToJob / backfillContainerRegisters / ensureOwner),
                               global stock, container journey, job container list (normalizeContainerList / containerListText /
                               setJobContainers / detachContainerFromJob / listJobContainers / syncJobContainerSummary)
      container_projection.mjs Booking projection & sourcing decision (demand vs available stock, surplus/shortfall, lease/rent/one-way/purchase)
      container_owners.mjs     Owner register, owner charges (TO_OWNER/FROM_OWNER), settlements, stock return, statement
       lease_accrual.mjs        Monthly lease-rent accrual job: previewLeaseAccrual / postLeaseAccrual (idempotent per period+container),
                                leaseAccrualReport, leaseSummaryForOwner (owner statement "lease accrued vs charged")
       container_acquisition.mjs Acquisition cost posting (postContainerAcquisitionCost / previewAcquisitionCost: PURCHASE/EXCHANGE -> 1400 asset;
                                ONE_WAY -> LEASE_RENT TO_OWNER owner charge via OWF), oneWayDropOffAlerts, acquisitionCostRegister, syncAcquisitionPosting
      detention_demurrage.mjs  DEM/DET slabs, quote, preview/apply applicable tariff (DTA- applications), owner posting
      container_damage.mjs     Damage/repair records with payer/collector roles, posting, summary by owner/agent
      copilot.mjs              NL command -> draft voucher + NVOCC skills (container status, tariff, stock, statements, HBL, damage)
      ai_extract.mjs           PDF/XLSX/TXT extraction, field mapping, NL parse, partner fuzzy match
      ai_free.mjs              Zero-cost AI layer: offline rule parser first, optional free Gemini Flash fallback (GEMINI_API_KEY), aiStatus()
    db/
      schema.sql               Core schema
      coa_seed.sql             Chart of accounts, charge codes, free-time slabs
      logic.sql / logic_margin.sql / logic_views.sql   Triggers, margin guard, views
      pool.mjs                 openDb/openMemoryDb; SCHEMA_FILES + MIGRATION_FILES
      <migration>.sql          Additive migrations (see section 5)
    auth/
      auth_sessions.sql        Users password fields, auth_sessions, auth_login_log
  web/
    index.html, app.js, app.css  Keyboard-first SPA (state, refresh(), formModal(), opCard(), resultModal())
  Dockerfile, docker-compose.yml, Caddyfile, .env.example   Production deploy (Node 22 image, Caddy HTTPS, volume at /app/data)
  render.yaml                 Render free-tier Blueprint (free plan, HTTPS *.onrender.com, ADMIN_INITIAL_PASSWORD / GEMINI_API_KEY sync:false)
  test/
    run-tests.mjs              27 acceptance checks (26 API/DB incl. Security + Zero-cost edition + Lease accrual + First-run admin claim + Free-time det-exposure + Owner statement PDF/CSV export + Acquisition cost posting + DEM/DET waiver + Damage repair approval + Multi-container jobs + Rate cards & tariff agreements + 1 Playwright E2E)
    ops-forms-smoke.mjs        Full browser smoke incl. containers, owners, DEM/DET, free-time expiry alerts, damage, copilot skills
  preview/                     Screenshots produced by the smoke test (committed)
  README.md, AGENTS.md, PROGRESS.md, ROADMAP.md
```

## 4. Core invariants (do not break)

1. **Job ID spine** — `shipments` is the Job ID every operational and financial record hangs off: `shipment_charges`, `shipment_milestones`, `shipment_events`, `bookings`, `shipment_booking_details`, `wh_operations`, `cntr_containers.shipment_id`, `cntr_movements.shipment_id`, owner charges, DEM/DET applications, damage records.
2. **Money is BigInt 4-dp** — use `dec()`, `fmt()`, `rate()`, `fmtRate()`, `mulRate()`, `divRate()`, `invRate()` from `core/dec.mjs`. Never use JS floating point for amounts. SQL columns are `NUMERIC(18,4)`; `dec()` understands raw SQL numeric strings. `mulRate(amount, r)` takes a raw 4-dp amount (text/number), **not** a scaled BigInt from `dec()`; pass `fmt(dec(total))`.
3. **Double-entry** — posted vouchers are immutable; corrections are mirror reversals. DB triggers enforce balanced vouchers and period locks. All GL changes go through `core/gl.mjs`.
4. **Margin guard** — trigger `trg_shipment_charge_margin` (`logic_margin.sql`) rejects at COMMIT when ESTIMATED `COST` exceeds ESTIMATED `SELL` (base USD) on a job. Posting a large owner cost (e.g. demurrage) to a job needs enough estimated sell on that job.
5. **Charges need a mapped account** — `addShipmentCharge` rejects charge codes without a revenue/cost account. `DEM`/`DET` cost account is `5110`; `REP` (damage/repair) was added in `container_damage_repair.sql`.
6. **Every API route is one transaction and permission-checked** — `api()` in `server.mjs` runs the handler inside `db.tx()`, resolves the user from the session token (Bearer or `fl_session` cookie), enforces `permissionFor(method, path)` via `can(role, perm)`, and maps `fail(status, msg, extra)` to JSON errors. There is no `X-User` header bypass in production; the old header is ignored.
7. **Additive migrations only** — new tables/columns go in a new `src/db/*.sql` file added to `MIGRATION_FILES` in `src/db/pool.mjs`, written with `IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`. Never edit `schema.sql` in a way that changes the schema signature unless a rebuild is intended (it wipes the `app` schema when the signature changes). Never wipe data.
8. **Owner stock vs agent stock** — `cntr_containers.owner_partner_id` is the lessor, `current_agent_id` the holding agent, `owner_stock_since` is set when returned to owner stock (agent cleared). `v_owner_containers` view exposes `owner_code` / `agent_code` / current status.
9. **Partner change history** — every movement or stock return that changes OWNER or AGENT writes a `cntr_partner_history` row (from → to, movement id, notes). New flows that change owner/agent must call `recordPartnerChange` (or go through `postMovement` / `returnToOwnerStock`).

## 5. Migrations (order matters)

`MIGRATION_FILES` in `src/db/pool.mjs`:

1. `booking_ext.sql` — `shipment_booking_details` (mode/direction specific reference data)
2. `booking_modes.sql` — widens mode CHECK on booking details
3. `trade_documents.sql` — `trade_documents`
4. `container_management.sql` — `cntr_depots`, `cntr_containers`, `cntr_movements`, `cntr_agent_tasks`
5. `container_owner.sql` — `owner_stock_since`, `cntr_owners`, `cntr_owner_charges`, `cntr_owner_settlements(_lines)`
6. `container_partner_history.sql` — `cntr_partner_history`, view `v_owner_containers`
7. `demurrage_detention.sql` — `cntr_det_slabs` (seeded AE/JEA, NL/ROT, SG/SIN, US/LAX), DEM/DET cost account `5110`
8. `detention_tariff_apply.sql` — `cntr_det_slabs.unlocode`, `cntr_det_applications`
9. `container_damage_repair.sql` — `cntr_damage_repairs`, charge code `REP`
10. `det_customer_billing.sql` — `bill_to`, `customer_id`, `customer_charge_id`, `customer_amount`, `customer_currency` on `cntr_det_applications`
11. `geo_regions.sql` — `geo_country_map` (country -> region -> continent reference, ~95 countries) for the global stock report
12. `container_journey.sql` — acquisition origin on `cntr_containers`: `acquisition_type` (PURCHASE|EXCHANGE|LEASE|ONE_WAY), `acquisition_date`, `acquired_from_partner_id`, `acquisition_location`, `acquisition_ref`, `acquisition_cost`, `acquisition_currency`, `return_office_id`, `journey_started_at`
13. `auth_sessions.sql` — adds `users.password_hash`, `must_change_password`, `failed_login_count`, `locked_until`, `last_login_at`; creates `auth_sessions` (hashed session tokens) and `auth_login_log` (audit). Production login replaces the old `X-User` header.
14. `det_customer_fx.sql` — `customer_tariff_amount`, `customer_tariff_currency`, `customer_fx_rate` on `cntr_det_applications`; backfills existing rows (`customer_tariff_amount = customer_amount`, `customer_tariff_currency = customer_currency`, `customer_fx_rate = 1`).
15. `lease_accrual.sql` — `cntr_owners.lease_start_date` (optional contract start; falls back to `acquisition_date` → `owner_stock_since` → first movement date) and `cntr_lease_accruals` (period, owner, container, shipment, agent, office, holding_start/end, days, daily_rate, amount, currency, charge_id → `cntr_owner_charges`, `UNIQUE (period, container_id)`).
16. `container_acq_cost.sql` — `cntr_containers.acquisition_posting_status`, `acquisition_voucher_id`, `acquisition_posted_at`, `acquisition_owner_charge_id`, `one_way_dropoff_flagged_at`; accounts `1400` Container Fleet (ASSET) and `5175` Container Lease & One-way Cost (COGS); charge code `OWF` One-way Lease Fee (rev 4140, cost 5175).
17. `demurrage_waiver.sql` — `cntr_det_applications.waiver_status` (`NONE|REQUESTED|APPROVED|REJECTED`), `waiver_mode`, `waiver_requested_amount`, `waiver_approved_amount`, `waiver_original_amount`, `waiver_reason`, `waiver_requested_by/at`, `waiver_decided_by/at`, `waiver_note`, `waiver_voucher_id`, `waiver_journal` JSONB.
18. `damage_approval.sql` (last) — `app_settings(key, value, updated_at)` seeded `damage_approval_threshold_usd = 1000`; `cntr_damage_repairs.approval_status` (`NOT_REQUIRED|PENDING|APPROVED|REJECTED`), `approval_amount_usd`, `approval_threshold`, `approval_requested_by/at`, `approval_decided_by/at`, `approval_note`.

**Lease accrual note:** `POST /api/containers/lease-accrual` requires the `approve` permission (ADMIN/MANAGER). For every leased container with `daily_lease_rate > 0` (not OWNED, not PURCHASE/EXCHANGE, not RETIRED) it posts one `LEASE_RENT` `TO_OWNER` charge (`reference_no = LEASE-<YYYY-MM>-<container_no>`, `charge_date` = period end, `due_date` = + `payment_terms`, `charge_code` default `STOR`) and pushes a COST line to the Job when the container is on one. A second run for the same period returns `posted: 0, already_accrued: N`. The current month accrues only up to today; future months are 422. `GET /api/containers/lease-accrual/report` gives `total_accrued` vs `total_charged_lease`; `ownerStatement` returns `lease_accrued_vs_charged`.

**FX note:** `fxRate(tx, from, to, date)` (`core/gl.mjs`) returns the latest `fx_rates` row on/before the date, or the reciprocal (`invRate()` in `core/dec.mjs`, 1/rate rounded half-up at 8dp) when only the reverse pair exists. Customer DEM/DET billing converts the slab-currency tariff into the Job currency with `fxRate(tariff → job, end_date)` and stores both sides on the application. `addShipmentCharge` accepts `doc_currency` (default Job currency), `doc_fx_rate` (default 1) and `base_fx_rate`.

`openDb()` runs `ensureSchema()` (core schema) then all migrations on every start; `openMemoryDb()` runs them for tests.

## 6. API surface (grouped)

All routes live in `src/server.mjs` (`GET(...)` / `POST(...)` helpers). Groups:

- Masters/meta: `/api/health`, `/api/meta`, `/api/open-items`, `/api/advances`, `/api/credit/check`
- Sales: `/api/quotes`, `/api/shipments`, `/api/shipments/:id` (returns `containers` + `container_list { count, text }`), `/api/shipments/:id/containers` (GET list / POST replace the job's container list), `/api/shipments/:id/containers/:container_no` (DELETE = detach), `/api/shipments/:id/charges`, `/invoice`, `/bookings`, `/release-do`, `/events`, `/costing`, `/api/bookings/freight`, `/api/bookings`
- GL: `/api/vouchers*`, `/api/periods/:period/lock`, `/api/audit`
- Settlement: `/api/settlements/*`, `/api/advances/:id/apply`
- Inter-office / sub-agents: `/api/interoffice/*`, `/api/subagents/*`
- Logistics: `/api/logistics/milestones`, `/container-operations`, `/documents`, `/trade-documents`
- Containers: `/api/containers` (+ `?job_no=`, `?office_id=`, `?status=`), `/depots`, `/movements`, `/tasks`, `/tasks/:id/status`, `/branch-summary`, `/attach`, `/backfill`
- Owners: `/api/containers/owners`, `/owner-charges`, `/owner-settlements`, `/owner-stock-return`, `/owner-statement`, `/owner-statement.html`, `/owner-statement.csv`, `/owner-statement/export?format=html|csv`, `/agent-stock`, `/global-stock`, `/movement-status`, `/partner-history`, `/owner-containers`
- Container registers: `/api/containers/export?register=containers|owner-containers|movements|owner-charges|partner-history` (CSV download, read permission)
- Planning: `/api/containers/booking-projection` (`from_date`, `to_date`, `holding_days`, optional assumption overrides)
- Journey: `/api/containers/journey/start`, `/api/containers/journey/:id`
- Acquisition cost / one-way drop-off: `GET/POST /api/containers/acquisition-cost` (register / post), `POST /api/containers/acquisition-cost/preview`, `GET/POST /api/containers/one-way-dropoff` (`as_of`, `within_days`, `allowed_days`, `include_all`, `flag`, `office_id`)
- DEM/DET: `/api/containers/det-slabs`, `/det-quote`, `/det-owner-charge`, `/det-preview`, `/det-apply` (returns `customer_fx: { tariff_currency, tariff_amount, job_currency, amount, fx, converted }` when `bill_to` is `CUSTOMER`/`BOTH`), `/det-applications` (incl. `customer_tariff_amount`, `customer_tariff_currency`, `customer_fx_rate`, `waiver_status`, `waiver_approved_amount`), `/det-applications/:id/invoice`, `/det-applications/:id/waive` (maker request), `/det-applications/:id/waive/approve` and `/waive/reject` (manager, `approve` permission), `GET /det-waivers` → `{ pending, audit }` (audit reads `voucher_audit_log` rows `DET_WAIVER_%`), `/det-exposure` (GET/POST; `within_days`, `as_of`, `charge_type`, `include_all`, `office_id`, `limit`)
- Damage: `/api/containers/damage-repairs`, `/damage-repairs/:id/post`, `/damage-repairs/:id/approve`, `/damage-repairs/:id/reject`, `GET /damage-approvals` → `{ pending, threshold_usd: "1000.0000" }`, `/damage-summary`
- WMS / fleet / payroll / FX / bank / reports / dashboard / anomalies
- AI: `/api/ai/extract`, `/api/ai/documents`, `/api/ai/draft` (copilot), `/api/ai/confirm`, `/api/ai/parse-command`
- Auth: `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`, `/api/auth/change-password`, `/api/auth/sessions`, `/api/auth/sessions/:id/revoke`, `/api/auth/users`, `/api/auth/login-log`
- Rate cards: `GET/POST /api/rate-cards`, `GET /api/rate-cards/:id`, `POST /api/rate-cards/:id/cancel`, `POST /api/rate-cards/preview` (prefill preview for a prospective job payload), `POST /api/shipments/:id/rate-cards` (apply; `replace:true` re-books), `GET /api/shipments/:id/rate-card-preview`

## 7. Service conventions

- `POST /api/auth/login` returns `{ token, expires_at, user }` and sets an `HttpOnly; SameSite=Strict` cookie `fl_session`; send the token as `Authorization: Bearer <token>` or rely on the cookie.
- Permission map (`src/core/security.mjs`): `read` (all roles), `write` (ADMIN/MANAGER/ACCOUNTANT/OPERATOR), `gl.write` (ADMIN/MANAGER/ACCOUNTANT), `approve` (ADMIN/MANAGER), `master` (ADMIN/MANAGER), `users.manage` (ADMIN only), `session.revoke` (ADMIN/MANAGER), `self` (change own password). ADMIN implicitly passes all checks.
- `GET /api/auth/me` is public so the SPA can detect an existing cookie session; `/api/health` is public and returns minimal data only when anonymous. All other `/api/*` routes require a valid session.
- User management is on the **Governance** view (`7`): create user, edit role/office/active status, reset password (forces `must_change_password` on next login), view active sessions. Only ADMIN can manage users; MANAGER can view sessions.
- Failed login attempts are counted per user; after `LOGIN_MAX_FAILS` the account is locked for `LOGIN_LOCK_MINUTES`. IP+username in-memory throttle blocks at 10 attempts / 15 min. Every login (success or failure) is written to `auth_login_log`.
- Lookup helpers: `getShipment(tx, idOrJobNo)`, `getPartner(tx, idOrCode)`, `getOffice(tx, idOrCode)` throw 404 via `fail`.
- Optional inputs use `nullIf(v)`, `intOrNull(v)`, `upperOr(v, fallback)`.
- Charges: `addShipmentCharge(tx, shipmentIdOrJob, { charge_code, layer: 'SELL'|'COST', qty, unit_rate | amount, description, vendor_id, source_type }, user)` defaults `charge_type` to `ESTIMATED`.
- Owner charges (`container_owners.mjs`): `TO_OWNER` = money owed to owner -> job COST line; `FROM_OWNER` = recovery/refund from owner -> job SELL line. Optional `push_to_job`.
- **Auto-registration**: `attachContainerToJob(tx, { container_no, shipment_id, container_type, owner_partner_id, current_agent_id, ... }, user)` creates/links the container, calls `ensureOwner` (`OWN-<partner code>`), records OWNER/AGENT history and (by default) posts a `GATE_OUT` movement. It is called from `createBooking`, `createFreightBooking`, `updateShippingDocuments`, `postContainerOperation` (via `registerJobContainers`) and `backfillContainerRegisters` (seed end + server start). Container numbers are parsed with `parseContainerNumbers` (`/^[A-Z]{2,5}\d{4,8}$/`). `registerJobContainers` prefers `p.containers` (array or `NUMBER [TYPE] | SEAL | NOTE` text, via `normalizeContainerList`, which throws 422 on invalid tokens) and falls back to the free-text `container_no` / `shipment.container_no` summary; an empty list simply means no containers.
- **Multi-container jobs (Phase 4.5)**: the job's container list IS `cntr_containers WHERE shipment_id = :id` (no separate table). `shipments.container_no` is a derived summary (`"A, B, C"`, first type in `container_type`) kept in sync by `syncJobContainerSummary` inside `attachContainerToJob` / `setJobContainers` / `detachContainerFromJob`. Never treat `shipments.container_no` as the source of truth. `setJobContainers(tx, { shipment_id, containers }, user)` attaches new numbers, updates type/seal/notes of existing ones and detaches (sets `shipment_id = NULL`) the ones missing from the list; `detachContainerFromJob` refuses (409) when a `REQUESTED` DEM/DET waiver is open on a container.
- DEM/DET apply: `previewContainerTariff` / `applyDetentionDemurrageTariff` resolve country/port from explicit input -> job `pol`/`pod` UN/LOCODE -> single port of country, and free time from the container `free_until` (or request). Dates may come back from PGlite as JS `Date` — always normalise with `dateOnly()`. `bill_to` is `OWNER` (default: owner charge COST/SELL, optional push to Job ID), `CUSTOMER` (SELL `DEM`/`DET` WIP charge on the Job ID) or `BOTH`. `shipment_id` may be an id or Job number and is always resolved to the numeric id. `invoiceDetentionApplication` (`POST /api/containers/det-applications/:id/invoice`) bills only the customer leg via `invoiceShipment({ charge_ids, skip_outlays: true })`.
- Damage/repair: payer/collector roles `OWNER | AGENT | COMPANY`; COMPANY -> `REP` COST/SELL on the job; OWNER -> owner charge (`REPAIR` FROM_OWNER / `DAMAGE` TO_OWNER); AGENT -> agent receivable/payable. Posting sets status `SETTLED`.
- Free-time exposure: `freeTimeExposure(tx, p)` prices each container's DEM/DET legs from `cntr_det_slabs`; port resolved from job POL/POD UN/LOCODE hints, then single country port, else skipped with a `pricing_note`. Excluded statuses: `RETIRED`, `EMPTY_RETURNED`. UPCOMING containers are omitted unless `include_all` is set. Use `GET /api/containers/det-exposure` or `POST` with the same params.
- Global stock: `globalStockReport(tx, q)` aggregates non-retired containers by continent -> region -> country -> branch; geography comes from the container's current office country (fallback: depot's office country) via `geo_country_map`; unmapped codes fall into `UNK` / `UN`. Availability buckets: **available** = `AVAILABLE | AT_DEPOT | EMPTY_RETURNED`, **allocated** = `GATED_OUT | IN_TRANSIT | AT_CUSTOMS | AT_FACILITY`, **blocked** = `HOLD | DAMAGED`; also tracks `in_owner_stock` (`owner_stock_since`), `available_in_stock`, `with_agent`. Optional query filters: `office_id`, `country_code`, `region_code`, `continent_code`, `status`.
- Booking projection: `bookingProjection(tx, params)` (`src/services/container_projection.mjs`) reads open container demand for the window and available stock from `cntr_containers` (+ `geo_country_map`), returns `{ params, assumptions, summary: { demand, assigned, to_source, available_now, expected_releases, surplus, shortfall, coverage_pct }, by_month, by_continent, by_country, by_branch, by_type, recommendations:[{ office_code, container_type, open, available, surplus, shortfall, decision: 'USE_STOCK'|'LEASE'|'RENT'|'ONE_WAY'|'PURCHASE', costs, reason }] }`. Planning only — no writes.
- Acquisition cost posting (`src/services/container_acquisition.mjs`): `postContainerAcquisitionCost(tx, { container_id|container_no, method?: 'CASH'|'CREDIT', bank_account_code?, posting_date?, due_date?, reference_no?, push_to_job?, charge_fee?, notes?, force? }, user)` — needs `gl.write`. `PURCHASE`/`EXCHANGE` → idempotent `JOURNAL` voucher (`source_module: 'CONTAINER_ACQ'`, key `acq:<id>:<type>`) Dr **1400** / Cr **1220** (or `bank_account_code`) or **2100** when `CREDIT`; a voucher ≥ USD 2,500 base parks as `PENDING_APPROVAL` and the container is marked `PENDING_APPROVAL` until `/api/vouchers/:id/approve|post` runs `syncAcquisitionPosting(tx, voucherId)`. A `POSTED` container → 409 (`already posted (voucher #N)` / `one-way fee … already charged (owner charge #N)`); a parked one → 409 (`waiting for approval … approve that voucher instead of posting again`); `force: true` bypasses the already-posted guard. `ONE_WAY` → `createOwnerCharge` `LEASE_RENT` `TO_OWNER` `charge_code: 'OWF'`, `reference_no` default `OWF-<container>`, `push_to_job` default true (Job COST on account 5175); fee = `acquisition_cost` or `daily_lease_rate × days` when cost is 0. `LEASE` → `NOT_APPLICABLE`. Pushing a COST line to a job with no remaining estimated sell margin is refused by `trg_shipment_charge_margin` — tests use a fresh job or `push_to_job: false`.
- One-way drop-off: `oneWayDropOffAlerts(tx, { as_of?, within_days? (default 7), allowed_days? (default 14), flag?, include_all?, office_id? })` lists `ONE_WAY` containers with `return_office_id`, not `RETIRED`; due date = `acquisition_date + allowed_days`; buckets `OVERDUE` / `DUE_SOON` / `AT_DROP_OFF` (currently at the return branch; `arrived_at_dropoff`) / `UPCOMING` (hidden unless `include_all`). `anomalies(tx)` emits `ONE_WAY_DROPOFF_OVERDUE` (HIGH) and `ONE_WAY_DROPOFF_DUE_SOON` (MEDIUM). `acquisitionCostRegister(tx, { status, office_id, limit })` feeds `#acqCostCard`.
- Container journey: `startContainerJourney(tx, p, user)` opens the journey at acquisition — `PURCHASE` / `EXCHANGE` set `owner_type = 'OWNED'` (partner stored as `acquired_from_partner_id`, never as owner); `LEASE` / `ONE_WAY` set `owner_type = 'LEASED'`, require a lessor partner and call `ensureOwner`; `ONE_WAY` stores `return_office_id` (drop-off branch); cost is `acquisition_cost`/`acquisition_currency`; posting is a separate step (`postContainerAcquisitionCost`). `startContainerJourney` does **not** persist `shipment_id` on the container — `UPDATE cntr_containers SET shipment_id=…` yourself when a one-way fee must push to a Job. Works for a new container or adopts an existing one without an acquisition (`409` if journey already started); records OWNER/AGENT partner history. `containerJourney(tx, ref)` (id or container no) returns `{ container, acquisition, current, timeline, counts }`; the timeline is derived (acquisition event + movements + partner history excluding the acquisition note + owner charges + DEM/DET applications + damage records) sorted by date; `acquisition` carries `posting_status`, `voucher_no`, `owner_charge_ref`. Avoid SQL aliases that are reserved words (`do`, etc.) — PGlite rejects them.
- Container exports: `ownerStatementCsv` / `ownerStatementHtml` (`src/services/container_exports.mjs`) build a printable owner statement of account from `ownerStatement` data. The HTML is rendered in an iframe (Print/Save-as-PDF via `window.print()`, no inline scripts outside `onclick`); CSV is UTF-8 BOM with CRLF, RFC 4180 quoting and formula-injection guard. `containerRegisterCsv` exports `containers`, `owner-containers`, `movements`, `owner-charges` or `partner-history`. Raw Fastify routes set `Content-Disposition` / `Content-Length` / `Content-Type` for downloads.

## 8. Frontend conventions (`web/app.js`)

- Single file SPA. Global `state` object holds lists loaded by `refresh()`; call `await refresh()` after mutations.
- Authentication: `boot()` probes `/api/auth/me`; if no session, the login overlay (`#login-card`) is shown. After `POST /api/auth/login` the server returns a Bearer token and sets an `HttpOnly; SameSite=Strict` cookie; the SPA stores the user in `state.me` and calls `afterLogin()`. If any API call returns 401, `showLogin()` brings the user back to the sign-in screen.
- `pwdModal(forced)` is used for both voluntary password changes and the forced `must_change_password` flow; forced mode has no Cancel button.
- Views switched by `setView(name)`; keyboard shortcuts `1`–`9` (containers = `9`, operations = `8`, shipments = `2`, settlement = `4`, governance = `7`).
- Building blocks: `formModal(title, fields, onSubmit, submitLabel)` (awaits `refresh()` then shows `resultModal`), `opCard(id, title, desc, label)`, `resultModal(title, result)`, `toast(msg, type)`, `money()`, `esc()`.
- Field descriptors: `{ id, label, type: 'select'|'date'|'number'|'textarea', options: [[value, label]], value }`.
- Operations view: tabs `[data-optab]`, cards `opCreateJob`, `opMilestone`, `opContainerOp`, `opDocs`, `opTradeDoc`, etc.
- Governance view (`7`) now contains **Users & roles** and a **Role permissions** table. ADMIN can create users, edit role/office/active status, reset passwords and view active sessions. All signed-in users can change their own password.
- Container view: tabs `[data-cntrtab]` = `containers`, `movements`, `depots`, `tasks`, `owners`, `det`, `damage`, `branches`, `reports` (9 tabs). Cards: `cntrNew`, `cntrJourneyStart`, `cntrBackfill`, `cntrAcqPost`, `cntrAcqPreview`, `cntrMove`, `cntrDepot`, `cntrTask`, `cntrOwnerNew`, `cntrOwnerCharge`, `cntrOwnerSettle`, `cntrOwnerReturn`, `cntrOwnerStatement`, `cntrDetQuote`, `cntrDetCharge`, `cntrDetPreview`, `cntrDetApply`, `cntrDetSlab`, `cntrDamageNew`; row actions `.taskAct`, `.dmgPost`, `.detInvoice`, `.cntrJourney` (opens `journeyModal(journey)`). Reports tab starts with the **Global container stock & availability** card `#globalStockCard` (KPI cards, status mix, tables by continent / region / country / branch) fed by `state.cntrGlobalStock`, followed by the **Booking projection & sourcing decision** card `#bookingProjectionCard` (KPI cards, sourcing mix, monthly table, recommendations; "Projection settings" form modal -> `formModal`) fed by `state.cntrProjection`.
- Shipment sheet: inline charge form `#chargeForm` (`#chCode`, `#chLayer`, `#chDesc`, `#chQty`, `#chRate`, `#chAmount` auto = qty × rate, `#chCcy`, `#chVendor`, `#btnCharge`), tabs `[data-tab]` = `charges`, `containers`, `timeline`, `docs`.
- Copilot command bar posts `/api/ai/draft`; NVOCC skills return `{ skill, message, ... }` (`nvocc_container_tariff`, `nvocc_booking_projection`, `nvocc_container_journey`, `nvocc_damage_repair`, `nvocc_container_status`, `nvocc_global_stock`, `nvocc_agent_stock`, `nvocc_owner_containers`, `nvocc_owner_statement`, `nvocc_job_house_bill`). The booking-projection check must stay **before** the global-stock check (it mentions "available stock"), the global-stock check must stay **before** the agent-stock check, and the journey check before the generic container-status check.

## 9. Testing rules

- `npm test` — 27 checks: DB constraint, immutability, credit gate, accrual/variance, settlements/FX, SOA netting, inter-office elimination, TB/BS/P&L, aging, idempotency, FX rate lookup (direct + 8dp reciprocal), bank recon, AI extraction, **auth/RBAC/lockout/security headers/cookie/user management**, zero-cost AI edition, lease accrual, **first-run admin claim + 428 forced password-change gate + env-password unlock**, owner statement PDF/CSV export, acquisition cost posting + one-way drop-off alerts, multi-container jobs, **rate cards & tariff agreements** (validation, matching by lane/container/validity/partner, per-container / per-kg / W_M pricing, min charge, FX conversion + missing-FX warning, booking prefill with manual precedence, apply/replace/cancel), and one Playwright E2E. All must pass.
- Because every seeded account starts with `must_change_password=TRUE` and the server returns 428 `PASSWORD_CHANGE_REQUIRED` for all other API calls until the password is changed, API-level tests must first `POST /api/auth/change-password` for each user they sign in with (see the Security check in `run-tests.mjs`). Browser tests close the forced "Set a new password before continuing" modal (`.modal` z-index 220 sits above `.login` z-index 200).
- `npm run smoke:ops` — starts a fresh server on a random port with a fresh DB `data/pgdb_ops_smoke_<ts>`, signs in with user ID + password (forced password change), then drives every Operations form and the full Container Management flow (depot, container, movement, journey, acquisition cost preview/post + drop-off window filter, task, owner, charges, settlement, stock return, statement, printable owner statement + CSV + register export, partner history, owner containers, reports, DEM/DET quote/charge/preview/apply/slab, damage record/post/summary, copilot skills) and saves screenshots in `preview/` (incl. `container-acquisition.png`, `container-dropoff.png`).
- Playwright gotchas: server startup on a fresh DB takes ~15–20 s (poll `/api/health` up to 60 s); always wait for content with `waitForFunction` / `waitFor`, not fixed sleeps; wrap browser usage so `browser.close()` runs in `finally`; do not read a fetch `Response` body twice.
- Fresh-DB tests must not rely on exact auto-increment ids of owners/containers — look records up by code (e.g. `owner_code === 'OWN-VEN-MSC'`). Note that seeding auto-registers `VEN-MSC` and `VEN-MAERSK` as container owners, and smoke's one-way journey auto-registers `OWN-VEN-ROTTERDAM` (partner 10), so a test registering a brand-new owner must use a partner that is neither a booking carrier nor used by a lease journey (smoke uses partner 8 `VEN-EMIR`).
- Chromium `innerText` reflects CSS `text-transform: uppercase`; `waitForFunction` text checks must be case-insensitive (`.toLowerCase().includes(...)`) or use a regex.
- After changing backend or `web/app.js`, run both `npm test` and `npm run smoke:ops` before committing.

## 10. Git workflow

- Commit directly on `main` with a short `Feat: ...` / `Fix: ...` message, then `git push origin main`.
- Include updated `preview/*.png` screenshots when the smoke test regenerates them.
- Keep `README.md`, `PROGRESS.md` and `ROADMAP.md` in sync with shipped work (update the status table and roadmap checkboxes in the same commit).

## 11. Decision log (answers to previously open questions)

| Question | Decision |
|---|---|
| Should SEA booking with a container no auto-create `cntr_containers`? | **Yes, automatically.** Owner = explicit `owner_partner_id` else booking `carrier_id` (registered as `OWN-<code>`); agent = optional `current_agent_id`/`agent_id`; status = `AT_DEPOT` if a depot is given else `GATED_OUT`; a `GATE_OUT` movement and partner history are written. Manual linking still exists via `POST /api/containers/attach` and the "Sync from bookings" button. |
| Keep `OCEAN_FCL` / `OCEAN_LCL` or add `NVOCC_FCL` / `NVOCC_LCL`? | **Keep `OCEAN_FCL` / `OCEAN_LCL` as-is** with HBL/MBL fields; NVOCC behaviour is modelled through containers, owners, DEM/DET and damage modules. Adding explicit NVOCC service types would require altering the `shipments.service_type` CHECK constraint and is deferred (see `ROADMAP.md`). |
| Should the uncommitted work be finished/tested/committed first? | Done — commit `6a43301` contains tariff apply, damage/repair, partner history, copilot skills, shipment charge form and auto-registration. |
| Create `AGENTS.md`, `PROGRESS.md`, `ROADMAP.md`? | Created in this commit (repo root). |
| How is lease rent accrued and reconciled with the owner? | **Monthly period job** `postLeaseAccrual` (`src/services/lease_accrual.mjs`): one `LEASE_RENT` `TO_OWNER` owner charge per chargeable container = `daily_lease_rate × chargeable days` (period clamped to today, future months 422), stored in `cntr_lease_accruals` with `UNIQUE (period, container_id)` so a re-run is a no-op (`ALREADY_ACCRUED`). Holding start = `cntr_owners.lease_start_date` → `acquisition_date` → `owner_stock_since` → first movement. Job COST push only when the container is on a job (`shipment_id`); containers in owner stock have none. `ownerStatement` exposes `lease_accrued_vs_charged` (accrued / outstanding / paid / manual LEASE_RENT charges), and the Owners tab shows `#leaseAccrualCard`. |
| How does a container journey start? | With an **acquisition**: `PURCHASE` (owned, seller kept as `acquired_from_partner_id`), `EXCHANGE` (owned, swap partner), `LEASE` (leased, lessor auto-registered as owner) or `ONE_WAY` (leased, lessor + `return_office_id` drop-off branch). Posting is a separate step: `POST /api/containers/acquisition-cost` (see next row). |
| How is acquisition cost posted, and how are one-way drop-offs alerted? | `postContainerAcquisitionCost` (`src/services/container_acquisition.mjs`): `PURCHASE`/`EXCHANGE` cost is capitalised — Dr **1400 Container Fleet** (asset), Cr **1220 Bank** (cash, default) or **2100 AP** (credit); a voucher ≥ USD 2,500 parks in the maker-checker queue (`PENDING_APPROVAL`) and flips to `POSTED` when approved. `ONE_WAY` lease fee → `createOwnerCharge` `LEASE_RENT` `TO_OWNER` on the lessor owner with charge code `OWF` (cost account 5175) and optional Job COST line. `LEASE` → `NOT_APPLICABLE`. `oneWayDropOffAlerts` flags one-way containers past `acquisition_date + allowed_days` (default 14) whose drop-off branch is `return_office_id` (`OVERDUE`/`DUE_SOON`/`AT_DROP_OFF`); `anomalies()` adds `ONE_WAY_DROPOFF_OVERDUE` (HIGH) / `ONE_WAY_DROPOFF_DUE_SOON` (MEDIUM). UI: `#acqCostCard`, `#oneWayDropOffCard` on the Containers tab, `#oneWayDropoffCard` on the Dashboard, `#acqPendingCard` on Governance. |
| How do credentials work on a fresh deploy, and is there a free AI? | **No hard-coded passwords**: `ensureSeedCredentials` (`src/core/security.mjs`) uses `ADMIN_INITIAL_PASSWORD` (>=10 chars) for `admin` when set, otherwise generates random 14-char passwords per seeded user, hashes (scrypt) and prints each **once** to the server log (`[security] INITIAL PASSWORD for …`); all are `must_change_password=TRUE`. `DEV_DEMO_PASSWORDS=1` restores fixed test-only passwords (never on a public host). `GET /api/auth/bootstrap-status` is public and returns only `{ first_run, admin_password_set, needs_setup, claim_available }`. While the `admin` account is active and still has `must_change_password=TRUE`, `POST /api/auth/claim-admin` (public) sets the admin password from the sign-in screen ("First-time setup: set the admin password" button → `claimAdmin()`; >=10 chars, letters + digits; revokes sessions; 409 `ADMIN_ALREADY_SET` / `ADMIN_UNAVAILABLE` afterwards; audit row `user_agent='claim_admin'` does not flip `first_run`). Any other `/api/*` call with a session whose user still has `must_change_password=TRUE` gets HTTP **428** `PASSWORD_CHANGE_REQUIRED` (read-only preHandler gate, only `/api/auth/*`, `/api/health`, `/api/ai/status` are exempt). If `admin` is locked out while still on its initial password and `ADMIN_INITIAL_PASSWORD` matches, that login unlocks it (audit row `admin_initial_env`). AI: **zero-cost** — `src/services/ai_free.mjs` runs the offline deterministic rule parser first and only calls free Gemini Flash (`GEMINI_API_KEY`, format-validated, 8 s timeout) when rules do not cover the text; falls back silently to rules. `GET /api/ai/status` reports `rules-only` or `rules+gemini`. |
| How does authentication work? | **Production sign-in** via `POST /api/auth/login` with scrypt-hashed passwords. The server returns an opaque Bearer token and stores its SHA-256 hash in `auth_sessions`; it also sets an `HttpOnly; SameSite=Strict` cookie. RBAC is enforced by `permissionFor()` in `src/core/security.mjs`. There is no `X-User` header bypass. |
| What are the demo credentials? | **None are hard-coded.** First boot sets `admin` from `ADMIN_INITIAL_PASSWORD` or a random one-time password printed once in the log; other seeded users get random one-time passwords printed once (`ensureSeedCredentials`). Every seeded account has `must_change_password=TRUE`; a non-dismissable "Set a new password before continuing" modal opens after login and the server returns 428 on every other API call until the password is changed. `DEV_DEMO_PASSWORDS=1` restores the fixed `DEMO_DEV_PASSWORDS` in `security.mjs` for local dev / automated tests only. `GET /api/auth/bootstrap-status` feeds the first-run banner and the "First-time setup: set the admin password" button on the sign-in screen (never reveals secrets). |
| How are free-time expiry alerts / DEM/DET exposure calculated? | `freeTimeExposure` (`src/services/detention_demurrage.mjs`) reads `cntr_containers.free_until`, excludes `RETIRED`/`EMPTY_RETURNED`, buckets remaining into `OVERDUE`/`DUE_SOON`/`UPCOMING`, and prices each DEM/DET leg using the country's tariff slabs. Port resolution: job `pol`/`pod` UN/LOCODE hints (3-5-letter codes such as `AEJEA`/`NLRTM`) matched against `cntr_det_slabs.unlocode`/`port_code` → if exactly one matches use it; else fall back to a single-port country; else skip the leg with a `pricing_note`. The dashboard gets a **Free-time alerts** metric + `#detExposureCard`; the DEM/DET tab shows `#detExposureTabCard` with a filter modal, reset, and apply-tariff shortcut. New copilot skill `nvocc_det_exposure`; anomalies `DET_EXPOSURE_OVERDUE` (HIGH) and `DET_EXPOSURE_DUE_SOON` (MEDIUM). |
| How do owner statement PDF/CSV exports work? | **No PDF library.** Printable statement: `ownerStatementHtml` (`src/services/container_exports.mjs`) renders an A4 HTML page with `@page` print styles and a toolbar that calls `window.print()`; the SPA shows it inside an iframe modal. CSV export: `ownerStatementCsv` produces a UTF-8 BOM CSV with sections (summary, stock, open balances, lease accrued vs charged, charges, settlements, containers). Raw Fastify routes handle `/api/containers/owner-statement/export?format=html|csv` and `/api/containers/export?register=containers|owner-containers|movements|owner-charges|partner-history`, returning `Content-Disposition` attachments with `Content-Length`. Both enforce the same auth/RBAC as `api()`-wrapped routes via `resolveUser` + `permissionFor` + `can`. Any signed-in role can download (`permissionFor` for `GET` returns `read`); anonymous users get 401. |
| How does the DEM/DET waiver workflow work, and who can approve it? | Maker requests `POST /api/containers/det-applications/:id/waive` with `mode: FULL|PARTIAL`, `amount` (PARTIAL) and a mandatory `reason`; nothing is touched while `REQUESTED` (anomaly `DET_WAIVER_PENDING`). A different user with the `approve` permission (ADMIN/MANAGER, not the requester — **403** maker-checker) calls `/waive/approve` or `/waive/reject`. Approve reduces `cntr_owner_charges.amount` (→ `CANCELLED` at 0), the linked Job COST line, and the customer SELL line proportionally (open WIP line edited in place; already `INVOICED`/`PAID` line cut and the excess credited with a `CREDIT_NOTE` voucher Dr revenue + VAT / Cr 1100, plus a negative `ACTUAL` SELL adjustment line); it posts a 2-line `DET_WAIVER` journal voucher (Dr 2100 / Cr 5110, mirrored for `FROM_OWNER`, idempotency `detwv:<id>`, best-effort) and writes `DET_WAIVER_REQUEST|APPROVE|REJECT` rows to `voucher_audit_log` (`voucher_id` NULL; timestamp column is `at`). `GET /api/containers/det-waivers` → `{ pending, audit }`; a `REJECTED` request can be re-requested. |
| How does damage repair approval work? | Threshold `app_settings.damage_approval_threshold_usd` (default `1000`, `0` disables; env fallback `DAMAGE_APPROVAL_THRESHOLD_USD`). `createDamageRepair` computes the USD base (max of cost/revenue × FX on the report date) and parks `approval_status = PENDING` when ≥ threshold (`NOT_REQUIRED` otherwise). `PENDING` and `REJECTED` records cannot be posted (409); a `NOT_REQUIRED` record that reaches the threshold at post time is re-parked `PENDING` (`approval_required: true`). `POST /api/containers/damage-repairs/:id/approve|reject` is `approve` permission and maker-checker (403 for the requester); `GET /api/containers/damage-approvals` → `{ pending, threshold_usd }` (fmt string like "1000.0000"). Anomaly `DAMAGE_APPROVAL_PENDING`. |
| How do multi-container jobs store the container list? | First-class list = `cntr_containers.shipment_id` (one master row per container, existing FK + index). `normalizeContainerList` accepts a JSON array of `{container_no, container_type, seal_no, notes}`, `NUMBER [TYPE] | SEAL | NOTE` lines (one per line), or comma/semicolon/whitespace separated numbers; unknown tokens / bad types → 422 (never silently dropped). `shipments.container_no` is a synced summary (`"A, B, C"`) and `container_type` the first type. API: `GET /api/shipments/:id/containers` → `{ shipment_id, job_no, count, containers, text }`, `POST /api/shipments/:id/containers` `{ containers }` (= `setJobContainers`, returns `added`/`removed`/`containers`/`text`), `DELETE /api/shipments/:id/containers/:container_no` (= `detachContainerFromJob`; 409 if a `REQUESTED` waiver is open, 404 unknown, 422 if not on the job). `containerListText` never echoes the auto-note `Registered from booking …`. UI: job sheet **Containers** tab = table + **Detach** per row + `#jobContainerListInput` textarea + `#btnSaveContainerList`; **Create Job** SEA form has a `container_no` textarea + `container_type` default. No migration needed. |

## 12. Known quirks / pitfalls

- PGlite returns `DATE` columns as JS `Date` objects — use `dateOnly()` / `String(v).slice(0,10)` only on normalised values.
- `shipment_booking_details` has **no `id` column** (keyed by `shipment_id`).
- `shipments.service_type` CHECK allows only `OCEAN_FCL, OCEAN_LCL, AIR, ROAD, CUSTOMS, WAREHOUSE`.
- `postContainerOperation` posts a `THC` SELL charge; if the job has containers, it also registers missing ones and posts `LOADING`/`DISCHARGE` movements (fee 0, no extra charge).
- The margin guard can reject pushing big owner costs (demurrage, one-way lease fees) to a job with small estimated sell — tests use a smaller chargeable amount, a larger free time, a fresh job with enough estimated sell, or `push_to_job: false`.
- A one-way acquisition posting returns `owner_charge` without a `charge_code` (it is the owner charge's reference `OWF-<container>`); the `OWF` charge code only appears on `job_charge` when `push_to_job` is true.
- `GET /api/containers/acquisition-cost` returns `owner_code` (`OWN-…`) and `owner_partner_code` (`VEN-…`); the UI prefers `owner_code`.
- The Windows dev environment runs the live server on `:3000`; restart it after backend changes (stop the old `node src/server.mjs`, start a new background process, verify `/api/health`).
- A forced password-change modal has no Cancel button; Playwright tests click `[data-act="0"]` after filling `#pwdCur`, `#pwdNew`, `#pwdNew2`.
- The `X-User` header is **ignored**; attempting to use it returns 401 (tested explicitly).
- Waiver audit rows live in `voucher_audit_log` with `voucher_id IS NULL` and `action LIKE 'DET_WAIVER_%'`; the timestamp column is **`at`**, not `created_at`. The waiver journal voucher is 2 lines Dr **2100** Trade Payables / Cr `charge_codes.cost_account` (5110) for `TO_OWNER` (mirrored for `FROM_OWNER`) — there is **no 2200 account** in the CoA. `mulRate()` already returns 4-dp, do not re-divide.
- Waiver approval on an already-invoiced customer leg posts a `CREDIT_NOTE` voucher (`source_module: 'DET_WAIVER'`, idempotency `detwvcn:<appId>`) — Dr revenue account (`charge_codes.rev_account`, e.g. 4130) + Dr 2310 VAT (if taxable) / Cr 1100 AR — and an `ACTUAL` SELL adjustment line with a negative amount. `shipment_charges.charge_type` CHECK only allows `ESTIMATED|ACCRUED|ACTUAL|ACCRUAL_REVERSAL` (no `ADJUSTMENT`).
- `app_settings` (from `damage_approval.sql`) is the generic key/value store for thresholds (`damage_approval_threshold_usd`, default 1000). `GET /api/containers/damage-approvals` returns `threshold_usd` as a 4-dp **string** (`"1000.0000"`, the dec BigInt string), not a Number.
- Maker-checker (403) for waivers and damage approvals compares `user.id` against `waiver_requested_by` / `approval_requested_by || created_by` — an ADMIN who requested the waiver/created the record cannot approve or reject it; the smoke test creates its own MANAGER user via `POST /api/auth/users` (ADMIN only), logs in, and calls `POST /api/auth/change-password` because new users have `must_change_password=TRUE` and the 428 gate blocks other API calls.
- In `test/ops-forms-smoke.mjs`, `apiFetch` spreads `AUTH.headers` (admin token) **after** per-call `opts.headers`, so manager-scoped API calls use raw `fetch(base + url, { headers: managerHeaders, ... })`.
- Governance view users list is loaded only when the view is active; re-rendering resets `#view-governance.innerHTML` first.
- The login failure counter is committed inside the request transaction (`/api/auth/login` returns the failure result without throwing), so the lockout survives a 401 response.
- Session expiry is checked in SQL (`s.expires_at > now()`); old sessions become invalid automatically but remain in `auth_sessions` for audit.
