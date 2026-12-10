/**
 * lib/degrade-ledger.js — 降级账本（ca_degrade_ledger，2026-10-13 用户裁定）。
 *
 * 用户约束原话：「所有降级都必须可查，应该同步有一个账本（**不进 ctx**），不允许静默丢弃与降级」。
 *
 * 与 ca_slim_ledger 的分工（不要合并）：
 *   - ca_slim_ledger：PK=(session_id, layer, ref)，记录**某个处理单元当前的状态**（UPSERT 覆盖）——问「这轮处理了没」。
 *   - ca_degrade_ledger：**事件流水**，记录**每一次降级/丢弃**（含上下文与原因）——问「这轮为什么降级、降了几次」。
 *   同一轮可以被降级多次（解析失败→兜底→兜底也残片），状态表只能留最后一次，流水表才能还原过程。
 *   2026-10-28 起：**逐字相同**的重复行折叠为 repeat_count+1 / last_at 前移；内容不同的仍各自成行。
 *
 * 纪律：
 *   1. **只写库，不进模型上下文**——本模块的任何数据都不得参与 prompt 构造；
 *   2. 懒打开、fail-open：库不可用/写失败 ⇒ 内存缓冲 + 计数，绝不抛错击穿主链路；
 *   3. 账本**自己**的失败也不能静默：写失败计入 degrade-ledger-write-failed，缓冲溢出计入 degrade-ledger-overflow。
 */
import { createHash } from 'node:crypto';
import { loadSqlite, sqliteUnavailableReason } from './sqlite-runtime.js';
import { severityOfCode } from './degrade-alarm.js';

export const DEGRADE_TABLE = 'ca_degrade_ledger';

const DDL = `CREATE TABLE IF NOT EXISTS ${DEGRADE_TABLE} (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            REAL NOT NULL,
  session_id    TEXT,
  turn          INTEGER,
  layer         TEXT NOT NULL,
  code          TEXT NOT NULL,
  reason        TEXT,
  detail        TEXT,
  material_hash TEXT,
  host          TEXT,
  severity      TEXT,
  dedupe_key    TEXT,
  repeat_count  INTEGER NOT NULL DEFAULT 1,
  last_at       REAL
);`;
const IDX1 = `CREATE INDEX IF NOT EXISTS idx_degrade_at ON ${DEGRADE_TABLE}(at)`;
const IDX2 = `CREATE INDEX IF NOT EXISTS idx_degrade_ref ON ${DEGRADE_TABLE}(session_id, turn)`;
const IDX3 = `CREATE INDEX IF NOT EXISTS idx_degrade_sev ON ${DEGRADE_TABLE}(severity, at)`;
// 重复行折叠（2026-10-28）：同一 (code, layer, session, turn, material_hash, reason, detail)
// 的**逐字重复**降级不再无限追加，而是 repeat_count+1、last_at 前移。只折叠信息完全相同的行，
// 不同原因/材料/轮次仍各自成行；append-only 的语义变为「每个不同事件一行 + 次数」。
const IDX4 = `CREATE UNIQUE INDEX IF NOT EXISTS idx_degrade_dedupe ON ${DEGRADE_TABLE}(dedupe_key)`;

const COLS = 'at, session_id, turn, layer, code, reason, detail, material_hash, host, severity, dedupe_key, repeat_count, last_at';
const INSERT = `INSERT INTO ${DEGRADE_TABLE} (${COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)\n  ON CONFLICT(dedupe_key) DO UPDATE SET repeat_count = repeat_count + 1, last_at = excluded.last_at`;
// 兜底：唯一索引没建上时不能再用 upsert（ON CONFLICT 不匹配会每次写失败）⇒ 退回普通 INSERT。
const INSERT_PLAIN = `INSERT INTO ${DEGRADE_TABLE} (${COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`;

const MAX_DETAIL = 2000;

/**
 * degrade_ledger 行（写库/读回同形）。
 * @typedef {{at:number, session_id:string|null, turn:number|null, layer:string, code:string,
 *   reason:string|null, detail:string|null, material_hash:string|null, host:string|null,
 *   severity:string|null, dedupe_key:string|null, repeat_count:number, last_at:number}} DegradeLedgerRow
 */

/**
 * 规范化一行（纯函数，测试可直接断言）
 * @param {{at?:number, sessionId?:string|null, turn?:number|null, layer?:string, code?:string,
 *   reason?:string|null, detail?:any, materialHash?:string|null, host?:string|null, severity?:string|null,
 *   dedupeKey?:string|null}} [input]
 * @returns {DegradeLedgerRow}
 */
export function degradeLedgerRow(input = {}) {
  const detail = input.detail === undefined || input.detail === null
    ? null
    : (typeof input.detail === 'string' ? input.detail : JSON.stringify(input.detail)).slice(0, MAX_DETAIL);
  const at = Number.isFinite(input.at) ? Number(input.at) : Math.floor(Date.now() / 1000);
  const row = {
    at,
    session_id: input.sessionId === undefined || input.sessionId === null ? null : String(input.sessionId),
    turn: Number.isInteger(input.turn) ? input.turn : null,
    layer: String(input.layer ?? 'L2'),
    code: String(input.code ?? 'unknown'),
    reason: input.reason === undefined || input.reason === null ? null : String(input.reason).slice(0, 500),
    detail,
    material_hash: input.materialHash === undefined || input.materialHash === null ? null : String(input.materialHash),
    host: input.host === undefined || input.host === null ? null : String(input.host),
    // 等级（2026-10-13 用户裁定「报警体系与账本关联、区分等级」）：写库时就定级，查询侧不必再猜。
    // 显式传入优先（离线脚本可标 info/warn），否则按 code 查表。
    severity: input.severity === undefined || input.severity === null ? severityOfCode(String(input.code ?? 'unknown'), input.reason).level : String(input.severity),
    // 折叠键由 degrade() 决定是否给；这里只做形状承接。
    dedupe_key: input.dedupeKey === undefined || input.dedupeKey === null ? null : String(input.dedupeKey),
    repeat_count: 1,
    last_at: at,
  };
  return row;
}

/**
 * 同一事件的内容指纹（不含时间；时间进 last_at/repeat_count）。
 * 有 session/turn 的按处理单元聚合；**没有 session 也没有 turn** 的外部依赖事件（如 reality-embed）
 * 额外带小时桶，避免把跨天的相同错误压成一条而看不出时间分布。
 */
export function degradeDedupeKeyOf(row) {
  const noScope = (row?.session_id === null || row?.session_id === undefined || row?.session_id === '')
    && (row?.turn === null || row?.turn === undefined);
  const parts = [
    row?.code ?? '', row?.layer ?? '', row?.session_id ?? '', row?.turn ?? '',
    row?.material_hash ?? '', row?.reason ?? '', row?.detail ?? '',
    noScope ? Math.floor(Number(row?.at ?? 0) / 3600) : '',
  ].map((v) => String(v));
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function hasColumn(db, name) {
  try { return db.prepare(`PRAGMA table_info(${DEGRADE_TABLE})`).all().some((c) => String(c?.name) === name); } catch { return false; }
}

/** 确保建表 */
export function ensureDegradeTable(db) {
  db.exec(DDL);
  // 迁移：2026-10-13 之前的库没有 severity 列 ⇒ 补列（旧行留 NULL，查询侧按 code 现算）。
  try {
    const have = db.prepare(`PRAGMA table_info(${DEGRADE_TABLE})`).all().map((c) => String(c?.name));
    if (!have.includes('severity')) db.exec(`ALTER TABLE ${DEGRADE_TABLE} ADD COLUMN severity TEXT`);
    if (!have.includes('dedupe_key')) db.exec(`ALTER TABLE ${DEGRADE_TABLE} ADD COLUMN dedupe_key TEXT`);
    if (!have.includes('repeat_count')) db.exec(`ALTER TABLE ${DEGRADE_TABLE} ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 1`);
    if (!have.includes('last_at')) db.exec(`ALTER TABLE ${DEGRADE_TABLE} ADD COLUMN last_at REAL`);
  } catch { /* fail-open：旧库仍可写，只是没有等级列 */ }
  db.exec(IDX1);
  db.exec(IDX2);
  try { db.exec(IDX3); } catch { /* fail-open */ }
  try { db.exec(IDX4); } catch { /* fail-open：旧库若已有重复键，索引建不上也不阻塞写入 */ }
}

/**
 * 打开账本并返回 writer（懒打开；库不可用返回 null，调用方 fail-open）。
 * @param {string} dbPath
 * @returns {{write:(rows:Array<object>)=>number, close:()=>void}|null}
 */
export function openDegradeLedger(dbPath) {
  if (!dbPath) return null;
  // loadSqlite() 返回的是**构造器**（宿主不提供 node:sqlite 时为 null），不是连接——见 sqlite-runtime.js。
  const Ctor = loadSqlite();
  if (typeof Ctor !== 'function') return null;
  let db = null;
  try { db = new Ctor(dbPath); } catch { return null; }
  let dedupeEnabled = false;
  try {
    db.exec('PRAGMA busy_timeout=8000');
    ensureDegradeTable(db);
    // 再确认一次唯一索引：没有它就只能普通追加（fail-open 优先于静默丢行）。
    try { db.exec(IDX4); dedupeEnabled = true; } catch { dedupeEnabled = false; }
  } catch { return null; }
  return {
    write(rows) {
      const list = Array.isArray(rows) ? rows : [];
      if (list.length === 0) return 0;
      const stmt = db.prepare(dedupeEnabled ? INSERT : INSERT_PLAIN);
      let n = 0;
      for (const r of list) {
        stmt.run(r.at, r.session_id, r.turn, r.layer, r.code, r.reason, r.detail, r.material_hash, r.host, r.severity ?? null,
          r.dedupe_key ?? null, Number.isInteger(r.repeat_count) ? r.repeat_count : 1, Number.isFinite(r.last_at) ? r.last_at : r.at);
        n += 1;
      }
      return n;
    },
    close() { try { db.close(); } catch { /* ignore */ } },
  };
}

/**
 * 只读查询：某会话/轮次的降级明细（供 audit 脚本与排障；**不经 ctx**）
 * @param {any} db
 * @param {{sessionId?:string|null, turn?:number|null, limit?:number}} [a]
 * @returns {DegradeLedgerRow[]}
 */
export function queryDegradeLedger(db, { sessionId = null, turn = null, limit = 200 } = {}) {
  const where = [];
  const args = [];
  if (sessionId) { where.push('session_id = ?'); args.push(String(sessionId)); }
  if (Number.isInteger(turn)) { where.push('turn = ?'); args.push(turn); }
  const timeExpr = hasColumn(db, 'last_at') ? 'COALESCE(last_at, at)' : 'at';
  const sql = `SELECT * FROM ${DEGRADE_TABLE}` + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY ' + timeExpr + ' DESC, id DESC LIMIT ?';
  args.push(Math.max(1, Math.min(5000, Number(limit) || 200)));
  try { return db.prepare(sql).all(...args); } catch { return []; }
}

/**
 * 读一段时间窗内的账本行（报警报告用；severity 为 NULL 的旧行由调用方按 code 现算）
 * @param {any} db
 * @param {{sinceAt?:number, sessionId?:string|null, limit?:number}} [a]
 * @returns {DegradeLedgerRow[]}
 */
export function readDegradeWindow(db, { sinceAt = 0, sessionId = null, limit = 20000 } = {}) {
  // 旧库（插件尚未重启迁移）没有 last_at：读侧自动退回 at，报表不因迁移状态而空。
  const timeExpr = hasColumn(db, 'last_at') ? 'COALESCE(last_at, at)' : 'at';
  const where = [timeExpr + ' >= ?'];
  const args = [Number(sinceAt) || 0];
  if (sessionId) { where.push('session_id = ?'); args.push(String(sessionId)); }
  args.push(Math.max(1, Math.min(200000, Number(limit) || 20000)));
  try {
    return db.prepare(`SELECT * FROM ${DEGRADE_TABLE} WHERE ${where.join(' AND ')} ORDER BY ${timeExpr} ASC, id ASC LIMIT ?`).all(...args);
  } catch { return []; }
}

/**
 * 汇总：按 (layer, code) 计数 —— 「哪类降级最多」
 * @param {any} db
 * @param {{sinceAt?:number}} [a]
 * @returns {Array<{layer:string, code:string, n:number, first_at:number, last_at:number}>}
 */
export function summarizeDegradeLedger(db, { sinceAt = 0 } = {}) {
  const timeExpr = hasColumn(db, 'last_at') ? 'COALESCE(last_at, at)' : 'at';
  const countExpr = hasColumn(db, 'repeat_count') ? 'sum(repeat_count)' : 'count(*)';
  try {
    return db.prepare(`SELECT layer, code, ${countExpr} n, count(*) rows, min(at) first_at, max(${timeExpr}) last_at FROM ${DEGRADE_TABLE} WHERE ${timeExpr} >= ? GROUP BY layer, code ORDER BY n DESC`).all(Number(sinceAt) || 0);
  } catch { return []; }
}

export { sqliteUnavailableReason };
