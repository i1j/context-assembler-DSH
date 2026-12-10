/**
 * lib/affair-gen.js — turn → 多 affair(OODA) 生成（移植自 hermes CA 的 F-stage 轮摘要生成）。
 *
 * 来源（逐字对照，2026-10-12）：
 *   - release/hermes/ca/prompts.py::FCT_GENERATION_PROMPT_MULTI_AFFAIR（prompt 规则）
 *   - release/hermes/ca/f_stage.py::_run_f_stage / _call_llm_for_fct（调用与重试、截断处理）
 *   - release/hermes/ca/fct_multi_affair.py::build_fct_multi_affair（v3 装配契约）
 *
 * 相对 hermes 的三处改动（用户 2026-10-12 裁定「稍微改一下，移植过来」）：
 *   1. 输入材料 = ca-op-slim 一级清洗后的本轮材料（lib/reason-clean.js::assembleTurnMaterialText），
 *      不再用 User/Assistant/Tool(name) 原始行 + think 卡；
 *   2. 历史摘要 = 前序 affair 文本（formatFctAffairs），不再用 prev_fct JSON 的 v1 markdown 转换；
 *   3. 调用侧注入 callLlm（保持纯函数、可单测）；解析/短名/契约复用 lib/fct-affair.js。
 *
 * 输出契约不变：FCT_FORMAT_V3 = {"affairs":[{hdl, turns, ooda{四键}}]}，一个 turn 可含多条 affair。
 */
import { FCT_FORMAT_V3, FCT_OODA_KEYS, formatFctAffairs, parseFctOoda } from './fct-affair.js';

const NL = String.fromCharCode(10);

/** prompt 口径版本（进入材料指纹；改 prompt 规则必须 bump） */
export const AFFAIR_PROMPT_VERSION = 1;

/** 默认调用参数（对齐 hermes Config：L1_MAX_TOKENS / L1_TEMPERATURE / LLM_MAX_RETRIES / LLM_TIMEOUT） */
export const AFFAIR_GEN_DEFAULTS = Object.freeze({
  numPredict: 2048,
  temperature: 0.3,
  maxAttempts: 2,
  timeoutMs: 120000,
  hdlMaxChars: 30,
  oodaTargetChars: 480,
});

/**
 * 前序已提取事务 → prompt 文本。空列表时给**明确信号**（对齐 hermes：首轮塞空壳 Fct JSON，
 * 而不是跳过 LLM 或写「无历史回顾」散文）。
 */
export function formatPreviousAffairsForPrompt(affairs) {
  const list = Array.isArray(affairs) ? affairs : [];
  const text = formatFctAffairs(list).trim();
  if (text === '') return '（本轮之前没有任何已提取事务；本轮材料中的独立事务全部是新事务）';
  return text;
}

/**
 * 组装提取 prompt（hermes FCT_GENERATION_PROMPT_MULTI_AFFAIR 的移植版）。
 * @param {string} material 本轮材料（一级清洗后）
 * @param {{turn?: number, previousAffairs?: Array<object>, oodaTargetChars?: number}} [opts]
 * @returns {string}
 */
export function buildAffairExtractionPrompt(material, opts = {}) {
  const turn = Number.isInteger(opts.turn) ? String(opts.turn) : '当前轮';
  const target = Number.isInteger(opts.oodaTargetChars) && opts.oodaTargetChars > 0
    ? opts.oodaTargetChars
    : AFFAIR_GEN_DEFAULTS.oodaTargetChars;
  const prev = formatPreviousAffairsForPrompt(opts.previousAffairs);
  return [
    '你是一个研发对话意图分析器。请对比【前序已提取事务】与【本轮材料】，按**事务（affair）**组织本轮新增的业务意图与技术决策。',
    '一个 turn 里可能同时发生多个独立事务，必须各自成一条 affair（宁多勿少），不得合并。',
    '',
    '【前序已提取事务】',
    prev,
    '',
    '【本轮材料】',
    String(material ?? ''),
    '',
    '【输出规则 - 必须严格遵守】',
    '1. 只输出一个严格 JSON 对象（不要 Markdown 围栏、不要任何解释文字）。',
    '2. 顶层字段：',
    '   - affairs: array，每个独立事务一个对象。一个用户提问可能包含多个独立事务，必须拆分（宁多勿少）；若只有一个，输出单元素数组。',
    '   - 每个 affair 字段：',
    '     * hdl: string，事务短名（先组织 ooda 再总结，≤30 字，禁止代码符号名/英文标识符/文件名/函数名）',
    '     * turns: array<int>，该事务出现的轮次（本轮材料只含当前轮，故为 [' + turn + ']）',
    '     * ooda: object，四个键必须全部出现，值为 string 数组（无内容给空数组）：',
    '       - "现象与问题"：该事务本轮新出现的现象、问题或状态变化',
    '       - "背景与约束"：本轮补充的背景与约束事实',
    '       - "决策与方案"：本轮做出或正在评估的决策与方案',
    '       - "后续行动"：后续要执行的行动',
    '3. OODA 阶段键就是变更记录本身（事务总是处于 OODA 的某一环节）：',
    '   - 把每条变更写进它所属阶段的数组里；同一阶段多个变更拆成多条数组项；',
    '   - 禁止输出 changes 字段，禁止使用【已实施】【计划】【探讨】【已取消】等状态标签；',
    '   - 时态与阶段语义一致：现象/背景用陈述句；已执行的决策用完成时；未执行的方案与后续行动用将来时；被取消的事项用完成时否定（如「已取消…」）。',
    '4. 多事务纪律：',
    '   - 每个 affair 的 ooda 必须自洽，禁止把一个事务的决策写进另一个事务；',
    '   - 每个独立事务必须单独成 affair，禁止合并；同一事务的多条变更分别放入对应阶段。',
    '5. 增量提取：仅提取本轮材料中首次出现、且【前序已提取事务】未记录的内容；历史已有不再重复。若本轮无任何新事务，输出空数组。',
    '6. 只写材料里出现过的事实：不得编造路径/数值/标识符/文件名。',
    '7. 篇幅：每个 affair 的 OODA 四段合计 ≤ ' + String(target) + ' 字（宁短勿长，不得为求短丢事实）；事务数不设上限。',
    '',
    '示例输出：',
    '{"affairs":[{"hdl":"连接池扩容","turns":[' + turn + '],"ooda":{"现象与问题":["连接池耗尽"],"背景与约束":["连接池上限100"],"决策与方案":["连接池扩容到200"],"后续行动":["观察慢查询"]}}]}',
    '',
    '请直接输出 JSON：',
  ].join(NL);
}

/**
 * 生成一个 turn 的多条 affair。
 *
 * @param {{
 *   material: string,
 *   turn?: number,
 *   previousAffairs?: Array<object>,
 *   callLlm?: (prompt: string, meta: {attempt: number, numPredict: number, temperature: number, timeoutMs: number}) => Promise<string|{text?: string, finishReason?: string}>,
 *   config?: Partial<typeof AFFAIR_GEN_DEFAULTS>,
 * }} input
 * @returns {Promise<{status: 'ok'|'partial'|'empty'|'error', affairs: Array<object>, reason?: string, attempts: number, finishReason?: string, promptVersion: number, format: string, prompt?: string}>}
 */
export async function generateTurnAffairs(input = {}) {
  const material = String(input.material ?? '');
  const cfg = Object.assign({}, AFFAIR_GEN_DEFAULTS, input.config ?? {});
  const callLlm = input.callLlm;
  const base = { attempts: 0, promptVersion: AFFAIR_PROMPT_VERSION, format: FCT_FORMAT_V3 };
  if (typeof callLlm !== 'function') return Object.assign({}, base, { status: 'error', reason: 'no-call-llm', affairs: [] });
  if (material.trim() === '') return Object.assign({}, base, { status: 'empty', reason: 'no-material', affairs: [] });

  const prompt = buildAffairExtractionPrompt(material, {
    turn: input.turn,
    previousAffairs: input.previousAffairs,
    oodaTargetChars: cfg.oodaTargetChars,
    hdlMaxChars: cfg.hdlMaxChars,
  });

  let reason = 'parse-failed';
  let finishReason = '';
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt += 1) {
    let res;
    try {
      res = await callLlm(prompt, {
        attempt,
        numPredict: cfg.numPredict,
        temperature: cfg.temperature,
        timeoutMs: cfg.timeoutMs,
      });
    } catch (err) {
      reason = 'llm-error';
      continue;
    }
    const text = typeof res === 'string' ? res : String(res?.text ?? '');
    finishReason = typeof res === 'string' ? '' : String(res?.finishReason ?? '');
    // 截断（finishReason=length）时允许宽松解析：与 hermes 的 partial 多事务路径同义。
    const loose = finishReason === 'length';
    let parsed = parseFctOoda(text, { loose });
    if (parsed.status !== 'ok') {
      // 2026-10-12 实测畸形：affairs 相邻项之间少写 affair 对象的收尾 '}'（报 Expected double-quoted property name）。
      const repaired = repairMissingObjectClose(text);
      if (repaired !== text) parsed = parseFctOoda(repaired, { loose });
    }
    if (parsed.status === 'ok') {
      const affairs = normalizeAffairs(parsed.affairs, input.turn);
      return Object.assign({}, base, {
        status: finishReason === 'length' ? 'partial' : 'ok',
        affairs,
        attempts: attempt,
        finishReason,
        prompt,
      });
    }
    reason = parsed.reason;
  }
  return Object.assign({}, base, { status: 'error', reason, affairs: [], attempts: cfg.maxAttempts, finishReason, prompt });
}

/**
 * 补上 4B 漏写的对象闭合括号（2026-10-12 实测畸形，affair 层专用）。
 *
 * 现象：affairs 数组里相邻两条 affair 之间写作 `},{ `，但前一条少了收尾的 `}`，
 * 直解报 `Expected double-quoted property name at position N`。
 * 规则：**逗号后紧跟的不是字符串键、而当前上下文是对象** ⇒ 先补一个 `}` 再继续。
 * 只修结构性缺括号，不改任何内容字符；对合法 JSON 是恒等变换。
 * 注：不放进共享的 lib/json-repair.js——生产进程仍在跑该模块（op-summarize/l2），
 * 避免改变线上解析行为。
 */
export function repairMissingObjectClose(text) {
  const s = String(text ?? '');
  const out = [];
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      out.push(ch);
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out.push(ch); continue; }
    if (ch === '{' || ch === '[') { stack.push(ch); out.push(ch); continue; }
    if (ch === '}' || ch === ']') {
      const want = ch === '}' ? '{' : '[';
      if (stack.length > 0 && stack[stack.length - 1] === want) stack.pop();
      out.push(ch);
      continue;
    }
    if (ch === ',') {
      if (stack.length > 0 && stack[stack.length - 1] === '{') {
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === String.fromCharCode(10) || s[j] === String.fromCharCode(13) || s[j] === String.fromCharCode(9))) j += 1;
        const nxt = j < s.length ? s[j] : '';
        if (nxt !== '' && nxt !== '"') { out.push('}'); stack.pop(); }
      }
      out.push(ch);
      continue;
    }
    out.push(ch);
  }
  return out.join('');
}

/** 归一：turns 缺失时补当前轮；四键顺序固定（缺口由 parseFctOoda 补齐为空数组） */
export function normalizeAffairs(affairs, turn) {
  const list = Array.isArray(affairs) ? affairs : [];
  const out = [];
  for (let idx = 0; idx < list.length; idx += 1) {
    const a = list[idx] && typeof list[idx] === 'object' ? list[idx] : {};
    const rawOoda = a.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    const ooda = {};
    for (const key of FCT_OODA_KEYS) {
      ooda[key] = Array.isArray(rawOoda[key]) ? rawOoda[key].map((x) => String(x).trim()).filter(Boolean) : [];
    }
    let turns = Array.isArray(a.turns) ? a.turns.map((t) => Number(t)).filter((t) => Number.isInteger(t)) : [];
    if (turns.length === 0 && Number.isInteger(turn)) turns = [turn];
    out.push({ hdl: typeof a.hdl === 'string' ? a.hdl.trim() : '', turns, ooda, _idx: Number.isInteger(a._idx) ? a._idx : idx + 1 });
  }
  return out;
}
