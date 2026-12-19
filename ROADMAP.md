# ROADMAP.md — FreightLedger ERP

> Last updated: **2026-12-19** (Phase 3 complete — 8 of 8). Items marked `[x]` are shipped and verified (see `PROGRESS.md`). Items marked `[ ]` are **not implemented yet** — they are proposals, not commitments.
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

## Phase 3 — NVOCC billing depth — DONE (8 of 8 done)

- [x] **Customer-side DEM/DET billing** — shipped in `b84879a`.
- [x] **Customer DEM/DET FX conversion** — shipped in this commit.
- [x] **Lease accrual automation** — shipped in `dac5632`.
- [x] **Free-time expiry alerts / dashboard** — shipped in this commit. `GET /api/containers/det-exposure` lists containers whose `free_until` is within N days or overdue, with estimated exposure using applicable slabs; Dashboard metric + `#detExposureCard`, DEM/DET tab `#detExposureTabCard`, filter modal, apply-tariff shortcut, copilot `nvocc_det_exposure`, anomalies `DET_EXPOSURE_OVERDUE`/`DUE_SOON`.
  - Acceptance: sorted exposure, dashboard count, verified numbers 1450/935/820/2010, port resolution via UN/LOCODE hints only.
- [x] **Owner container statement PDF/CSV export** — printable owner statement (charges, settlements, stock movements) and CSV download of container registers.
- [x] **Acquisition cost posting & one-way drop-off settlement** — `POST /api/containers/acquisition-cost` capitalises `PURCHASE`/`EXCHANGE` cost to **1400 Container Fleet (asset)** against 1220 Bank (cash) or 2100 AP (credit) — maker-checker parks vouchers ≥ USD 2,500 as `PENDING_APPROVAL`; `ONE_WAY` lease fees become a `LEASE_RENT` TO_OWNER owner charge to the lessor (charge code `OWF` → cost 5175, optional Job COST line); `GET /api/containers/one-way-dropoff` flags one-way containers past their `return_office_id` drop-off deadline (`OVERDUE`/`DUE_SOON`/`AT_DROP_OFF`) and `anomalies()` raises `ONE_WAY_DROPOFF_OVERDUE`/`DUE_SOON`; cards `#acqCostCard` + `#oneWayDropOffCard`, dashboard card `#oneWayDropoffCard`, Governance pending-approval card. *(this commit)*
  - Acceptance: purchase creates an asset entry (Dr 1400 / Cr 1220|2100); one-way lease fee posts an owner charge; overdue drop-off appears in alerts. Verified by test #24 + smoke (`preview/container-acquisition.png`, `preview/container-dropoff.png`).
- [x] **Demurrage waiver / approval workflow** — `POST /api/containers/det-applications/:id/waive` (maker) requests a `FULL` or `PARTIAL` waiver of the open owner charge with a mandatory reason; `POST …/:id/waive/approve` and `…/:id/waive/reject` are manager decisions (maker-checker, **403** for the requester) that reduce/cancel the owner charge (`cntr_owner_charges`), the Job COST line and the customer SELL line proportionally, best-effort journal voucher `DET_WAIVER` (Dr 2100 / Cr 5110), and write `DET_WAIVER_REQUEST|APPROVE|REJECT` rows to `voucher_audit_log`. `GET /api/containers/det-waivers` returns `{pending, audit}`. Anomaly `DET_WAIVER_PENDING`. UI: DEM/DET tab **Waiver** column + `#detWaiverPendingCard`, Governance card. *(this commit)*
  - Acceptance: request → approve/reject reduces the owner charge and customer charge, posts a balanced voucher, audit trail ordered; verified by test #25 + smoke (`preview/container-det-waiver.png`).
- [x] **Damage repair approval** — threshold `app_settings.damage_approval_threshold_usd` (default **1000**, `0` disables); repairs whose USD base (max of cost/revenue × FX) reaches the threshold are created `PENDING` (`approval_status`), cannot be posted (`409`), and need a manager decision via `POST /api/containers/damage-repairs/:id/approve|reject` (maker-checker, 403 for requester; rejected records cannot be posted). `GET /api/containers/damage-approvals` → `{pending, threshold_usd}`. Anomaly `DAMAGE_APPROVAL_PENDING`. UI: Damage tab **Approval** column + `#dmgApprovalPendingCard`, Governance card. *(this commit)*
  - Acceptance: a 1500 USD repair parks as PENDING, post blocked, self-approve 403, manager approve → post settles; verified by test #25 + smoke (`preview/container-damage-approval.png`).

## Phase 4 — NVOCC product model — PLANNED

- [ ] **Optional `NVOCC_FCL` / `NVOCC_LCL` service types** — decision deferred (see `PROGRESS.md` §5). If added: alter `shipments.service_type` CHECK constraint in a new additive migration, map to same job prefixes, keep `OCEAN_FCL`/`OCEAN_LCL` for backward compatibility.
  - Acceptance: existing data untouched; new jobs can select NVOCC types; all tests still pass.
- [ ] **LCL consolidation / co-load** — group multiple house jobs under a master container job; auto-allocate container costs across house jobs; profit share per house BL.
- [x] **Rate cards & tariff agreements** — shipped *(this commit)*: `src/db/rate_cards.sql` (`rate_cards` table: card_no `RC-YYYY-NNNN`, title, mode SEA/AIR/LOGISTICS/WM/CUSTOMS, service_type, direction EXPORT/IMPORT/ANY, layer SELL/COST, partner_id (blank = generic), pol/pod (blank = any), container_type (blank = any), charge_code, description, pricing_basis UNIT/W_M/KG/BL, qty, unit_rate, currency, min_charge, valid_from, valid_to, status ACTIVE/CANCELLED, notes; `shipment_charges.source_type` CHECK widened with `RATE_CARD`). `src/services/rate_cards.mjs`: `createRateCard` (422 validation: mode/service pairs, UNIT cards qty = 1, dates, partner), `cancelRateCard` (404/409), `listRateCards` (mode/partner/lane/validity filters, effective status ACTIVE/SCHEDULED/EXPIRED/CANCELLED as of a date), `getRateCard`, `matchRateCards` (ACTIVE + in-window + mode/service/direction/lane/container-type/partner; weight-basis cards only for AIR / LCL; ranking partner-specific > exact container type > direction-specific > per-unit over weight-basis > newest), `priceJobFromRateCards` (qty × unit_rate / card qty, floored at min_charge, card currency → job currency via `fx_rates` USD cross, `fx_missing` warning when no FX rate), `estimateAmounts`, `previewRateCards`, `previewRateCardsForJob`, `applyRateCardsToJob` (idempotent via `source_ref = RATE_CARD:<card_no>:<layer>`; `replace:true` cancels superseded RATE_CARD estimates and re-books; manual MANUAL lines never touched), `existingRateCardCharges`. API: `GET/POST /api/rate-cards`, `GET /api/rate-cards/:id`, `POST /api/rate-cards/:id/cancel`, `POST /api/rate-cards/preview`, `POST /api/shipments/:id/rate-cards`, `GET /api/shipments/:id/rate-card-preview`. `createFreightBooking` prefills the four estimate buckets from the matched cards (SELL posted before COST for the deferred margin guard; manual estimate buckets win; `use_rate_card:false` skips) and returns `rate_card_prefill { matched, applied, skipped, warnings, estimated }`. UI: Operations **Rate cards** tab (`opRateCardNew` form, register with Cancel), **Create Job** form live `#jobRateCardBox` preview that fills empty estimate inputs, pills for ACTIVE/SCHEDULED/EXPIRED/SELL/COST.
  - Acceptance: a carrier's 40HC Jebel Ali→Rotterdam card valid 2026-05-01..31 prices 2 containers SELL 3000 / COST 2400 + THC 240, expires after the window, falls back to an untyped card for 20GP, a EUR card converts at FX, a card without an FX rate is skipped with a warning, an apply→price change→`replace:true` re-books 3200 and the estimate totals follow, manual estimates win over cards, a cancelled card is never matched; verified by test #27 + smoke (`preview/rate-cards.png`, `preview/rate-card-prefill.png`).
- [x] **Container event timeline** — shipped in `14bf61d` as the **container journey**: starts at acquisition (`PURCHASE | EXCHANGE | LEASE | ONE_WAY`) and combines movements, partner changes, owner charges, DEM/DET applications and damage records (`GET /api/containers/journey/:id`, UI **Journey** modal, copilot `nvocc_container_journey`).
- [x] **Multi-container jobs** — shipped *(this commit)*: first-class container list per Job ID on `cntr_containers.shipment_id` (no migration). `normalizeContainerList` / `containerListText` (`src/services/containers.mjs`) accept `NUMBER [TYPE] | SEAL | NOTE` lines, comma/semicolon lists or a JSON array and reject invalid tokens with 422; `setJobContainers` / `detachContainerFromJob` / `listJobContainers` / `syncJobContainerSummary` keep `shipments.container_no` (`"A, B, C"`) + `container_type` in sync. API `GET/POST /api/shipments/:id/containers`, `DELETE /api/shipments/:id/containers/:container_no`; `GET /api/shipments/:id` returns `containers` + `container_list`. UI: job sheet **Containers** tab = table + **Detach** per row + `#jobContainerListInput` list editor + `#btnSaveContainerList`; **Create Job** SEA form takes a one-per-line container list (`container_no` textarea + `container_type` default). `createFreightBooking` / `createBooking` / `postContainerOperation` register every listed container.
  - Acceptance: a SEA job booked with three containers registers three master rows (owner + partner history + gate-out), the summary column mirrors them, editing the list adds/detaches and re-syncs, an invalid token is refused and leaves the list untouched; verified by test #26 + smoke (`preview/job-containers.png`).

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
