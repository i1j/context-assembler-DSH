/**
 * lib/op-summarize.js — 操作（op）块摘要生成：本地 4B（ollama）优先 + 确定性兜底，fail-open。
 *
 * 一句语义：**一个已闭合操作块 → 一条摘要**（块内 N 个 tool step 的原始工具输出被这条摘要代表）。
 *
 * 生成纪律（沿用 ca-v7 K5-G §3.6 结论）：
 *   1. 截断即失败：4B 因 num_predict 截断（done_reason='length'）→ 不作为 done 摘要落缓存，
 *      宁可走确定性兜底 / 标 failed（半截结论比没有更糟）；
 *   2. 输出安全：只接受 JSON 对象里的 hdl/conclusion/points 字符串字段，其余一律丢弃；
 *   3. 零 dsh 依赖：4B 走 HTTP（127.0.0.1:11435 /api/generate），本模块可脱离 DSH 单测；
 *   4. fail-open：超时/HTTP 错/解析失败 → 确定性兜底；兜底也空 → status=failed（消费侧保留原文）。
 *
 * 缓存键 = (sessionId, turn, operationId) 三元组（operationId 轮内递增，跨轮重置，故必须含 turn）。
 * 缓存状态：pending（入队生成中）/ done（就绪）/ failed（未就绪）。
 *
 * 模式（config.summaryMode）：
 *   'llm'           —— 本地 4B 生成（默认）；截断/解析失败/异常 → 确定性兜底
 *   'deterministic' —— 零 LLM：按 step 直接成文（deterministicStepSummary），当场 done（同步、不需要队列）
 */
import { buildOperationDigest, dedupeLines, lineKeyOf } from './tool-digest.js';
import { estimatePromptTokens } from './token-estimate.js';
import { parseJsonTolerant } from './json-repair.js';
import { generateLocalResult } from './local-llm.js';
import { blockSeqsOf, hydrateOperation } from './op-view.js';
import { lineSeenBefore, markHot, observeCall, observeContent, registerBlock, salientLines, signatureCountOf, stepSignatureOf } from './hot-content.js';
import { cleanReasoningText, isNavigationalSentence, splitSentences } from './reason-clean.js';
import { estimateTextTokens, estimateSavedTokens } from './token-estimate.js';

/** 摘要格式标识（落缓存/留档用） */
export const OP_SUMMARY_FORMAT = 'v1-op-block-summary';
/** 默认 ollama 端点与 4B 模型（与 ca-v7 同口径） */
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11435';
export const DEFAULT_MODEL = 'qwen3:4b-instruct-2507-q4_K_M';   // 2026-10-20 用户裁定：统一 4B

/** 字符串数组归一（非数组 → []；元素转字符串） */
function strList(v) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === 'string' ? x : String(x ?? ''))).filter((s) => s.trim() !== '');
}

/** 文本归一（压空白、去首尾） */
function normText(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

/** 事实行判定（4B 紧凑材料只保留这些行 + 每步首行） */
function isPromptFactLine(line) {
  const t = String(line ?? '');
  if (/error|fail|exception|traceback|fatal|panic|✗|✘/i.test(t)) return true;
  if (/(?:^|[\s'"\`(])(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z]\w{0,7}(?::\d+)?/.test(t)) return true;
  if (/\w+\.[A-Za-z]\w{0,7}:\d+/.test(t)) return true;
  if (/^[+-]{1,3}\s\S/.test(t)) return true;
  if (/\b(?:npm|pnpm|npx|node|git|tsc|vitest|pytest|systemctl|curl|docker|make|python3?)\b/.test(t)) return true;
  if (/passed|failed|\d+\s*\/\s*\d+|✓|✗/i.test(t)) return true;
  return false;
}

/** 4B 材料紧凑化：目标/工具链 + 每步首行 + 事实行；不改变 surface 摘要所需内容。 */
function compactDigestMaterial(digest) {
  const src = String(digest?.text ?? '');
  const out = [];
  for (const raw of src.split('\n')) {
    const t = raw.trim();
    if (t.startsWith('子目标:') || t.startsWith('工具链:')) out.push(t);
  }
  for (const st of Array.isArray(digest?.steps) ? digest.steps : []) {
    const head = '- step ' + String(st?.stepSeq ?? '?') + ' · ' + String(st?.tool ?? 'tool') + (st?.args ? ' · ' + st.args : '');
    const kept = [];
    const seen = new Set();
    let first = true;
    for (const rawLine of String(st?.digest ?? '').split('\n')) {
      for (const raw of rawLine.split(/\\n/)) {
        const t = raw.trim();
        if (t === '' || t.length > 300) continue;
        if (first || isPromptFactLine(t)) {
          const key = t.toLowerCase();
          if (!seen.has(key)) { seen.add(key); kept.push(t); }
          first = false;
        }
        if (kept.length >= 40) break;
      }
      if (kept.length >= 40) break;
    }
    out.push(head + (kept.length > 0 ? '\n  ' + kept.join('\n  ') : ''));
  }
  return out.length > 0 ? out.join('\n') : src;
}

/** 事实噪音与去重：4B 输出常见「number: 206」「=== 标题 ===」等低价值项。 */
function isNoiseFact(value) {
  const t = String(value ?? '').trim();
  if (t === '') return true;
  if (/^[\d\s\t|:+._-]+$/.test(t)) return true;
  if (/^[=\-#*\s]{3,}$/.test(t)) return true;
  if (/^=+.*=+$/.test(t) || /^-{3,}.*-{3,}$/.test(t)) return true;
  if (/^(?:number|line|index|count)[:：]\s*\d+$/i.test(t)) return true;
  if (t.length > 60 && /\\"/.test(t)) return true;
  if (/["'](?:text|content|message|response|data|result|output)["']\s*:/i.test(t)) return true;
  if (t.includes('\\n') || t.includes('\\t')) return true;
  if (t.length < 2) return true;
  return false;
}

/** 事实的静态效用先验：路径/错误/命令/测试 > 普通标识符；系统内部路径略降权。 */
function factUtility(fact) {
  const t = String(fact ?? '');
  let score = 0;
  if (/(?:^|[\s'"\`(])(?:\/[\w.@-]+)+/.test(t) || /(?:^|[\s'"\`(])[\w.@-]+\/[\w./@-]+\.[A-Za-z]\w{0,7}/.test(t)) score += 5;
  if (/\.[A-Za-z]\w{0,7}:\d+/.test(t)) score += 5;
  if (/error|fail|exception|traceback|fatal|panic|✗|✘/i.test(t)) score += 4;
  if (/\b(?:npm|pnpm|npx|node|git|tsc|vitest|pytest|systemctl|curl|docker|make|python3?)\b/.test(t)) score += 3;
  if (/passed|failed|\d+\s*\/\s*\d+|exit code/i.test(t)) score += 3;
  if (/[A-Za-z_][A-Za-z0-9_]*\s*[:=]\s*\S/.test(t)) score += 1;
  if (/site-packages|dist-packages|\/usr\/lib\/|\/usr\/share\//.test(t)) score -= 1;
  if (t.length > 200) score -= 2;
  return score;
}

/** 事实紧凑化：去噪、去重、按效用先验排序，并受条数与 token 预算双重约束。 */
function compactFacts(values, limit = 10, maxTokens = 600) {
  const seen = new Set();
  const rows = [];
  let idx = 0;
  for (const raw of strList(values)) {
    const t = normText(raw);
    if (isNoiseFact(t)) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ text: t, score: factUtility(t), idx });
    idx += 1;
  }
  rows.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  const out = [];
  let tokens = 0;
  for (const row of rows) {
    if (out.length >= limit) break;
    if (row.text.length > 300) continue; // 过长行多为 JSON/日志碎片，原子事实应短
    const cost = estimateTextTokens(row.text.length);
    if (cost > maxTokens || tokens + cost > maxTokens) continue;
    out.push(row.text);
    tokens += cost;
  }
  return out;
}

/** 把一段文本拆成原子事实：先按换行（含转义 \\n）拆，再抽取路径/命令 token。 */
function pushFactPieces(out, text) {
  for (const raw of String(text ?? '').split(/\\n|\n/)) {
    const t = raw.trim();
    if (t === '') continue;
    if (t.length <= 240 && isPromptFactLine(t)) out.push(t);
    for (const m of t.matchAll(/(?:^|[\s'"\x60(])((?:\/[\w.@-]+)+|[\w.@-]+\/[\w./@-]+\.[A-Za-z]\w{0,7}(?::\d+)?)/g)) out.push(m[1]);
  }
}

/** 从确定性 digest 中提取事实候选：原子行 + 路径 token + 每步 args（命令/意图）；再由效用排序裁剪。 */
export function extractDigestFacts(digest) {
  const out = [];
  for (const st of Array.isArray(digest?.steps) ? digest.steps : []) {
    const args = String(st?.args ?? '');
    if (args !== '') {
      const m = /(?:^|\s)(?:command|cmd|file_path|path|pattern|query|url)=([^\s].*)$/.exec(args);
      if (m) out.push(m[1].length > 240 ? m[1].slice(0, 240) : m[1]);
      else if (args.length <= 160) out.push(args);
    }
    pushFactPieces(out, st?.digest);
  }
  return compactFacts(out);
}

/**
 * 构建 4B 提示词（纯函数）。
 * @param {object} operation 注水后的操作块（steps[].resultText 为工具结果原文）
 * @param {{text: string, toolLine: string}} digest buildOperationDigest 输出
 * @param {{maxPromptChars?: number}} [opts] 兼容旧签名；零截断下忽略
 * @returns {string}
 */
export function buildOpSummaryPrompt(operation, digest, opts = {}) {
  void opts;
  const turn = Number.isInteger(operation?.turn) ? operation.turn : '?';
  const opId = Number.isInteger(operation?.operationId) ? operation.operationId : '?';
  const material = compactDigestMaterial(digest);
  const lines = [
    '你是代码/工具调用记录的摘要器。只依据材料，不推测、不补全。',
    '只输出严格 JSON，不要代码块围栏、不要解释文字：',
    '{"hdl":"≤20字子目标","conclusion":"≤100字关键结论（做了什么/得到什么/是否成功）"}',
    '不要输出 facts、points 或任何其它字段；事实清单由系统从材料中提取。',
    '',
    '操作块：turn ' + String(turn) + ' · 操作 ' + String(opId) + (digest?.toolLine ? ' · ' + String(digest.toolLine) : ''),
    '材料：',
    material,
  ];
  return lines.join('\n');
}

/** 从自由文本中提取第一个平衡的 JSON 对象子串（容忍前后叙述/围栏） */
export function extractJsonObject(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(s.slice(start, i + 1));
          return parsed && typeof parsed === 'object' ? parsed : null;
        } catch {
          // 逐级容错（2026-10-12）：同上，括号不平衡/裸控制字符/尾随逗号都能救回来
          return parseJsonTolerant(s)?.value ?? null;
        }
      }
    }
  }
  return null;
}

/**
 * 解析 4B 输出 → 结构化摘要（严格 JSON 优先；loose=true 时自由文本也接受）。
 * @param {string} text 4B 原始输出
 * @param {{loose?: boolean, maxLooseChars?: number}} [opts]
 * @returns {{hdl: string, conclusion: string, points: string[]}|null}
 */
export function parseOpSummary(text, opts = {}) {
  const raw = String(text ?? '');
  const obj = extractJsonObject(raw);
  if (obj) {
    const hdl = normText(obj.hdl ?? obj.goal ?? obj.title);
    const conclusion = normText(obj.conclusion ?? obj.result ?? obj.summary);
    const points = strList(obj.points ?? obj.keys ?? obj.bullets).map(normText).filter((s) => s !== '');
    const facts = strList(obj.facts ?? obj.fact ?? obj.evidence).map(normText).filter((s) => s !== '');
    if (hdl !== '' || conclusion !== '' || points.length > 0 || facts.length > 0) {
      // 零截断：hdl/conclusion/facts 原样保留（不再 60/300 字符夹逼）
      return { hdl, conclusion, points, facts };
    }
    return null;
  }
  if (opts.loose !== true) return null;
  const loose = normText(raw);
  if (loose === '') return null;
  // 零截断：自由文本原样返回
  return { hdl: '', conclusion: loose, points: [] };
}

/**
 * 渲染最终摘要文本（带表头；**零截断**：不再 maxChars 夹逼，也不截断 points；含来源标记）。
 * @param {{hdl?: string, conclusion?: string, points?: string[]}} summary
 * @param {{turn?: number, operationId?: number, source?: string}} meta
 * @param {{maxChars?: number, maxPoints?: number}} [opts] 兼容旧签名；零截断下忽略
 * @returns {string}
 */
export function renderOpSummary(summary, meta = {}, opts = {}) {
  void opts;
  const turn = Number.isInteger(meta.turn) ? meta.turn : '?';
  const opId = Number.isInteger(meta.operationId) ? meta.operationId : '?';
  const lines = ['[操作块摘要 turn ' + String(turn) + ' · 操作 ' + String(opId) + ']'];
  const hdl = normText(summary?.hdl);
  const conclusion = normText(summary?.conclusion);
  if (hdl !== '') lines.push('子目标: ' + hdl);
  if (conclusion !== '') lines.push('结论: ' + conclusion);
  const facts = compactFacts(summary?.facts);
  if (facts.length > 0) lines.push('事实: ' + facts.join(' | '));
  const points = strList(summary?.points).map(normText).filter((s) => s !== '');
  for (const p of points) lines.push('- ' + p);
  if (meta?.source === 'deterministic') lines.push('(来源: 确定性摘要)');
  return lines.join('\n');
}

/**
 * 确定性兜底摘要：由工具链 + 关键行直接成文（零 LLM；保证非空且有信息量）。
 * @param {object} operation 注水后的操作块
 * @param {{text: string, toolLine: string, steps: Array<any>}} digest
 * @param {{turn?: number, operationId?: number, maxChars?: number, maxPoints?: number}} [opts]
 *   兼容旧签名；零截断下 maxChars/maxPoints 忽略。重复行标记由 buildOpDigest 生成。
 * @returns {string}
 */
export function deterministicOpSummary(operation, digest, opts = {}) {
  // 新引擎 buildOpDigest 已内建跨 step 显式省略；此处不再二次处理。
  const steps = Array.isArray(digest?.steps) ? digest.steps : [];
  const points = [];
  for (const st of steps) {
    const head = 'step ' + String(st?.stepSeq ?? '?') + ' · ' + String(st?.tool ?? 'tool') + (st?.args ? ' · ' + st.args : '');
    const first = String(st?.digest ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '');
    points.push(first.length > 0 ? head + ' → ' + first[0] : head);
  }
  const conclusions = [];
  let errorCount = 0;
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    errorCount += Number.isInteger(s?.errors) ? s.errors : 0;
  }
  if (errorCount > 0) conclusions.push('工具报错 ' + String(errorCount) + ' 次');
  const resultChars = (operation?.steps ?? []).reduce((sum, s) => sum + (Number.isInteger(s?.resultChars) ? s.resultChars : 0), 0);
  conclusions.push('工具输出 ' + String(resultChars) + ' 字符');
  return renderOpSummary(
    {
      hdl: digest?.toolLine ? '工具链 ' + digest.toolLine : '',
      conclusion: conclusions.join('；'),
      points,
    },
    { turn: opts.turn ?? operation?.turn, operationId: opts.operationId ?? operation?.operationId, source: 'deterministic' },
  );
}

/**
 * 按 step 的确定性摘要（零 LLM）：块内**每个 step** 一行头 + 若干行关键内容。
 *
 * 与 deterministicOpSummary 的分工：后者是「4B 失败时的兜底」，只取每个 step 的**首行**；
 * 本函数是 summaryMode='deterministic' 的**正式产物**，输出 buildOpDigest 全局选行后的全部行
 * （文件路径/行号/错误/命令），跨 step 重复以 [≡ step N] 显式标注。
 * 两者共用同一表头格式，故下游（折叠、审计、GUI）无需区分。
 *
 * @param {object} operation 注水后的操作块
 * @param {{text?: string, toolLine?: string, steps?: Array<any>}} digest buildOperationDigest 输出
 * @param {{turn?: number, operationId?: number, stepLines?: number, stepChars?: number, maxChars?: number}} [opts]
 *   兼容旧签名；零截断下 stepLines/stepChars/maxChars 忽略。跨 step 显式省略由 buildOpDigest 引擎内建。
 * @returns {string}
 */
/** 块内工具结果原文（注水后原文）拼接 —— 热点比对的素材 */
function hotTextOf(hydrated) {
  const steps = Array.isArray(hydrated?.steps) ? hydrated.steps : [];
  const parts = [];
  for (const step of steps) {
    const text = typeof step?.resultText === 'string' ? step.resultText : '';
    if (text !== '') parts.push(text);
  }
  return parts.join(String.fromCharCode(10));
}

/** 行为学 hints（只读历史热点索引，不改变状态）：
 *  - 行在已登记块中出现过 -> +2（重读风险，优先保留）
 *  - 该 step 的调用签名历史上重复出现 >=2 次 -> 该 step 首行 +1（重复调用意图）
 *  返回 { [lineKey]: bonus }，供 buildOperationDigest 叠加到静态 lineScore。
 */
function buildRankHints(hotIndex, hydrated) {
  const hints = {};
  if (!hotIndex) return hints;
  for (const step of Array.isArray(hydrated?.steps) ? hydrated.steps : []) {
    const names = Array.isArray(step?.names) && step.names.length > 0 ? step.names : ['tool'];
    const args = Array.isArray(step?.callArgs) && step.callArgs.length > 0
      ? step.callArgs.map((c) => String(c?.argsSummary ?? '')).filter((x) => x !== '').join(' | ')
      : '';
    const repeat = signatureCountOf(hotIndex, stepSignatureOf({ tool: names.join('+'), args }));
    let firstKey = '';
    for (const line of dedupeLines(step?.resultText ?? '').filter((l) => l.trim() !== '')) {
      const key = lineKeyOf(line);
      if (firstKey === '') firstKey = key;
      if (lineSeenBefore(hotIndex, line)) hints[key] = (hints[key] ?? 0) + 2;
    }
    if (repeat >= 2 && firstKey !== '') hints[firstKey] = (hints[firstKey] ?? 0) + 1;
  }
  return hints;
}

/** 取该 step 的摘要正文（字段名容错） */
function stepDigestText(step) {
  for (const key of ['digest', 'text', 'resultDigest', 'summary']) {
    const value = step?.[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

/** 单行化：折叠换行 + 去首尾。**零截断**：不再保留头尾，整行原样（旧 max 形参已删除）。 */
function clampOneLine(text) {
  return String(text === null || text === undefined ? '' : text).split(String.fromCharCode(10)).join(' ').trim();
}

/** 子目标首选口径（2026-10-12 用户裁定「推理才是承载 LLM 思路的主体」）：
 *  该块**首个带推理的 step** 的自述目标句 —— 先 reason-clean 一级清洗（去引用 / 删纯导航句），
 *  再取第一句有内容的句子。无推理（旧数据 / 无 reasoning 的块）→ 返回空串，调用方退化到工具口径。
 *  为什么优先推理：原来的「工具 + 参数」口径把子目标写成了 bash 命令原文，
 *  等于用工具流水账代表操作目的 —— 而目的写在推理里，op 层此前只登记了字符数。 */
/** 意图句判据：句子在陈述「要做什么」（中英双语 —— reason-clean 的 TARGET_VERB 只认英文目标动词，
 *  中文推理里不命中，故此处另立）。 */
const GOAL_INTENT = /(需要|必须先|先|接下来|下一步|计划|目标是|目的是|打算|着手|开始|改成|改掉|接入|落地|要做的是|应该先|我打算|我们要|\bI need to\b|\bI'll\b|\bI will\b|\bwe need to\b|\bthe goal\b|\bnext step\b|\bmy plan\b)/i;
/** 观察/分析/元话句首（是进展陈述或结论，不是目标） */
const OBSERVE_PREFIX = /^(?:好的|好[,，]|OK\b|Note\b|Key\b|So\b|That\b|These\b|This\b|Those\b|It\b|Confirmed\b|Hmm\b|Wait\b|Now (?:I )?(?:see|have|know)\b|Looks like\b|Seems\b|Here\b|There\b)/i;

/** 是否「目标陈述句」：非导航、非观察开头、非片段、且含意图词。 */
function isGoalSentence(sentence) {
  const t = String(sentence ?? '').trim();
  if (t.length < 10) return false;
  if (/[:：]$/.test(t)) return false;                       // 「Key docs:」这类片段
  if (!/[。.!?？"”』]$/.test(t) && t.length < 24) return false; // 短片段（「Now (856 lines).」）
  if (OBSERVE_PREFIX.test(t)) return false;
  if (isNavigationalSentence(t)) return false;
  return GOAL_INTENT.test(t);
}

/** 子目标首选口径：该 block **首个带推理的 step** 里第一句「目标陈述句」。
 *  找不到目标句 → 返回空串（**不硬取首句**：首句常是观察/元话，如「好的，仓库里有 X」「Key docs:」），
 *  调用方退化到工具口径。 */
function reasoningGoalOf(steps) {
  for (const st of Array.isArray(steps) ? steps : []) {
    const raw = typeof st?.reasoningText === 'string' ? st.reasoningText : '';
    if (raw.trim() === '') continue;
    const cleaned = cleanReasoningText(raw).text;
    if (cleaned === '') continue;
    const pick = splitSentences(cleaned).find((s) => isGoalSentence(s));
    if (pick) return clampOneLine(pick).slice(0, 160);
  }
  return '';
}

/** 子目标行：优先**推理自述目标**（reasoningGoalOf）；无推理时退化到该块第一个 step 的工具 + 参数摘要。
 *  设计意图：这一行是最先被扫的字段，必须每块不同，不能是元话术。 */
function goalLineOf(digest) {
  const steps = Array.isArray(digest?.steps) ? digest.steps : [];
  const first = steps.find((st) => String(st?.args ?? '').trim() !== '') ?? (steps.length > 0 ? steps[0] : null);
  const tool = String(first?.tool ?? '').trim();
  const args = String(first?.args ?? '').trim();
  if (args !== '') return clampOneLine(tool !== '' ? tool + ' ' + args : args);
  return digest?.toolLine ? '工具链 ' + String(digest.toolLine) : '（无工具步骤）';
}

/** 结论行：该块**最后一个 step 的结果首行**（实际达成了什么）+ 报错计数。
 *  设计意图：同上，替换掉「N 个 step 按 step 确定性摘要」这类零信息套话。 */
function outcomeLineOf(steps, errorCount) {
  const list = Array.isArray(steps) ? steps : [];
  const withBody = list.filter((st) => stepDigestText(st).trim() !== '');
  const last = withBody.length > 0 ? withBody[withBody.length - 1] : (list.length > 0 ? list[list.length - 1] : null);
  // 结论不能是省略标记：跳过 [≡ step N] 与「… 省略」行，取真实内容行
  const body = stepDigestText(last).split(String.fromCharCode(10)).map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('[≡') && !line.startsWith('…'));
  const tail = body.length > 0 ? clampOneLine(body[0]) : '';
  const tool = String(last?.tool ?? '').trim();
  const parts = [];
  if (tail !== '') parts.push('末步 ' + (tool !== '' ? tool : '工具') + '：' + tail);
  if (errorCount > 0) parts.push('工具报错 ' + String(errorCount) + ' 次');
  if (parts.length === 0) parts.push(String(list.length) + ' 个 step 完成');
  return parts.join('；');
}

export function deterministicStepSummary(operation, digest, opts = {}) {
  // 零截断：stepLines/stepChars/maxChars 兼容旧签名但不再使用；digest 选中的行全部成文。
  const turn = Number.isInteger(opts.turn) ? opts.turn : (Number.isInteger(operation?.turn) ? operation.turn : '?');
  const opId = Number.isInteger(opts.operationId) ? opts.operationId : (Number.isInteger(operation?.operationId) ? operation.operationId : '?');
  // 新引擎 buildOpDigest 已内建跨 step 显式省略；此处不再二次处理。
  const steps = Array.isArray(digest?.steps) ? digest.steps : [];
  let errorCount = 0;
  for (const s of Array.isArray(operation?.steps) ? operation.steps : []) {
    errorCount += Number.isInteger(s?.errors) ? s.errors : 0;
  }
  const lines = ['[操作块摘要 turn ' + String(turn) + ' · 操作 ' + String(opId) + ']'];
  const reasoningGoal = reasoningGoalOf(operation?.steps);
  lines.push('子目标: ' + (reasoningGoal !== '' ? reasoningGoal : goalLineOf(digest)));
  lines.push('结论: ' + outcomeLineOf(steps, errorCount));
  for (const st of steps) {
    const head = 'step ' + String(st?.stepSeq ?? '?') + ' · ' + String(st?.tool ?? 'tool') + (st?.args ? ' · ' + String(st.args) : '');
    const body = String(st?.digest ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '');
    if (body.length === 0) { lines.push('- ' + head); continue; }
    lines.push('- ' + head + ' → ' + body[0]);
    for (const extra of body.slice(1)) lines.push('    ' + extra);
  }
  lines.push('(来源: 确定性摘要 · 按step)');
  return lines.join('\n');
}

/**
 * 调用本地 4B 生成（ollama /api/generate；可选注入 fetch 便于单测）。
 * @param {string} prompt
 * @param {object} [opts] {url, model, timeoutMs, numPredict, temperature, fetch}
 * @returns {Promise<{text: string, truncated: boolean, model: string, doneReason: string}>}
 */
export async function summarizeOperation4B(prompt, opts = {}) {
  const url = String(opts.url ?? DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
  const model = String(opts.model ?? DEFAULT_MODEL);
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
  const numPredict = Number.isInteger(opts.numPredict) && opts.numPredict > 0 ? opts.numPredict : 400;
  const temperature = typeof opts.temperature === 'number' ? opts.temperature : 0.1;
  const priority = ['high', 'normal', 'low'].includes(String(opts.priority ?? '').toLowerCase())
    ? String(opts.priority).toLowerCase() : 'normal';
  const doFetch = typeof opts.fetch === 'function' ? opts.fetch : fetch;
  const numCtx = Number.isInteger(opts.numCtx) && opts.numCtx > 0 ? opts.numCtx : 32768;
  const parallel = Number.isInteger(opts.parallel) && opts.parallel > 0 ? opts.parallel : 1;
  const perRequest = Math.floor(numCtx / parallel);
  const promptTokens = estimatePromptTokens(prompt);
  if (promptTokens + numPredict + 512 > perRequest) {
    throw new Error('prompt-exceeds-ctx: est=' + promptTokens + ' + numPredict=' + numPredict
      + ' > perRequest=' + perRequest + ' (numCtx=' + numCtx + ' / parallel=' + parallel + ')');
  }
  const api = String(opts.api ?? 'ollama');
  return generateLocalResult(prompt, {
    url, model, api, timeoutMs, maxTokens: numPredict, temperature, priority,
    format: false, retries: 1, numCtx, seed: Number.isInteger(opts.seed) ? opts.seed : undefined,
    fetchFn: doFetch, errorLabel: api === 'openai' ? 'openai-compat' : 'ollama',
  });
}

/** 缓存键分隔符（sessionId 为 DSH SessionId 字符串化，不含该分隔符） */
const KEY_SEP = '::';

/** 组装缓存键 */
export function summaryCacheKey(sessionId, turn, operationId) {
  return String(sessionId) + KEY_SEP + String(turn) + KEY_SEP + String(operationId);
}

/**
 * 创建 session 级操作块摘要缓存。
 * @returns {{
 *   set(sessionId: string, ref: {turn:number, operationId:number}, patch?: object): string|null,
 *   get(sessionId: string, ref: {turn:number, operationId:number}): object|undefined,
 *   has(sessionId: string, ref: {turn:number, operationId:number}): boolean,
 *   list(sessionId: string): object[],
 *   listAll(): object[],
 *   clear(): void,
 *   size: number,
 * }}
 */
export function createSummaryCache() {
  const store = new Map();
  const set = (sessionId, ref, patch = {}) => {
    const turn = Number(ref?.turn);
    const operationId = Number(ref?.operationId);
    if (!Number.isInteger(turn) || !Number.isInteger(operationId)) return null;
    const key = summaryCacheKey(sessionId, turn, operationId);
    const prev = store.get(key) ?? null;
    const entry = {
      key,
      sessionId: String(sessionId),
      turn,
      operationId,
      status: patch.status ?? prev?.status ?? 'pending',
      summary: patch.summary !== undefined ? patch.summary : (prev?.summary ?? null),
      reason: patch.reason !== undefined ? patch.reason : (prev?.reason ?? null),
      resultChars: Number.isInteger(patch.resultChars) ? patch.resultChars : (prev?.resultChars ?? 0),
      // L1 失败重试的预算与进度戳（2026-10-12）：缓存会**规范化**条目，未列入的字段会被丢弃——
      // 之前 attempts/progressAt 就是这样被吃掉的（重试判据永远拿不到值 ⇒ 永不重试）。
      attempts: Number.isInteger(patch.attempts) ? patch.attempts : (prev?.attempts ?? null),
      progressAt: Number.isInteger(patch.progressAt) ? patch.progressAt : (prev?.progressAt ?? null),
      updatedAt: Date.now(),
    };
    store.set(key, entry);
    return key;
  };
  const get = (sessionId, ref) => {
    const turn = Number(ref?.turn);
    const operationId = Number(ref?.operationId);
    if (!Number.isInteger(turn) || !Number.isInteger(operationId)) return undefined;
    return store.get(summaryCacheKey(sessionId, turn, operationId));
  };
  const byOrder = (a, b) => (a.turn - b.turn) || (a.operationId - b.operationId);
  return {
    set,
    get,
    has: (sessionId, ref) => get(sessionId, ref) !== undefined,
    list: (sessionId) => {
      const sid = String(sessionId);
      return [...store.values()].filter((e) => e.sessionId === sid).sort(byOrder);
    },
    listAll: () => [...store.values()].sort(byOrder),
    clear: () => store.clear(),
    get size() {
      return store.size;
    },
  };
}

/**
 * 创建生成队列（FIFO + 并发上限 + 键幂等 + 空闲通知）。
 *
 * 队列只负责调度与错误隔离；「原始输出 → done/failed」的判定由 task.finalize 决定
 * （编排层注入，便于单测注入可控 run/finalize，不依赖真实异步时序）。
 *
 * @param {object} [opts]
 * @param {number} [opts.concurrency] 并发上限（默认 2）
 * @param {(task: object) => Promise<any>} [opts.run] 执行器（默认调 summarizeOperation4B）
 * @param {(task: object, outcome: object) => void} [opts.onSettled] 结算回调
 * @returns {object} { enqueue, has, size, active, stats, onIdle }
 */
export function createSummaryQueue(opts = {}) {
  const concurrency = Number.isInteger(opts.concurrency) && opts.concurrency > 0 ? opts.concurrency : 2;
  const run = typeof opts.run === 'function' ? opts.run : (task) => summarizeOperation4B(task.prompt, task.runOpts ?? {});
  const onSettled = typeof opts.onSettled === 'function' ? opts.onSettled : null;
  const waiting = [];
  const inflight = new Set();
  const idleWaiters = [];
  const stats = { enqueued: 0, settled: 0, failed: 0, deduped: 0 };
  let active = 0;

  const settle = (task, rawOutcome) => {
    stats.settled += 1;
    if (rawOutcome?.status === 'failed') stats.failed += 1;
    if (onSettled) {
      try {
        onSettled(task, rawOutcome);
      } catch {
        /* fail-open：结算回调异常不得影响队列 */
      }
    }
  };

  const notifyIdle = () => {
    if (active === 0 && waiting.length === 0) {
      const ws = idleWaiters.splice(0, idleWaiters.length);
      for (const w of ws) w();
    }
  };

  const pump = () => {
    while (active < concurrency && waiting.length > 0) {
      const task = waiting.shift();
      active += 1;
      Promise.resolve()
        // per-task 执行器优先（2026-10-13：affair 路径一条 turn 需要多次 LLM 调用，单 prompt 的单跑器装不下）
        .then(() => (typeof task.run === 'function' ? task.run(task) : run(task)))
        .then(
          (res) => {
            let outcome;
            try {
              outcome = task.finalize ? task.finalize({ ok: true, result: res }) : { status: 'done' };
            } catch (error) {
              outcome = { status: 'failed', reason: 'finalize: ' + (error instanceof Error ? error.message : String(error)) };
            }
            settle(task, outcome);
          },
          (error) => {
            let outcome;
            try {
              outcome = task.finalize
                ? task.finalize({ ok: false, reason: error instanceof Error ? error.message : String(error) })
                : { status: 'failed', reason: 'run error' };
            } catch (inner) {
              outcome = { status: 'failed', reason: 'finalize: ' + (inner instanceof Error ? inner.message : String(inner)) };
            }
            settle(task, outcome);
          },
        )
        .then(() => {
          active -= 1;
          inflight.delete(task.key);
          pump();
          notifyIdle();
        });
    }
    notifyIdle();
  };

  return {
    /**
     * 入队（键幂等：同键在队中/在跑时不重复入队）。
     * @param {{key: string, prompt?: string, finalize?: Function, runOpts?: object, meta?: object}} task
     * @returns {boolean} 是否真正入队
     */
    enqueue(task) {
      const key = typeof task?.key === 'string' ? task.key : '';
      if (key === '' || inflight.has(key)) {
        stats.deduped += 1;
        return false;
      }
      inflight.add(key);
      stats.enqueued += 1;
      waiting.push(task);
      pump();
      return true;
    },
    has: (key) => inflight.has(key),
    size: () => waiting.length,
    active: () => active,
    stats,
    /**
     * 空闲等待（确定性：队列跑空时 resolve；测试用，无需 sleep）。
     * @returns {Promise<void>}
     */
    onIdle() {
      if (active === 0 && waiting.length === 0) return Promise.resolve();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    },
  };
}

/**
 * K5-B 编排：闭合操作块 → 入队生成 → 结算写缓存（幂等：已入队/已缓存的不重复）。
 *
 * fail-open：任何异常仅记 warn，不抛错、不阻塞主流程；未就绪（pending/failed）时消费侧保留原文。
 *
 * @param {object} params
 * @param {object} params.session dsh Session（读工具结果原文；可 null → 只按元数据兜底）
 * @param {object} params.state 操作块投影 state
 * @param {ReturnType<typeof createSummaryCache>} params.cache
 * @param {ReturnType<typeof createSummaryQueue>} params.queue
 * @param {object} [params.config] 生成侧配置
 * @param {{warn?: Function, info?: Function}} [params.log]
 * @returns {{considered:number, enqueued:number, skippedCached:number, skippedEmpty:number, skippedShadowed:number, error:string|null}}
 */
export function summarizeClosedOperations({ session, state, cache, queue, config = {}, log = null } = {}) {
  const result = { considered: 0, enqueued: 0, generatedDet: 0, skippedCached: 0, skippedEmpty: 0, skippedShadowed: 0, hotHits: 0, retriedFailed: 0, error: null };
  const surfaceSeqs = config.surfaceSeqs instanceof Set ? config.surfaceSeqs : null;
  const mode = config.summaryMode === 'deterministic' ? 'deterministic' : 'llm';
  try {
    if (!cache) return result;
    if (mode === 'llm' && !queue) return result;
    const sessionId = String(session?.id ?? config.sessionId ?? '');
    const ops = Array.isArray(state?.operations) ? state.operations : [];
    const closed = ops
      .filter((op) => op && op.closed === true && Array.isArray(op.steps) && op.steps.some((s) => Array.isArray(s.callIds) && s.callIds.length > 0))
      .sort((a, b) => (a.turn - b.turn) || (a.operationId - b.operationId));
    for (const op of closed) {
      result.considered += 1;
      const ref = { turn: op.turn, operationId: op.operationId };
      const prev = cache.get(sessionId, ref);
      if (prev) {
        if (prev.status !== 'failed') {
          result.skippedCached += 1;      // 幂等：pending/done 不重排
          continue;
        }
        // failed 重试（2026-10-12 用户裁定）：**进度判据**——自上次失败以来会话又闭合了新 op
        // （closed.length 增长）才重试，最多 opRetryMaxAttempts 次，超限即终态。
        // 不用时间：op 折叠只在会话活动时发生（空闲重试没有消费者），且「又有 op 闭合」= surface 变了。
        const maxAttempts = Number.isInteger(config.opRetryMaxAttempts) && config.opRetryMaxAttempts >= 1
          ? config.opRetryMaxAttempts : 3;
        const attempts = Number.isInteger(prev.attempts) ? prev.attempts : 1;
        const advanced = Number.isInteger(prev.progressAt) && closed.length > prev.progressAt;
        if (attempts >= maxAttempts || !advanced) {
          result.skippedCached += 1;      // 预算用尽或会话未推进：不重排
          continue;
        }
        result.retriedFailed = (result.retriedFailed ?? 0) + 1;
      }
      const seqs = blockSeqsOf(op);
      // 已被折叠遮蔽的块（surface 上已无该块节点）→ 不再生成/重复折叠（重启后内存缓存丢失时的剪枝门）
      if (surfaceSeqs && (seqs.length === 0 || !surfaceSeqs.has(seqs[0]))) {
        result.skippedShadowed += 1;
        continue;
      }
      const resultChars = op.steps.reduce((sum, s) => sum + (Number.isInteger(s.resultChars) ? s.resultChars : 0), 0);
      if (resultChars <= 0 || !session) {
        result.skippedEmpty += 1; // 无工具结果可摘要（纯意图块）：不生成
        continue;
      }
      const hydrated = hydrate(session, op, config);
      // 行为学 hints（只读历史热点索引，先于本块登记）：重读风险行 / 重复签名 step 首行加分
      const rankHints = config.hotIndex ? buildRankHints(config.hotIndex, hydrated) : undefined;
      const hydratedChars = Array.isArray(hydrated?.steps)
        ? hydrated.steps.reduce((sum, s) => sum + (typeof s?.resultText === 'string' ? s.resultText.length : 0), 0)
        : resultChars;
      const digest = buildOperationDigest(hydrated, {
        shadowTokens: estimateTextTokens(hydratedChars),
        foldMinSavingTokens: Number.isInteger(config.foldMinSavingTokens) ? config.foldMinSavingTokens : 64,
        minSavingRatio: Number.isFinite(config.summaryMinSavingRatio) ? config.summaryMinSavingRatio : 0.8,
        hints: rankHints,
      }); // 全局候选池 + MI 先验/行为学排序；预算由折叠经济门槛推导，不是固定行数
      // 热点内容观测（零代价：不命中不改变任何行为）——被反复取用的内容不再折叠
      if (config.hotIndex) {
        const hotKey = typeof op.key === 'string' && op.key !== '' ? op.key : String(op.turn) + ':' + String(op.operationId);
        const hotLines = salientLines(hotTextOf(hydrated), { maxLines: config.hotMaxLines ?? 24 });
        const hits = observeContent(config.hotIndex, hotLines, {
          excludeKey: hotKey,
          minLines: config.hotOverlapMinLines ?? 3,
          ratio: config.hotOverlapRatio ?? 0.2,
        });
        if (hits.length > 0) {
          markHot(config.hotIndex, hotKey);
          result.hotHits += hits.length;
        }
        registerBlock(config.hotIndex, hotKey, hotLines, { maxBlocks: config.hotMaxBlocks ?? 120 });
        for (const step of Array.isArray(digest?.steps) ? digest.steps : []) observeCall(config.hotIndex, stepSignatureOf(step));
      }
      if (mode === 'deterministic') {
        // 零 LLM：按 step 直接成文（每 step 保留多行关键内容），当场 done → 本步即可折叠
        const text = deterministicStepSummary(hydrated, digest, {
          turn: op.turn,
          operationId: op.operationId,
        });
        if (typeof text === 'string' && text.trim() !== '') {
          const summary = { hdl: digest.toolLine ? '工具链 ' + digest.toolLine : '', conclusion: '', points: [], rendered: text, source: 'deterministic', format: OP_SUMMARY_FORMAT };
          cache.set(sessionId, ref, { status: 'done', summary, reason: null, resultChars });
          result.generatedDet += 1;
        } else {
          cache.set(sessionId, ref, { status: 'failed', reason: 'empty-deterministic', resultChars });
        }
        continue;
      }
      const prompt = buildOpSummaryPrompt(hydrated, digest);
      cache.set(sessionId, ref, { status: 'pending', reason: null, resultChars });
      const task = {
        key: summaryCacheKey(sessionId, op.turn, op.operationId),
        prompt,
        runOpts: runOptsOf(config),
        meta: { sessionId, turn: op.turn, operationId: op.operationId },
        finalize: (outcome) => resolveOutcome(outcome, { cache, digest, hydrated, ref, sessionId, config, log, resultChars, closedCount: closed.length }),
      };
      if (queue && queue.enqueue(task)) result.enqueued += 1;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    if (log?.warn) log.warn('ca-op-slim 操作块摘要编排失败（fail-open 保留原文）：' + result.error);
  }
  return result;
}

/** 注水（session 或已注水块二选一；异常 → 原样元数据，fail-open） */
function hydrate(session, op, config) {
  try {
    if (typeof config.hydrate === 'function') return config.hydrate(session, op);
    if (typeof op?.steps?.[0]?.resultText === 'string') return op; // 已注水（测试直调）
    // withReasoning: L1 子目标优先取推理自述目标（见 deterministicStepSummary）；其余消费者保持不注水
    return hydrateOperation(session, op, { withReasoning: true }); // 零截断：不再裁剪工具结果原文
  } catch {
    return op;
  }
}

/** 结算结果判定：4B 严格 JSON → done；截断/解析失败/异常 → 确定性兜底 → failed */
function resolveOutcome(outcome, ctx) {
  const { cache, digest, hydrated, ref, sessionId, config, log, resultChars, closedCount = null } = ctx;
  // 失败留重试预算与进度戳（L1 失败重试的判据，见 summarizeClosedOperations）
  const failMeta = () => {
    const prev = cache.get(sessionId, ref);
    return {
      attempts: (Number.isInteger(prev?.attempts) ? prev.attempts : 0) + 1,
      progressAt: Number.isInteger(closedCount) ? closedCount : null,
    };
  };
  const fallbackEnabled = config.deterministicFallbackEnabled !== false;
  const useFallback = (reason) => {
    if (!fallbackEnabled) {
      cache.set(sessionId, ref, { status: 'failed', reason, resultChars });
      return { status: 'failed', reason };
    }
    const text = deterministicOpSummary(hydrated, digest);
    if (typeof text !== 'string' || text.trim() === '') {
      cache.set(sessionId, ref, { status: 'failed', reason, resultChars });
      return { status: 'failed', reason };
    }
    const summary = { hdl: '', conclusion: '', points: [], rendered: text, source: 'deterministic', format: OP_SUMMARY_FORMAT };
    cache.set(sessionId, ref, { status: 'done', summary, reason, resultChars });
    return { status: 'done', summary, reason };
  };
  if (!outcome?.ok) {
    if (log?.info) log.info('ca-op-slim 4B 摘要失败（' + String(outcome?.reason ?? 'unknown') + '）→ 确定性兜底');
    return useFallback('run: ' + String(outcome?.reason ?? 'unknown'));
  }
  const res = outcome.result ?? {};
  if (res.truncated === true && config.summaryTruncationFails !== false) {
    return useFallback('truncated');
  }
  const parsed = parseOpSummary(res.text, { loose: config.summaryLooseParse === true });
  if (!parsed) return useFallback('unparsable');
  const codeFacts = extractDigestFacts(digest);
  const rendered = renderOpSummary({ hdl: parsed.hdl, conclusion: parsed.conclusion, facts: codeFacts }, { turn: ref.turn, operationId: ref.operationId, source: '4b' });
  if (rendered.trim() === '') return useFallback('empty');
  const summary = {
    hdl: parsed.hdl ?? '',
    conclusion: parsed.conclusion ?? '',
    facts: codeFacts,
    points: [],
    rendered,
    source: '4b',
    format: OP_SUMMARY_FORMAT,
  };
  cache.set(sessionId, ref, { status: 'done', summary, reason: null, resultChars });
  return { status: 'done', summary, reason: null };
}

/** 4B 调用参数（配置 → runOpts） */
function runOptsOf(config) {
  return {
    api: config.summaryApi,
    url: config.summaryUrl,
    model: config.summaryModel,
    timeoutMs: config.summaryTimeoutMs,
    numPredict: config.summaryNumPredict,
    temperature: config.summaryTemperature,
    fetch: config.summaryFetch,
    // 上下文预算：后端按并发槽切分 num_ctx（并发 2 ⇒ 每请求 ≈16k）。
    // 不传这两个值，发送前闸门会按整 ctx 放行 ⇒ 并发下 500（2026-10-11 线上 14 条）。
    numCtx: config.summaryNumCtx,
    parallel: config.summaryConcurrency,
  };
}

/**
 * 摘要缓存统计（观测/自证：done/pending/failed 计数 + token 收益）。
 * @param {ReturnType<typeof createSummaryCache>} cache
 * @param {string} sessionId
 * @returns {{total:number, done:number, pending:number, failed:number, savedTokens:number}}
 */
export function summaryCacheStats(cache, sessionId) {
  const out = { total: 0, done: 0, pending: 0, failed: 0, savedTokens: 0 };
  for (const e of cache?.list?.(sessionId) ?? []) {
    out.total += 1;
    if (e.status === 'done') {
      out.done += 1;
      const chars = typeof e.summary?.rendered === 'string' ? e.summary.rendered.length : 0;
      out.savedTokens += estimateSavedTokens(e.resultChars ?? 0, chars);
    } else if (e.status === 'pending') out.pending += 1;
    else out.failed += 1;
  }
  return out;
}

/** 摘要文本 token 估算（导出给消费侧统一口径） */
export function summaryTokens(text) {
  return estimateTextTokens(text);
}
