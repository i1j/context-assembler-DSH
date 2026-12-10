/**
 * lib/turn-summary.js — ca-op-slim L2「轮摘要」层（2026-10-08 用户裁定）。
 *
 * 定位：L1（op 折叠，foldWatermarkTokens=T）负责把**工具往返**压成 Fct/Gst；
 * L2 负责把**已经折过、已滑出的旧 turn**（含 assistant 正文、用户消息、L1 摘要）
 * 整体压成一条「轮摘要」，一次 surface replace 遮蔽掉整段旧 turn。
 *
 * 触发口径（2026-10-08 用户裁定）：**eligible 材料 token ≥ ratio × foldWatermarkTokens**，
 * 不设 total ctx 安全线（宿主 compaction-basic 0.8 兜底）。eligible 材料 = 保护区外、
 * 已闭合、且已无原始 tool/result 节点（即工具往返已全部折过）的连续旧 turn 的表面 token 之和。
 *
 * 关键纪律：
 *   1. 用户指令**逐字**保留：不由 4B 复述，直接从 surface 的用户消息抽取后拼进摘要
 *      （模型只负责 hdl/conclusion/points/facts）。
 *   2. 事实覆盖率门（gstFactCoverage 同口径）+ 幻觉闸门（newFacts）留给编排层；
 *      本模块只提供度量，不做策略。
 *   3. fail-open：4B 失败/解析失败/截断 → deterministicTurnSummary；append 失败 → 保留原文。
 *   4. 定价/裁剪口径与 L1 一致：shadowed 用 estimateMessageTokens，framed 用 estimateFoldTextTokens。
 *
 * 本模块不读配置、不注册事件、不落盘；编排接线在 lib/index.js（阶段二）。
 */

import { estimateFoldTextTokens, estimateMessageTokens, estimateTextTokens } from './token-estimate.js';
import { extractJsonObject, summarizeOperation4B } from './op-summarize.js';
import { gstFactCoverage } from './group-summary.js';
import { buildSummaryMessage, getFoldStates, pairingViolationIds } from './op-fold.js';
import { regionRecordOf } from './l2-gate.js';
import { FCT_OODA_KEYS } from './fct-affair.js';
import { FCT_HDL_MAX, affairToLegacyParsed, buildTurnAffairsPrompt, cleanHdl, codeLikeText, hdlForAffair, parseFctOoda } from './fct-affair.js';
import { degrade } from './degrade.js';

/** 轮摘要格式标识（写入 summary.source，便于后续审计/回放区分 L1 与 L2） */
export const TURN_SUMMARY_FORMAT = 'v1-turn-summary';
/** 本地 4B 默认端点/模型（与 L1 同源；11433 到位后由配置覆盖） */
export const DEFAULT_TURN_SUMMARY_URL = 'http://127.0.0.1:11435';
export const DEFAULT_TURN_SUMMARY_MODEL = 'qwen3:4b-instruct-2507-q4_K_M';   // 2026-10-20 用户裁定：统一 4B
/** 尾部保护：至少保留最近 N 个 turn 段（默认 1 = 当前轮） */
export const DEFAULT_TURN_KEEP_LAST_TURNS = 1;
/** 折叠来源 kind（与 op-fold.buildSummaryMessage 一致；用于识别「这条 user/message 是派生摘要」） */
export const FOLD_SOURCE_KIND = 'ca-op-slim';

// ─── 键与哈希 ────────────────────────────────────────────────────────────────

/** 轮摘要缓存键 */
export function turnKeyOf(sessionId, turn) {
  return String(sessionId) + '::' + String(turn);
}

/** 材料指纹（FNV-1a 32 位；用于缓存新鲜度，不用于安全） */
export function materialHashOf(text) {
  const s = String(text ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ('00000000' + h.toString(16)).slice(-8);
}

// ─── 事件/消息读取面（只读；fail-open） ───────────────────────────────────────

function allEventsOf(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const all = session.snapshotEvents();
      if (Array.isArray(all)) return all;
    }
  } catch { /* fallthrough */ }
  try {
    if (typeof session?.ownEvents === 'function') {
      const all = session.ownEvents();
      if (Array.isArray(all)) return all;
    }
  } catch { /* fallthrough */ }
  return Array.isArray(session?.events) ? session.events : [];
}

function eventAt(session, seq) {
  try {
    if (typeof session?.eventAt === 'function') {
      const evt = session.eventAt(seq);
      if (evt) return evt;
    }
  } catch { /* fallthrough */ }
  return allEventsOf(session).find((e) => e?.seq === seq) ?? null;
}

function derivedMessageOf(session, evt) {
  try {
    if (typeof session?.deriveEventMessage === 'function') return session.deriveEventMessage(evt) ?? null;
  } catch { /* fallthrough */ }
  return null;
}

/** 从事件里取派生消息（user/message 的 data 本身即消息；assistant/tool 在 data.message） */
export function eventMessageOf(evt) {
  const d = evt?.data;
  if (!d) return null;
  const type = String(evt?.type ?? '');
  if (type === 'assistant/message' || type === 'tool/result') return d.message ?? null;
  if (type === 'user/message') {
    if (d.role === 'user' || Array.isArray(d.content)) return d;
    return d.message ?? null;
  }
  return null;
}

/** 派生消息 source.kind（ca-op-slim = 本插件派生的摘要消息） */
export function sourceKindOf(message) {
  return String(message?.source?.kind ?? '');
}

/**
 * 消息 → 纯文本（L2 材料口径）。
 * 默认只取 text 块；includeReasoning=true 时并入 reasoning（默认关：reasoning 互信息密度低）。
 * tool-call 块渲染成一行 `[tool-call name args]`（便于确定性兜底留证）。
 */
export function messageTextOf(message, opts = {}) {
  const parts = [];
  for (const b of Array.isArray(message?.content) ? message.content : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
    else if (opts.includeReasoning === true && b.type === 'reasoning' && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
    else if (b.type === 'tool-call') {
      const toolName = String(b.name ?? b.toolName ?? '');
      let args = '';
      try {
        args = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? b.input ?? {});
      } catch { args = ''; }
      parts.push('[tool-call ' + toolName + (args !== '' ? ' ' + args : '') + ']');
    }
  }
  return parts.join('\n').trim();
}

/** seq → turn（与 fold-consume.seqTurnMap 同口径；本地实现避免拉入重依赖） */
export function seqTurnOf(events) {
  const out = new Map();
  let current = null;
  for (const evt of Array.isArray(events) ? events : []) {
    if (!evt || !Number.isInteger(evt.seq)) continue;
    if (evt.type === 'turn/start' && Number.isInteger(evt?.data?.turn)) current = evt.data.turn;
    if (Number.isInteger(evt?.data?.turn)) current = evt.data.turn;
    if (current !== null) out.set(evt.seq, current);
  }
  return out;
}

// ─── L2 自身的折叠留痕（appendedSeq → 原 turn 区间） ──────────────────────────
// 必要性：surfaceOp replace 之后，新的摘要消息 seq 在日志尾部，seqTurnMap 会把它归到
// **折叠发生时的当前轮**。要用它做后续 turn 归因，必须自己留痕。

const turnFoldsBySession = new Map();

/** 某会话 L2 折叠留痕（appendedSeq → {from,to}） */
export function getTurnFolds(session) {
  const m = turnFoldsBySession.get(session);
  return m ? [...m.values()] : [];
}

/** 测试隔离：清空某会话 L2 留痕 */
export function clearTurnFoldStates(session) {
  turnFoldsBySession.delete(session);
}

function recordTurnFoldState(session, entry) {
  if (!session) return;
  let m = turnFoldsBySession.get(session);
  if (!m) {
    m = new Map();
    turnFoldsBySession.set(session, m);
  }
  m.set(entry.appendedSeq, { ...entry });
}

/** L2 折叠消息的 source 标记；跨重启识别不能只靠进程内 turnFoldsBySession。 */
export const L2_FOLD_SOURCE = 'l2';

/** 只读消息前两行文本，避免为每个 surface 节点拼整条摘要（重启识别在 pre-step 热路径上）。 */
function messageSummaryHead(message) {
  const lines = [];
  for (const b of Array.isArray(message?.content) ? message.content : []) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
    for (const line of b.text.split('\n').slice(0, 2)) lines.push(line.trim());
  }
  // 去掉 L1 可能加的 [遮蔽批 ...] 头，返回真正的摘要首行。
  if (lines.length > 1 && lines[0].startsWith('[遮蔽批')) return lines[1];
  return lines[0] ?? '';
}

/** 该事件是否是 L2 轮摘要（durable 判据：source 标记或 [轮摘要] 头）。 */
export function isL2FoldEvent(evt) {
  const message = eventMessageOf(evt);
  if (!message || sourceKindOf(message) !== FOLD_SOURCE_KIND) return false;
  const source = message.source ?? {};
  if (source.fold === L2_FOLD_SOURCE) return true;
  return /^\[轮摘要/.test(messageSummaryHead(message));
}

/** 从 L2 摘要事件恢复原 turn 区间；source 标记优先，老消息回退解析头部/源 seq。 */
function turnRangeOfL2Event(evt, turnBySeq = null) {
  const message = eventMessageOf(evt);
  if (!message) return null;
  const source = message.source ?? {};
  if (Number.isInteger(source.turnFrom)) {
    return { from: source.turnFrom, to: Number.isInteger(source.turnTo) ? source.turnTo : source.turnFrom };
  }
  const head = messageSummaryHead(message);
  const m = head.match(/^\[轮摘要\s+turn\s+(\d+)(?:\s*[–-]\s*(\d+))?/);
  if (m) {
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    return { from, to };
  }
  const srcSeqs = Array.isArray(evt.sourceEventSeqs) ? evt.sourceEventSeqs
    : (Array.isArray(evt?.data?.sourceEventSeqs) ? evt.data.sourceEventSeqs : null);
  if (srcSeqs && srcSeqs.length > 0 && turnBySeq) {
    const ts = srcSeqs.map((s) => turnBySeq.get(s)).filter((v) => Number.isInteger(v));
    if (ts.length > 0) return { from: Math.min(...ts), to: Math.max(...ts) };
  }
  return null;
}

function turnFoldRangeOf(session, seq, turnBySeq = null) {
  const m = turnFoldsBySession.get(session);
  const entry = m ? m.get(seq) : null;
  if (entry) {
    // 归一成 buildSurfaceTurns 使用的 {from,to} 形状（留痕本体仍存 turnFrom/turnTo 供审计）
    return { from: entry.turnFrom, to: Number.isInteger(entry.turnTo) ? entry.turnTo : entry.turnFrom, appendedSeq: seq };
  }
  // 进程重启后 turnFoldsBySession 为空；旧 L2 摘要仍必须被识别为 carry，否则会被重新折叠。
  const evt = eventAt(session, seq);
  if (!isL2FoldEvent(evt)) return null;
  const range = turnRangeOfL2Event(evt, turnBySeq);
  return range ? { ...range, appendedSeq: seq } : null;
}

function safeOpFoldStates(session) {
  try { return getFoldStates(session) ?? []; } catch { return []; }
}

// ─── surface → turn 段 ───────────────────────────────────────────────────────

/**
 * 把当前 surface 按「语义 turn」切成有序段。
 *
 * 归因优先级：① 本模块 L2 留痕（appendedSeq → turn 区间）；② op-fold 折叠留痕（appendedSeq → turn）；
 * ③ seqTurnMap（普通事件）。无归因的节点单独成段并标 unknownTurn=true（不参与 L2，切断前缀）。
 *
 * @param {object} session dsh Session
 * @param {{foldStates?: Array<object>, includeReasoning?: boolean}} [opts]
 * @returns {Array<{turn:number|null, turnFrom:number|null, turnTo:number|null, startSeq:number, endSeq:number,
 *   seqs:number[], nodes:Array<object>, tokens:number, hasToolResult:boolean, unknownTurn:boolean,
 *   isL2Summary:boolean}>}
 */
export function buildSurfaceTurns(session, opts = {}) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const turnBySeq = seqTurnOf(allEventsOf(session));
  const opFold = new Map();
  for (const f of Array.isArray(opts.foldStates) ? opts.foldStates : safeOpFoldStates(session)) {
    if (Number.isInteger(f?.appendedSeq) && Number.isInteger(f?.turn)) opFold.set(f.appendedSeq, { from: f.turn, to: f.turn });
  }
  const includeReasoning = opts.includeReasoning === true;
  const out = [];
  let current = null;
  for (const seq of nodes) {
    const evt = eventAt(session, seq);
    if (!evt) continue;
    const type = String(evt.type ?? '');
    const message = eventMessageOf(evt);
    const derived = derivedMessageOf(session, evt) ?? message;
    const l2 = turnFoldRangeOf(session, seq, turnBySeq);
    // 折叠摘要消息的 durable 归因：用 sourceEventSeqs 反查原 turn 区间。重启后 op-fold 的内存留痕为空，
    // 若只按「append 时的当前轮」归因，会把旧摘要算到新轮上（真实日志实测：seq 7627 属于 turn 29、append 于 turn 33）。
    const srcSeqs = Array.isArray(evt.sourceEventSeqs) ? evt.sourceEventSeqs
      : (Array.isArray(evt?.data?.sourceEventSeqs) ? evt.data.sourceEventSeqs : null);
    let srcAttr = null;
    if (srcSeqs && srcSeqs.length > 0) {
      const ts2 = srcSeqs.map((s) => turnBySeq.get(s)).filter((v) => Number.isInteger(v));
      if (ts2.length > 0) srcAttr = { from: Math.min(...ts2), to: Math.max(...ts2) };
    }
    const selfTurn = Number.isInteger(turnBySeq.get(seq)) ? { from: turnBySeq.get(seq), to: turnBySeq.get(seq) } : null;
    const attr = l2 ?? srcAttr ?? opFold.get(seq) ?? selfTurn;
    const text = message ? messageTextOf(message, { includeReasoning }) : '';
    const tokens = derived ? estimateMessageTokens(derived) : estimateTextTokens(text !== '' ? text.length : JSON.stringify(evt.data ?? {}).length);
    const kind = message ? sourceKindOf(message) : '';
    const isFoldSummary = kind === FOLD_SOURCE_KIND;
    const isL2Summary = Boolean(l2);
    // 钉住节点（永不进 L2 材料/替换区间，且断开 run）：
    //   ① 非对话事件（system/developer/compaction 事件…）；
    //   ② 注入型 user/message（time-context / runtime-context / instruction-hint / ca-v7 / 宿主压缩摘要…）。
    //   只有真实用户消息（kind='user'）与 ca-op-slim 自己的摘要算「会话内容」。
    const injected = type === 'user/message' && kind !== 'user' && kind !== FOLD_SOURCE_KIND && !isL2Summary;
    const pinned = injected || (type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result');
    const node = { seq, type, kind, isFoldSummary, isL2Summary, pinned, text, tokens };
    const sameRange = current && attr && current.turnFrom === attr.from && current.turnTo === attr.to;
    const mergeable = sameRange && (current.pinned === true ? pinned === true : pinned !== true);
    if (mergeable) {
      current.nodes.push(node);
      current.seqs.push(seq);
      current.endSeq = seq;
      current.tokens += tokens;
      current.hasToolResult = current.hasToolResult || type === 'tool/result';
      current.isL2Summary = current.isL2Summary || node.isL2Summary;
      continue;
    }
    current = {
      turn: attr ? attr.from : null,
      turnFrom: attr ? attr.from : null,
      turnTo: attr ? attr.to : null,
      startSeq: seq,
      endSeq: seq,
      seqs: [seq],
      nodes: [node],
      tokens,
      hasToolResult: type === 'tool/result',
      unknownTurn: !attr,
      isL2Summary: node.isL2Summary,
      pinned,
    };
    out.push(current);
  }
  return out;
}

/**
 * 残差材料（phase→turn 的补集）：段内既不在 op 覆盖范围内、也不是派生摘要、也不是钉住注入的节点。
 * 用途：turn 摘要的 phase 材料之外，必须把 phase 覆盖不到的内容（真实 user 消息、op 外的助手正文、
 * 宿主裁剪替换消息等）一并带上，否则 L2 会漏掉这部分 ctx。
 */
export function turnResidualText(entry, coveredSeqs, opts = {}) {
  const covered = coveredSeqs instanceof Set ? coveredSeqs : new Set();
  const skipPinned = opts.skipPinned !== false;
  const lines = [];
  for (const n of Array.isArray(entry?.nodes) ? entry.nodes : []) {
    if (!n || typeof n.text !== 'string' || n.text === '') continue;
    if (covered.has(n.seq)) continue;
    if (n.isFoldSummary || n.isL2Summary) continue;                      // 已由 op/phase 摘要代表
    if (skipPinned && (n.type === 'system/message' || n.type === 'developer/message')) continue;
    const label = n.type === 'assistant/message' ? '助手' : (n.type === 'tool/result' ? '工具结果' : '用户');
    lines.push('【' + label + '】' + n.text);
  }
  return lines.join('\n\n');
}

/** 段内全部文本（含既有摘要），作为 4B 输入/确定性兜底材料 */
export function turnMaterialText(entry, opts = {}) {
  void opts;
  const lines = [];
  for (const n of Array.isArray(entry?.nodes) ? entry.nodes : []) {
    if (!n || typeof n.text !== 'string' || n.text === '') continue;
    const label = n.isL2Summary ? '既有轮摘要' : (n.isFoldSummary ? '既有操作摘要' : (n.type === 'tool/result' ? '工具结果' : (n.type === 'assistant/message' ? '助手' : '用户')));
    lines.push('【' + label + '】' + n.text);
  }
  return lines.join('\n\n');
}

/** 段内真实用户消息（逐字；排除派生摘要消息） */
export function userDirectivesOf(entry) {
  const out = [];
  for (const n of Array.isArray(entry?.nodes) ? entry.nodes : []) {
    if (!n || n.type !== 'user/message' || n.kind !== 'user') continue;
    const t = String(n.text ?? '').trim();
    if (t !== '') out.push(t);
  }
  return out;
}

/** 该轮最终助手答复（最后一个 assistant/message 正文；完整保留，不截断）。 */
export function assistantAnswerOf(entry) {
  let out = '';
  for (const n of Array.isArray(entry?.nodes) ? entry.nodes : []) {
    if (!n || n.type !== 'assistant/message') continue;
    const t = String(n.text ?? '').trim();
    if (t !== '') out = t;
  }
  return out;
}

// ─── 计划：eligible 前缀 + 尾部保护 ──────────────────────────────────────────

/**
 * L2 折叠计划（纯函数；只读 surface/turn 段，不读 4B、不写会话）。
 *
 * @param {object} session dsh Session
 * @param {{
 *   currentTurn?: number|null, keepLastTurns?: number, keepTokens?: number,
 *   watermarkTokens?: number, ratio?: number, materialWatermarkTokens?: number,
 *   maxTurnMaterialTokens?: number, minSavingTokens?: number,
 *   isReady?: (entry:object)=>boolean, turns?: Array<object>, foldStates?: Array<object>,
 * }} [opts]
 *   watermarkTokens = L1 的 foldWatermarkTokens；ratio = l2MaterialWatermarkRatio；
 *   有效阈值 = materialWatermarkTokens（显式）?? round(watermarkTokens × ratio)。
 *   maxTurnMaterialTokens > 0 时，材料超限**不再跳过**（生成侧分块；折不折由折叠侧 savingTokens 决定），
 *   仅在返回值 `oversize` 里记录，供 diag 观测。
 *   isReady(entry) 由编排层注入（查 turn 摘要缓存）；返回 false 即切断前缀。
 * @returns {{turns:Array<object>, candidates:Array<object>, eligible:Array<object>, carry:Array<object>,
 *   protectedTurns:Array<object>, prefix:Array<object>, materialTokens:number, readyTokens:number,
 *   actionableTokens:number, threshold:number,
 *   watermarkTokens:number, ratio:number, keepLastTurns:number, keepTokens:number, triggered:boolean,
 *   skipped:Array<{turn:number|null, reason:string}>, startSeq:number|null, endSeq:number|null, seqs:number[]}}
 */
/**
 * 默认轮资格门（**未注入 turnGate 时的保守回退**）：轮内仍有原始 tool/result ⇒ 不合格。
 * 生产由编排层注入 makeL2TurnGate（判据 = foldFrontier > turnFrom，见 SPEC-L1L2 §0 / STATUS-2026-10-15）；
 * 本函数只保证离线脚本/单测在没注入时的老语义（等 L1 折尽），不是生产判据。
 * 注入方可用 opts.turnGate 替换；返回 {ok:false, reason, stop?}。
 */
export function defaultTurnGate(t) {
  return t && t.hasToolResult ? { ok: false, reason: 'raw-tool-result' } : { ok: true };
}

export function planTurnFold(session, opts = {}) {
  const turns = Array.isArray(opts.turns) ? opts.turns : buildSurfaceTurns(session, { foldStates: opts.foldStates, includeReasoning: opts.includeReasoning });
  const currentTurn = Number.isInteger(opts.currentTurn) ? opts.currentTurn : null;
  const keepLastTurns = Number.isInteger(opts.keepLastTurns) && opts.keepLastTurns >= 0 ? opts.keepLastTurns : DEFAULT_TURN_KEEP_LAST_TURNS;
  const keepTokens = Number.isFinite(opts.keepTokens) && opts.keepTokens > 0 ? Math.floor(opts.keepTokens) : 0;
  const watermarkTokens = Number.isFinite(opts.watermarkTokens) && opts.watermarkTokens > 0 ? Math.floor(opts.watermarkTokens) : 0;
  const ratio = Number.isFinite(opts.ratio) && opts.ratio > 0 ? opts.ratio : 1;
  const maxTurnMaterialTokens = Number.isFinite(opts.maxTurnMaterialTokens) && opts.maxTurnMaterialTokens > 0
    ? Math.floor(opts.maxTurnMaterialTokens) : 0;
  // 材料口径注入（§5-5）：返回该轮**实际交给 4B 的材料** token 数；返回 null/undefined ⇒ 回退 t.tokens。
  const materialTokensOf = typeof opts.materialTokensOf === 'function' ? opts.materialTokensOf : null;
  const threshold = Number.isFinite(opts.materialWatermarkTokens) && opts.materialWatermarkTokens > 0
    ? Math.floor(opts.materialWatermarkTokens)
    : Math.max(0, Math.round(watermarkTokens * ratio));

  // ① 切 run：钉住节点（system/developer 注入等）与不合格轮都会断开 run；run 内必须连续。
  //    瞬时原因（未折尽/摘要未就绪）→ flush 后**停止扫描**（等下一 pre-step，宁可少折不要跳折）；
  //    永久原因（单轮超限）→ flush 后**继续**（跳过该轮，后面的 run 仍可折）。
  const gate = typeof opts.turnGate === 'function' ? opts.turnGate : defaultTurnGate;
  const skipped = [];
  const oversize = [];
  const candidates = [];
  const runs = [];
  const readySet = new Set();
  const pendingTurns = [];
  let run = [];
  const flush = () => { if (run.length > 0) { runs.push(run); run = []; } };
  for (const t of turns) {
    if (!t) continue;
    if (t.pinned) { flush(); continue; }
    if (t.unknownTurn || !Number.isInteger(t.turnFrom)) {
      flush();
      skipped.push({ turn: null, reason: 'unknown-turn' });
      break;
    }
    if (currentTurn !== null && t.turnFrom >= currentTurn) {
      flush();
      skipped.push({ turn: t.turnFrom, reason: 'current-turn' });
      break;
    }
    candidates.push(t);
    const verdict = gate(t);
    if (verdict && verdict.ok === false) {
      // 不合格轮：flush 后跳过（默认 raw-tool-result），但**不阻断更年轻的 run**——
      // 真实会话里最早几个已滑出轮往往仍有未折工具结果，break 会让 L2 永远不触发。
      // stop:true 表示瞬时原因（如 L1 op 还开着），停止扫描等下一 pre-step。
      flush();
      skipped.push({ turn: t.turnFrom, reason: verdict.reason ?? 'turn-gate' });
      if (verdict.stop === true) break;
      continue;
    }
    // §5-5：超限判据按**实际材料**（phase 铺开后 = phase 成品 + 未覆盖残差），而不是整轮原文 token。
    // 否则巨轮永远卡在 turn-too-large：摘要生成得出来、却永远进不了折叠（生成与消费口径分叉）。
    let effectiveTokens = t.tokens;
    if (materialTokensOf) {
      const mt = materialTokensOf(t);
      if (Number.isFinite(mt) && mt > 0) effectiveTokens = mt;
    }
    if (maxTurnMaterialTokens > 0 && effectiveTokens > maxTurnMaterialTokens) {
      // 2026-10-11（用户裁定 b）：**不再「跳过并切断前缀」**。
      // maxTurnMaterialTokens 是**生成**预算，而生成侧本就有分块（planSummaryChunks，预算同值）
      // ⇒ 大轮能分块生成；折不折交给折叠侧既有的经济门槛（savingTokens）。旧口径下大轮永不折，
      // 且会切断就绪前缀 ⇒ 该会话 L2 永久停摆（线上实测 1a65a6a0 turn 2 = 18.6k、phase 缺失）。
      // 仍记录 oversize 供 diag 观测，但**照常进入本 run**。
      oversize.push({ turn: t.turnFrom, tokens: effectiveTokens, limit: maxTurnMaterialTokens });
    }
    // 2026-10-10 解耦：就绪与否**不再截断材料计量**（否则最老那条 pending 会把 material 归零、
    // 阈值永远到不了）。这里只标记是否就绪；折叠阶段再截到「连续就绪前缀」（见 ③）。
    if (typeof opts.isReady === 'function' && opts.isReady(t) !== true) {
      pendingTurns.push(t);
    } else {
      readySet.add(t);
    }
    run.push(t);
  }
  flush();

  // ② 尾部保护只作用于**最新 run**（保护区是尾部；更老的 run 天然不受保护）。
  const keepSet = new Set();
  const lastRun = runs.length > 0 ? runs[runs.length - 1] : [];
  let used = 0;
  for (let i = lastRun.length - 1; i >= 0; i -= 1) {
    const t = lastRun[i];
    const fromEnd = lastRun.length - 1 - i;
    if (fromEnd < keepLastTurns) { keepSet.add(t); continue; }
    if (keepTokens > 0 && used + t.tokens <= keepTokens) { keepSet.add(t); used += t.tokens; continue; }
    break;
  }

  // ③ 汇总**所有 run**（最新 run 去掉保护区）→ 本次可折的全部区间；触发按总量判定。
  //    run 被未折尽的轮/注入节点断开是常态，只折第一个 run 会让阈值永远凑不满。
  const protectedTurns = lastRun.filter((t) => keepSet.has(t));
  const prefixRuns = [];
  // 触发口径（2026-10-25 用户裁定）：最后一个 L2 摘要结束之后的**全部 surface ctx**，
  // 含 L1 段、raw 段、当前轮；不按可折轮过滤。L2 是主折叠，L1 只在 L2 不能正常工作时兜底。
  let materialTokens = 0;
  let lastL2At = -1;
  for (let i = 0; i < turns.length; i += 1) if (turns[i]?.isL2Summary) lastL2At = i;
  for (let i = lastL2At + 1; i < turns.length; i += 1) {
    if (turns[i]?.pinned) continue; // 钉住注入不是可折 ctx
    materialTokens += Number.isFinite(turns[i]?.tokens) ? turns[i].tokens : 0;
  }
  let readyTokens = 0;      // 本次可落地口径：各 run 的「连续就绪前缀」
  for (let i = 0; i < runs.length; i += 1) {
    const isLast = i === runs.length - 1;
    const all = isLast ? runs[i].filter((t) => !keepSet.has(t)) : runs[i];
    if (all.length === 0) continue;
    // 连续就绪前缀：carry（已是 L2 摘要）视为就绪；遇到未就绪即截断（绝不跳折）。
    const segs = [];
    for (const t of all) {
      if (!t.isL2Summary && !readySet.has(t)) break;
      segs.push(t);
    }
    if (segs.length === 0) continue;
    const runEligible = [];
    const runCarry = [];
    let tokens = 0;
    for (const t of segs) {
      tokens += t.tokens;
      if (t.isL2Summary) runCarry.push(t); else runEligible.push(t);
    }
    readyTokens += tokens;
    prefixRuns.push({
      turns: segs,
      eligible: runEligible,
      carry: runCarry,
      materialTokens: tokens,
      turnFrom: segs[0].turnFrom,
      turnTo: segs[segs.length - 1].turnTo,
      startSeq: segs[0].startSeq,
      endSeq: segs[segs.length - 1].endSeq,
      seqs: segs.flatMap((t) => t.seqs),
    });
  }
  const prefix = prefixRuns.length > 0 ? prefixRuns[0].turns : [];
  const eligible = prefixRuns.flatMap((r) => r.eligible);
  const carry = prefixRuns.flatMap((r) => r.carry);
  // 2026-10-28 观测补全：可执行折叠量 = 连续就绪前缀里的**非 carry**轮（已排除 current-turn /
  // 尾部保护 / 未就绪断点）。与 materialTokens（全量 ctx）分开，回答「材料到线但可折量多少」。
  const actionableTokens = eligible.reduce((n, t) => n + (Number.isFinite(t?.tokens) ? t.tokens : 0), 0);

  return {
    turns,
    candidates,
    runs,
    prefixRuns,
    eligible,
    carry,
    protectedTurns,
    prefix,
    materialTokens,
    readyTokens,
    actionableTokens,
    pendingTurns,
    threshold,
    watermarkTokens,
    ratio,
    keepLastTurns,
    keepTokens,
    triggered: threshold > 0 && materialTokens >= threshold,
    skipped,
    oversize,
    startSeq: prefix.length > 0 ? prefix[0].startSeq : null,
    endSeq: prefix.length > 0 ? prefix[prefix.length - 1].endSeq : null,
    seqs: prefix.flatMap((t) => t.seqs),
  };
}

// ─── 4B：prompt / 解析 / 渲染 / 确定性兜底 ────────────────────────────────────

function normInline(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function strList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => String(x));
}

/** 组装轮摘要 prompt（用户指令不复述：编排层逐字拼装） */
export function buildTurnSummaryPrompt(entry, materialText, opts = {}) {
  void opts;
  // 2026-10-09：采用 CA 契约 v3-multi-affair-ooda（多事务 OODA）；CTX 渲染仍走 renderTurnSummary。
  return buildTurnAffairsPrompt(materialText, {
    turnFrom: Number.isInteger(entry?.turnFrom) ? entry.turnFrom : null,
    turnTo: Number.isInteger(entry?.turnTo) ? entry.turnTo : null,
  });
}

/** 解析 4B 输出 → 结构化轮摘要（严格 JSON 优先；loose=true 时自由文本也接受） */
export function parseTurnSummary(text, opts = {}) {
  // CA 契约优先（v3-multi-affair-ooda）：解析成功即返回 affairs + 旧渲染形状的映射视图。
  const affairRes = parseFctOoda(String(text ?? ''), { loose: false });
  if (affairRes.status === 'ok' && Array.isArray(affairRes.affairs) && affairRes.affairs.length > 0) {
    return { ...affairToLegacyParsed(affairRes.affairs[0]), affairs: affairRes.affairs };
  }
  const obj = extractJsonObject(String(text ?? ''));
  if (obj) {
    const hdl = normInline(obj.hdl ?? obj.goal ?? obj.title);
    const conclusion = normInline(obj.conclusion ?? obj.result ?? obj.summary);
    const points = strList(obj.points ?? obj.bullets ?? obj.keys).map(normInline).filter((s) => s !== '');
    const facts = strList(obj.facts ?? obj.fact ?? obj.evidence).map(normInline).filter((s) => s !== '');
    if (hdl !== '' || conclusion !== '' || points.length > 0 || facts.length > 0) return { hdl, conclusion, points, facts };
    return null;
  }
  if (opts.loose !== true) return null;
  const loose = normInline(text);
  return loose !== '' ? { hdl: '', conclusion: loose, points: [], facts: [] } : null;
}

/** 渲染单个 turn 的摘要块（用户指令逐字在前） */
export function renderTurnSummary(entry, summary, opts = {}) {
  const from = Number.isInteger(entry?.turnFrom) ? entry.turnFrom : (Number.isInteger(entry?.turn) ? entry.turn : '?');
  const to = Number.isInteger(entry?.turnTo) ? entry.turnTo : from;
  const lines = ['[轮摘要 turn ' + String(from) + (to !== from ? '–' + String(to) : '') + ']'];
  const directives = Array.isArray(opts.directives) ? opts.directives : userDirectivesOf(entry);
  if (directives.length > 0) {
    lines.push('用户指令（逐字）:');
    for (const d of directives) lines.push('- ' + String(d).replace(/\n/g, '\n  '));
  }
  const hdl = normInline(summary?.hdl);
  const conclusion = String(summary?.conclusion ?? '').trim();
  const points = Array.isArray(summary?.points) ? summary.points : [];
  const facts = Array.isArray(summary?.facts) ? summary.facts : [];
  if (hdl !== '') lines.push('意图: ' + hdl);
  if (conclusion !== '') lines.push('结论: ' + conclusion);
  if (points.length > 0) {
    lines.push('要点:');
    for (const p of points) lines.push('- ' + String(p).replace(/\n/g, ' '));
  }
  if (facts.length > 0) {
    lines.push('事实:');
    for (const f of facts) lines.push('- ' + String(f).replace(/\n/g, ' '));
  }
  return lines.join('\n');
}

/**
 * 轮摘要正文的**纯渲染核心**（渲染契约 v1，2026-10-10 用户裁定）。
 * 输入只来自落库记录 {turn, turnTo, directives[], affairs[]} ⇒ 同一条库记录永远渲染出**逐字节相同**的文本，
 * 因此「生成时写的」与「重启后从库里回填的」完全一致，不会因为重新渲染而漂移（前缀缓存纪律）。
 */
export function renderTurnBlockFromRecord(record) {
  const from = Number.isInteger(record?.turn) ? record.turn : '?';
  const to = Number.isInteger(record?.turnTo) ? record.turnTo : from;
  const lines = ['[轮摘要 turn ' + String(from) + (to !== from ? '–' + String(to) : '') + ']'];
  const userText = String(record?.userText ?? '').trim();
  const assistantText = String(record?.assistantText ?? '').trim();
  const directives = Array.isArray(record?.directives) ? record.directives : [];
  // 2026-10-26 用户裁定：turn 摘要必须携带完整的 user 提问 / agent 答复。
  // userText/assistantText 是原文；旧记录没有时退回 directives，保证可读。
  if (userText !== '') {
    lines.push('用户提问（完整）:');
    lines.push(userText);
  } else if (directives.length > 0) {
    lines.push('用户指令（逐字）:');
    for (const d of directives) lines.push('- ' + String(d).replace(/\n/g, '\n  '));
  }
  if (assistantText !== '') {
    lines.push('助手答复（完整）:');
    lines.push(assistantText);
  }
  const affairs = Array.isArray(record?.affairs) ? record.affairs : [];
  for (let idx = 0; idx < affairs.length; idx += 1) {
    const a = affairs[idx];
    if (!a || typeof a !== 'object') continue;
    // 与落库 Hdl 同口径（2026-10-12）：生成时用原始 affairs、重建时用库里的 Hdl，
    // 两边都过 hdlForAffair 才能保证「同一份落库记录 ⇒ 逐字节相同正文」。
    const hdl = normInline(hdlForAffair(a, idx));
    if (hdl !== '') lines.push('事务: ' + hdl);
    const ooda = a.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    for (const key of FCT_OODA_KEYS) {
      const arr = Array.isArray(ooda[key]) ? ooda[key].map((s) => String(s).replace(/\s+/g, ' ').trim()).filter((s) => s !== '') : [];
      if (arr.length === 0) continue;
      lines.push('  ' + key + ':');
      for (const s of arr) lines.push('  - ' + s);
    }
  }
  return lines.join('\n');
}

/** 渲染 L2 折叠消息（一次 replace 的正文）：头部区间 + 各 turn 块 */
export function renderTurnFoldMessage(blocks, meta = {}) {
  const from = Number.isInteger(meta.turnFrom) ? meta.turnFrom : '?';
  const to = Number.isInteger(meta.turnTo) ? meta.turnTo : from;
  const head = '[轮摘要 turn ' + String(from) + (to !== from ? '–' + String(to) : '')
    + ' · 源 seq ' + String(meta.startSeq) + '–' + String(meta.endSeq) + ']';
  const parts = [head];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    const s = String(b ?? '').trim();
    if (s !== '') parts.push(s);
  }
  return parts.join('\n\n');
}

const FACT_LINE_RE = /(?:\b[\w.@~+-]+\.(?:js|ts|mjs|cjs|json|md|ya?ml|py|sh|toml|log|txt|css|html)(?::\d+)?|\b[A-Fa-f0-9]{6,}\b|\b\d+\s*\/\s*\d+\b|\b(?:exit|code|http|err|error)[\s:=]+\d+)/i;
/** 嵌套段名行：上一层 OODA 渲染被当材料搬进来（`背景与约束: … 后续行动: …`），不是本轮事实。 */
const OODA_KEY_LINE_RE = /^(?:现象与问题|背景与约束|决策与方案|后续行动)\s*[:：]/;
/** 单条事实/要点的长度上限（逐字摘录保留标识即可；不设限时实测出现 16KB 原样搬运）。 */
const FACT_MAX_CHARS = 200;
const POINT_MAX_CHARS = 160;
const clipTo = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

/** 确定性兜底轮摘要（4B 失败/截断/解析失败时；零网络、纯函数） */
export function deterministicTurnSummary(entry, materialText, opts = {}) {
  void opts;
  const directives = userDirectivesOf(entry);
  const facts = [];
  const points = [];
  const seen = new Set();
  const push = (arr, raw) => {
    const t = String(raw ?? '').trim();
    if (t === '' || seen.has(t)) return;
    seen.add(t);
    arr.push(t);
  };
  // 末级兜底的候选（2026-10-15 告警处理）：材料里**已清洗过的散文行**，逐字搬运、不编造。
  // 只在 facts 与 points 都空时才用（见下面的 tier 判定）——那正是线上 55 条/24h `l2-degenerate` 的形态。
  const prose = [];
  for (const raw of String(materialText ?? '').split('\n')) {
    const line = raw.trim();
    if (line === '' || /^【(?:既有|工具|助手|用户)/.test(line)) continue;
    if (/^\[(?:轮|分组)摘要/.test(line)) continue;
    // 工具回显不是「可核对事实」：它只是 renderGstAffairs/messageTextOf 的占位渲染（§5-4 质量清洗）。
    // 注意判据用「行内包含」而不是「行首」：材料行常把回显嵌在中段（`- step 2 · run_code … → [tool-call …]`）。
    if (/\[tool-call\b/.test(line)) continue;
    // 嵌套段名行 = 上一层渲染被当内容搬入（实测「背景与约束: foldEnabled: true; … 后续行动: 监控 …」整段进正文）。
    if (OODA_KEY_LINE_RE.test(line)) continue;
    if (FACT_LINE_RE.test(line)) { push(facts, clipTo(line, FACT_MAX_CHARS)); continue; }
    // 结构标记行（`[操作地图]`、`(来源: …)`）与纯标点行不是内容 ⇒ 不进散文候选。
    if (/^\[(?:操作地图|分组|轮)/.test(line) || /^\(来源/.test(line)) continue;
    if (/^[\s\[\]{}",:;，。、·—\-]+$/.test(line)) continue;
    push(prose, clipTo(line, FACT_MAX_CHARS));
  }
  for (const n of Array.isArray(entry?.nodes) ? entry.nodes : []) {
    if (!n || n.type !== 'assistant/message' || n.isFoldSummary) continue;
    // 只收散文行：工具调用回显 / 代码围栏不是「助手说了什么」，进 points 会污染 OODA「决策与方案」。
    const first = String(n.text ?? '').split('\n').map((s) => s.trim())
      .find((s) => s !== '' && !/\[tool-call\b/.test(s) && !s.startsWith('```'));
    if (first !== undefined) push(points, clipTo(first, POINT_MAX_CHARS));
  }
  // 末级兜底（2026-10-15 告警处理）：facts 与 points **都空** ⇒ 该轮彻底没有 L2（线上 55 条/24h，
  // `l2-degenerate` detail `{"substance":0}`）。根因不是材料没有内容，而是判据太窄：
  //   ① 该轮 assistant/message 多数已被折叠成 phase/op 摘要（isFoldSummary）⇒ points 空；
  //   ② 材料是**摘要体散文**、不含 FACT_LINE_RE 要的标识形状（文件/hex/比值/错误码）⇒ facts 空。
  // 判据：只在两路都空时启用，逐字搬材料里已清洗的散文行（截断、去重、≤3 条）⇒ 宁可粗，不可缺；不编造字符。
  let fallbackTier = facts.length > 0 || points.length > 0 ? 'facts' : 'empty';
  let picked = facts;
  if (fallbackTier === 'empty' && prose.length > 0) {
    // 优先「非 step 叙述」的散文行（过程叙述是 P1 清洗对象，兜底不该把它带回来）；没有才退而求其次。
    const clean = prose.filter((l) => !/^[-\s]*step\s*\d+\s*[·:]/i.test(l));
    picked = (clean.length > 0 ? clean : prose).slice(0, 3);
    fallbackTier = 'prose';
  }
  const factsOut = fallbackTier === 'prose' ? picked : facts.slice(0, 6);
  // 确定性兜底也产出 CA 契约形状（affairs）→ 落库路径不因 4B 失败而缺结构。
  // hdl 必须过 cleanHdl：工具回显 / 代码围栏 / 文件名 / 纯英文标识符不是事务短名（§5-4；曾出现 `[tool-call run_code {"code": "`）。
  const hdl = cleanHdl(points[0]) || cleanHdl(factsOut[0]) || cleanHdl(directives[0]) || '事务1';
  const affair = {
    hdl,
    turns: Number.isInteger(entry?.turnFrom) ? [entry.turnFrom] : [],
    // 上限收紧（2026-10-11）：兜底产物是「搬运」而非「摘要」，20 条事实实测写出 16KB 正文。
    ooda: { '现象与问题': factsOut, '背景与约束': [], '决策与方案': points.slice(0, 4), '后续行动': [] },
  };
  return {
    hdl: '',
    conclusion: '',
    points: points.slice(0, 4),
    facts: factsOut,
    // 诊断（供入账：末级兜底占多少、为什么空）——判据本身不受影响。
    fallbackTier,
    fallbackDiag: {
      materialLines: String(materialText ?? '').split('\n').length,
      factLines: facts.length,
      proseLines: prose.length,
      points: points.length,
      assistantNodes: (Array.isArray(entry?.nodes) ? entry.nodes : []).filter((n) => n && n.type === 'assistant/message').length,
    },
    deterministic: true,
    directives,
    affairs: [affair],
  };
}

/** 事实覆盖率（口径同 Gst；先剥掉 [轮摘要 …] 头部，避免轮号/seq 被当成幻觉事实） */
export function turnFactCoverage(memberTexts, summaryText, opts = {}) {
  const body = String(summaryText ?? '').split('\n').filter((l) => !l.trimStart().startsWith('[轮摘要')).join('\n');
  return gstFactCoverage(memberTexts, body, opts);
}

/** 调本地 4B（复用 L1 的 ollama 客户端；轮摘要默认多给一点 num_predict） */
export async function summarizeTurn4B(prompt, opts = {}) {
  return summarizeOperation4B(prompt, {
    url: opts.url ?? DEFAULT_TURN_SUMMARY_URL,
    model: opts.model ?? DEFAULT_TURN_SUMMARY_MODEL,
    api: opts.api ?? 'ollama',
    timeoutMs: Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 12000,
    numPredict: Number.isInteger(opts.numPredict) && opts.numPredict > 0 ? opts.numPredict : 700,
    temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.1,
    fetch: opts.fetch,
    // 队列优先级透传（2026-10-16 gen-threw 根因）：缺头会被代理 BACKGROUND_RULES 降为 LOW。
    priority: opts.priority,
    // 上下文预算：num_ctx ÷ 并发槽（否则并发 2 时每请求真实可用 ≈16k，必撞 500）
    numCtx: opts.numCtx,
    parallel: opts.parallel,
  });
}

// ─── 轮摘要缓存（进程内；key = sessionId::turn） ─────────────────────────────

/**
 * turn 摘要缓存条目（`createTurnCache` 的 `set` 白名单形态，见下方 set 实现）。
 * @typedef {{key:string, sessionId:string, turn:number, status:string, rendered:string|null,
 *   parsed:object|null, affairs:object[]|null, materialHash:string, materialTokens:number,
 *   framedTokens:number, source:string|null, reason:string|null,
 *   progressAt:{turn:number,ops:number,nodes:number}|null, prov:object|null, updatedAt:number}} TurnCacheEntry
 */

/**
 * 创建 turn 摘要缓存。
 * @returns {{set:(sessionId:string,turn:number,patch?:object)=>string|null, get:(sessionId:string,turn:number)=>TurnCacheEntry|undefined,
 *   has:(sessionId:string,turn:number)=>boolean, list:(sessionId:string)=>TurnCacheEntry[],
 *   listAll:()=>TurnCacheEntry[], clear:()=>void, size:number}}
 */
export function createTurnCache() {
  const store = new Map();
  const set = (sessionId, turn, patch = {}) => {
    const t = Number(turn);
    if (!Number.isInteger(t)) return null;
    const key = turnKeyOf(sessionId, t);
    const prev = store.get(key) ?? null;
    const entry = {
      key,
      sessionId: String(sessionId),
      turn: t,
      status: patch.status ?? prev?.status ?? 'pending',
      rendered: patch.rendered !== undefined ? patch.rendered : (prev?.rendered ?? null),
      parsed: patch.parsed !== undefined ? patch.parsed : (prev?.parsed ?? null),
      affairs: patch.affairs !== undefined ? patch.affairs : (prev?.affairs ?? null),
      materialHash: patch.materialHash !== undefined ? patch.materialHash : (prev?.materialHash ?? ''),
      materialTokens: Number.isInteger(patch.materialTokens) ? patch.materialTokens : (prev?.materialTokens ?? 0),
      framedTokens: Number.isInteger(patch.framedTokens) ? patch.framedTokens : (prev?.framedTokens ?? 0),
      source: patch.source !== undefined ? patch.source : (prev?.source ?? null),
      // reason 语义 = 「落到当前状态的触发因」：status 变更而未显式给 reason 时必须清空，
      // 否则 deterministic 的兜底因（如 'parse'）会残留到后续 pending 条目 ⇒ 账本出现 pending/parse 错位（§5-4）。
      reason: patch.reason !== undefined ? patch.reason
        : (patch.status !== undefined && patch.status !== prev?.status ? null : (prev?.reason ?? null)),
      // 进度戳（孤儿 pending 判据用，见 l2-run.isPendingAbandoned）：**必须在此白名单里**，
      // 否则 patch 传进来会被丢掉 ⇒ 每条 pending 都「无戳」⇒ 每步都判孤儿、每步重投。
      progressAt: patch.progressAt !== undefined ? patch.progressAt : (prev?.progressAt ?? null),
      // 落库 provenance（2026-10-15 告警处理）：折库重发（applyL2 fold 段）要复用生成时的来源标记
      // （path/format/model/doneReason/quality）。**同样必须在此白名单里**——白名单外的字段会被静默丢掉，
      // 重发出来的行就变成「无来源、且把确定性兜底冒充成 v3」（实测某 session 单秒批量 48 行）。
      prov: patch.prov !== undefined ? patch.prov : (prev?.prov ?? null),
      updatedAt: Date.now(),
    };
    store.set(key, entry);
    return key;
  };
  const get = (sessionId, turn) => {
    const t = Number(turn);
    return Number.isInteger(t) ? store.get(turnKeyOf(sessionId, t)) : undefined;
  };
  return {
    set,
    get,
    has: (sessionId, turn) => get(sessionId, turn) !== undefined,
    list: (sessionId) => [...store.values()].filter((e) => e.sessionId === String(sessionId)).sort((a, b) => a.turn - b.turn),
    listAll: () => [...store.values()].sort((a, b) => a.turn - b.turn),
    clear: () => store.clear(),
    get size() { return store.size; },
  };
}

// ─── 提交前校验 + 执行 ───────────────────────────────────────────────────────

/**
 * turn 区间提交前校验（与 op-fold.validateFoldRegion 同构，但**不要求**首块含 tool-call / 尾块纯 tool-result）。
 * 断言：区间节点全在当前 surface、fold.seqs 覆盖整个区间、区间内派生消息连续、替换后不引入新的配对违规。
 * @returns {{ok:boolean, reason?:string, rangeSeqs?:number[], messageStart?:number, messageEnd?:number}}
 */
export function validateTurnRegion(session, fold) {
  try {
    const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null;
    if (!nodes) return { ok: false, reason: 'no-surface' };
    const startIdx = nodes.indexOf(fold.startSeq);
    const endIdx = nodes.indexOf(fold.endSeq);
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return { ok: false, reason: 'range-not-in-surface' };
    const rangeSeqs = nodes.slice(startIdx, endIdx + 1);
    const expected = new Set(fold.seqs);
    for (const seq of expected) if (!rangeSeqs.includes(seq)) return { ok: false, reason: 'range-mismatch' };
    for (const seq of rangeSeqs) {
      if (expected.has(seq)) continue;
      const evt = eventAt(session, seq);
      const derived = evt ? derivedMessageOf(session, evt) : null;
      if (derived) return { ok: false, reason: 'foreign-node', rangeSeqs, foreignSeq: seq, foreignType: evt?.type ?? 'unknown' };
    }
    const msgs = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
    const idxByMessage = new Map();
    for (let i = 0; i < msgs.length; i += 1) idxByMessage.set(msgs[i], i);
    const idxs = [];
    for (const seq of fold.seqs) {
      const evt = eventAt(session, seq);
      if (!evt) return { ok: false, reason: 'seq-missing' };
      const derived = derivedMessageOf(session, evt);
      const idx = derived ? idxByMessage.get(derived) : undefined;
      if (typeof idx !== 'number') return { ok: false, reason: 'message-missing' };
      idxs.push(idx);
    }
    idxs.sort((a, b) => a - b);
    const messageStart = idxs[0];
    const messageEnd = idxs[idxs.length - 1];
    if (messageEnd - messageStart + 1 !== idxs.length) return { ok: false, reason: 'messages-not-contiguous' };
    const probe = [...msgs.slice(0, messageStart), buildSummaryMessage(fold.text), ...msgs.slice(messageEnd + 1)];
    if (introducesNewViolation(pairingViolationIds(msgs), pairingViolationIds(probe))) {
      return { ok: false, reason: 'pairing-invalid' };
    }
    return { ok: true, rangeSeqs, messageStart, messageEnd };
  } catch (error) {
    return { ok: false, reason: 'validate: ' + (error instanceof Error ? error.message : String(error)) };
  }
}

function introducesNewViolation(before, after) {
  for (const id of after.orphanCalls) if (!before.orphanCalls.has(id)) return true;
  for (const id of after.unownedResults) if (!before.unownedResults.has(id)) return true;
  return false;
}

/**
 * 执行 L2 折叠：一次 surface replace 遮蔽整段旧 turn。
 * 幂等：区间已被遮 → validateTurnRegion 返回 range-not-in-surface（调用方无需去重集合）。
 * @param {object} session
 * @param {{startSeq:number,endSeq:number,seqs:number[],text:string,turnFrom:number,turnTo:number,
 *   materialTokens?:number,framedTokens?:number, path?:string|null,
 *   n1Obs?:number|null, n1Censored?:boolean}} fold
 *   path：区域 arm 标记（arm-a/arm-c/…）；n1Obs/n1Censored：L1 落地 step 到本次 replace 的差（P0-1 §8.1）
 * @param {{dryRun?:boolean, log?:{warn?:Function,info?:Function}, sessionStep?:number}} [opts]
 * @returns {{applied:number, failed:number, dryRun:boolean,
 *   entry:{status:string, reason?:string, appendedSeq?:number, shadowedTokens?:number, framedTokens?:number,
 *     rangeSeqs?:number[], foreignSeq?:number, foreignType?:string,
 *     region?:{regionKey?:string|null, layer?:string, path?:string|null, a1?:number|null,
 *       l2Outcome?:string|null, n1Obs?:number|null, n1Censored?:boolean, sessionStep?:number|null}}}}
 */
export function executeTurnFold(session, fold, opts = {}) {
  const dryRun = opts.dryRun === true;
  const log = opts.log ?? null;
  if (!fold || !Number.isInteger(fold.startSeq) || !Number.isInteger(fold.endSeq)) {
    return { applied: 0, failed: 1, dryRun, entry: { status: 'failed', reason: 'bad-fold' } };
  }
  const validation = validateTurnRegion(session, fold);
  if (!validation.ok) {
    return { applied: 0, failed: 1, dryRun, entry: { status: 'failed', reason: validation.reason, ...(validation.foreignSeq !== undefined ? { foreignSeq: validation.foreignSeq, foreignType: validation.foreignType } : {}) } };
  }
  // 防御：区间里只有旧的 L2 摘要、没有任何新内容 ⇒ 这是重折而不是增量折叠。
  // 正常路径由 buildSurfaceTurns 的 durable carry 拦住；这里兜住“标记解析失败”的残余情况。
  const onlyL2 = validation.rangeSeqs.length > 0
    && validation.rangeSeqs.every((seq) => isL2FoldEvent(eventAt(session, seq)));
  if (onlyL2) {
    return { applied: 0, failed: 1, dryRun, entry: { status: 'failed', reason: 'only-l2-summary' } };
  }
  if (dryRun) {
    return { applied: 0, failed: 0, dryRun, entry: { status: 'dry-run', rangeSeqs: validation.rangeSeqs } };
  }
  try {
    const source = { fold: L2_FOLD_SOURCE };
    if (Number.isInteger(fold.turnFrom)) source.turnFrom = fold.turnFrom;
    if (Number.isInteger(fold.turnTo)) source.turnTo = fold.turnTo;
    const framed = Number.isInteger(fold.framedTokens) ? fold.framedTokens : estimateFoldTextTokens(fold.text);
    const appended = session.append('user/message', buildSummaryMessage(fold.text, { source }), {
      surfaceOp: { op: 'replace', startSeq: fold.startSeq, endSeq: fold.endSeq },
      sourceEventSeqs: [...validation.rangeSeqs],
    });
    // 区域观测（P0-1 §8.1）：L2 层记录 l2Outcome/path/N1_obs；A1 只属 L1 落地时刻，这里恒 null。
    const region = regionRecordOf({
      layer: 'L2',
      path: typeof fold.path === 'string' && fold.path !== '' ? fold.path : 'arm-a',
      turnFrom: fold.turnFrom,
      turnTo: fold.turnTo,
      startSeq: fold.startSeq,
      endSeq: fold.endSeq,
      r: fold.materialTokens ?? 0,
      s: framed,
      a1: null,
      l2Outcome: 'done',
      l2Rollback: null,
      n1Obs: fold.n1Obs,
      n1Censored: fold.n1Censored === true,
      sessionStep: Number.isInteger(opts?.sessionStep) ? opts.sessionStep : null,
    });
    recordTurnFoldState(session, {
      appendedSeq: appended.seq,
      turnFrom: fold.turnFrom,
      turnTo: fold.turnTo,
      startSeq: fold.startSeq,
      endSeq: fold.endSeq,
      seqs: [...validation.rangeSeqs],
      materialTokens: fold.materialTokens ?? 0,
      framedTokens: framed,
      region,
      at: Date.now(),
    });
    if (log?.info) {
      log.info('ca-op-slim L2 轮折叠落地：turn ' + String(fold.turnFrom) + '–' + String(fold.turnTo)
        + '（遮蔽 ' + String(fold.materialTokens ?? 0) + ' tokens → 摘要 '
        + String(framed) + ' tokens）');
    }
    return { applied: 1, failed: 0, dryRun, entry: { status: 'done', appendedSeq: appended.seq, shadowedTokens: fold.materialTokens ?? 0, framedTokens: framed, region } };
  } catch (error) {
    const reason = 'append: ' + (error instanceof Error ? error.message : String(error));
    degrade('l2-fold-append', 'L2 折叠 append 失败（保留原文）：' + reason);
    return { applied: 0, failed: 1, dryRun, entry: { status: 'failed', reason } };
  }
}
