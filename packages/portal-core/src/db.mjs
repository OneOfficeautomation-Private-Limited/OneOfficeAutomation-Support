// One database API on MySQL/MariaDB (the server) or SQLite (tests and local runs, Node's built-in node:sqlite).
// Shared by the portals (support, store); each has its own database.
// Rules that keep the SQL portable: `?` parameters, times stored as UTC text 'YYYY-MM-DD HH:MM:SS' (now(), toDate()),
// JSON stored as text, booleans as 0/1, no ON DUPLICATE KEY (use upsert()), tables made with the schema DSL below.

/** Current UTC time as stored in the database. */
export const now = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
/** A stored time back to a Date (null stays null). */
export const toDate = (s) => (s == null ? null : s instanceof Date ? s : new Date(`${String(s).replace(' ', 'T')}Z`));

function param(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return now(v);
  if (v !== null && typeof v === 'object' && !Buffer.isBuffer(v)) return JSON.stringify(v);
  return v;
}

export async function createDb(cfg) {
  if (cfg.dialect === 'sqlite') return sqliteDb(cfg);
  if (cfg.dialect === 'mysql') return mysqlDb(cfg);
  throw new Error(`Unknown database dialect: ${cfg.dialect}`);
}

async function sqliteDb({ file = ':memory:' }) {
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  let depth = 0;
  const api = {
    dialect: 'sqlite',
    async all(sql, params = []) { return raw.prepare(sql).all(...params.map(param)).map((r) => ({ ...r })); },
    async get(sql, params = []) { const r = raw.prepare(sql).get(...params.map(param)); return r ? { ...r } : undefined; },
    async run(sql, params = []) {
      const r = raw.prepare(sql).run(...params.map(param));
      return { insertId: Number(r.lastInsertRowid), changes: Number(r.changes) };
    },
    async exec(sql) { raw.exec(sql); },
    async tx(fn) {
      // nested calls join the outer transaction (SQLite has one connection)
      if (depth > 0) return fn(api);
      depth++;
      raw.exec('BEGIN IMMEDIATE');
      try { const out = await fn(api); raw.exec('COMMIT'); return out; } catch (e) { raw.exec('ROLLBACK'); throw e; } finally { depth--; }
    },
    async lock(_name, fn) { return fn(); },
    async close() { raw.close(); },
  };
  return withHelpers(api);
}

async function mysqlDb({ host, port = 3306, user, password, database, connectionLimit = 10 }) {
  const mysql = await import('mysql2/promise');
  const lockPrefix = `${database}_`.slice(0, 40);
  const pool = mysql.createPool({
    host, port, user, password, database, connectionLimit, dateStrings: true, timezone: 'Z', charset: 'utf8mb4_unicode_ci',
    supportBigNumbers: true, bigNumberStrings: false,
  });
  const wrap = (conn) => ({
    dialect: 'mysql',
    async all(sql, params = []) { const [rows] = await conn.query(sql, params.map(param)); return rows; },
    async get(sql, params = []) { const [rows] = await conn.query(sql, params.map(param)); return rows[0]; },
    async run(sql, params = []) { const [r] = await conn.query(sql, params.map(param)); return { insertId: Number(r.insertId), changes: Number(r.affectedRows) }; },
    async exec(sql) { await conn.query(sql); },
  });
  const api = {
    ...wrap(pool),
    async tx(fn) {
      const conn = await pool.getConnection();
      const t = withHelpers({ ...wrap(conn), tx: (f) => f(t), lock: (_n, f) => f(), close: async () => {} });
      try { await conn.beginTransaction(); const out = await fn(t); await conn.commit(); return out; } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
    },
    /** One holder at a time across processes (jobs): MySQL GET_LOCK; skipped when another holds it. */
    async lock(name, fn) {
      const conn = await pool.getConnection();
      try {
        const [[r]] = await conn.query('SELECT GET_LOCK(?, 0) AS got', [`${lockPrefix}${name}`]);
        if (!r.got) return undefined;
        try { return await fn(); } finally { await conn.query('SELECT RELEASE_LOCK(?)', [`${lockPrefix}${name}`]); }
      } finally { conn.release(); }
    },
    async close() { await pool.end(); },
  };
  return withHelpers(api);
}

function withHelpers(db) {
  db.insert = async (table, values) => {
    const keys = Object.keys(values);
    const r = await db.run(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => values[k]));
    return r.insertId;
  };
  db.update = async (table, id, values) => {
    const keys = Object.keys(values);
    if (!keys.length) return 0;
    return (await db.run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => values[k]), id])).changes;
  };
  /** Insert or update the row with these key columns. */
  db.upsert = async (table, key, values) => {
    const where = Object.keys(key);
    const row = await db.get(`SELECT * FROM ${table} WHERE ${where.map((k) => `${k} = ?`).join(' AND ')}`, where.map((k) => key[k]));
    if (row) {
      const keys = Object.keys(values);
      if (keys.length) await db.run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE ${where.map((k) => `${k} = ?`).join(' AND ')}`, [...keys.map((k) => values[k]), ...where.map((k) => key[k])]);
      return row.id;
    }
    return db.insert(table, { ...key, ...values });
  };
  return db;
}

// ---------- schema DSL ----------
// table('tickets', { id: 'id', subject: 'str:300!', org_id: 'ref!', closed_at: 'time', custom: 'json', urgent: 'bool' },
//       { indexes: [['org_id'], ['status', 'updated_at']], unique: [['number']] })
// Types: id, ref (a row id), int, bigint, str:N, text, bool, time, json, date (YYYY-MM-DD text). "!" = NOT NULL.
// A default: 'int!=0', "str:20!='open'".
export function table(name, columns, { indexes = [], unique = [] } = {}) { return { name, columns, indexes, unique }; }

function colSql(dialect, name, spec) {
  const m = spec.match(/^([a-z]+)(?::(\d+))?(!)?(?:=(.+))?$/);
  if (!m) throw new Error(`Bad column spec ${name}: ${spec}`);
  const [, type, len, notNull, def] = m;
  const my = dialect === 'mysql';
  if (type === 'id') return `${name} ${my ? 'BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT'}`;
  const t = {
    ref: 'BIGINT', int: 'INTEGER', bigint: 'BIGINT', str: my ? `VARCHAR(${len ?? 255})` : 'TEXT', text: my ? 'MEDIUMTEXT' : 'TEXT',
    bool: my ? 'TINYINT(1)' : 'INTEGER', time: my ? 'DATETIME' : 'TEXT', json: my ? 'MEDIUMTEXT' : 'TEXT', date: my ? 'CHAR(10)' : 'TEXT',
  }[type];
  if (!t) throw new Error(`Bad column type ${name}: ${type}`);
  let d = def;
  if (type === 'bool' && d === undefined && notNull) d = '0';
  return `${name} ${t}${notNull ? ' NOT NULL' : ''}${d !== undefined ? ` DEFAULT ${d}` : ''}`;
}

export function createTableSql(dialect, t) {
  const cols = Object.entries(t.columns).map(([n, s]) => colSql(dialect, n, s));
  const out = [`CREATE TABLE IF NOT EXISTS ${t.name} (\n  ${cols.join(',\n  ')}\n)${dialect === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci' : ''}`];
  const ix = (cols2, uq) => {
    const n = `${uq ? 'ux' : 'ix'}_${t.name}_${cols2.join('_')}`.slice(0, 60);
    return dialect === 'mysql'
      ? `CREATE ${uq ? 'UNIQUE ' : ''}INDEX ${n} ON ${t.name} (${cols2.join(', ')})`
      : `CREATE ${uq ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${n} ON ${t.name} (${cols2.join(', ')})`;
  };
  for (const c of t.indexes) out.push(ix(c, false));
  for (const c of t.unique) out.push(ix(c, true));
  return out;
}

/**
 * Applies each module's migrations once, in order. A migration is { id, tables: [table(...)], sql?: (dialect) => [..] }.
 * MySQL has no CREATE INDEX IF NOT EXISTS, so a migration (tables and indexes) runs only once, recorded in schema_migrations.
 */
export async function migrate(db, modules) {
  for (const s of createTableSql(db.dialect, table('schema_migrations', { id: 'id', module: 'str:60!', migration: 'str:60!', applied_at: 'time!' }, { unique: [['module', 'migration']] })))
    await db.exec(s).catch((e) => { if (!/exists|Duplicate key name/i.test(e.message)) throw e; });
  const applied = new Set((await db.all('SELECT module, migration FROM schema_migrations')).map((r) => `${r.module}/${r.migration}`));
  const done = [];
  for (const m of modules) {
    for (const mig of m.migrations ?? []) {
      if (applied.has(`${m.id}/${mig.id}`)) continue;
      for (const t of mig.tables ?? []) for (const s of createTableSql(db.dialect, t)) await db.exec(s);
      for (const s of mig.sql?.(db.dialect) ?? []) await db.exec(s);
      await db.insert('schema_migrations', { module: m.id, migration: mig.id, applied_at: now() });
      done.push(`${m.id}/${mig.id}`);
    }
  }
  return done;
}
