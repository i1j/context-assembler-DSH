/**
 * lib/slim-ledger.js — ca-op-slim 处理记录表（ca_slim_ledger，2026-10-10 用户裁定）。
 *
 * 目的：回答「哪些处理过了、哪些漏掉了、为什么」。**只记状态与原因，不写正文**
 * （正文该在哪就在哪：L1 在会话日志的替换事件里，phase/turn 在 turn_stream）。
 *
 * 独立表 + CREATE TABLE IF NOT EXISTS：不动 operation_summaries / turn_stream。
 * 纪律：懒打开、fail-open（库不可用 → warn 一次、返回 0，绝不阻塞主流程）；UPSERT 幂等。
 *
 * ## 区域观测列（P0-1，2026-10-25）
 * 新增列一律 **ALTER TABLE ADD COLUMN**（幂等、懒迁移、fail-open）：旧库不动结构，只追加列；
 * 旧库里这些列不存在时读取面（`SELECT *`）自然缺列，聚合脚本按「缺字段」处理，绝不猜值。
 * 新增列：session_step / region_key / r_tokens / s_tokens / a1_tokens / path / l2_outcome /
 *         l2_rollback / n1_obs。
 */
import { loadSqlite, sqliteUnavailableReason } from './sqlite-runtime.js';

export const SLIM_LEDGER_TABLE = 'ca_slim_ledger';
export const LEDGER_LAYERS = Object.freeze(['L1', 'phase', 'L2']);

/**
 * 区域观测列（懒迁移的目标形状）。
 * @type {ReadonlyArray<{name:string, ddl:string}>}
 */
export const REGION_COLUMNS = Object.freeze([
  { name: 'session_step', ddl: 'INTEGER' },
  { name: 'region_key', ddl: 'TEXT' },
  { name: 'r_tokens', ddl: 'INTEGER' },
  { name: 's_tokens', ddl: 'INTEGER' },
  { name: 'a1_tokens', ddl: 'INTEGER' },
  { name: 'path', ddl: 'TEXT' },
  { name: 'l2_outcome', ddl: 'TEXT' },
  { name: 'l2_rollback', ddl: 'TEXT' },
  { name: 'n1_obs', ddl: 'INTEGER' },
]);

const BASE_DDL = `CREATE TABLE IF NOT EXISTS ${SLIM_LEDGER_TABLE} (
  session_id     TEXT NOT NULL,
  layer          TEXT NOT NULL,
  ref            TEXT NOT NULL,
  status         TEXT NOT NULL,
  reason         TEXT,
  material_tokens INTEGER DEFAULT 0,
  framed_tokens   INTEGER DEFAULT 0,
  saving_tokens   INTEGER DEFAULT 0,
  seq_start      INTEGER,
  seq_end        INTEGER,
  updated_at     REAL NOT NULL,
  PRIMARY KEY (session_id, layer, ref)
);`;

/** 基础列（老表就有；顺序与 toLedgerRow 一致） */
const BASE_COLUMNS = Object.freeze([
  'session_id', 'layer', 'ref', 'status', 'reason',
  'material_tokens', 'framed_tokens', 'saving_tokens', 'seq_start', 'seq_end', 'updated_at',
]);
const REGION_COLUMN_NAMES = REGION_COLUMNS.map((c) => c.name);
/** 正常路径（迁移成功）下的完整列清单 */
const ALL_COLUMNS = Object.freeze([...BASE_COLUMNS, ...REGION_COLUMN_NAMES]);

/**
 * 组装 UPSERT 语句（按**库里实际存在的列**动态生成）。
 * 为什么要动态：迁移是 fail-open 的——万一某列 ALTER 失败（库被锁/只读），固定 20 列的 INSERT
 * 会整条失败 ⇒ 账本全停。动态生成只在可用列上写，区域字段缺失时其余列照常落库。
 * @param {ReadonlyArray<string>} cols
 * @returns {string}
 */
export function upsertSqlOf(cols) {
  const list = Array.isArray(cols) && cols.length > 0 ? cols : ALL_COLUMNS;
  const placeholders = new Array(list.length).fill('?').join(', ');
  const updates = list
    .filter((c) => c !== 'session_id' && c !== 'layer' && c !== 'ref')
    .map((c) => `${c}=excluded.${c}`)
    .join(', ');
  return `INSERT INTO ${SLIM_LEDGER_TABLE} (${list.join(', ')})
VALUES (${placeholders})
ON CONFLICT(session_id, layer, ref) DO UPDATE SET ${updates}`;
}

/** db → {stmt, cols}（同一连接复用；表结构在打开时就定了，不需要每次 PRAGMA） */
const stmtByDb = new WeakMap();

/** 取（并缓存）该连接的 upsert 语句与列清单 */
function preparedOf(db) {
  const cached = stmtByDb.get(db);
  if (cached) return cached;
  const have = tableColumnsOf(db);
  const cols = ALL_COLUMNS.filter((c) => BASE_COLUMNS.includes(c) || have.has(c));
  const prepared = { stmt: db.prepare(upsertSqlOf(cols)), cols };
  stmtByDb.set(db, prepared);
  return prepared;
}

function num(value) { return Number.isFinite(value) ? Math.trunc(value) : 0; }
function intOrNull(value) { return Number.isInteger(value) ? value : null; }
function strOrNull(value) {
  if (value === undefined || value === null) return null;
  return String(value);
}

/**
 * 组装一行（纯函数；测试可直接断言形状）
 * @param {{sessionId?:string, layer?:string, ref?:string, status?:string, reason?:string|null,
 *   materialTokens?:number, framedTokens?:number, savingTokens?:number, seqStart?:number|null,
 *   seqEnd?:number|null, at?:number,
 *   sessionStep?:number|null, regionKey?:string|null, rTokens?:number|null, sTokens?:number|null,
 *   a1Tokens?:number|null, path?:string|null, l2Outcome?:string|null, l2Rollback?:string|null,
 *   n1Obs?:number|null}} [input]
 * @returns {{session_id:string, layer:string, ref:string, status:string, reason:string|null,
 *   material_tokens:number, framed_tokens:number, saving_tokens:number,
 *   seq_start:number|null, seq_end:number|null, updated_at:number,
 *   session_step:number|null, region_key:string|null, r_tokens:number|null, s_tokens:number|null,
 *   a1_tokens:number|null, path:string|null, l2_outcome:string|null, l2_rollback:string|null,
 *   n1_obs:number|null}} 账本行（列名 snake_case，与 DDL 同形）
 */
export function toLedgerRow(input = {}) {
  return {
    session_id: String(input.sessionId ?? ''),
    layer: String(input.layer ?? 'L1'),
    ref: String(input.ref ?? ''),
    status: String(input.status ?? 'skipped'),
    reason: input.reason === undefined || input.reason === null ? null : String(input.reason),
    material_tokens: num(input.materialTokens),
    framed_tokens: num(input.framedTokens),
    saving_tokens: num(input.savingTokens),
    seq_start: intOrNull(input.seqStart),
    seq_end: intOrNull(input.seqEnd),
    updated_at: Number.isFinite(input.at) ? input.at : Date.now(),
    // ── 区域观测列（P0-1）：缺值一律 NULL，不写 0 冒充真实读数 ──
    session_step: intOrNull(input.sessionStep),
    region_key: strOrNull(input.regionKey),
    r_tokens: intOrNull(input.rTokens),
    s_tokens: intOrNull(input.sTokens),
    a1_tokens: intOrNull(input.a1Tokens),
    path: strOrNull(input.path),
    l2_outcome: strOrNull(input.l2Outcome),
    l2_rollback: strOrNull(input.l2Rollback),
    n1_obs: intOrNull(input.n1Obs),
  };
}

/** 表已存在的列名（fail-open：读不到 → 空集） */
export function tableColumnsOf(db, table = SLIM_LEDGER_TABLE) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() ?? [];
    return new Set(rows.map((r) => String(r?.name ?? '')));
  } catch {
    return new Set();
  }
}

/**
 * 懒迁移：把区域观测列补齐（幂等、逐列 ALTER、fail-open）。
 * 已存在的列不重复 ALTER；单列失败不影响其它列（旧库被别的进程锁住也能继续跑主链路）。
 * @param {any} db
 * @returns {{added:string[], existed:string[], failed:string[]}}
 */
export function ensureRegionColumns(db) {
  const out = { added: [], existed: [], failed: [] };
  const have = tableColumnsOf(db);
  for (const col of REGION_COLUMNS) {
    if (have.has(col.name)) { out.existed.push(col.name); continue; }
    try {
      db.exec(`ALTER TABLE ${SLIM_LEDGER_TABLE} ADD COLUMN ${col.name} ${col.ddl}`);
      out.added.push(col.name);
    } catch {
      out.failed.push(col.name);
    }
  }
  return out;
}

/** 打开（并确保建表 + 区域列迁移） */
export function openLedger(dbPath) {
  const DatabaseSync = loadSqlite();
  if (DatabaseSync === null) throw new Error('node:sqlite 不可用（' + (sqliteUnavailableReason() ?? 'unknown') + '）');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=3000');
  db.exec(BASE_DDL);
  ensureRegionColumns(db);
  return db;
}

/** UPSERT 一批（事务包裹；空批返回 0） */
export function upsertLedgerRows(db, rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (list.length === 0) return 0;
  const { stmt, cols } = preparedOf(db);
  db.exec('BEGIN');
  try {
    for (const r of list) {
      stmt.run(...cols.map((c) => (r[c] === undefined ? null : r[c])));
    }
    db.exec('COMMIT');
    return list.length;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * 读某会话的账本（可加 layer 过滤）；fail-open 返回 []
 * @param {any} db
 * @param {{sessionId:string, layer?:string|null}} a
 * @returns {object[]}
 */
export function readLedgerRows(db, { sessionId, layer = null } = {}) {
  const sql = layer
    ? `SELECT * FROM ${SLIM_LEDGER_TABLE} WHERE session_id = ? AND layer = ? ORDER BY layer, ref`
    : `SELECT * FROM ${SLIM_LEDGER_TABLE} WHERE session_id = ? ORDER BY layer, ref`;
  return (layer ? db.prepare(sql).all(String(sessionId), String(layer)) : db.prepare(sql).all(String(sessionId))) ?? [];
}

/**
 * 覆盖率汇总（纯 SQL）：[{layer,status,reason,n}]
 * @param {any} db
 * @param {{sessionId:string}} a
 * @returns {Array<{layer:string, status:string, reason:string|null, n:number}>}
 */
export function summarizeLedger(db, { sessionId } = {}) {
  return db.prepare(`SELECT layer, status, reason, COUNT(*) n FROM ${SLIM_LEDGER_TABLE}
    WHERE session_id = ? GROUP BY layer, status, reason ORDER BY layer, n DESC`).all(String(sessionId)) ?? [];
}

/**
 * 区域观测汇总（纯 SQL）：有 region_key 的行按 path/layer 计数与 token 合计。
 * 供离线脚本/面板快速看一眼「区域字段是否真的在落」；缺列/缺库 ⇒ 空数组（fail-open）。
 * @param {any} db
 * @param {{sessionId?:string|null}} [a] 省略 sessionId = 全库
 * @returns {Array<{layer:string, path:string|null, n:number, r:number, s:number, a1:number}>}
 */
export function summarizeRegions(db, { sessionId = null } = {}) {
  const where = sessionId === null ? 'region_key IS NOT NULL' : 'session_id = ? AND region_key IS NOT NULL';
  const sql = `SELECT layer, path, COUNT(*) n,
      SUM(COALESCE(r_tokens,0)) r, SUM(COALESCE(s_tokens,0)) s, SUM(COALESCE(a1_tokens,0)) a1
    FROM ${SLIM_LEDGER_TABLE} WHERE ${where} GROUP BY layer, path ORDER BY layer, n DESC`;
  try {
    return (sessionId === null ? db.prepare(sql).all() : db.prepare(sql).all(String(sessionId))) ?? [];
  } catch {
    return [];
  }
}

/**
 * 惰性写入器（懒打开；fail-open）
 * @param {{dbPath?:string, log?:{warn?:Function}|null}} [opts]
 * @returns {{upsert:(rows:object[])=>number, read:(a:{sessionId:string, layer?:string|null})=>object[],
 *   summarize:(a:{sessionId:string})=>Array<{layer:string, status:string, reason:string|null, n:number}>,
 *   regions:(a?:{sessionId?:string|null})=>Array<object>,
 *   close:()=>void, readonly available:boolean, readonly error:string|null}}
 */
export function createLedgerWriter({ dbPath = '', log = null } = {}) {
  let db = null;
  let error = null;
  const open = () => {
    if (error !== null || dbPath === '') return null;
    if (db) return db;
    try { db = openLedger(dbPath); } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      if (log?.warn) log.warn('ca-op-slim 处理记录表打开失败（fail-open，跳过账本）：' + error);
    }
    return db;
  };
  return {
    upsert(rows) {
      const conn = open();
      if (!conn) return 0;
      try { return upsertLedgerRows(conn, rows); } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        if (log?.warn) log.warn('ca-op-slim 处理记录表写入失败（fail-open）：' + error);
        return 0;
      }
    },
    read(args) { const conn = open(); if (!conn) return []; try { return readLedgerRows(conn, args); } catch { return []; } },
    summarize(args) { const conn = open(); if (!conn) return []; try { return summarizeLedger(conn, args); } catch { return []; } },
    regions(args = {}) { const conn = open(); if (!conn) return []; return summarizeRegions(conn, args); },
    close() { try { db?.close?.(); } catch { /* ignore */ } db = null; },
    get available() { return dbPath !== '' && error === null; },
    get error() { return error; },
  };
}
