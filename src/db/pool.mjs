// FreightLedger ERP - database bootstrap (embedded PGlite = real PostgreSQL WASM build, on-disk)
import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.resolve(__dirname, '../../data/pgdb_working');

const SCHEMA_FILES = ['schema.sql', 'coa_seed.sql', 'logic.sql', 'logic_margin.sql', 'logic_views.sql'];
// Additive migrations run after schema bootstrap. They use IF NOT EXISTS so they
// never rebuild or wipe an existing database when new modules are introduced.
const MIGRATION_FILES = ['booking_ext.sql', 'booking_modes.sql', 'trade_documents.sql', 'container_management.sql', 'container_owner.sql', 'container_partner_history.sql', 'demurrage_detention.sql', 'detention_tariff_apply.sql', 'container_damage_repair.sql', 'det_customer_billing.sql', 'geo_regions.sql', 'container_journey.sql', 'auth_sessions.sql', 'det_customer_fx.sql', 'lease_accrual.sql', 'container_acq_cost.sql', 'demurrage_waiver.sql', 'damage_approval.sql', 'rate_cards.sql', 'lcl_consolidation.sql', 'office_scope.sql', 'outbound_documents.sql', 'edi_messages.sql'];
function sig() {
  const h = createHash('sha1');
  for (const f of SCHEMA_FILES) h.update(fs.readFileSync(path.join(__dirname, f)));
  return h.digest('hex').slice(0, 16);
}

async function loadSchema(client) {
  for (const f of SCHEMA_FILES) await client.exec(fs.readFileSync(path.join(__dirname, f), 'utf8'));
}
async function loadMigrations(client) {
  for (const f of MIGRATION_FILES) await client.exec(fs.readFileSync(path.join(__dirname, f), 'utf8'));
}

async function ensureSchema(client) {
  const want = sig();
  // Fresh database: initialise a private schema so the bootstrap DDL never collides with "public".
  const fresh = await client.query(`SELECT to_regclass('app.schema_meta') AS t`);
  if (!fresh.rows[0].t) {
    await client.exec(`DROP SCHEMA IF EXISTS app CASCADE; CREATE SCHEMA app; SET search_path TO app, public;`);
    await loadSchema(client);
    await client.exec(`CREATE TABLE app.schema_meta(id INT PRIMARY KEY, sig TEXT, applied_at TIMESTAMPTZ DEFAULT now()); INSERT INTO app.schema_meta VALUES (1, '${want}');`);
    return;
  }
  const r = await client.query('SELECT sig FROM app.schema_meta WHERE id = 1');
  if (r.rows[0]?.sig === want) return;
  // Existing DB with an older schema signature: rebuild the app schema (dev/demo DB only).
  await client.exec(`DROP SCHEMA app CASCADE; CREATE SCHEMA app; SET search_path TO app, public;`);
  await loadSchema(client);
  await client.exec(`CREATE TABLE app.schema_meta(id INT PRIMARY KEY, sig TEXT, applied_at TIMESTAMPTZ DEFAULT now()); INSERT INTO app.schema_meta VALUES (1, '${want}');`);
}

export async function openDb(dbDir = DATA_DIR) {
  fs.mkdirSync(path.dirname(dbDir), { recursive: true });
  const client = new PGlite(dbDir);
  await client.waitReady;
  await client.exec('SET search_path TO app, public');
  await ensureSchema(client);
  await loadMigrations(client);
  return { client };
}

/** In-memory DB (used by automated tests) */
export async function openMemoryDb() {
  const client = new PGlite();
  await client.waitReady;
  await client.exec('CREATE SCHEMA IF NOT EXISTS app');
  await loadSchema(client);
  await loadMigrations(client);
  return { client };
}
