/**
 * lib/token-estimate.js — 字符→token 确定性估算（零依赖纯函数）。
 *
 * 口径与 ca-v7 lib/token-estimate.js 一致（镜像 dsh token-meter 的文本块启发式）：
 *   文本块 tokens = ceil(字符 / 4) + 4（BLOCK_OVERHEAD），消息 = 各块之和 + 4（role framing）。
 * 折叠经济门槛（saving = shadowed − framed）两侧同口径，避免「字符显示省、token 实际不省」。
 */

/** 每 token 字符数（启发式，与 dsh token-meter 对齐；**经济口径**，中文会低估，勿用于上下文预算） */
export const CHARS_PER_TOKEN = 4;

/**
 * 上下文预算用的每 token 字符数（qwen3-4b 实测标定，取比实测更保守的值）：
 *   纯中文 1.39 · 纯 ASCII（路径/代码）2.43 · 混合 markdown 1.93
 * 取 1.3 / 2.2 ⇒ 各类都留有 ≈7%~10% 余量，保证是真实 token 的**上界**。
 */
export const CJK_CHARS_PER_TOKEN = 1.3;
export const ASCII_CHARS_PER_TOKEN = 2.2;

/**
 * 发送前预算用的**保守** token 估算（CJK 感知）。
 *
 * 为什么不复用 estimateTextTokens：那是与宿主 token-meter 对齐的**经济口径**（chars/4），
 * 对中文低估 ≈2.1×（实测 19,734 中文字符 → estimateTextTokens 4,933 / 后端真实 10,427）。
 * 用它当「4B 上下文预算」会让真实 prompt 达到预算的 2 倍 ⇒ 撞 num_ctx 报 500
 * （2026-10-11 线上 14 条 `Context size has been exceeded` 的根因）。
 * 本函数只用于「能不能发出去」的判断；经济门槛继续用 estimateTextTokens（两侧同口径）。
 * @param {string|number} textOrChars
 * @returns {number} 真实 token 的保守上界
 */
export function estimatePromptTokens(textOrChars) {
  const s = typeof textOrChars === 'number' ? '' : String(textOrChars ?? '');
  if (s === '' && typeof textOrChars === 'number') return Math.ceil(Number(textOrChars) / CHARS_PER_TOKEN) + TEXT_BLOCK_OVERHEAD;
  let cjk = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x3000 && c <= 0x303f) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff)
      || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef) || (c >= 0x20000 && c <= 0x2ffff)) cjk += 1;
  }
  const other = s.length - cjk;
  return Math.ceil(cjk / CJK_CHARS_PER_TOKEN) + Math.ceil(other / ASCII_CHARS_PER_TOKEN) + TEXT_BLOCK_OVERHEAD;
}
/** 文本块固定开销 */
export const TEXT_BLOCK_OVERHEAD = 4;
/** 消息 role framing 开销 */
export const MESSAGE_FRAMING_OVERHEAD = 4;

/**
 * 文本（或字符数）→ token 估算：ceil(chars / 4) + 4。
 * @param {string|number} textOrChars 文本或字符数（非法数值按字符串长度）
 * @returns {number} 非负整数
 */
export function estimateTextTokens(textOrChars) {
  const n = Number(textOrChars);
  const chars = Number.isFinite(n) && n >= 0 ? n : String(textOrChars ?? '').length;
  return Math.ceil(chars / CHARS_PER_TOKEN) + TEXT_BLOCK_OVERHEAD;
}

/**
 * saved token 口径：max(0, rawTokens − renderedTokens)。
 * @param {number} rawChars 原文字符数
 * @param {number} renderedChars 摘要字符数
 * @returns {number}
 */
export function estimateSavedTokens(rawChars, renderedChars) {
  return Math.max(0, estimateTextTokens(rawChars) - estimateTextTokens(renderedChars));
}

/**
 * 单条消息 token 估算（文本块 = ceil(len/4)+4，非文本块按 JSON 长度，末尾 +4 role framing）。
 * @param {{content?: Array<any>}} message
 * @returns {number}
 */
export function estimateMessageTokens(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  let tokens = 0;
  for (const b of blocks) {
    if (b && b.type === 'text') tokens += estimateTextTokens(String(b.text ?? ''));
    else tokens += Math.ceil(JSON.stringify(b ?? {}).length / CHARS_PER_TOKEN) + TEXT_BLOCK_OVERHEAD;
  }
  return tokens + MESSAGE_FRAMING_OVERHEAD;
}

/**
 * 纯文本折叠摘要的 framed token 估算（= estimateTextTokens(text) + role framing）。
 * @param {string} text
 * @returns {number}
 */
export function estimateFoldTextTokens(text) {
  return estimateTextTokens(text) + MESSAGE_FRAMING_OVERHEAD;
}

/**
 * 整请求字符数（消息数组；内容块文本/JSON 双口径）。
 * @param {Array<any>} messages
 * @returns {number}
 */
export function countMessagesChars(messages) {
  let total = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    const blocks = Array.isArray(m?.content) ? m.content : [];
    for (const b of blocks) {
      if (b && typeof b.text === 'string') total += b.text.length;
      else total += JSON.stringify(b ?? {}).length;
    }
  }
  return total;
}
