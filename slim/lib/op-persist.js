/**
 * lib/op-persist.js — L1 操作摘要落库（ca_topics.db / operation_summaries）。
 *
 * 背景（2026-10-09 用户裁定）：op 的 4B 压缩不再另存一份，直接写进 CA 自带库的
 * operation_summaries 表——该表列已与 op 摘要一一对应（hdl/conclusion/rendered/
 * seqs_json/seq_start/seq_end/provider/model/raw_chars/rendered_chars/saved_tokens），
 * 且是运行时增量 upsert，不需要从头重建。
 *
 * 纪律：
 *   - 懒打开：首次 upsert / backfill 才碰库文件；apply 时刻不读盘。
 *   - fail-open：路径坏/打开失败/写入异常 → warn 一次并返回 false，内存缓存仍是权威消费源。
 *   - 幂等：UPSERT on (session_id, turn, operation_id)。
 *   - 零行为变化：operationSummaryPersistEnabled 默认 false，且只读 side-effect 不参与折叠决策。
 */
import { loadSqlite, sqliteUnavailableReason } from './sqlite-runtime.js';
import { estimateTextTokens } from './token-estimate.js';

/** 与 ca-v7 K5-E v6 完全一致的建表语句（表已存在时 IF NOT EXISTS 为 no-op） */
const DDL = `CREATE TABLE IF NOT EXISTS operation_summaries (
    summary_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id     TEXT NOT NULL,
    turn           INTEGER NOT NULL,
    operation_id   INTEGER NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done','failed')),
    hdl            TEXT,
    ooda_json      TEXT NOT NULL DEFAULT '{}',
    conclusion     TEXT,
    rendered       TEXT,
    seqs_json      TEXT NOT NULL DEFAULT '[]',
    seq_start      INTEGER,
    seq_end        INTEGER,
    reason         TEXT,
    provider       TEXT,
    model          TEXT,
    raw_chars      INTEGER NOT NULL DEFAULT 0,
    rendered_chars INTEGER NOT NULL DEFAULT 0,
    saved_chars    INTEGER NOT NULL DEFAULT 0,
    created_at     REAL NOT NULL,
    updated_at     REAL NOT NULL,
    saved_tokens   INTEGER NOT NULL DEFAULT 0,
    UNIQUE(session_id, turn, operation_id)
)`;

const UPSERT_SQL = `INSERT INTO operation_summaries
  (session_id, turn, operation_id, status, hdl, ooda_json, conclusion, rendered,
   seqs_json, seq_start, seq_end, reason, provider, model,
   raw_chars, rendered_chars, saved_chars, saved_tokens, created_at, updated_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(session_id, turn, operation_id) DO UPDATE SET
   status=excluded.status, hdl=excluded.hdl, ooda_json=excluded.ooda_json,
   conclusion=excluded.conclusion, rendered=excluded.rendered, seqs_json=excluded.seqs_json,
   seq_start=excluded.seq_start, seq_end=excluded.seq_end, reason=excluded.reason,
   provider=excluded.provider, model=excluded.model, raw_chars=excluded.raw_chars,
   rendered_chars=excluded.rendered_chars, saved_chars=excluded.saved_chars,
   saved_tokens=excluded.saved_tokens, updated_at=excluded.updated_at`;

const SELECT_SQL = `SELECT session_id, turn, operation_id, status, hdl, ooda_json, conclusion, rendered,
   seqs_json, seq_start, seq_end, reason, provider, model, raw_chars, rendered_chars, saved_chars, saved_tokens
   FROM operation_summaries`;

/** 打开 CA 库（读写；表不存在则补建）。抛出由调用方 fail-open 处理。 */
export function openOpDb(dbPath) {
  const DatabaseSync = loadSqlite();
  if (DatabaseSync === null) throw new Error('node:sqlite 不可用（' + (sqliteUnavailableReason() ?? 'unknown') + '）');
  const db = new DatabaseSync(String(dbPath));
  try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* 非致命 */ }
  try { db.exec(DDL); } catch { /* 只读挂载或表已存在：交给后续语句决定 */ }
  return db;
}

function safeJson(value, fallback) {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value === undefined || value === null ? fallback : value;
}

/**
 * operation_summaries 行（DDL 见本文件顶部；provider/model 只在真 4B 调用时写，见 ⑤）。
 * @typedef {{session_id:string, turn:number, operation_id:number, status:string, hdl:string|null,
 *   ooda_json:string, conclusion:string|null, rendered:string|null, seqs_json:string,
 *   seq_start:number|null, seq_end:number|null, reason:string|null, provider:string|null, model:string|null,
 *   raw_chars:number, rendered_chars:number, saved_chars:number, saved_tokens:number,
 *   created_at:number, updated_at:number}} OpSummaryRow
 */

/**
 * 缓存条目 → operation_summaries 行。
 * @param {object} entry 缓存条目：{status, summary:{hdl,conclusion,points,rendered,ooda?}, seqs, seqStart, seqEnd, reason, resultChars}
 * @param {{sessionId:string, turn:number, operationId:number, provider?:string|null, model?:string|null, now?:number}} meta
 * @returns {OpSummaryRow|null}
 */
export function toOpSummaryRow(entry, meta = {}) {
  const sessionId = String(meta.sessionId ?? '');
  const turn = Number(meta.turn);
  const operationId = Number(meta.operationId);
  if (sessionId === '' || !Number.isInteger(turn) || !Number.isInteger(operationId)) return null;
  const status = entry?.status === 'pending' ? 'pending' : (entry?.status === 'failed' ? 'failed' : 'done');
  const summary = entry?.summary ?? null;
  const rendered = String(summary?.rendered ?? '');
  const seqs = Array.isArray(entry?.seqs) ? entry.seqs.filter((s) => Number.isInteger(s)) : [];
  const seqStart = Number.isInteger(entry?.seqStart) ? entry.seqStart : (seqs.length > 0 ? seqs[0] : null);
  const seqEnd = Number.isInteger(entry?.seqEnd) ? entry.seqEnd : (seqs.length > 0 ? seqs[seqs.length - 1] : null);
  const rawChars = Number.isInteger(entry?.resultChars) ? entry.resultChars : 0;
  const renderedChars = rendered.length;
  const now = Number.isFinite(meta.now) ? meta.now : Date.now() / 1000;
  return {
    session_id: sessionId,
    turn,
    operation_id: operationId,
    status,
    hdl: summary?.hdl === undefined || summary?.hdl === null ? null : String(summary.hdl),
    ooda_json: JSON.stringify(summary?.ooda ?? {}),
    conclusion: summary?.conclusion === undefined || summary?.conclusion === null ? null : String(summary.conclusion),
    rendered: rendered === '' ? null : rendered,
    seqs_json: JSON.stringify(seqs),
    seq_start: seqStart,
    seq_end: seqEnd,
    reason: entry?.reason === undefined || entry?.reason === null ? null : String(entry.reason),
    // ⑤（2026-10-12 SPEC §1「provider/model 只在真调用时写」）：本行摘要是**代码生成**时（summary.source !== '4b'）
    // provider/model 一律留 NULL——否则确定性模式（summaryMode='deterministic'，零 4B）下全部行都会声称是
    // config.summaryModel 生成的（线上实测 3577 行如此），审计与模型回归分析会被污染。
    provider: summary?.source === '4b' ? (meta.provider === undefined ? null : meta.provider) : null,
    model: summary?.source === '4b' ? (meta.model === undefined ? null : meta.model) : null,
    raw_chars: rawChars,
    rendered_chars: renderedChars,
    saved_chars: Math.max(0, rawChars - renderedChars),
    saved_tokens: Math.max(0, estimateTextTokens(rawChars) - estimateTextTokens(renderedChars)),
    created_at: now,
    updated_at: now,
  };
}

/** 幂等 upsert（按 session_id, turn, operation_id 覆盖更新） */
export function upsertOperationSummary(db, row) {
  if (!db || !row) return false;
  const stmt = db.prepare(UPSERT_SQL);
  stmt.run(
    row.session_id, row.turn, row.operation_id, row.status,
    row.hdl ?? null, row.ooda_json ?? '{}', row.conclusion ?? null, row.rendered ?? null,
    row.seqs_json ?? '[]', row.seq_start ?? null, row.seq_end ?? null, row.reason ?? null,
    row.provider ?? null, row.model ?? null,
    row.raw_chars ?? 0, row.rendered_chars ?? 0, row.saved_chars ?? 0, row.saved_tokens ?? 0,
    row.created_at ?? Date.now() / 1000, row.updated_at ?? Date.now() / 1000,
  );
  return true;
}

/**
 * 列出摘要行。
 * @param {object} db
 * @param {{sessionId?:string, status?:string, limit?:number}} [opts]
 * @returns {OpSummaryRow[]}
 */
export function listOperationSummaries(db, opts = {}) {
  if (!db) return [];
  const where = [];
  const args = [];
  if (opts.sessionId !== undefined && opts.sessionId !== null && String(opts.sessionId) !== '') {
    where.push('session_id = ?');
    args.push(String(opts.sessionId));
  }
  if (opts.status !== undefined && opts.status !== null && String(opts.status) !== '') {
    where.push('status = ?');
    args.push(String(opts.status));
  }
  const sql = SELECT_SQL + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
    + ' ORDER BY turn, operation_id' + (Number.isInteger(opts.limit) && opts.limit > 0 ? ' LIMIT ' + opts.limit : '');
  return db.prepare(sql).all(...args);
}

/**
 * 创建 op 摘要持久化器（懒打开 + fail-open）。
 * @param {{dbPath?:string, db?:object, log?:{warn?:Function,info?:Function}, now?:Function}} [opts]
 */
export function createOpPersister(opts = {}) {
  const { dbPath, db, log } = opts;
  let handle = db ?? null;
  let openError = null;
  let warned = false;
  const warn = (msg) => {
    try { if (typeof log?.warn === 'function') log.warn(msg); } catch { /* ignore */ }
  };
  const ensure = () => {
    if (handle) return handle;
    if (openError !== null || !dbPath) return null;
    try {
      handle = openOpDb(dbPath);
    } catch (error) {
      openError = error;
      handle = null;
      if (!warned) { warned = true; warn('ca-op-slim op 摘要落库打开失败（fail-open 保留内存缓存）：' + (error instanceof Error ? error.message : String(error))); }
    }
    return handle;
  };
  return {
    get available() { return Boolean(ensure()); },
    upsert(row) {
      const d = ensure();
      if (!d) return false;
      try { return upsertOperationSummary(d, row); } catch (error) {
        if (!warned) { warned = true; warn('ca-op-slim op 摘要落库写入失败（fail-open 保留内存缓存）：' + (error instanceof Error ? error.message : String(error))); }
        return false;
      }
    },
    /**
     * 重启回填：把库里 status='done' 的行灌回内存摘要缓存（免重算；内存仍是权威源）。
     * @returns {number} 回填条数
     */
    backfill(cache, sessionId) {
      const d = ensure();
      if (!d || !cache || typeof cache.set !== 'function') return 0;
      try {
        const rows = listOperationSummaries(d, { sessionId, status: 'done' });
        let n = 0;
        for (const row of rows) {
          const turn = Number(row.turn);
          const operationId = Number(row.operation_id);
          if (!Number.isInteger(turn) || !Number.isInteger(operationId)) continue;
          const rendered = typeof row.rendered === 'string' ? row.rendered : '';
          if (rendered.trim() === '') continue;
          cache.set(row.session_id, { turn, operationId }, {
            status: 'done',
            seqs: safeJson(row.seqs_json, []),
            seqStart: Number.isInteger(row.seq_start) ? row.seq_start : null,
            seqEnd: Number.isInteger(row.seq_end) ? row.seq_end : null,
            resultChars: Number.isInteger(row.raw_chars) ? row.raw_chars : (rendered.length || 0),
            reason: row.reason ?? null,
            summary: {
              hdl: row.hdl ?? '',
              conclusion: row.conclusion ?? '',
              points: [],
              rendered,
              ooda: safeJson(row.ooda_json, {}),
              source: 'db',
            },
          });
          n += 1;
        }
        return n;
      } catch (error) {
        if (!warned) { warned = true; warn('ca-op-slim op 摘要回填失败（fail-open 保留内存缓存）：' + (error instanceof Error ? error.message : String(error))); }
        return 0;
      }
    },
    close() {
      if (handle && handle !== db) { try { handle.close(); } catch { /* ignore */ } }
      handle = null;
    },
  };
}
