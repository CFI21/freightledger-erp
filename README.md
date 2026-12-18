# FreightLedger ERP

AI-native logistics & shipping ERP with an integrated double-entry general ledger. Built on Node.js 22, Fastify 5 and PGlite (real PostgreSQL compiled to WASM) with on-disk persistence.

## Quick start

```bash
cd erp
npm install
npm run seed          # seeds erp/data/pgdb_working (safe: no destructive deletes)
npm start             # http://localhost:3000
```

Open the console at <http://localhost:3000>. The API is under `/api`; the UI is served from `web/`.

Project docs: **[AGENTS.md](AGENTS.md)** (working guide and conventions for contributors/AI agents), **[PROGRESS.md](PROGRESS.md)** (what is shipped, verification log, known gaps) and **[ROADMAP.md](ROADMAP.md)** (planned phases).

Useful environment variables:

- `ERP_DB_DIR` – alternate database directory (relative to `erp/`), e.g. `../../data/pgdb_demo1`
- `PORT` / `HOST` – listen address (default `3000` / `0.0.0.0`)
- `X-User` header – act as `admin`, `manager`, `accountant`, `operator` or `rot.manager` (default `admin`)

## What is implemented

### Step 1 — Unified schema + Logistics CoA
- `src/db/schema.sql` — organisations, partners, shipments/charges, WMS, fleet/HR, GL, settlements, event outbox, AI documents, bank reconciliation, audit/governance.
- `src/db/booking_ext.sql`, `src/db/booking_modes.sql`, `src/db/trade_documents.sql`, `src/db/container_management.sql`, `src/db/container_owner.sql`, `src/db/container_partner_history.sql`, `src/db/demurrage_detention.sql`, `src/db/detention_tariff_apply.sql`, `src/db/container_damage_repair.sql` — additive migrations for job-mode metadata, import/export flow, trade documents, container management, container owners/refunds, partner-change history, DEM/DET slab tariffs + tariff applications, and damage/repair records. Applied with `IF NOT EXISTS`; existing databases are never rebuilt.
- `NUMERIC(18,4)` money and `NUMERIC(18,8)` FX; deferred DB constraint triggers enforce balanced vouchers in voucher, transaction and base currency.
- `src/db/coa_seed.sql` — 54 accounts across Assets / Liabilities / Revenue / COGS / expenses, charge-code → revenue/cost account mapping, free-time slabs.

### Step 2 — Core engines
- `src/core/dec.mjs` — exact BigInt decimal arithmetic (no floating-point money).
- `src/core/gl.mjs` — draft/submit/approve/post/reverse, maker-checker, period locks, approval matrix, audit log. Posted vouchers are immutable; corrections are mirror reversals.
- `src/core/credit.mjs` — credit gate over Open AR + Unbilled WIP + new exposure with manager override.
- `src/services/events.mjs` — transactional outbox: booking, vessel departure / air uplift (WIP + accrual), vendor bill (accrual reversal, >5% variance flag), one-click AR invoicing with pass-through outlays, VAT and margin guard.
- `src/services/settlement.mjs` — partial/lump-sum allocation, advances, AR/AP contra netting, multi-currency realized FX, discounts, WHT, bank charges, short-payment disputes.
- `src/services/interoffice.mjs` — inter-office charges/settlements, dual-role sub-agent SOA, profit share, one-voucher netting.

### Step 3 — AI layer
- `src/services/ai_extract.mjs` — PDF/XLSX/TXT document text extraction, field/line-item mapping with confidence, natural-language command parser.
- `src/services/copilot.mjs` — NL command → reviewed draft voucher → `VENDOR_BILL` event, plus NVOCC skills: container status, detention/demurrage tariff preview & apply, agent stock, owner containers, owner statement, job house bill (HBL) and damage/repair register.
- `src/services/ops.mjs` — fuzzy bank-statement reconciliation (CSV/MT940), fee proposals, anomaly guardrails.

### Step 4 — Application
- `src/server.mjs` — Fastify routes covering masters, freight bookings, quotes, shipments, events, GL, settlements, inter-office, WMS, fleet, payroll, reports, AI, bank import and dashboard.
- `web/` — keyboard-first split-screen console:
  - **Operations Forms** — one unified **Create Job** form with a job-mode selector (SEA, AIR, LOGISTICS, WM, CUSTOMS) and import/export flow, plus Logistics (milestones, container stuffing/destuffing, BL/AWB references, trade documents), quotes, WMS, fleet/HR, JV/FX/period control, inter-office and sub-agent forms. Every button calls the same transactional API as the rest of the ERP.
  - **Dashboard** — TB/BS/P&L invariants, AR aging, anomalies, shipment margins.
  - **Shipment sheet** — Estimated / Accrued / Actual / live margin, charge grid with an inline **+ Charge** form (charge code with description, layer, description, qty, unit rate, auto-computed amount, currency, vendor), linked **Containers** tab, timeline, invoice & milestone actions.
  - **AI voucher entry** — document viewer beside the confidence-scored extraction grid.
  - **Settlement matrix** — open AR/AP, deductions, advance application, preview/post.
  - **Bank reconciliation**, **financial reports**, **governance/audit**.
  - **Container Management** — nine tabs: Containers, Movements (with partner change history), Depots, Agent tasks, Owners & refunds, DEM/DET slabs, Damage & repair, Branch summary and Reports (agent stock, owners, owner container register, movement status). Container fees, owner charges, DEM/DET applications, damage/repair postings and completed agent tasks post to the same Job ID.
  - Shortcuts: `⌘K`/`/` command bar, `1`–`9` views, `J/K` shipment navigation, `Enter` open, `R` refresh.

### Freight booking creation

`POST /api/bookings/freight` creates, in one transaction, a Job ID (`SE-`/`SI-`, `AE-`/`AI-`, `LE-`/`LI-`, `WE-`/`WI-`, `CE-`/`CI-`), mode-specific reference data (sea vessel/MBL/HBL/container, air flight/MAWB/HAWB/AWB, road vehicle/pickup-delivery, warehouse receipt, customs declaration), estimated sell/buy charges, a credit-gated confirmed booking and the `BOOKING` milestone. `GET /api/bookings` returns the job register. One dynamic form lives under **Operations Forms → Create Job · Modes** and is also reachable from **Shipments → + Create job**.

**Operations Forms → Logistics** adds three more forms:

- `POST /api/logistics/milestones` — departure/uplift (reuses the GL event engine), arrival, customs cleared, DO release (credit-gated), POD and job close.
- `POST /api/logistics/container-operations` — stuffing/destuffing, with the handling charge pushed to the Job ID; `GET /api/logistics/container-operations` lists operations.
- `POST /api/logistics/documents` — update master/house BL, AWB, vessel/flight, container and POL/POD/ETD/ETA references across the shipment, booking and booking details.

**Trade documents** use one dynamic form (document type switches the fields) and are stored against the Job ID:

- `POST /api/logistics/trade-documents` — issue a customs declaration, packing list, manifest or delivery order. Document numbers auto-generate if left blank. An optional fee posts a billable SELL charge (`CLR` for declarations, `DOC` for the others) to the same Job ID; a `CLEARED` declaration also records the customs-cleared milestone.
- `GET /api/logistics/trade-documents` — the document register.

### Container management

Dedicated view (`9`) with nine tabs: Containers, Movements, Depots, Agent tasks, Owners & refunds, DEM/DET slabs, Damage & repair, Branch summary and Reports.

**Container journey:** every container can be started with an acquisition — **Purchase**, **Exchange**, **Lease** or **One-way lease** (with lessor and drop-off branch) — from the **Start container journey** card. The register shows the acquisition type and a **Journey** action opens the container's full timeline: acquisition origin, movements, owner/agent partner changes, owner charges, DEM/DET applications and damage/repair records.

**Global stock:** the Reports tab opens with **Global container stock & availability** — KPI cards (active, available, allocated, blocked, in owner stock, with agent), status mix and roll-up tables by continent, region, country and branch with share %, availability % and utilisation %.

**Booking projection & sourcing decision:** below the global stock card, it projects open container demand in a date window (`from_date` → `to_date`, `holding_days`) against available stock (+ expected releases) by branch, country and continent and shows **surplus / shortfall** plus a per branch × container type recommendation: **use stock**, **lease**, **rent**, **one-way** or **purchase** with estimated costs (lease 25/day, rent +25% premium, one-way 14 days, purchase cost; assumptions overridable in "Projection settings"). Monthly projection table shows jobs, required, to source, available, releases, surplus and shortfall per month.

**Auto-registration ("all register"):** creating a freight booking or a booking with a container number, saving BL/container references, or posting a stuffing/destuffing operation automatically registers the container in the container master, registers the carrier/lessor as an owner (`OWN-<partner code>`) when missing, records OWNER/AGENT partner history and logs the gate-out (or loading/discharge) movement. `POST /api/containers/attach` attaches a container to a Job ID explicitly, `POST /api/containers/backfill` (also run at server start and seed) syncs any container referenced on an existing Job ID, and the job shipment sheet shows a **Containers** tab with the linked containers. `GET /api/containers?job_no=SHP-3007` filters the register by Job ID.

- `POST /api/containers/depots`, `GET /api/containers/depots` — branch-owned CY/CFS depot register.
- `POST /api/containers`, `GET /api/containers` — container master (type, owner, status, branch, depot, agent, Job ID, free-time date).
- `POST /api/containers/movements`, `GET /api/containers/movements` — gate in/out, loading, discharge, transfer, depot moves, agent handover, empty return, customs hold/release and inspection. Each movement updates the container's live branch/depot/agent/status and can post a billable SELL charge to the Job ID.
- `GET /api/containers/partner-history` — every owner/agent change with the movement that caused it.
- `GET /api/containers/owner-containers` — owner container register with current status, holder agent, Job ID and owner-stock date.
- `POST /api/containers/tasks`, `GET /api/containers/tasks` — agent tasks (pickup, delivery, stuffing, customs, empty return, inspection, repair, documentation) by branch and agent.
- `POST /api/containers/tasks/:id/status` — assign/start/complete/cancel; completing with a fee posts the charge to the Job ID.
- `GET /api/containers/branch-summary` — container counts, movements in/out, depots and open/done tasks per branch.

**Container owners, refunds and stock:**

- `POST/GET /api/containers/owners` — lessor register with lease rate, deposit, currency and payment terms.
- `POST/GET /api/containers/owner-charges` — lease, detention, demurrage, damage, repair, cleaning, seal, storage, handling, deposit and refund charges. `TO_OWNER` posts a COST line to the Job ID; `FROM_OWNER` posts a SELL/recovery line.
- `POST /api/containers/owner-settlements` — allocates a payment/refund across open owner charges (full or partial) and records settlement lines.
- `POST /api/containers/owner-stock-return` — returns a container into owner stock, releases the holding agent, clears the job link, posts the deposit refund or damage charge and stamps `owner_stock_since`.
- `GET /api/containers/owner-statement` — per-owner stock, open balances, charges and settlements.
- `GET /api/containers/agent-stock` — containers held per agent/branch with status breakdown.
- `GET /api/containers/global-stock` — global container stock & availability rolled up by continent → region → country → branch (available / allocated / blocked / owner stock / with agent, share %, availability %, utilisation %). Filters: `office_id`, `country_code`, `region_code`, `continent_code`, `status`.
- `GET /api/containers/booking-projection` — booking projection & sourcing decision: upcoming demand vs available stock, surplus/shortfall, monthly roll-up and per branch × container type recommendation (use stock / lease / rent / one-way / purchase). Query: `from_date`, `to_date`, `holding_days`, optional `purchase_cost`, `lease_daily_rate`, `rent_daily_rate`, `one_way_cost`.
- `POST /api/containers/journey/start` — start a container's journey at its acquisition origin: `PURCHASE` (owned, seller), `EXCHANGE` (owned, swap partner), `LEASE` (leased, lessor auto-registered as owner) or `ONE_WAY` (leased, lessor + drop-off branch `return_office_id`), with date, location, reference and acquisition cost/currency.
- `GET /api/containers/journey/:id` — full journey of a container (id or container number): acquisition summary, current stage and a chronological timeline of movements, partner changes, owner charges, DEM/DET applications and damage records.
- `GET /api/containers/movement-status` — every container's live status, branch/depot/agent/owner and last movement, retaining the last Job ID after owner-stock return.

**Detention & demurrage slab tariffs:**

- `POST/GET /api/containers/det-slabs` — slabs by applicable country, port (UN/LOCODE), DEMURRAGE/DETENTION, container type, day range and daily rate (seeded for AE/JEA, NL/ROT, SG/SIN, US/LAX).
- `POST /api/containers/det-quote` — quote a period against the slab table (free days then day-by-day slabs × containers).
- `POST /api/containers/det-owner-charge` — post a quoted DEM/DET charge to the container's owner (TO_OWNER COST / FROM_OWNER SELL) and optionally to the Job ID.
- `POST /api/containers/det-preview` — resolve the applicable country/port from the job's POL/POD UN/LOCODE and the free time from the container's `free_until`, then price the period without posting.
- `POST /api/containers/det-apply` — apply the applicable tariff to a container: resolves location/dates, computes slabs and records a `DTA-YYYY-00001` application. `bill_to` selects the legs: `OWNER` (default — DEM/DET owner charge, `TO_OWNER` COST / `FROM_OWNER` SELL), `CUSTOMER` (SELL `DEM`/`DET` charge on the Job ID, WIP, ready for AR invoicing) or `BOTH` (owner cost + customer SELL from one application).
- `GET /api/containers/det-applications` — applied tariff register with owner charge and customer charge status.
- `POST /api/containers/det-applications/:id/invoice` — issue the AR invoice for the customer leg only (bills just that DEM/DET SELL charge, with VAT and margin guard; manager override supported); the register shows `INVOICED` and the UI offers an **Invoice customer** action.

**Damage & repair with payer / collector roles:**

- `POST/GET /api/containers/damage-repairs` — record `DR-YYYY-00001` with damage type, severity, vendor, cost, revenue and who pays (`OWNER`, `AGENT`, `COMPANY`) and who collects (`OWNER`, `AGENT`, `COMPANY`).
- `POST /api/containers/damage-repairs/:id/post` — posts cost and revenue to the right ledger: COMPANY → `REP` COST/SELL on the Job ID; OWNER → owner charge (`REPAIR` FROM_OWNER for cost, `DAMAGE` TO_OWNER for revenue); AGENT → agent receivable / agent payable. Marks the record `SETTLED`.
- `GET /api/containers/damage-summary` — cost & revenue by owner and by agent.

## Reports

Trial Balance, P&L, Balance Sheet, Cash Flow, Shipment Profitability, AR/AP Aging, Sub-Agent SOA, Inter-Office Reconciliation, Tax/VAT register and HQ Consolidation. All filterable by office, shipment, currency and date.

## Tests

```bash
npm test           # 16 ledger/API/browser acceptance checks
npm run smoke:ops  # browser smoke test of every form, trade documents, container management, owner refunds, DEM/DET tariffs, damage/repair, copilot skills and reports
```

Runs 16 acceptance checks on an in-memory PostgreSQL: DB-level balance constraint, immutability/reversals, credit gate + override, accrual lifecycle and variance flag, settlement FX/deductions/disputes, SOA netting, inter-office elimination, report reconciliation, idempotency, bank reconciliation, AI extraction/NL parsing, plus a Playwright E2E smoke test of the UI.

## Demo data

`npm run seed` loads HQ + Jebel Ali + Rotterdam + Singapore, dual-role sub-agents, FX rates, 7 shipments, posted accruals/invoices/settlements, WMS slab billing, fleet/payroll, FX revaluation, bank reconciliation and anomaly examples. Seed is idempotent: it skips a database that already has offices.
