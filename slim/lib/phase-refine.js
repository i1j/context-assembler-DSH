/**
 * lib/phase-refine.js — phase 切割的**下游可观测评估**（纯函数，零 IO / 零 LLM）。
 *
 * 口径见 docs/PHASE-EVAL-STANDARD-2026-10-01.md：
 *   - 单位 = turn 内 gap（op_i → op_{i+1} 是否开新 phase）；
 *   - 参照 = 精炼后分割（初始切分被精炼轮双向修正后的净结果）；
 *   - 观测 = 每 turn 四元组 (N_gap, C0, S, M) → 2×2 → P_D / P_FA / MCC / 互信息 I；
 *   - 平凡解自检：全切与全不切的 I = 0、MCC = 0（F1 做不到，所以 F1 不作主指标）；
 *   - 损失 = 效用相关损失 L = α_miss·c_S + α_fa·c_M，成本项全部可观测。
 *
 * 本模块只做纯计算与 prompt/解析；文件读写、LLM 调用在 scripts/audit-phase-refine.mjs。
 */

export const PHASE_REFINE_VERSION = '1';

/** 边界数组规范化：整数、0 < b < opCount、去重升序。opCount<=0 时不设上界。 */
export function normalizeBoundaries(boundaries, opCount = 0) {
  const limit = Number.isFinite(opCount) && opCount > 0 ? opCount : Infinity;
  const out = new Set();
  for (const raw of Array.isArray(boundaries) ? boundaries : []) {
    const b = Number(raw);
    if (!Number.isInteger(b)) continue;
    if (b <= 0 || b >= limit) continue;
    out.add(b);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * 两个有序边界集在 ±tol 容差下的**最大匹配**（1-D 双指针即最优）。
 * @returns {{tp:number, fp:number, fn:number, predCount:number, refCount:number}}
 */
export function matchBoundaries(pred, ref, tol = 0) {
  const p = normalizeBoundaries(pred);
  const r = normalizeBoundaries(ref);
  const t = Math.max(0, Number(tol) || 0);
  let i = 0;
  let j = 0;
  let tp = 0;
  while (i < p.length && j < r.length) {
    if (Math.abs(p[i] - r[j]) <= t) { tp += 1; i += 1; j += 1; }
    else if (p[i] < r[j]) i += 1;
    else j += 1;
  }
  return { tp, fp: p.length - tp, fn: r.length - tp, predCount: p.length, refCount: r.length };
}

/** 二值熵（bit）。x<=0 或 x>=1 → 0。 */
export function binaryEntropy(x) {
  const p = Number(x);
  if (!(p > 0 && p < 1)) return 0;
  return -p * Math.log2(p) - (1 - p) * Math.log2(1 - p);
}

/**
 * 由 2×2 计算检测/信息指标。
 * 约定：无正类时 P_D=1（空真），无负类时 P_FA=0；H(B)=0 时 U=0。
 */
export function detectionMetrics({ tp = 0, fp = 0, fn = 0, tn = 0 } = {}) {
  const TP = Math.max(0, Number(tp) || 0);
  const FP = Math.max(0, Number(fp) || 0);
  const FN = Math.max(0, Number(fn) || 0);
  const TN = Math.max(0, Number(tn) || 0);
  const n = TP + FP + FN + TN;
  const pos = TP + FN;
  const neg = TN + FP;
  const pD = pos > 0 ? TP / pos : 1;
  const pFa = neg > 0 ? FP / neg : 0;
  const precision = TP + FP > 0 ? TP / (TP + FP) : (pos === 0 ? 1 : 0);
  const recall = pD;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const specificity = neg > 0 ? TN / neg : 1;
  const informedness = pD - pFa;
  const mccDen = Math.sqrt((TP + FP) * (TP + FN) * (TN + FP) * (TN + FN));
  const mcc = mccDen > 0 ? (TP * TN - FP * FN) / mccDen : 0;
  const p = n > 0 ? pos / n : 0;
  const hB = binaryEntropy(p);
  let info = 0;
  let uncertainty = 0;
  if (hB > 0 && n > 0) {
    const pHat = (TP + FP) / n;
    const q1 = TP + FP > 0 ? TP / (TP + FP) : 0;
    const q0 = FN + TN > 0 ? FN / (FN + TN) : 0;
    const cond = pHat * binaryEntropy(q1) + (1 - pHat) * binaryEntropy(q0);
    info = Math.max(0, hB - cond);
    uncertainty = hB > 0 ? info / hB : 0;
  }
  return { tp: TP, fp: FP, fn: FN, tn: TN, n, pos, neg, pD, pFa, precision, recall, f1,
    specificity, informedness, mcc, info, uncertainty, hB };
}

/**
 * 由最小可观测四元组还原 2×2（参照 = 精炼后分割）。
 * TP=C0−M, FP=M, FN=S, TN=N_gap−C0−S。非法账本抛错（不静默）。
 */
export function confusionFromLedger({ c0 = 0, s = 0, m = 0, nGap = 0 } = {}) {
  const C0 = Math.max(0, Math.trunc(Number(c0) || 0));
  const S = Math.max(0, Math.trunc(Number(s) || 0));
  const M = Math.max(0, Math.trunc(Number(m) || 0));
  const G = Math.max(0, Math.trunc(Number(nGap) || 0));
  if (M > C0) throw new Error('phase-refine: M(' + M + ') > C0(' + C0 + ')：合并事件多于已有边界');
  if (C0 + S > G) throw new Error('phase-refine: C0+S(' + (C0 + S) + ') > N_gap(' + G + ')');
  const tp = C0 - M;
  const fp = M;
  const fn = S;
  const tn = G - tp - fp - fn;
  return { tp, fp, fn, tn };
}

/** 由四元组直接出全部指标。 */
export function ledgerMetrics(ledger) {
  return detectionMetrics(confusionFromLedger(ledger));
}

/** 一个候选切分对参照的基线条目。 */
export function boundaryBaseline(name, pred, ref, nGap, tol = 0) {
  const mt = matchBoundaries(pred, ref, tol);
  const tn = Math.max(0, (Number(nGap) || 0) - mt.tp - mt.fp - mt.fn);
  return { name, count: mt.predCount, ...detectionMetrics({ ...mt, tn }) };
}

/** 全不切基线：不产生任何边界。 */
export function noCutBaseline(ref, nGap, tol = 0) {
  return boundaryBaseline('no-cut', [], ref, nGap, tol);
}

/** 全切基线：每个 gap 都切。 */
export function allCutBaseline(ref, nGap, tol = 0) {
  const all = [];
  for (let b = 1; b <= (Number(nGap) || 0); b += 1) all.push(b);
  return boundaryBaseline('all-cut', all, ref, nGap, tol);
}

/** 均匀每 k 切基线（k 由参照密度决定），非退化参照点。 */
export function uniformBaseline(ref, nGap, tol = 0) {
  const G = Math.max(0, Number(nGap) || 0);
  const refCount = normalizeBoundaries(ref).length;
  const k = Math.max(1, Math.round(G / Math.max(1, refCount)));
  const pred = [];
  for (let b = k; b <= G; b += k) pred.push(b);
  return { ...boundaryBaseline('uniform-k' + k, pred, ref, G, tol), k };
}

/** 一组基线 + 实际设计，便于并排比较。 */
export function baselinesFor({ pred, ref, nGap, tol = 0 }) {
  return {
    noCut: noCutBaseline(ref, nGap, tol),
    allCut: allCutBaseline(ref, nGap, tol),
    uniform: uniformBaseline(ref, nGap, tol),
    actual: boundaryBaseline('actual', pred, ref, nGap, tol),
  };
}

/**
 * 把精炼事件应用到初始边界上（代码执行，非 LLM）。
 * 冲突：同 gap 既拆又并 → 记录 conflict，**拆优先**（宁切），并只保留拆分结果。
 */
export function applyRefinement({ boundaries = [], splits = [], merges = [], opCount = 0 } = {}) {
  const base = new Set(normalizeBoundaries(boundaries, opCount));
  const conflicts = [];
  const removed = [];
  for (const b of normalizeBoundaries(merges, opCount)) {
    if (base.delete(b)) removed.push(b);
  }
  const added = [];
  for (const b of normalizeBoundaries(splits, opCount)) {
    if (removed.includes(b)) conflicts.push({ boundary: b, kind: 'split_and_merge' });
    if (base.has(b)) { conflicts.push({ boundary: b, kind: 'split_on_existing' }); continue; }
    base.add(b);
    added.push(b);
  }
  const out = [...base].sort((a, b) => a - b);
  return { boundaries: out, added: added.sort((a, b) => a - b), removed: removed.sort((a, b) => a - b), conflicts };
}

/** 单事件代价（全部来自账本可观测量）。 */
export function eventCost(event, { holdingRate = 1 } = {}) {
  const repair = Number(event && event.repairTokens) || 0;
  const lag = Math.max(0, Number(event && event.lag) || 0);
  const carried = Number(event && event.carriedTokens) || 0;
  return repair + lag * carried * (Number(holdingRate) || 0);
}

/** 某一类事件的平均代价（无事件 → 0）。 */
export function meanEventCost(events, kind, opts = {}) {
  const list = (Array.isArray(events) ? events : []).filter((e) => e && e.type === kind);
  if (list.length === 0) return 0;
  let sum = 0;
  for (const e of list) sum += eventCost(e, opts);
  return sum / list.length;
}

/** c_S / c_M / λ = c_M / c_S。 */
export function costProfile(events, opts = {}) {
  const cS = meanEventCost(events, 'split', opts);
  const cM = meanEventCost(events, 'merge', opts);
  const lambda = cS > 0 ? cM / cS : 0;
  return { cS, cM, lambda };
}

/** 效用相关损失 L = α_miss·c_S + α_fa·c_M。 */
export function utilityLoss({ alphaMiss = 0, alphaFa = 0, cS = 0, cM = 0 } = {}) {
  return (Number(alphaMiss) || 0) * (Number(cS) || 0) + (Number(alphaFa) || 0) * (Number(cM) || 0);
}

/** 有限值的算术平均；无有效值 → 0。 */
export function meanOf(values) {
  const xs = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(Number(v)));
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + Number(b), 0) / xs.length;
}

export const MACRO_KEYS = ['pD', 'pFa', 'precision', 'recall', 'f1', 'specificity', 'informedness', 'mcc', 'info', 'uncertainty', 'alphaMiss', 'alphaFa', 'cS', 'cM', 'lambda', 'loss'];

/** 逐 turn 审计行 + 事件 → 冻结的审计行（含 2×2、指标、成本、损失）。 */
export function buildAuditRow({
  session = '', turn = 0, opCount = 0, initial = [], refined = [], events = [], tol = 0,
  detector = 'cosine', entry = 0, lag = 0, status = 'ok', meta = {},
} = {}) {
  const base = normalizeBoundaries(initial, opCount);
  const final = normalizeBoundaries(refined, opCount);
  const nGap = Math.max(0, Number(opCount) - 1);
  const mt = matchBoundaries(base, final, tol);
  const tn = Math.max(0, nGap - mt.tp - mt.fp - mt.fn);
  const metrics = detectionMetrics({ ...mt, tn });
  const list = Array.isArray(events) ? events : [];
  const c0 = base.length;
  const s = list.filter((e) => e && e.type === 'split').length;
  const m = list.filter((e) => e && e.type === 'merge').length;
  const escalations = list.filter((e) => e && e.escalated).length;
  const { cS, cM, lambda } = costProfile(list);
  const alphaMiss = c0 > 0 ? s / c0 : 0;
  const alphaFa = c0 > 0 ? m / c0 : 0;
  return {
    kind: 'audit', session, turn, ops: opCount, nGap, c0, s, m, escalations,
    refinedCount: final.length,
    tp: metrics.tp, fp: metrics.fp, fn: metrics.fn, tn: metrics.tn,
    pos: metrics.pos, neg: metrics.neg,
    pD: metrics.pD, pFa: metrics.pFa, precision: metrics.precision, recall: metrics.recall,
    f1: metrics.f1, mcc: metrics.mcc, informedness: metrics.informedness,
    info: metrics.info, uncertainty: metrics.uncertainty, hB: metrics.hB,
    alphaMiss, alphaFa, cS, cM, lambda,
    loss: utilityLoss({ alphaMiss, alphaFa, cS, cM }),
    tol, detector, entry, lag, status, ...meta,
  };
}

/** 宏平均（逐 turn 等权）+ 微平均（池化 2×2）+ 总量。 */
export function aggregateAudits(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean);
  const sum = (k) => list.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const micro = detectionMetrics({ tp: sum('tp'), fp: sum('fp'), fn: sum('fn'), tn: sum('tn') });
  const validFor = (r, k) => {
    if (k === 'pD' || k === 'recall' || k === 'f1' || k === 'informedness') return (Number(r.pos) || 0) > 0;
    if (k === 'pFa' || k === 'specificity') return (Number(r.neg) || 0) > 0;
    return true;
  };
  const macro = Object.fromEntries(MACRO_KEYS.map((k) => [k, meanOf(list.filter((r) => validFor(r, k)).map((r) => r[k]))]));
  return {
    turns: list.length,
    macro,
    micro,
    evaluated: {
      total: list.length,
      pD: list.filter((r) => validFor(r, 'pD')).length,
      pFa: list.filter((r) => validFor(r, 'pFa')).length,
    },
    totals: {
      ops: sum('ops'), nGap: sum('nGap'), c0: sum('c0'), s: sum('s'), m: sum('m'),
      refinedCount: sum('refinedCount'), escalations: sum('escalations'), loss: sum('loss'),
    },
  };
}

/** 宽松 JSON 提取（先整段 parse，失败取最外层花括号）。 */
export function lenientJson(text) {
  const s = String(text ?? '');
  try { return JSON.parse(s); } catch { /* 继续 */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { /* 继续 */ }
  }
  return null;
}

function clip(s, n) {
  return String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
}

function opLine(op, i, maxChars) {
  const id = op && op.operationId !== undefined ? op.operationId : (op && op.id !== undefined ? op.id : i + 1);
  const goal = clip(op && op.goal, 120);
  const text = clip(op && op.text, maxChars);
  return '- id=' + String(id) + ' | 目标: ' + goal + ' | 摘要: ' + text;
}

/**
 * 拆检 prompt：对抗式问「这一段里是否含 ≥2 条独立工作线」。
 * 同域律：输入必须是 op 级证据，不能只给跨域摘要。
 */
export function buildSplitCheckPrompt(ops, { maxChars = 500, neutral = false } = {}) {
  const list = Array.isArray(ops) ? ops : [];
  const rules = [
    '1. 只输出严格 JSON，不要围栏、不要解释；',
    '2. 判据只看**工作对象是否改变**：同一工作对象的「探查→修改→验证→写文档」属于同一阶段，不拆；'
      + '只有换了一个被处理的对象（例如从"配置/工具链"换到"某产物"，或从 A 模块换到 B 模块）才算新阶段；',
  ];
  if (neutral) {
    rules.push('3. 工作对象/目标只是部分重叠（同目录、同工具、同一话题、同一轮次）不构成"同对象"的理由；'
      + '同一对象的阶段推进也不是拆的理由；无法指出被换掉的具体对象时，必须判否；');
  } else {
    rules.push('3. 边界模糊时宁可判否，不要为了凑数硬拆——"同一阶段"是合法且常见的结论；');
  }
  rules.push('4. 若判是，给出应从哪个 op 开始新阶段（该 op 的 id），必须严格大于本段第一个 op；');
  rules.push('5. boundaryOpId 必须是列表里存在的 op id。');
  rules.push('6. evidence 必须写出"前段处理的对象"与"后段处理的对象"分别是什么。');
  const lines = [
    '你是阶段边界审查器。下面是一个 phase 内的连续 op 摘要（假设它们属于同一阶段）。',
    '请判断：这些 op 里是否存在**两条及以上**独立工作线（处理的工作对象不同，若合成一条阶段结论会互相污染）？',
    '规则：',
    ...rules,
    '输出：{"split":true|false,"boundaryOpId":<opId 或 null>,"reason":"中文理由","evidence":"前段对象 / 后段对象","confidence":0.0-1.0}',
    '',
    'op 列表：',
  ];
  for (let i = 0; i < list.length; i += 1) lines.push(opLine(list[i], i, maxChars));
  return lines.join('\n');
}

/** 解析拆检输出；越界/非法一律按"不拆"处理并标记 invalid。 */
export function parseSplitVerdict(text, opIds) {
  const ids = Array.isArray(opIds) ? opIds.slice() : [];
  const obj = lenientJson(text);
  const base = { type: 'split', split: false, boundaryOpId: null, reason: '', evidence: '', confidence: 0, invalid: false };
  if (!obj || typeof obj !== 'object') return { ...base, invalid: true };
  const reason = String(obj.reason ?? '').slice(0, 300);
  const evidence = String(obj.evidence ?? '').slice(0, 300);
  const confidence = Math.max(0, Math.min(1, Number(obj.confidence) || 0));
  if (obj.split !== true) return { ...base, reason, evidence, confidence };
  const raw = obj.boundaryOpId ?? obj.boundary_op_id ?? obj.boundary;
  const id = Number(raw);
  const idx = ids.indexOf(id);
  if (!Number.isInteger(id) || idx <= 0 || idx >= ids.length) {
    return { ...base, reason, evidence, confidence, invalid: true };
  }
  return { type: 'split', split: true, boundaryOpId: id, reason, evidence, confidence, invalid: false };
}

/**
 * 并检 prompt：问「同一 turn 内相邻两个 phase 是否同一条工作线」。
 * 与 Hermes 精炼轮一致：边界模糊倾向合并（纠过碎）。
 */
export function buildMergeCheckPrompt(leftOps, rightOps, { maxChars = 500, neutral = false } = {}) {
  const left = Array.isArray(leftOps) ? leftOps : [];
  const right = Array.isArray(rightOps) ? rightOps : [];
  const rule2 = neutral
    ? '2. 只依据"是否属于同一条工作线"判定；**同目录/同工具/同一话题/同一轮次都不是理由**——请指出合并后会混淆或丢失的具体目标/事实，无法指出时必须判否；'
    : '2. 边界模糊时**倾向合并**（精炼轮纠过碎）；只有确非同一工作线（工作对象不同）才不并；';
  const lines = [
    '你是阶段合并审查器。下面是同一轮内**相邻两个** phase 的 op 摘要。',
    '请判断：它们是否属于同一条工作线（合并成一条阶段结论不会互相污染）？',
    '规则：',
    '1. 只输出严格 JSON，不要围栏、不要解释；',
    rule2,
    '输出：{"merge":true|false,"reason":"中文理由","evidence":"合并会混淆或丢失的具体目标/事实","confidence":0.0-1.0}',
    '',
    'phase A：',
  ];
  for (let i = 0; i < left.length; i += 1) lines.push(opLine(left[i], i, maxChars));
  lines.push('', 'phase B：');
  for (let i = 0; i < right.length; i += 1) lines.push(opLine(right[i], i, maxChars));
  return lines.join('\n');
}

/** 解析并检输出；解析失败按"不并"（保守）。 */
export function parseMergeVerdict(text) {
  const obj = lenientJson(text);
  const base = { type: 'merge', merge: false, reason: '', evidence: '', confidence: 0, invalid: false };
  if (!obj || typeof obj !== 'object') return { ...base, invalid: true };
  const reason = String(obj.reason ?? '').slice(0, 300);
  const evidence = String(obj.evidence ?? '').slice(0, 300);
  const confidence = Math.max(0, Math.min(1, Number(obj.confidence) || 0));
  if (obj.merge !== true) return { ...base, reason, evidence, confidence };
  return { type: 'merge', merge: true, reason, evidence, confidence, invalid: false };
}

/** 证据套话黑名单：只靠"话题/目录/工具/轮次重叠"说事、不点名具体对象的理由。 */
export const DEFAULT_EVIDENCE_BLACKLIST = [
  '都围绕', '都涉及', '都关于', '同一个 turn', '同一轮次', '同目录', '同一目录',
  '话题相同', '工具相同', '边界模糊', '逻辑上关联', '均围绕', '均涉及',
];

/**
 * 证据闸门（v1，**弱**）：正判必须给出足够长的证据，且不得只由话题/目录/工具重叠的套话组成。
 * 说明：groupTokens 不做中文分词，无法用词袋验证"是否点名具体目标"，因此本闸门只挡最明显的套话；
 * 真正的判别力来自对照集与 flip 检验（见 docs/PHASE-EVAL-STANDARD §6）。
 */
export function evidenceGate(evidence, { minLen = 8, blacklist = DEFAULT_EVIDENCE_BLACKLIST } = {}) {
  const text = String(evidence ?? '').trim();
  if (text.length < minLen) return { ok: false, reason: 'evidence-short' };
  // "具体对象" = 路径 / 带扩展名的文件名 / 数字 / 引用片段；裸英文单词或组件名不算。
  const concrete = /(?:[\w.@-]+\/)+[\w.@-]+|[A-Za-z0-9_-]+\.[A-Za-z]{1,8}\b|\d{2,}|[「『"'][^」』"']{2,}[」』"']/.test(text);
  const lazy = (Array.isArray(blacklist) ? blacklist : []).some((b) => text.includes(b));
  if (lazy && !concrete) return { ok: false, reason: 'evidence-topic-only' };
  return { ok: true, reason: '' };
}

/** 固定种子洗牌（顺序置换，用于位置偏差检验）。 */
export function seededShuffle(items, seed = 20261001) {
  const list = Array.isArray(items) ? items.slice() : [];
  let state = (Number(seed) >>> 0) || 1;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const tmp = list[i]; list[i] = list[j]; list[j] = tmp;
  }
  return list;
}

/** 仪器稳定性统计：主判 vs 翻转（模式）判 vs 换序判；按 check 分列（split/merge 的可信度常常不同）。 */
export function flipStats(verdicts) {
  const list = (Array.isArray(verdicts) ? verdicts : []).filter(Boolean);
  const one = (arr) => {
    const withFlip = arr.filter((v) => v.flipVerdict !== null && v.flipVerdict !== undefined);
    const withSwap = arr.filter((v) => v.swapVerdict !== null && v.swapVerdict !== undefined);
    const flipped = withFlip.filter((v) => v.verdict !== v.flipVerdict).length;
    const swapped = withSwap.filter((v) => v.verdict !== v.swapVerdict).length;
    return {
      checks: arr.length,
      positives: arr.filter((v) => v.verdict === true).length,
      invalid: arr.filter((v) => v.invalid).length,
      flipChecked: withFlip.length,
      flipRate: withFlip.length ? flipped / withFlip.length : 0,
      swapChecked: withSwap.length,
      swapRate: withSwap.length ? swapped / withSwap.length : 0,
      evidenceFailed: arr.filter((v) => v.verdict === true && v.evidenceOk === false).length,
      stable: arr.filter((v) => v.stable !== false && v.swapStable !== false).length,
    };
  };
  return { ...one(list), byCheck: { split: one(list.filter((v) => v.check === 'split')), merge: one(list.filter((v) => v.check === 'merge')) } };
}

/**
 * 对照集汇总：整体通过率 + 灵敏度/特异度 + 硬负例通过率。
 * 为什么必须同时看灵敏度：一个"永远判否"的仪器硬负例 100% 通过、却毫无用處——
 * 只看硬负例会奖励退化仪器（与 F1 奖励全切同构）。
 */
export function controlSummary(results) {
  const list = (Array.isArray(results) ? results : []).filter(Boolean);
  const hard = list.filter((r) => r.hardNegative === true);
  const pos = list.filter((r) => r.expect === true);
  const neg = list.filter((r) => r.expect === false);
  return {
    total: list.length,
    passed: list.filter((r) => r.pass === true).length,
    passRate: list.length ? list.filter((r) => r.pass === true).length / list.length : 0,
    positiveTotal: pos.length,
    positivePassed: pos.filter((r) => r.pass === true).length,
    sensitivity: pos.length ? pos.filter((r) => r.pass === true).length / pos.length : 1,
    negativeTotal: neg.length,
    negativePassed: neg.filter((r) => r.pass === true).length,
    specificity: neg.length ? neg.filter((r) => r.pass === true).length / neg.length : 1,
    hardTotal: hard.length,
    hardPassed: hard.filter((r) => r.pass === true).length,
    hardPassRate: hard.length ? hard.filter((r) => r.pass === true).length / hard.length : 1,
    byCase: list.map((r) => ({ id: r.id, check: r.check, expect: r.expect, got: r.got, pass: r.pass, stable: r.stable, source: r.source || 'synthetic', hardNegative: r.hardNegative === true })),
  };
}

/**
 * 代码级**过切候选**（零 LLM）。只给高精度候选，绝不声称"确认的虚警"——
 * 确认需要下游证据（reality 层把两条 Fct 合回）。触发：
 *   - dup-goal：相邻 phase 的目标串归一化后相同；
 *   - goal-overlap / lex-overlap：目标/材料 token 的 Jaccard 超阈（token 由调用方给，本函数不依赖分词）。
 * tiny（都很短）只作补充说明，单独不触发，避免把任意两个短 phase 都当候选。
 */
export function codeMergeCandidates(phases, { lexMin = 0.34, goalMin = 0.5 } = {}) {
  const list = Array.isArray(phases) ? phases : [];
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const jac = (a, b) => {
    const A = new Set(a || []);
    const B = new Set(b || []);
    if (A.size === 0 || B.size === 0) return 0;
    let inter = 0;
    const [small, big] = A.size <= B.size ? [A, B] : [B, A];
    for (const t of small) if (big.has(t)) inter += 1;
    return inter / (A.size + B.size - inter);
  };
  const out = [];
  for (let i = 0; i + 1 < list.length; i += 1) {
    const L = list[i];
    const R = list[i + 1];
    const reasons = [];
    const gl = (L.goals || []).map(norm).filter(Boolean);
    const gr = (R.goals || []).map(norm).filter(Boolean);
    if (gl.length > 0 && gr.length > 0 && gl.some((g) => gr.includes(g))) reasons.push('dup-goal');
    const goalOverlap = jac(L.goalTokens, R.goalTokens);
    if (goalOverlap >= goalMin) reasons.push('goal-overlap');
    const lexOverlap = jac(L.tokens, R.tokens);
    if (lexOverlap >= lexMin) reasons.push('lex-overlap');
    if (reasons.length === 0) continue;
    const tiny = (Number(L.ops) || 0) <= 2 && (Number(R.ops) || 0) <= 2;
    out.push({ left: i, right: i + 1, span: [L.span ? L.span[0] : i, R.span ? R.span[1] : i + 1], reasons, lexOverlap, goalOverlap, tiny });
  }
  return out;
}

/**
 * 从 reality-refine 账本行中提取 merge 事件，按 `session#turn` 建索引。
 * 下游 reality 合回是「确认虚警」信号（HANDOFF-2026-10-01-reality §2）；flip 不稳的事件单独归入 unstable。
 * @param {Array<object>|null|undefined} records 已解析的账本行（含 kind:"event" 行）
 * @returns {Map<string, {gaps:number[], unstable:number[]}>} key = `${session}#${turn}`
 */
export function indexRealityMerges(records) {
  const map = new Map();
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || r.kind !== 'event' || r.type !== 'merge') continue;
    const gap = Number(r.gapIndex);
    if (!Number.isInteger(gap)) continue;
    const key = String(r.session) + '#' + r.turn;
    if (!map.has(key)) map.set(key, { gaps: [], unstable: [] });
    const entry = map.get(key);
    if (r.stable === false) entry.unstable.push(gap); else entry.gaps.push(gap);
  }
  for (const entry of map.values()) {
    entry.gaps = [...new Set(entry.gaps)].sort((a, b) => a - b);
    entry.unstable = [...new Set(entry.unstable)].filter((g) => !entry.gaps.includes(g)).sort((a, b) => a - b);
  }
  return map;
}

/** 固定种子伪随机（小样本终审抽样用；不依赖 Math.random）。 */
export function seededSample(items, k, seed = 20261001) {
  const list = Array.isArray(items) ? items.slice() : [];
  let state = (Number(seed) >>> 0) || 1;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const tmp = list[i]; list[i] = list[j]; list[j] = tmp;
  }
  return list.slice(0, Math.max(0, Math.min(Number(k) || 0, list.length)));
}
