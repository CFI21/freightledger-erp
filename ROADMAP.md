# ROADMAP.md — FreightLedger ERP

> Last updated: **2026-12-18** (commit `77e4ea3` plus production auth/RBAC commit). Items marked `[x]` are shipped and verified (see `PROGRESS.md`). Items marked `[ ]` are **not implemented yet** — they are proposals, not commitments.
> Working rules and conventions: `AGENTS.md`. Status snapshot: `PROGRESS.md`.

## Phase 0 — Foundation & accounting core — SHIPPED
- [x] PostgreSQL-compatible schema (PGlite) with Job ID spine (`shipments` -> charges, bookings, WMS, containers)
- [x] Chart of accounts (54 accounts), charge-code -> account mapping, free-time slabs
- [x] Double-entry GL: draft/submit/approve/post/reverse, immutable posted vouchers, period locks, approval matrix, audit log
- [x] Exact BigInt money (`dec/fmt/rate/fmtRate`) and multi-currency FX
- [x] Credit control gate (open AR + unbilled WIP + new exposure) with manager override
- [x] Event engine: booking, departure/uplift (WIP + accrual), vendor bill (reversal + variance flag), AR invoicing (VAT, pass-through)
- [x] Settlement engine: allocations, advances, discounts, WHT, bank charges, disputes, realized FX
- [x] Inter-office charges/settlements/reconciliation, sub-agent SOA + netting, profit share
- [x] Reports: TB, P&L, BS, cash flow, profitability, aging, tax/VAT, consolidation
- [x] AI document extraction, NL parsing, bank statement reconciliation, anomalies
- [x] Fastify API (transactional routes) + keyboard-first SPA console (`web/`)
- [x] Acceptance suite `npm test` (16 checks) and browser smoke `npm run smoke:ops`

## Phase 1 — Operations workspace & job modes — SHIPPED
- [x] Operations Forms view (`8`): quotes, WMS, fleet/HR, JV/FX/period control, inter-office, sub-agents
- [x] Unified **Create Job** form: SEA, AIR, LOGISTICS, WM, CUSTOMS × IMPORT/EXPORT (`POST /api/bookings/freight`)
- [x] Mode-specific reference data (`shipment_booking_details`), prefixes (`SE/SI/AE/AI/LE/LI/WE/WI/CE/CI`)
- [x] Logistics forms: milestones, container stuffing/destuffing (THC charge), BL/AWB/vessel/container document updates
- [x] Trade documents: customs declaration, packing list, manifest, delivery order with auto numbers and optional fee
- [x] Shipment sheet: inline full charge form (code, layer, description, qty, rate, auto amount, currency, vendor), linked containers tab

## Phase 2 — Container management (NVOCC operations) — SHIPPED
- [x] Container Management view (`9`): Containers, Movements, Depots, Agent tasks, Owners & refunds, DEM/DET slabs, Damage & repair, Branch summary, Reports
- [x] Depots, container master, movement ledger (gate in/out, loading, discharge, transfer, depot moves, agent handover, empty return, customs hold/release, inspection) with billable fee -> Job ID
- [x] Agent tasks (pickup, delivery, stuffing, destuffing, customs, empty return, inspection, repair, documentation) with status workflow and fee -> Job ID
- [x] Branch summary; agent stock report; container movement status report; owner container register (current status)
- [x] Container owners: owner register, lease rate/deposit, owner charges (`TO_OWNER` -> COST, `FROM_OWNER` -> SELL), settlements, stock return, statement
- [x] Partner change history on every movement / stock return (OWNER and AGENT roles)
- [x] Detention & demurrage slab tariffs (country, port + UN/LOCODE, DEMURRAGE/DETENTION, container type, day ranges, daily rate) and **apply tariff** engine (`DTA-` applications, auto location/date resolution, owner charge posting)
- [x] Damage & repair records with payer / collector roles (`OWNER`, `AGENT`, `COMPANY`), cost/revenue posting to owner, agent or Job ID, summary by owner/agent
- [x] Auto-registration ("all register"): containers, lessor owners, partner history and gate-out/loading/discharge movements created from bookings, BL updates, container operations, seed and startup backfill
- [x] Copilot NVOCC skills: container status, container journey, tariff preview/apply, agent stock, global stock, booking projection & sourcing decision, owner containers, owner statement, job HBL, damage register
- [x] **Booking projection & sourcing decision** — upcoming demand vs available stock, surplus/shortfall, purchase / lease / rent / one-way recommendation per branch × container type (`GET /api/containers/booking-projection`, Reports tab `#bookingProjectionCard`, copilot `nvocc_booking_projection`) — shipped in `77e4ea3`
- [x] Global container stock & availability by branch, country, region and continent (`geo_country_map`, `GET /api/containers/global-stock`, Reports tab roll-ups) — shipped in `14bf61d`
- [x] Container journey starting from acquisition: purchase, exchange, lease or one-way lease (`POST /api/containers/journey/start`, `GET /api/containers/journey/:id`, timeline modal) — shipped in `14bf61d`
- [x] Docs: `README.md`, `AGENTS.md`, `PROGRESS.md`, `ROADMAP.md`

## Phase 3 — NVOCC billing depth — IN PROGRESS (3 of 8 done)

- [x] **Customer-side DEM/DET billing** — shipped in `b84879a`. `POST /api/containers/det-apply` accepts `bill_to: 'OWNER' | 'CUSTOMER' | 'BOTH'`; the customer leg posts a `DEM`/`DET` SELL charge (WIP) on the Job ID; `POST /api/containers/det-applications/:id/invoice` (UI **Invoice customer**) bills only that charge with VAT/margin guard; copilot understands "bill customer"/"bill both". Smoke test covers BOTH + invoice + copilot customer apply.
- [x] **Customer DEM/DET FX conversion** — shipped in this commit. When the slab currency differs from the Job currency, the customer leg is converted with the `fx_rates` rate on/before the tariff end date (direct pair or exact 8dp reciprocal via `invRate()` — the old reciprocal returned `0.00009259` for USD→EUR) and posted in the Job currency (`doc_currency`, `doc_fx_rate` on the SELL `DEM`/`DET` charge). The application stores `customer_amount` / `customer_currency` (Job currency) **and** `customer_tariff_amount` / `customer_tariff_currency` / `customer_fx_rate` (`det_customer_fx.sql`); `/det-apply` returns `customer_fx`; the register shows both under **Customer charge (Job ccy)** and **Tariff / FX**; the copilot message shows `(converted from USD … × fx)`.
  - Acceptance met: `customer_amount` stored in job currency + tariff currency total; invoice subtotal equals the converted amount (smoke: USD 180 → EUR 166.6666 at `0.92592593` on `SHP-3007`).
- [x] **Lease accrual automation** — shipped in this commit. `src/db/lease_accrual.sql` (`cntr_owners.lease_start_date`, `cntr_lease_accruals` with `UNIQUE (period, container_id)`), `src/services/lease_accrual.mjs` (preview / period post / report / `leaseSummaryForOwner`), `POST /api/containers/lease-accrual` (approve), `GET /api/containers/lease-accrual`, `GET /api/containers/lease-accrual/report`, UI **Accrue lease rent** + **Lease accrual — accrued vs charged** card on the Owners tab, owner statement `lease_accrued_vs_charged`, copilot `nvocc_lease_accrual`.
  - Acceptance met: the 2026-02 period job generated `LEASE-2026-02-<container>` LEASE_RENT charges (28 days × 25 = 700.0000) for containers held by an agent with job COST `STOR` push; a re-run returned `posted: 0, already_accrued: 1` (test #20 + smoke UI flow).
- [ ] **Free-time expiry alerts / dashboard** — list containers whose `free_until` is within N days or overdue, with estimated exposure using the applicable slabs.
  - Acceptance: `GET /api/containers/det-exposure` returns containers sorted by exposure; Dashboard card shows count.
- [ ] **Owner container statement PDF/CSV export** — printable owner statement (charges, settlements, stock movements) and CSV download of container registers.
- [ ] **Acquisition cost posting & one-way drop-off settlement** — capitalise `PURCHASE` cost (asset vs expense) and charge one-way lease fees / exchange differences to the lessor owner (owner charge) and optionally a Job ID; flag containers that passed their one-way `return_office_id` drop-off branch.
  - Acceptance: purchase creates an asset/expense entry; one-way lease fee posts an owner charge; overdue drop-off appears in alerts.
- [ ] **Demurrage waiver / approval workflow** — waive or reduce a DEM/DET application with manager approval (maker-checker), audit trail.
- [ ] **Damage repair approval** — optional manager approval before posting damage costs above a threshold.

## Phase 4 — NVOCC product model — PLANNED

- [ ] **Optional `NVOCC_FCL` / `NVOCC_LCL` service types** — decision deferred (see `PROGRESS.md` §5). If added: alter `shipments.service_type` CHECK constraint in a new additive migration, map to same job prefixes, keep `OCEAN_FCL`/`OCEAN_LCL` for backward compatibility.
  - Acceptance: existing data untouched; new jobs can select NVOCC types; all tests still pass.
- [ ] **LCL consolidation / co-load** — group multiple house jobs under a master container job; auto-allocate container costs across house jobs; profit share per house BL.
- [ ] **Rate cards & tariff agreements** — buy/sell rate cards per carrier/agent/port/container type with validity dates, used to prefill booking estimates.
- [x] **Container event timeline** — shipped in `14bf61d` as the **container journey**: starts at acquisition (`PURCHASE | EXCHANGE | LEASE | ONE_WAY`) and combines movements, partner changes, owner charges, DEM/DET applications and damage records (`GET /api/containers/journey/:id`, UI **Journey** modal, copilot `nvocc_container_journey`).
- [ ] **Multi-container jobs** — first-class list of containers per Job ID (the container master already supports it; booking form currently takes a free-text list).

## Phase 5 — Platform, integration & scale — PLANNED

- [x] **Authentication & RBAC** — real login with user ID + password, scrypt hashes, hashed opaque session tokens, login lockout, CSRF protection, security headers, role-based permissions and user management UI. Replaces the old `X-User` header. (Shipped in `4596a10`.)
- [ ] **Server PostgreSQL deployment** — run against a PostgreSQL server (not only PGlite on disk), connection pooling, backups, migration runner. The schema and migrations are PostgreSQL-compatible; `src/db/pool.mjs` is the only file that needs a connection-pool swap.
  - Partial: containerised single-node deploy shipped (`Dockerfile`, `docker-compose.yml` with Caddy HTTPS + `freighter_data` volume, `Caddyfile`, `.env.example`, README **Deployment** section). PGlite on a persistent volume, one process.
- [x] **Zero-cost edition** — no hard-coded credentials (random one-time bootstrap or `ADMIN_INITIAL_PASSWORD`, forced change on first login), offline-first AI with optional free Gemini Flash fallback (`src/services/ai_free.mjs`, `GET /api/ai/status`), Render free-tier Blueprint (`render.yaml`), `GET /api/auth/bootstrap-status` first-run banner. (Shipped in the zero-cost commit.)
- [ ] **Public go-live (free-only)** — user asked for the **free version only**, so `render.yaml` is back to `plan: free` with **no disk** (ephemeral; data re-seeds on sleep/wake) and zero paid add-ons. Pending only on the user signing in to Render and clicking **New -> Blueprint** (or providing a Render API token); the built-in publish tool returns `Unknown MCP connectionId` from this machine. For persistent data at zero cost: `docker-compose.yml` on an always-free VPS (Oracle Cloud Always Free) with the `freighter_data` volume.
- [ ] **Backups & restore runbook** — scheduled copy of `ERP_DB_DIR` (PGlite data directory) with restore test.
- [ ] **Per-office data scoping** — filter lists by the user's `office_id` unless role is ADMIN; restrict cross-branch reads/writes and add office-level dashboards.
- [ ] **Carrier / agent EDI & imports** — container movement EDI (EDIFACT/JSON), CSV import for bookings, container lists and tariff slabs.
- [ ] **Outbound documents** — House Bill of Lading, Arrival Notice, Delivery Order, Debit/Credit notes as generated PDFs.
- [ ] **Notifications & automations** — scheduled free-time alerts, detention reminders, month-end period close checklist, email/WeCom notifications.
- [ ] **Reporting & BI** — container profitability (revenue vs lease + DEM/DET + repairs), demurrage recovery ratio, agent performance scorecards, Excel export.

## How to pick the next task

1. Take the first unchecked item in **Phase 3** unless the user prioritises otherwise.
2. Read `AGENTS.md` §4–§9 for conventions, then implement service -> route -> UI form -> tests.
3. Add/extend tests in `test/run-tests.mjs` and `test/ops-forms-smoke.mjs`; run both.
4. Update `PROGRESS.md` (move the item to Done, add the commit) and tick the checkbox here; update `README.md` if user-facing.
5. Commit and push to `main`.
