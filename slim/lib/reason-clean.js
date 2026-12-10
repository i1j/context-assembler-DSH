/**
 * lib/reason-clean.js — affair 层「一级数据清洗」（确定性、零依赖、纯函数）。
 *
 * 口径来源：docs/process/DESIGN-AFFAIR-LAYER-2026-10-12.md §12.7 / §12.8.5（2026-10-12 用户裁定）。
 *   1. 去引用：代码围栏、inline code、文件路径、行号引用、长十六进制串（只删引用，不改语义）。
 *   2. 去纯导航句：Let me read / Let me check 一类无目标的动作句。
 *   3. 动作句豁免：含具体宾语（引号内容 / 动词+标识符 / 路径或行号证据）的动作句**保留**。
 *   4. 保守默认：未命中规则的句子原样保留；宁可多留，不丢目标。
 *
 * 不变量：
 *   - 幂等：clean(clean(x)) === clean(x)；
 *   - 不引入新信息、不改写句子内容（只做删除与空白归一）；
 *   - 判定在清洗前做（路径/标识符正是「具体宾语」的证据，先判后删）。
 *
 * 实测（12 会话 / 452 turn / 10225 step）：
 *   - 去引用省 17% 字符（围栏 3.5% + inline 9.2% + 路径 5.8% + 行号 0.2%）；
 *   - 动作句 60,723 条，其中 20.4% 含具体宾语 ⇒ 豁免保留，79.6% 为纯导航句 ⇒ 删。
 */

/** 清洗口径版本（进入材料指纹；口径变化必须 bump，旧缓存作废） */
export const REASON_CLEAN_VERSION = 1;

/** 反引号（避免源码里出现裸反引号，围栏/inline code 正则用它拼装） */
const BT = String.fromCharCode(96);

const FENCE_SRC = BT + BT + BT + '[\\s\\S]*?' + BT + BT + BT;
const INLINE_SRC = BT + '[^' + BT + '\\n]{1,200}' + BT;
/** 文件路径：多段分隔路径，或带常见扩展名的文件名 */
const PATH_SRC = '(?:[\\w.@-]+\\/)+[\\w.@-]+|\\b[\\w-]+\\.(?:js|mjs|cjs|ts|tsx|py|md|json|ya?ml|sh|sql|html|css|txt|log)\\b';
/** 行号引用：line 123 / lines 100-170 / line 42~50 */
const LINEREF_SRC = '\\b(?:lines?|line)\\s*\\d+(?:\\s*[-\\u2013~]\\s*\\d+)?';
/** 长十六进制串 / 哈希 */
const HEX_SRC = '\\b[0-9a-f]{7,40}\\b';

const RE_FENCE = new RegExp(FENCE_SRC, 'g');
const RE_INLINE = new RegExp(INLINE_SRC, 'g');
const RE_PATH = new RegExp(PATH_SRC, 'g');
const RE_LINEREF = new RegExp(LINEREF_SRC, 'gi');
const RE_HEX = new RegExp(HEX_SRC, 'gi');
const RE_PATH_ONE = new RegExp(PATH_SRC);
const RE_LINEREF_ONE = new RegExp(LINEREF_SRC, 'i');

/** 纯导航句前缀（与 op-split 的 pivot 词不同：这里只认「动作意图」句） */
const NAV_PREFIX = /^(?:Let me|Now let me|Let's|I'll|I will|Now I'll|Run|Read|Edit|Check|Grep|Search|Write|Apply|Then |Next,? (?:I|let)|Now (?:I |let)|OK,? (?:I|let)|Alright|Also,? (?:I|let)|Then,? (?:I|let))/i;
/** 目标动词白名单（与标识符同现即视为含具体目标） */
const TARGET_VERB = /\b(?:implement|add|fix|refactor|rename|remove|delete|migrate|switch|wire|patch|update|write|create|drop|extend|split|merge|install|register|expose)\b/i;
/** 标识符（≥4 字符的字母数字下划线词） */
const IDENT = /\b[A-Za-z_][A-Za-z0-9_]{3,}\b/;
/** 引号内容（中英文引号） */
const QUOTED = /["'\u201c\u201d\u2018\u2019][^"'\u201c\u201d\u2018\u2019\n]{2,60}["'\u201c\u201d\u2018\u2019]/;

/** 空白归一：CRLF 归一、行内多空白压一、连续空行压一段 */
export function normalizeWhitespace(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

/** 去引用：只删引用，不改语义（围栏 / inline code / 路径 / 行号 / 长 hex） */
export function stripCitations(text) {
  return String(text ?? '')
    .replace(RE_FENCE, ' ')
    .replace(RE_INLINE, ' ')
    .replace(RE_PATH, ' ')
    .replace(RE_LINEREF, ' ')
    .replace(RE_HEX, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 句子切分：句末标点后空白 + 换行 */
export function splitSentences(text) {
  const out = [];
  for (const part of String(text ?? '').split(/(?<=[。！？])|(?<=[.!?])\s+|\n+/)) {
    const s = part.trim();
    if (s) out.push(s);
  }
  return out;
}

/**
 * 是否含具体宾语（动作句豁免判据）。**在清洗前判定。**
 *
 * 判据只有两条：引号内容；或「目标动词 + 标识符」。
 * 路径/行号**不算**豁免证据——「Let me read the file at src/x.js」是纯导航，正是要删的对象
 * （路径随后由 stripCitations 清掉）。实测见 §12.8.5：动作句 20.4% 命中豁免。
 */
export function hasConcreteObject(sentence) {
  const s = String(sentence ?? '');
  if (!s) return false;
  if (QUOTED.test(s)) return true;
  if (TARGET_VERB.test(s) && IDENT.test(s)) return true;
  return false;
}

/** 是否含引用证据（路径/行号；仅用于统计，不作豁免） */
export function hasCitationEvidence(sentence) {
  const s = String(sentence ?? '');
  if (!s) return false;
  return RE_PATH_ONE.test(s) || RE_LINEREF_ONE.test(s);
}

/** 是否纯导航动作句（动作前缀且无具体宾语） */
export function isNavigationalSentence(sentence) {
  const s = String(sentence ?? '').trim();
  if (!s) return false;
  if (!NAV_PREFIX.test(s)) return false;
  return !hasConcreteObject(s);
}

/**
 * 一级清洗主入口。
 * @param {string|undefined|null} text reasoning 原文（空值安全，返回空文本）
 * @param {{keepNavigational?: boolean}} [opts] keepNavigational=true 时只去引用、不删导航句
 * @returns {{text: string, stats: {version: number, inChars: number, outChars: number, sentences: number, kept: number, dropped: number, droppedNavigational: number, droppedEmpty: number, droppedDuplicate: number}}}
 */
export function cleanReasoningText(text, opts = {}) {
  const src = normalizeWhitespace(text);
  const sentences = splitSentences(src);
  const keep = [];
  const seen = new Set();
  let droppedNavigational = 0;
  let droppedEmpty = 0;
  let droppedDuplicate = 0;
  for (const s of sentences) {
    if (opts.keepNavigational !== true && isNavigationalSentence(s)) {
      droppedNavigational += 1;
      continue;
    }
    const cleaned = stripCitations(s);
    if (!cleaned) {
      droppedEmpty += 1;
      continue;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) {
      droppedDuplicate += 1;
      continue;
    }
    seen.add(key);
    keep.push(cleaned);
  }
  const outText = keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    text: outText,
    stats: {
      version: REASON_CLEAN_VERSION,
      inChars: src.length,
      outChars: outText.length,
      sentences: sentences.length,
      kept: keep.length,
      dropped: sentences.length - keep.length,
      droppedNavigational,
      droppedEmpty,
      droppedDuplicate,
    },
  };
}

/** 只出统计、不出文本（分诊用；口径与 cleanReasoningText 一致） */
export function cleanStats(text, opts = {}) {
  return cleanReasoningText(text, opts).stats;
}

/**
 * 一轮的 affair 提取材料（§12.6.3 语境层 + §12.8.4 档 S 直入口径）。
 *
 * 结构：用户指令逐字 + op 地图（每 op 一行）+ 各 op 清洗后 reasoning。
 * **不含工具结果原文与工具参数原文**（§12.7.1：它们占 op 材料 73%，且不是判据）。
 *
 * @param {{userText?: string, ops?: Array<{id?: number|string, kind?: string, tools?: string[], steps?: Array<{reasoning?: string}>}>, mapPreviewChars?: number, keepNavigational?: boolean}} input
 * @returns {{text: string, stats: {opCount: number, rawChars: number, cleanChars: number, droppedNavigational: number, mapChars: number}}}
 */
export function assembleTurnMaterialText(input = {}) {
  const userText = String(input.userText ?? '').trim();
  const ops = Array.isArray(input.ops) ? input.ops : [];
  const previewChars = Number.isInteger(input.mapPreviewChars) ? input.mapPreviewChars : 60;
  const parts = [];
  let rawChars = 0;
  let cleanChars = 0;
  let droppedNavigational = 0;
  const mapLines = [];
  const bodyLines = [];
  ops.forEach((op, idx) => {
    const id = op?.id ?? idx + 1;
    const kind = String(op?.kind ?? 'tool');
    const steps = Array.isArray(op?.steps) ? op.steps : [];
    const tools = Array.isArray(op?.tools) ? op.tools.slice(0, 4).join(',') : '';
    let preview = '';
    const firstClean = cleanReasoningText(String(steps[0]?.reasoning ?? ''), { keepNavigational: input.keepNavigational === true }).text;
    preview = firstClean.replace(/\s+/g, ' ').slice(0, previewChars);
    mapLines.push('#' + id + ' ' + kind + ' steps=' + steps.length + ' tools=' + (tools || '-') + ' :: ' + preview);
    for (const st of steps) {
      const raw = String(st?.reasoning ?? '');
      if (!raw) continue;
      rawChars += raw.length;
      const res = cleanReasoningText(raw, { keepNavigational: input.keepNavigational === true });
      cleanChars += res.text.length;
      droppedNavigational += res.stats.droppedNavigational;
      if (res.text) bodyLines.push(res.text);
    }
  });
  if (userText) parts.push('[用户指令] ' + userText);
  if (mapLines.length) parts.push('[操作地图]\n' + mapLines.join('\n'));
  if (bodyLines.length) parts.push('[推理材料]\n' + bodyLines.join('\n'));
  const text = parts.join('\n\n').trim();
  return {
    text,
    stats: { opCount: ops.length, rawChars, cleanChars, droppedNavigational, mapChars: mapLines.join('\n').length },
  };
}
