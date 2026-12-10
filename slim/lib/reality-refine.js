/**
 * lib/reality-refine.js — Fct → reality 的 DECIDE / MERGE 精炼（纯函数，零 IO / 零 LLM）。
 *
 * 背景（HANDOFF-2026-09-30 §4 / HANDOFF-2026-10-01 §5-A）：
 *   离线链路此前 reality 只是「每簇一次 4B 综合」，闸门只在合成后抢救时用。本模块补齐流程骨架：
 *     ① 预筛候选：embedding 相似度 top-k（向量由调用方传入，本模块不做 IO）；
 *     ② 承接判定：工作对象同一 + goals 承接 + 家族一致性；**宁分不并**（判不了就新开一条）；
 *     ③ MERGE：逐字段更新（current_state 覆盖 / key_facts 并集去重）+ 守卫
 *        （缩水<50% 拒 / 锚点覆盖<70% 拒）+ salvage/throttle；
 *     ④ 归属 → 参照分割：把最终 reality 归属反推成 gap 级参照，产出
 *        **下游合回**（M，确认虚警）与 **相内混族**（S，漏切候选）两类事件。
 *
 * 与 lib/phase-refine.js 的分工：本模块只做 reality 侧的判定与事件；2×2 / P_D / P_FA /
 * MCC / 互信息仍在 phase-refine.js，由 runner 组合（见 scripts/audit-reality-refine.mjs）。
 */
import { extractLexicalAnchors, guardMergeConsolidation, throttleAppend,
  truncateByAnchorPriority, enforceSectionLimits, REALITY_SECTION_LIMITS } from '../../lib/reality-gates.js';
import { lenientJson, normalizeBoundaries } from './phase-refine.js';

export const REALITY_REFINE_VERSION = '1';

/** DECIDE/MERGE 的默认阈值（全部可被调用方覆盖）。 */
export const REALITY_REFINE_DEFAULTS = {
  topK: 3,
  prefilterMinSim: 0.30,
  decideMinSim: 0.55,
  decideMinShared: 1,
  minCoverage: 0.70,
  salvageCap: 5,
};

// ────────────────────────────── 基础工具 ──────────────────────────────

function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
function nonEmpty(items) {
  return (Array.isArray(items) ? items : []).map((x) => String(x)).filter((s) => s.trim() !== '');
}
function firstNonEmpty(...vals) {
  for (const v of vals) { const s = String(v ?? '').trim(); if (s) return s; }
  return '';
}
function clip(s, n) { return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n); }
function clamp01(x) { return Math.max(0, Math.min(1, Number(x) || 0)); }
function clone(x) { return JSON.parse(JSON.stringify(x)); }
function dedupeItems(items) {
  const seen = new Set();
  const out = [];
  for (const it of nonEmpty(items)) {
    const key = it.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}
function anchorsOf(texts) {
  const out = new Set();
  for (const t of Array.isArray(texts) ? texts : []) {
    for (const a of extractLexicalAnchors(String(t))) out.add(a);
  }
  return out;
}

/** 余弦相似度（向量由调用方提供；维度不一致 → 0）。 */
export function cosineSim(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const den = Math.sqrt(na) * Math.sqrt(nb);
  return den > 0 ? dot / den : 0;
}

/** Fct 参与锚点/向量判定的文本（hdl + 结论）。 */
export function fctAnchorTexts(fct) {
  return [fct && fct.hdl, ...nonEmpty(fct && fct.conclusion)].filter(Boolean).map(String);
}
/** reality 参与锚点/向量判定的文本（name + hdl + 各段）。 */
export function realityAnchorTexts(reality) {
  const cs = isObj(reality && reality.current_status) ? reality.current_status : {};
  const vals = [];
  for (const v of Object.values(cs)) vals.push(...nonEmpty(v));
  return [reality && reality.name, reality && reality.hdl, ...vals].filter(Boolean).map(String);
}
export function fctMaterialText(fct) { return fctAnchorTexts(fct).join(' '); }
export function realityMaterialText(reality) { return realityAnchorTexts(reality).join(' '); }

// ────────────────────────────── ① 预筛候选 ──────────────────────────────

/**
 * embedding 预筛：按余弦相似度取 top-k。
 * @param {number[]} fctVec
 * @param {Array<number[]>} realityVecs
 * @returns {Array<{index:number, sim:number}>} 降序
 */
export function prefilterCandidates(fctVec, realityVecs, { topK = REALITY_REFINE_DEFAULTS.topK, minSim = REALITY_REFINE_DEFAULTS.prefilterMinSim } = {}) {
  const out = [];
  const vectors = Array.isArray(realityVecs) ? realityVecs : [];
  for (let i = 0; i < vectors.length; i += 1) {
    if (!vectors[i] || !fctVec) continue;
    const sim = cosineSim(fctVec, vectors[i]);
    if (sim >= Number(minSim)) out.push({ index: i, sim });
  }
  out.sort((a, b) => (b.sim - a.sim) || (a.index - b.index));
  return out.slice(0, Math.max(0, Math.trunc(Number(topK) || 0)));
}

// ────────────────────────────── ② 承接判定 ──────────────────────────────

/** 锚点桥接：Fct 与 reality 共享多少可验证锚点。 */
export function anchorBridge(fctTexts, realityTexts) {
  const a = anchorsOf(fctTexts);
  const b = anchorsOf(realityTexts);
  let shared = 0;
  for (const x of a) if (b.has(x)) shared += 1;
  const union = a.size + b.size - shared;
  return { shared, jaccard: union > 0 ? shared / union : 0, fctAnchors: a.size, realityAnchors: b.size };
}

/** goals 归一化（去空白与标点，小写）。 */
export function normalizeGoal(s) { return String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); }

/** goals 集合的 Jaccard（归一化后精确匹配，不做分词）。 */
export function goalsOverlapScore(aGoals, bGoals) {
  const A = new Set((Array.isArray(aGoals) ? aGoals : []).map(normalizeGoal).filter(Boolean));
  const B = new Set((Array.isArray(bGoals) ? bGoals : []).map(normalizeGoal).filter(Boolean));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  const [small, big] = A.size <= B.size ? [A, B] : [B, A];
  for (const x of small) if (big.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/**
 * 代码级承接判定：相似度 + 锚点桥接双闸门。
 * 宁分不并：任一不达标即判否（新开一条工作线）。
 */
export function codeDecide({ sim = 0, bridge = {}, minSim = REALITY_REFINE_DEFAULTS.decideMinSim, minShared = REALITY_REFINE_DEFAULTS.decideMinShared } = {}) {
  const s = Number(sim) || 0;
  const shared = Number(bridge && bridge.shared) || 0;
  if (s < minSim) return { assign: false, reason: 'sim-below(' + s.toFixed(3) + '<' + minSim + ')' };
  if (shared < minShared) return { assign: false, reason: 'no-anchor-bridge(' + shared + '<' + minShared + ')' };
  return { assign: true, reason: 'sim+anchor(' + s.toFixed(3) + ',' + shared + ')' };
}

/**
 * 承接判定 prompt（4B/Flash 用）。
 * @param {object} fct
 * @param {object} reality
 * @param {{lean?:boolean}} [opts] lean=true 为**倾斜模式**（复现 "宁并不分" 倾向），用于 flip 检验
 */
export function buildRealityDecidePrompt(fct, reality, { lean = false } = {}) {
  const cs = isObj(reality && reality.current_status) ? reality.current_status : {};
  const leanRule = lean
    ? '5. **倾向承接**：只有能点名出**明确不同的被处理对象**时才判否；看不出对象不同就判是（并入该工作线）；'
    : '5. **宁分不并**：无法点名"同一个被处理对象"时，必须判否（新开一条工作线）；';
  const lines = [
    '你是工作线（reality）承接审查器。下面有一条**已存在**的工作线，和一条新到达的阶段结论（Fct）。',
    '请判断：这条 Fct 是否属于**同一个工作对象**，应当并入该工作线（承接）？',
    '规则：',
    '1. 只输出严格 JSON，不要围栏、不要解释；',
    '2. 判据是**工作对象是否同一**：同目录/同工具/同一话题/同一轮次都不算理由；',
    '3. 看 goals 承接：这条 Fct 的产出是否在推进该工作线的目标；',
    '4. 看家族一致性：关键锚点（文件/路径/数值/专名）是否属于同一族；',
    leanRule,
    '输出：{"assign":true|false,"reason":"中文理由","evidence":"同一对象的具体证据（点名对象/路径）","confidence":0.0-1.0}',
    '',
    '【已有工作线】',
    'name=' + clip(reality && reality.name, 60),
    'hdl=' + clip(reality && reality.hdl, 120),
    '当前状态=' + JSON.stringify(nonEmpty(cs.current_state).slice(0, 5)),
    '持久事实=' + JSON.stringify(nonEmpty(cs.key_facts).slice(0, 5)),
    '目标=' + JSON.stringify(nonEmpty(cs.goals).slice(0, 5)),
    '资源=' + JSON.stringify(nonEmpty(cs.context).slice(0, 5)),
    '',
    '【新 Fct】',
    'hdl=' + clip(fct && fct.hdl, 120),
    '结论=' + JSON.stringify(nonEmpty(fct && fct.conclusion).slice(0, 6)),
  ];
  return lines.join('\n');
}

/** 解析承接判定；解析失败 → assign=false 且 invalid（保守，宁分不并）。 */
export function parseRealityDecide(text) {
  const obj = lenientJson(text);
  const base = { type: 'decide', assign: false, reason: '', evidence: '', confidence: 0, invalid: false };
  if (!obj || typeof obj !== 'object') return { ...base, invalid: true };
  const reason = String(obj.reason ?? '').slice(0, 300);
  const evidence = String(obj.evidence ?? '').slice(0, 300);
  const confidence = clamp01(obj.confidence);
  if (obj.assign !== true) return { ...base, reason, evidence, confidence };
  return { type: 'decide', assign: true, reason, evidence, confidence, invalid: false };
}

/**
 * 组合判定：候选（含 sim/bridge）+ 可选 LLM 判定 → 最终归属。
 * 无 eligible 候选 → index=null（开新工作线）。宁分不并。
 * @param {{candidates?:Array<{index:number,sim:number,bridge?:object}>, verdicts?:Record<number,{assign:boolean,invalid?:boolean}>|null,
 *   minSim?:number, minShared?:number, requireVerdict?:boolean}} args
 */
export function decideAssignment({ candidates = [], verdicts = null, minSim = 0, minShared = 0, requireVerdict = false } = {}) {
  const eligible = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c) continue;
    if ((Number(c.sim) || 0) < minSim) continue;
    if ((Number(c.bridge && c.bridge.shared) || 0) < minShared) continue;
    if (requireVerdict || verdicts) {
      const v = verdicts ? verdicts[c.index] : null;
      if (!v || v.assign !== true || v.invalid) continue;
    }
    eligible.push(c);
  }
  eligible.sort((a, b) => ((Number(b.sim) || 0) - (Number(a.sim) || 0))
    || ((Number(b.bridge && b.bridge.shared) || 0) - (Number(a.bridge && a.bridge.shared) || 0))
    || (a.index - b.index));
  if (eligible.length === 0) return { index: null, reason: 'no-eligible-candidate', candidate: null };
  return { index: eligible[0].index, reason: 'best-sim', candidate: eligible[0] };
}

// ────────────────────────────── ③ 创建 / MERGE ──────────────────────────────

/** 由 Fct 代码级创建一条新 reality（4B 综合失败时的确定性兜底）。 */
export function realityFromFct(fct, { nameMax = 40 } = {}) {
  const facts = nonEmpty(fct && fct.conclusion);
  const name = firstNonEmpty(fct && fct.hdl, facts[0], '未命名工作对象');
  const cs = {
    current_state: facts.slice(0, REALITY_SECTION_LIMITS.current_state),
    key_facts: dedupeItems(facts).slice(0, REALITY_SECTION_LIMITS.key_facts),
    goals: [],
    context: [],
  };
  enforceSectionLimits(cs);
  return { name: clip(name, nameMax), hdl: '', current_status: cs, members: [] };
}

/**
 * MERGE：把一条 Fct 逐字段并入 reality（不原地修改入参）。
 * - current_state：以本次进展覆盖（最新状态）；
 * - key_facts：并集去重，超限按锚点丰富度截断；
 * - goals / context：Fct 无显式对应字段，保留旧值（LLM 版由调用方补齐）。
 * @returns {{reality:any, before:any, added:any, hdlChanged:boolean}}
 */
export function mergeFctIntoReality(reality, fct, opts = {}) {
  const limits = { ...REALITY_SECTION_LIMITS, ...opts };
  const base = isObj(reality) ? reality : {};
  const before = clone(base);
  const cs = isObj(base.current_status) ? clone(base.current_status) : {};
  const incoming = nonEmpty(fct && fct.conclusion);
  const added = { currentState: 0, keyFacts: 0, goals: 0, context: 0 };
  if (incoming.length > 0) {
    cs.current_state = incoming.slice(0, Number(limits.current_state) || 5);
    added.currentState = cs.current_state.length;
  }
  const oldFacts = nonEmpty(cs.key_facts);
  let facts = dedupeItems([...oldFacts, ...incoming]);
  if (facts.length > (Number(limits.key_facts) || 5)) facts = truncateByAnchorPriority(facts, Number(limits.key_facts) || 5);
  cs.key_facts = facts;
  added.keyFacts = Math.max(0, facts.length - oldFacts.length);
  enforceSectionLimits(cs);
  const nextHdl = firstNonEmpty(fct && fct.hdl, base.hdl);
  const next = { ...base, hdl: nextHdl, current_status: cs };
  return { reality: next, before, added, hdlChanged: next.hdl !== base.hdl };
}

/**
 * MERGE 守卫包装（缩水<50% 拒 / 锚点覆盖<70% 拒）。
 * @param {{before?: any, after?: any, sections?: string[]}} [args]
 * @returns {{approved:boolean, reason:string|null, failedSections:string[]}}
 */
export function guardRealityUpdate({ before, after, sections = ['key_facts', 'goals'] } = {}) {
  return guardMergeConsolidation(
    (before && before.current_status) || {},
    (after && after.current_status) || {},
    { sections },
  );
}

/** 守卫拒绝后的抢救：只把"旧列表没有的新条目"追加进指定段（节流）。 */
export function salvageReality(reality, freshItems, { section = 'key_facts', cap = REALITY_REFINE_DEFAULTS.salvageCap } = {}) {
  const cs = isObj(reality && reality.current_status) ? clone(reality.current_status) : {};
  const cur = nonEmpty(cs[section]);
  const fresh = throttleAppend(cur, freshItems, cap);
  if (fresh.length === 0) return { reality, salvaged: 0 };
  cs[section] = [...cur, ...fresh];
  enforceSectionLimits(cs);
  return { reality: { ...reality, current_status: cs }, salvaged: fresh.length };
}

// ─────────────── ③-b LLM 综合 MERGE（纯函数：prompt / 解析 / 合成；无网络调用） ───────────────
//
// 动机（HANDOFF-2026-10-01-reality §5.5 / REALITY-EXPANDED §4.3）：确定性 MERGE 是
// 并集 + 截断，key_facts **只增不减** → 守卫 `trivial_shrink`（缩水<50%）在真实跑里永不触发，
// 全路径验不到。接 LLM 综合后，模型可以「合并同义条目 / 删减过时事实」，缩水才可能发生，
// 守卫与 salvage 两条分支才有真实触发的机会。
//
// 分工：本段只做**纯函数**（prompt 构造 / 输出解析 / 合成新 reality），LLM 调用与
// 守卫/salvage 编排在 runner（scripts/audit-reality-refine.mjs）里，便于单测与复用。

/** LLM 综合 MERGE 的系统提示（runner 直接复用，保证与单测同文案）。 */
export const REALITY_MERGE_SYSTEM = '你是工作线（reality）综合器。只输出严格 JSON，不输出解释、不要围栏。';

/** reality 段名 → LLM 输出里可接受的键别名（宽松解析用）。 */
const MERGE_SECTION_ALIASES = {
  current_state: ['current_state', 'currentState', 'state'],
  key_facts: ['key_facts', 'keyFacts', 'facts'],
  goals: ['goals', 'goal'],
  context: ['context', 'resources', 'refs'],
};
const MERGE_SECTIONS = ['current_state', 'key_facts', 'goals', 'context'];

/**
 * LLM 综合 MERGE 的 prompt：给「已有 reality + 新 Fct」，要求模型输出**合并后**的整份字段。
 * 规则强调「语义重复可合并、具体锚点不得丢」——正是为了让守卫（缩水/锚点覆盖）有意义。
 * @param {object} fct
 * @param {object} reality
 * @param {{maxItems?:number, maxIncoming?:number}} [opts]
 */
export function buildRealityMergePrompt(fct, reality, { maxItems = 6, maxIncoming = 8 } = {}) {
  const cs = isObj(reality && reality.current_status) ? reality.current_status : {};
  const cap = Math.max(1, Math.trunc(Number(maxItems) || 6));
  const lines = [
    '你是工作线（reality）综合器。下面是一条**已存在**的工作线，和一条新到达的阶段结论（Fct）。',
    '请把这条 Fct **综合进**该工作线，输出**合并后**的整份字段（不是增量补丁、不是只列新增）。',
    '规则：',
    '1. 只输出严格 JSON，不要围栏、不要解释；',
    '2. name / hdl：工作对象名与一句话定位；工作对象变了才改，否则保留旧值；',
    '3. current_state：用本次进展**覆盖**为最新状态（最多 ' + cap + ' 条）；',
    '4. key_facts：合并后的**持久事实**（最多 ' + cap + ' 条）。语义重复的条目**可合并为一条**，',
    '   但合并后的条目仍须点名原来的具体锚点（文件/路径/数值/专名/命令）；',
    '   **不得无理由删除**已有事实；确需删减时必须在 reason 里说明删了什么、为什么过时；',
    '5. goals / context：可并入新目标/新资源；没有新增就**原样保留**旧值；',
    '6. 数组元素为中文短句，不要嵌套对象；',
    '输出：{"name":"...","hdl":"...","current_state":["..."],"key_facts":["..."],'
      + '"goals":["..."],"context":["..."],"reason":"合并/删减理由（中文；说明合并了哪些、删了什么）"}',
    '',
    '【已有工作线】',
    'name=' + clip(reality && reality.name, 60),
    'hdl=' + clip(reality && reality.hdl, 120),
    'current_state=' + JSON.stringify(nonEmpty(cs.current_state).slice(0, cap)),
    'key_facts=' + JSON.stringify(nonEmpty(cs.key_facts).slice(0, cap)),
    'goals=' + JSON.stringify(nonEmpty(cs.goals).slice(0, 5)),
    'context=' + JSON.stringify(nonEmpty(cs.context).slice(0, 5)),
    '',
    '【新 Fct】',
    'hdl=' + clip(fct && fct.hdl, 120),
    '结论=' + JSON.stringify(nonEmpty(fct && fct.conclusion).slice(0, Math.max(1, Math.trunc(Number(maxIncoming) || 8)))),
  ];
  return lines.join('\n');
}

/**
 * 解析 LLM 综合 MERGE 输出（宽松 JSON）。
 * - 完全无法解析 / 四个段**一个都没给** → `invalid:true`（调用方应回退确定性 MERGE，属 fail-open）；
 * - 某段**缺失** → `present[段]=false`（视作「未表态」，合成时保留旧值，不当成删减）；
 * - 某段**显式给了空数组** → `present[段]=true` + 空数组（视作「有意清空/删减」，交给守卫裁决）。
 * @param {string} text
 * @returns {{type:'merge',invalid:boolean,name:string,hdl:string,reason:string,
 *   present:Record<string,boolean>,sections:Record<string,string[]>}}
 */
export function parseRealityMerge(text) {
  const base = { type: 'merge', invalid: true, name: '', hdl: '', reason: '',
    present: Object.fromEntries(MERGE_SECTIONS.map((k) => [k, false])),
    sections: Object.fromEntries(MERGE_SECTIONS.map((k) => [k, []])) };
  const obj = lenientJson(text);
  if (!isObj(obj)) return base;
  const sections = {};
  const present = {};
  for (const key of MERGE_SECTIONS) {
    let raw;
    let found = false;
    for (const alias of MERGE_SECTION_ALIASES[key]) {
      if (obj[alias] !== undefined) { raw = obj[alias]; found = true; break; }
    }
    present[key] = found;
    const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
    sections[key] = dedupeItems(list);
  }
  if (!MERGE_SECTIONS.some((k) => present[k])) return base;
  return { type: 'merge', invalid: false, name: clip(obj.name, 60), hdl: clip(obj.hdl, 120),
    reason: String(obj.reason ?? '').slice(0, 300), present, sections };
}

/**
 * 以 LLM 输出合成新 reality（纯函数，不改入参）。
 * - `parsed` 可为 parseRealityMerge 的结果，或 LLM 原始文本（内部解析）；
 * - parse 失败 / invalid → **回退** `mergeFctIntoReality`（确定性并集），`source='code-fallback'`；
 * - 某段 present=false → 保留旧值（不当作删减）；present=true → 采用 LLM 该段（空数组=有意清空）。
 * @param {object} reality
 * @param {object} fct
 * @param {object|string} parsed
 * @returns {{reality:any,before:any,added:{currentState:number,keyFacts:number},hdlChanged:boolean,
 *   source:'llm'|'code-fallback',fallback:boolean,sections:string[],reason:string}}
 */
export function mergeFctIntoRealityLLM(reality, fct, parsed, opts = {}) {
  const limits = { ...REALITY_SECTION_LIMITS, ...opts };
  const p = typeof parsed === 'string' ? parseRealityMerge(parsed) : parsed;
  if (!isObj(p) || p.invalid !== false) {
    const fb = mergeFctIntoReality(reality, fct, opts);
    return { ...fb, source: 'code-fallback', fallback: true, sections: [], reason: '' };
  }
  const base = isObj(reality) ? reality : {};
  const before = clone(base);
  const cs = isObj(base.current_status) ? clone(base.current_status) : {};
  const used = [];
  for (const key of MERGE_SECTIONS) {
    if (!(p.present && p.present[key])) continue; // 未表态 → 保留旧值
    const lim = Math.max(0, Number(limits[key]) || 0);
    let items = dedupeItems((p.sections && p.sections[key]) || []);
    if (key === 'key_facts' && lim > 0 && items.length > lim) items = truncateByAnchorPriority(items, lim);
    else if (lim > 0) items = items.slice(0, lim);
    cs[key] = items;
    used.push(key);
  }
  enforceSectionLimits(cs);
  const oldFacts = nonEmpty(base.current_status && base.current_status.key_facts).length;
  const next = { ...base,
    name: firstNonEmpty(p.name, base.name),
    hdl: firstNonEmpty(p.hdl, fct && fct.hdl, base.hdl),
    current_status: cs };
  return { reality: next, before,
    added: { currentState: nonEmpty(cs.current_state).length, keyFacts: Math.max(0, nonEmpty(cs.key_facts).length - oldFacts) },
    hdlChanged: next.hdl !== base.hdl, source: 'llm', fallback: false, sections: used,
    reason: String(p.reason ?? '') };
}

// ───────────────────── ④ 混族检测 + 归属 → 参照分割 ─────────────────────

/**
 * 代码级混族检测：把 Fct 的每条结论按“锚点桥接”派给最匹配的已存在 reality。
 * 命中 ≥2 条不同 reality → 该 phase 内部混了两条工作线（漏切候选 S）。
 *
 * **长流注意**：realities 跨会话累积后，老 reality 与当前 Fct 的偶然锚点重叠会让混族候选爆炸
 * （era A 实测 flash S=158 > C0=122）。`window > 0` 时只在**最近 window 条 reality** 里找匹配，
 * 把「混族」限定为「与近期工作线混」，是 S 轴的口径修正开关。
 * @param {object} fct
 * @param {Array<object>} realities
 * @param {{minShared?:number, window?:number}} [opts]
 * @returns {{perFact:Array<{fact:string,realityId:number|null}>, realityIds:number[]}} realityIds 为绝对下标
 */
export function assignFactsToRealities(fct, realities, { minShared = 1, window = 0 } = {}) {
  const facts = nonEmpty(fct && fct.conclusion);
  const all = Array.isArray(realities) ? realities : [];
  const win = Math.max(0, Math.trunc(Number(window) || 0));
  const start = win > 0 ? Math.max(0, all.length - win) : 0;
  const anchors = all.slice(start).map((r) => anchorsOf(realityAnchorTexts(r)));
  const perFact = [];
  const matched = [];
  for (const fact of facts) {
    const a = anchorsOf([fact]);
    let best = -1; let bestShared = 0;
    for (let i = 0; i < anchors.length; i += 1) {
      let shared = 0;
      for (const x of a) if (anchors[i].has(x)) shared += 1;
      if (shared > bestShared) { bestShared = shared; best = i; }
    }
    const id = bestShared >= minShared && best >= 0 ? start + best : null;
    perFact.push({ fact, realityId: id });
    if (id !== null && !matched.includes(id)) matched.push(id);
  }
  return { perFact, realityIds: matched };
}

/**
 * 相邻文本的锚点 Jaccard（相内拆点估计用；输入为文本数组）。
 * @param {string[]} texts
 * @returns {number[]} 长度 = texts.length-1
 */
export function adjacentAnchorSims(texts) {
  const list = (Array.isArray(texts) ? texts : []).map((t) => anchorsOf([String(t)]));
  const out = [];
  for (let i = 0; i + 1 < list.length; i += 1) {
    const a = list[i]; const b = list[i + 1];
    if (a.size === 0 || b.size === 0) { out.push(0); continue; }
    let inter = 0;
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    for (const x of small) if (big.has(x)) inter += 1;
    out.push(inter / (a.size + b.size - inter));
  }
  return out;
}

/**
 * 相内混族时，用相邻 op 相似度最低的 k 个 gap 作为拆点估计（确定性、无 LLM）。
 * @param {number[]} adjacentSims 长度 = ops-1，值越界按 [0,1] 处理
 * @param {number} k
 * @returns {number[]} gap 偏移（1..ops-1，升序）
 */
export function pickLowestSimilarityGaps(adjacentSims, k) {
  const sims = Array.isArray(adjacentSims) ? adjacentSims : [];
  const idx = sims.map((s, i) => ({ i: i + 1, s: Number(s) || 0 }));
  idx.sort((a, b) => (a.s - b.s) || (a.i - b.i));
  return idx.slice(0, Math.max(0, Math.min(Math.trunc(Number(k) || 0), idx.length))).map((x) => x.i).sort((a, b) => a - b);
}

/**
 * 归属 → 参照分割（gap 级）。
 *
 * 语义：
 *   - **merge（M，确认虚警）**：同一 turn 内相邻两个 phase 的 Fct 落到**同一条 reality** →
 *     下游把这次切分合了回来，说明该边界是虚警。这是非 prompt 依赖的真实修正信号。
 *   - **split（S，漏切候选）**：某 phase 的结论横跨 ≥2 条 reality（相内混族）→
 *     该 phase 本应切开；拆点由 internalGaps 给出（代码估计，precise=false）。
 *
 * @param {{turns?:Array<{session, turn, opCount, initial:number[],
 *   phases:Array<{phaseIndex:number,start:number,end:number,realityId:number,
 *     mixedRealities?:number[], internalGaps?:number[], decideStable?:boolean}>}>}} args
 */
export function deriveRealityReference({ turns = [] } = {}) {
  const out = [];
  for (const t of Array.isArray(turns) ? turns : []) {
    if (!t) continue;
    const opCount = Math.max(0, Math.trunc(Number(t.opCount) || 0));
    const initial = normalizeBoundaries(t.initial, opCount);
    const phases = (Array.isArray(t.phases) ? t.phases : []).slice().sort((a, b) => a.start - b.start);
    const refSet = new Set();
    const merges = [];
    const splits = [];
    for (let i = 0; i + 1 < phases.length; i += 1) {
      const gap = Number(phases[i + 1].start);
      if (!(gap > 0 && gap < opCount)) continue;
      const lr = phases[i].realityId;
      const rr = phases[i + 1].realityId;
      if (lr !== undefined && lr !== null && lr === rr) {
        // decideStable 只在跑过 --flip 时才有值；缺失/为 null 记 null（"未测"），不得当成稳定。
        const dsA = phases[i].decideStable;
        const dsB = phases[i + 1].decideStable;
        const known = dsA === true || dsA === false;
        const knownB = dsB === true || dsB === false;
        const stable = (known && knownB) ? (dsA !== false && dsB !== false) : null;
        merges.push({ gapIndex: gap, leftReality: lr, rightReality: rr, leftPhase: phases[i].phaseIndex,
          rightPhase: phases[i + 1].phaseIndex, stable });
      } else {
        refSet.add(gap);
      }
    }
    for (const p of phases) {
      const mixed = (Array.isArray(p.mixedRealities) ? p.mixedRealities : []).filter((x) => x !== null && x !== undefined);
      if (mixed.length < 2) continue;
      const capacity = Math.max(0, (Number(p.end) || 0) - (Number(p.start) || 0));
      const want = Math.min(mixed.length - 1, capacity);
      const gaps = Array.isArray(p.internalGaps) ? p.internalGaps : [];
      let placed = 0;
      for (const raw of gaps) {
        if (placed >= want) break;
        const gap = Number(raw);
        if (!(gap > Number(p.start) && gap <= Number(p.end))) continue;
        if (refSet.has(gap)) continue;
        const splitStable = (p.decideStable === true || p.decideStable === false) ? p.decideStable : null;
        splits.push({ gapIndex: gap, phaseIndex: p.phaseIndex, realities: mixed.slice(), precise: false, stable: splitStable });
        refSet.add(gap);
        placed += 1;
      }
    }
    const reference = [...refSet].sort((a, b) => a - b);
    const events = [
      ...merges.map((m) => ({ type: 'merge', gapIndex: m.gapIndex, leftReality: m.leftReality, rightReality: m.rightReality,
        leftPhase: m.leftPhase, rightPhase: m.rightPhase, foundBy: 'reality_merge', confirmed: true, precise: true,
        stable: m.stable })),
      ...splits.map((s) => ({ type: 'split', gapIndex: s.gapIndex, phaseIndex: s.phaseIndex, realities: s.realities,
        foundBy: 'reality_split', confirmed: false, precise: false, stable: s.stable })),
    ];
    out.push({ session: t.session, turn: t.turn, opCount, initial, reference, merges, splits, events });
  }
  return out;
}

// ────────────────────────────── 运行统计 ──────────────────────────────

/**
 * 归属结果统计（reality 层指标 + 切割事件）。
 * @param {Array<{session,turn,phaseIndex,realityId,created:boolean,mixedRealities?:number[]}>} records
 */
export function realityAssignmentStats(records) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  const byReality = new Map();
  let created = 0;
  let reused = 0;
  for (const r of list) {
    if (!byReality.has(r.realityId)) byReality.set(r.realityId, []);
    byReality.get(r.realityId).push(r);
    if (r.created) created += 1; else reused += 1;
  }
  let adjacentMerges = 0;
  let mixedPhases = 0;
  const byTurn = new Map();
  for (const r of list) {
    const key = String(r.session) + '#' + String(r.turn);
    if (!byTurn.has(key)) byTurn.set(key, []);
    byTurn.get(key).push(r);
  }
  for (const group of byTurn.values()) {
    const sorted = group.slice().sort((a, b) => a.phaseIndex - b.phaseIndex);
    for (let i = 0; i + 1 < sorted.length; i += 1) if (sorted[i].realityId === sorted[i + 1].realityId) adjacentMerges += 1;
  }
  for (const r of list) if ((Array.isArray(r.mixedRealities) ? r.mixedRealities.length : 0) >= 2) mixedPhases += 1;
  return {
    fcts: list.length,
    realities: byReality.size,
    created,
    reused,
    reuseRate: list.length > 0 ? reused / list.length : 0,
    mergeRate: list.length > 0 ? 1 - byReality.size / list.length : 0,
    adjacentMerges,
    mixedPhases,
  };
}

/**
 * 从已解析的 reality-refine 账本行中抽取切割事件集合（跨账本比较用）。
 * 事件键 = `${session}#${turn}#${gapIndex}`；flip 不稳的 merge 单列，不混入确认集。
 * @param {Array<object>|null|undefined} records
 * @returns {{audit:number, fct:number, merges:string[], unstableMerges:string[], splits:string[]}}
 */
export function ledgerEventSets(records) {
  const merges = new Set();
  const unstableMerges = new Set();
  const splits = new Set();
  let audit = 0;
  let fct = 0;
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== 'object') continue;
    if (r.kind === 'audit') { audit += 1; continue; }
    if (r.kind === 'fct') { fct += 1; continue; }
    if (r.kind !== 'event') continue;
    const gap = Number(r.gapIndex);
    if (!Number.isInteger(gap)) continue;
    const key = String(r.session) + '#' + r.turn + '#' + gap;
    if (r.type === 'merge') {
      if (r.stable === false) unstableMerges.add(key); else merges.add(key);
    } else if (r.type === 'split') splits.add(key);
  }
  return {
    audit, fct,
    merges: [...merges].sort(),
    unstableMerges: [...unstableMerges].sort(),
    splits: [...splits].sort(),
  };
}

/**
 * 多账本「异源一致合回」共识：键 = `session#turn#gap`，统计出现在几份账本里。
 * 口径：只有**没有相反 flip 证据**的 merge 才计入（flip 账本里 stable=false 的进 unstableMerges，不计票）；
 * 未跑 --flip 的账本 stable=null，视作「无相反证据」，计入。
 * @param {Array<{label?:string, records:Array<object>}>|null|undefined} ledgers
 * @param {{minSources?:number}} [opts]
 * @returns {{merges:Array<{key:string,session:string,turn:number,gapIndex:number,sources:string[],unstableSources:string[]}>, sourceCount:number, minSources:number, unionSize:number}}
 */
export function ledgerConsensus(ledgers, { minSources = 2 } = {}) {
  const list = Array.isArray(ledgers) ? ledgers : [];
  const min = Math.max(1, Number(minSources) || 1);
  const byKey = new Map();
  const ensure = (key) => {
    if (!byKey.has(key)) byKey.set(key, { key, sources: [], unstableSources: [] });
    return byKey.get(key);
  };
  list.forEach((L, i) => {
    const label = String((L && L.label) || ('ledger' + (i + 1)));
    const sets = ledgerEventSets(L && L.records);
    for (const key of sets.merges) ensure(key).sources.push(label);
    for (const key of sets.unstableMerges) ensure(key).unstableSources.push(label);
  });
  const merges = [];
  for (const e of byKey.values()) {
    const sources = [...new Set(e.sources)].sort();
    const unstableSources = [...new Set(e.unstableSources)].sort();
    if (sources.length < min) continue;
    const [session, turn, gap] = e.key.split('#');
    merges.push({ key: e.key, session, turn: Number(turn), gapIndex: Number(gap), sources, unstableSources });
  }
  merges.sort((a, b) => a.key.localeCompare(b.key));
  return { merges, sourceCount: list.length, minSources: min, unionSize: byKey.size };
}

/**
 * 多次 DECIDE 投票聚合（降 LLM 跨运行方差）：严格多数才 assign（平票=宁分不并）。
 * @param {Array<object>|null|undefined} votes parseRealityDecide 的结果数组
 * @returns {{assign:boolean, yes:number, no:number, invalid:number, reason:string}}
 */
export function majorityVerdict(votes) {
  const list = Array.isArray(votes) ? votes : [];
  let yes = 0; let no = 0; let invalid = 0;
  for (const v of list) {
    if (!v || v.invalid) { invalid += 1; continue; }
    if (v.assign) yes += 1; else no += 1;
  }
  const valid = yes + no;
  const assign = valid > 0 && yes * 2 > valid;
  return { assign, yes, no, invalid, reason: valid === 0 ? 'no-valid-vote' : (assign ? 'majority-assign' : 'majority-split') };
}

/** 两个字符串集合的 Jaccard（空集交集为空时返回 0；脚本/文档统一口径）。 */
export function setJaccard(a, b) {
  const A = a instanceof Set ? a : new Set(Array.isArray(a) ? a : []);
  const B = b instanceof Set ? b : new Set(Array.isArray(b) ? b : []);
  if (A.size === 0 && B.size === 0) return 0;
  let inter = 0;
  const [small, big] = A.size <= B.size ? [A, B] : [B, A];
  for (const x of small) if (big.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}
