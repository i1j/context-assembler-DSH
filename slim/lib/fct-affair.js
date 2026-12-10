/**
 * lib/fct-affair.js — Fct 多事务 OODA 契约（v3-multi-affair-ooda）的纯函数移植。
 *
 * 权威来源：ca-v7/lib/fct-ooda.js（Hermes ca/fct_multi_affair.py:25 + 决策 44/45）。
 * 移植范围：**只搬契约与纯函数**（parse/format/hdl 兜底/prompt 文案），不搬队列与缓存——
 * 与 ca-v7 逐字同形，避免出现第五套字段。
 *
 * 契约（FCT_FORMAT_V3）：
 *   {"affairs":[{"hdl":"事务短名(≤30字,禁代码符号名)","turns":[N],
 *                "ooda":{"现象与问题":[],"背景与约束":[],"决策与方案":[],"后续行动":[]}}]}
 * 要点：affairs 是数组（一个 turn 可含多个独立事务，宁多勿少）；四键必全、值可为空数组；
 * 禁止 changes 字段与状态标签（阶段键本身就是变更记录）。
 *
 * 粒度映射（2026-10-09 用户裁定）：
 *   step → STEP_OODA（确定性 step 行）；op → operation_summaries；
 *   **phase/Gst = 一个 affair（一条 OODA 循环）**；turn → affairs 聚合 → turn_stream（Elm='affair'）。
 */

import { escapeInnerQuotes, salvageJsonArrayPrefix } from './json-repair.js';

/** OODA 四段键（权威顺序，值均为 string 数组） */
export const FCT_OODA_KEYS = ['现象与问题', '背景与约束', '决策与方案', '后续行动'];
/** v3 多事务 OODA 契约标记（对齐 ca-v7 fct-ooda.js FCT_FORMAT_V3） */
export const FCT_FORMAT_V3 = 'v3-multi-affair-ooda';
/** 单阶段（phase/Gst）契约标记：一个 affair */
export const PHASE_AFFAIR_FORMAT = 'v1-phase-affair';
/** 确定性兜底产物的格式标记（2026-10-15 质量审计）：明确不是 4B 契约产物，消费侧可过滤。 */
export const DETERMINISTIC_AFFAIR_FORMAT = 'v1-deterministic';
/** hdl 短名上限（对齐 ca-v7 FCT_HDL_MAX；prompt 文案仍写 ≤30 字） */
export const FCT_HDL_MAX = 30;

const NL = String.fromCharCode(10);

const CJK_RE = /[\u4e00-\u9fff]/;
/** 脏 hdl 判据（2026-10-11 §5-4 质量清洗）：工具回显 / 代码围栏 / JSON·代码片段 / 文件名。 */
const HDL_CODE_RE = /(?:```|\btool-call\b|\{\s*"|=>|<[a-z/]|\b(?:const|let|var|function|await|import|export|return|def|class)\b|^\s*[{[]|;\s*$|[\w.-]+\.(?:js|ts|mjs|cjs|json|md|ya?ml|py|sh|toml|txt|log|css|html)\b)/i;

/** 代码 / 工具回显候选（hdl 与「散文」提取共用判据）。 */
export function codeLikeText(value) {
  return HDL_CODE_RE.test(String(value ?? '').replace(/\s+/g, ' ').trim());
}

/**
 * 句子 → 短语（2026-10-11 质量清洗）：deterministic 的 hdl 取自助手消息**首行（整句）**，
 * 直接截 20 字会留下残片（实测「改完了，WSL 侧已经**热生效**（没」）。
 * 处理：剥 markdown 标记 → 在未闭合括号/引号处截断 → 去掉尾部悬空标点与连接符。
 */
export function tidyHdlPhrase(value) {
  let t = String(value ?? '').replace(/[*`_~]/g, '').replace(/\s+/g, ' ').trim();
  for (const [open, close] of [['（', '）'], ['(', ')'], ['「', '」'], ['《', '》'], ['【', '】'], ['“', '”']]) {
    const i = t.indexOf(open);
    if (i > 0 && t.indexOf(close, i) < 0) t = t.slice(0, i).trim();
  }
  return t.replace(/[，,、；;：:·—\-–~\s]+$/, '').trim();
}

/**
 * hdl 候选清洗（2026-10-11 §5-4）：合格 → 中文语义短名（≤FCT_HDL_MAX）；不合格 → ''（调用方继续找下一个候选）。
 * 规则：工具回显、代码围栏、JSON/代码片段、文件名、纯英文标识符一律不是短名；
 * 剥掉 markdown/气泡包装（`[继续完成]` → `继续完成`）；整句按首个句读截断后再判定。
 */
export function cleanHdl(candidate) {
  let s = String(candidate ?? '').replace(/\s+/g, ' ').trim();
  if (s === '') return '';
  // 气泡/标题包装：[继续完成] → 继续完成；未闭合的开头括号也剥掉（4B 回显常被截断）。
  s = s.replace(/^\[([^\[\]]{2,40})\]$/, '$1').trim();
  s = s.replace(/^[#>\-*\s]+/, '').replace(/^\[+/, '').replace(/\s*\]+$/, '').trim();
  // 行内反引号 = markdown 代码片段（`**是，ctx 里的 L1 全部是 \`determinist`）：整条不合格。
  if (s === '' || !CJK_RE.test(s) || s.includes('\u0060')) return '';
  if (HDL_CODE_RE.test(s)) return '';
  // 前导 ASCII（hash / `(HEAD -> main)` / 序号）会把中文挤出 20 字窗口 ⇒ 先剥到首个中文再截断。
  // 不做这步时，`f8c46f09 (HEAD -> main) 压缩提示词输出格式…` 会因「前 20 字无中文」被整条丢弃（实测回退成 事务N）。
  // 顺序纪律：先过 HDL_CODE_RE（文件名/工具回显照旧拒绝），再剥前导 ASCII。
  const cjkLead = s.replace(/^[^\u4e00-\u9fff]+/, '');
  const base = CJK_RE.test(cjkLead) ? cjkLead : s;
  // 整句 → 取首个句读/标签冒号前的短头（`结论: 末步 run_code …` → `结论`）。
  let head = base.split(/[。！？；!?;:：]/)[0].trim();
  if (head === '') head = s;
  head = tidyHdlPhrase(head);
  if ([...head].length > 20) head = [...head].slice(0, 20).join('').trim();
  head = tidyHdlPhrase(head);
  if (head.length < 4 || !CJK_RE.test(head) || HDL_CODE_RE.test(head)) return '';
  return head.slice(0, FCT_HDL_MAX);
}

/** 值归一为 string 数组（对齐 ca-v7 normalizeStrList） */
export function normalizeStrList(v) {
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : String(x ?? '')));
  // 2026-10-15（账本 id=9404，session-5ea28d0c turn 96，已复现）：4B 会把契约要求的**四段 string 数组**
  // 写成**裸字符串**（"现象与问题":"…"）。旧实现「非数组 ⇒ []」把模型自己写的正文整段丢掉，
  // 下游 parseSingleAffair 据此判 empty-ooda ⇒ 重试（同形）⇒ 重试耗尽 ⇒ 该条 affair 不落库（orange 告警）。
  // 裸字符串是模型**自己写的字**，包成单元素数组即可（不造内容、不合并）；空串/其它类型仍回落 []。
  if (typeof v === 'string' && v.trim() !== '') return [v];
  return [];
}

/** 从 4B 输出提取首个完整 JSON 对象（容忍围栏/说明文字；逐字对齐 ca-v7 parseJsonObject） */
import { parseJsonTolerant } from './json-repair.js';

/**
 * 一条事务（affair）：短名 + 覆盖轮号 + OODA 四段；loose 兜底还带 _rendered 原文。
 * `_idx` 是解析序号（1 起），供渲染/去重时判「事务N」兜底名。
 * @typedef {{hdl:string, turns:number[], ooda:Record<string,string[]>, conclusion?:string,
 *   _idx?:number, _loose?:boolean, _rendered?:string}} FctAffair
 */

/**
 * 解析模型输出里的最外层 JSON 对象；直解失败时走 json-repair 逐级容错。
 * @param {string} text
 * @returns {object|null}
 */
export function parseJsonObject(text) {
  return parseJsonObjectDetailed(text)?.value ?? null;
}

/**
 * 同 parseJsonObject，但把「用了哪一级容错」也返回（诊断：repair 用在哪、多少次）。
 * @param {string} text
 * @returns {{value:object, repaired:string|null}|null}
 */
export function parseJsonObjectDetailed(text) {
  const s = String(text ?? '');
  const stripped = s.replace(/```(?:json)?/gi, '');
  const start = stripped.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const v = JSON.parse(stripped.slice(start, i + 1));
          return v && typeof v === 'object' ? { value: v, repaired: null } : null;
        } catch {
          // 逐级容错（2026-10-12）：4B 会写出括号不平衡/含裸控制字符/尾随逗号的 JSON，
          // 直解失败不再直接判 parse 失败（线上 9 组因此长期挂死）。
          return parseJsonTolerant(stripped);
        }
      }
    }
  }
  return parseJsonTolerant(stripped);
}

/**
 * hdl 是否**污染**（不是事务短名）。三类：对话残句 / 形态脏值 / 结构脏值。
 *
 * 背景（2026-10-12 用户裁定「把 Hdl 污染的问题先修了」）：cleanHdl 只挡得住工具回显/代码/文件名这类
 * **形态**污染，挡不住"形态合格但语义上根本不是短名"的一类。实测全库 721 条 affair Hdl：**299 条（41%）**
 * 是对话残句，15 条是形态脏值。
 *
 * 判据（只收**明确错误**，不收「不理想」——量化依据见 DESIGN-AFFAIR-LAYER §19：宽判据会把 266/341 条
 * 改成占位名 `事务N`，是净损失）：
 *   1. 含第一/第二人称（我/你/您）⇒ 是对话，不是事务名；
 *   2. 以肯定/附和开头（是，/对，/好。/行，/嗯，）⇒ 对用户话的回应；
 *   3. 以结构助词「的」开头 ⇒ 被切断的残句；
 *   4. 日期残片（`月 12 13` / `10月 12`）；
 *   5. 形态脏：哈希/长十六进制、纯大写标识符、`=%|→` 等测量符号、3 位以上数字串。
 * @param {string} candidate
 * @returns {boolean}
 */
export function hdlLooksLikeDialogue(candidate) {
  const s = String(candidate ?? '').replace(/\s+/g, ' ').trim();
  if (s === '') return false;
  if (/[我你您]/.test(s)) return true;
  if (/^(?:是|对|好|行|嗯)[，,。]/.test(s)) return true;
  if (/^的/.test(s)) return true;
  if (/(?:吧|吗|呢|么|嘛)$/.test(s)) return true;              // 语气/疑问收尾 ⇒ 是对用户话的回应
  if (/^月\s*\d/.test(s) || /\d+\s*月\s*\d/.test(s)) return true;
  if (/[=%|→]/.test(s)) return true;
  if (/\d{3,}/.test(s)) return true;
  if (/[A-Z]{4,}/.test(s)) return true;
  if (/[0-9a-f]{8,}/i.test(s)) return true;
  return false;
}

/**
 * hdl 是否**可用作事务名**（改写候选的准入闸）。
 *
 * 与 hdlLooksLikeDialogue 互补：后者判"是否污染"，本条判"是否够格当名字"。
 * 用于**历史行修复**——只在候选确实比现状好时才改，避免把`你说得对…`换成`从 2 提到 4` 这类碎片。
 * @param {string} candidate
 * @returns {boolean}
 */
export function hdlIsUsableName(candidate) {
  const s = String(candidate ?? '').replace(/\s+/g, ' ').trim();
  if (s === '') return false;
  if (hdlLooksLikeDialogue(s)) return false;
  if (/^[\d\s]/.test(s)) return false;                       // 数字开头 ⇒ 多半是量词/碎片
  if (/[，。、；,;]/.test(s)) return false;                     // 含句读 ⇒ 是句子不是名字
  if (/\d/.test(s) && /\s/.test(s)) return false;               // 数字+空格 ⇒ 测量碎片（`从 2 提到 4`）；`先修 hdl 污染` 这类合法名放行
  if (s.includes('——')) return false;                          // 破折号 ⇒ 叙述句
  if (OODA_KEY_SET.has(s)) return false;                        // 4B 回显 schema 键名当值
  const n = [...s].length;
  if (n < 4 || n > 16) return false;
  return CJK_RE.test(s);
}

const OODA_KEY_SET = new Set(['现象与问题', '背景与约束', '决策与方案', '后续行动']);

/**
 * 落库/渲染统一取 hdl：**胜任才用 4B 短名**，否则按「四段首条 → 事务N」兜底。
 *
 * 两处都必须过 `hdlLooksLikeDialogue`：
 *   - 4B 短名：cleanHdl 挡不住语义残句（`你自己改吧`）；
 *   - 四段候选：OODA 首条可能是**工具输出原文**，cleanHdl 同样挡不住（实测 turn 23 的首条是 `ls -l` 的
 *     `drwx------ … 10月 12 13:54 …`，清洗后正是 `月 12 13` 这个残片）。
 * 键序与 fallbackHdl 一致（现象 → 决策 → 后续 → 背景）。
 * @param {object} affair
 * @param {number} index 该 affair 在轮内的序号（0 起）
 * @returns {string}
 */
export function hdlForAffair(affair, index = 0) {
  const raw = typeof affair?.hdl === 'string' ? affair.hdl.trim() : '';
  const cleaned = cleanHdl(raw);
  if (cleaned !== '' && !hdlLooksLikeDialogue(cleaned)) return cleaned;
  const ooda = affair?.ooda && typeof affair.ooda === 'object' ? affair.ooda : {};
  for (const key of ['现象与问题', '决策与方案', '后续行动', '背景与约束']) {
    for (const item of normalizeStrList(ooda[key])) {
      const c = cleanHdl(item);
      if (c !== '' && hdlIsUsableName(c)) return c;
    }
  }
  return '事务' + String(index + 1);
}

/** hdl 兜底：hdl → 四段首条 → 事务N（逐字对齐 ca-v7 fallbackHdl；候选经 cleanHdl 清洗） */
export function fallbackHdl(affair, idx) {
  // 显式 hdl 先清洗；合格直接用（脏候选不放行，继续走四段）。
  const direct = cleanHdl(affair?.hdl);
  if (direct) return direct;
  const ooda = affair?.ooda && typeof affair.ooda === 'object' ? affair.ooda : {};
  for (const key of ['现象与问题', '决策与方案', '后续行动', '背景与约束']) {
    for (const item of normalizeStrList(ooda[key])) {
      const c = cleanHdl(item);
      if (c) return c;
    }
  }
  return '事务' + String(idx);
}

/** B37 宽松兜底：非 JSON 但非空 → 整段保留为 loose affair（rendered=原文、hdl=首行散文） */
export function looseAffair(text) {
  const trimmed = String(text ?? '').trim();
  const lines = trimmed.split(NL).map((l) => l.trim()).filter((l) => l.length > 0);
  // 优先取第一条能清洗成中文短名的散文行（4B 回显常把工具调用/代码围栏放在最前）；
  // 全都不合格才退回「首个非代码行」的截断，保持 B37 宽松语义不丢文本。
  let hdl = '';
  for (const l of lines) { const c = cleanHdl(l); if (c) { hdl = c; break; } }
  if (hdl === '') {
    // 连一条非代码行都没有（整段都是 4B 回显的工具调用/围栏）⇒ 宁可用中性占位，也不再拿代码当短名。
    const prose = lines.find((l) => !codeLikeText(l));
    hdl = prose ? ([...prose.replace(/\s+/g, ' ')].slice(0, FCT_HDL_MAX).join('') || '自由文本') : '自由文本';
  }
  return { hdl, turns: [], ooda: {}, conclusion: '', _idx: 1, _loose: true, _rendered: trimmed };
}

/**
 * 解析多事务 OODA 输出（逐字对齐 ca-v7 parseFctOoda 的语义）。
 * @param {string} text
 * @param {{loose?: boolean}} [opts]
 * @returns {{status:'ok', affairs:FctAffair[], loose?:boolean, repaired?:string,
 *   salvaged?:{kept:number, dropped:number}}|{status:'error', reason:string}}
 */
export function parseFctOoda(text, opts = {}) {
  const loose = opts?.loose === true;
  const looseFallback = () => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    return { status: 'ok', affairs: [looseAffair(trimmed)], loose: true };
  };
  const det = parseJsonObjectDetailed(text);
  let obj = det?.value ?? null;
  let repaired = det?.repaired ?? null;
  // 容错一级（2026-10-14，根因已复现）：4B 在值里写未转义英文引号 ⇒ 结构提前截断。
  // 对合法 JSON 恒等（不动字节），只在这里多试一次。
  if (!obj || !Array.isArray(obj.affairs) || obj.affairs.length === 0) {
    const esc = escapeInnerQuotes(text);
    if (esc !== text) {
      const det2 = parseJsonObjectDetailed(esc);
      if (det2?.value && Array.isArray(det2.value.affairs) && det2.value.affairs.length > 0) {
        obj = det2.value;
        if (repaired === null) repaired = 'inner-quotes';
      }
    }
  }
  // 截断抢救（2026-10-14）：4B 输出被 numPredict 截断时 repairJsonText 补不上「缺了半个元素」的洞，
  // 旧行为是整轮丢给确定性兜底（线上实测 fallback:parse:no-json:Expected ',' or ']' after array element）。
  // 这里改成：按元素边界从后往前丢，留下模型**自己写完整**的元素——不造内容，只抢救。
  let salvaged = null;
  if (!obj || !Array.isArray(obj.affairs) || obj.affairs.length === 0) {
    const sv = salvageJsonArrayPrefix(escapeInnerQuotes(text), 'affairs');
    if (sv) { obj = sv.value; salvaged = { kept: sv.kept, dropped: sv.dropped }; }
  }
  if (!obj || !Array.isArray(obj.affairs) || obj.affairs.length === 0) {
    if (loose) {
      const fb = looseFallback();
      if (fb) return fb;
    }
    return { status: 'error', reason: obj ? 'no-affairs' : 'no-json' };
  }
  const affairs = [];
  for (let idx = 0; idx < obj.affairs.length; idx += 1) {
    const item = obj.affairs[idx];
    if (!item || typeof item !== 'object') continue;
    const rawOoda = item.ooda && typeof item.ooda === 'object' ? item.ooda : {};
    const ooda = {};
    for (const key of FCT_OODA_KEYS) ooda[key] = normalizeStrList(rawOoda[key]);
    const turns = Array.isArray(item.turns)
      ? item.turns.map((t) => Number(t)).filter((t) => Number.isInteger(t))
      : [];
    const conclusion = typeof item.conclusion === 'string' && item.conclusion.trim() ? item.conclusion.trim() : '';
    affairs.push({ hdl: fallbackHdl(item, idx + 1), turns, ooda, conclusion, _idx: idx + 1 });
  }
  if (affairs.length === 0) {
    if (loose) {
      const fb = looseFallback();
      if (fb) return fb;
    }
    return { status: 'error', reason: 'empty-affairs' };
  }
  // 只在**真的用了**容错时才带这个字段，避免改变既有返回形状（测试/调用方按形状断言）。
  if (salvaged) return { status: 'ok', affairs, salvaged, ...(repaired === null ? {} : { repaired }) };
  return repaired === null ? { status: 'ok', affairs } : { status: 'ok', affairs, repaired };
}

/** affairs → 可替换/落库文本（对齐 ca-v7 formatFctAffairs：事务 hdl + OODA 阶段，无状态标签） */
export function formatFctAffairs(affairs) {
  const lines = [];
  for (let idx = 0; idx < (affairs ?? []).length; idx += 1) {
    const a = affairs[idx];
    if (!a || typeof a !== 'object') continue;
    // 与落库 Hdl 同口径（2026-10-12）：污染短名经 hdlForAffair 替换，
    // 否则「生成时 Fct 用原始 hdl、回填时按落库 Hdl 渲染」两边对不上（渲染契约 v1）。
    lines.push(String(idx + 1) + '. ' + hdlForAffair(a, idx));
    const ooda = a.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    for (const label of FCT_OODA_KEYS) {
      const items = normalizeStrList(ooda[label]).map((s) => s.trim()).filter(Boolean);
      if (items.length > 0) lines.push('  ' + label + ': ' + items.join('; '));
    }
    const conclusion = typeof a.conclusion === 'string' && a.conclusion.trim() ? a.conclusion.trim() : '';
    if (conclusion) lines.push('  结论: ' + conclusion);
  }
  return lines.join(NL);
}

/** 每 token 字符数（与 token-estimate 同口径；此处只用启发式，避免循环依赖） */
const CHARS_PER_TOKEN = 4;

/**
 * 语境头里的用户输入窗口裁剪（2026-10-10 用户裁定）：
 * 上限 phaseContextTokens（默认 2000 tokens）；超限取 head 60% + tail 40%，
 * 中间插**显式**省略标记（有意例外于「零截断」纪律——只作用于语境头，不作用于被压缩材料）。
 * @param {string} text
 * @param {number} maxTokens
 * @returns {{text:string, truncated:boolean, omittedChars:number}}
 */
export function clipContextText(text, maxTokens = 2000) {
  const s = String(text ?? '');
  const cap = Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 0;
  if (cap === 0 || s === '') return { text: '', truncated: false, omittedChars: s.length };
  const maxChars = cap * CHARS_PER_TOKEN;
  if (s.length <= maxChars) return { text: s, truncated: false, omittedChars: 0 };
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  const head = s.slice(0, headChars);
  const tail = s.slice(s.length - tailChars);
  const omitted = s.length - headChars - tailChars;
  return { text: head + '\n…（中间 ' + String(omitted) + ' 字省略；原文见会话日志）\n' + tail, truncated: true, omittedChars: omitted };
}

/** phase/Gst 单事务 prompt（复用权威规则文案；material = 该 phase 的 op 摘要） */
export function buildPhaseAffairPrompt(material, opts = {}) {
  const label = String(opts.label ?? 'phase');
  const carry = String(opts.carry ?? '').trim();
  const contextHead = String(opts.contextHead ?? '').trim();
  const targetChars = Number.isInteger(opts.targetChars) && opts.targetChars > 0 ? opts.targetChars : 480;
  return [
    '你是「阶段（phase）摘要器」。你写的这条摘要是 **turn 摘要的分块版本**：一个 turn 由若干 phase 组成，',
    '后续轮次的云端 LLM 读的是这些摘要（而不是原始交互）。',
    '',
    '所以你的取舍标准只有一条：**只写「将来轮次需要知道的信息」**——结论、决策、约束、产物、未决项；',
    '主动丢弃 op 内部的操作细节（单条命令与参数、单次读取/grep 的中间结果、逐 step 过程叙述）。',
    '下面是同一个阶段的若干 op 摘要，请把它们压缩成**一个事务**的多事务 OODA 记录中的一项。',
    '',
    '【输出规则 - 必须严格遵守】',
    '1. 只输出一个严格 JSON 对象（不要 Markdown 围栏、不要任何解释文字）。',
    '2. 顶层为 {"affairs":[...]}；本阶段只对应**一个** affair（单元素数组）。',
    '3. affair 字段：hdl（≤30 字中文事务短名，禁代码符号名/英文标识符/文件名/函数名）、turns（轮次数组）、ooda（四键必全，值为 string 数组，无内容给空数组）：',
    '   - "现象与问题"：本阶段新出现的现象、问题或状态变化；',
    '   - "背景与约束"：补充的背景与约束事实；',
    '   - "决策与方案"：做出或正在评估的决策与方案；',
    '   - "后续行动"：后续要执行的行动。',
    '4. OODA 阶段键就是变更记录本身：禁止输出 changes 字段，禁止使用【已实施】【计划】【探讨】【已取消】等状态标签。',
    '5. hdl 自检：删掉它还能不能指认这条工作线？不能就重写。',
    '6. 压缩目标：OODA 四段合计 ≤ ' + String(targetChars) + ' 字（宁短勿长）；**但不得为求短而丢事实**——关键结论、跨 op 成立的约束与产物必须保留。',
    '7. 有意筛除**操作层级**的细节：单条命令与参数、单次 grep/读文件的中间结果、单个文件行号、逐 step 过程叙述，仅在构成结论依据时才写；本阶段只保留跨 op 成立的阶段级事实与最终产物。',
    '8. 事实写法：路径/文件:行/命令/错误码/数值仅在必要时保留，且必须逐字来自材料。',
    '',
    '示例输出：',
    '{"affairs":[{"hdl":"连接池扩容","turns":[7],"ooda":{"现象与问题":["连接池耗尽"],"背景与约束":["连接池上限100"],"决策与方案":["连接池扩容到200"],"后续行动":["观察慢查询"]}}]}',
    '',
    ...(carry !== '' ? ['【上一阶段已述（不要重复，只写新增/变化）】', carry.slice(0, 1200), ''] : []),
    ...(contextHead !== '' ? ['【语境（仅供参考：本轮目标与切分线索；**不要复述、不要单独成段**）】', contextHead, ''] : []),
    '【' + label + ' 材料】',
    String(material ?? ''),
  ].join(NL);
}

/** turn 聚合 prompt：把一个 turn 的多个 phase affair 归并/补全为该 turn 的 affairs[] */
export function buildTurnAffairsPrompt(material, opts = {}) {
  const from = Number.isInteger(opts.turnFrom) ? opts.turnFrom : '?';
  const to = Number.isInteger(opts.turnTo) ? opts.turnTo : from;
  return [
    '你是「轮摘要器」，职责是**聚合与提炼**：把一个 turn（turn ' + String(from) + (to !== from ? '–' + String(to) : '') + '）的各阶段（phase）摘要收拢成一条 turn 记录。',
    '材料由两部分组成：① 该 turn 各 phase 的事务 OODA 摘要；② 未被 phase 覆盖的原文（**其中包含用户输入**）。',
    '请输出该 turn 的**多事务 OODA 记录**：独立事务各自成一项，不得合并；只提取材料中出现过的信息。',
    '用户的诉求与约束不得丢失：材料里凡是用户明确要求/否定/指定的事，必须体现在相应 affair 的对应阶段里。',
    '',
    '【输出规则 - 必须严格遵守】',
    '1. 只输出一个严格 JSON 对象（不要 Markdown 围栏、不要任何解释文字）：{"affairs":[...]}。',
    '2. 每个 affair：hdl（≤30 字中文事务短名，禁代码符号名/英文/文件名）、turns（轮次数组）、ooda（四键必全，值为 string 数组，无内容给空数组）。',
    '3. 四键语义：现象与问题 / 背景与约束 / 决策与方案 / 后续行动。OODA 阶段键就是变更记录本身，禁止 changes 字段与状态标签。',
    '4. 宁多勿少：材料里能辨认出的独立事务必须拆开；同一事务的多条变更分别归入对应阶段。',
    '5. 禁止编造材料里没有的路径/数值/标识符。',
    '6. 篇幅：**每个 affair 的 OODA 四段合计 ≤ ' + String(Number.isInteger(opts.targetChars) && opts.targetChars > 0 ? opts.targetChars : 480) + ' 字**（宁短勿长，不得为求短丢事实）；',
    '   **事务数不设上限**——材料里能辨认出的独立事务必须各自成项，总体长度不设限。',
    '',
    '示例输出：',
    '{"affairs":[{"hdl":"连接池扩容","turns":[7],"ooda":{"现象与问题":["连接池耗尽"],"背景与约束":["连接池上限100"],"决策与方案":["连接池扩容到200"],"后续行动":["观察慢查询"]}}]}',
    '',
    '【材料】',
    String(material ?? ''),
  ].join(NL);
}

/**
 * 示例回显检测（2026-10-12）：4B 把 prompt 里的 few-shot 示例**逐字当答案吐回来**。
 *
 * 实测样本：本会话 turn 21 的 L2 产物 = prompt 示例的逐字复现（`连接池扩容 / 连接池耗尽 / 连接池上限100 / 连接池扩容到200 / 观察慢查询`），
 * 该轮材料主题其实是 affair 切分——这条编造随后进了模型上下文（唯一会污染上下文的缺陷，优先修）。
 *
 * 判据为什么不用「最长公共子串」：输出与示例同为 JSON，共享 `{"affairs":[{"hdl":"` 这类模板串（可达 30 字符），
 * 会把「格式相同」误判成「内容回显」。改为**按字段值做指纹**：只要示例里的字符串值被逐字复现，就是回显；
 * 示例值（`连接池耗尽`）几乎不可能出现在真实材料里，误判概率极低。
 *
 * 阈值：示例字段 ≥3 个且命中率 ≥0.6 才判回显（单个字段命中可能是真实巧合）。实测端点见设计稿 §20。
 * @param {string} output 模型原始输出（JSON 文本或渲染后文本均可）
 * @param {string} [prompt] 完整 prompt；省略则用 prompt 构造器**当前内建**的示例指纹
 * @returns {{echoed:boolean, ratio:number, total:number, hits:string[]}}
 */
export function exampleEchoOf(output, prompt = '') {
  const prints = String(prompt).trim() === '' ? DEFAULT_EXAMPLE_FINGERPRINT : promptExampleFingerprint(prompt);
  const hay = String(output ?? '').replace(/\s+/g, ' ');
  if (prints.length === 0 || hay === '') return { echoed: false, ratio: 0, total: prints.length, hits: [] };
  const hits = prints.filter((p) => hay.includes(p.replace(/\s+/g, ' ')));
  const ratio = hits.length / prints.length;
  return { echoed: prints.length >= 3 && ratio >= EXAMPLE_ECHO_MIN_RATIO, ratio, total: prints.length, hits };
}

export const EXAMPLE_ECHO_MIN_RATIO = 0.6;

/**
 * 当前 prompt 内建示例的字段指纹——**从 prompt 构造器自身派生**，示例文案改了会自动跟随，
 * 不会出现「改了 prompt 忘了改检测常量」的漂移。
 */
export const DEFAULT_EXAMPLE_FINGERPRINT = (() => {
  const out = [];
  for (const p of [buildTurnAffairsPrompt('', {}), buildPhaseAffairPrompt('')]) {
    for (const s of promptExampleFingerprint(p)) if (!out.includes(s)) out.push(s);
  }
  return out;
})();

/** 从 prompt 的「示例输出：」段抽出示例字段值（hdl + OODA 四段值），作回显指纹 */
export function promptExampleFingerprint(prompt) {
  const text = String(prompt ?? '');
  const marks = [...text.matchAll(/示例输出/g)].map((m) => m.index + m[0].length);
  const prints = [];
  const seen = new Set();
  for (const at of marks) {
    const rest = text.slice(at);
    const obj = parseJsonObject(rest);
    const values = obj ? stringValuesOf(obj) : quotedValuesOf(rest.split(NL).find((l) => l.trim() !== '') ?? '');
    for (const v of values) {
      const s = String(v).replace(/\s+/g, ' ').trim();
      if (s.length < 4 || seen.has(s)) continue;
      seen.add(s);
      prints.push(s);
    }
  }
  return prints;
}

/** 递归取对象里的字符串**值**（不含键名） */
function stringValuesOf(node, out = []) {
  if (typeof node === 'string') { out.push(node); return out; }
  if (Array.isArray(node)) { for (const x of node) stringValuesOf(x, out); return out; }
  if (node && typeof node === 'object') { for (const v of Object.values(node)) stringValuesOf(v, out); }
  return out;
}

/** 兜底：非 JSON 示例 ⇒ 抓行内被引号包住的串 */
function quotedValuesOf(line) {
  const out = [];
  const re = /"([^"\\]{4,})"/g;
  let m; while ((m = re.exec(String(line)))) out.push(m[1]);
  return out;
}
/** affairs → turn_stream 的 Hdl/Fct（Hdl = 首个事务短名；Fct = formatFctAffairs 文本） */
export function affairsToTurnFct(affairs) {
  const list = Array.isArray(affairs) ? affairs : [];
  const hdl = list.length > 0 ? hdlForAffair(list[0], 0) : ''; // 与落库同口径（2026-10-12）
  return { Hdl: hdl, Fct: formatFctAffairs(list) };
}

/** affair → 旧渲染形状（hdl/conclusion/facts/points）：仅用于 **CTX 文本渲染**，结构事实以 affair 为准 */
export function affairToLegacyParsed(affair) {
  const a = affair && typeof affair === 'object' ? affair : {};
  const ooda = a.ooda && typeof a.ooda === 'object' ? a.ooda : {};
  const join = (key) => normalizeStrList(ooda[key]).map((s) => s.trim()).filter(Boolean);
  const decision = join('决策与方案');
  const phenomenon = join('现象与问题');
  const background = join('背景与约束');
  const next = join('后续行动');
  const conclusion = (a.conclusion && String(a.conclusion).trim())
    ? String(a.conclusion).trim()
    : decision.join('；');
  return {
    hdl: typeof a.hdl === 'string' ? a.hdl.trim() : '',
    conclusion,
    facts: phenomenon.concat(background),
    points: next.concat(decision.filter((d) => !conclusion.includes(d))),
  };
}
