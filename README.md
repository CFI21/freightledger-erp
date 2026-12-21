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
- `SESSION_HOURS` – session lifetime in hours (default `12`)
- `COOKIE_SECURE` – set to `1` to add `Secure` flag to the session cookie (recommended behind HTTPS)
- `CORS_ORIGIN` – comma-separated allowed origins for cross-origin API calls; empty = same-origin only
- `LOGIN_MAX_FAILS` – failed attempts before account lockout (default `5`)
- `LOGIN_LOCK_MINUTES` – lockout duration in minutes (default `15`)

## Sign in

**No passwords are stored in source or shown on the sign-in screen.** On an empty database the first boot creates initial passwords that must be changed on sign-in:

| User ID | Initial password | Role |
|---|---|---|
| `admin` | `ADMIN_INITIAL_PASSWORD` env var, else a random password printed once in the server log | ADMIN |
| `manager`, `accountant`, `operator`, `rot.manager` | random one-time password printed once in the server log | MANAGER / ACCOUNTANT / OPERATOR / MANAGER (Rotterdam) |

For local demos and the automated tests, start with `DEV_DEMO_PASSWORDS=1` to restore the fixed quick-start demo passwords (defined in `src/core/security.mjs`). Never enable that flag on a public host.

**Locked out on first run?** While the `admin` account still uses its initial one-time password the sign-in screen shows a **First-time setup: set the admin password** button (`POST /api/auth/claim-admin`): it sets the admin password immediately (min 10 chars, letters + digits), clears any lockout and invalidates old admin sessions, so the one-time password no longer works. The button disappears as soon as the admin password is set (the endpoint then answers 409). If the admin is locked from failed attempts but the password typed matches the deployed `ADMIN_INITIAL_PASSWORD` and the account is still on its initial password, the lockout is cleared on that successful attempt. As a server-side backstop the forced password change is enforced on every API route: an initial-password session gets **428 `PASSWORD_CHANGE_REQUIRED`** on any call except `/api/auth/{me,login,logout,change-password,bootstrap-status,claim-admin}`, `/api/health` and `/api/ai/status`.

After login the server returns a Bearer token and sets an `HttpOnly; SameSite=Strict` cookie. Subsequent API calls must include the cookie or `Authorization: Bearer <token>`. `/api/health` is public and returns minimal data when anonymous.

## What is implemented

### Step 1 — Unified schema + Logistics CoA

- `src/db/schema.sql` — organisations, partners, shipments/charges, WMS, fleet/HR, GL, settlements, event outbox, AI documents, bank reconciliation, audit/governance.
- `src/db/booking_ext.sql`, `src/db/booking_modes.sql`, `src/db/trade_documents.sql`, `src/db/container_management.sql`, `src/db/container_owner.sql`, `src/db/container_partner_history.sql`, `src/db/demurrage_detention.sql`, `src/db/detention_tariff_apply.sql`, `src/db/container_damage_repair.sql`, `src/db/det_customer_billing.sql`, `src/db/geo_regions.sql`, `src/db/container_journey.sql`, `src/db/auth_sessions.sql`, `src/db/det_customer_fx.sql`, `src/db/lease_accrual.sql`, `src/db/container_acq_cost.sql`, `src/db/demurrage_waiver.sql`, `src/db/damage_approval.sql` — additive migrations for job-mode metadata, import/export flow, trade documents, container management, container owners/refunds, partner-change history, DEM/DET slab tariffs + tariff applications, damage/repair records, customer DEM/DET billing, geography, container journey and production auth/RBAC. Applied with `IF NOT EXISTS`; existing databases are never rebuilt.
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
  - **Dashboard** — TB/BS/P\&L invariants, AR aging, anomalies, shipment margins, and an **Office performance** table (revenue, COGS, gross profit, margin %, opex, net profit, open AR, shipments, job margin, anomalies per office; ADMIN rows filter the dashboard to that office). Non-ADMIN users with an office are locked to it: the office filter is fixed to their branch, office selects in forms are disabled, and the **Consolidation** report is ADMIN-only.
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

**Acquisition cost posting & one-way drop-off:** the **Post acquisition cost** card posts the journey cost — **Purchase / Exchange** is capitalised to asset **1400 Container Fleet** (Dr) against **1220 Bank** (cash) or **2100 Trade Accounts Payable** (credit), and postings of USD 2,500 or more park in the approval queue until a second approver posts them; **One-way lease** fees are charged to the lessor owner as a `LEASE_RENT` TO_OWNER owner charge (charge code **OWF**, cost 5175) and optionally pushed to the Job ID as a COST line. **Preview acquisition cost** shows the plan first. The **Acquisition cost posting register** (`#acqCostCard`) lists every journey container with its posting state, voucher and owner charge; the **One-way drop-off alerts** card (`#oneWayDropOffCard`, and a summary card on the Dashboard) flags one-way containers past their `return_office_id` drop-off allowance as `OVERDUE` / `DUE_SOON`, with a filter for the window and as-of date. Overdue drop-offs also appear in the anomaly feed (`ONE_WAY_DROPOFF_OVERDUE`).

**DEM/DET waiver workflow:** any posted tariff application with an owner charge can be waived or reduced from the DEM/DET tab (**Request waiver**; choose **Full** or **Partial** with an amount and a mandatory reason). Nothing is touched while the request is `REQUESTED` — it appears in **Waiver requests awaiting approval** (`#detWaiverPendingCard`) and raises a `DET_WAIVER_PENDING` anomaly. A manager (ADMIN/MANAGER, and never the requester — maker-checker) approves or rejects it from the queue or the **Waiver** column; approval reduces (or cancels) the owner charge and the linked Job COST line, scales the customer SELL line proportionally (credit note for an already-invoiced customer leg), posts a `DET_WAIVER` journal voucher (Dr 2100 Trade Payables / Cr 5110 DEM/DET cost) and records `DET_WAIVER_*` audit rows (visible via `GET /api/containers/det-waivers`). Rejected requests can be re-requested; a Governance card summarises pending waivers.

**Damage repair approval threshold:** repairs whose USD value (max of cost/revenue × FX) reaches the configurable threshold (`app_settings.damage_approval_threshold_usd`, default **1000**, `0` disables) are created `PENDING` and cannot be posted until a manager approves them (**Approve / Reject** in the Damage & repair tab, `#dmgApprovalPendingCard`, or the Governance card). `PENDING` and `REJECTED` records are refused by `POST …/post`; a record that crosses the threshold at post time is parked for approval. Pending records raise a `DAMAGE_APPROVAL_PENDING` anomaly; `GET /api/containers/damage-approvals` returns the queue and the threshold.

**Global stock:** the Reports tab opens with **Global container stock & availability** — KPI cards (active, available, allocated, blocked, in owner stock, with agent), status mix and roll-up tables by continent, region, country and branch with share %, availability % and utilisation %.

**Booking projection & sourcing decision:** below the global stock card, it projects open container demand in a date window (`from_date` → `to_date`, `holding_days`) against available stock (+ expected releases) by branch, country and continent and shows **surplus / shortfall** plus a per branch × container type recommendation: **use stock**, **lease**, **rent**, **one-way** or **purchase** with estimated costs (lease 25/day, rent +25% premium, one-way 14 days, purchase cost; assumptions overridable in "Projection settings"). Monthly projection table shows jobs, required, to source, available, releases, surplus and shortfall per month.

**Multi-container jobs:** a Job ID carries a first-class list of containers, stored as `cntr_containers.shipment_id` (one container master row per container, so every movement, owner charge, DEM/DET application and damage record hangs off the job). The **Create Job** form takes a multi-line container list — one container per line as `NUMBER [TYPE] | SEAL | NOTE` (e.g. `MSCU1234567 40HC | SL123456 | shipper seal`), or comma/semicolon separated numbers; invalid tokens are rejected with 422 instead of being silently dropped. The job shipment sheet's **Containers** tab lists the linked containers and offers a list editor (add a line to attach, remove a line to detach) plus a **Detach** button per row. `shipments.container_no` is a derived summary (`"MSCU1234567, TCLU7654321"`, first type in `container_type`) re-synced on every change. `GET/POST /api/shipments/:id/containers`, `DELETE /api/shipments/:id/containers/:container_no`.

**Outbound documents (PDF):** the **Logistics** tab generates a **House Bill of Lading**, **Arrival Notice**, **Delivery Order**, **Debit Note** or **Credit Note** for a Job ID as a real PDF file (built-in PDF 1.4 writer, no external tool) and keeps it in `outbound_documents` so it can be re-opened later. Numbers are automatic (`HBL-`/`AN-`/`DO-`/`DN-`/`CN-YYYY-NNNN`), documents are office-scoped like every other record, and the register offers **PDF** (opens in a new tab, no opener), **Download** (`freightledger-<doc no>-<job no>.pdf`) and **Cancel**. API: `POST/GET /api/outbound-documents`, `GET /api/outbound-documents/:id`, `POST /api/outbound-documents/:id/cancel`, `GET /api/outbound-documents/:id/pdf?disposition=inline|attachment`.

**Auto-registration ("all register"):** creating a freight booking or a booking with a container number, saving BL/container references, or posting a stuffing/destuffing operation automatically registers the container in the container master, registers the carrier/lessor as an owner (`OWN-<partner code>`) when missing, records OWNER/AGENT partner history and logs the gate-out (or loading/discharge) movement. `POST /api/containers/attach` attaches a container to a Job ID explicitly, `POST /api/containers/backfill` (also run at server start and seed) syncs any container referenced on an existing Job ID, and the job shipment sheet shows a **Containers** tab with the linked containers. `GET /api/containers?job_no=SHP-3007` or `?shipment_id=N` filters the register by Job ID.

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
- `GET /api/containers/acquisition-cost` — acquisition cost posting register (`status`, `office_id`, `limit`): posting state, voucher, owner charge, drop-off branch, owner and job per journey container. `POST /api/containers/acquisition-cost` — post the cost (`container_id`, `method: CASH|CREDIT`, `bank_account_code`, `posting_date`, `due_date`, `reference_no`, `push_to_job`, `notes`); `POST /api/containers/acquisition-cost/preview` — posting plan without writing.
- `GET /api/containers/one-way-dropoff` (and `POST` with the same filters) — one-way drop-off alerts (`as_of`, `within_days` default 7, `allowed_days` default 14, `include_all`, `office_id`): buckets `OVERDUE`, `DUE_SOON`, `AT_DROP_OFF`, `UPCOMING`, days left / overdue days, drop-off due date, return vs current branch.
- `GET /api/containers/movement-status` — every container's live status, branch/depot/agent/owner and last movement, retaining the last Job ID after owner-stock return.

**Detention & demurrage slab tariffs:**

- `GET /api/imports`, `POST /api/imports/:kind` (`det-slabs` | `bookings` | `containers`), `GET /api/imports/:kind/template` — CSV bulk imports: dry-run preview by default (`{ csv }`), commit with `{ commit: true }`; template returns a sample CSV attachment
- `GET/POST /api/edi/endpoints`, `GET /api/edi/endpoints/:id`, `POST /api/edi/endpoints/:id/update`, `POST /api/edi/endpoints/:id/delete`, `GET /api/edi/messages` — carrier / agent EDI endpoints (slug, carrier, office, format auto|edifact|json, auto-post, one-time API key); `POST /api/edi/in/:slug` — inbound raw EDIFACT CODECO / JSON container-movement message (key in `X-EDI-Key` or `?key=`, `?commit=1` posts, otherwise preview): arrival 5 creates the import job + DEM/DET tariff, refused 1–4/7 raises a hold, release 6/9 lifts it, empty return 8 records the return; `GET /api/imports/edi-movements/sample?format=edifact|json` sample message.
- `POST/GET /api/containers/det-slabs` — slabs by applicable country, port (UN/LOCODE), DEMURRAGE/DETENTION, container type, day range and daily rate (seeded for AE/JEA, NL/ROT, SG/SIN, US/LAX).
- `POST /api/containers/det-quote` — quote a period against the slab table (free days then day-by-day slabs × containers).
- `POST /api/containers/det-owner-charge` — post a quoted DEM/DET charge to the container's owner (TO_OWNER COST / FROM_OWNER SELL) and optionally to the Job ID.
- `POST /api/containers/det-preview` — resolve the applicable country/port from the job's POL/POD UN/LOCODE and the free time from the container's `free_until`, then price the period without posting.
- `POST /api/containers/det-apply` — apply the applicable tariff to a container: resolves location/dates, computes slabs and records a `DTA-YYYY-00001` application. `bill_to` selects the legs: `OWNER` (default — DEM/DET owner charge, `TO_OWNER` COST / `FROM_OWNER` SELL), `CUSTOMER` (SELL `DEM`/`DET` charge on the Job ID, WIP, ready for AR invoicing) or `BOTH` (owner cost + customer SELL from one application). **FX:** when the slab currency differs from the Job currency, the customer leg is converted with the `fx_rates` rate on/before the tariff end date (direct pair, or the exact 8dp reciprocal of the reverse pair — e.g. USD→EUR `0.92592593` from EUR→USD `1.08`) and posted in the Job currency; the response carries `customer_fx: { tariff_currency, tariff_amount, job_currency, amount, fx, converted }` and the application keeps both the tariff-currency total and the converted amount.
- `GET /api/containers/det-applications` — applied tariff register with owner charge, customer charge status, `customer_amount` / `customer_currency` (Job currency) and `customer_tariff_amount` / `customer_tariff_currency` / `customer_fx_rate`.
- `POST /api/containers/det-applications/:id/invoice` — issue the AR invoice for the customer leg only (bills just that DEM/DET SELL charge, in the Job currency and equal to the converted amount, with VAT and margin guard; manager override supported); the register shows `INVOICED` and the UI offers an **Invoice customer** action.
- `POST /api/containers/det-applications/:id/waive` — request a waiver (`mode: FULL|PARTIAL`, `amount` for PARTIAL, mandatory `reason`); `POST …/waive/approve` and `…/waive/reject` — manager decision (`approve` permission, maker-checker: the requester gets 403). `GET /api/containers/det-waivers` → `{ pending, audit }` (waiver audit trail from `voucher_audit_log`).

**Damage & repair with payer / collector roles:**

- `POST/GET /api/containers/damage-repairs` — record `DR-YYYY-00001` with damage type, severity, vendor, cost, revenue and who pays (`OWNER`, `AGENT`, `COMPANY`) and who collects (`OWNER`, `AGENT`, `COMPANY`).
- `POST /api/containers/damage-repairs/:id/post` — posts cost and revenue to the right ledger: COMPANY → `REP` COST/SELL on the Job ID; OWNER → owner charge (`REPAIR` FROM_OWNER for cost, `DAMAGE` TO_OWNER for revenue); AGENT → agent receivable / agent payable. Marks the record `SETTLED`.
- `GET /api/containers/damage-summary` — cost & revenue by owner and by agent.
- `POST /api/containers/damage-repairs/:id/approve` / `…/reject` — manager decision on a repair whose USD value reached the threshold (`app_settings.damage_approval_threshold_usd`, default 1000; `approve` permission, maker-checker 403 for the creator). `GET /api/containers/damage-approvals` → `{ pending, threshold_usd }`.

## Reports

Trial Balance, P\&L, Balance Sheet, Cash Flow, Shipment Profitability, AR/AP Aging, Sub-Agent SOA, Inter-Office Reconciliation, Tax/VAT register and HQ Consolidation. All filterable by office, shipment, currency and date.

## Tests

```bash
npm test           # 31 ledger/API/browser acceptance checks (incl. authentication & RBAC, FX reciprocal, zero-cost edition, lease accrual, admin claim, free-time det-exposure, owner statement PDF/CSV export, acquisition cost posting + one-way drop-off, DEM/DET waiver + damage repair approval, multi-container jobs, rate cards & tariff agreements, LCL consolidation / co-load, per-office data scoping, outbound documents PDF, CSV imports)
npm run smoke:ops  # browser smoke test of login + forced password change, every form, trade documents, outbound PDF documents (generate, open, download, cancel), container management, owner refunds, DEM/DET tariffs, free-time expiry alerts, waiver approval, damage/repair approval, multi-container job sheet, copilot skills and reports
```

Runs 32 acceptance checks on an in-memory PostgreSQL plus the live server: DB-level balance constraint, immutability/reversals, credit gate + override, accrual lifecycle and variance flag, settlement FX/deductions/disputes, SOA netting, inter-office elimination, report reconciliation, idempotency, FX rate lookup (direct + 8dp reciprocal), bank reconciliation, AI extraction/NL parsing, NVOCC container/DEM-DET/damage skills, **authentication & RBAC** (no anonymous access, `X-User` ignored, scrypt passwords, session revocation, lockout after 5 failed attempts, the 428 forced-password-change gate, login audit log, operator cannot manage users or see the user directory), and a Playwright E2E smoke test of the UI (login, forced first-login password change, navigation), plus the **zero-cost edition** check (no default passwords in source/HTML, random one-time bootstrap, `ADMIN_INITIAL_PASSWORD`, first-run detection, Gemini key validation, offline rule-based `parseCommand`), the **lease accrual** check (period preview `CHARGEABLE`, idempotent post `LEASE-2026-02-<container>` with job COST line, future month rejected, report + owner statement accrued vs charged), and the **first-run admin claim** check (`claim-admin` works while admin has an initial password — also after a one-time sign-in — and is refused once a real password is set; claim/unlock audit rows do not flip `first_run`; correct `ADMIN_INITIAL_PASSWORD` clears a first-run lockout while a non-env password stays locked), the **owner statement PDF/CSV export** check (printable HTML + CSV statement, register CSV exports, RBAC header checks), and the **acquisition cost posting & one-way drop-off** check (purchase cost Dr 1400 Container Fleet / Cr 1220 Bank or 2100 AP, ≥ USD 2,500 parked for maker-checker approval, one-way lease fee → `LEASE_RENT` TO_OWNER owner charge `OWF` + Job COST line, drop-off `OVERDUE`/`DUE_SOON`/`AT_DROP_OFF` alerts + `ONE_WAY_DROPOFF_OVERDUE` anomaly, RBAC), and the **Phase 3.7 DEM/DET waiver + damage repair approval** check (waiver request → pending queue + anomaly → self-approval 403 → manager approval reduces owner charge, scales the customer SELL line or posts a `CREDIT_NOTE` for an invoiced leg, posts the `DET_WAIVER` voucher, audit trail; reject + full waiver; damage repair above the USD 1,000 threshold parks `PENDING`, post is refused, approve → post → `SETTLED`, self-approval 403, `0` disables the threshold). The **Phase 4 rate cards & tariff agreements** check covers card validation (mode/service pairing, charge code, currency, dates, partner; UNIT cards qty = 1), matching by mode/service/direction/lane/container type/validity/partner (partner-specific card beats a generic card, exact container type beats untyped, expired and future cards ignored, cancelled cards never matched), per-container freight and local charges, W_M (LCL) and KG (AIR) weight-basis pricing with minimum charge, card-currency conversion to the job currency through the USD cross rate plus a `fx_missing` warning when no rate exists, booking prefill from cards (manual estimates win, `use_rate_card:false` skips, `rate_card_prefill` in the result, SELL before COST), and idempotent apply / `replace:true` re-booking after a card price change. The **Phase 4.5 multi-container jobs** check covers the container list parser (`NUMBER [TYPE] | SEAL | NOTE` lines, comma/semicolon lists, JSON arrays, 422 on invalid tokens), a SEA export job booked with three containers (master rows auto-created with owner + partner history + gate-out, summary `container_no` and first `container_type`, `containerListText` round-trip), editing the list via `setJobContainers` (add / remove / retype / seal / notes, idempotent re-save, detached container stays in the master), `detachContainerFromJob` (summary re-sync, 409 when not on the job, 404 unknown), clearing the list, and a destuffing operation posting a DISCHARGE movement per container. It also covers the **LCL consolidation / co-load** check (consolidation header validation, `OCEAN_LCL`-only house candidates, job-default measures, W/M = max(CBM, kg/1000) allocation bases, allocate from the master job's COST lines, posting each house's share as `CONSOL` COST lines, partial failure on the margin guard, reversal and close accrual). The **Phase 5 per-office data scoping** check signs in as ADMIN (HQ) and an office-2 operator: list filters are forced to the user's office (a `?office_id=1` query is ignored), cross-office detail/mutations return 403 `OFFICE_SCOPE`, creates are pinned to the user's office, vouchers / bank statements / settlements stay inside the office, the group consolidation report is ADMIN-only, `/api/dashboard` returns per-office performance rows (`office_scope: group | office`, `GET /api/dashboard/offices`), rate cards are per-office (own + group-wide only, no peek/cancel of another office's card), and AI documents are restricted to the uploader. The **outbound documents (PDF)** check renders all five types (House B/L, Arrival Notice, Delivery Order, Debit Note, Credit Note) with the built-in PDF writer: valid PDF 1.4 files stored per Job ID with auto numbers (HBL/AN/DO/DN/CN-YYYY-NNNN), cargo/BL/vessel details in the page text, Debit/Credit note totals from the job SELL lines converted to USD, duplicate numbers refused 409, generation + download refused cross-office (403 `OFFICE_SCOPE`), list by office/status without PDF bytes, cancel one-way (second cancel 409), and the HTTP route: 200 `application/pdf` inline or attachment, raw bytes starting `%PDF-1.4`, 401 without a session. The **CSV imports** check covers `parseCsv` (quoted fields, doubled quotes, embedded commas/newlines, BOM), the `/api/imports` kinds + headers and template downloads, and the three importers — tariff slabs (preview writes nothing; commit creates the valid tiers, skips duplicates, reports bad rows per line; re-import skips everything), bookings (SEA/AIR/ROAD/WM/CUSTOMS jobs created through `createFreightBooking` with job numbers, estimate lines, container registration and the credit gate; `override=true` only for managers; customers / carriers resolved by code, name or id; office scoping; a 19-cell row is a row-shape error), container lists (new container gets a GATE_OUT movement unless `movement=NONE`, existing container on the job is updated or skipped when unchanged, job container summary + `job_lists`), per-row savepoints, the `IMPORT_*` audit rows, and HTTP session / RBAC (VIEWER 403, operator own-office only) / preview / commit / audit.

## Demo data

`npm run seed` loads HQ + Jebel Ali + Rotterdam + Singapore, dual-role sub-agents, FX rates, 7 shipments, posted accruals/invoices/settlements, WMS slab billing, fleet/payroll, FX revaluation, bank reconciliation and anomaly examples. Seed is idempotent: it skips a database that already has offices.

The seeded users are listed under **[Sign in](#sign-in)**. Every seeded account starts with `must_change_password = TRUE`, so the first sign-in opens a modal that forces a new password (min 10 chars, mixed case, a digit and a symbol) before the console is usable. Initial passwords: `admin` takes `ADMIN_INITIAL_PASSWORD` when set, otherwise every seeded user gets a random 14-char password printed **once** in the server log (`[security] INITIAL PASSWORD for <user>: …  (shown once; must change on first login)`). The server log prints `[security] N user(s) still use an initial password` while any one remains in use. `DEV_DEMO_PASSWORDS=1` restores the fixed test-only passwords and must never be set on a public host.

## Authentication & user management

- **Login** (`POST /api/auth/login`) with user ID + password. Passwords are stored as scrypt hashes (N=16384, r=8, p=1) with per-user salts and compared timing-safely. Five wrong attempts lock the account for 15 minutes (`423`); the IP + username pair is also throttled (`429`). Every attempt is written to `auth_login_log` (username, success, IP, user agent).
- **Sessions** are opaque 256-bit tokens kept server-side only as SHA-256 hashes in `auth_sessions` with an expiry (`SESSION_HOURS`, default 12 h). Logout revokes the session; changing a password, resetting one or deactivating a user revokes that user's sessions.
- **Roles / rights** — `ADMIN`, `MANAGER`, `ACCOUNTANT`, `OPERATOR`, `VIEWER`. Every `/api` route is mapped to a permission in `permissionFor()` (`src/core/security.mjs`): read for all signed-in roles, write for ADMIN/MANAGER/ACCOUNTANT/OPERATOR, approve for ADMIN/MANAGER, GL posting for ADMIN/MANAGER/ACCOUNTANT, master data for ADMIN/MANAGER/ACCOUNTANT, user management for ADMIN only. `ADMIN` implicitly holds every permission.
- **Security headers** on every response: CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Cache-Control: no-store`. Cross-origin state-changing requests are rejected (CSRF) unless the origin is whitelisted via `CORS_ORIGIN`; the session cookie is `HttpOnly; SameSite=Strict` (add `Secure` with `COOKIE_SECURE=1` behind HTTPS). Anonymous `/api/health` returns only `{ ok, time }`.
- **User management UI** — the Governance view (`7`) has a **Users & roles** card (ADMIN only): create a user (user ID, full name, role, office, initial password), edit role / office / full name / active flag, reset a password, list active sessions and revoke any session. Every signed-in user can **Change my password** there.
- **API**: `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/change-password`, `GET /api/auth/sessions`, `POST /api/auth/sessions/:id/revoke`, `GET/POST /api/auth/users`, `POST /api/auth/users/:id`, `GET /api/auth/login-log`.

## Deployment (go live)

The app is one HTTP process (Fastify serves `web/` + `/api`), listens on `PORT`, and keeps its data in a **writable** PGlite directory (`ERP_DB_DIR`, default `data/pgdb_working`). A Docker setup is included:

| File | Purpose |
|---|---|
| `Dockerfile` | Node 22 slim image → `npm ci --omit=dev` → `node src/server.mjs`, healthcheck on `GET /api/health`, volume `/app/data` |
| `docker-compose.yml` | `app` + `caddy` (automatic HTTPS), named volume `freighter_data` for the DB |
| `Caddyfile` | Reverse proxy for `{$DOMAIN}` (Let's Encrypt / ZeroSSL certs) |
| `.env.example` | `DOMAIN`, `COOKIE_SECURE=1`, `CORS_ORIGIN`, `SESSION_HOURS`, login throttling, `ADMIN_INITIAL_PASSWORD`, `GEMINI_API_KEY` |
| `render.yaml` | Render Blueprint (free plan) — see **Free edition** below |

```bash
cp .env.example .env        # set DOMAIN=erp.yourdomain.com (DNS A record -> VPS IP)
docker compose up -d --build
curl https://erp.yourdomain.com/api/health   # {"ok":true,...}
```

Production checklist:

- **HTTPS only** — put Caddy/Nginx in front and set `COOKIE_SECURE=1` (the session cookie is `HttpOnly; SameSite=Strict; Secure`). The server trusts `X-Forwarded-*` (`trustProxy`) for rate limiting and origin checks.
- **Persistent disk** — `ERP_DB_DIR` must survive restarts/redeploys. On the empty database the first start creates the schema and seeds demo users; sign in as `admin` and change every demo password (the log warns while any remains).
- **Backups** — back up the data directory while the server is stopped: `docker run --rm -v freighter_data:/d -v "$PWD":/b alpine tar czf /b/freightledger-data.tgz -C /d .`
- **Firewall** — expose only 80/443 (Caddy); the app container port 3000 is not published.
- **Scale** — PGlite is single-process. Multiple instances / HA need server PostgreSQL (Phase 5 roadmap item; `src/db/pool.mjs` is the only swap point).
- **Without Docker** — `npm ci --omit=dev`, `PORT=3000 HOST=127.0.0.1 ERP_DB_DIR=/var/lib/freightledger/pgdb COOKIE_SECURE=1 node src/server.mjs` under systemd, with Nginx/Caddy for TLS.

### Free edition (zero-cost AI, free hosting)

Everything runs with **no paid services**:

- **AI features are free by default** — the command bar / copilot (`POST /api/ai/draft`, `/api/ai/parse-command`) and vendor-bill extraction run on the built-in deterministic rule engine (no key, no network, no data leaves the server). Optional upgrade: set `GEMINI_API_KEY` (Google AI Studio free-tier key) and commands the rules do not cover fall back to Gemini Flash free tier; an invalid/absent key silently stays rules-only. `GET /api/ai/status` reports the active mode (`rules-only` / `rules+gemini`).
- **No hard-coded passwords** — the sign-in screen no longer contains demo credentials. On an empty database the first boot sets the `admin` password from `ADMIN_INITIAL_PASSWORD` (or a random one printed once in the log); every other seeded user gets a random one-time password printed once. All are forced to change on first sign-in. `DEV_DEMO_PASSWORDS=1` re-enables the old published demo passwords for local demos and the automated tests only — never on a public host.
- **Render hosting on the free plan (HTTPS + `*.onrender.com` subdomain, $0)** — `render.yaml` is a ready **free-only** Blueprint (`plan: free`, no disk, no paid add-ons): push the repo, Render → **New → Blueprint** → pick this repo → set `ADMIN_INITIAL_PASSWORD` (and optionally `GEMINI_API_KEY`) → Deploy. The free instance sleeps after ~15 min idle and its disk is **ephemeral**, so the PGlite directory (`ERP_DB_DIR=/opt/render/project/src/data/pgdb_working`) is re-created fresh on wake — fine for a demo/pilot, data does not survive a redeploy or sleep. **Persistent data for zero dollars:** run `docker-compose.yml` on an always-free VPS (e.g. Oracle Cloud Always Free, Google Cloud free e2-micro, Fly.io/Koyeb free tier) — the `freighter_data` volume keeps the database.
- **Other free hosts** — anything that can run `npm ci --omit=dev` + `node src/server.mjs` with a writable data directory (Fly.io, Koyeb, free VPS tier). Requirements: `PORT` from the platform, `HOST=0.0.0.0`, `ERP_DB_DIR` inside the writable/persistent path, HTTPS in front with `COOKIE_SECURE=1`.
