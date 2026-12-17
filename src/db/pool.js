const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const env = require("../config/env");

let pgPool = null;
let sqliteDb = null;
let activeMode = null;
let txChain = Promise.resolve();

const BOOL_COLS = new Set(["is_active", "is_verified", "is_open", "is_read", "is_published"]);

function translatePgToSqlite(sql) {
  return sql
    .replace(/::int\b/gi, "")
    .replace(/::numeric\b/gi, "")
    .replace(/\bNOW\(\)/gi, "datetime('now')")
    .replace(/\bCURRENT_DATE\b/gi, "date('now', '+8 hours')")
    .replace(/\$(\d+)/g, "?$1");
}

function normalizeSqliteParam(val) {
  if (val === undefined) return null;
  if (val === true) return 1;
  if (val === false) return 0;
  if (val instanceof Date) return val.toISOString();
  return val;
}

function normalizeSqliteRow(row) {
  if (!row || typeof row !== "object") return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = BOOL_COLS.has(k) && (v === 0 || v === 1) ? Boolean(v) : v;
  }
  return out;
}

function runSqliteQuery(sql, params = []) {
  const translated = translatePgToSqlite(sql).trim();
  const cleanParams = params.map(normalizeSqliteParam);
  const upper = translated.toUpperCase();
  const returnsRows =
    upper.startsWith("SELECT") ||
    upper.startsWith("WITH") ||
    upper.startsWith("PRAGMA") ||
    /\bRETURNING\b/i.test(translated);

  try {
    const stmt = sqliteDb.prepare(translated);
    if (returnsRows) {
      const rawRows = stmt.all(...cleanParams);
      const rows = rawRows.map(normalizeSqliteRow);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...cleanParams);
    return { rows: [], rowCount: Number(info.changes || 0) };
  } catch (err) {
    if (String(err.message || "").toLowerCase().includes("unique constraint failed")) {
      err.code = "23505";
    }
    throw err;
  }
}

async function initPool() {
  if (activeMode) return activeMode;

  if (env.dbMode === "postgres" || env.dbMode === "auto") {
    try {
      const dbUrl = env.databaseUrl || "";
      const isLocalPg = /^postgres(ql)?:\/\/[^@]*@?(localhost|127\.0\.0\.1)(:|\/|$)/i.test(dbUrl);
      const disableSsl = /[?&]sslmode=disable\b/i.test(dbUrl);
      const useSsl = !disableSsl && (!isLocalPg || env.nodeEnv === "production" || /[?&]sslmode=/i.test(dbUrl));
      const candidate = new Pool({
        connectionString: dbUrl,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        connectionTimeoutMillis: env.dbMode === "postgres" ? 10000 : 1500,
      });
      await candidate.query("SELECT 1");
      pgPool = candidate;
      activeMode = "postgres";
      return activeMode;
    } catch (err) {
      if (env.dbMode === "postgres") {
        throw new Error(`PostgreSQL connection failed: ${err.message}`);
      }
    }
  }

  // Real persistent SQLite file database (or :memory: when explicitly requested for isolated tests)
  const { DatabaseSync } = require("node:sqlite");
  const dbPath = env.sqlitePath;
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  sqliteDb = new DatabaseSync(dbPath);
  sqliteDb.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    sqliteDb.exec("PRAGMA journal_mode = WAL;");
  }

  const schemaPath = path.join(__dirname, "../../database/schema.sqlite.sql");
  const schemaSql = fs.readFileSync(schemaPath, "utf8");
  sqliteDb.exec(schemaSql);

  activeMode = dbPath === ":memory:" ? "sqlite-memory" : `sqlite:${path.basename(dbPath)}`;
  return activeMode;
}

async function query(sql, params = []) {
  if (!activeMode) await initPool();
  if (pgPool) return pgPool.query(sql, params);
  return runSqliteQuery(sql, params);
}

async function withTransaction(fn) {
  if (!activeMode) await initPool();
  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  // Serialize SQLite transactions cleanly across async handlers
  const run = async () => {
    sqliteDb.exec("BEGIN IMMEDIATE");
    const client = {
      query: async (sql, params = []) => runSqliteQuery(sql, params),
    };
    try {
      const result = await fn(client);
      sqliteDb.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        sqliteDb.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw err;
    }
  };

  const next = txChain.then(run, run);
  txChain = next.catch(() => {});
  return next;
}

function getDbMode() {
  return activeMode || "uninitialized";
}

module.exports = {
  initPool,
  query,
  withTransaction,
  getDbMode,
};
