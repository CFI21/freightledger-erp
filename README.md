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

Useful environment variables:

- `ERP_DB_DIR` – alternate database directory (relative to `erp/`), e.g. `../../data/pgdb_demo1`
- `PORT` / `HOST` – listen address (default `3000` / `0.0.0.0`)
- `X-User` header – act as `admin`, `manager`, `accountant`, `operator` or `rot.manager` (default `admin`)

## What is implemented

### Step 1 — Unified schema + Logistics CoA
- `src/db/schema.sql` — organisations, partners, shipments/charges, WMS, fleet/HR, GL, settlements, event outbox, AI documents, bank reconciliation, audit/governance.
- `src/db/booking_ext.sql`, `src/db/booking_modes.sql`, `src/db/trade_documents.sql`, `src/db/container_management.sql`, `src/db/container_owner.sql` — additive migrations for job-mode metadata, import/export flow, trade documents, container management and container owners/refunds. Applied with `IF NOT EXISTS`; existing databases are never rebuilt.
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
- `src/services/copilot.mjs` — NL command → reviewed draft voucher → `VENDOR_BILL` event.
- `src/services/ops.mjs` — fuzzy bank-statement reconciliation (CSV/MT940), fee proposals, anomaly guardrails.

### Step 4 — Application
- `src/server.mjs` — Fastify routes covering masters, freight bookings, quotes, shipments, events, GL, settlements, inter-office, WMS, fleet, payroll, reports, AI, bank import and dashboard.
- `web/` — keyboard-first split-screen console:
  - **Operations Forms** — one unified **Create Job** form with a job-mode selector (SEA, AIR, LOGISTICS, WM, CUSTOMS) and import/export flow, plus Logistics (milestones, container stuffing/destuffing, BL/AWB references, trade documents), quotes, WMS, fleet/HR, JV/FX/period control, inter-office and sub-agent forms. Every button calls the same transactional API as the rest of the ERP.
  - **Dashboard** — TB/BS/P&L invariants, AR aging, anomalies, shipment margins.
  - **Shipment sheet** — Estimated / Accrued / Actual / live margin, charge grid, timeline, invoice & milestone actions.
  - **AI voucher entry** — document viewer beside the confidence-scored extraction grid.
  - **Settlement matrix** — open AR/AP, deductions, advance application, preview/post.
  - **Bank reconciliation**, **financial reports**, **governance/audit**.
  - **Container Management** — depot network, container master, movement ledger, agent task board, per-branch summary, Owners & refunds, and Reports (agent stock, owners, movement status). Container fees, owner charges and completed agent tasks post billable charges to the same Job ID.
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

Dedicated view (`9`) with five tabs: Containers, Movements, Depots, Agent tasks and Branch summary.

- `POST /api/containers/depots`, `GET /api/containers/depots` — branch-owned CY/CFS depot register.
- `POST /api/containers`, `GET /api/containers` — container master (type, owner, status, branch, depot, agent, Job ID, free-time date).
- `POST /api/containers/movements`, `GET /api/containers/movements` — gate in/out, loading, discharge, transfer, depot moves, agent handover, empty return, customs hold/release and inspection. Each movement updates the container's live branch/depot/agent/status and can post a billable SELL charge to the Job ID.
- `POST /api/containers/tasks`, `GET /api/containers/tasks` — agent tasks (pickup, delivery, stuffing, customs, empty return, inspection, repair, documentation) by branch and agent.
- `POST /api/containers/tasks/:id/status` — assign/start/complete/cancel; completing with a fee posts the charge to the Job ID.
- `GET /api/containers/branch-summary` — container counts, movements in/out, depots and open/done tasks per branch.

**Container owners, refunds and stock:**

- `POST/GET /api/containers/owners` — lessor register with lease rate, deposit, currency and payment terms.
- `POST/GET /api/containers/owner-charges` — lease, detention, demurrage, damage, repair, cleaning, seal, storage, handling, deposit and refund charges. `TO_OWNER` posts a COST line to the Job ID; `FROM_OWNER` posts a SELL/recovery line.
- `POST /api/containers/owner-settlements` — allocates a payment/refund across open owner charges (full or partial) and records settlement lines.
- `POST /api/containers/owner-stock-return` — returns a container into owner stock, clears the job link, posts the deposit refund or damage charge and stamps `owner_stock_since`.
- `GET /api/containers/owner-statement` — per-owner stock, open balances, charges and settlements.
- `GET /api/containers/agent-stock` — containers held per agent/branch with status breakdown.
- `GET /api/containers/movement-status` — every container's live status, branch/depot/agent/owner and last movement, retaining the last Job ID after owner-stock return.

## Reports

Trial Balance, P&L, Balance Sheet, Cash Flow, Shipment Profitability, AR/AP Aging, Sub-Agent SOA, Inter-Office Reconciliation, Tax/VAT register and HQ Consolidation. All filterable by office, shipment, currency and date.

## Tests

```bash
npm test           # 16 ledger/API/browser acceptance checks
npm run smoke:ops  # browser smoke test of every form, trade documents, container management, owner refunds and reports
```

Runs 16 acceptance checks on an in-memory PostgreSQL: DB-level balance constraint, immutability/reversals, credit gate + override, accrual lifecycle and variance flag, settlement FX/deductions/disputes, SOA netting, inter-office elimination, report reconciliation, idempotency, bank reconciliation, AI extraction/NL parsing, plus a Playwright E2E smoke test of the UI.

## Demo data

`npm run seed` loads HQ + Jebel Ali + Rotterdam + Singapore, dual-role sub-agents, FX rates, 7 shipments, posted accruals/invoices/settlements, WMS slab billing, fleet/payroll, FX revaluation, bank reconciliation and anomaly examples. Seed is idempotent: it skips a database that already has offices.
