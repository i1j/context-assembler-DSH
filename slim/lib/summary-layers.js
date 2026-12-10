/**
 * lib/summary-layers.js — Elm / Fct / Gst 三层摘要的纯函数原型。
 *
 *   Elm（step 候选包）：无损候选行 + 分数 + 来源，不做预算选行。
 *   Fct（op 摘要）：合并 op 内全部 Elm，跨 step 去重 + 全局预算选行，输出确定性成文。
 *   Gst（分组摘要）：对组内多个 Fct 做跨 op 去重；可选 4B 整理 prompt（只输出 hdl/conclusion/points）。
 *
 * 说明：本模块只做纯函数，不读写 session/数据库；Elm 的持久化由调用方负责。
 */
import { collectOpCandidates, dedupeLines, lineKeyOf } from './tool-digest.js';
import { deterministicStepSummary, parseOpSummary } from './op-summarize.js';
import { estimatePromptTokens, estimateTextTokens } from './token-estimate.js';
import { affairToLegacyParsed, buildPhaseAffairPrompt, formatFctAffairs, parseFctOoda } from './fct-affair.js';

const NL = String.fromCharCode(10);
const DEFAULT_FRAME_CHARS = 320;

/** 构建单个 step 的 Elm（无损候选包）。 */
export function buildStepElm(step, opts = {}) {
  const turn = Number.isInteger(opts.turn) ? opts.turn : 0;
  const operationId = Number.isInteger(opts.operationId) ? opts.operationId : 0;
  const pseudo = { turn, operationId, steps: [step] };
  const collected = collectOpCandidates(pseudo);
  const info = collected.steps[0] ?? {};
  return {
    stepSeq: Number.isInteger(info.stepSeq) ? info.stepSeq : 0,
    tool: typeof info.tool === 'string' ? info.tool : 'tool',
    args: typeof info.args === 'string' ? info.args : '',
    lines: collected.candidates.map((c) => ({ key: c.key, text: c.text, score: c.score, order: c.order })),
    stats: { uniqueLineCount: info.uniqueLineCount ?? 0, duplicateCount: info.duplicateCount ?? 0 },
  };
}

/** 构建一个 op 的全部 Elm（step 顺序）。 */
export function buildElms(operation, opts = {}) {
  const steps = Array.isArray(operation?.steps) ? operation.steps : [];
  const turn = Number.isInteger(operation?.turn) ? operation.turn : 0;
  const operationId = Number.isInteger(operation?.operationId) ? operation.operationId : 0;
  return steps.map((step, index) => {
    const elm = buildStepElm(step, { turn, operationId });
    return { ...elm, stepIndex: index };
  });
}

/**
 * 合并 Elm：跨 step 去重 + groupSeen（跨 op 分组去重）+ 预算选行。
 * @param {Array<object>} elms buildElms 输出
 * @param {{shadowTokens?:number, foldMinSavingTokens?:number, minSavingRatio?:number,
 *          groupSeen?:Map<string,string>|Set<string>, promotedKeys?:Set<string>, frameChars?:number}} [opts]
 */
export function mergeElms(elms, opts = {}) {
  const list = Array.isArray(elms) ? elms : [];
  const shadowTokens = Number.isInteger(opts.shadowTokens) && opts.shadowTokens > 0 ? opts.shadowTokens : 0;
  const foldMinSavingTokens = Number.isInteger(opts.foldMinSavingTokens) ? opts.foldMinSavingTokens : 64;
  const minSavingRatio = Number.isFinite(opts.minSavingRatio) && opts.minSavingRatio >= 0 && opts.minSavingRatio < 1 ? opts.minSavingRatio : 0.8;
  const promoted = opts.promotedKeys instanceof Set ? opts.promotedKeys : new Set();
  const groupSeen = opts.groupSeen instanceof Map ? opts.groupSeen : null;
  const frameChars = Number.isInteger(opts.frameChars) && opts.frameChars > 0 ? opts.frameChars : DEFAULT_FRAME_CHARS;

  const candidates = [];
  const seen = new Map();
  const duplicates = [];
  const groupDuplicates = [];
  let order = 0;
  for (const elm of list) {
    const stepSeq = Number.isInteger(elm?.stepSeq) ? elm.stepSeq : 0;
    const lines = Array.isArray(elm?.lines) ? elm.lines : [];
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const key = typeof line?.key === 'string' ? line.key : lineKeyOf(String(line?.text ?? ''));
      if (groupSeen && groupSeen.has(key)) {
        groupDuplicates.push({ key, stepSeq, firstOpKey: groupSeen.get(key), text: String(line?.text ?? '') });
        continue;
      }
      if (seen.has(key)) {
        duplicates.push({ key, stepSeq, firstStepSeq: seen.get(key).stepSeq, text: String(line?.text ?? '') });
        continue;
      }
      const baseScore = Number.isFinite(line?.score) ? line.score : 0;
      const promotedBonus = promoted.has(key) ? 100 : 0;
      const c = {
        key,
        text: String(line?.text ?? ''),
        stepSeq,
        stepIndex: Number.isInteger(elm?.stepIndex) ? elm.stepIndex : 0,
        lineIndex: li,
        order: order++,
        score: baseScore + promotedBonus,
        occurrences: 1,
        promoted: promoted.has(key),
      };
      candidates.push(c);
      seen.set(key, c);
    }
  }

  // 结构必选：末个 step 的首个候选（结论行）
  const selected = new Set();
  if (candidates.length > 0) {
    let lastStepSeq = -1;
    for (const c of candidates) if (c.stepSeq > lastStepSeq) lastStepSeq = c.stepSeq;
    const conclusion = candidates.find((c) => c.stepSeq === lastStepSeq && c.lineIndex === 0);
    if (conclusion) selected.add(conclusion);
  }
  for (const c of candidates) if (c.promoted) selected.add(c);

  if (shadowTokens > 0) {
    const requiredSaving = Math.max(foldMinSavingTokens, Math.ceil(shadowTokens * minSavingRatio));
    const budgetTokens = Math.max(0, shadowTokens - requiredSaving);
    const frameTokens = estimateTextTokens(frameChars);
    let bodyChars = 0;
    for (const c of selected) bodyChars += c.text.length + 1;
    const sorted = candidates
      .filter((c) => !selected.has(c))
      .sort((a, b) => (b.score - a.score) || (a.order - b.order));
    for (const c of sorted) {
      const nextChars = bodyChars + c.text.length + 1;
      if (frameTokens + estimateTextTokens(nextChars) <= budgetTokens) {
        selected.add(c);
        bodyChars = nextChars;
      }
    }
  } else {
    for (const c of candidates) selected.add(c);
  }

  const omitted = candidates.filter((c) => !selected.has(c));
  const selectedTokens = Array.from(selected).reduce((sum, c) => sum + estimateTextTokens(c.text), 0);
  const allTokens = candidates.reduce((sum, c) => sum + estimateTextTokens(c.text), 0);
  return {
    candidates,
    selected,
    omitted,
    duplicates,
    groupDuplicates,
    stats: {
      candidates: candidates.length,
      selected: selected.size,
      omitted: omitted.length,
      duplicates: duplicates.length,
      groupDuplicates: groupDuplicates.length,
      allTokens,
      selectedTokens,
      promotedSelected: candidates.filter((c) => c.promoted && selected.has(c)).length,
    },
  };
}

/** 由 mergeElms 结果渲染 Fct（沿用 deterministicStepSummary 的成文规则）。 */
export function renderFct(operation, merged) {
  const steps = Array.isArray(operation?.steps) ? operation.steps : [];
  const byStep = new Map();
  for (const c of merged.selected) {
    if (!byStep.has(c.stepSeq)) byStep.set(c.stepSeq, []);
    byStep.get(c.stepSeq).push(c);
  }
  const digestSteps = steps.map((step, index) => {
    const stepSeq = Number.isInteger(step?.stepSeq) ? step.stepSeq : index + 1;
    const list = (byStep.get(stepSeq) ?? []).slice().sort((a, b) => a.lineIndex - b.lineIndex);
    const lines = list.map((c) => c.text);
    const total = dedupeLines(typeof step?.resultText === 'string' ? step.resultText : '').filter((l) => l.trim() !== '').length;
    const omitted = Math.max(0, total - lines.length);
    const digest = lines.join(NL) + (omitted > 0 ? (lines.length > 0 ? NL : '') + '… 省略 ' + String(omitted) + ' 行（低 MI 先验）' : '');
    const names = Array.isArray(step?.names) && step.names.length > 0 ? step.names.join('+') : 'tool';
    const args = Array.isArray(step?.callArgs)
      ? step.callArgs.map((c) => String(c?.argsSummary ?? '')).filter((x) => x !== '').join(' | ')
      : '';
    return { stepSeq, tool: names, args, digest };
  });
  const counts = new Map();
  for (const step of digestSteps) for (const n of step.tool.split('+')) counts.set(n, (counts.get(n) ?? 0) + 1);
  const toolLine = [...counts.entries()].map(([n, c]) => n + 'x' + c).join(' -> ');
  const text = deterministicStepSummary(operation, { toolLine, steps: digestSteps }, { turn: operation?.turn, operationId: operation?.operationId });
  return { text, toolLine, steps: digestSteps };
}

/** 从注水 op 直接生成 Fct（Elm → merge → render）。 */
export function buildFct(operation, opts = {}) {
  const elms = Array.isArray(opts.elms) ? opts.elms : buildElms(operation, opts);
  const shadowChars = (Array.isArray(operation?.steps) ? operation.steps : [])
    .reduce((sum, s) => sum + (typeof s?.resultText === 'string' ? s.resultText.length : 0), 0);
  const shadowTokens = Number.isInteger(opts.shadowTokens) && opts.shadowTokens > 0 ? opts.shadowTokens : estimateTextTokens(shadowChars);
  const merged = mergeElms(elms, { ...opts, shadowTokens });
  const rendered = renderFct(operation, merged);
  return { text: rendered.text, elms, merged, toolLine: rendered.toolLine, steps: rendered.steps };
}

/**
 * 组内跨 op 去重：把后续 Fct 中与前面完全相同的行替换为引用标记。
 * 只处理正文行；块头与来源行保留，避免破坏可读性。
 */
export function buildGst(fcts, opts = {}) {
  const list = Array.isArray(fcts) ? fcts : [];
  const seen = new Map();
  const outLines = [];
  let duplicateLines = 0;
  let duplicateTokens = 0;
  let keptTokens = 0;
  for (const fct of list) {
    const opId = fct && fct.operationId !== undefined ? fct.operationId : (fct && fct.opId) ?? '?';
    const text = String(fct?.text ?? '');
    for (const raw of text.split(NL)) {
      const line = raw.trimEnd();
      if (line === '') continue;
      if (line.startsWith('[操作块摘要')) continue;
      if (line.startsWith('(来源:')) continue;
      const key = lineKeyOf(line);
      const first = seen.get(key);
      if (first !== undefined && first !== opId) {
        duplicateLines += 1;
        duplicateTokens += estimateTextTokens(line);
        outLines.push('[≡ 组内 op ' + String(first) + ']');
        continue;
      }
      if (first === undefined) seen.set(key, opId);
      keptTokens += estimateTextTokens(line);
      outLines.push(line);
    }
  }
  const header = list.length > 0 ? '[分组摘要 op ' + String(list[0].operationId ?? '?') + '–' + String(list[list.length - 1].operationId ?? '?') + ']' : '[分组摘要]';
  return {
    text: [header, ...outLines].join(NL),
    stats: { fcts: list.length, duplicateLines, duplicateTokens, keptTokens, savedTokens: duplicateTokens },
  };
}

/** Gst 的 4B 整理 prompt：hdl/conclusion/points + facts（逐字保留关键事实，供事实闸门验收）。 */
export function buildGstPrompt(fcts, opts = {}) {
  const list = Array.isArray(fcts) ? fcts : [];
  const lines = [
    '你是任务阶段（phase）级摘要器。下面是同一个阶段的若干 op 摘要。',
    '请把它们压缩成一条阶段小结：低价值回显、重复路径、状态行应省略；跨 op 重复的事实只留一次。',
    '只输出严格 JSON，不要围栏、不要解释：',
    '{"hdl":"≤20字阶段名","conclusion":"≤200字阶段结论","facts":["≤8条关键事实，逐字摘录路径/file:line/命令/错误码/数字结果"],"points":["0-3条≤40字要点"]}',
    'facts 必须逐字来自材料（宁少勿造），不得改写补全；conclusion 只做组织，不要重复 facts。',
    '不要发明输入中没有的信息；points 可以为空数组。',
    '',
    'op 摘要：',
  ];
  for (const fct of list) {
    const opId = fct && fct.operationId !== undefined ? fct.operationId : '?';
    lines.push('--- op ' + String(opId) + ' ---');
    lines.push(String(fct?.text ?? ''));
  }
  return lines.join(NL);
}

/**
 * Gst 的 CA 契约 prompt：一个 phase = 一个 affair（buildPhaseAffairPrompt）。
 * 材料仍用 buildGstPrompt 渲染出的 op 摘要段（去掉旧指令头，只留材料）。
 */
export function buildGstAffairPrompt(fcts, opts = {}) {
  const list = Array.isArray(fcts) ? fcts : [];
  const full = buildGstPrompt(list, opts);
  const marker = 'op 摘要：';
  const at = full.indexOf(marker);
  const material = at >= 0 ? full.slice(at + marker.length).trim() : full;
  const first = Number.isInteger(list[0]?.operationId) ? list[0].operationId : '?';
  const last = Number.isInteger(list[list.length - 1]?.operationId) ? list[list.length - 1].operationId : first;
  const label = first === last ? '分组摘要 op ' + String(first) : '分组摘要 op ' + String(first) + '–' + String(last);
  return buildPhaseAffairPrompt(material, { label, carry: opts.carry, targetChars: opts.targetChars, contextHead: opts.contextHead });
}

/** 解析 Gst 的 4B 输出；失败返回 null。
 *  2026-10-09：优先按 CA 契约（v3-multi-affair-ooda）解析并附 \`affairs\`；
 *  旧形状（hdl/conclusion/facts/points）继续兼容——确定性兜底产物与历史缓存仍是旧形状。 */
export function parseGst(text) {
  const raw = String(text ?? '');
  const affairRes = parseFctOoda(raw, { loose: false });
  if (affairRes.status === 'ok' && Array.isArray(affairRes.affairs) && affairRes.affairs.length > 0) {
    const base = { ...affairToLegacyParsed(affairRes.affairs[0]), affairs: affairRes.affairs };
    return affairRes.repaired ? { ...base, repaired: affairRes.repaired } : base;
  }
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const obj = JSON.parse(raw.slice(start, i + 1));
          if (!obj || typeof obj !== 'object') return null;
          return {
            hdl: String(obj.hdl ?? obj.goal ?? '').trim(),
            conclusion: String(obj.conclusion ?? obj.summary ?? '').trim(),
            facts: Array.isArray(obj.facts) ? obj.facts.map((f) => String(f).trim()).filter((f) => f !== '') : [],
            points: Array.isArray(obj.points) ? obj.points.map((p) => String(p).trim()).filter((p) => p !== '') : [],
          };
        } catch { return null; }
      }
    }
  }
  return null;
}

// ─── 超限分块与两遍摘要（carry） ─────────────────────────────────────────────

const DEFAULT_CHUNK_BUDGET_TOKENS = 12000;

/**
 * 通用分块器：按顺序装入 unit，保持顺序；单个 unit 超预算时单独成块并标记 oversize。
 * @param {Array<object>} units
 * @param {{budgetTokens?:number, tokensOf?:(unit:object)=>number}} [opts]
 * @returns {Array<{units:Array<object>, tokens:number, oversize:boolean}>}
 */
export function planSummaryChunks(units, opts = {}) {
  const list = Array.isArray(units) ? units : [];
  const budgetTokens = Number.isInteger(opts.budgetTokens) && opts.budgetTokens > 0 ? opts.budgetTokens : DEFAULT_CHUNK_BUDGET_TOKENS;
  const tokensOf = typeof opts.tokensOf === 'function' ? opts.tokensOf : (u) => estimateTextTokens(String(u?.text ?? ''));
  const chunks = [];
  let cur = null;
  for (const unit of list) {
    const t = Math.max(1, Number(tokensOf(unit)) || 1);
    if (t > budgetTokens) {
      if (cur) { chunks.push(cur); cur = null; }
      chunks.push({ units: [unit], tokens: t, oversize: true });
      continue;
    }
    if (cur && cur.tokens + t > budgetTokens) { chunks.push(cur); cur = null; }
    if (!cur) cur = { units: [], tokens: 0, oversize: false };
    cur.units.push(unit);
    cur.tokens += t;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/** 单个 step 仍超预算时按行拆块（零截断，保持原行）。 */
function splitStepLines(unit, budgetTokens) {
  const lines = dedupeLines(String(unit?.text ?? '')).map((l) => l.trim()).filter((l) => l !== '');
  const lineUnits = lines.map((text, index) => ({
    kind: 'line',
    stepIndex: unit.stepIndex,
    stepSeq: unit.stepSeq,
    lineIndex: index,
    text,
    tokens: estimateTextTokens(text),
  }));
  return planSummaryChunks(lineUnits, { budgetTokens, tokensOf: (u) => u.tokens });
}

/**
 * op 级分块：优先按 step 边界切；单个 step 超预算时按行切。
 * @param {object} operation 注水 op
 * @param {{budgetTokens?:number}} [opts]
 */
export function planOpChunks(operation, opts = {}) {
  const budgetTokens = Number.isInteger(opts.budgetTokens) && opts.budgetTokens > 0 ? opts.budgetTokens : DEFAULT_CHUNK_BUDGET_TOKENS;
  const steps = Array.isArray(operation?.steps) ? operation.steps : [];
  const units = steps.map((step, index) => {
    const text = String(step?.resultText ?? '');
    const args = Array.isArray(step?.callArgs) ? step.callArgs.map((c) => String(c?.argsSummary ?? '')).join(' ') : '';
    const material = args !== '' ? args + NL + text : text;
    return {
      kind: 'step',
      stepIndex: index,
      stepSeq: Number.isInteger(step?.stepSeq) ? step.stepSeq : index + 1,
      name: Array.isArray(step?.names) && step.names.length > 0 ? step.names.join('+') : 'tool',
      text: material,
      tokens: estimateTextTokens(material.length),
    };
  });
  const total = units.reduce((sum, u) => sum + u.tokens, 0);
  if (total <= budgetTokens) return [{ units, tokens: total, oversize: false }];
  const chunks = planSummaryChunks(units, { budgetTokens, tokensOf: (u) => u.tokens });
  const out = [];
  for (const chunk of chunks) {
    if (chunk.oversize && chunk.units.length === 1 && chunk.units[0].kind === 'step') {
      out.push(...splitStepLines(chunk.units[0], budgetTokens));
    } else {
      out.push(chunk);
    }
  }
  return out;
}

/**
 * 两遍摘要 carry prompt：每段输出“到目前为止的完整小结”，上一段小结仅作上下文，不算新事实。
 * @param {'op'|'gst'} kind
 * @param {{material:string, carryText?:string, partIndex?:number, partCount?:number}} opts
 */
export function buildCarryPrompt(kind, opts = {}) {
  const material = String(opts.material ?? '');
  const carry = String(opts.carryText ?? '');
  const part = Number.isInteger(opts.partIndex) ? opts.partIndex : 1;
  const total = Number.isInteger(opts.partCount) ? opts.partCount : 1;
  const head = kind === 'gst'
    ? [
        '你是任务阶段（phase）级摘要器。下面是同一条阶段小结的分段重建任务。',
        '只输出严格 JSON，不要围栏、不要解释：',
        '{"hdl":"≤20字阶段名","conclusion":"≤200字阶段结论","facts":["≤8条关键事实，逐字摘录"],"points":["0-3条≤40字要点"]}',
      ]
    : [
        '你是代码/工具调用记录的精炼器。下面是同一次操作块摘要的分段重建任务。',
        '只输出严格 JSON，不要围栏、不要解释：',
        '{"hdl":"≤30字子目标名","conclusion":"≤120字关键结论","facts":["关键路径/命令/错误码，逐字来自材料"]}',
      ];
  const lines = [...head,
    '当前第 ' + String(part) + '/' + String(total) + ' 段。',
    carry !== ''
      ? '上一段小结（仅作上下文；不要把它当作新材料，也不要重复其中已经写过的内容，只用于保持连续性）：' + carry
      : '这是第一段，没有上一段小结。',
    '本段材料：',
    material,
    '要求：输出到目前为止的完整小结。只依据上方材料与上一段小结；不要发明输入中没有的信息。',
  ];
  return lines.join(NL);
}

/** 解析 carry 输出：op 走 parseOpSummary，gst 走 parseGst。 */
export function parseCarry(kind, text) {
  if (kind === 'gst') return parseGst(text);
  return parseOpSummary(text, {});
}

/**
 * 顺序执行分块两遍摘要：每段调用 run(prompt)，把上段输出作为下段 carry；返回最后一段解析结果。
 * @param {Array<object>} chunks planSummaryChunks/planOpChunks 输出
 * @param {{kind?:'op'|'gst', run:(prompt:string, meta:object)=>Promise<string|{text:string}>, buildMaterial?:(chunk:object, index:number)=>string}} opts
 */
export async function summarizeChunksWithCarry(chunks, opts = {}) {
  const kind = opts.kind === 'gst' ? 'gst' : 'op';
  const list = Array.isArray(chunks) ? chunks : [];
  const run = typeof opts.run === 'function' ? opts.run : null;
  if (!run) throw new Error('summarizeChunksWithCarry: run is required');
  const buildMaterial = typeof opts.buildMaterial === 'function'
    ? opts.buildMaterial
    : (chunk) => (Array.isArray(chunk?.units) ? chunk.units.map((u) => String(u?.text ?? '')).join(NL) : '');
  let carryText = '';
  let parsed = null;
  const parts = [];
  for (let i = 0; i < list.length; i += 1) {
    const chunk = list[i];
    const material = String(buildMaterial(chunk, i) ?? '');
    const prompt = buildCarryPrompt(kind, { material, carryText, partIndex: i + 1, partCount: list.length });
    const out = await run(prompt, { partIndex: i + 1, partCount: list.length, chunk });
    const text = typeof out === 'string' ? out : String(out?.text ?? '');
    const p = parseCarry(kind, text);
    parts.push({ prompt, text, parsed: p });
    if (p) parsed = p;
    carryText = p ? JSON.stringify(p) : text;
  }
  return { parsed, parts };
}

// ─── Gst 4B 整理 + 超限分块 carry + 静默截断观测 ─────────────────────────────

/** Gst prompt 固定帧（组头/字段说明）的 token 估算；分块预算需先扣除。 */
export function gstPromptFrameTokens() {
  return estimateTextTokens(buildGstPrompt([]));
}

/**
 * 把组内 Fct 按 Gst 4B 预算切块（保序；单 Fct 超预算时单独成块并标 oversize）。
 * 预算单位与 estimateTextTokens 一致；实际 prompt 会额外加上固定帧，故先扣除。
 * @param {Array<{operationId?:number,text?:string}>} fcts
 * @param {{chunkBudgetTokens?:number,frameTokens?:number}} [opts]
 * @returns {Array<{units:Array<object>,tokens:number,oversize:boolean}>}
 */
export function planGstChunks(fcts, opts = {}) {
  const list = Array.isArray(fcts) ? fcts : [];
  const budgetTokens = Number.isInteger(opts.chunkBudgetTokens) && opts.chunkBudgetTokens > 0 ? opts.chunkBudgetTokens : DEFAULT_CHUNK_BUDGET_TOKENS;
  const frameTokens = Number.isInteger(opts.frameTokens) && opts.frameTokens >= 0 ? opts.frameTokens : gstPromptFrameTokens();
  const contentBudget = Math.max(1, budgetTokens - frameTokens);
  const units = list.map((fct) => ({
    operationId: fct?.operationId,
    opId: fct?.opId,
    text: String(fct?.text ?? ''),
    tokens: estimateTextTokens(String(fct?.text ?? '')),
  }));
  return planSummaryChunks(units, { budgetTokens: contentBudget, tokensOf: (u) => u.tokens });
}

/** 渲染 4B Gst 解析结果为可折叠文本（零截断；4B 来源不写来源标记）。 */
/**
 * phase 的 OODA 契约渲染（2026-10-11 用户裁定：phase 也要四段，参考 CA 的 turn 渲染）。
 * 头部沿用 `[分组摘要 op a–b]`（不破坏既有消费者）；正文 = 各事务 hdl + OODA 四段（formatFctAffairs）。
 */
export function renderGstAffairs(affairs, meta = {}) {
  const first = Number.isInteger(meta?.firstOperationId) ? meta.firstOperationId : '?';
  const last = Number.isInteger(meta?.lastOperationId) ? meta.lastOperationId : first;
  const header = first === last
    ? '[分组摘要 op ' + String(first) + ']'
    : '[分组摘要 op ' + String(first) + '–' + String(last) + ']';
  const body = formatFctAffairs(Array.isArray(affairs) ? affairs : []);
  return body ? header + NL + body : header;
}

export function renderGst(parsed, meta = {}) {
  const first = Number.isInteger(meta?.firstOperationId) ? meta.firstOperationId : '?';
  const last = Number.isInteger(meta?.lastOperationId) ? meta.lastOperationId : first;
  const header = first === last
    ? '[分组摘要 op ' + String(first) + ']'
    : '[分组摘要 op ' + String(first) + '–' + String(last) + ']';
  const lines = [header];
  const hdl = String(parsed?.hdl ?? '').trim();
  const conclusion = String(parsed?.conclusion ?? '').trim();
  if (hdl !== '') lines.push('子目标: ' + hdl);
  if (conclusion !== '') lines.push('结论: ' + conclusion);
  const facts = Array.isArray(parsed?.facts) ? parsed.facts.map((f) => String(f ?? '').trim()).filter((f) => f !== '') : [];
  if (facts.length > 0) lines.push('事实: ' + facts.join(' | '));
  const points = Array.isArray(parsed?.points) ? parsed.points.map((p) => String(p ?? '').trim()).filter((p) => p !== '') : [];
  for (const p of points) lines.push('- ' + p);
  if (meta?.source === 'deterministic') lines.push('(来源: 确定性摘要)');
  return lines.join(NL);
}

/**
 * 静默截断观测：用 ollama 返回的 prompt_eval_count 与预估输入 token 比对。
 * 仅对足够长的 prompt 判定（短 prompt 的字符/4 启发式误差大），且只在实际值显著低于预估时告警。
 * @param {string} prompt
 * @param {number|undefined|null} promptEvalCount
 * @param {{expectedTokens?:number,minExpectedTokens?:number,minRatio?:number}} [opts]
 * @returns {{detected:boolean,reason:string,expectedTokens:number,promptEvalCount:number|null,threshold:number|null}}
 */
export function detectPromptTruncation(prompt, promptEvalCount, opts = {}) {
  const expectedTokens = Number.isFinite(opts.expectedTokens) && opts.expectedTokens > 0
    ? Math.round(opts.expectedTokens)
    : estimateTextTokens(String(prompt ?? ''));
  const actual = Number(promptEvalCount);
  const minExpectedTokens = Number.isInteger(opts.minExpectedTokens) && opts.minExpectedTokens > 0 ? opts.minExpectedTokens : 512;
  const minRatio = Number.isFinite(opts.minRatio) && opts.minRatio > 0 && opts.minRatio <= 1 ? opts.minRatio : 0.8;
  if (!Number.isFinite(actual) || actual <= 0 || expectedTokens < minExpectedTokens) {
    return { detected: false, reason: 'no-data', expectedTokens, promptEvalCount: Number.isFinite(actual) ? actual : null, threshold: null };
  }
  const threshold = Math.max(1, Math.floor(expectedTokens * minRatio));
  const detected = actual < threshold;
  return {
    detected,
    reason: detected ? 'prompt-eval-below-expected' : 'ok',
    expectedTokens,
    promptEvalCount: actual,
    threshold,
  };
}

/**
 * 4B 整理一个 Gst：预算内一次调用；超预算走 planGstChunks + carry 两遍摘要（零截断）。
 * run 返回 string 或 {text, truncated, promptEvalCount}；解析失败/调用失败由调用方决定是否回落 buildGst。
 * @param {Array<{operationId?:number,text?:string}>} fcts
 * @param {{run:(prompt:string,meta?:object)=>Promise<string|object>,maxPromptTokens?:number,chunkBudgetTokens?:number,truncationMinExpectedTokens?:number,truncationMinRatio?:number}} opts
 */

/**
 * 发送前可用的 prompt token 预算：num_ctx − num_predict − 模板余量。
 * 2026-10-11：线上 14 条 `Context size has been exceeded` 的根因是**估算口径**——
 * 经济口径 chars/4 对中文低估 2.1~2.9×，导致「预算内」的 prompt 真实达 2~3 万 token 撞上 num_ctx。
 * 本函数 + estimatePromptTokens 组成发送前硬闸门。
 */
export function promptBudgetTokens(numCtx, numPredict, marginTokens = 1024, parallel = 1) {
  const ctx = Number.isInteger(numCtx) && numCtx > 0 ? numCtx : 32768;
  const np = Number.isInteger(numPredict) && numPredict > 0 ? numPredict : 400;
  // 后端（llama.cpp / ollama 代理）把上下文**按并发槽切分**：实测并发 2 时每请求可用 ≈ 16384
  // （16500/20000 token 双双 500，单请求 24000 仍 OK）。预算必须按每请求份额算，否则并发即撞墙。
  const slots = Number.isInteger(parallel) && parallel > 0 ? parallel : 1;
  return Math.max(1024, Math.floor(ctx / slots) - np - marginTokens);
}

/**
 * 把一组 unit 适配进 ctx 预算：超了先按比例裁剪各 unit 的 text（保留模板与指令尾部），
 * 避免「单个 Fct 过大 ⇒ 分块无法再分 ⇒ 直接撞后端上下限」。
 * @returns {{units:any[], prompt:string, trimmed:boolean}}
 */
export function fitUnitsToCtx(units, buildPrompt, ctxBudget) {
  const list = Array.isArray(units) ? units : [];
  const prompt = buildPrompt(list);
  if (estimatePromptTokens(prompt) <= ctxBudget) return { units: list, prompt, trimmed: false };
  const tpl = estimatePromptTokens(buildPrompt(list.map((u) => ({ ...u, text: '' }))));
  const allowed = Math.max(256, ctxBudget - tpl);
  const total = list.reduce((n, u) => n + estimatePromptTokens(String(u?.text ?? '')), 0);
  let ratio = total > 0 ? allowed / total : 1;
  if (ratio >= 1) return { units: list, prompt, trimmed: false };
  // 按比例裁剪会因分隔符/块开销而不精确 ⇒ 迭代收缩直到真的进预算（失败兜底取最后一次）
  let last = { units: list, prompt, trimmed: true };
  for (let i = 0; i < 8; i += 1) {
    const out = list.map((u) => {
      const t = String(u?.text ?? '');
      const keep = Math.max(0, Math.floor(t.length * ratio));
      return keep >= t.length ? u : { ...u, text: t.slice(0, keep) + '\n…（材料超上下文预算，已截断）' };
    });
    const p = buildPrompt(out);
    last = { units: out, prompt: p, trimmed: true };
    if (estimatePromptTokens(p) <= ctxBudget) break;
    ratio *= 0.75;
  }
  return last;
}
export async function summarizeGst4B(fcts, opts = {}) {
  const list = Array.isArray(fcts) ? fcts : [];
  const run = typeof opts.run === 'function' ? opts.run : null;
  if (!run) throw new Error('summarizeGst4B: run is required');
  const fallback = buildGst(list);
  if (list.length === 0) {
    return { parsed: null, text: fallback.text, fallback, chunks: 0, parts: [], calls: [], truncated: false, silentTruncation: false };
  }
  // 并发槽切分后的每请求预算（Gst 队列并发 = summaryConcurrency ⇒ 运行时传 parallel）
  const ctxBudget = promptBudgetTokens(opts.numCtx, opts.numPredict, 1024, opts.parallel);
  const maxPromptTokens = Math.min(
    Number.isInteger(opts.maxPromptTokens) && opts.maxPromptTokens > 0 ? opts.maxPromptTokens : DEFAULT_CHUNK_BUDGET_TOKENS,
    ctxBudget,
  );
  const chunkBudgetTokens = Math.min(
    Number.isInteger(opts.chunkBudgetTokens) && opts.chunkBudgetTokens > 0 ? opts.chunkBudgetTokens : maxPromptTokens,
    maxPromptTokens,
  );
  const detectOpts = {
    minExpectedTokens: Number.isInteger(opts.truncationMinExpectedTokens) && opts.truncationMinExpectedTokens > 0 ? opts.truncationMinExpectedTokens : 512,
    minRatio: Number.isFinite(opts.truncationMinRatio) ? opts.truncationMinRatio : 0.8,
  };
  const calls = [];
  const invoke = async (prompt, meta) => {
    const out = await run(prompt, meta);
    const text = typeof out === 'string' ? out : String(out?.text ?? '');
    const hasCount = out && typeof out === 'object' && Number.isFinite(Number(out.promptEvalCount ?? out.prompt_eval_count));
    const promptEvalCount = hasCount ? Number(out.promptEvalCount ?? out.prompt_eval_count) : null;
    const truncation = detectPromptTruncation(prompt, promptEvalCount, detectOpts);
    calls.push({ meta: meta ?? null, outputTruncated: out?.truncated === true, promptEvalCount, truncation });
    return { text, truncated: out?.truncated === true, promptEvalCount };
  };
  const renderFor = (parsed) => ((Array.isArray(parsed?.affairs) && parsed.affairs.length > 0)
    ? renderGstAffairs(parsed.affairs, {
      firstOperationId: list[0]?.operationId,
      lastOperationId: list[list.length - 1]?.operationId,
    })
    : renderGst(parsed, {
      firstOperationId: list[0]?.operationId,
      lastOperationId: list[list.length - 1]?.operationId,
      source: '4b',
    }));
  const phasePromptOpts = { carry: opts.carry, targetChars: opts.targetChars, contextHead: opts.contextHead };
  const built = fitUnitsToCtx(list, (u) => buildGstAffairPrompt(u, phasePromptOpts), ctxBudget);
  const wholePrompt = built.prompt;
  if (estimatePromptTokens(wholePrompt) <= maxPromptTokens) {
    const out = await invoke(wholePrompt, { partIndex: 1, partCount: 1, whole: true });
    const parsed = parseGst(out.text);
    return {
      parsed,
      affairs: parsed?.affairs ?? null,
      text: parsed ? renderFor(parsed) : fallback.text,
      fallback,
      chunks: 1,
      parts: [{ parsed }],
      calls,
      rawText: out.text,
      truncated: out.truncated || built.trimmed,
      truncatedForCtx: built.trimmed,
      silentTruncation: calls.some((c) => c.truncation.detected),
    };
  }
  const chunks = planGstChunks(list, { chunkBudgetTokens });
  let trimmedForCtx = built.trimmed;
  const result = await summarizeChunksWithCarry(chunks, {
    kind: 'gst',
    // 每个分块再过一次 ctx 硬闸门：单个 Fct 过大时分块无法再分，必须裁剪材料而不是撞后端 500。
    buildMaterial: (chunk) => {
      const fitted = fitUnitsToCtx(Array.isArray(chunk?.units) ? chunk.units : [],
        (u) => buildGstAffairPrompt(u, phasePromptOpts), ctxBudget);
      if (fitted.trimmed) trimmedForCtx = true;
      return fitted.prompt;
    },
    run: (prompt, meta) => invoke(prompt, meta),
  });
  const parsed = result.parsed;
  return {
    parsed,
    text: parsed ? renderFor(parsed) : fallback.text,
    fallback,
    chunks: chunks.length,
    rawText: (Array.isArray(result.parts) ? result.parts : []).map((p) => String(p?.text ?? '')).filter((t) => t.trim() !== '').join('\n---\n'),
    truncatedForCtx: trimmedForCtx,
    parts: result.parts,
    calls,
    truncated: calls.some((c) => c.outputTruncated),
    silentTruncation: calls.some((c) => c.truncation.detected),
  };
}
