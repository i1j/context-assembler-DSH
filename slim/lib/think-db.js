/**
 * lib/think-db.js — 思考卡落库：ca_topics.db 的 think_trace（从根仓库 lib/ca-db.js:175/629 移植）。
 *
 * 纪律（对齐根仓库）：
 *   - think_trace 只存 **指针** raw_len + preview ≤160，不存 reasoning 原文（原文在会话事件流里，
 *     需要正文时按 (session_id, seq) 回捞）；
 *   - 懒打开 node:sqlite、fail-open：库不可用 → 抛错由调用方决定是否降级，绝不阻塞主流程；
 *   - UNIQUE(session_id, seq)：同会话同 seq 一张卡，重跑幂等（INSERT OR REPLACE）。
 */
import { loadSqlite, sqliteUnavailableReason } from './sqlite-runtime.js';

export const THINK_TRACE_DDL = `CREATE TABLE IF NOT EXISTS think_trace (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT NOT NULL,
    turn            INTEGER,
    step            INTEGER,
    seq             INTEGER,
    txn_id          INTEGER,
    topic_id        INTEGER,
    source_kind     TEXT NOT NULL DEFAULT 'cloud_think',
    card_kind       TEXT,
    call_id         TEXT,
    tool_name       TEXT,
    question_text   TEXT NOT NULL DEFAULT '',
    l0_abstract     TEXT,
    l1_json         TEXT,
    entities_json   TEXT,
    embedding_json  TEXT,
    raw_len         INTEGER NOT NULL DEFAULT 0,
    status          TEXT NOT NULL DEFAULT 'raw',
    created_at      REAL,
    updated_at      REAL,
    UNIQUE(session_id, seq)
  )`;

/** 打开（并按需建表）think_trace。dbPath 支持 ':memory:'。 */
export function openThinkDb(dbPath) {
  const DatabaseSync = loadSqlite();
  if (DatabaseSync === null) throw new Error('node:sqlite 不可用（' + (sqliteUnavailableReason() ?? 'unknown') + '）');
  const db = new DatabaseSync(String(dbPath));
  try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* fail-open */ }
  db.exec(THINK_TRACE_DDL);
  return db;
}

/**
 * 卡行（camelCase，think-collect 输出）→ think_trace 行（snake_case），返回写入行数
 * @param {any} db 已打开的 node:sqlite 连接
 * @param {Array<{sessionId?:string, session_id?:string, turn?:number|null, step?:number|null,
 *   seq?:number|null, txnId?:number|null, topicId?:number|null, sourceKind?:string, cardKind?:string|null,
 *   callId?:string|null, toolName?:string|null, questionText?:string, l0Abstract?:string|null,
 *   l1Json?:string|null, entitiesJson?:string|null, embeddingJson?:string|null, rawLen?:number,
 *   status?:string}>} rows
 * @returns {number}
 */
export function insertThinkTraceRows(db, rows) {
  const stmt = db.prepare(`INSERT OR REPLACE INTO think_trace
      (session_id, turn, step, seq, txn_id, topic_id, source_kind, card_kind,
       call_id, tool_name, question_text, l0_abstract, l1_json, entities_json,
       embedding_json, raw_len, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const now = Date.now() / 1000;
  let n = 0;
  for (const r of rows ?? []) {
    stmt.run(
      r.sessionId ?? r.session_id ?? '', r.turn ?? null, r.step ?? null, r.seq ?? null, r.txnId ?? null,
      r.topicId ?? null, r.sourceKind ?? 'cloud_think', r.cardKind ?? null,
      r.callId ?? null, r.toolName ?? null, r.questionText ?? '',
      r.l0Abstract ?? null, r.l1Json ?? null, r.entitiesJson ?? null,
      r.embeddingJson ?? null, r.rawLen ?? 0, r.status ?? 'raw', now, now,
    );
    n += 1;
  }
  return n;
}

/**
 * 按 (session_id[, turn][, card_kind]) 读卡（seq 升序）
 * @param {any} db
 * @param {{sessionId:string, turn?:number|null, cardKind?:string|null}} [a]
 * @returns {any[]} think_trace 行（DB 列全集；调用方按需取字段）
 */
export function readThinkCards(db, { sessionId, turn = null, cardKind = null } = {}) {
  const where = ['session_id = ?'];
  const args = [String(sessionId ?? '')];
  if (Number.isInteger(turn)) { where.push('turn = ?'); args.push(turn); }
  if (cardKind !== null) { where.push('card_kind = ?'); args.push(cardKind); }
  return db.prepare(`SELECT * FROM think_trace WHERE ${where.join(' AND ')} ORDER BY seq ASC`).all(...args);
}

/** 清空 think_trace（幂等重建：先清后插） */
export function clearThinkTrace(db) {
  db.exec('DELETE FROM think_trace;');
}
