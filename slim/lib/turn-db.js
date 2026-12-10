/**
 * lib/turn-db.js — L2 轮摘要落库：ca_topics.db 的 turn_stream，新增 `Elm='affair'` 行。
 *
 * 2026-10-09 用户裁定：
 *   - L2 采用 FCT_FORMAT_V3（多事务 OODA）；phase/Gst = 一个 affair；
 *   - 一个 turn 的 affairs[] → turn_stream 里 N 行，每行 = **一条 OODA 循环**；
 *   - 用新 Elm='affair' 标识，不动既有 user/toolCall/fin 行的消费逻辑。
 *
 * 写入纪律：
 *   - PK = (session_id, turn, seq)；用 AFFAIR_SEQ_BASE(900000) + affairIndex 作 seq，
 *     与 summarize-history.mjs 的 per-session 递增 seqBase(1..N) 天然不冲突，且幂等稳定；
 *   - 每次写入先删该 (session, turn) 的全部 affair 行再插（保证与最新 affairs[] 一致）；
 *   - 懒打开 node:sqlite、fail-open：库不可用 → warn 一次并返回 false，绝不阻塞会话主流程；
 *   - summarize-history 的全量重建会 DELETE turn_stream ⇒ 本表按「可重建缓存」对待。
 */

import { loadSqlite, sqliteUnavailableReason } from './sqlite-runtime.js';
import { FCT_FORMAT_V3, FCT_OODA_KEYS, hdlForAffair } from './fct-affair.js';
import { degrade } from './degrade.js';
import { DIALOG_ELM_ASSISTANT, DIALOG_ELM_FIN, DIALOG_ELM_USER } from './turn-dialogue.js';

/** 对话行 Elm 集合（只读/回放用） */
export const DIALOG_ELMS = { user: DIALOG_ELM_USER, assistant: DIALOG_ELM_ASSISTANT, fin: DIALOG_ELM_FIN };

/** 事务行标识（新增，不动既有 user/toolCall/fin） */
export const AFFAIR_ELM = 'affair';
/** 事务行的 role 取 assistant（事务结论是助手侧产物） */
export const AFFAIR_ROLE = 'assistant';
/** 事务行 seq 基址（避开 summarize-history 的 per-session 递增 seqBase） */
export const AFFAIR_SEQ_BASE = 900000;

const DDL = `CREATE TABLE IF NOT EXISTS turn_stream (
    session_id   TEXT NOT NULL,
    turn         INTEGER NOT NULL,
    seq          INTEGER NOT NULL,
    role         TEXT NOT NULL,
    Elm          TEXT NOT NULL DEFAULT '',
    tool_name    TEXT,
    args_json    TEXT,
    status       TEXT,
    duration_ms  INTEGER,
    tool_calls_json TEXT,
    finish_reason  TEXT,
    usage_prompt_tokens     INTEGER,
    usage_completion_tokens INTEGER,
    biz_category TEXT,
    written_at   REAL,
    Fct          TEXT,
    Hdl          TEXT,
    PRIMARY KEY (session_id, turn, seq)
  )`;

/** 打开（并按需建表）turn_stream。dbPath 支持 ':memory:'。 */
export function openTurnDb(dbPath) {
  const DatabaseSync = loadSqlite();
  if (DatabaseSync === null) throw new Error('node:sqlite 不可用（' + (sqliteUnavailableReason() ?? 'unknown') + '）');
  const db = new DatabaseSync(String(dbPath));
  try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* fail-open */ }
  db.exec(DDL);
  return db;
}

/** 事务行 seq（幂等稳定；affairIndex 从 0 起） */
export function affairSeqOf(index) {
  const i = Number.isInteger(index) && index >= 0 ? index : 0;
  return AFFAIR_SEQ_BASE + i;
}

/**
 * 同轮 hdl 去重（2026-10-15 质量审计 P1）：4B 会给同一轮的多条 affair 起同一个短名
 * （实测同轮重复 3.4–3.5%，跨轮同会话 7.7–13.1% 也偏高）。重复短名让「按 hdl 指认工作线」失效。
 * 规则：首次原样；再次追加「·2」「·3」。Fct 与 Hdl 共用本函数结果，保持渲染契约 v1。
 */
export function dedupeHdl(hdl, used) {
  const base = String(hdl ?? '');
  let out = base;
  let n = 2;
  while (used.has(out)) { out = base + '·' + String(n); n += 1; }
  used.add(out);
  return out;
}

/** 单 affair → 文本（事务 hdl + OODA 四段；与 fct-affair.formatFctAffairs 同形） */
export function formatAffairText(affair, index) {
  // 与落库 Hdl 同一函数：否则「生成时 Fct 用原始 hdl、回填时按落库 Hdl 渲染」两边对不上，
  // 渲染契约 v1（同一份记录 ⇒ 同一段正文）会破（实测 test/l2-run.test.ts 渲染契约用例）。
  const hdl = hdlForAffair(affair, index);
  const lines = [String(index + 1) + '. ' + hdl];
  const ooda = affair?.ooda && typeof affair.ooda === 'object' ? affair.ooda : {};
  for (const label of FCT_OODA_KEYS) {
    const v = Array.isArray(ooda[label]) ? ooda[label].map((s) => String(s ?? '').trim()).filter(Boolean) : [];
    if (v.length > 0) lines.push('  ' + label + ': ' + v.join('; '));
  }
  const conclusion = typeof affair?.conclusion === 'string' ? affair.conclusion.trim() : '';
  if (conclusion !== '') lines.push('  结论: ' + conclusion);
  return lines.length > 1 ? lines.join(String.fromCharCode(10)) : '';
}

/**
 * 写 affair 行的入参（toAffairRows / writeAffairRows / createTurnDbWriter().write 同形）。
 * @typedef {{sessionId:string, turn:number, affairs:object[], writtenAt?:number|null, format?:string,
 *   materialHash?:string|null, directives?:string[]|object[]|null, turnTo?:number|null,
 *   onSkip?:((index:number, hdl:string)=>void)|null, path?:string|null, model?:string|null,
 *   doneReason?:string|null, materialChars?:number|null, cutter?:string|null, quality?:object|null}} TurnDbWriteArgs
 */

/**
 * turn_stream 行（affair / phase / 对话行同一张表，字段按需为 null）。
 * @typedef {{session_id:string, turn:number, seq:number, role:string, Elm:string, tool_name:string|null,
 *   args_json:string, status:string|null, duration_ms:number|null, tool_calls_json:string|null,
 *   finish_reason:string|null, usage_prompt_tokens:number|null, usage_completion_tokens:number|null,
 *   biz_category:string|null, written_at:number, Fct:string, Hdl:string}} TurnStreamRow
 */

/**
 * turn 的 affairs[] → turn_stream 行（每 affair 一行；无有效内容的 affair 跳过）
 * @param {TurnDbWriteArgs} a
 * @returns {TurnStreamRow[]}
 */
export function toAffairRows({ sessionId, turn, affairs, writtenAt = null, format = FCT_FORMAT_V3, materialHash = null, directives = null, turnTo = null, userText = '', assistantText = '', onSkip = null, path = null, model = null, doneReason = null, materialChars = null, cutter = null, quality = null }) {
  const sid = String(sessionId ?? '');
  const t = Number(turn);
  const list = Array.isArray(affairs) ? affairs : [];
  const at = Number.isFinite(writtenAt) ? writtenAt : Math.floor(Date.now() / 1000);
  const rows = [];
  let emitted = 0;
  const usedHdl = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const a0 = list[i];
    if (!a0 || typeof a0 !== 'object') continue;
    // 同轮 hdl 去重：写进 Fct 与 Hdl 的必须是同一个值（渲染契约 v1），故先定名再复制。
    const hdl = dedupeHdl(hdlForAffair(a0, i), usedHdl);
    const a = a0.hdl === hdl ? a0 : { ...a0, hdl };
    const fct = formatAffairText(a, i);
    // 2026-10-13 用户裁定「不允许静默丢弃」：无有效 OODA 内容的 affair 会被跳过，
    // 必须在丢弃点上报（onSkip 由调用方接进降级账本），不能 continue 了事。
    if (fct === '') {
      // 用原始 hdl 上报（不是清洗/去重后的 hdl）：跳过点要能指认「被丢的是哪一条」，
      // 且不能因为清洗把「事务N」写成丢弃原因（2026-10-15 修）。
      if (typeof onSkip === 'function') { try { onSkip(i, typeof a0.hdl === 'string' ? a0.hdl : ''); } catch { /* fail-open */ } }
      continue;
    }
    // 渲染契约 v1 的输入挂在**首个实际落库行**上：affair[0] 无有效 OODA 被跳过时，
    // 原按 i===0 挂载会让 directives/turn_to 整轮丢失（§5-4b）。
    const firstEmitted = emitted === 0;
    emitted += 1;
    rows.push({
      session_id: sid,
      turn: t,
      seq: affairSeqOf(i),
      role: AFFAIR_ROLE,
      Elm: AFFAIR_ELM,
      tool_name: null,
      args_json: JSON.stringify({
        format,
        // 来源可查（2026-10-15 质量审计 P0）：三种产物（4B affair / 旧 prompt 回落 / 确定性兜底）
        // 原先都写 v3 且无来源字段，审计只能靠内容签名猜。空值不落键，保持旧形状。
        ...(path ? { path } : {}),
        ...(model ? { model } : {}),
        ...(doneReason ? { done_reason: doneReason } : {}),
        ...(Number.isFinite(materialChars) ? { material_chars: materialChars } : {}),
        ...(cutter ? { cutter } : {}),
        // 前向质量埋点（2026-10-15 质量审计 Step 1）：只对 4B done 产物写；确定性兜底不写，
        // 审计按 path 分流即可（复制率对标的是「模型是否在搬运材料」，不是兜底行为）。
        ...(quality && typeof quality === 'object' ? { quality } : {}),
        affair_index: i,
        turns: Array.isArray(a.turns) ? a.turns : [],
        ...(materialHash ? { material_hash: materialHash } : {}),
        ...(a && typeof a.ooda === 'object' && a.ooda ? { ooda: a.ooda } : {}),
        // 渲染契约 v1：首个落库行携带回填所需的全部输入（逐字用户指令 + 轮区间上界）
        ...(firstEmitted ? {
          ...(Array.isArray(directives) && directives.length > 0 ? { directives } : {}),
          ...(Number.isInteger(turnTo) ? { turn_to: turnTo } : {}),
          ...(typeof userText === 'string' && userText !== '' ? { user_text: userText } : {}),
          ...(typeof assistantText === 'string' && assistantText !== '' ? { assistant_text: assistantText } : {}),
        } : {}),
      }),
      status: a.status === 'pending' ? 'pending' : 'completed',
      duration_ms: null,
      tool_calls_json: null,
      finish_reason: null,
      usage_prompt_tokens: null,
      usage_completion_tokens: null,
      biz_category: null,
      written_at: at,
      Fct: fct,
      // 2026-10-12：落库不再直接吞 4B 的 hdl——过 cleanHdl 且不是对话残句才用，
      // 否则走 fallbackHdl（四段首条 → 事务N）。实测脏值：`月 12 13` / `的输入输出是什么` / `你自己改吧`。
      Hdl: hdl,
    });
  }
  return rows;
}

const INSERT_SQL = `INSERT INTO turn_stream
  (session_id, turn, seq, role, Elm, tool_name, args_json, status, duration_ms, tool_calls_json,
   finish_reason, usage_prompt_tokens, usage_completion_tokens, biz_category, written_at, Fct, Hdl)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

/**
 * 写入某 (session, turn) 的 affairs（先清该轮 affair 行再插，事务包裹）。
 * @param {any} db 已打开的 node:sqlite 连接
 * @param {TurnDbWriteArgs} a
 * @returns {number} 写入行数；失败 0
 */
export function writeAffairRows(db, { sessionId, turn, affairs, writtenAt = null, format = FCT_FORMAT_V3, materialHash = null, directives = null, turnTo = null, userText = '', assistantText = '', onSkip = null, path = null, model = null, doneReason = null, materialChars = null, cutter = null, quality = null }) {
  const skipped = [];
  const collect = (i, hdl) => { skipped.push({ index: i, hdl }); if (typeof onSkip === 'function') onSkip(i, hdl); };
  const rows = toAffairRows({ sessionId, turn, affairs, writtenAt, format, materialHash, directives, turnTo, userText, assistantText, onSkip: collect, path, model, doneReason, materialChars, cutter, quality });
  if (skipped.length > 0) {
    degrade('l2-affair-skipped', '无有效 OODA 内容的 affair 被跳过（未落库）：' + String(skipped.length) + ' 项', {
      sessionId, turn, materialHash, detail: { skipped, listed: Array.isArray(affairs) ? affairs.length : 0 },
    });
  }
  if (!db || rows.length === 0) return 0;
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM turn_stream WHERE session_id=? AND turn=? AND Elm=?').run(String(sessionId), Number(turn), AFFAIR_ELM);
    const stmt = db.prepare(INSERT_SQL);
    for (const r of rows) {
      stmt.run(r.session_id, r.turn, r.seq, r.role, r.Elm, r.tool_name, r.args_json, r.status,
        r.duration_ms, r.tool_calls_json, r.finish_reason, r.usage_prompt_tokens,
        r.usage_completion_tokens, r.biz_category, r.written_at, r.Fct, r.Hdl);
    }
    db.exec('COMMIT');
    return rows.length;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    // 落库失败也是降级：记账后仍抛出（调用方 fail-open 决定是否继续）
    degrade('l2-affair-write-failed', 'affair 行落库失败（已回滚）：' + String(error?.message ?? error).slice(0, 200), { sessionId, turn, materialHash });
    throw error;
  }
}

/**
 * 对话行专用 INSERT：**OR IGNORE = 只增不改**。
 *
 * 与 affair 行的「先清后插」正相反——对话是原文（ground truth），不得被摘要重建覆盖：
 * 同一 (session_id, turn, seq) 再次写入时静默跳过，重放/重算都不会改写既有原文。
 * seq 用原事件 seq（与 phase 800000 / affair 900000 基址不冲突）。
 */
const INSERT_DIALOGUE_SQL = `INSERT OR IGNORE INTO turn_stream
  (session_id, turn, seq, role, Elm, finish_reason, written_at, Fct, Hdl)
  VALUES (?,?,?,?,?,?,?,?,NULL)`;

/**
 * 写入 turn 级对话行（用户指令 / 助手正文）。
 * @param {any} db 已打开的 node:sqlite 连接
 * @param {{sessionId:string, rows:object[], writtenAt?:number|null}} a
 * @returns {number} 尝试写入的行数（重复行被 IGNORE，不计入返回值语义）
 */
export function writeDialogueRows(db, { sessionId, rows, writtenAt = null }) {
  const list = Array.isArray(rows) ? rows : [];
  if (!db || list.length === 0) return 0;
  // 单位纪律（2026-10-12 修）：turn_stream 的 written_at 全库统一为**秒**。原写 Date.now()（毫秒）
  // ⇒ 19,129 行对话行的时间戳比同库 affair/phase 行大 1000 倍，永远排在"将来"，任何按 written_at 的
  // 排序/过滤/增量/TTL 都会把它们误判（实测："最近 15 分钟"把全部 19k 行算进来）。
  const at = Number.isFinite(writtenAt) ? writtenAt : Math.floor(Date.now() / 1000);
  const valid = list.filter((r) => r && Number.isInteger(r.turn) && Number.isInteger(r.seq)
    && typeof r.elm === 'string' && r.elm !== '' && typeof r.text === 'string' && r.text !== '');
  if (valid.length === 0) return 0;
  try {
    const stmt = db.prepare(INSERT_DIALOGUE_SQL);
    for (const r of valid) {
      stmt.run(String(sessionId), r.turn, r.seq, String(r.role ?? ''), r.elm, r.finishReason ?? null, at, r.text);
    }
    return valid.length;
  } catch (error) {
    throw error;
  }
}

/**
 * 读回对话行（turn 缺省 = 该会话全部）；elm 缺省 = 全部对话类行
 * @param {any} db
 * @param {{sessionId:string, turn?:number|null, elms?:string[]|null}} [a]
 * @returns {TurnStreamRow[]}
 */
export function listDialogueRows(db, { sessionId, turn, elms = null } = {}) {
  if (!db) return [];
  const kinds = Array.isArray(elms) && elms.length > 0 ? elms : ['user', DIALOG_ELMS.assistant, DIALOG_ELMS.fin];
  const marks = kinds.map(() => '?').join(',');
  const args = [String(sessionId), ...kinds];
  let sql = 'SELECT * FROM turn_stream WHERE session_id=? AND Elm IN (' + marks + ')';
  if (Number.isInteger(turn)) { sql += ' AND turn=?'; args.push(turn); }
  sql += ' ORDER BY turn, seq';
  return db.prepare(sql).all(...args);
}

/**
 * 读回 affairs 行（turn 缺省 = 该会话全部）
 * @param {any} db
 * @param {{sessionId:string, turn?:number|null}} [a]
 * @returns {TurnStreamRow[]}
 */
export function listAffairRows(db, { sessionId, turn } = {}) {
  if (!db) return [];
  try {
    if (Number.isInteger(turn)) {
      return db.prepare('SELECT * FROM turn_stream WHERE session_id=? AND turn=? AND Elm=? ORDER BY seq').all(String(sessionId), Number(turn), AFFAIR_ELM);
    }
    return db.prepare('SELECT * FROM turn_stream WHERE session_id=? AND Elm=? ORDER BY turn, seq').all(String(sessionId), AFFAIR_ELM);
  } catch {
    return [];
  }
}

/**
 * 按 session 读回全部 affair 行 → Map<turn, {affairs, materialHash, rows}>（重启回填用；fail-open 返回空 Map）。
 * 同一 turn 多行按 seq 升序还原 affairs[]（args_json.affair_index 排序）。
 */
export function readTurnAffairsBySession(db, sessionId) {
  const out = new Map();
  try {
    const rows = listAffairRows(db, { sessionId });
    const byTurn = new Map();
    for (const r of rows) {
      const turn = Number(r?.turn);
      if (!Number.isInteger(turn)) continue;
      if (!byTurn.has(turn)) byTurn.set(turn, []);
      byTurn.get(turn).push(r);
    }
    for (const [turn, list] of byTurn) {
      list.sort((x, y) => (Number(x.seq) || 0) - (Number(y.seq) || 0));
      let materialHash = null;
      let directives = null;
      let turnTo = null;
      let userText = '';
      let assistantText = '';
      // 来源字段（2026-10-15）：同一 turn 多行取首行值（三路径互斥，不会混）。
      let path = null; let model = null; let doneReason = null; let materialChars = null; let cutter = null; let quality = null;
      const affairs = [];
      for (const r of list) {
        let meta = {};
        try { meta = JSON.parse(String(r.args_json ?? '{}')); } catch { /* ignore */ }
        if (!materialHash && typeof meta?.material_hash === 'string') materialHash = meta.material_hash;
        if (!Array.isArray(directives) && Array.isArray(meta?.directives)) directives = meta.directives;
        if (!Number.isInteger(turnTo) && Number.isInteger(meta?.turn_to)) turnTo = meta.turn_to;
        if (userText === '' && typeof meta?.user_text === 'string') userText = meta.user_text;
        if (assistantText === '' && typeof meta?.assistant_text === 'string') assistantText = meta.assistant_text;
        if (path === null && typeof meta?.path === 'string') path = meta.path;
        if (model === null && typeof meta?.model === 'string') model = meta.model;
        if (doneReason === null && typeof meta?.done_reason === 'string') doneReason = meta.done_reason;
        if (materialChars === null && Number.isFinite(meta?.material_chars)) materialChars = meta.material_chars;
        if (cutter === null && typeof meta?.cutter === 'string') cutter = meta.cutter;
        // 前向质量埋点（2026-10-15）：只在有值时回填；旧行保持 null，审计据此区分「未埋点」与「埋点后为 0」。
        if (quality === null && meta?.quality && typeof meta.quality === 'object') quality = meta.quality;
        const ooda = {};
        const body = String(r.Fct ?? '');
        // Fct 是渲染文本；结构化回填从 args_json.ooda（若写过）取，否则把正文整段放进「决策与方案」保底。
        affairs.push({ hdl: String(r.Hdl ?? ''), turns: Array.isArray(meta?.turns) ? meta.turns : [turn],
          ooda: (meta && typeof meta.ooda === 'object' && meta.ooda) ? meta.ooda : { '现象与问题': [], '背景与约束': [], '决策与方案': body ? [body] : [], '后续行动': [] },
          _fromDb: true, ...(ooda ? {} : {}) });
      }
      out.set(turn, { affairs, materialHash, directives, turnTo, userText, assistantText, path, model, doneReason, materialChars, cutter, quality, rows: list });
    }
  } catch { /* fail-open */ }
  return out;
}

// ─── phase（分组/阶段摘要）落库：turn_stream 的 Elm='phase' 行 ─────────────────
// 语义：一组 op 的 4B 阶段结论 = **turn 摘要的分块版本**（将来轮次的云端输入所需要的信息）。
// 它是 L2 的中间产品：turn 摘要的材料来源，且重启后必须能原样重建（不重算 4B）。

export const PHASE_ELM = 'phase';
export const PHASE_ROLE = 'assistant';
export const PHASE_SEQ_BASE = 800000;

/** phase 行的确定性 seq（避开 summarize-history 的递增 seqBase 与 affair 的 900000+） */
export function phaseSeqOf(index) {
  return PHASE_SEQ_BASE + Math.max(0, Number(index) || 0);
}

/**
 * 从渲染文本里抽阶段短名；抽不到回退 '阶段 N'。
 * 两种渲染形状（§5-4 质量清洗）：
 *   - v1-phase-summary：`子目标: 落库接线`；
 *   - v3-multi-affair-ooda（renderGstAffairs）：`1. 事务短名` —— 迁移后不再有 `子目标:` 行，
 *     旧实现一律回退成「阶段 N」，线上实测 8/28 行丢失阶段名。
 */
export function phaseHdlOf(text, index = 0) {
  const body = String(text ?? '');
  const legacy = body.match(/^子目标:\s*(.+)$/m);
  const ooda = body.match(/^\s*\d+\.\s+(\S.*)$/m);
  const h = String((legacy ? legacy[1] : (ooda ? ooda[1] : '')) ?? '').trim();
  return h !== '' ? h : ('阶段 ' + String((Number(index) || 0) + 1));
}

/**
 * 组信息 → phase 行。
 * @param {{sessionId:string, turn:number, phases:Array<{groupKey?:string,text:string,opKeys?:string[],seqs?:number[],seqStart?:number,seqEnd?:number,tokens?:number,coverage?:number}>, writtenAt?:number|null}} a
 */
/**
 * phase 正文的实际形状（2026-10-11 质量修正）：format 标签必须与正文一致。
 * 4B 偶尔无视 OODA prompt 返回旧 schema（hdl/conclusion/facts/points）⇒ renderFor 会优雅降级成旧渲染，
 * 但落库时曾硬写 v3 ⇒ **元数据说假话**（实测 17/476 行：format=v3、正文却是「子目标/结论/事实」、args_json.ooda=null）。
 * 判据：正文含 OODA 段名（或显式带 affairs）才算 v3。
 */
export function phaseFormatOf(text, affairs = null) {
  if (Array.isArray(affairs) && affairs.length > 0) return 'v3-multi-affair-ooda';
  const body = String(text ?? '');
  const ooda = ['现象与问题', '背景与约束', '决策与方案', '后续行动'].some((k) => body.includes(k));
  return ooda ? 'v3-multi-affair-ooda' : 'v1-phase-summary';
}

/**
 * @param {{sessionId:string, turn:number, phases:object[], writtenAt?:number|null}} a
 * @returns {TurnStreamRow[]}
 */
export function toPhaseRows({ sessionId, turn, phases, writtenAt = null }) {
  const list = Array.isArray(phases) ? phases : [];
  const at = Number.isFinite(writtenAt) ? Number(writtenAt) : Math.floor(Date.now() / 1000);
  return list.map((p, i) => ({
    session_id: String(sessionId),
    turn: Number(turn),
    seq: phaseSeqOf(i),
    role: PHASE_ROLE,
    Elm: PHASE_ELM,
    tool_name: null,
    args_json: JSON.stringify({
      // 标签跟着正文走（不硬写 v3）：旧 schema 降级的行标 v1-phase-summary，消费者可据此分流。
      format: phaseFormatOf(p?.text, p?.affairs),
      group_key: p?.groupKey ?? null,
      op_keys: Array.isArray(p?.opKeys) ? p.opKeys : [],
      seqs: Array.isArray(p?.seqs) ? p.seqs : [],
      seq_start: Number.isInteger(p?.seqStart) ? p.seqStart : null,
      seq_end: Number.isInteger(p?.seqEnd) ? p.seqEnd : null,
      tokens: Number.isFinite(p?.tokens) ? Math.round(p.tokens) : null,
      coverage: Number.isFinite(p?.coverage) ? p.coverage : null,
    }),
    status: 'done',
    duration_ms: null,
    tool_calls_json: null,
    finish_reason: null,
    usage_prompt_tokens: null,
    usage_completion_tokens: null,
    biz_category: null,
    written_at: at,
    Fct: String(p?.text ?? ''),
    Hdl: phaseHdlOf(p?.text, i),
  }));
}

/**
 * 写入某 (session, turn) 的 phase 行（先清该轮 phase 行再插，事务包裹）
 * @param {any} db
 * @param {{sessionId:string, turn:number, phases:object[], writtenAt?:number|null}} a
 * @returns {number}
 */
export function writePhaseRows(db, { sessionId, turn, phases, writtenAt = null }) {
  const rows = toPhaseRows({ sessionId, turn, phases, writtenAt });
  if (!db || rows.length === 0) {
    // 空集也允许「清空」：组数变少时必须删旧行
    if (db) {
      try {
        db.prepare('DELETE FROM turn_stream WHERE session_id=? AND turn=? AND Elm=?').run(String(sessionId), Number(turn), PHASE_ELM);
      } catch { /* fail-open */ }
    }
    return 0;
  }
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM turn_stream WHERE session_id=? AND turn=? AND Elm=?').run(String(sessionId), Number(turn), PHASE_ELM);
    const stmt = db.prepare(INSERT_SQL);
    for (const r of rows) {
      stmt.run(r.session_id, r.turn, r.seq, r.role, r.Elm, r.tool_name, r.args_json, r.status,
        r.duration_ms, r.tool_calls_json, r.finish_reason, r.usage_prompt_tokens,
        r.usage_completion_tokens, r.biz_category, r.written_at, r.Fct, r.Hdl);
    }
    db.exec('COMMIT');
    return rows.length;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

/** 读回 phase 行（turn 缺省 = 该会话全部） */
/**
 * @param {any} db
 * @param {{sessionId:string, turn?:number|null}} [a]
 * @returns {TurnStreamRow[]}
 */
export function listPhaseRows(db, { sessionId, turn } = {}) {
  if (!db) return [];
  try {
    if (Number.isInteger(turn)) {
      return db.prepare('SELECT * FROM turn_stream WHERE session_id=? AND turn=? AND Elm=? ORDER BY seq').all(String(sessionId), Number(turn), PHASE_ELM);
    }
    return db.prepare('SELECT * FROM turn_stream WHERE session_id=? AND Elm=? ORDER BY turn, seq').all(String(sessionId), PHASE_ELM);
  } catch {
    return [];
  }
}

/** 按 session 读回 phase 行 → Map<turn, {phases:[{groupKey,hdl,text,opKeys,seqs,seqStart,seqEnd,tokens}], rows}>（重启回填用） */
export function readPhasesBySession(db, sessionId) {
  const out = new Map();
  try {
    const rows = listPhaseRows(db, { sessionId });
    const byTurn = new Map();
    for (const r of rows) {
      const turn = Number(r?.turn);
      if (!Number.isInteger(turn)) continue;
      if (!byTurn.has(turn)) byTurn.set(turn, []);
      byTurn.get(turn).push(r);
    }
    for (const [turn, list] of byTurn) {
      list.sort((x, y) => (Number(x.seq) || 0) - (Number(y.seq) || 0));
      const phases = list.map((r) => {
        let meta = {};
        try { meta = JSON.parse(String(r.args_json ?? '{}')); } catch { /* ignore */ }
        return {
          groupKey: typeof meta?.group_key === 'string' ? meta.group_key : null,
          hdl: String(r.Hdl ?? ''),
          text: String(r.Fct ?? ''),
          opKeys: Array.isArray(meta?.op_keys) ? meta.op_keys : [],
          seqs: Array.isArray(meta?.seqs) ? meta.seqs : [],
          seqStart: Number.isInteger(meta?.seq_start) ? meta.seq_start : null,
          seqEnd: Number.isInteger(meta?.seq_end) ? meta.seq_end : null,
          tokens: Number.isFinite(meta?.tokens) ? meta.tokens : null,
        };
      });
      out.set(turn, { phases, rows: list });
    }
  } catch { /* fail-open */ }
  return out;
}

/**
 * 创建 turn_stream 写入器（懒打开；fail-open）。
 *
 * 注意：`read` / `readPhases` 是**多态**的——带 turn ⇒ 行数组，不带 turn ⇒ Map<turn, …>（重启回填）。
 * 故返回类型写作 any（按调用点再收窄），否则调用方没法直接 `.get(turn)`。
 * @param {{dbPath?:string, log?:{warn?:Function,info?:Function}}} [opts]
 * @returns {{readonly available:boolean, readonly error:string|null,
 *   write:(a:TurnDbWriteArgs)=>number,
 *   writePhase:(a:{sessionId:string, turn:number, phases:object[], writtenAt?:number|null})=>number,
 *   readPhases:(a:{sessionId:string, turn?:number})=>any,
 *   writeDialogue:(a:{sessionId:string, rows:object[], writtenAt?:number|null})=>number,
 *   readDialogue:(a:{sessionId:string, turn?:number})=>object[],
 *   read:(a:{sessionId:string, turn?:number})=>any,
 *   close:()=>void}}
 */
/**
 * 只补/更新 turn 的完整 user/agent 原文，不动 affairs/Fct/Hdl。
 * 用于「新 affair 不如旧行，但摘要仍必须携带完整对话」的场景。
 */
export function writeTurnFullText(db, { sessionId, turn, userText = '', assistantText = '' } = {}) {
  if (!db || typeof userText !== 'string' || typeof assistantText !== 'string') return 0;
  try {
    const row = db.prepare("SELECT rowid, args_json FROM turn_stream WHERE session_id=? AND turn=? AND Elm='affair' ORDER BY seq LIMIT 1")
      .get(String(sessionId), Number(turn));
    if (!row) return 0;
    let meta = {};
    try { meta = JSON.parse(String(row.args_json ?? '{}')); } catch { meta = {}; }
    if (userText !== '') meta.user_text = userText;
    if (assistantText !== '') meta.assistant_text = assistantText;
    db.prepare('UPDATE turn_stream SET args_json=? WHERE rowid=?').run(JSON.stringify(meta), row.rowid);
    return 1;
  } catch { return 0; }
}

export function createTurnDbWriter(opts = {}) {
  const dbPath = String(opts.dbPath ?? '');
  const log = opts.log ?? null;
  let db = null;
  let error = null;
  let opened = false;

  const ensure = () => {
    if (db) return db;
    if (opened || dbPath === '') return null;
    opened = true;
    try {
      db = openTurnDb(dbPath);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      db = null;
      if (log?.warn) log.warn('ca-op-slim turn_stream 打开失败（fail-open，跳过落库）：' + error);
    }
    return db;
  };

  return {
    get available() { return dbPath !== '' && error === null; },
    get error() { return error; },
    write({ sessionId, turn, affairs, format = FCT_FORMAT_V3, materialHash = null, directives = null, turnTo = null, userText = '', assistantText = '', onSkip = null, path = null, model = null, doneReason = null, materialChars = null, cutter = null, quality = null } = {}) {
      const conn = ensure();
      if (!conn) return 0;
      try {
        // onSkip 必须透传：无有效 OODA 的 affair 会在 toAffairRows 里被跳过（2026-10-13 用户裁定「不允许静默丢弃」），
        // 这里若不转发，跳过就彻底静默了（writeAffairRows 内部收集的 skipped 到不了调用方）。
        return writeAffairRows(conn, { sessionId, turn, affairs, format, materialHash, directives, turnTo, userText, assistantText, onSkip, path, model, doneReason, materialChars, cutter, quality });
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        if (log?.warn) log.warn('ca-op-slim turn_stream 写入失败（fail-open）：' + error);
        return 0;
      }
    },
    writePhase({ sessionId, turn, phases, writtenAt = null } = {}) {
      const conn = ensure();
      if (!conn) return 0;
      try {
        return writePhaseRows(conn, { sessionId, turn, phases, writtenAt });
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        if (log?.warn) log.warn('ca-op-slim turn_stream phase 写入失败（fail-open）：' + error);
        return 0;
      }
    },
    /** readPhases({sessionId}) → Map<turn,{phases,rows}>（重启回填）；readPhases({sessionId,turn}) → 行数组。 */
    readPhases({ sessionId, turn } = {}) {
      const conn = ensure();
      if (!conn) return turn === undefined ? new Map() : [];
      if (turn === undefined) return readPhasesBySession(conn, sessionId);
      return listPhaseRows(conn, { sessionId, turn });
    },
    /** 只补完整 user/agent 原文，不动 affairs。 */
    writeFullText({ sessionId, turn, userText = '', assistantText = '' } = {}) {
      const conn = ensure();
      if (!conn) return 0;
      return writeTurnFullText(conn, { sessionId, turn, userText, assistantText });
    },

    /** 写 turn 级对话行（只增不改；原文保真，与摘要开关解耦）。 */
    writeDialogue({ sessionId, rows, writtenAt = null } = {}) {
      const conn = ensure();
      if (!conn) return 0;
      try {
        return writeDialogueRows(conn, { sessionId, rows, writtenAt });
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        if (log?.warn) log.warn('ca-op-slim turn_stream 对话写入失败（fail-open）：' + error);
        return 0;
      }
    },
    /** readDialogue({sessionId}) → 对话行数组（原文回读） */
    readDialogue({ sessionId, turn } = {}) {
      const conn = ensure();
      if (!conn) return [];
      return listDialogueRows(conn, { sessionId, turn });
    },
    /** read({sessionId}) → Map<turn,{affairs,materialHash,rows}>（重启回填）；read({sessionId,turn}) → 行数组。 */
    read({ sessionId, turn } = {}) {
      const conn = ensure();
      if (!conn) return turn === undefined ? new Map() : [];
      if (turn === undefined) return readTurnAffairsBySession(conn, sessionId);
      return listAffairRows(conn, { sessionId, turn });
    },
    close() {
      try { db?.close?.(); } catch { /* ignore */ }
      db = null;
    },
  };
}
