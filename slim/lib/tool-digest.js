/**
 * lib/tool-digest.js — 工具结果的确定性去冗余摘要（零依赖纯函数；4B 提示素材 + fail-open 兜底）。
 *
 * 三条纪律：
 *   1. 确定性：同一输入恒等输出（无时间/随机/环境依赖），可单测、可回放；
 *   2. 去冗余：相邻重复行、全局重复行、空行簇一律压缩（长日志的绝大部分熵在少数关键行）；
 *   3. 全局选行：所有 step 的行进入 op 级候选池，按 MI 先验（错误/路径/diff/数字/成功）+ 跨 step/行为学
 *      信号全局排序，在折叠经济预算内选行；未入选行以「… 省略」显式标注。
 */

import { estimateTextTokens } from './token-estimate.js';

/** 拼接内容块里的文本（tool-result 的 content 块为 {type:'text',text}） */
export function textOfBlocks(blocks) {
  const out = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && typeof b === 'object' && typeof b.text === 'string' && b.text.length > 0) out.push(b.text);
  }
  return out.join('');
}

/** 规范空白：CRLF→LF、去行尾空白、连续空行压一行 */
export function normalizeText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * 工具结果消息形态判定（dsh 0.1.7 适配）。
 *
 * 同一语义在 DSH 里有两种持久化形态：
 *   - nested（≤0.1.5，含离线旧日志）：
 *       message.content = [{ type:'tool-result', toolCallId, isError, content:[ContentBlock] }]
 *   - flat（≥0.1.7；createToolResultMessage 的输出）：
 *       message.content = ContentBlock[]；toolCallId / isError 在 message 顶层；
 *       callId 亦见 message.source.callId（{ kind:'tool', callId }）。
 *
 * 读写纪律：读侧双形态兼容；写侧不在此模块（本插件只读 tool/result）。
 * @param {any} message
 * @returns {'nested'|'flat'|null}
 */
export function toolResultShapeOf(message) {
  const content = Array.isArray(message?.content) ? message.content : null;
  if (!content) return null;
  if (content.length > 0 && content[0]?.type === 'tool-result') return 'nested';
  if (message?.role === 'tool') return 'flat';
  if (typeof message?.toolCallId === 'string') return 'flat';
  if (typeof message?.isError === 'boolean') return 'flat';
  if (message?.source?.kind === 'tool') return 'flat';
  return null;
}

/** 递归收集 text 块文本（兼容 tool-result 再嵌套） */
function collectText(blocks, out) {
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) out.push(b.text);
    else if (b.type === 'tool-result') collectText(b.content, out);
  }
}

/**
 * 拍平 tool/result 消息为纯文本（双形态兼容；tool-result 文本 + isError 标记）。
 * @param {{content?: Array<any>, role?: string, toolCallId?: string, isError?: boolean, source?: any}} message
 * @returns {string}
 */
export function flattenToolResultText(message) {
  const shape = toolResultShapeOf(message);
  if (!shape) return '';
  const out = [];
  const blocks = shape === 'nested' ? (message.content?.[0]?.content ?? []) : message.content;
  collectText(blocks, out);
  if (isErrorResult(message)) out.push('[error]');
  return out.join('\n');
}

/** tool/result 消息的 toolCallId（nested 块字段 → flat 顶层 → source.callId） */
export function toolResultCallId(message) {
  if (!message) return '';
  if (toolResultShapeOf(message) === 'nested') {
    const block = message.content?.[0];
    if (typeof block?.toolCallId === 'string' && block.toolCallId.length > 0) return block.toolCallId;
  }
  if (typeof message.toolCallId === 'string' && message.toolCallId.length > 0) return message.toolCallId;
  const sc = message.source?.callId;
  return typeof sc === 'string' ? sc : '';
}

/** tool/result 是否标记为错误结果（双形态） */
export function isErrorResult(message) {
  const shape = toolResultShapeOf(message);
  if (shape === 'nested') return message.content?.[0]?.isError === true;
  if (shape === 'flat') return message.isError === true;
  return false;
}

/** 工具结果文本字符数（双形态；调用方勿与 messageText 重复累加） */
export function toolResultCharsOf(message) {
  const shape = toolResultShapeOf(message);
  if (!shape) return 0;
  const blocks = shape === 'nested' ? (message.content?.[0]?.content ?? []) : message.content;
  const out = [];
  collectText(blocks, out);
  return out.join('').length;
}

/** 解析工具参数 JSON（失败返回 null，绝不抛错） */
export function parseToolArguments(argumentsRaw) {
  if (typeof argumentsRaw !== 'string' || argumentsRaw.trim() === '') return null;
  try {
    const parsed = JSON.parse(argumentsRaw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 参数里最关键的字段（按优先级；用于一行意图描述） */
const SALIENT_KEYS = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt', 'old_string', 'content', 'server', 'tool'];

/** 值的短表示（数组/对象计数，标量直出） */
function shortValue(v) {
  if (Array.isArray(v)) return '[' + v.length + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).length + '}';
  return String(v);
}

/**
 * 工具调用意图摘要（一行）：优先关键参数，其次 JSON 键值；**零截断**（maxLen 仅为兼容旧签名，已忽略）。
 * @param {string} name 工具名
 * @param {string} argumentsRaw 原始参数 JSON 字符串
 * @param {number} [maxLen] 兼容旧签名；零截断下不再使用
 * @returns {string}
 */
export function argsSummaryOf(name, argumentsRaw, maxLen = 120) {
  const args = parseToolArguments(argumentsRaw);
  let text = '';
  if (args) {
    const parts = [];
    for (const k of SALIENT_KEYS) {
      const v = args[k];
      if (typeof v === 'string' && v.trim() !== '') { parts.push(k + '=' + v.trim()); break; }
      if (typeof v === 'number' || typeof v === 'boolean') { parts.push(k + '=' + String(v)); break; }
    }
    if (parts.length === 0) {
      const keys = Object.keys(args).slice(0, 4);
      parts.push(keys.map((k) => k + '=' + shortValue(args[k])).join(' '));
    }
    text = parts.join(' ');
  } else {
    text = String(argumentsRaw ?? '').trim();
  }
  text = text.replace(/\s+/g, ' ').trim();
  const tool = typeof name === 'string' && name !== '' ? name : 'tool';
  if (text === '') return tool;
  // 零截断：参数摘要原样返回；旧的 maxLen 参数保留仅为兼容调用方。
  return tool + ' ' + text;
}

/**
 * 行级去冗余：压空白、去全局重复行（保首现顺序）、去空行簇。**零截断**：
 * 去重键与输出都用完整行；maxLine 仅为兼容旧签名，已忽略。
 * @param {string} text
 * @param {number} [maxLine] 兼容旧签名；零截断下不再使用
 * @returns {string[]} 去冗余后的行数组（完整行）
 */
export function dedupeLines(text, maxLine = 240) {
  const seen = new Set();
  const out = [];
  let lastBlank = false;
  for (const raw of normalizeText(text).split('\n')) {
    // 去重键必须取**完整行**（归一化空白后）：若先按 maxLine 截断再作键，
    // 「前 maxLine 字符相同、之后才分叉」的行会被静默判重删除（保真事故）。
    // 截断只作用于输出，不参与身份判定。
    const key = raw.trim().replace(/\s+/g, ' ');
    if (key === '') {
      if (lastBlank || out.length === 0) continue;
      lastBlank = true;
      out.push('');
      continue;
    }
    lastBlank = false;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw); // 零截断：原样输出完整行
  }
  return out;
}

/** 静态 MI 先验：错误 > 路径/file:line > diff > 数字 > 成功标记。
 *  这是可解释、可单测的初始权重；行为学信号（hints）在其上叠加。 */
export function lineScore(line) {
  let score = 0;
  if (/error|fail|exception|traceback|fatal|panic|✗|✘/i.test(line)) score += 3;
  if (/(^|[\s'"])[\w.@-]+\/[\w./@-]*\.[A-Za-z]\w{0,7}(:\d+)?/.test(line)) score += 2;
  if (/\w+\.[A-Za-z]\w{0,7}:\d+/.test(line)) score += 2;
  if (/^[+-]{1,3}\s\S/.test(line)) score += 2;
  if (/\d/.test(line)) score += 1;
  if (/success|passed|wrote|created|updated|done|✓|ok\b/i.test(line)) score += 1;
  return score;
}

/** 去重键：trim + 折叠空白（与 dedupeLines 同口径）。导出给行为学 hints / 审计脚本复用。 */
export function lineKeyOf(line) {
  return String(line ?? '').trim().replace(/\s+/g, ' ');
}

// ── 必保类事实行（2026-09-29） ──────────────────────────────────────────────
// 动机：summaryMinSavingRatio 提到 0.9 时，事实行召回会掉到 legacy 之下（历史 190 会话实测 46.58% → 23.93%）。
// 把「事实类」设为生成时必选，压缩压力只落在散文/步骤行上。判定必须在**生成时**完成：
// Fct 是 4B 分组摘要（Gst）的输入，落库后不能再改（改了要重跑 4B）。
const RE_MUST_ERROR = /error|fail|exception|traceback|fatal|panic|✗|✘|\[error\]/i;
const RE_MUST_FILE_LINE = /\b[\w./@-]+\.[A-Za-z]\w{0,7}:\d+\b/;
const RE_MUST_TEST = /✓|✗|\b\d+\s+(?:passed|failed|skipped)\b|\b(?:PASS|FAIL)\b|\btest files?\b|\btests?\s+\d/i;
const RE_MUST_DIFF = /^[+-]{1,3}\s+\S/;
const RE_MUST_PATH = /(?:^|[\s'"(])[\w.@-]+\/[\w./@-]*\.[A-Za-z]\w{0,7}/;
const RE_MUST_CMD = /^(?:[$>#]\s*)?(?:npm|npx|pnpm|yarn|node|bun|deno|git|gh|python3?|pip3?|uv|curl|wget|rg|grep|sed|awk|jq|tar|zstd|systemctl|journalctl|docker|make|tsc|vitest|jest|pytest|bash|sh)\b/;

/**
 * 必保类判定（纯函数）。返回类名或 null：
 *   'error'     错误/失败/异常行（含折叠时的 [error] 标记）
 *   'test'      测试结果行（N passed/failed、PASS/FAIL、Tests N、✓/✗）
 *   'file-line' 带 file:line 的引用（可回取锚点）
 *   'diff'      diff 行（+/- 前缀，改动证据）
 *   'path'      带扩展名的路径（可回取锚点）
 *   'command'   以常见命令开头的结果行（可直接复跑的证据）
 *
 * 与 validate-op-digest-history 的「事实行」口径对齐（错误/测试/文件/diff/路径），并额外含命令，
 * 这样豁免会直接体现在 factRecall 上（该脚本的事实行分母就是这几类）。
 */
export const MUST_KEEP_CLASSES = ['error', 'test', 'file-line', 'diff', 'path', 'command'];

export function mustKeepClassOf(line) {
  const s = String(line ?? '').trim();
  if (s === '') return null;
  if (RE_MUST_ERROR.test(s)) return 'error';
  if (RE_MUST_TEST.test(s)) return 'test';
  if (RE_MUST_FILE_LINE.test(s)) return 'file-line';
  if (RE_MUST_DIFF.test(s)) return 'diff';
  if (RE_MUST_PATH.test(s)) return 'path';
  if (RE_MUST_CMD.test(s)) return 'command';
  return null;
}

/** step 元信息（工具、参数摘要、结果原文） */
function stepInfosOf(operation) {
  const steps = Array.isArray(operation?.steps) ? operation.steps : [];
  return steps.map((s, si) => {
    const names = Array.isArray(s?.names) && s.names.length > 0 ? s.names : ['tool'];
    const stepSeq = Number.isInteger(s?.stepSeq) ? s.stepSeq : si + 1;
    const args = Array.isArray(s?.callArgs) && s.callArgs.length > 0
      ? s.callArgs.map((c) => String(c?.argsSummary ?? '')).filter((x) => x !== '').join(' | ')
      : '';
    return {
      stepSeq,
      stepIndex: si,
      tool: names.join('+'),
      args,
      resultText: typeof s?.resultText === 'string' ? s.resultText : '',
    };
  });
}

/** 步级报错/成功标记（用于错误-修复链加分） */
function stepSignalsOf(infos) {
  const errorSteps = new Set();
  const successSteps = new Set();
  for (const info of infos) {
    if (/error|fail|exception|traceback|fatal|panic|✗|✘/i.test(info.resultText)) errorSteps.add(info.stepIndex);
    if (/success|passed|wrote|created|updated|done|✓|ok\b/i.test(info.resultText)) successSteps.add(info.stepIndex);
  }
  return { errorSteps, successSteps };
}

/**
 * 收集 op 级候选行（**全局候选池，无 per-step 行数上限**）。
 *
 * - 同一 step 内的重复行由 dedupeLines 去掉；
 * - 跨 step 重复行不进入候选池，记入 duplicates（后续以 [≡ step N] 显式省略）；
 * - 每个候选带 step 来源、首次出现顺序、occurrences；
 * - score = 静态 lineScore + 跨 step/边界/修复链加分 + opts.hints（行为学信号）。
 *
 * @param {{steps?: Array<any>}} operation 注水后的 op
 * @param {{hints?: Record<string, number>}} [opts]
 * @returns {{candidates: Array<object>, duplicates: Array<object>, steps: Array<object>}}
 */
export function collectOpCandidates(operation, opts = {}) {
  const infos = stepInfosOf(operation);
  const hints = opts.hints && typeof opts.hints === 'object' ? opts.hints : null;
  const candidates = [];
  const byKey = new Map();
  const duplicates = [];
  const stepStats = infos.map((info) => ({ ...info, candidateCount: 0, uniqueLineCount: 0, duplicateCount: 0 }));

  for (const info of infos) {
    const lines = dedupeLines(info.resultText).filter((l) => l.trim() !== '');
    stepStats[info.stepIndex].uniqueLineCount = lines.length;
    const stepCands = [];
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const key = lineKeyOf(line);
      const existing = byKey.get(key);
      if (existing) {
        existing.occurrences += 1;
        existing.occurrenceSteps.push(info.stepSeq);
        duplicates.push({ stepIndex: info.stepIndex, stepSeq: info.stepSeq, key, firstStepSeq: existing.stepSeq, text: line });
        stepStats[info.stepIndex].duplicateCount += 1;
        continue;
      }
      const c = {
        text: line,
        key,
        stepIndex: info.stepIndex,
        stepSeq: info.stepSeq,
        lineIndex: li,
        order: candidates.length,
        occurrences: 1,
        occurrenceSteps: [info.stepSeq],
        first: false,
        last: false,
        score: 0,
      };
      candidates.push(c);
      byKey.set(key, c);
      stepCands.push(c);
    }
    if (stepCands.length > 0) {
      stepCands[0].first = true;
      stepCands[stepCands.length - 1].last = true;
    }
    stepStats[info.stepIndex].candidateCount = stepCands.length;
  }

  const { errorSteps, successSteps } = stepSignalsOf(infos);
  const lastStepIndex = infos.length > 0 ? infos[infos.length - 1].stepIndex : -1;
  for (const c of candidates) {
    let score = lineScore(c.text);
    if (c.occurrences > 1) score += 1 + Math.max(0, c.occurrences - 2);
    if (c.first) score += 2; // 该 step 的入口/结论候选
    if (c.last) score += 1; // 该 step 的收尾
    if (c.stepIndex === lastStepIndex && c.lineIndex === 0) score += 2; // 块结论行
    if (errorSteps.has(c.stepIndex) && /error|fail|exception|traceback|fatal|panic/i.test(c.text)) score += 1;
    if (successSteps.has(c.stepIndex)
      && /success|passed|wrote|created|updated|done|✓|ok\b/i.test(c.text)
      && [...errorSteps].some((ei) => ei < c.stepIndex)) {
      score += 2; // 错误被后续 step 修好：保留修复证据
    }
    if (hints) {
      const bonus = Number(hints[c.key]);
      if (Number.isFinite(bonus)) score += bonus;
    }
    c.score = score;
  }
  return { candidates, duplicates, steps: stepStats };
}

/** frame 文本（预算用）：标题/目标/工具链/结论/step 头/来源；正文另算。
 *  结论按「末步首行」保守估计：该行会被结构必选，实际渲染时正文会再出现一次，
 *  这里略微高估 frame 成本 → 预算更保守，不会超预算。 */
function frameTextOf(toolLine, infos, operation) {
  const turn = Number.isInteger(operation?.turn) ? operation.turn : '?';
  const opId = Number.isInteger(operation?.operationId) ? operation.operationId : '?';
  const firstWithArgs = infos.find((i) => i.args !== '');
  const goal = firstWithArgs ? firstWithArgs.tool + ' ' + firstWithArgs.args : (toolLine ? '工具链 ' + toolLine : '（无工具步骤）');
  const lastInfo = infos.length > 0 ? infos[infos.length - 1] : null;
  const lastFirst = lastInfo ? (dedupeLines(lastInfo.resultText).filter((l) => l.trim() !== '')[0] ?? '') : '';
  const conclusion = lastFirst !== ''
    ? '末步 ' + lastInfo.tool + '：' + lastFirst
    : (infos.length > 0 ? String(infos.length) + ' 个 step 完成' : '');
  const lines = ['[操作块摘要 turn ' + String(turn) + ' · 操作 ' + String(opId) + ']'];
  lines.push('子目标: ' + goal);
  if (toolLine) lines.push('工具链: ' + toolLine);
  if (conclusion !== '') lines.push('结论: ' + conclusion);
  for (const info of infos) {
    lines.push('- step ' + info.stepSeq + ' · ' + info.tool + (info.args ? ' · ' + info.args : ''));
  }
  lines.push('(来源: 确定性摘要 · 全局面价)');
  return lines.join('\n');
}

/**
 * 全局选择：按 score 降序（同分按首现顺序）在**经济预算**内选行。
 *
 * 预算不是固定行数，而是由折叠经济门槛推导：
 *   summaryTokens ≤ shadowTokens − foldMinSavingTokens
 * 其中 shadowTokens 由调用方给出（生产用 op.steps[].resultChars 估算）。
 * 未提供 shadowTokens 时退化为「全选」，供 4B 提示素材/离线工具使用。
 *
 * @param {{operation?: object}} [opts] operation 仅用于 frame 的 turn/opId 估算，可缺省
 * @returns {{selected: Set<object>, stats: object}}
 */
export function selectOpCandidates(collected, opts = {}) {
  const candidates = Array.isArray(collected?.candidates) ? collected.candidates : [];
  const infos = Array.isArray(collected?.steps) ? collected.steps : [];
  const toolLine = String(opts.toolLine ?? '');
  const shadowTokens = Number.isInteger(opts.shadowTokens) && opts.shadowTokens > 0 ? opts.shadowTokens : 0;
  const foldMinSaving = Number.isInteger(opts.foldMinSavingTokens) && opts.foldMinSavingTokens >= 0 ? opts.foldMinSavingTokens : 64;
  const minSavingRatio = Number.isFinite(opts.minSavingRatio) && opts.minSavingRatio >= 0 && opts.minSavingRatio < 1 ? opts.minSavingRatio : 0.8;
  const selected = new Set();
  // 结论行（最后一个 step 的首个候选）是结构必选：摘要不能没有结论。
  const lastStepIndex = infos.length > 0 ? infos[infos.length - 1].stepIndex : -1;
  for (const c of candidates) {
    if (c.stepIndex === lastStepIndex && c.lineIndex === 0) selected.add(c);
  }
  // 必保类事实行：即使超预算也保留（压缩压力落在散文/步骤行上）。仍计入预算核算 → 总量可控。
  const mustKeepByClass = {};
  const enabledClasses = new Set(Array.isArray(opts.mustKeepClasses) && opts.mustKeepClasses.length > 0 ? opts.mustKeepClasses : MUST_KEEP_CLASSES);
  for (const c of candidates) {
    if (selected.has(c)) continue;
    const cls = mustKeepClassOf(c.text);
    if (cls === null || !enabledClasses.has(cls)) continue;
    selected.add(c);
    mustKeepByClass[cls] = (mustKeepByClass[cls] ?? 0) + 1;
  }
  const mustKeep = Object.values(mustKeepByClass).reduce((n, v) => n + v, 0);
  if (shadowTokens <= 0) {
    for (const c of candidates) selected.add(c);
    return { selected, stats: { shadowTokens: 0, budgetTokens: 0, frameTokens: 0, selected: selected.size, candidates: candidates.length, mustKeep, mustKeepByClass, mode: 'no-budget-all' } };
  }
  // 经济预算 = max(固定门槛, 比例目标)：折叠至少要省 foldMinSavingTokens，
  // 且至少省 shadowTokens * minSavingRatio——后者是压缩目标，不是 per-step 行数约束。
  const requiredSaving = Math.max(foldMinSaving, Math.ceil(shadowTokens * minSavingRatio));
  const budgetTokens = Math.max(0, shadowTokens - requiredSaving);
  const frameText = frameTextOf(toolLine, infos, opts.operation);
  const frameChars = frameText.length;
  let bodyChars = 0;
  for (const c of candidates) if (selected.has(c)) bodyChars += c.text.length + 1;
  const sorted = candidates
    .filter((c) => !selected.has(c))
    .sort((a, b) => (b.score - a.score) || (a.order - b.order));
  for (const c of sorted) {
    const nextChars = bodyChars + c.text.length + 1;
    if (estimateTextTokens(frameChars + nextChars) <= budgetTokens) {
      selected.add(c);
      bodyChars = nextChars;
    }
  }
  return {
    selected,
    stats: {
      shadowTokens,
      budgetTokens,
      minSavingRatio,
      requiredSavingTokens: requiredSaving,
      frameTokens: estimateTextTokens(frameChars),
      selected: selected.size,
      candidates: candidates.length,
      mustKeep,
      mustKeepByClass,
      mode: 'budget',
    },
  };
}

/**
 * 构建 op 级摘要材料（4B 提示素材 + 确定性成文来源）。
 *
 * 与旧设计的区别：没有 per-step 行数上限；选行在**全局候选池**上按 MI 先验 + 行为学 hints
 * 排序，预算由折叠经济门槛推导（shadowTokens − foldMinSavingTokens），而不是固定 8 行/步。
 * 未入选的行不会静默消失：同 step 内以「… 省略 K 行（低 MI 先验）」显式标注，
 * 跨 step 重复以 [≡ step N] 显式标注。
 *
 * @param {{steps?: Array<any>}} operation 注水后的 op
 * @param {{shadowTokens?: number, foldMinSavingTokens?: number, minSavingRatio?: number, hints?: Record<string, number>}} [opts]
 * @returns {{toolLine:string, steps:Array<{stepSeq:number, tool:string, args:string, digest:string}>, text:string, stats:object}}
 */
export function buildOpDigest(operation, opts = {}) {
  const infos = stepInfosOf(operation);
  const collected = collectOpCandidates(operation, { hints: opts.hints });
  const counts = new Map();
  for (const info of infos) {
    for (const name of info.tool.split('+')) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const toolLine = [...counts.entries()].map(([n, c]) => n + '×' + c).join(' → ');
  const { selected, stats: selStats } = selectOpCandidates(collected, {
    toolLine,
    shadowTokens: opts.shadowTokens,
    foldMinSavingTokens: opts.foldMinSavingTokens,
    minSavingRatio: opts.minSavingRatio,
    mustKeepClasses: opts.mustKeepClasses,
    operation,
  });
  const duplicateByStep = new Map();
  for (const d of collected.duplicates) duplicateByStep.set(d.stepIndex + '\u0000' + d.key, d);
  const candidateByKey = new Map(collected.candidates.map((c) => [c.key, c]));
  const stepsOut = [];
  let omittedTotal = 0;
  let selectedTotal = 0;
  for (const info of infos) {
    const lines = dedupeLines(info.resultText).filter((l) => l.trim() !== '');
    const outLines = [];
    let omitted = 0;
    for (const line of lines) {
      const key = lineKeyOf(line);
      const dup = duplicateByStep.get(info.stepIndex + '\u0000' + key);
      if (dup) {
        const first = candidateByKey.get(key);
        if (first && selected.has(first)) {
          outLines.push('[≡ step ' + String(first.stepSeq) + ']');
        } else {
          omitted += 1;
        }
        continue;
      }
      const c = candidateByKey.get(key);
      if (c && selected.has(c)) {
        outLines.push(c.text);
        selectedTotal += 1;
      } else {
        omitted += 1;
      }
    }
    omittedTotal += omitted;
    if (omitted > 0) outLines.push('… 省略 ' + omitted + ' 行（低 MI 先验）');
    stepsOut.push({ stepSeq: info.stepSeq, tool: info.tool, args: info.args, digest: outLines.join('\n') });
  }
  const parts = [];
  const firstWithArgs = infos.find((i) => i.args !== '');
  const goal = firstWithArgs ? firstWithArgs.tool + ' ' + firstWithArgs.args : (toolLine ? '工具链 ' + toolLine : '（无工具步骤）');
  parts.push('子目标: ' + goal);
  if (toolLine) parts.push('工具链: ' + toolLine);
  for (const st of stepsOut) {
    const head = '- step ' + st.stepSeq + ' · ' + st.tool + (st.args ? ' · ' + st.args : '');
    parts.push(head + (st.digest ? '\n  ' + st.digest.split('\n').join('\n  ') : ''));
  }
  const text = parts.join('\n');
  const shadowChars = infos.reduce((sum, i) => sum + i.resultText.length, 0);
  return {
    toolLine,
    steps: stepsOut,
    text,
    stats: {
      candidates: collected.candidates.length,
      selected: selectedTotal,
      omitted: omittedTotal,
      duplicates: collected.duplicates.length,
      shadowChars,
      summaryChars: text.length,
      shadowTokens: Number.isInteger(opts.shadowTokens) ? opts.shadowTokens : null,
      foldMinSavingTokens: Number.isInteger(opts.foldMinSavingTokens) ? opts.foldMinSavingTokens : 64,
      minSavingRatio: Number.isFinite(opts.minSavingRatio) ? opts.minSavingRatio : 0.8,
      mustKeep: selStats?.mustKeep ?? 0,
      mustKeepByClass: selStats?.mustKeepByClass ?? {},
    },
  };
}

/** 兼容旧名：buildOperationDigest === buildOpDigest */
export const buildOperationDigest = buildOpDigest;

/**
 * 兼容旧 API：把 digest.steps 里跨 step 重复的完整行写成 [≡ step N]。
 * 新引擎 buildOpDigest 已内建跨 step 去重；此函数仅供旧开关/旧脚本使用。
 */
export function dedupeDigestStepsAcrossSteps(steps) {
  const seen = new Map();
  const out = [];
  const stats = { selectedLines: 0, uniqueLines: 0, duplicateLines: 0, duplicateChars: 0 };
  for (const st of Array.isArray(steps) ? steps : []) {
    const body = String(st?.digest ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');
    const outLines = [];
    for (const line of body) {
      stats.selectedLines += 1;
      const key = line.trim().replace(/\s+/g, ' ');
      const first = seen.get(key);
      if (first !== undefined) {
        stats.duplicateLines += 1;
        stats.duplicateChars += line.length;
        outLines.push('[≡ step ' + String(first) + ']');
      } else {
        seen.set(key, Number.isInteger(st?.stepSeq) ? st.stepSeq : 0);
        outLines.push(line);
      }
    }
    out.push({ ...st, digest: outLines.join('\n') });
  }
  stats.uniqueLines = seen.size;
  return { steps: out, stats };
}
