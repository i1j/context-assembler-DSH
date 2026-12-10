/**
 * lib/query-normalize.js — 从真实用户消息里抽“语义问题”，用于 OV 检索。
 *
 * 为什么需要：用户消息常带工具指令（“先运行 bash …，然后…”）、输出约束
 * （“不要调用工具”“只回答一句”）。这些词会污染 embedding，把 OV 召回拉到
 * 工具/运维记忆上。这里只做确定性清洗，不调用 LLM。
 *
 * 纪律：清洗后过短（<2 字符）→ 回退原文；只用于检索，不改用户消息、不改回答。
 */

const TOOL_PREFIX_RE = /^(?:先|请先)?(?:运行|执行)(?:一下)?\s*(?:bash|shell|命令|终端)?[^，,。；;\n]*[，,。；;]\s*(?:然后|再|之后)?\s*/u;
const NO_TOOL_RE = /^不要(?:调用|使用)(?:任何|其他|其它)?工具\s*[：:，,。；;\s]*/u;
const ONLY_FROM_RE = /^只根据[^，,。；;\n]*[，,。；;]\s*/u;
const ANSWER_PREFIX_RE = /^回答\s*/u;
const TRAILING_NONE_RE = /[；;]\s*如果没有[^。；;\n]*[。；;]?\s*$/u;
const TRAILING_ONLY_ANSWER_RE = /\s*只(?:回答|回复)[^。；;\n]*[。；;]?\s*$/u;
const SPACE_RE = /\s+/g;

/**
 * @param {unknown} raw 真实用户消息
 * @param {{maxChars?:number}} [opts]
 * @returns {string} 语义检索 query；清洗后过短则回退原文
 */
export function semanticQueryOf(raw, opts = {}) {
  const original = String(raw ?? '').replace(SPACE_RE, ' ').trim();
  if (!original) return '';
  let s = original;
  s = s.replace(TOOL_PREFIX_RE, '');
  s = s.replace(NO_TOOL_RE, '');
  s = s.replace(ONLY_FROM_RE, '');
  s = s.replace(ANSWER_PREFIX_RE, '');
  s = s.replace(TRAILING_NONE_RE, '');
  s = s.replace(TRAILING_ONLY_ANSWER_RE, '');
  s = s.replace(/^[：:，,。；;\s]+/u, '').replace(/\s+/g, ' ').trim();
  const max = Number.isFinite(opts.maxChars) ? Math.max(20, opts.maxChars) : 300;
  const out = s.length > max ? s.slice(0, max) : s;
  return out.length >= 2 ? out : original.slice(0, max);
}
