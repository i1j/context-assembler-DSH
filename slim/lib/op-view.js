/**
 * lib/op-view.js — 操作（op）块投影：会话事件流 → 操作块（含块内 tool step 元数据）。
 *
 * 这是本精简版**唯一的**状态来源（sessionProjections 纯函数 fold，无自建事件订阅）：
 *   - 每个 assistant/message = 一个 step（calib 口径）；
 *   - 操作边界按 F2∨F3∨F4(K) 判定（lib/op-split.js），operation_id 轮内从 1 递增；
 *   - tool/call 提供参数摘要，tool/result 按 callId 归到所属 step；
 *   - 操作在「后继操作开启」或「轮结束」时闭合（closed=true）。
 *
 * 状态轻量化（关键设计）：投影 state 里**只存元数据**（工具名/参数摘要/callId/结果字符数/
 * 结果 seq），**不存工具结果原文**——原文在生成摘要时按 seq 经 Session.eventAt 现读
 * （每块只读一次，见 hydrateOperation）。这样 state 恒为小对象、可 JSON 持久化，
 * 也不把长日志滞留在内存里。
 *
 * 契约（dsh 0.1.5 sessionProjections.ProjectionDefinition）：
 *   key / stateSchema / init(header, inheritedEventCount) / apply(state, event) / stateVersion；
 *   无关事件必须返回**同一 state 引用**（零下游工作）。宿主内部单元，不注册 wire（无前端负载）。
 */
import { z } from 'zod';
import { DEFAULT_MAX_OP_RESULT_CHARS, DEFAULT_MAX_OP_SIZE, firstSentence, shouldSplitOperation } from './op-split.js';
import { argsSummaryOf, flattenToolResultText, isErrorResult, toolResultCallId } from './tool-digest.js';

/** 投影键（会话内唯一） */
export const OPS_KEY = 'ca-op-slim/ops';
/** 投影 stateVersion（state 字段/语义变化时 bump，旧持久化行作废） */
export const OPS_STATE_VERSION = 1;

/** 单个 tool step 上限：reasoning 字符数（只记长度，不留文本） */
const STEP_TEXT_CAP = 4000;

/** 参数摘要 schema */
const callArgSchema = z.object({ name: z.string(), argsSummary: z.string() });

/** 一个 step（assistant/message 派生 + 其工具往返元数据） */
const stepSchema = z.object({
  stepSeq: z.number().int(),
  seq: z.number().int(),
  names: z.array(z.string()),
  callIds: z.array(z.string()),
  callArgs: z.array(callArgSchema),
  textChars: z.number().int(),
  resultSeqs: z.array(z.number().int()),
  resultChars: z.number().int(),
  errors: z.number().int(),
});

/** 一个操作块（轮内从 1 递增；closed=后继操作开启或轮结束） */
const operationSchema = z.object({
  key: z.string(),
  turn: z.number().int(),
  operationId: z.number().int(),
  closed: z.boolean(),
  seqStart: z.number().int(),
  seqEnd: z.number().int(),
  steps: z.array(stepSchema),
});

/** 投影 state schema（持久化前置校验；必须为 plain JSON） */
export const opsStateSchema = z.object({
  maxOpSize: z.number().int(),
  maxOpResultChars: z.number().int().optional(),
  turn: z.number().int().nullable(),
  openOpIndex: z.number().int().nullable(),
  stepInOp: z.number().int(),
  prevStep: z.object({ tools: z.array(z.string()), firstSentence: z.string() }),
  operations: z.array(operationSchema),
});

/** 操作块唯一键：turn:operationId */
export function operationKey(turn, operationId) {
  return String(turn) + ':' + String(operationId);
}

/**
 * 空状态。
 * @param {{maxOpSize?: number, maxOpResultChars?: number}} [opts]
 * @returns {object}
 */
export function createOpsState(opts = {}) {
  const maxOpSize = Number.isInteger(opts.maxOpSize) && opts.maxOpSize > 0 ? opts.maxOpSize : DEFAULT_MAX_OP_SIZE;
  const maxOpResultChars = Number.isInteger(opts.maxOpResultChars) && opts.maxOpResultChars >= 0
    ? opts.maxOpResultChars
    : DEFAULT_MAX_OP_RESULT_CHARS;
  return {
    maxOpSize,
    maxOpResultChars,
    turn: null,
    openOpIndex: null,
    stepInOp: 0,
    prevStep: { tools: [], firstSentence: '' },
    operations: [],
  };
}

/** 取 assistant 消息里的工具名（tool-call 块 name） */
function toolNamesOf(blocks) {
  const out = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && b.type === 'tool-call' && typeof b.name === 'string' && b.name !== '') out.push(b.name);
  }
  return out;
}

/** 取 assistant 消息里的 tool-call id */
function toolCallIdsOf(blocks) {
  const out = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && b.type === 'tool-call' && typeof b.id === 'string' && b.id !== '') out.push(b.id);
  }
  return out;
}

/** 取 assistant 消息里的 reasoning 文本（thought 语义只取 reasoning 块） */
function reasoningOf(blocks) {
  const parts = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && b.type === 'reasoning' && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
  }
  return parts.join('');
}

/** 关闭当前开放操作（返回新 state；无开放操作则原样返回） */
function closeOpenOperation(state) {
  const idx = state.openOpIndex;
  if (idx === null || idx === undefined) return state;
  const target = state.operations[idx];
  if (!target || target.closed) {
    return { ...state, openOpIndex: null, stepInOp: 0, prevStep: { tools: [], firstSentence: '' } };
  }
  const operations = [...state.operations];
  operations[idx] = { ...target, closed: true };
  return { ...state, operations, openOpIndex: null, stepInOp: 0, prevStep: { tools: [], firstSentence: '' } };
}

/** 开启新操作（operationId = 本 turn 内既有最大 +1） */
function openOperation(state, turn, seq) {
  let maxOp = 0;
  for (const op of state.operations) {
    if (op.turn === turn && op.operationId > maxOp) maxOp = op.operationId;
  }
  const operationId = maxOp + 1;
  const op = {
    key: operationKey(turn, operationId),
    turn,
    operationId,
    closed: false,
    seqStart: seq,
    seqEnd: seq,
    steps: [],
  };
  const operations = [...state.operations, op];
  return { ...state, operations, openOpIndex: operations.length - 1, stepInOp: 0, prevStep: { tools: [], firstSentence: '' } };
}

/** 用 patch 覆盖 open 操作（返回新 state） */
function patchOpenOperation(state, patch) {
  const idx = state.openOpIndex;
  if (idx === null || idx === undefined) return state;
  const operations = [...state.operations];
  operations[idx] = { ...operations[idx], ...patch };
  return { ...state, operations };
}

/** 用 patch 覆盖 open 操作内最后一个 step（返回新 state） */
function patchLastStep(state, patch) {
  const idx = state.openOpIndex;
  if (idx === null || idx === undefined) return state;
  const op = state.operations[idx];
  if (!op || op.steps.length === 0) return state;
  const steps = [...op.steps];
  const last = steps.length - 1;
  steps[last] = { ...steps[last], ...patch };
  const operations = [...state.operations];
  operations[idx] = { ...op, steps };
  return { ...state, operations };
}

/** turn/start：记录当前轮（并防御性闭合上一轮遗留的开放操作） */
function applyTurnStart(state, event) {
  const turn = Number(event?.data?.turn);
  if (!Number.isInteger(turn)) return state;
  const closed = state.openOpIndex !== null ? closeOpenOperation(state) : state;
  return { ...closed, turn };
}

/**
 * 真实 user/message：**op 的硬边界**。
 *
 * 2026-10-12 修复（线上实证）：原先轮已开时直接 return，既不闭合当前 op 也不换轮 ⇒
 * 用户消息之后的 step 继续并入同一个 op ⇒ 该 op 的区间跨了用户消息 ⇒ 折叠校验
 * `validateFoldRegion` 判 `foreign-node:user/message` 拒绝 ⇒ 块被永久拉黑
 * （近 2000 行 diag：折叠失败 100% 是 foreign-node，其中 user/message 124 次；known-failing 152 次）。
 *
 * 现在：真实用户消息一定闭合当前 op（同一 turn 内 operationId 递增，语义仍是"一个子目标一块"）；
 * 无 turn/start 的旧日志（turn === null）仍按最大轮号 +1 兜底。
 * plugin/注入消息不变（它们不是用户边界）。
 */
function applyUserMessage(state, event) {
  const kind = event?.data?.source?.kind;
  if (kind !== 'user') return state; // plugin/注入消息不改变轮结构
  const base = state.openOpIndex !== null && state.openOpIndex !== undefined ? closeOpenOperation(state) : state;
  if (base.turn !== null) return base; // 轮内用户消息：只闭合 op，不换轮（等 turn/start 或兜底逻辑）
  let maxTurn = 0;
  for (const op of base.operations) if (op.turn > maxTurn) maxTurn = op.turn;
  return { ...base, turn: maxTurn + 1 };
}

/**
 * assistant/message：一个 step。按 F2∨F3∨F4 判定是否开启新操作，
 * 并把 step 挂到（可能新建的）当前操作上。
 */
function applyAssistantMessage(state, event) {
  const blocks = event?.data?.message?.content;
  if (!Array.isArray(blocks) || blocks.length === 0) return state;
  if (state.turn === null) return state; // 轮外 assistant 消息（异常日志）不建操作
  const turn = state.turn;
  const names = toolNamesOf(blocks);
  const callIds = toolCallIdsOf(blocks);
  const reasoning = reasoningOf(blocks);
  let base = state;
  const openOp = state.openOpIndex === null ? null : state.operations[state.openOpIndex];
  if (openOp && openOp.turn !== turn) {
    base = closeOpenOperation(state);
  } else if (openOp && state.stepInOp > 0) {
    const opResultChars = openOp.steps.reduce((sum, s) => sum + (Number.isFinite(s?.resultChars) ? s.resultChars : 0), 0);
    const split = shouldSplitOperation({
      prevStep: state.prevStep,
      nextStep: { tools: names, firstSentence: firstSentence(reasoning) },
      opSteps: state.stepInOp,
      maxOpSize: state.maxOpSize,
      opResultChars,
      maxOpResultChars: state.maxOpResultChars,
    });
    if (split) base = closeOpenOperation(state);
  }
  let opened = base;
  if (opened.openOpIndex === null || opened.openOpIndex === undefined) {
    opened = openOperation(base, turn, event.seq);
  }
  const step = {
    stepSeq: Number.isInteger(event?.data?.step) ? event.data.step : 0,
    seq: Number.isInteger(event.seq) ? event.seq : 0,
    names,
    callIds,
    callArgs: [],
    textChars: reasoning.length > STEP_TEXT_CAP ? STEP_TEXT_CAP : reasoning.length,
    resultSeqs: [],
    resultChars: 0,
    errors: 0,
  };
  const withStep = patchOpenOperation(opened, { steps: [...opened.operations[opened.openOpIndex].steps, step] });
  return {
    ...withStep,
    stepInOp: withStep.stepInOp + 1,
    prevStep: { tools: names, firstSentence: firstSentence(reasoning) },
  };
}

/** tool/call：把参数摘要补到当前开放操作的最后一步（step 号匹配时；不新增 step） */
function applyToolCall(state, event) {
  const idx = state.openOpIndex;
  if (idx === null || idx === undefined) return state;
  const op = state.operations[idx];
  if (!op || op.steps.length === 0) return state;
  const stepSeq = Number.isInteger(event?.data?.step) ? event.data.step : 0;
  const last = op.steps[op.steps.length - 1];
  if (last.stepSeq !== stepSeq) return state;
  const data = event?.data ?? {};
  const name = typeof data.name === 'string' ? data.name : '';
  if (name === '') return state;
  const argsSummary = argsSummaryOf(name, data.arguments, 120);
  const callId = typeof data.callId === 'string' ? data.callId : '';
  const callArgs = [...last.callArgs, { name, argsSummary }];
  const callIds = callId !== '' && !last.callIds.includes(callId) ? [...last.callIds, callId] : last.callIds;
  return patchLastStep(state, { callArgs, callIds });
}

/** tool/result：按 callId 归到所属 step（元数据：seq/字符数/错误数） */
function applyToolResult(state, event) {
  const message = event?.data?.message;
  const callId = toolResultCallId(message);
  if (callId === '') return state;
  const text = flattenToolResultText(message);
  const isErr = isErrorResult(message) ? 1 : 0;
  for (let i = state.operations.length - 1; i >= 0; i -= 1) {
    const op = state.operations[i];
    for (let j = op.steps.length - 1; j >= 0; j -= 1) {
      const step = op.steps[j];
      if (!Array.isArray(step.callIds) || !step.callIds.includes(callId)) continue;
      const steps = [...op.steps];
      steps[j] = {
        ...step,
        resultSeqs: Number.isInteger(event.seq) ? [...step.resultSeqs, event.seq] : step.resultSeqs,
        resultChars: step.resultChars + text.length,
        errors: step.errors + isErr,
      };
      const operations = [...state.operations];
      operations[i] = { ...op, steps, seqEnd: Math.max(op.seqEnd, Number.isInteger(event.seq) ? event.seq : op.seqEnd) };
      return { ...state, operations };
    }
    // 该操作的 step 已全覆盖（继续向前找：callId 可能属于更早的操作）
  }
  return state;
}

/** turn/end：闭合当前轮操作 */
function applyTurnEnd(state) {
  const closed = state.openOpIndex !== null ? closeOpenOperation(state) : state;
  return { ...closed, turn: null };
}

/**
 * fold 纯函数 apply：前态 + 一个已提交事件 → 后态；无关事件返回同一引用。
 * @param {object} state
 * @param {{type?: string, seq?: number, data?: any}} event
 * @returns {object}
 */
export function applyOpsState(state, event) {
  switch (event?.type) {
    case 'turn/start':
      return applyTurnStart(state, event);
    case 'user/message':
      return applyUserMessage(state, event);
    case 'assistant/message':
      return applyAssistantMessage(state, event);
    case 'tool/call':
      return applyToolCall(state, event);
    case 'tool/result':
      return applyToolResult(state, event);
    case 'turn/end':
      return applyTurnEnd(state);
    default:
      return state; // step/start、step/end、assistant/chunk、compaction/* 等不参与操作结构
  }
}

/**
 * 注册用 ProjectionDefinition（宿主内部单元：无 wire）。
 * init 捕获配置 maxOpSize / maxOpResultChars（registry 以 (header, inheritedEventCount) 调用，配置须闭包注入）。
 * @param {{maxOpSize?: number, maxOpResultChars?: number}} [opts]
 * @returns {object}
 */
export function createOpsProjection(opts = {}) {
  const maxOpSize = Number.isInteger(opts.maxOpSize) && opts.maxOpSize > 0 ? opts.maxOpSize : DEFAULT_MAX_OP_SIZE;
  const maxOpResultChars = Number.isInteger(opts.maxOpResultChars) && opts.maxOpResultChars >= 0
    ? opts.maxOpResultChars
    : DEFAULT_MAX_OP_RESULT_CHARS;
  return {
    key: OPS_KEY,
    stateSchema: opsStateSchema,
    init: () => createOpsState({ maxOpSize, maxOpResultChars }),
    apply: applyOpsState,
    stateVersion: OPS_STATE_VERSION,
  };
}

// ─── 读取面（纯函数；供生成/折叠消费） ────────────────────────────────────────────

/** 操作块内是否含 tool step（无工具的纯 decide 操作无需摘要） */
export function hasToolSteps(operation) {
  return Array.isArray(operation?.steps) && operation.steps.some((s) => Array.isArray(s.callIds) && s.callIds.length > 0);
}

/**
 * 已闭合且含 tool step 的操作块（按 turn, operationId 升序）。
 * 闭合理由：操作被后继操作顶闭合（closed=true，含轮内与跨轮）或轮结束闭合——
 * 二者都由投影 fold 写入 closed 标记。
 * @param {object} state
 * @returns {Array<object>}
 */
export function closedToolOperations(state) {
  const ops = Array.isArray(state?.operations) ? state.operations : [];
  return ops
    .filter((op) => op && op.closed === true && hasToolSteps(op))
    .sort((a, b) => (a.turn - b.turn) || (a.operationId - b.operationId));
}

/** 全部含 tool step 的操作块（含未闭合；调试/观测用） */
export function toolOperations(state) {
  const ops = Array.isArray(state?.operations) ? state.operations : [];
  return ops.filter((op) => op && hasToolSteps(op));
}

/** 操作块内全部 tool-call id（保序去重） */
export function callIdsOf(operation) {
  const out = [];
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    for (const id of Array.isArray(s.callIds) ? s.callIds : []) {
      if (typeof id === 'string' && id !== '' && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** 首个含 tool-call 的 step 的 callId 集（折叠区间起点定位用） */
export function firstStepCallIdsOf(operation) {
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    if (Array.isArray(s.callIds) && s.callIds.length > 0) return [...s.callIds];
  }
  return [];
}

/** 操作块的 surface 事件 seq 集（各 step 的 assistant/message + tool/result，升序去重） */
export function blockSeqsOf(operation) {
  const set = new Set();
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    if (Number.isInteger(s?.seq)) set.add(s.seq);
    for (const seq of Array.isArray(s?.resultSeqs) ? s.resultSeqs : []) {
      if (Number.isInteger(seq)) set.add(seq);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/** 操作块内 tool 结果原文总字符数（遮蔽 token 口径；元数据，无需读原文） */
export function shadowedCharsOf(operation) {
  let total = 0;
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    total += Number.isInteger(s?.resultChars) ? s.resultChars : 0;
    total += Number.isInteger(s?.textChars) ? s.textChars : 0;
  }
  return total;
}

/**
 * 按 seq 读一个工具结果事件原文（dsh 0.1.7：Session.eventAt(seq)；回退 snapshotEvents/ownEvents/events）。
 * @param {{eventAt?: (seq:number)=>any, snapshotEvents?: ()=>ReadonlyArray<any>, ownEvents?: ()=>ReadonlyArray<any>, events?: ReadonlyArray<any>}} session
 * @param {number} seq
 * @returns {{text: string, isError: boolean}}
 */
function eventAtOf(session, seq) {
  let evt;
  try {
    if (typeof session?.eventAt === 'function') evt = session.eventAt(seq);
  } catch {
    evt = undefined;
  }
  if (evt) return evt;
  let all = null;
  try {
    if (typeof session?.snapshotEvents === 'function') all = session.snapshotEvents();
    else if (typeof session?.ownEvents === 'function') all = session.ownEvents();
  } catch {
    all = null;
  }
  if (!Array.isArray(all) && Array.isArray(session?.events)) all = session.events;
  for (const e of Array.isArray(all) ? all : []) {
    if (e && e.seq === seq) return e;
  }
  return undefined;
}

export function readResultTextAt(session, seq) {
  const evt = eventAtOf(session, seq);
  if (!evt || evt.type !== 'tool/result') return { text: '', isError: false };
  const message = evt.data?.message;
  return { text: flattenToolResultText(message), isError: isErrorResult(message) };
}

/**
 * 按 seq 读一个 assistant 消息的 reasoning 原文（think 语料的回捞口）。
 *
 * 用途（2026-10-12 用户裁定「推理才是承载 LLM 思路的主体」）：op 层只登记 reasoning 的字符数
 * （stepSchema.textChars，不留文本），需要正文时按 step.seq 回捞 —— 与 readResultTextAt 同族。
 * @param {{eventAt?: Function, snapshotEvents?: Function, ownEvents?: Function, events?: ReadonlyArray<any>}} session
 * @param {number} seq
 * @returns {string} 无 reasoning 时返回空串（空值安全）
 */
export function readReasoningTextAt(session, seq) {
  const evt = eventAtOf(session, seq);
  if (!evt || evt.type !== 'assistant/message') return '';
  return reasoningOf(evt.data?.message?.content);
}

/** 读取一条 tool/result 内图片的 note（若有），供 L1 摘要补图注。 */
function imageNoteTextAt(session, seq, noteOf) {
  if (typeof noteOf !== 'function') return '';
  const evt = eventAtOf(session, seq);
  const message = evt?.type === 'tool/result' ? evt.data?.message : null;
  if (!message) return '';
  const notes = [];
  const seen = new Set();
  const walk = (x) => {
    if (Array.isArray(x)) { for (const v of x) walk(v); return; }
    if (!x || typeof x !== 'object') return;
    if (x.type === 'image' && x.attachment) {
      const id = String(x.attachment.attachmentId || '');
      if (id !== '' && !seen.has(id)) {
        const note = noteOf(x.attachment);
        if (typeof note === 'string' && note.trim() !== '') { seen.add(id); notes.push('[image note] ' + note.trim()); }
      }
    }
    for (const v of Object.values(x)) walk(v);
  };
  walk(message.content);
  return notes.join('\n');
}

/**
 * 操作块注水：按 resultSeqs 现读工具结果原文并挂到各 step（summarizer 的输入形态）。
 * 每块只调用一次（生成摘要时）；结果是新对象，不修改投影 state。
 *
 * 零截断纪律：不再按 maxResultChars/maxTotalChars 裁剪工具结果；opts 仅为兼容旧调用方保留，
 * 传入也不生效。压缩只能由下游基于互信息的去冗余/选行逻辑完成，不能用硬截断。
 * @param {object} session dsh Session
 * @param {object} operation 操作块（投影元数据）
 * @param {{maxResultChars?:number, maxTotalChars?:number, withReasoning?:boolean, imageNoteOf?:(value:any)=>string|null}} [opts]
 *   maxResultChars/maxTotalChars 兼容旧签名、零截断下忽略；withReasoning 为 true 时每 step 附加
 *   `reasoningText`（默认 false —— 见下方注水纪律）；imageNoteOf 命中时把首轮识别 note
 *   追加到 resultText，供 L1 确定性摘要保留图片信息。
 * @returns {object} {...operation, steps: [{...step, resultText, reasoningText?}]}
 */
export function hydrateOperation(session, operation, opts = {}) {
  // 默认**不**注水 reasoning（原则，与测试颜色无关）：hydrateOperation 是所有消费者的文本单一来源，
  // 默认输出形状的变更会静默改变它们的输入。要用的调用方显式传 { withReasoning: true }。
  // 注：唯一被绊倒的是 phase 层冻结盘 gold-scorecard（守 phase 边界检测器），而 phase 层已裁定下线
  // （设计稿 §10）；该耦合的处置是它自己的问题，见 §15.3——不构成「新能力必须关闭」的理由。
  const withReasoning = opts?.withReasoning === true;
  const steps = [];
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    const parts = [];
    for (const seq of Array.isArray(s.resultSeqs) ? s.resultSeqs : []) {
      const r = readResultTextAt(session, seq);
      const noteText = imageNoteTextAt(session, seq, opts.imageNoteOf);
      if (r.text.length === 0 && noteText === '') continue;
      if (r.text.length > 0) parts.push(r.text);
      if (noteText !== '') parts.push(noteText);
    }
    // reasoningText 为新增附加字段（2026-10-12）：摘要侧用它取「自述目标」；buildOperationDigest 不消费它。
    const reasoningText = withReasoning ? readReasoningTextAt(session, s.seq) : '';
    steps.push({ ...s, resultText: parts.join('\n'), reasoningText });
  }
  return { ...operation, steps };
}
