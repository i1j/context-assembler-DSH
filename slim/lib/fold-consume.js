/**
 * lib/fold-consume.js — 折叠消费率（下游后果）离线账本**纯函数**。
 *
 * 口径来源：`docs/IDENT-AXIS-DOWNSTREAM-2026-10-02.md` §2（最小可观测接口）
 *   §2.1 分母 D：会话日志里 `type='user/message' ∧ data.source.kind='ca-op-slim'
 *        ∧ data.source.form='snapshot' ∧ surfaceOp.op='replace'` 的落地折叠事件；
 *        `shadowSeqs=sourceEventSeqs`、`startSeq/endSeq=surfaceOp.startSeq/endSeq`；
 *        用 `lib/op-view.js` 的 createOpsState/applyOpsState 重放 join 出 `turn:operationId`。
 *   §2.2 分子 N：later-use（复用 `scripts/validate-op-digest-later-use.mjs` 的 token 抽取器口径，
 *        排除摘要里的 `[源: …]` 指针行）+ reflux（复用 `lib/hot-content.js` 纯函数，只对已折块计）。
 *   §2.3 账本行：`fold-consume`（逐块）/ `fold-consume-audit`（每轮 / 每会话汇总）。
 *
 * 纪律：
 *   - **零 I/O、零 LLM、零依赖新增、零运行时埋点**；全部纯函数，同输入恒等输出（断言 2）。
 *   - **只读**：不写库、不写会话日志；本模块不 import 任何 fs/net。
 *   - 不修改任何既有文件：需要的纯逻辑（later-use 抽取器、hot-content 观测器）经 import 复用；
 *     抽取器口径若未导出则**逐字复制**（见 §extractTokens 注释，含参考实现的已知怪癖）。
 *
 * 与产线的差异（必须随账本一起报告）：
 *   - `pricedBy` 恒为 `'heuristic'`：折叠落地事件只带 `surfaceOp`/`sourceEventSeqs`，**不携带** token 数，
 *     离线只能按 `lib/token-estimate.js` 字符启发式复算（产线可能用平台 tokenMeter）。
 *   - reflux 与产线 `hotHits` 的分母不同：本口径**只对已折块计**（产线在每次摘要生成时观测，见 ident §5 R3）。
 */

import { applyOpsState, blockSeqsOf, closedToolOperations, createOpsState, hydrateOperation, operationKey, shadowedCharsOf } from './op-view.js';
import { createHotIndex, observeContent, registerBlock, salientLines } from './hot-content.js';
import { flattenToolResultText } from './tool-digest.js';
import { estimateFoldTextTokens, estimateTextTokens } from './token-estimate.js';

const NL = String.fromCharCode(10);

/** pool 过小门槛（ident §2.2）：poolTokens < 3 → poolTooSmall，单列不计入 strong 分母 */
export const FOLD_CONSUME_POOL_MIN_TOKENS = 3;
/** later-use 强档阈值（ident §2.2）：laterUseRate ≥ 0.2 */
export const FOLD_CONSUME_STRONG_MIN_RATE = 0.2;
/** reflux 观测参数（与产线 hot-content 默认一致：minLines=3 / ratio=0.2 / maxLines=24 / maxBlocks=120） */
export const HOT_MIN_LINES = 3;
export const HOT_OVERLAP_RATIO = 0.2;
export const HOT_MAX_LINES = 24;
export const HOT_MAX_BLOCKS = 120;
/** 折叠事件来源标识（lib/op-fold.js:41-51） */
export const FOLD_SOURCE_KIND = 'ca-op-slim';
export const FOLD_SOURCE_FORM = 'snapshot';
/** 摘要来源标记（lib/op-summarize.js:273 / :425） */
export const DETERMINISTIC_MARKER = '(来源: 确定性摘要';

// ─── later-use token 抽取器（口径逐字复制自 scripts/validate-op-digest-later-use.mjs:174-240） ──
// 说明：**逐字复制**而非重写，保证与既有 later-use 口径完全一致（含该实现里 RE_TOKEN_PATH 的
// 字面空格怪癖：路径必须前接「字符类 + 空格」才匹配，实测大量路径不参与抽取）。任何"修正"都会
// 让本账本与历史 later-use 曲线不可比，故不做修正；差异见 docs/FOLD-CONSUME-2026-10-02.md 局限 R1。

const COMMAND_WORDS = new Set([
  'bash', 'sh', 'zsh', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno',
  'git', 'gh', 'python', 'python3', 'pip', 'pip3', 'pytest', 'vitest', 'jest', 'tsc', 'eslint', 'ruff',
  'curl', 'wget', 'grep', 'rg', 'find', 'cat', 'sed', 'awk', 'jq', 'zstd', 'tar', 'zip', 'unzip',
  'systemctl', 'journalctl', 'service', 'docker', 'podman', 'make', 'cmake', 'cargo', 'rustc',
  'go', 'java', 'javac', 'mvn', 'gradle', 'kubectl', 'helm', 'terraform', 'ansible',
  'sqlite3', 'psql', 'mysql', 'redis-cli', 'ssh', 'scp', 'rsync', 'chmod', 'chown',
  'read', 'write', 'edit', 'glob', 'grep', 'bash', 'run_code', 'apply_patch',
  'subagent', 'subagent_fork', 'workflow', 'ralph', 'todo_write', 'ask_user_question',
  'present', 'browser', 'web_search', 'openviking', 'graphify', 'mcp__graphify__query_graph',
]);

const STOP_WORDS = new Set([
  'about', 'after', 'again', 'against', 'almost', 'also', 'although', 'always', 'among', 'another',
  'because', 'before', 'being', 'below', 'between', 'both', 'cannot', 'could', 'does', 'doing',
  'during', 'each', 'either', 'else', 'enough', 'even', 'ever', 'every', 'from', 'further',
  'have', 'having', 'here', 'hers', 'herself', 'himself', 'however', 'into', 'itself', 'just',
  'like', 'made', 'make', 'many', 'might', 'more', 'most', 'much', 'must', 'myself', 'neither',
  'never', 'only', 'other', 'others', 'our', 'ours', 'ourselves', 'over', 'same', 'should',
  'since', 'some', 'such', 'than', 'that', 'their', 'theirs', 'them', 'themselves', 'then',
  'there', 'these', 'they', 'this', 'those', 'through', 'under', 'until', 'very', 'were',
  'what', 'when', 'where', 'which', 'while', 'with', 'would', 'your', 'yours', 'yourself',
  'error', 'errors', 'failed', 'failure', 'success', 'passed', 'pass', 'test', 'tests',
  'result', 'results', 'output', 'input', 'line', 'lines', 'file', 'files', 'path', 'paths',
  'code', 'command', 'commands', 'true', 'false', 'null', 'undefined', 'function', 'return',
  'value', 'values', 'data', 'name', 'names', 'type', 'types', 'object', 'objects', 'string',
  'number', 'array', 'boolean', 'created', 'updated', 'deleted', 'removed', 'added', 'using',
  'used', 'uses', 'info', 'warn', 'warning', 'debug', 'trace', 'total', 'count', 'index',
  'main', 'source', 'target', 'context', 'content', 'message', 'status', 'running', 'finished',
]);

const RE_TOKEN_WIN_PATH = /\b[A-Za-z]:\\[^\s"'<>|]+/g;
const RE_TOKEN_PATH = /(?:^|[\s"'\x60([{=,:;]) ((?:\.{1,2}\/|\/|~\/)?(?:[\w.@-]+\/)+[\w.@-]+(?:\.[A-Za-z]\w{0,7})?)/g;
const RE_TOKEN_FILE_LINE = /\b[\w./@-]+\.[A-Za-z]\w{0,7}:\d+\b/g;
const RE_TOKEN_ERROR_CODE = /\b[A-Z]{2,}[A-Z0-9_]*\d+[A-Z0-9_]*\b/g;
const RE_TOKEN_IDENT = /\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g;

/** token 归一（逐字复制） */
export function normalizeToken(value) {
  let t = String(value ?? '').trim();
  t = t.replace(/^[("'\x60[\]{<,;:=]+/, '').replace(/[)"'\x60[\]}>.,;:]+$/, '');
  return t;
}

/** 是否可用 token（逐字复制） */
export function isUsefulToken(value) {
  const t = normalizeToken(value);
  if (t.length < 3) return false;
  if (/^[\d._:-]+$/.test(t)) return false;
  const lower = t.toLowerCase();
  if (COMMAND_WORDS.has(lower)) return true;
  if (STOP_WORDS.has(lower)) return false;
  if (/^[a-z]+$/.test(t)) return false;
  if (/^[A-Z]+$/.test(t) && t.length < 6) return false;
  return true;
}

/**
 * 通用样板 token（**敏感性分析用**，不是主口径的一部分）：句首大写常用词、工具/命令名、
 * 家目录用户名与常见目录名——实测在生产折叠账本里占被引用 token 的大头
 * （run_code 命中 280/372 块 = 75.3%）。主口径（ident §2.2）**不做**这层清洗，保持与
 * scripts/validate-op-digest-later-use.mjs 可比的抽取器行为；本集合只服务 `--anchor-variants` 的
 * 「清洗后」变体，用于说明口径脆弱性（见 docs/FOLD-CONSUME-2026-10-02.md §gold 方向校准）。
 */
export const GENERIC_TOKENS = new Set([
  'the', 'and', 'for', 'not', 'are', 'was', 'were', 'has', 'have', 'had', 'is', 'of', 'to', 'in', 'on',
  'at', 'by', 'it', 'as', 'or', 'if', 'be', 'do', 'so', 'no', 'up', 'we', 'you', 'my', 'our', 'all', 'any',
  'new', 'use', 'use', 'run', 'set', 'add', 'check', 'find', 'read', 'write', 'edit', 'inspect', 'validate',
  'list', 'show', 'get', 'put', 'open', 'close', 'start', 'stop', 'test', 'build', 'lint', 'type', 'null',
  'run_code', 'bash', 'node', 'npm', 'npx', 'pnpm', 'grep', 'sed', 'awk', 'zstd', 'git', 'sqlite3', 'curl',
  'file_path', 'node_modules', 'readme', 'i1j', 'home', 'tmp', 'usr', 'bin', 'lib', 'src', 'dist', 'docs',
]);

/**
 * 从文本抽取「可核对 token」（路径 / file:line / 错误码 / 标识符 / 命令名；去通用英文词与停用词）。
 * 返回去重后的 token 列表（保序 = 首次出现顺序）。
 * @param {string} text
 * @param {{genericFilter?: boolean}} [opts] genericFilter=true 时额外剔除 GENERIC_TOKENS（敏感性分析变体）
 * @returns {string[]}
 */
export function extractTokens(text, opts = {}) {
  const source = String(text ?? '');
  const out = new Set();
  if (source === '') return [];
  const generic = opts.genericFilter === true;
  const add = (value) => {
    const t = normalizeToken(value);
    if (!isUsefulToken(t)) return;
    if (generic && GENERIC_TOKENS.has(t.toLowerCase())) return;
    out.add(t);
  };
  for (const m of source.matchAll(RE_TOKEN_WIN_PATH)) add(m[0]);
  for (const m of source.matchAll(RE_TOKEN_PATH)) add(m[1] ?? m[0]);
  for (const m of source.matchAll(RE_TOKEN_FILE_LINE)) add(m[0]);
  for (const m of source.matchAll(RE_TOKEN_ERROR_CODE)) add(m[0]);
  for (const m of source.matchAll(RE_TOKEN_IDENT)) add(m[0]);
  return [...out];
}

/**
 * 去掉摘要里的 `[源: …]` 来源指针行（ident §2.2 明确排除；实测某会话 23/23 带指针、另一会话 0/172）。
 * @param {string} text
 * @returns {string}
 */
export function stripProvenanceLines(text) {
  const lines = String(text ?? '').split(NL);
  const kept = [];
  for (const line of lines) if (!line.trim().startsWith('[源:')) kept.push(line);
  return kept.join(NL);
}

// ─── 分母：折叠落地事件 ────────────────────────────────────────────────────────

/** 取事件里的摘要正文（0.1.7 落盘形态 data.content[]；兼容 in-process/旧形态 data.message.content[]） */
function summaryTextOf(event) {
  const blocks = Array.isArray(event?.data?.content)
    ? event.data.content
    : (Array.isArray(event?.data?.message?.content) ? event.data.message.content : []);
  const parts = [];
  for (const b of blocks) if (b && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
  return parts.join(NL);
}

/**
 * 扫一个会话的事件流，抽出**分母记录**（ident §2.1）。
 * 不过滤 dry-run（dry-run 不 append，日志里天然不存在）；不静默丢弃异常形状（R4：单列计数）。
 * @param {Array<object>} events
 * @param {{session?: string}} [opts]
 * @returns {{records: Array<object>, stats: object}}
 */
export function extractFoldEvents(events, opts = {}) {
  const session = String(opts.session ?? '');
  const records = [];
  const stats = {
    events: 0,
    caOpSlim: 0,            // data.source.kind='ca-op-slim'
    snapshotForm: 0,        // + form='snapshot'
    replaceEvents: 0,       // + surfaceOp.op='replace' → 记录数
    missingSurfaceOp: 0,    // kind/form 命中但 surfaceOp 不是 replace（旧版本/其它形态）
    missingShadowSeqs: 0,   // replace 命中但 sourceEventSeqs 为空（无法重放 join）
    missingSummaryText: 0,  // replace 命中但摘要正文为空
  };
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'user/message') continue;
    stats.events += 1;
    const source = event?.data?.source;
    if (!source || source.kind !== FOLD_SOURCE_KIND) continue;
    stats.caOpSlim += 1;
    if (source.form !== FOLD_SOURCE_FORM) continue;
    stats.snapshotForm += 1;
    if (event?.surfaceOp?.op !== 'replace') { stats.missingSurfaceOp += 1; continue; }
    const shadowSeqs = (Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [])
      .filter((s) => Number.isInteger(s));
    const text = summaryTextOf(event);
    const record = {
      session,
      eventSeq: Number.isInteger(event.seq) ? event.seq : null,
      foldSeq: Number.isInteger(event.seq) ? event.seq : null,
      shadowSeqs,
      startSeq: Number.isInteger(event.surfaceOp.startSeq) ? event.surfaceOp.startSeq : null,
      endSeq: Number.isInteger(event.surfaceOp.endSeq) ? event.surfaceOp.endSeq : null,
      summaryText: text,
      summaryChars: text.length,
      shape: Array.isArray(event?.data?.content) ? 'content' : 'message.content',
      eventTime: Number.isFinite(event.time) ? event.time : null,
    };
    stats.replaceEvents += 1;
    if (shadowSeqs.length === 0) stats.missingShadowSeqs += 1;
    if (text.trim() === '') stats.missingSummaryText += 1;
    records.push(record);
  }
  return { records, stats };
}

/** 摘要表头里声明的 (turn, operationId)（交叉校验 op-view 重放 join；仅诊断用） */
const RE_HEADER_OP = /\[操作块摘要 turn (\d+) · 操作 (\d+)\]/g;
const RE_HEADER_BATCH = /\[遮蔽批 op (\d+)-(\d+)\]/;

/**
 * 从摘要正文解析表头声明的 op 列表（诊断/交叉校验；**不**作为权威 join 口径）。
 * @param {string} text
 * @returns {{headerOps: Array<{turn:number, operationId:number}>, batchRange: {from:number,to:number}|null}}
 */
export function headerOpsOf(text) {
  const s = String(text ?? '');
  const headerOps = [];
  for (const m of s.matchAll(RE_HEADER_OP)) {
    headerOps.push({ turn: Number(m[1]), operationId: Number(m[2]) });
  }
  const b = s.match(RE_HEADER_BATCH);
  const batchRange = b ? { from: Number(b[1]), to: Number(b[2]) } : null;
  return { headerOps, batchRange };
}

// ─── op-view 重放与 join ─────────────────────────────────────────────────────

/**
 * 用 op-view 纯函数重放操作块投影（与产线同口径；maxOpSize 默认 8 = lib/index.js:54 默认）。
 * @param {Array<object>} events
 * @param {{maxOpSize?:number, maxOpResultChars?:number}} [opts]
 * @returns {object} 投影 state
 */
export function replayOpsState(events, opts = {}) {
  let state = createOpsState({ maxOpSize: opts.maxOpSize, maxOpResultChars: opts.maxOpResultChars });
  for (const event of Array.isArray(events) ? events : []) state = applyOpsState(state, event);
  return state;
}

/** 操作块键（turn:operationId；与 lib/op-view.js operationKey 同口径） */
export function keyOfOperation(op) {
  return typeof op?.key === 'string' && op.key !== ''
    ? op.key
    : operationKey(op?.turn, op?.operationId);
}

/**
 * join 折叠事件 → 操作块（ident §2.1：`blockSeqsOf(op) ∩ shadowSeqs ≠ ∅` 反查所属 op）。
 * 多个 op 命中 ⇒ 遮蔽批折叠（`foldKind='gst'`，`batchKeys` = 成员键），与逐 op 折叠分列。
 * @param {object} record 分母记录
 * @param {Array<object>} ops 操作块（升序）
 * @returns {object} {joined, turn, operationId, key, foldKind, batchKeys, members, overlap}
 */
export function joinFoldToOperation(record, ops) {
  const shadow = new Set(Array.isArray(record?.shadowSeqs) ? record.shadowSeqs : []);
  const members = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    const seqs = blockSeqsOf(op);
    let overlap = 0;
    for (const seq of seqs) if (shadow.has(seq)) overlap += 1;
    if (overlap > 0) {
      members.push({ key: keyOfOperation(op), turn: op.turn, operationId: op.operationId, overlap });
    }
  }
  members.sort((a, b) => (a.turn - b.turn) || (a.operationId - b.operationId) || (b.overlap - a.overlap));
  if (members.length === 0) {
    return { joined: false, turn: null, operationId: null, key: null, foldKind: null, batchKeys: null, members: [], overlap: 0 };
  }
  const primary = members.slice().sort((a, b) => (b.overlap - a.overlap) || (a.turn - b.turn) || (a.operationId - b.operationId))[0];
  const memberKeys = members.map((m) => m.key);
  return {
    joined: true,
    turn: primary.turn,
    operationId: primary.operationId,
    key: primary.key,
    foldKind: members.length > 1 ? 'gst' : 'op',
    batchKeys: members.length > 1 ? memberKeys : null,
    members,
    overlap: members.reduce((n, m) => n + m.overlap, 0),
  };
}

/** seq → turn 映射（lag 计算用；turn/start 与带 data.turn 的事件都推进当前轮） */
export function seqTurnMap(events) {
  const out = new Map();
  let current = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || !Number.isInteger(event.seq)) continue;
    if (event.type === 'turn/start' && Number.isInteger(event?.data?.turn)) current = event.data.turn;
    if (Number.isInteger(event?.data?.turn)) current = event.data.turn;
    if (current !== null) out.set(event.seq, current);
  }
  return out;
}

// ─── 分子：later-use ─────────────────────────────────────────────────────────

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

function collectBlockText(block, out) {
  if (!block || typeof block !== 'object') return;
  if (typeof block.text === 'string') out.push(block.text);
  if (typeof block.thinking === 'string') out.push(block.thinking);
  const kind = String(block.type ?? '');
  if (kind === 'tool-call' || kind === 'tool_use' || kind === 'toolCall') {
    if (typeof block.arguments === 'string') out.push(block.arguments);
    else if (block.arguments !== undefined) out.push(safeJson(block.arguments));
    if (typeof block.input === 'string') out.push(block.input);
    else if (block.input !== undefined) out.push(safeJson(block.input));
    if (typeof block.args === 'string') out.push(block.args);
    else if (block.args !== undefined) out.push(safeJson(block.args));
  }
}

/**
 * 后续上下文 token 索引（口径逐字对齐 validate-op-digest-later-use.mjs:263-303）：
 * assistant 文本/reasoning/tool-call 参数 + tool/call 的 arguments。
 * @param {Array<object>} events
 * @param {{includeResults?: boolean, genericFilter?: boolean}} [opts]
 *   includeResults=true 额外把 tool/result 正文算入「后续上下文」（更宽的消费定义；敏感性分析用）
 *   genericFilter=true 抽取时剔除 GENERIC_TOKENS
 * @returns {Map<string, number[]>} token → 升序 seq 列表
 */
export function buildLaterUseIndex(events, opts = {}) {
  const index = new Map();
  const addText = (text, seq) => {
    for (const token of extractTokens(text, { genericFilter: opts.genericFilter === true })) {
      let arr = index.get(token);
      if (!arr) { arr = []; index.set(token, arr); }
      if (arr.length === 0 || arr[arr.length - 1] !== seq) arr.push(seq);
    }
  };
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || !Number.isInteger(ev.seq)) continue;
    if (ev.type === 'assistant/message') {
      const content = ev?.data?.message?.content;
      if (Array.isArray(content)) {
        const blocks = [];
        for (const b of content) collectBlockText(b, blocks);
        for (const text of blocks) addText(text, ev.seq);
      }
      const messageText = ev?.data?.message?.text;
      if (typeof messageText === 'string') addText(messageText, ev.seq);
    } else if (ev.type === 'tool/call') {
      const d = ev?.data ?? {};
      const raw = d.input !== undefined ? d.input : (d.args !== undefined ? d.args : (d.params !== undefined ? d.params : d.arguments));
      if (raw !== undefined) addText(typeof raw === 'string' ? raw : safeJson(raw), ev.seq);
    } else if (opts.includeResults === true && ev.type === 'tool/result') {
      const text = flattenToolResultText(ev?.data?.message);
      if (text !== '') addText(text, ev.seq);
    }
  }
  return index;
}

/** 该 token 是否在 afterSeq 之后出现 */
export function tokenOccursAfter(index, token, afterSeq) {
  return firstSeqAfter(index, token, afterSeq) !== null;
}

/** 该 token 在 afterSeq 之后的**首个**出现 seq（无 → null） */
export function firstSeqAfter(index, token, afterSeq) {
  const seqs = index?.get?.(token);
  if (!Array.isArray(seqs) || seqs.length === 0) return null;
  let lo = 0;
  let hi = seqs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (seqs[mid] <= afterSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo < seqs.length ? seqs[lo] : null;
}

/**
 * later-use 计量（ident §2.2 规则 1）：pool 取摘要正文（去 `[源: …]` 指针行）的可核对 token。
 * @param {string} summaryText
 * @param {Map<string, number[]>} laterIndex
 * @param {number} foldSeq
 * @param {{genericFilter?: boolean}} [opts]
 * @returns {{poolTokens:number, usedTokens:number, laterUseRate:number, firstUseSeq:number|null, tokens:string[], usedTokenList:string[]}}
 */
export function laterUseOfSummary(summaryText, laterIndex, foldSeq, opts = {}) {
  const tokens = extractTokens(stripProvenanceLines(summaryText), { genericFilter: opts.genericFilter === true });
  const usedTokenList = [];
  let firstUseSeq = null;
  for (const token of tokens) {
    const seq = firstSeqAfter(laterIndex, token, foldSeq);
    if (seq === null) continue;
    usedTokenList.push(token);
    if (firstUseSeq === null || seq < firstUseSeq) firstUseSeq = seq;
  }
  const poolTokens = tokens.length;
  const usedTokens = usedTokenList.length;
  return {
    poolTokens,
    usedTokens,
    laterUseRate: poolTokens > 0 ? usedTokens / poolTokens : 0,
    firstUseSeq,
    tokens,
    usedTokenList,
  };
}

// ─── 分子：reflux（折掉 → 重读） ──────────────────────────────────────────────

/** 操作块内工具结果原文拼接（与 lib/op-summarize.js:327-335 hotTextOf 同口径） */
export function hotTextOf(hydrated) {
  const steps = Array.isArray(hydrated?.steps) ? hydrated.steps : [];
  const parts = [];
  for (const step of steps) {
    const text = typeof step?.resultText === 'string' ? step.resultText : '';
    if (text !== '') parts.push(text);
  }
  return parts.join(NL);
}

/** 注水操作块：按 resultSeqs 现读事件里的工具结果原文（等价 hydrateOperation({eventAt})） */
export function hydrateOpsFromEvents(events, ops) {
  const bySeq = new Map();
  for (const e of Array.isArray(events) ? events : []) if (e && Number.isInteger(e.seq)) bySeq.set(e.seq, e);
  const out = new Map();
  for (const op of Array.isArray(ops) ? ops : []) {
    out.set(keyOfOperation(op), hydrateOperation({ eventAt: (seq) => bySeq.get(seq) }, op, {}));
  }
  return out;
}

/**
 * reflux 计量（ident §2.2 规则 2）：登记「该折叠块之前（含自身）」的块显著行，
 * 观测 foldSeq **之后**每个 op 的显著行是否与已折块重合 ≥ max(3, ⌈0.2×块行数⌉)。
 * refluxHits = 命中该折叠块（或其批成员块）的观测次数。
 * @param {object} record 分母记录（需 foldSeq / key / batchKeys）
 * @param {object} ctx {ops, hydratedByKey, hotMinLines?, hotOverlapRatio?, hotMaxLines?, hotMaxBlocks?}
 * @returns {{refluxHits:number, hitOps:string[], memberKeys:string[]}}
 */
export function refluxOfRecord(record, ctx) {
  const memberKeys = new Set(
    Array.isArray(record?.batchKeys) && record.batchKeys.length > 0
      ? record.batchKeys
      : (record?.key ? [record.key] : []),
  );
  const minLines = Number.isInteger(ctx?.hotMinLines) ? ctx.hotMinLines : HOT_MIN_LINES;
  const ratio = Number.isFinite(ctx?.hotOverlapRatio) ? ctx.hotOverlapRatio : HOT_OVERLAP_RATIO;
  const maxLines = Number.isInteger(ctx?.hotMaxLines) ? ctx.hotMaxLines : HOT_MAX_LINES;
  const maxBlocks = Number.isInteger(ctx?.hotMaxBlocks) ? ctx.hotMaxBlocks : HOT_MAX_BLOCKS;
  const ops = Array.isArray(ctx?.ops) ? ctx.ops : [];
  const linesOf = (op) => salientLines(hotTextOf(ctx?.hydratedByKey?.get(keyOfOperation(op))), { maxLines });

  const index = createHotIndex();
  for (const op of ops) {
    const seqs = blockSeqsOf(op);
    if (seqs.length === 0) continue;
    if (Number.isInteger(record?.foldSeq) && seqs[0] > record.foldSeq) break; // 升序假设（见 replay 排序）
    registerBlock(index, keyOfOperation(op), linesOf(op), { maxBlocks });
  }
  let refluxHits = 0;
  const hitOps = [];
  for (const op of ops) {
    const seqs = blockSeqsOf(op);
    if (seqs.length === 0) continue;
    if (Number.isInteger(record?.foldSeq) && seqs[0] <= record.foldSeq) continue;
    const key = keyOfOperation(op);
    const lines = linesOf(op);
    if (lines.length === 0) continue;
    const found = observeContent(index, lines, { excludeKey: key, minLines, ratio });
    if (found.some((f) => memberKeys.has(f.key))) {
      refluxHits += 1;
      hitOps.push(key);
    }
  }
  return { refluxHits, hitOps, memberKeys: [...memberKeys] };
}

// ─── 三档判定（ident §2.2） ──────────────────────────────────────────────────

/**
 * 三档判定：strong / mid / weak；poolTokens<3 → poolTooSmall（单列，不计入分母）。
 *   strong = poolTokens ≥ 3 ∧ laterUseRate ≥ 0.2 ∧ refluxHits = 0
 *   mid    = usedTokens ≥ 1 ∧ refluxHits = 0（未达 strong）
 *   weak   = 其余（装配级下界：摘要已落地且 savingTokens > 0；对齐 A6 的 done ∧ saved_tokens>0）
 * @param {{poolTokens:number, usedTokens:number, laterUseRate:number, refluxHits:number, savingTokens:number}} row
 * @returns {{tier:string, consumedRule:string, consumed:boolean, poolTooSmall:boolean}}
 */
export function classifyConsumption(row) {
  const poolTokens = Number.isFinite(row?.poolTokens) ? row.poolTokens : 0;
  const usedTokens = Number.isFinite(row?.usedTokens) ? row.usedTokens : 0;
  const rate = Number.isFinite(row?.laterUseRate) && row.laterUseRate >= 0
    ? row.laterUseRate
    : (poolTokens > 0 ? usedTokens / poolTokens : 0);
  const refluxHits = Number.isFinite(row?.refluxHits) ? row.refluxHits : 0;
  const savingTokens = Number.isFinite(row?.savingTokens) ? row.savingTokens : 0;
  const poolTooSmall = poolTokens < FOLD_CONSUME_POOL_MIN_TOKENS;
  if (!poolTooSmall && rate >= FOLD_CONSUME_STRONG_MIN_RATE && refluxHits === 0) {
    return { tier: 'strong', consumedRule: 'strong', consumed: true, poolTooSmall: false };
  }
  if (!poolTooSmall && usedTokens >= 1 && refluxHits === 0) {
    return { tier: 'mid', consumedRule: 'mid', consumed: true, poolTooSmall: false };
  }
  return { tier: poolTooSmall ? 'poolTooSmall' : 'weak', consumedRule: 'weak', consumed: savingTokens > 0, poolTooSmall };
}

/** 摘要来源判定：命中 `(来源: 确定性摘要` 标记 → deterministic；空正文 → unknown；其余 → llm */
export function summarySourceOf(text) {
  const s = String(text ?? '');
  if (s.includes(DETERMINISTIC_MARKER)) return 'deterministic';
  if (s.trim() === '') return 'unknown';
  return 'llm';
}

/** 4 位小数（确定性落账用） */
export function round4(x) {
  return Number.isFinite(x) ? Number(x.toFixed(4)) : null;
}

// ─── 逐块账本行 ─────────────────────────────────────────────────────────────

/**
 * 把一条分母记录算成一条 `fold-consume` 账本行（纯函数）。
 * @param {object} record extractFoldEvents 的记录
 * @param {object} ctx {ops, hydratedByKey, laterIndex, seqTurn, profile, ts, session, join?, pricedBy?, hotMinLines?, hotOverlapRatio?, hotMaxLines?, hotMaxBlocks?}
 * @returns {object} 账本行
 */
export function analyzeFoldRecord(record, ctx) {
  const ops = Array.isArray(ctx?.ops) ? ctx.ops : [];
  const join = ctx?.join ?? joinFoldToOperation(record, ops);
  const op = join.joined ? ops.find((o) => keyOfOperation(o) === join.key) : null;
  const hydrated = join.joined ? ctx?.hydratedByKey?.get(join.key) : null;
  // 遮蔽字符数：join 成功 → 与产线同函数（含 reasoning textChars 口径）；否则退化为 shadowSeqs 里的工具结果字符
  const shadowedChars = hydrated
    ? shadowedCharsOf(hydrated)
    : sumResultCharsAt(record, ctx?.resultCharsBySeq);
  const shadowedTokens = estimateTextTokens(shadowedChars);
  const framedTokens = estimateFoldTextTokens(record.summaryText);
  const savingTokens = shadowedTokens - framedTokens;
  const later = laterUseOfSummary(record.summaryText, ctx?.laterIndex, record.foldSeq);
  const reflux = refluxOfRecord({ ...record, key: join.key, batchKeys: join.batchKeys }, {
    ops,
    hydratedByKey: ctx?.hydratedByKey,
    hotMinLines: ctx?.hotMinLines,
    hotOverlapRatio: ctx?.hotOverlapRatio,
    hotMaxLines: ctx?.hotMaxLines,
    hotMaxBlocks: ctx?.hotMaxBlocks,
  });
  // 可选：把「被后续引用的 token」计数到调用方给的 sink（通用样板 token 风险的量化；默认不启用，
  // 不影响账本内容与确定性）
  if (ctx?.tokenSink instanceof Map) {
    for (const t of later.usedTokenList) ctx.tokenSink.set(t, (ctx.tokenSink.get(t) ?? 0) + 1);
  }
  const tier = classifyConsumption({
    poolTokens: later.poolTokens,
    usedTokens: later.usedTokens,
    laterUseRate: later.laterUseRate,
    refluxHits: reflux.refluxHits,
    savingTokens,
  });
  const turnOfUse = later.firstUseSeq === null ? null : (ctx?.seqTurn?.get(later.firstUseSeq) ?? null);
  const lag = (Number.isInteger(join.turn) && Number.isInteger(turnOfUse)) ? turnOfUse - join.turn : null;
  const header = headerOpsOf(record.summaryText);
  return {
    kind: 'fold-consume',
    session: record.session,
    profile: ctx?.profile ?? 'dsh',
    turn: join.turn,
    operationId: join.operationId,
    key: join.key,
    foldKind: join.foldKind,
    batchKeys: join.batchKeys,
    batchKey: join.foldKind === 'gst' ? 'batch:' + String(join.turn) + ':' + join.batchKeys.join('+') : null,
    joined: join.joined,
    joinOverlap: join.overlap,
    foldSeq: record.foldSeq,
    startSeq: record.startSeq,
    endSeq: record.endSeq,
    shadowSeqs: record.shadowSeqs,
    shadowedChars,
    shadowedTokens,
    framedTokens,
    savingTokens,
    pricedBy: ctx?.pricedBy ?? 'heuristic',
    summarySource: summarySourceOf(record.summaryText),
    summaryChars: record.summaryChars,
    poolTokens: later.poolTokens,
    usedTokens: later.usedTokens,
    poolTooSmall: tier.poolTooSmall,
    laterUseRate: round4(later.laterUseRate),
    firstUseSeq: later.firstUseSeq,
    lag,
    refluxHits: reflux.refluxHits,
    refluxRate: reflux.refluxHits > 0 ? 1 : 0,
    refluxHitOps: reflux.hitOps,
    consumed: tier.consumed,
    consumedRule: tier.consumedRule,
    tier: tier.tier,
    // 诊断交叉校验：摘要表头声明的 op 是否与 op-view 重放 join 一致（null = 无表头可比）
    headerCheck: headerCheckOf(record.summaryText, join, header),
    opCount: ops.length,
    ts: ctx?.ts ?? null,
  };
}

/** 摘要表头 vs join 一致性（诊断；batch 头用 op id 区间比对） */
export function headerCheckOf(summaryText, join, header) {
  const h = header ?? headerOpsOf(summaryText);
  if (!join?.joined) return h.headerOps.length > 0 || h.batchRange !== null;
  if (h.headerOps.length > 0) {
    return h.headerOps.some((x) => x.turn === join.turn && x.operationId === join.operationId);
  }
  if (h.batchRange !== null) {
    const ids = Array.isArray(join.batchKeys) && join.batchKeys.length > 0
      ? join.batchKeys.map((k) => Number(String(k).split(':')[1]))
      : [join.operationId];
    return ids.every((id) => id >= h.batchRange.from && id <= h.batchRange.to);
  }
  return null;
}

/** 退路：按 shadowSeqs 里 tool/result 事件正文长度求和（无 op join 时） */
function sumResultCharsAt(record, resultCharsBySeq) {
  if (!(resultCharsBySeq instanceof Map)) return 0;
  let total = 0;
  for (const seq of Array.isArray(record?.shadowSeqs) ? record.shadowSeqs : []) {
    total += resultCharsBySeq.get(seq) ?? 0;
  }
  return total;
}

// ─── 会话级分析 ─────────────────────────────────────────────────────────────

/**
 * 分析一个会话的事件流：分母 + join + 分子 + 三档 → 逐块账本行。
 * @param {Array<object>} events
 * @param {{session?:string, profile?:string, ts?:number|null, maxOpSize?:number, maxOpResultChars?:number,
 *          pricedBy?:string, hotMinLines?:number, hotOverlapRatio?:number, hotMaxLines?:number, hotMaxBlocks?:number,
 *          tokenSink?:Map<string, number>}} [opts] tokenSink：可选，累计「被后续引用」的 token 次数（默认不传）
 * @returns {{rows:Array<object>, ops:Array<object>, stats:object}}
 */
export function analyzeSession(events, opts = {}) {
  const session = String(opts.session ?? '');
  const extracted = extractFoldEvents(events, { session });
  const state = replayOpsState(events, { maxOpSize: opts.maxOpSize, maxOpResultChars: opts.maxOpResultChars });
  const ops = closedToolOperations(state);
  const hydratedByKey = hydrateOpsFromEvents(events, ops);
  // 退路口径（join 失败时）：shadowSeqs 里 tool/result 事件的正文长度，与 op-view 的
  // readResultTextAt/flattenToolResultText 同函数（不另立口径）。
  const resultCharsBySeq = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== 'tool/result' || !Number.isInteger(e.seq)) continue;
    resultCharsBySeq.set(e.seq, flattenToolResultText(e?.data?.message).length);
  }
  const laterIndex = buildLaterUseIndex(events);
  const seqTurn = seqTurnMap(events);
  const rows = [];
  let unjoined = 0;
  for (const record of extracted.records) {
    const row = analyzeFoldRecord(record, {
      ops,
      hydratedByKey,
      resultCharsBySeq,
      laterIndex,
      seqTurn,
      profile: opts.profile ?? 'dsh',
      pricedBy: opts.pricedBy ?? 'heuristic',
      ts: opts.ts ?? null,
      hotMinLines: opts.hotMinLines,
      hotOverlapRatio: opts.hotOverlapRatio,
      hotMaxLines: opts.hotMaxLines,
      hotMaxBlocks: opts.hotMaxBlocks,
      tokenSink: opts.tokenSink,
    });
    if (!row.joined) unjoined += 1;
    rows.push(row);
  }
  return {
    rows,
    ops,
    hydratedByKey,
    laterIndex,
    stats: { ...extracted.stats, ops: ops.length, records: extracted.records.length, unjoined },
  };
}

/** 操作块最大 seq（含 tool/result seq）；口径迁移试算的「其后」参考点 */
export function maxSeqOfOperation(op) {
  let max = 0;
  for (const s of Array.isArray(op?.steps) ? op.steps : []) {
    if (Number.isInteger(s?.seq) && s.seq > max) max = s.seq;
    for (const q of Array.isArray(s?.resultSeqs) ? s.resultSeqs : []) if (Number.isInteger(q) && q > max) max = q;
  }
  return max;
}

/**
 * **口径迁移试算**（ident §5 R1）：把 §2.2 的 later-use / reflux 判据作用在**操作块原文**上
 * （= gold 包 K1 的对象），而不是折叠摘要正文。仅用于「锚点 op 未被折叠 ⇒ fold 口径无数据」时的
 * gold 方向校准；不是 §2.2 主口径，账本不使用它。
 * @param {object} op 操作块（op-view 重放）
 * @param {{ops:Array<object>, hydratedByKey:Map<string,object>, laterIndex:Map<string,number[]>,
 *          hotMinLines?:number, hotOverlapRatio?:number, hotMaxLines?:number, hotMaxBlocks?:number}} ctx
 * @returns {object}
 */
export function analyzeOpOriginal(op, ctx) {
  const key = keyOfOperation(op);
  const text = hotTextOf(ctx?.hydratedByKey?.get(key));
  const lastSeq = maxSeqOfOperation(op);
  const later = laterUseOfSummary(text, ctx?.includeResults ? ctx?.laterIndexWithResults : ctx?.laterIndex, lastSeq, {
    genericFilter: ctx?.genericFilter === true,
  });
  const reflux = refluxOfRecord({ key, batchKeys: null, foldSeq: lastSeq }, {
    ops: ctx?.ops,
    hydratedByKey: ctx?.hydratedByKey,
    hotMinLines: ctx?.hotMinLines,
    hotOverlapRatio: ctx?.hotOverlapRatio,
    hotMaxLines: ctx?.hotMaxLines,
    hotMaxBlocks: ctx?.hotMaxBlocks,
  });
  const tier = classifyConsumption({
    poolTokens: later.poolTokens,
    usedTokens: later.usedTokens,
    laterUseRate: later.laterUseRate,
    refluxHits: reflux.refluxHits,
    savingTokens: 1,
  });
  return {
    key,
    turn: op?.turn ?? null,
    operationId: op?.operationId ?? null,
    steps: Array.isArray(op?.steps) ? op.steps.length : 0,
    chars: text.length,
    poolTokens: later.poolTokens,
    usedTokens: later.usedTokens,
    laterUseRate: round4(later.laterUseRate),
    firstUseSeq: later.firstUseSeq,
    refluxHits: reflux.refluxHits,
    tier: tier.tier,
    consumedRule: tier.consumedRule,
    usedTokenList: later.usedTokenList,
  };
}

// ─── 分列聚合（ident §2.5 断言 5） ────────────────────────────────────────────

/** 空聚合槽 */
export function emptyAggregate(profile) {
  return {
    profile: profile ?? 'total',
    sessions: 0,
    turns: 0,
    records: 0,
    foldedOps: 0,
    gstBlocks: 0,
    unjoined: 0,
    poolTooSmall: 0,
    eligible: 0,
    strong: 0,
    mid: 0,
    weak: 0,
    consumptionRateStrong: null,
    consumptionRateMid: null,
    consumptionRateWeak: null,
    poolTokens: 0,
    usedTokens: 0,
    refluxBlocks: 0,
    refluxHits: 0,
    shadowedTokens: 0,
    framedTokens: 0,
    savedTokens: 0,
    pricedBy: {},
    summarySource: {},
    foldKind: {},
  };
}

const rate = (n, d) => (d > 0 ? round4(n / d) : null);

function bump(map, key) {
  const k = String(key ?? 'unknown');
  map[k] = (map[k] ?? 0) + 1;
}

/** 把一条 `fold-consume` 行累加进聚合槽 */
export function addRowToAggregate(agg, row) {
  agg.records += 1;
  if (row.foldKind === 'gst') agg.gstBlocks += 1;
  else agg.foldedOps += 1;
  if (!row.joined) agg.unjoined += 1;
  if (row.poolTooSmall) agg.poolTooSmall += 1;
  else {
    agg.eligible += 1;
    if (row.tier === 'strong') agg.strong += 1;
    else if (row.tier === 'mid') agg.mid += 1;
    else if (row.tier === 'weak') agg.weak += 1;
  }
  agg.poolTokens += row.poolTokens;
  agg.usedTokens += row.usedTokens;
  if (row.refluxHits > 0) agg.refluxBlocks += 1;
  agg.refluxHits += row.refluxHits;
  agg.shadowedTokens += row.shadowedTokens;
  agg.framedTokens += row.framedTokens;
  agg.savedTokens += row.savingTokens;
  bump(agg.pricedBy, row.pricedBy);
  bump(agg.summarySource, row.summarySource);
  bump(agg.foldKind, row.foldKind ?? 'none');
  return agg;
}

/**
 * 按 profile 分列聚合（`dsh` 单列**必须**给出；hermes:* 各自单列 + total 合计）。
 * 三档分母 = `eligible`（= records − poolTooSmall，ident §2.2/§2.5 断言 5 要求报出被削条数）。
 * @param {Array<object>} rows `fold-consume` 行
 * @param {{sessions?:number, turns?:number}} [meta]
 * @returns {{profiles: Array<object>, total: object, byProfile: Record<string, object>}}
 */
export function aggregateRows(rows, meta = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const slots = new Map();
  slots.set('dsh', emptyAggregate('dsh'));
  const ensure = (profile) => {
    const p = String(profile ?? 'dsh');
    if (!slots.has(p)) slots.set(p, emptyAggregate(p));
    return slots.get(p);
  };
  const total = emptyAggregate('total');
  for (const row of list) {
    ensure(row.profile);
    addRowToAggregate(ensure(row.profile), row);
    addRowToAggregate(total, row);
  }
  const sessionsByProfile = meta.sessionsByProfile instanceof Map ? meta.sessionsByProfile : null;
  const turnsByProfile = meta.turnsByProfile instanceof Map ? meta.turnsByProfile : null;
  // 即使某 profile 零记录也要出列（ident §2.5 断言 5：dsh 单列必须给出，禁止只报混合数）
  for (const p of Array.isArray(meta.profiles) ? meta.profiles : []) if (!slots.has(String(p))) slots.set(String(p), emptyAggregate(String(p)));
  const keys = ['dsh', ...[...slots.keys()].filter((k) => k !== 'dsh').sort()];
  const profiles = [];
  for (const key of keys) {
    const agg = slots.get(key);
    agg.consumptionRateStrong = rate(agg.strong, agg.eligible);
    agg.consumptionRateMid = rate(agg.mid, agg.eligible);
    agg.consumptionRateWeak = rate(agg.weak, agg.eligible);
    if (sessionsByProfile) agg.sessions = sessionsByProfile.get(key) ?? 0;
    if (turnsByProfile) agg.turns = turnsByProfile.get(key) ?? 0;
    profiles.push(agg);
  }
  total.consumptionRateStrong = rate(total.strong, total.eligible);
  total.consumptionRateMid = rate(total.mid, total.eligible);
  total.consumptionRateWeak = rate(total.weak, total.eligible);
  const byProfile = {};
  for (const p of profiles) byProfile[p.profile] = p;
  return { profiles, total, byProfile };
}

// ─── 聚合账本行（fold-consume-audit） ────────────────────────────────────────

const AUDIT_BASELINE = { allCut: null, noCut: 0.0, uniform: null };

function aggregateRowFor(rows, scope, session, turn, profile, ts, opsCount) {
  const agg = emptyAggregate(profile);
  for (const row of rows) addRowToAggregate(agg, row);
  const ops = Number.isInteger(opsCount) ? opsCount : null;
  return {
    kind: 'fold-consume-audit',
    scope,
    session,
    turn,
    profile,
    ops,
    nGap: ops === null ? null : Math.max(0, ops - 1),
    foldedFct: agg.records,
    consumerStrong: agg.strong,
    consumerMid: agg.mid,
    consumerWeak: agg.weak,
    consumptionRateStrong: rate(agg.strong, agg.eligible),
    consumptionRateMid: rate(agg.mid, agg.eligible),
    poolTokens: agg.poolTokens,
    usedTokens: agg.usedTokens,
    refluxBlocks: agg.refluxBlocks,
    shadowedTokens: agg.shadowedTokens,
    framedTokens: agg.framedTokens,
    savedTokens: agg.savedTokens,
    poolTooSmall: agg.poolTooSmall,
    eligible: agg.eligible,
    pricedBy: agg.pricedBy,
    summarySource: agg.summarySource,
    baseline: { ...AUDIT_BASELINE },
    ts,
  };
}

/**
 * 生成 `fold-consume-audit` 行：每个有折叠记录的 turn 一条（scope='turn'），
 * 加该会话一条（scope='session'，turn=null）。
 * @param {Array<object>} rows 该会话的 `fold-consume` 行
 * @param {Array<object>} ops 该会话重放出的操作块
 * @param {{session:string, profile?:string, ts?:number|null}} meta
 * @returns {Array<object>}
 */
export function auditRowsForSession(rows, ops, meta) {
  const session = String(meta?.session ?? '');
  const profile = meta?.profile ?? 'dsh';
  const ts = meta?.ts ?? null;
  const list = Array.isArray(rows) ? rows : [];
  const opsPerTurn = new Map();
  for (const op of Array.isArray(ops) ? ops : []) {
    opsPerTurn.set(op.turn, (opsPerTurn.get(op.turn) ?? 0) + 1);
  }
  const byTurn = new Map();
  for (const row of list) {
    if (!Number.isInteger(row.turn)) continue;
    if (!byTurn.has(row.turn)) byTurn.set(row.turn, []);
    byTurn.get(row.turn).push(row);
  }
  const out = [];
  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  for (const turn of turns) {
    out.push(aggregateRowFor(byTurn.get(turn), 'turn', session, turn, profile, ts, opsPerTurn.get(turn) ?? null));
  }
  out.push(aggregateRowFor(list, 'session', session, null, profile, ts, Array.isArray(ops) ? ops.length : null));
  return out;
}

// ─── profile 归口 ───────────────────────────────────────────────────────────

/**
 * 会话目录名 → profile（ident §1.6 表 D：混合口径失真 3.4×，必须分列）。
 * 约定：`~/.dsh/sessions/<project>/<session>` 里 project 含 `.hermes-profiles-<name>`（DSH 目录名把 `/`
 * 与 `.` 转义为 `-`，实测 `--home-i1j-.hermes-profiles-tester-plugins-ca_assembler--`）→ `hermes:<name>`；
 * 其余 → `dsh`。可用 `--profile` 显式覆盖。
 * @param {string} project 会话目录的上一级目录名
 * @returns {string}
 */
export function profileOfProject(project, opts = {}) {
  const s = String(project ?? '');
  // DSH 目录名把 cwd 的 '/' 转成 '-'（前导 '/' 变 '--'、尾部补 '--'）：
  //   /home/i1j/.hermes-profiles/tester/plugins/ca_assembler
  //   → --home-i1j-.hermes-profiles-tester-plugins-ca_assembler--
  // D4 修复：**不截断**在第一个 '-'（否则 `tester-a` / `tester-b` 会被并成 `hermes:tester` 一列）。
  const m = s.match(/\.hermes-profiles-(.+?)(?:--)?$/);
  if (!m || m[1] === '') return 'dsh';
  const rest = m[1];
  // 若调用方给出已知 profile 目录名（`~/.hermes-profiles/*`），取**最长前缀**匹配 → 得到可读且无歧义的标签；
  // 未能匹配时退回**完整后缀**（宁可标签长，也不把两个 profile 合成一列）。
  const known = Array.isArray(opts.knownProfiles) ? opts.knownProfiles.filter((n) => typeof n === 'string' && n !== '') : [];
  let best = '';
  for (const name of known) {
    if ((rest === name || rest.startsWith(name + '-')) && name.length > best.length) best = name;
  }
  return 'hermes:' + (best !== '' ? best : rest);
}

/**
 * 会话目录内候选事件文件择优（**D1 修复**的纯函数核心）。
 *
 * 背景：一个会话目录里可能同时存在 `session.jsonl.zstd`（遗留 stub，4–5 行）、`session.v3.jsonl.zstd`、
 * `session.v4.jsonl.zstd`（真实内容）。旧实现在 readdir 顺序里取**第一个** `.jsonl.zstd`，于是 3 个会话
 * 被 4–5 行的 stub 顶掉并当作「事件过短」静默丢弃（漏 283/655 个折叠块，见 qa-verifier task-12）。
 *
 * 口径（确定性）：**行数最多** → 字节数最大 → 文件名升序；`rows` 非整数的候选视为不可解码，不参与择优
 * 但计入 `decodeErrors`。返回 `rescuedFrom` = 「按传入顺序的第一个候选」（= 旧行为的选中文件）在其行数
 * 不足 `minEvents` 而择优结果达标时的证据条目。
 *
 * @param {Array<{name:string, rows:number|null, size?:number}>} candidates 按**目录列举顺序**（旧行为顺序）
 * @param {{minEvents?: number}} [opts]
 * @returns {{chosen: object|null, reason: string, multiVersion: boolean, rescuedFrom: object|null, decodeErrors: number}}
 */
export function selectSessionFile(candidates, opts = {}) {
  const minEvents = Number.isInteger(opts.minEvents) ? opts.minEvents : 0;
  const list = Array.isArray(candidates) ? candidates : [];
  const decodable = list.filter((c) => Number.isInteger(c?.rows) && c.rows >= 0);
  const sorted = decodable.slice().sort((a, b) => (b.rows - a.rows)
    || ((Number.isFinite(b.size) ? b.size : 0) - (Number.isFinite(a.size) ? a.size : 0))
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chosen = sorted[0] ?? null;
  const first = list[0] ?? null;
  const rescuedFrom = (chosen && first && first !== chosen && Number.isInteger(first.rows)
    && first.rows < minEvents && chosen.rows >= minEvents) ? first : null;
  const decodeErrors = list.filter((c) => !Number.isInteger(c?.rows)).length;
  let reason = 'ok';
  if (chosen === null) reason = list.length === 0 ? 'no-file' : 'no-decodable-file';
  else if (chosen.rows < minEvents) reason = decodeErrors > 0 ? 'undecodable-candidate' : 'true-short';
  return { chosen, reason, multiVersion: list.length > 1, rescuedFrom, decodeErrors };
}

// ─── 确定性自证辅助 ─────────────────────────────────────────────────────────

/** 逐条一致性（Jaccard）：用于断言 2「同参数跑两次账本逐条一致」 */
export function jaccard(a, b) {
  const A = new Set(Array.isArray(a) ? a : []);
  const B = new Set(Array.isArray(b) ? b : []);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return round4(inter / (A.size + B.size - inter));
}

/** `fold-consume` 行的稳定业务键（断言 2 的集合口径：session#turn#operationId） */
export function consumeRowKey(row) {
  const key = row?.key ?? (Number.isInteger(row?.turn) && Number.isInteger(row?.operationId)
    ? String(row.turn) + ':' + String(row.operationId)
    : 'unjoined@' + String(row?.foldSeq));
  return String(row?.session ?? '') + '#' + String(key);
}

/** 去掉不稳定字段（ts/时间戳）后的规范 JSON（内容哈希用；保证同输入同输出） */
export function canonicalRowJson(row) {
  const { ts, ...rest } = row ?? {};
  void ts;
  return JSON.stringify(rest);
}
