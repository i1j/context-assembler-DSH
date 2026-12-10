/**
 * lib/phase-boundary.js — phase 边界的**因果（在线）**判定。
 *
 * 与 op-grouping.codePhaseBoundaries 的分工：
 *   - codePhaseBoundaries 是**离线**版：对称窗口（看边界左右各 window 个 op）+ 全局阈值
 *     （mean+std over 整轮的 depth 分布）→ 必须等整轮 ops 到齐才能算，轮内不可用。
 *   - 本模块是**在线**版：每个 op 闭合时只用**已闭合的左侧**信息判定"这个 op 是否开了新 phase"，
 *     无回溯、无全局统计、O(n) 增量，可在轮内边跑边判。
 *
 * 依据（Hermes ca/topic_manager.py `_assign_topic` 的在线那一半）：
 *   当前单元 vs 当前话题的**累积 profile** 做相似度，双阈值（CHAIN 强延续 / ENTRY 弱延续），
 *   再加"水位压力"柔性扣减阈值。Hermes 的 embedding/质心/半径定级是**离线**部分，本模块不采纳
 *   （phase 判定在轮内、每 op 一次，跑不起 embedding——Hermes 自己也是在线 Jaccard、离线 embedding）。
 *
 * DSH 化的三处改动：
 *   1. 载体换成 op 的词袋 token（groupTokens：路径/标识符/工具名），与 op-grouping 同口径；
 *   2. 水位压力换成 **phase 长度压力**（phase 越长阈值越低）——天然防"两条工作线被并进一个 phase"；
 *   3. profile 带**衰减**（每收一个 op 乘 decay），防早期 op 主导长 phase；
 *   4. 双阈值给出真实语义：eff ≥ chain → 强延续，并进 profile；entry ≤ eff < chain → 弱延续，
 *      算本 phase 但**不改 profile**（profile 代表该 phase 的核心话题，弱相关 op 不该稀释它）。
 *
 * 非对称纪律（2026-09-30 用户裁定）：reality 只能补"并"、不能补"拆"，
 * 所以边界判定**宁切勿并**。注意方向：判据是 eff < entry 即开新 phase，
 * 因此 **entry 越高越容易切**（"宁切勿并" = entry 取高）——多切可由下游 reality 合回，漏切不可逆。
 *
 * 纯函数：零 IO / 零 LLM / 不依赖时钟。
 */
import { groupTokens } from './op-grouping.js';

/** 默认参数：宁切勿并（entry 取高 → 更易切）、长 phase 自动加压。
 *  两个阈值与 token 尺度绑定，标定工具 = scripts/audit-phase-boundary.mjs。 */
export const DEFAULT_CAUSAL_BOUNDARY = {
  // entry/chain 于 2026-09-30 用 4B phase 判别器标定（scripts/calibrate-phase-boundary.mjs，
  // 16 轮样本、±1 op 容差），并加**成本约束**：
  //   entry=0.60 → F1 0.743 但 ops/phase=1.15（≈每 op 一个 phase，即要取消的 op 级调用爆炸）；
  //   entry=0.40 → F1 0.610，ops/phase=1.67；
  //   entry=0.25 → F1 0.395，ops/phase=2.53  ← 取此点
  //   entry=0.10 → F1 0.229，ops/phase=4.32；离线 codePhaseBoundaries F1 0.218、ops/phase 5.38。
  // F1 峰值不能直接用：判别器自身过度切分，F1 会奖励退化解。
  entry: 0.25,
  chain: 0.40,
  decay: 0.85,
  pressure: 0.35,
  maxOps: 12,
  /** 滞后复核窗口：判定 index i 时，用 ops[i..i+lag) 的合向量去比 profile。
   *  lag=1（默认）＝纯因果、单 op 判定；lag≥2 用右侧 k-1 个 op 平滑掉单个离群 op，
   *  代价是该判定要等 k-1 个 op 才能给出（折叠本来就 defer，吸收得了）。
   *  注意：profile 累积仍以**单个 op** 为单位推进，边界位置保持 op 粒度。 */
  lag: 1,
};

/** op → 单位长度词袋向量（Map<term, weight>）。 */
function vectorOf(op) {
  const terms = [];
  terms.push(...groupTokens(op && op.text !== undefined ? op.text : ''));
  terms.push(...groupTokens(op && op.goal !== undefined ? op.goal : ''));
  for (const tool of Array.isArray(op && op.tools) ? op.tools : []) terms.push('t:' + String(tool));
  const vec = new Map();
  let norm = 0;
  for (const t of terms) vec.set(t, (vec.get(t) || 0) + 1);
  for (const v of vec.values()) norm += v * v;
  const len = Math.sqrt(norm) || 1;
  for (const [t, v] of vec) vec.set(t, v / len);
  return vec;
}

function cosine(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let s = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [t, v] of small) {
    const u = big.get(t);
    if (u !== undefined) s += v * u;
  }
  let na = 0; for (const v of a.values()) na += v * v;
  let nb = 0; for (const v of b.values()) nb += v * v;
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? s / d : 0;
}

/** profile 衰减后并入新 op 向量：profile = profile × decay + vec。 */
function accumulate(profile, vec, decay) {
  const out = new Map();
  for (const [t, v] of profile) out.set(t, v * decay);
  for (const [t, v] of vec) out.set(t, (out.get(t) || 0) + v);
  return out;
}

/** 若干 op 向量的合向量（单位化前先求和；cosine 会自行归一）。 */
function meanVector(vecs) {
  const out = new Map();
  for (const v of vecs) for (const [t, x] of v) out.set(t, (out.get(t) || 0) + x);
  return out;
}

/**
 * 逐个 op 的因果打分（标定/审计用，不产生边界）。
 * @param {Array<{text?:string, goal?:string, tools?:string[]}>} ops
 * @param {{entry?:number, chain?:number, decay?:number, pressure?:number, maxOps?:number, lag?:number}} [opts]
 * @returns {Array<{index:number, sim:number, eff:number, phaseLen:number, pressure:number, fresh:boolean, strong:boolean}>}
 *   sim=与当前 phase profile 的余弦；eff=扣掉长度压力后的有效分；
 *   fresh=true 表示该 op 开了新 phase；strong=强延续（并进 profile）。
 */
export function causalPhaseScores(ops, opts = {}) {
  const o = { ...DEFAULT_CAUSAL_BOUNDARY, ...opts };
  const list = Array.isArray(ops) ? ops : [];
  const lag = Number.isInteger(o.lag) && o.lag > 0 ? o.lag : 1;
  const vectors = list.map((op) => vectorOf(op));
  const out = [];
  let profile = new Map();
  let phaseStart = 0;
  for (let i = 0; i < list.length; i += 1) {
    const vec = vectors[i];
    if (i === phaseStart) {
      out.push({ index: i, sim: 1, eff: 1, phaseLen: 0, pressure: 0, fresh: true, strong: false });
      profile = accumulate(new Map(), vec, 1);
      continue;
    }
    // 滞后复核：用右侧 lag 个 op 的合向量做探针（lag=1 即单 op，退化为纯因果）
    const probe = lag === 1 ? vec : meanVector(vectors.slice(i, Math.min(list.length, i + lag)));
    const sim = cosine(probe, profile);
    const phaseLen = i - phaseStart;
    const pressure = o.pressure * Math.min(1, phaseLen / Math.max(1, o.maxOps));
    const eff = Math.max(0, sim - pressure);
    const fresh = eff < o.entry || phaseLen >= o.maxOps;
    if (fresh) {
      out.push({ index: i, sim, eff, phaseLen, pressure, fresh: true, strong: false });
      phaseStart = i;
      profile = accumulate(new Map(), vec, 1);
    } else if (eff >= o.chain) {
      // 强延续：并进 profile（衰减）
      out.push({ index: i, sim, eff, phaseLen, pressure, fresh: false, strong: true });
      profile = accumulate(profile, vec, o.decay);
    } else {
      // 弱延续：算本 phase，但**不改 profile**——profile 代表该 phase 的核心话题，
      // 弱相关 op 不该稀释它（否则长 phase 的 profile 漂移，后续边界判定失准）。
      out.push({ index: i, sim, eff, phaseLen, pressure, fresh: false, strong: false });
    }
  }
  return out;
}

/** 由边界数组生成分组（与 op-grouping.groupsFromBoundaries 同口径）。 */
function groupsOf(count, boundaries) {
  const n = Math.max(0, Number(count) || 0);
  const bs = [...new Set((Array.isArray(boundaries) ? boundaries : []).filter((b) => Number.isInteger(b) && b > 0 && b < n))].sort((a, b) => a - b);
  const groups = [];
  let start = 0;
  for (const b of bs) { groups.push({ start, end: b - 1 }); start = b; }
  if (n > 0) groups.push({ start, end: n - 1 });
  return groups;
}

/**
 * 因果 phase 边界（在线主入口）。
 * @param {Array<{text?:string, goal?:string, tools?:string[]}>} ops 已闭合的 op（按时间序）
 * @param {{entry?:number, chain?:number, decay?:number, pressure?:number, maxOps?:number, lag?:number}} [opts]
 * @returns {{boundaries:number[], groups:Array<{start:number,end:number}>,
 *   scores:Array<{index:number, sim:number, eff:number, phaseLen:number, pressure:number, fresh:boolean, strong:boolean}>}}
 *   boundaries = 每个边界是"右侧新 phase 的第一个 op index"（与 codePhaseBoundaries 同口径）。
 *   因果性保证：lag=1 时对任意前缀 ops[0..k)，boundaries 中 < k 的部分不变；
 *   lag>1 时，boundary b 在 k ≥ b+lag 后不再改变（延迟 lag-1 个 op 定案）。
 */
export function causalPhaseBoundaries(ops, opts = {}) {
  const scores = causalPhaseScores(ops, opts);
  const boundaries = scores.filter((s) => s.fresh && s.index > 0).map((s) => s.index);
  return { boundaries, groups: groupsOf(scores.length, boundaries), scores };
}

/** 便捷：只取边界。 */
export function causalBoundariesOnly(ops, opts = {}) {
  return causalPhaseBoundaries(ops, opts).boundaries;
}
