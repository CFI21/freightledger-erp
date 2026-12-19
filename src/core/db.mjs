// Transaction manager + thin query wrapper over PGlite (PostgreSQL)
export class Tx {
  constructor(db) { this.db = db; this.depth = 0; this.spSeq = 0; }
  async q(sql, params = []) {
    const r = await this.db.query(sql, params);
    return r.rows;
  }
  async one(sql, params = []) {
    const rows = await this.q(sql, params);
    return rows[0] ?? null;
  }
  async val(sql, params = []) {
    const row = await this.one(sql, params);
    if (!row) return null;
    return Object.values(row)[0];
  }
  async run(sql, params = []) {
    return this.db.query(sql, params);
  }
  /** Run fn inside a savepoint: all-or-nothing on its own; a failure rolls back just this block and rethrows. */
  async atomic(fn) {
    this.spSeq = (this.spSeq || 0) + 1;
    const name = `sp_${this.spSeq}`;
    await this.db.query(`SAVEPOINT ${name}`);
    try {
      const r = await fn();
      await this.db.query(`RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (e) {
      try { await this.db.query(`ROLLBACK TO SAVEPOINT ${name}`); await this.db.query(`RELEASE SAVEPOINT ${name}`); } catch { /* ignore */ }
      throw e;
    }
  }
}

export class Db extends Tx {
  constructor(client) { super(client); this.client = client; }

  /** Run fn inside a real DB transaction. Nested calls reuse the active transaction. */
  async tx(fn) {
    if (this.depth > 0) return fn(this);
    await this.client.query('BEGIN');
    this.depth++;
    try {
      const result = await fn(this);
      this.depth--;
      await this.client.query('COMMIT');
      return result;
    } catch (e) {
      this.depth--;
      try { await this.client.query('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }
}

export function fail(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (extra) e.extra = extra;
  throw e;
}

export function json(v) { return JSON.stringify(v ?? null); }
export function parseJson(v) { return typeof v === 'string' ? JSON.parse(v) : v; }
