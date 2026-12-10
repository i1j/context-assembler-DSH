/**
 * lib/op-slim/op-split.js — 操作边界识别（精简版，纯函数零依赖）。
 *
 * 术语（沿用 ca-v7 docs/CA-V7-7.2-本地知识层设计.md §4.4）：
 *   对话轮(turn) = 一个或多个操作；操作(operation) = 一个或多个 step；step = 单次推理 + 工具往返。
 *
 * 边界规则（2026-08-20 在 213 会话 / 562 turn 标定，与 ca-v7 lib/operation-split.js 逐字一致）：
 *   边界(step N) = F2 ∨ F3 ∨ F4(K)：
 *     - F2：step N+1 的 reasoning 首句命中 pivot 正则（中英两套）
 *     - F3：step N+1 无工具调用（decide/fin）
 *     - F4：当前操作 step 数达 K（默认 maxOpSize=8）强制闭合
 *     - F1 工具切换已剔除（3518 次切换太噪，非边界信号）
 *
 * 本模块只做纯判定；调用方保证在「已有上一 step」时调用（轮内首个 step 永不触发边界）。
 */

/** 默认操作 step 上限 K */
export const DEFAULT_MAX_OP_SIZE = 8;

/** 默认操作原始结果字符上限（F5）：防止极端大 op 拖到闭合才折叠；0 = 关闭。 */
export const DEFAULT_MAX_OP_RESULT_CHARS = 131072;

/** EN pivot 正则（与 ca-v7 calib3.PIVOT_STRONG 逐字一致，re.I） */
const PIVOT_STRONG = /^(Now|Next|Let me|So |And now|Finally|To sum|In (the )?end|Confirmed|Key (finding|takeaway)|Important|Actually|Note that|Final|Interesting|Excellent|Done|Great|Perfect|Good|The regression|20\/20|Yes)/i;

/** ZH pivot 正则（与 ca-v7 calib3.PIVOT_ZH 逐字一致） */
const PIVOT_ZH = /^(接下来|现在|然后|最后|综上|总结|确认|关键|重点|首先|其次|同时|另外|针对|关于|因此|所以|由此|先|好|行)/i;

/**
 * 提取 reasoning 首句（去 \r、压空白、首个 ≥6 字符句子）。
 * @param {string} text
 * @returns {string}
 */
export function firstSentence(text) {
  let t = String(text ?? '').trim().replace(/\r/g, ' ');
  t = t.replace(/\s+/g, ' ');
  for (const s of t.split(/(?<=[.!?。！？])\s+/)) {
    if (s.trim().length >= 6) return s.trim();
  }
  return '';
}

/**
 * F2 主信号：首句命中任一 pivot 正则。
 * @param {string} firstSentenceText
 * @returns {boolean}
 */
export function isPivot(firstSentenceText) {
  const s = String(firstSentenceText ?? '');
  return PIVOT_STRONG.test(s) || PIVOT_ZH.test(s);
}

/**
 * 判定边界：F2 ∨ F3 ∨ F4(K) ∨ F5(原始结果字符数)。
 * @param {object} input
 * @param {{tools?: string[]}} [input.prevStep] 上一 step 工具集（F1 剔除后仅作上下文保留）
 * @param {{tools?: string[], firstSentence?: string}} input.nextStep step N+1 的工具集与 reasoning 首句
 * @param {number} [input.opSteps] 当前操作已累计 step 数
 * @param {number} [input.maxOpSize] 操作 step 上限 K
 * @param {number} [input.opResultChars] 当前操作已累计工具结果字符数
 * @param {number} [input.maxOpResultChars] 操作原始结果字符上限；0 = 关闭 F5
 * @returns {boolean}
 */
export function shouldSplitOperation({ prevStep, nextStep, opSteps = 0, maxOpSize = DEFAULT_MAX_OP_SIZE, opResultChars = 0, maxOpResultChars = DEFAULT_MAX_OP_RESULT_CHARS } = {}) {
  const tools = nextStep?.tools ?? [];
  const firstSentenceText = nextStep?.firstSentence ?? '';
  const f2 = isPivot(firstSentenceText);
  const f3 = tools.length === 0;
  const f4 = opSteps >= maxOpSize;
  const f5 = Number.isFinite(maxOpResultChars) && maxOpResultChars > 0 && opResultChars >= maxOpResultChars;
  return f2 || f3 || f4 || f5;
}
