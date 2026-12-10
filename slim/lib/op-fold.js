/**
 * lib/op-fold.js — 操作块折叠消费：把闭合操作块的 N 条 tool 消息折叠为 1 条块摘要消息。
 *
 * ## 为什么是「写 surface replace」而不是「改请求消息」
 * dsh 0.1.5 的 agent-loop 请求对象是 **Object.freeze 深冻结** 的，其契约明文写着
 * 「listeners read it, never rewrite it」——请求体内容是**会话日志的纯函数**
 * （dsh-llm call-config / GenerateOptions 注释；dsh-agent-loop 用 markAgentLoopRequest
 * 标记该对象）。因此 0.1.1 时代 ca-v7 那种「包装 ctx.llm.stream、替换 request.messages」
 * 的做法在 0.1.5 会同时破坏两条不变量：① 改写标记对象；② 让请求体不再等于日志的纯函数。
 *
 * 0.1.5 认可的扩展点是 **surface**：往日志 append 一条带替换标记的消息事件——
 *   session.append('user/message', summaryMessage, {
 *     surfaceOp: { op: 'replace', startSeq, endSeq },   // ⚠ 0.1.1 是 {start,end}，0.1.5 改名 startSeq/endSeq
 *     sourceEventSeqs: [...rangeSeqs],                  // 必须覆盖全部被遮蔽的 surface 节点
 *   })
 * 折叠后 deriveMessages() 自然不再包含原文（原文仍在日志里，日志只增不删）——这正是
 * 原版压缩 dsh-compaction-basic 的机制（commitCompactionBody），也是 ca-v7 K5-G 的本意。
 *
 * ## 纪律
 *   - 经济门槛：saving = 遮蔽 tokens − 摘要 framed tokens ≥ minSavingTokens（默认 64）；
 *   - 提交前三重校验：① 区间 seq 全在当前 surface 且连续；② 区间内无「不属于本块且会派生消息」的
 *     外来节点；③ 替换后的派生消息序列仍满足 tool 配对不变式（validateToolPairing）；
 *   - fail-open：任一校验不过 / append 抛错 → 该块保留原文，只留痕不重试。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { estimateFoldTextTokens, estimateMessageTokens, estimateTextTokens } from './token-estimate.js';
import { blockSeqsOf, callIdsOf, closedToolOperations, shadowedCharsOf, toolOperations } from './op-view.js';
import { toolResultCallId, toolResultShapeOf } from './tool-digest.js';
import { degrade } from './degrade.js';
import { regionRecordOf } from './l2-gate.js';

/** 默认经济门槛（K5G-D1：token 口径，默认 64） */
export const DEFAULT_FOLD_MIN_SAVING_TOKENS = 64;

/**
 * 摘要消息（dsh-llm createUserMessage；source=ca-op-slim snapshot 标注本插件派生内容）。
 *
 * 0.1.7 取消了共享 catch-all 的 kind:'plugin'：生产者自行 declare source kind，
 * form:'snapshot' 必须带 sections。用插件名作 kind，避免依赖已移除的 catch-all。
 * @param {string} text
 * @param {{source?: object}} [meta] 额外 source 标记（L2 用 fold/turnFrom/turnTo 做跨重启识别）
 * @returns {object}
 */
export function buildSummaryMessage(text, meta = {}) {
  const extra = meta && typeof meta.source === 'object' && meta.source !== null ? meta.source : {};
  try {
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'ca-op-slim', form: 'snapshot', sections: [], ...extra },
    });
  } catch {
    return { role: 'user', content: [{ type: 'text', text }] };
  }
}

// ─── 折叠消息来源指针（seq + 文件:行） ────────────────────────────────────────
// 目的：折叠是「有损但可回取」。原始事件仍在日志里（surface 只遮蔽派生消息），
// 所以每条折叠消息带一个指针，后续需要核对/回取时不必猜。

/** 带路径的 文件:行 引用（绝对/相对路径，Windows 盘符可选） */
const FILE_REF_RE = /(?:[A-Za-z]:)?[\\/]?(?:[\w.@~+-]+[\\/])+[\w.@~+-]+\.[A-Za-z]\w{0,7}:\d+/g;
/** 裸文件名 文件:行 引用（如 op-fold.js:41）；不会匹配 IP:端口（127.0.0.1:11435） */
const BARE_REF_RE = /\b[\w.@~+-]+\.[A-Za-z]\w{0,7}:\d+\b/g;

/**
 * 从摘要文本抽取「文件:行」引用（保序、去重、去掉尾部标点）。
 * @param {string} text
 * @param {number} [max=2] 最多返回条数
 * @returns {string[]}
 */
export function extractFileRefs(text, max = 2) {
  const s = String(text ?? '');
  const limit = Number.isInteger(max) && max >= 0 ? max : 2;
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const ref = String(raw ?? '').replace(/[)\]}>，,、。;；]+$/, '');
    if (ref === '' || seen.has(ref)) return;
    seen.add(ref);
    out.push(ref);
  };
  if (limit > 0) {
    for (const m of s.matchAll(FILE_REF_RE)) push(m[0]);
    if (out.length < limit) {
      for (const m of s.matchAll(BARE_REF_RE)) {
        if (out.length >= limit) break;
        const ref = m[0];
        // 已是某个带路径引用的后缀 → 不重复列
        if (out.some((r) => r === ref || r.endsWith('/' + ref))) continue;
        push(ref);
      }
    }
  }
  return out.slice(0, limit);
}

/**
 * 格式化折叠来源指针，例如：[源: seq 5752–5871 · lib/op-fold.js:41]。
 * 覆盖节点数少于区间跨度时补「N 节点」（稀疏 seq，避免读者误以为是连续区间）。
 * @param {{startSeq?:number, endSeq?:number, seqs?:number[], text?:string}} fold
 * @param {{maxFileRefs?:number}} [opts] maxFileRefs 默认 0：只留 seq；>0 才列「文件:行」（正文通常已有）
 * @returns {string} 无可定位信息时返回空串
 */
export function formatFoldProvenance(fold, opts = {}) {
  const seqs = Array.isArray(fold?.seqs) ? fold.seqs.filter((s) => Number.isInteger(s)) : [];
  const start = Number.isInteger(fold?.startSeq) ? fold.startSeq : (seqs.length > 0 ? seqs[0] : null);
  const end = Number.isInteger(fold?.endSeq) ? fold.endSeq : (seqs.length > 0 ? seqs[seqs.length - 1] : null);
  if (start === null && end === null) return '';
  const lo = start === null ? end : start;
  const hi = end === null ? start : end;
  const range = lo === hi ? String(lo) : String(lo) + '–' + String(hi);
  const parts = ['seq ' + range];
  const span = hi - lo + 1;
  if (seqs.length > 1 && seqs.length !== span) parts.push(String(seqs.length) + ' 节点');
  // 默认 0 = 只留 seq：文件:行 通常正文里已存在（实测 82–100% 重复），
  // 列在指针里只对「不想再正则正文」的机器读法有价值，故默认关掉。
  const refs = extractFileRefs(fold?.text, opts.maxFileRefs ?? 0);
  if (refs.length > 0) parts.push(refs.join(', '));
  return '[源: ' + parts.join(' · ') + ']';
}

/**
 * 在摘要文本末尾追加来源指针（幂等：已带 [源: 行则不重复追加）。
 * @param {string} text 摘要正文
 * @param {{startSeq?:number, endSeq?:number, seqs?:number[]}} fold
 * @param {{enabled?:boolean, maxFileRefs?:number}} [opts]
 * @returns {string}
 */
export function withFoldProvenance(text, fold, opts = {}) {
  const s = String(text ?? '');
  if (opts.enabled === false) return s;
  if (/(^|\n)\[源:/.test(s)) return s;
  const line = formatFoldProvenance({ ...(fold ?? {}), text: s }, opts);
  if (line === '') return s;
  return s.endsWith('\n') ? s + line : s + '\n' + line;
}

/** 消息内全部 tool-call id（assistant 侧） */
export function messageToolCallIds(message) {
  const out = [];
  for (const b of Array.isArray(message?.content) ? message.content : []) {
    if (b && b.type === 'tool-call' && typeof b.id === 'string' && b.id !== '') out.push(b.id);
  }
  return out;
}

/** 消息内全部 tool-result callId（tool 侧；兼容 0.1.7 flat / ≤0.1.5 nested） */
export function messageToolResultIds(message) {
  if (toolResultShapeOf(message) === null) return [];
  const id = toolResultCallId(message);
  return id === '' ? [] : [id];
}

/** 是否「纯 tool-result」消息（兼容 0.1.7 flat：role:'tool' 且不含 tool-call；旧 nested：content 全 tool-result） */
export function isToolResultOnlyMessage(message) {
  const shape = toolResultShapeOf(message);
  const content = Array.isArray(message?.content) ? message.content : [];
  if (shape === null || content.length === 0) return false;
  if (shape === 'nested') return content.every((b) => b && typeof b === 'object' && b.type === 'tool-result');
  return content.every((b) => !(b && typeof b === 'object' && b.type === 'tool-call'));
}

/**
 * 协议配对不变式校验（纯函数；对**派生消息**序列）：
 *   1. assistant 的 tool-call 之后必须紧跟（一条或多条连续的）tool-result 消息且全部应答；
 *   2. 每条 tool-result 必须有前置匹配的 tool-call（不得无主）；
 *   3. 结束时不得残留未应答的 tool-call（孤儿）。
 * @param {Array<any>} messages 派生消息序列
 * @returns {boolean}
 */
export function validateToolPairing(messages) {
  const pending = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    const callIds = messageToolCallIds(m);
    const resultIds = messageToolResultIds(m);
    if (pending.size > 0) {
      if (callIds.length > 0 || resultIds.length === 0) return false;
      for (const id of resultIds) {
        if (!pending.has(id)) return false;
        pending.delete(id);
      }
      continue;
    }
    if (resultIds.length > 0) return false;
    for (const id of callIds) pending.add(id);
  }
  return pending.size === 0;
}

import { isProtected } from './hot-content.js';

/** 操作块键（turn:operationId；与投影/缓存口径一致） */
function keyOf(op) {
  return typeof op?.key === 'string' ? op.key : String(op?.turn) + ':' + String(op?.operationId);
}

/**
 * 未折叠原文水位（token 估算，纯函数）：仍在 surface 上、尚未被摘要替换的 tool 块原文 token 之和。
 *
 * 为什么需要它：折叠是「用一次中段改写换后续每轮少付输入 token」。收益只在**上下文已经很大**时
 * 才盖得过代价（每次折叠都让该点之后的前缀缓存失效 → 尾部全价重算）。短会话频繁折叠是净亏，
 * 所以生产把折叠改成水位阀：未折叠原文 > foldWatermarkTokens 才动手。
 *
 * @param {object} state 操作块投影 state
 * @param {{skipKeys?: Set<string>, surfaceSeqs?: Set<number>}} [opts]
 *   skipKeys：已折叠块键（原文已被摘要替换，不再占 ctx）；surfaceSeqs：当前 surface 节点 seq 集
 *   （提供时只计「首节点仍在 surface 上」的块——被 compaction-pruner 替换的块看不到原文，不计）
 * @returns {number} 估算 token 数（字符启发式，与 currentTurnOverflow 同口径）
 */
export function unfoldedRawTokens(state, opts = {}) {
  const skipKeys = opts.skipKeys instanceof Set ? opts.skipKeys : null;
  const surfaceSeqs = opts.surfaceSeqs instanceof Set ? opts.surfaceSeqs : null;
  let chars = 0;
  for (const op of toolOperations(state)) {
    if (skipKeys && skipKeys.has(keyOf(op))) continue;
    const seqs = blockSeqsOf(op);
    if (seqs.length === 0) continue;
    if (surfaceSeqs && !surfaceSeqs.has(seqs[0])) continue;
    chars += shadowedCharsOf(op);
  }
  // 空集 = 0（estimateTextTokens 有 4 token 的块固定开销，会把「没有可折原文」算成 4）
  return chars === 0 ? 0 : estimateTextTokens(chars);
}


/** 事件 → 消息（与 turn-summary 同口径；仅用于识别本插件摘要块）。 */
function eventMessageOfLocal(evt) {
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

function eventAtLocal(session, seq) {
  try {
    if (typeof session?.eventAt === 'function') {
      const evt = session.eventAt(seq);
      if (evt) return evt;
    }
  } catch { /* fallthrough */ }
  let all = null;
  try {
    if (typeof session?.snapshotEvents === 'function') all = session.snapshotEvents();
    else if (typeof session?.ownEvents === 'function') all = session.ownEvents();
  } catch { all = null; }
  if (!Array.isArray(all) && Array.isArray(session?.events)) all = session.events;
  for (const e of Array.isArray(all) ? all : []) if (e && e.seq === seq) return e;
  return undefined;
}

function isSummaryNodeOf(session, seq) {
  const evt = eventAtLocal(session, seq);
  const msg = eventMessageOfLocal(evt);
  return String(msg?.source?.kind ?? '') === 'ca-op-slim';
}

/**
 * L1 后端尾段 raw 观测口径（2026-10-25；2026-10-26 起不再作触发判据，触发改用 ctx）：
 *   - 起点 = 最后一个已遮蔽块（L1 或 L2）的 surface 位置之后；
 *   - L1 块之间夹着的未遮蔽 raw 不计；
 *   - 只统计 tool 结果原文（resultChars），不把 user/agent 文本算进 raw；
 *   - 代码无法摘要的原始 op 块属于 L1 产物，其原文即摘要结果，不计 raw。
 *
 * 用 surface 位置而不是 seq 数值：replace 会把大 seq 的摘要 splice 到旧位置。
 * @param {object} state 操作块投影 state
 * @param {object} session dsh Session
 * @returns {{tailStartIndex:number, tailSeqs:Set<number>, tailRawChars:number, tailRawTokens:number}}
 */
export function tailRawOf(state, session) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  let tailStartIndex = -1;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    if (isSummaryNodeOf(session, nodes[i])) { tailStartIndex = i; break; }
  }
  const tailSeqs = new Set(nodes.slice(tailStartIndex + 1));
  let chars = 0;
  for (const op of toolOperations(state)) {
    const seqs = blockSeqsOf(op);
    if (seqs.length === 0) continue;
    if (!seqs.every((seq) => tailSeqs.has(seq))) continue;
    for (const step of Array.isArray(op.steps) ? op.steps : []) {
      // 只收工具结果原文；textChars 是 agent 的推理/正文，属于 L1，不算 raw。
      chars += Number.isInteger(step?.resultChars) ? step.resultChars : 0;
    }
  }
  const tailRawTokens = chars === 0 ? 0 : estimateTextTokens(chars);
  return { tailStartIndex, tailSeqs, tailRawChars: chars, tailRawTokens };
}

/**
 * 分层尾部保护键集（2026-10-07 用户裁定；四键全 0 = 关闭，产线默认关闭）。
 *
 * 语义（严格嵌套，从新到旧吃增量预算）：
 *   ① 最新 OP 无条件整块保留（零截断：只决定折不折，绝不切原文）；
 *   ② 最后一个 op 组内、除最新 OP 外的 op，按 lastGroupTokens 从新到旧保护；
 *   ③ 最后两个 op 组内、尚未保护的 op，按 lastTwoGroupsTokens 继续；
 *   ④ 最后一个 turn 内、尚未保护的 op，按 lastTurnTokens 继续。
 *
 * 预算只看「本来会折叠」的块（出现在 folds 里）：未过经济门槛 / 摘要未就绪的块本来就不折，
 * 保护它没有动作，也不消耗预算。与旧 keepRecentTokens 的差别：
 *   - 旧键只在 currentTurnOverflow 时生效且只覆盖当前轮；本函数在**水位阀触发时**即可生效，
 *     覆盖过去轮，正是水位阀真正要折的那批块；
 *   - 最新 OP 无条件保留；外层三档预算依次缩小（lastGroup > lastTwoGroups > lastTurn）。
 *
 * @param {object} state 操作块投影 state
 * @param {Array<{key:string}>} folds 已通过其余门的折叠候选
 * @param {{lastOpTokens?:number,lastGroupTokens?:number,lastTwoGroupsTokens?:number,lastTurnTokens?:number}} tiers 四档预算
 * @param {Array<{turn:number,opKeys:string[]}>} [opGroups] 生产同源 phase 分组（planClosedGroups 形状）
 * @returns {{enabled:boolean,keep:Set<string>,guaranteeOverflow:boolean,detail:Array<{tier:string,key:string,tokens:number}>}}
 */
export function tieredKeepKeys(state, folds, tiers, opGroups) {
  const t = tiers && typeof tiers === 'object' ? tiers : {};
  const num = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const lastOpTokens = num(t.lastOpTokens);
  const lastGroupTokens = num(t.lastGroupTokens);
  const lastTwoGroupsTokens = num(t.lastTwoGroupsTokens);
  const lastTurnTokens = num(t.lastTurnTokens);
  const enabled = lastOpTokens > 0 || lastGroupTokens > 0 || lastTwoGroupsTokens > 0 || lastTurnTokens > 0;
  if (!enabled) return { enabled: false, keep: new Set(), guaranteeOverflow: false, detail: [] };
  const foldKeys = new Set((Array.isArray(folds) ? folds : []).map((f) => f && f.key).filter((k) => typeof k === 'string'));
  const ops = toolOperations(state).filter((op) => op && op.closed === true && Number.isInteger(op.turn));
  if (ops.length === 0) return { enabled: true, keep: new Set(), guaranteeOverflow: false, detail: [] };
  ops.sort((a, b) => (a.turn - b.turn) || ((a.operationId ?? 0) - (b.operationId ?? 0)));
  const tokensOf = new Map();
  for (const op of ops) tokensOf.set(keyOf(op), estimateTextTokens(shadowedCharsOf(op)));
  const newest = ops[ops.length - 1];
  const newestKey = keyOf(newest);
  const groups = (Array.isArray(opGroups) ? opGroups : [])
    .filter((g) => g && Array.isArray(g.opKeys) && g.opKeys.length > 0)
    .map((g) => ({ turn: g.turn, opKeys: g.opKeys.slice() }));
  const gi = groups.findIndex((g) => g.opKeys.includes(newestKey));
  const lastGroup = gi >= 0
    ? groups[gi]
    : { turn: newest.turn, opKeys: ops.filter((op) => op.turn === newest.turn).map(keyOf) };
  const prevGroup = gi > 0 ? groups[gi - 1] : null;
  const lastGroupKeys = new Set(lastGroup.opKeys);
  const prevGroupKeys = new Set(prevGroup ? prevGroup.opKeys : []);
  const lastTurnKeys = new Set(ops.filter((op) => op.turn === newest.turn).map(keyOf));
  for (const k of lastGroupKeys) lastTurnKeys.delete(k);
  for (const k of prevGroupKeys) lastTurnKeys.delete(k);
  const keep = new Set([newestKey]);
  const protectedKeys = new Set([newestKey]);
  const detail = [];
  const newestTokens = tokensOf.get(newestKey) ?? 0;
  if (foldKeys.has(newestKey)) detail.push({ tier: 'last-op', key: newestKey, tokens: newestTokens });
  const guaranteeOverflow = lastOpTokens > 0 && newestTokens > lastOpTokens;
  const ordered = ops.slice().reverse();
  const consume = (budget, scopeKeys, tier) => {
    if (budget <= 0) return;
    let used = 0;
    for (const op of ordered) {
      const k = keyOf(op);
      if (!scopeKeys.has(k) || protectedKeys.has(k)) continue;
      if (!foldKeys.has(k)) continue;
      const tk = tokensOf.get(k) ?? 0;
      if (used >= budget) break;          // 预算已用尽：不再保护更旧 op
      used += tk;                          // 整块保留（不拆分）——跨过预算的那一块仍整块保
      keep.add(k);
      protectedKeys.add(k);
      detail.push({ tier, key: k, tokens: tk });
    }
  };
  consume(lastGroupTokens, lastGroupKeys, 'last-group');
  consume(lastTwoGroupsTokens, prevGroupKeys, 'last-two-groups');
  consume(lastTurnTokens, lastTurnKeys, 'last-turn');
  return { enabled: true, keep, guaranteeOverflow, detail };
}
/**
 * 折叠计划（纯函数：只读操作块投影 + 摘要缓存）。
 *
 * 逐块判定（顺序 = 语义优先级）：
 *   ① 操作已闭合、含 tool 结果且已有结果事件 seq；② 未折叠过（skipKeys）；③ 摘要 status=done 且非空；
 *   ④ 缓存新鲜度（blockSeqs 与摘要生成时的 seq 集一致）；⑤ 经济门槛；⑥ 时机门（beforeTurn：滑出轮才折叠）。
 *
 * @param {object} state 操作块投影 state
 * @param {ReturnType<import('./op-summarize.js').createSummaryCache>} cache 摘要缓存
 * @param {string} sessionId
 * @param {{minSavingTokens?: number, beforeTurn?: number, pressureOverflow?: boolean, currentTurnKeepRecentTokens?: number, tailSeqs?: Set<number>, keepTiers?: {lastOpTokens?:number,lastGroupTokens?:number,lastTwoGroupsTokens?:number,lastTurnTokens?:number}|null, opGroups?: Array<{turn:number,opKeys:string[]}>, skipKeys?: Set<string>, deadKeys?: Set<string>, hotIndex?: object, surfaceSeqs?: Set<number>, pricing?: object, provenanceEnabled?: boolean, provenanceMaxRefs?: number}} [opts]
 *   watermarkTokens（水位线 T）：未折叠原文 token 估算 > T 才允许本轮折叠（0 = 关闭）。
 *     短会话/普通轮一块都不折 → 不动对话中段 → 云端前缀缓存始终命中；只有上下文压到水位线才折一次。
 *   beforeTurn：仅折叠 turn < beforeTurn 的块（缺省 undefined = 不设时机门）
 *   tailSeqs：只允许折叠完整落在该 seq 集内的块（L2 替换后的保留段；缺省 = 不限制）
 *   pressureOverflow：后段 ctx 已压过阈值（L1 卸压阀）⇒ 允许折当前轮/保留段闭合 op；不依赖 watermark
 *   currentTurnKeepRecentTokens：全局水位线触发后，保留最近这些 token 的 op 原文不折（0 = 关闭；token 互信息兜底）
 *   skipKeys：已折叠块键集合（避免对已落地块反复计划）
 *   deadKeys：稳定失败块键集合（同一块不再每 step 重试；诊断曾见单块重试 637 次）
 *   surfaceSeqs：当前 surface 节点 seq 集（提供时剪掉已被遮蔽的块，防重启后反复计划）
 *   provenanceEnabled：折叠消息末尾追加 [源: seq …] 指针（默认 true）；provenanceMaxRefs 控制其中
 *     最多列出几条「文件:行」（默认 0 = 只留 seq；实测文件:行 与正文 82–100% 重复）。
 *     指针计入 framedTokens，参与经济门槛。
 *   pricing：定价器（**优先用平台自己的 tokenMeter**，与云端计价同口径；缺省/失败回退字符启发式）
 *     - estimateShadowedTokens(operation) → number|null：块内 surface 节点的实际定价和
 *     - estimateFramedTokens(text) → number|null：摘要消息的定价
 *     插件的定价器来自 ctx.tokenMeter.measure(session).nodes（逐 surface 节点定价）+
 *     tokenMeter.estimateMessage(摘要消息)——与 ca-v7 K5G-D1「同一 tokenMeter 定价」纪律一致。
 * @returns {{folds: Array<object>, skipped: Array<{key:string, reason:string}>, watermark: {limit:number, rawTokens:number, triggered:boolean}|null, keepTiers: object|null}}
 *   watermark：仅当 opts.watermarkTokens > 0 时非 null（限值 / 当前未折叠原文估算 / 是否已压过水位线）
 *   keepTiers：仅当 opts.keepTiers 非空且启用时非 null（分层尾部保护的计数/明细；四键全 0 时为 null）
 */
export function planOperationFolds(state, cache, sessionId, opts = {}) {
  const minSavingTokens = Number.isFinite(opts.minSavingTokens) && opts.minSavingTokens >= 0
    ? Math.floor(opts.minSavingTokens)
    : DEFAULT_FOLD_MIN_SAVING_TOKENS;
  const beforeTurn = Number.isInteger(opts.beforeTurn) ? opts.beforeTurn : null;
  const keepRecentTokens = Number.isFinite(opts.currentTurnKeepRecentTokens) && opts.currentTurnKeepRecentTokens > 0
    ? Math.floor(opts.currentTurnKeepRecentTokens)
    : 0;
  const skipKeys = opts.skipKeys instanceof Set ? opts.skipKeys : null;
  const deadKeys = opts.deadKeys instanceof Set ? opts.deadKeys : null;
  // Gst 待生成：这些块本轮先不折（等组摘要就绪后整组折）；超时由调用方转 failed 并放行逐 op。
  const deferKeys = opts.deferKeys instanceof Set ? opts.deferKeys : null;
  const surfaceSeqs = opts.surfaceSeqs instanceof Set ? opts.surfaceSeqs : null;
  const tailSeqs = opts.tailSeqs instanceof Set ? opts.tailSeqs : null;
  const hotIndex = opts.hotIndex ?? null;
  const folds = [];
  const skipped = [];
  // 水位线门（T）：未折叠原文没压过水位线 → 本轮一块都不折。短会话/普通轮完全不打断前缀缓存；
  // 只有原文累计到 T 才付一次「中段改写 + 尾部重算」的代价换后续省 token。
  const watermarkTokens = Number.isFinite(opts.watermarkTokens) && opts.watermarkTokens > 0
    ? Math.floor(opts.watermarkTokens)
    : 0;
  let watermark = null;
  if (watermarkTokens > 0) {
    const rawTokens = unfoldedRawTokens(state, { skipKeys, surfaceSeqs });
    watermark = { limit: watermarkTokens, rawTokens, triggered: rawTokens > watermarkTokens };
    if (!watermark.triggered) {
      for (const op of closedToolOperations(state)) skipped.push({ key: keyOf(op), reason: 'below-watermark' });
      return { folds: [], skipped, watermark };
    }
  }
  // 2026-10-25 用户裁定：L1 强行折叠是 L2 正常混合折叠的卸压阀。
  // 只有后段 ctx 压过阈值（pressureOverflow）或全局水位线触发才允许折当前轮；
  // 不再有「当前轮自身 raw > foldCurrentTurnOverflowTokens」这条独立触发。
  const currentTurnOverflow = opts.pressureOverflow === true || watermark?.triggered === true;
  for (const op of closedToolOperations(state)) {
    const key = keyOf(op);
    if (skipKeys && skipKeys.has(key)) { skipped.push({ key, reason: 'already-folded' }); continue; }
    if (deadKeys && deadKeys.has(key)) { skipped.push({ key, reason: 'known-failing' }); continue; }
    if (deferKeys && deferKeys.has(key)) { skipped.push({ key, reason: 'gst-pending' }); continue; }
    // 热点内容保护：该块内容被反复取用（或调用签名重复）→ 不折叠（自适应，替代「最后 N 个 op」窗口）
    if (hotIndex && isProtected(hotIndex, key, op.steps)) { skipped.push({ key, reason: 'hot-content' }); continue; }
    // L1 只处理「L1 后端之后」的尾段（2026-10-25 用户裁定）：块必须完整落在 tailSeqs 内。
    if (tailSeqs) {
      const opSeqs = blockSeqsOf(op);
      if (opSeqs.length === 0 || !opSeqs.every((seq) => tailSeqs.has(seq))) {
        skipped.push({ key, reason: 'not-in-tail' }); continue;
      }
    }
    if (beforeTurn !== null && op.turn >= beforeTurn && !currentTurnOverflow) { skipped.push({ key, reason: 'current-turn' }); continue; }
    // 块内必须有工具结果（折叠语义 = 用摘要代表工具输出；纯意图块无内容可折叠）
    const hasResults = op.steps.some((s) => Array.isArray(s.resultSeqs) && s.resultSeqs.length > 0);
    if (!hasResults) { skipped.push({ key, reason: 'no-results' }); continue; }
    const seqs = blockSeqsOf(op);
    if (seqs.length === 0) { skipped.push({ key, reason: 'no-seqs' }); continue; }
    if (surfaceSeqs) {
      if (!surfaceSeqs.has(seqs[0])) { skipped.push({ key, reason: 'not-on-surface' }); continue; }
      // 逐节点校验：真实会话里 dsh-compaction-tool-result-pruner 会替换长工具结果，
      // 被替换的块其原始 result seq 已不在 surface（原文仍在日志）——此类块**不折叠**
      // （否则遮蔽 token 口径会失真：模型看到的是裁剪版，不是原文）。
      if (seqs.some((seq) => !surfaceSeqs.has(seq))) { skipped.push({ key, reason: 'partially-shadowed' }); continue; }
    }
    const entry = cache?.get?.(sessionId, { turn: op.turn, operationId: op.operationId });
    if (!entry) { skipped.push({ key, reason: 'no-summary' }); continue; }
    if (entry.status !== 'done') { skipped.push({ key, reason: 'summary-' + String(entry.status) }); continue; }
    const summaryText = entry.summary?.rendered;
    if (typeof summaryText !== 'string' || summaryText.trim() === '') { skipped.push({ key, reason: 'empty-summary' }); continue; }
    // 来源指针：原始事件仍在日志里，折叠消息保留可回取锚点（seq 区间 + 摘要里的 文件:行）。
    // 指针计入 framedTokens → 不会把「经济上其实不省」的块误判为可折。
    const text = withFoldProvenance(summaryText, { startSeq: seqs[0], endSeq: seqs[seqs.length - 1], seqs }, {
      enabled: opts.provenanceEnabled !== false,
      maxFileRefs: opts.provenanceMaxRefs,
    });
    const callIds = callIdsOf(op);
    if (callIds.length === 0) { skipped.push({ key, reason: 'no-callids' }); continue; }
    const shadowedChars = shadowedCharsOf(op);
    // 定价：平台 tokenMeter 优先（拿不到 → 字符启发式；双侧同口径才可比）
    const meterShadowed = callPricing(opts.pricing, 'estimateShadowedTokens', op);
    const meterFramed = callPricing(opts.pricing, 'estimateFramedTokens', text);
    const shadowedTokens = Number.isFinite(meterShadowed) && meterShadowed >= 0
      ? Math.round(meterShadowed)
      : estimateTextTokens(shadowedChars);
    const framedTokens = Number.isFinite(meterFramed) && meterFramed >= 0
      ? Math.round(meterFramed)
      : estimateFoldTextTokens(text);
    const savingTokens = shadowedTokens - framedTokens;
    if (savingTokens < minSavingTokens) { skipped.push({ key, reason: 'below-threshold' }); continue; }
    folds.push({
      key,
      turn: op.turn,
      operationId: op.operationId,
      seqs,
      startSeq: seqs[0],
      endSeq: seqs[seqs.length - 1],
      callIds,
      text,
      shadowedChars,
      shadowedTokens,
      framedTokens,
      savingTokens,
      minSavingTokens,
      source: entry.summary?.source ?? 'unknown',
      pricedBy: Number.isFinite(meterShadowed) && Number.isFinite(meterFramed) ? 'meter' : 'heuristic',
    });
  }
  let plannedFolds = folds;
  let keepTiersResult = null;
  // 分层尾部保护（2026-10-07）：最新 OP 无条件整块，外层三档增量预算依次缩小。
  // 与旧 keepRecentTokens 正交：四键全 0 时本段不启用（keepTiersResult=null），旧路径行为不变。
  if (opts.keepTiers && typeof opts.keepTiers === 'object') {
    const res = tieredKeepKeys(state, folds, opts.keepTiers, opts.opGroups);
    if (res.enabled) {
      keepTiersResult = {
        enabled: true,
        guaranteeOverflow: res.guaranteeOverflow === true,
        protectedOps: res.detail.length,
        protectedTokens: res.detail.reduce((n, d) => n + (Number.isFinite(d.tokens) ? d.tokens : 0), 0),
        detail: res.detail.slice(0, 32),
      };
      const keepKeys = new Set(res.detail.map((d) => d.key));
      if (keepKeys.size > 0) {
        plannedFolds = folds.filter((f) => !keepKeys.has(f.key));
        for (const d of res.detail) skipped.push({ key: d.key, reason: 'keep-' + d.tier });
      }
    }
  }
  // 长轮兜底 + 最近 token 保护：触发当前轮折叠时，仍保留最近 keepRecentTokens 的 op 原文。
  // 顺序从最新往旧累计（含尚未闭合的当前 op）；一旦保留量达标，更旧的计划折叠照常。
  if (!keepTiersResult && currentTurnOverflow && keepRecentTokens > 0 && Number.isInteger(state?.turn)) {
    const currentOps = closedToolOperations(state).filter((op) => op.turn === state.turn);
    const plannedByKey = new Map(folds.map((f) => [f.key, f]));
    const keepRawKeys = new Set();
    let rawSuffixTokens = 0;
    for (const op of toolOperations(state)) {
      if (op.turn === state.turn && op.closed !== true) rawSuffixTokens += estimateTextTokens(shadowedCharsOf(op));
    }
    for (let i = currentOps.length - 1; i >= 0; i -= 1) {
      const op = currentOps[i];
      const key = keyOf(op);
      const rawTokens = estimateTextTokens(shadowedCharsOf(op));
      if (plannedByKey.has(key)) {
        if (rawSuffixTokens < keepRecentTokens) {
          rawSuffixTokens += rawTokens;
          keepRawKeys.add(key);
        } else {
          break;
        }
      } else {
        rawSuffixTokens += rawTokens;
      }
    }
    if (keepRawKeys.size > 0) {
      plannedFolds = folds.filter((f) => !keepRawKeys.has(f.key));
      for (const key of keepRawKeys) skipped.push({ key, reason: 'recent-window' });
    }
  }
  return { folds: plannedFolds, skipped, watermark, keepTiers: keepTiersResult };
}

/**
 * 收集**位置无关**的配对违规 id（用于「折叠不得引入新违规」判定）：
 *   - orphanCalls：声明了但从未被应答的 tool-call id；
 *   - unownedResults：没有前置 tool-call 的 tool-result id。
 * 用 id 集合而非布尔值，是为了把「日志里既有、且与本块无关的中断残留」与
 * 「本次替换引入的新违规」区分开——真实会话里中断轮会留下孤儿 tool-call
 * （2026-09-18 真实日志回放发现：devtest-workflow 项目 2 个会话有此既有特性），
 * 若用全局布尔判定，会让这类会话**整个**无法折叠（过严）。
 * @param {Array<any>} messages
 * @returns {{orphanCalls: Set<string>, unownedResults: Set<string>}}
 */
export function pairingViolationIds(messages) {
  const orphanCalls = new Set();
  const unownedResults = new Set();
  const pending = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    const calls = messageToolCallIds(m);
    const results = messageToolResultIds(m);
    if (pending.size > 0) {
      // 上一批 tool-call 未应答完就来了别的消息 → 残留的叫答视为孤儿
      if (calls.length > 0 || results.length === 0) {
        for (const id of pending) orphanCalls.add(id);
        pending.clear();
        for (const id of calls) pending.add(id);
        continue;
      }
      for (const id of results) {
        if (pending.has(id)) pending.delete(id);
        else unownedResults.add(id);
      }
      continue;
    }
    for (const id of results) unownedResults.add(id);
    for (const id of calls) pending.add(id);
  }
  for (const id of pending) orphanCalls.add(id);
  return { orphanCalls, unownedResults };
}

/** after 是否引入了 before 中不存在的违规（引入即拒绝折叠） */
function introducesNewViolation(before, after) {
  for (const id of after.orphanCalls) if (!before.orphanCalls.has(id)) return true;
  for (const id of after.unownedResults) if (!before.unownedResults.has(id)) return true;
  return false;
}

/**
 * 提交前区间校验（纯函数；只读 session）：
 *   ① fold.seqs 与 startSeq/endSeq 必须都是当前 surface 节点；
 *   ② [startSeq..endSeq] 的 surface 切片必须包含 fold.seqs 全部节点；
 *   ③ 切片里不属于本块的节点必须**不派生消息**（空内容 assistant/usage 载体等），否则视为区间被污染；
 *   ④ 该块派生消息在 deriveMessages() 中必须连续，且首尾形状正确（首=含 tool-call、尾=纯 tool-result）；
 *   ⑤ 用摘要替换该区段后**不引入新的配对违规**（既有违规不阻断——见 pairingViolationIds 说明）。
 * @param {object} session dsh Session
 * @param {object} fold planOperationFolds 条目
 * @returns {{ok: boolean, reason?: string, rangeSeqs?: number[], messageStart?: number, messageEnd?: number}}
 */
export function validateFoldRegion(session, fold) {
  try {
    const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null;
    if (!nodes) return { ok: false, reason: 'no-surface' };
    const startIdx = nodes.indexOf(fold.startSeq);
    const endIdx = nodes.indexOf(fold.endSeq);
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return { ok: false, reason: 'range-not-in-surface' };
    const rangeSeqs = nodes.slice(startIdx, endIdx + 1);
    const expected = new Set(fold.seqs);
    for (const seq of expected) {
      if (!rangeSeqs.includes(seq)) return { ok: false, reason: 'range-mismatch' };
    }
    for (const seq of rangeSeqs) {
      if (expected.has(seq)) continue;
      const evt = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
      const derived = evt && typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(evt) : null;
      // 诊断上下文一并返回（rangeSeqs/foreignSeq/foreignType）：失败也要可观测
      if (derived) return { ok: false, reason: 'foreign-node', rangeSeqs, foreignSeq: seq, foreignType: evt?.type ?? 'unknown' };
    }
    const msgs = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
    const idxByMessage = new Map();
    for (let i = 0; i < msgs.length; i += 1) idxByMessage.set(msgs[i], i);
    const idxs = [];
    for (const seq of fold.seqs) {
      const evt = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
      if (!evt) return { ok: false, reason: 'seq-missing' };
      const derived = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(evt) : null;
      const idx = derived ? idxByMessage.get(derived) : undefined;
      if (typeof idx !== 'number') return { ok: false, reason: 'message-missing' };
      idxs.push(idx);
    }
    idxs.sort((a, b) => a - b);
    const messageStart = idxs[0];
    const messageEnd = idxs[idxs.length - 1];
    if (messageEnd - messageStart + 1 !== idxs.length) return { ok: false, reason: 'messages-not-contiguous' };
    if (messageToolCallIds(msgs[messageStart]).length === 0) return { ok: false, reason: 'start-not-tool-call' };
    if (!isToolResultOnlyMessage(msgs[messageEnd])) return { ok: false, reason: 'end-not-tool-result' };
    const probe = [...msgs.slice(0, messageStart), buildSummaryMessage(fold.text), ...msgs.slice(messageEnd + 1)];
    // 区间自包含性已由前面 ①-④ 保证（区间内所有 call 的 result 都在区间内、区间内所有 result 的 call 也都在区间内），
    // 因此替换只会移除本块自己的 call/result 对；这里再做一道位置无关的净检查：不得引入新违规。
    if (introducesNewViolation(pairingViolationIds(msgs), pairingViolationIds(probe))) {
      return { ok: false, reason: 'pairing-invalid' };
    }
    return { ok: true, rangeSeqs, messageStart, messageEnd };
  } catch (error) {
    return { ok: false, reason: 'validate: ' + (error instanceof Error ? error.message : String(error)) };
  }
}

// ─── 区域观测（P0-1）：regionKey / R / S / A1 ──────────────────────────────────

/**
 * A1 口径（TECH-PLAN §8.1）：**L1 落地时刻**、rewrite 的 endSeq 位置**之后**的 surface 剩余 token 估算。
 *
 * 为什么是「之后」：一次 surface replace 会让该点之后的前缀缓存失效（尾部全价重算），
 * A1 = 尾部剩余量就是这条改写带来的即时重算面；R/S 是省下的量，两者同点采集才能算净收益。
 *
 * 采集时刻纪律：replace 会把 [startSeq..endSeq] 折成一个节点，**endSeq 之后的位置不变**，
 * 因此在 append 之前按位置切片即等价于落地时刻；必须在 L1 落地这一步算，不能在 L2 时刻补算。
 *
 * @param {object} session dsh Session
 * @param {number} endSeq 本块区间末端 seq（surface 节点）
 * @returns {number|null} 估算 token；无 surface / 找不到 endSeq / 抛错 ⇒ null（不伪造读数）
 */
export function surfaceTailTokensAfter(session, endSeq) {
  try {
    const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null;
    if (!nodes || !Number.isInteger(endSeq)) return null;
    const idx = nodes.indexOf(endSeq);
    if (idx < 0) return null;
    let tokens = 0;
    for (let i = idx + 1; i < nodes.length; i += 1) {
      const seq = nodes[i];
      const evt = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
      const derived = evt && typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(evt) : null;
      if (!derived) continue;
      const t = estimateMessageTokens(derived);
      if (Number.isFinite(t)) tokens += t;
    }
    return Math.round(tokens);
  } catch {
    return null;
  }
}

/**
 * 一条 L1 落地区域记录（diag/账本同形；纯函数）。
 * @param {object} fold planOperationFolds 条目
 * @param {number[]} rangeSeqs 实际被遮蔽的 surface seq 区间
 * @param {number|null} a1 落地时刻的尾部剩余 token（surfaceTailTokensAfter 的结果）
 * @param {number|null} [sessionStep] 落地时的 pre-step 序号（N1_obs 口径；缺省 null，不伪造）
 * @returns {object}
 */
export function foldRegionOf(fold, rangeSeqs, a1, sessionStep = null) {
  const turnFrom = Number.isInteger(fold?.turn) ? fold.turn : null;
  const seqs = Array.isArray(rangeSeqs) ? rangeSeqs.filter((s) => Number.isInteger(s)) : [];
  return regionRecordOf({
    layer: 'L1',
    path: 'arm-a',
    turnFrom,
    turnTo: turnFrom,
    startSeq: seqs.length > 0 ? seqs[0] : fold?.startSeq,
    endSeq: seqs.length > 0 ? seqs[seqs.length - 1] : fold?.endSeq,
    r: fold?.shadowedTokens,
    s: fold?.framedTokens,
    a1,
    sessionStep: Number.isInteger(sessionStep) ? sessionStep : null,
    key: typeof fold?.key === 'string' ? fold.key : null,
  });
}

/** 调定价器（缺失/抛错/返回非法 → null，交由启发式兜底；绝不让定价失败影响折叠） */
function callPricing(pricing, method, arg) {
  try {
    const fn = pricing && typeof pricing[method] === 'function' ? pricing[method] : null;
    if (!fn) return null;
    const v = fn.call(pricing, arg);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/** 折叠留痕：session 对象 → (turn:opId → 状态)（进程内观测；随会话对象回收） */
const foldStatesBySession = new Map();

/** 某会话折叠留痕（升序） */
export function getFoldStates(session) {
  const m = foldStatesBySession.get(session);
  return m ? [...m.values()].sort((a, b) => (a.turn - b.turn) || (a.operationId - b.operationId)) : [];
}

/** 测试隔离：清空某会话留痕 */
export function clearFoldStates(session) {
  foldStatesBySession.delete(session);
}

/** 记一条留痕 */
function recordFoldState(session, entry) {
  if (!session) return;
  let m = foldStatesBySession.get(session);
  if (!m) {
    m = new Map();
    foldStatesBySession.set(session, m);
  }
  const key = String(entry.turn) + ':' + String(entry.operationId);
  m.set(key, { ...(m.get(key) ?? {}), ...entry, key, updatedAt: Date.now() });
}

/**
 * 执行折叠计划：逐条做提交前三重校验 → append 一条带 surfaceOp replace 的摘要消息事件。
 *
 * 幂等：已落地的块其 surface 节点已被遮蔽 → validateFoldRegion 必然返回 range-not-in-surface，
 * 天然跳过（调用方仍可用 skipKeys 提前剪枝）。append 抛错 = 该块保留原文（fail-open）。
 *
 * @param {object} session dsh Session
 * @param {Array<object>} folds planOperationFolds 输出
 * @param {{dryRun?: boolean, log?: {warn?: Function, info?: Function}, skipKeys?: Set<string>, sessionStep?: number}} [opts]
 *   dryRun=true 只做校验与留痕，不 append（先自证再启用）
 *   sessionStep：本条 pre-step 的序号（写进区域记录，供 N1_obs；缺省不进区域字段）
 * @returns {{applied: number, failed: number, planned: number, dryRun: boolean, entries: Array<object>}}
 */
/**
 * B（2026-10-12 用户裁定）：块区间跨外来节点时的**降级拆分折叠**。
 *
 * 把块的自身 seq 按「最大连续纯段」切开——遇到外来节点（会派生消息、且不属于本块）就收束当前段。
 * **切点只能是 step 边界**：折叠区间必须「首=含 tool-call、尾=纯 tool-result」，
 * 所以不能按字节/对半随意切；这里的纯段天然满足（沿用 validateFoldRegion 复验）。
 * 每段独立校验、独立算收益；收益 ≤ 阈值 ⇒ 不折（收益为负即降级保留原文）。
 *
 * 为什么不做「拆成两个 op 各跑一次 L1」：op 身份（`{turn, operationId}`）是整数键，
 * 贯穿摘要缓存键 / 账本 ref / phase 分组 key / 折叠 key；造 sub-op 身份是大范围改动，
 * 而按纯段折叠已能拿回同一份 token 收益（摘要文本只出现一次，见执行器的选择）。
 *
 * @param {object} session
 * @param {object} fold planOperationFolds 条目
 * @returns {Array<{fold:object, rangeSeqs:number[]}>} 通过校验的纯子段（按出现顺序）
 */
export function splitFoldByForeignNodes(session, fold) {
  const out = [];
  for (const run of splitFoldRuns(session, fold)) {
    if (run.length < 2) continue;                                   // 单节点不成区间
    const cand = { ...fold, startSeq: run[0], endSeq: run[run.length - 1], seqs: run };
    const v = validateFoldRegion(session, cand);
    if (v.ok) out.push({ fold: cand, rangeSeqs: v.rangeSeqs });
  }
  return out;
}

/**
 * 只做「按外来节点切纯段」这一步（不做区间合法性校验），便于单测与复用。
 * @param {object} session
 * @param {object} fold
 * @returns {number[][]} 纯段（每段是本块自身 seq 的连续序列）
 */
export function splitFoldRuns(session, fold) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || !fold || !Number.isInteger(fold.startSeq) || !Number.isInteger(fold.endSeq)) return [];
  const startIdx = nodes.indexOf(fold.startSeq);
  const endIdx = nodes.indexOf(fold.endSeq);
  if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) return [];
  const own = new Set(Array.isArray(fold.seqs) ? fold.seqs : []);
  const runs = [];
  let cur = null;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const seq = nodes[i];
    if (own.has(seq)) { if (cur === null) cur = []; cur.push(seq); continue; }
    const evt = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
    const derived = evt && typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(evt) : null;
    if (derived && cur !== null) { runs.push(cur); cur = null; }   // 外来节点 ⇒ 收束纯段
  }
  if (cur !== null) runs.push(cur);
  return runs;
}

/** 纯段收益估算（本块遮蔽 token 按段内节点占比折算，再减去一次摘要框架成本）。 */
export function estimatePartSaving(fold, runNodeCount, totalNodeCount) {
  const shadowed = Number.isFinite(fold?.shadowedTokens) ? fold.shadowedTokens : 0;
  const framed = Number.isFinite(fold?.framedTokens) ? fold.framedTokens : 0;
  const share = Number.isInteger(totalNodeCount) && totalNodeCount > 0 && Number.isInteger(runNodeCount)
    ? runNodeCount / totalNodeCount : 1;
  return Math.round(shadowed * share) - framed;
}
export function executeOperationFolds(session, folds, opts = {}) {
  const dryRun = opts.dryRun === true;
  const log = opts.log ?? null;
  const skipKeys = opts.skipKeys instanceof Set ? opts.skipKeys : null;
  const minSavingTokens = Number.isFinite(opts.minSavingTokens) ? opts.minSavingTokens : 64;
  const entries = [];
  let applied = 0;
  let failed = 0;
  for (const fold of Array.isArray(folds) ? folds : []) {
    if (!fold || !Number.isInteger(fold.startSeq) || !Number.isInteger(fold.endSeq)) continue;
    if (skipKeys && skipKeys.has(fold.key)) {
      entries.push({ key: fold.key, status: 'skipped', reason: 'already-folded' });
      continue;
    }
    const validation = validateFoldRegion(session, fold);
    if (!validation.ok) {
      // ── B：跨外来节点的块 → 按 step 边界拆纯段，只折「收益为正的最大一段」──────────────
      // 只折一段的原因：块的摘要文本只有一份，折两段就会让同一段摘要出现两次（框架成本翻倍）。
      // 收益 ≤ 阈值（或折不动）⇒ 落到下面的 failed 路径，保留原文（收益为负即降级）。
      if (validation.reason === 'foreign-node') {
        const parts = splitFoldByForeignNodes(session, fold);
        const total = Array.isArray(fold.seqs) ? fold.seqs.length : 0;
        const best = parts
          .map((p) => ({ ...p, savingTokens: estimatePartSaving(fold, p.fold.seqs.length, total) }))
          .filter((p) => p.savingTokens >= minSavingTokens)
          .sort((a, b) => b.savingTokens - a.savingTokens)[0];
        if (best) {
          if (dryRun) {
            entries.push({ key: fold.key, status: 'dry-run-partial', rangeSeqs: best.rangeSeqs, savingTokens: best.savingTokens, foreignSeq: validation.foreignSeq });
            continue;
          }
          // A1 必须在 append 之前按位置取（replace 后 endSeq 位置已折成一个节点）
          const partialA1 = surfaceTailTokensAfter(session, best.fold.endSeq);
          try {
            const appended = session.append('user/message', buildSummaryMessage(fold.text), {
              surfaceOp: { op: 'replace', startSeq: best.fold.startSeq, endSeq: best.fold.endSeq },
              sourceEventSeqs: [...best.rangeSeqs],
            });
            applied += 1;
            const region = foldRegionOf(best.fold, best.rangeSeqs, partialA1, opts.sessionStep);
            recordFoldState(session, { ...best.fold, status: 'done', partial: true, appendedSeq: appended.seq, region });
            entries.push({ key: fold.key, status: 'done-partial', appendedSeq: appended.seq, savingTokens: best.savingTokens, foreignSeq: validation.foreignSeq, region });
            continue;
          } catch { /* 落到下面的失败路径（保留原文） */ }
        }
      }
      failed += 1;
      // 留痕带诊断字段（如 foreign-node 的外来节点 seq/type——真实环境里常见于
      // dsh-repeat-tool-reminder 在块中间注入纠正提示；这类块不折叠是**有意为之**）
      const diag = {
        ...(validation.foreignSeq !== undefined ? { foreignSeq: validation.foreignSeq } : {}),
        ...(validation.foreignType !== undefined ? { foreignType: validation.foreignType } : {}),
      };
      recordFoldState(session, { ...fold, status: 'failed', reason: validation.reason, ...diag });
      entries.push({ key: fold.key, status: 'failed', reason: validation.reason, ...diag });
      continue;
    }
    if (dryRun) {
      entries.push({ key: fold.key, status: 'dry-run', rangeSeqs: validation.rangeSeqs, savingTokens: fold.savingTokens });
      continue;
    }
    // A1（L1 落地时刻）：append 之前按位置切片（endSeq 之后 = 尾部需重算面）
    const tailA1 = surfaceTailTokensAfter(session, fold.endSeq);
    try {
      const appended = session.append('user/message', buildSummaryMessage(fold.text), {
        // ⚠ 0.1.5 字段名：startSeq/endSeq（0.1.1 为 start/end）
        surfaceOp: { op: 'replace', startSeq: fold.startSeq, endSeq: fold.endSeq },
        sourceEventSeqs: [...validation.rangeSeqs],
      });
      applied += 1;
      if (skipKeys) skipKeys.add(fold.key);
      const region = foldRegionOf(fold, validation.rangeSeqs, tailA1, opts.sessionStep);
      recordFoldState(session, { ...fold, status: 'done', appendedSeq: appended.seq, region });
      entries.push({ key: fold.key, status: 'done', appendedSeq: appended.seq, shadowedTokens: fold.shadowedTokens, framedTokens: fold.framedTokens, savingTokens: fold.savingTokens, region });
      if (log?.info) {
        log.info('ca-op-slim 折叠落地：turn ' + String(fold.turn) + ' · 操作 ' + String(fold.operationId)
          + '（遮蔽 ' + String(fold.shadowedTokens) + ' tokens → 摘要 ' + String(fold.framedTokens)
          + ' tokens，省 ' + String(fold.savingTokens) + '）');
      }
    } catch (error) {
      failed += 1;
      const reason = 'append: ' + (error instanceof Error ? error.message : String(error));
      recordFoldState(session, { ...fold, status: 'failed', reason });
      entries.push({ key: fold.key, status: 'failed', reason });
      degrade('fold-append', '折叠 append 失败（保留原文）：' + reason);   // 计划内守卫，不告警
    }
  }
  return { applied, appliedOps: applied, failed, planned: Array.isArray(folds) ? folds.length : 0, dryRun, entries };
}

/**
 * 执行遮蔽批：把同 turn、连续的多个 op 折叠合并为一次 surface replace。
 *
 * 与 executeOperationFolds 的关系：
 *   - 批校验通过 → 一次 append 合并摘要，逐 op 留痕（batch=true）；
 *   - 批校验失败（foreign-node / 不连续 / 区间失效）→ 回退逐 op 执行；
 *   - 批 append 抛错 → 同样回退逐 op，避免整批漏折。
 *
 * 注意：这里的“回退”只针对 surface 结构有效性，不针对 4B/输入超限；
 * 输入超限必须走分块 + carry，不得回退。
 * **回退是自动处理**（预检拒绝 ⇒ 从未写 surface ⇒ 状态不变）：账本行必须自带
 * sessionId/turn/detail，档位按「自动处理不亮灯」记为 record（DESIGN §28.25）。
 *
 * @param {object} session dsh Session
 * @param {Array<{turn:number, folds:Array<object>, startSeq:number, endSeq:number, seqs:number[], text:string, framedTokens?:number, savingTokens?:number}>} batches
 * @param {{dryRun?:boolean, log?:{warn?:Function,info?:Function}, skipKeys?:Set<string>, sessionId?:string, sessionStep?:number}} [opts]
 * @returns {{applied:number, failed:number, planned:number, batches:number, dryRun:boolean, entries:Array<object>}}
 */
export function executeFoldBatches(session, batches, opts = {}) {
  const dryRun = opts.dryRun === true;
  const log = opts.log ?? null;
  const skipKeys = opts.skipKeys instanceof Set ? opts.skipKeys : null;
  const entries = [];
  let applied = 0;
  let appliedOps = 0;
  let failed = 0;
  const list = Array.isArray(batches) ? batches : [];
  for (const batch of list) {
    const folds = Array.isArray(batch?.folds) ? batch.folds.filter((f) => f && Number.isInteger(f.startSeq) && Number.isInteger(f.endSeq)) : [];
    if (folds.length === 0) continue;
    if (folds.length === 1) {
      const one = executeOperationFolds(session, folds, opts);
      applied += one.applied; appliedOps += one.appliedOps ?? one.applied; failed += one.failed;
      for (const e of one.entries) entries.push({ ...e, batch: false });
      continue;
    }
    const batchFold = {
      key: 'batch:' + String(batch.turn) + ':' + folds.map((f) => f.key).join('+'),
      turn: batch.turn,
      operationId: folds[0].operationId,
      seqs: Array.isArray(batch.seqs) ? batch.seqs : folds.flatMap((f) => f.seqs ?? []),
      startSeq: batch.startSeq,
      endSeq: batch.endSeq,
      text: String(batch.text ?? ''),
      shadowedTokens: folds.reduce((n, f) => n + (Number.isFinite(f.shadowedTokens) ? f.shadowedTokens : 0), 0),
      framedTokens: Number.isFinite(batch.framedTokens) ? batch.framedTokens : folds.reduce((n, f) => n + (Number.isFinite(f.framedTokens) ? f.framedTokens : 0), 0),
      savingTokens: folds.reduce((n, f) => n + (Number.isFinite(f.savingTokens) ? f.savingTokens : 0), 0),
      batch: true,
    };
    const validation = validateFoldRegion(session, batchFold);
    if (!validation.ok) {
      // 预检拒绝（从未写过 surface）⇒ 立刻回退逐 op 重新校验；**状态不变**，属自动处理。
      // 账本必须带得动诊断：session/turn/reason/外来节点 seq+type/批成员（2026-10-17 教训：
      // 旧调用只传 message，账本行 session_id/turn/detail 全 NULL，事后无从还原现场）。
      degrade('fold-batch-validation', '批折叠校验失败（' + String(validation.reason) + '）→ 回退逐 op：turn ' + String(batch.turn), {
        sessionId: opts.sessionId,
        turn: Number.isInteger(batch.turn) ? batch.turn : undefined,
        detail: {
          reason: validation.reason,
          foreignSeq: validation.foreignSeq ?? null,
          foreignType: validation.foreignType ?? null,
          rangeSeqs: validation.rangeSeqs ?? null,
          keys: folds.map((f) => f.key),
        },
      });
      const one = executeOperationFolds(session, folds, opts);
      applied += one.applied; appliedOps += one.appliedOps ?? one.applied; failed += one.failed;
      for (const e of one.entries) entries.push({ ...e, batch: false });
      continue;
    }
    if (dryRun) {
      entries.push({ key: batchFold.key, status: 'dry-run', batch: true, rangeSeqs: validation.rangeSeqs, savingTokens: batchFold.savingTokens, keys: folds.map((f) => f.key) });
      continue;
    }
    // A1（L1 落地时刻，整批一次 replace ⇒ 批内各 op 共用同一个尾部读数）
    const batchA1 = surfaceTailTokensAfter(session, batchFold.endSeq);
    try {
      const appended = session.append('user/message', buildSummaryMessage(batchFold.text), {
        surfaceOp: { op: 'replace', startSeq: batchFold.startSeq, endSeq: batchFold.endSeq },
        sourceEventSeqs: [...validation.rangeSeqs],
      });
      applied += 1;
      appliedOps += folds.length;
      const batchRegion = foldRegionOf(batchFold, validation.rangeSeqs, batchA1, opts.sessionStep);
      for (const f of folds) {
        if (skipKeys) skipKeys.add(f.key);
        // 批内共用同一个 regionKey（一次 replace = 一个区域），R/S 按成员各自的遮蔽/成文口径
        const region = { ...foldRegionOf(f, validation.rangeSeqs, batchA1, opts.sessionStep), regionKey: batchRegion.regionKey };
        recordFoldState(session, { ...f, status: 'done', appendedSeq: appended.seq, batch: true, region });
        entries.push({ key: f.key, status: 'done', appendedSeq: appended.seq, batch: true, shadowedTokens: f.shadowedTokens, framedTokens: f.framedTokens, savingTokens: f.savingTokens, region });
      }
      if (log?.info) {
        log.info('ca-op-slim 批折叠落地：turn ' + String(batch.turn) + ' · ' + String(folds.length) + ' op（遮蔽 '
          + String(batchFold.shadowedTokens) + ' tokens → 摘要 ' + String(batchFold.framedTokens) + ' tokens，省 ' + String(batchFold.savingTokens) + '）');
      }
    } catch (error) {
      const reason = 'append-batch: ' + (error instanceof Error ? error.message : String(error));
      degrade('fold-batch-append', '批折叠 append 失败（回退逐 op）：' + reason, {
        sessionId: opts.sessionId,
        turn: Number.isInteger(batch.turn) ? batch.turn : undefined,
        detail: { reason, keys: folds.map((f) => f.key), startSeq: batchFold.startSeq, endSeq: batchFold.endSeq },
      });
      const one = executeOperationFolds(session, folds, opts);
      applied += one.applied; appliedOps += one.appliedOps ?? one.applied; failed += one.failed;
      for (const e of one.entries) entries.push({ ...e, batch: false });
    }
  }
  return { applied, appliedOps, failed, planned: list.reduce((n, b) => n + (Array.isArray(b?.folds) ? b.folds.length : 0), 0), batches: list.length, dryRun, entries };
}
