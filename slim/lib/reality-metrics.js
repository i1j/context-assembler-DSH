/**
 * lib/reality-metrics.js — reality 层的**下游指标**（纯函数）。
 *
 * 用途（2026-09-30）：phase 边界的 entry/lag 不能拿"离线边界"当真值标定
 * （离线自身轮内撤回，见 scripts/audit-phase-boundary.mjs），只能看下游：
 *   - **合并率 mergeRate**：多少 strand 是被"并"进别人的 reality 的。
 *     高 = 上游切太碎（过切）；过切可由 reality 兜底，所以这是**可容忍代价**的度量。
 *   - **家族不一致率 familyInconsistencyRate**：一条 reality 内部的成员 strand，
 *     按"事实锚点是否有交集"连边后若出现 ≥2 个连通分量，说明这条工作线里混了
 *     互不相干的两族内容 —— 这是**上游把两条工作线并进一个 phase**（过并）的代理。
 *     过并不可逆（Fct 已揉在一起），所以这个指标是要压到 0 的目标。
 *   - **锚点覆盖率 anchorCoverage**：4B 归并后的 reality 保住了成员多少可验证锚点。
 *     低 = 归并丢事实，触发 reality-gates 的抢救。
 *
 * 口径声明：这三个都是**代理**（词面锚点，非语义）。纯中文条目没有锚点，
 * 会被天然排除在覆盖率之外（对齐 Hermes extract_lexical_anchors 的口径）。
 *
 * 纯函数：零 IO / 零 LLM。
 */
import { extractLexicalAnchors } from './reality-gates.js';

/**
 * 一批文本的锚点并集。
 * @param {Array<string>} items
 * @returns {Set<string>}
 */
export function anchorsOfItems(items) {
  const out = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    for (const a of extractLexicalAnchors(String(it))) out.add(a);
  }
  return out;
}

/**
 * 成员 strand 的"事实家族"连通分量数：锚点有交集即同族（并查集）。
 * 1 = 同族一致；≥2 = 该 reality 里混了互不相干的族。
 * @param {Array<Set<string>>} memberAnchors
 * @returns {number}
 */
export function familyComponents(memberAnchors) {
  const sets = (Array.isArray(memberAnchors) ? memberAnchors : []).filter((s) => s && s.size > 0);
  const n = sets.length;
  if (n <= 1) return n;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => { let r = x; while (parent[r] !== r) r = parent[r]; while (parent[x] !== r) { const nx = parent[x]; parent[x] = r; x = nx; } return r; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      let hit = false;
      for (const a of sets[i]) if (sets[j].has(a)) { hit = true; break; }
      if (hit) union(i, j);
    }
  }
  const roots = new Set();
  for (let i = 0; i < n; i += 1) roots.add(find(i));
  return roots.size;
}

/**
 * 一条 reality 的家族判定。
 * @param {Array<{texts:Array<string>}>} members 每个成员给出参与判定的文本（hdl/ooda/changes/key_facts）
 * @returns {{components:number, membersWithAnchors:number, inconsistent:boolean}}
 */
export function realityFamilyInconsistency(members) {
  const list = Array.isArray(members) ? members : [];
  const anchors = list.map((m) => anchorsOfItems(m && m.texts));
  const withAnchors = anchors.filter((a) => a.size > 0).length;
  const components = familyComponents(anchors);
  return { components, membersWithAnchors: withAnchors, inconsistent: components > 1 };
}

/**
 * 归并后的锚点覆盖率：成品保住了成员多少可验证锚点。
 * 成员无锚点（纯中文）→ coverage = 1（保守放行，与 sectionAnchorCoverage 同口径）。
 * @param {Array<string>} memberTexts
 * @param {Array<string>} synthTexts
 * @returns {{coverage:number, memberAnchors:number, missing:string[]}}
 */
export function anchorCoverageOf(memberTexts, synthTexts) {
  const member = anchorsOfItems(memberTexts);
  if (member.size === 0) return { coverage: 1, memberAnchors: 0, missing: [] };
  const synth = anchorsOfItems(synthTexts);
  const missing = [];
  let inter = 0;
  for (const a of member) {
    if (synth.has(a)) inter += 1;
    else missing.push(a);
  }
  return { coverage: inter / member.size, memberAnchors: member.size, missing };
}

/**
 * 合并率 = 1 − reality 数 / strand 数。0 = 每条 strand 自成一库（切得极碎）；
 * 越接近 1 = 越多 strand 被并进同一条 reality。
 * @param {number} strandCount
 * @param {number} realityCount
 * @returns {number}
 */
export function mergeRate(strandCount, realityCount) {
  const s = Number(strandCount) || 0;
  const r = Number(realityCount) || 0;
  if (s <= 0) return 0;
  return Math.max(0, 1 - r / s);
}

/**
 * 汇总一批 reality 的指标行。
 * @param {Array<{components:number, memberCount:number, coverage:number, memberAnchors:number}>} rows
 * @param {{lowCoverage?:number}} [opts] 覆盖率告警阈值（默认 0.7）
 * @returns {{realities:number, strands:number, mergeRate:number, familyInconsistencyRate:number,
 *   familyInconsistent:number, avgComponents:number, coverageMean:number, lowCoverageRate:number,
 *   evaluated:number}}
 */
export function summarizeMetrics(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const lowCoverage = Number.isFinite(opts.lowCoverage) ? opts.lowCoverage : 0.7;
  const realities = list.length;
  let strands = 0;
  let inconsistent = 0;
  let compSum = 0;
  let covSum = 0;
  let covN = 0;
  let low = 0;
  for (const r of list) {
    strands += Number(r.memberCount) || 0;
    compSum += Number(r.components) || 0;
    if ((Number(r.components) || 0) > 1) inconsistent += 1;
    if (Number(r.memberAnchors) > 0) {
      covSum += Number(r.coverage) || 0;
      covN += 1;
      if ((Number(r.coverage) || 0) < lowCoverage) low += 1;
    }
  }
  return {
    realities,
    strands,
    mergeRate: mergeRate(strands, realities),
    familyInconsistencyRate: realities > 0 ? inconsistent / realities : 0,
    familyInconsistent: inconsistent,
    avgComponents: realities > 0 ? compSum / realities : 0,
    coverageMean: covN > 0 ? covSum / covN : 1,
    lowCoverageRate: covN > 0 ? low / covN : 0,
    evaluated: covN,
  };
}
