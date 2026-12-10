/**
 * lib/refine-fallback.js — 精炼轮**兜底影子档**（P0，纯函数 + 会话级内存状态；零 IO / 零 LLM）。
 *
 * 设计依据：`docs/REFINE-FALLBACK-DESIGN-2026-10-02.md`（§2 兜底契约 / §4.2 最小切片 P0）。
 * 用户口径：「边用边调，精炼轮兜底」。
 *
 * P0 语义（不改变任何生产行为）：
 *   ① 默认 `refineEnabled:false` —— 关闭时**不产生任何 stats/diag 字段**，主链逐字段不变；
 *   ② 只跑**纯代码档**（`codeDecide` + `mergeFctIntoReality` + `guardRealityUpdate`/`salvageReality`），
 *      不调用 LLM、不连数据库、不写生产库；
 *   ③ 只产出**事件与读数**（M/S/α_fa/α_miss/guard 分支），`applyRefineEvents` 在 P0 恒为 dry-run（不改 surface）；
 *   ④ 任何异常都在 `runRefineShadow` 内被吞掉并返回 `error` 字段（fail-open，不阻塞 pre-step）。
 *
 * 与离线 runner 的口径对齐（A3）：本模块的 code 档逐行镜像
 * `scripts/audit-reality-refine.mjs` 的 `--mock` 路径（Fct=code、embed=mock、decide=code、merge=code），
 * 因此同一批 ops 下 `m/c0`、`s/c0` 与 runner 的 audit 行**容差 0**。
 * 其中 `mockEmbedRefine` 与 runner 内的 `mockEmbed` 是同一算法（字符 3-gram FNV 哈希 + L2 归一化）——
 * 这是 P0「离线确定性」的代价：候选预筛用确定性伪向量而非真实 embedding；
 * 真向量接入属 P1（把 `deps.embed` 换成真实 embedder 即可，其余不动）。
 *
 * 复用（不改签名/行为）：`lib/reality-refine.js`、`lib/phase-refine.js`、`lib/op-grouping.js`、
 * `lib/phase-boundary.js`、`lib/fct-build.js`。
 */
import {
  REALITY_REFINE_DEFAULTS, adjacentAnchorSims, anchorBridge, assignFactsToRealities, codeDecide,
  decideAssignment, deriveRealityReference, fctAnchorTexts, mergeFctIntoReality, pickLowestSimilarityGaps,
  prefilterCandidates, realityAnchorTexts, realityFromFct, salvageReality, guardRealityUpdate,
  setJaccard,
} from './reality-refine.js';
import { codeMergeCandidates } from './phase-refine.js';
import { causalPhaseBoundaries } from './phase-boundary.js';
import { codePhaseBoundaries, groupTokens, groupsFromBoundaries } from './op-grouping.js';
import { parseFct } from './fct-build.js';

const NL = String.fromCharCode(10);

export const REFINE_FALLBACK_VERSION = '1';

/** P0 默认配置（全部「不改变现状」；由 index.js 的 Config 透传）。 */
export const REFINE_FALLBACK_DEFAULTS = {
  refineEnabled: false,
  /** 触发时机：'turn'（轮末）| 'conflict'（冲突/不确定）| 'sample'（每 N 轮采样）；默认前两者。 */
  refineTriggerMode: 'turn,conflict',
  refineMinOps: 2,
  refineSampleEveryNTurns: 0,
  /**
   * 边界来源：**默认 `'offline'`** = 与生产 Gst 分组同源（`lib/group-summary.js` 走 `codePhaseBoundaries`）。
   * 理由（task-32）：采纳动作最终作用在生产分组上；实测（`docs/REFINE-ADOPTION-EFFECT-2026-10-02.md`）
   * causal 档下滑出轮 adopted 有 69%(A)/70%(B) 在生产组里**本就同组**，落地仅 24/53；对齐 offline 后 43/69。
   * `'causal'` 仍可显式指定，用于与离线评估 ΣC0 口径对拍（A3 对拍即显式传 causal）。
   */
  refineBoundarySource: 'offline',
  refineEntry: 0.25,
  refineLag: 1,
  refineDecideMinSim: REALITY_REFINE_DEFAULTS.decideMinSim,
  refineDecideMinShared: REALITY_REFINE_DEFAULTS.decideMinShared,
  refineTopK: REALITY_REFINE_DEFAULTS.topK,
  refinePrefilterMinSim: REALITY_REFINE_DEFAULTS.prefilterMinSim,
  /** 相内混族窗口（era B 口径 8；0=全部历史）。 */
  refineMixedWindow: 8,
  /** 单轮参与 DECIDE 的候选上限（P0 无 LLM，预算门落在候选数上；超出计入 capped）。 */
  refineMaxCandidatesPerTurn: 8,
  /** P0 固定 0：不调用 LLM。 */
  refineMaxLlmCallsPerTurn: 0,
  /** 采纳策略：`true` = 只记录不改 surface（**默认**）；`false` = 允许**已采纳**的 M 抑制边界（P1，见 applyRefineSuppressions）。 */
  refineApplyDryRun: true,
  /** det2 等价物：三条确定性规则中「≥ N 条确认同一 gap」才判 adopted（默认 2 = 主口径 det2）。 */
  refineMinSources: 2,
  /** 合并后组的 token 上限（0 = 不额外设限；Gst 超 `summaryMaxPromptTokens` 会自动分块 + carry）。 */
  refineApplyMaxGroupTokens: 0,
  /** 连续失败熔断阈值。 */
  refineCircuitThreshold: 3,
  /** pending 超期轮数（超过则标 failed，放行主链）。 */
  refinePendingMaxTurns: 2,
  /** α 滚动窗口。 */
  refineMemoWindow: 20,
};

// ────────────────────────────── 基础工具 ──────────────────────────────

function msgOf(error) { return error instanceof Error ? error.message : String(error); }
function num(x, d = 0) { const n = Number(x); return Number.isFinite(n) ? n : d; }
function triggerModesOf(config) {
  const raw = config && config.refineTriggerMode !== undefined ? config.refineTriggerMode : REFINE_FALLBACK_DEFAULTS.refineTriggerMode;
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  return new Set(list.map((s) => String(s).trim()).filter((s) => s !== ''));
}

/**
 * 确定性伪 embedding —— 与 `scripts/audit-reality-refine.mjs::mockEmbed` **同算法**
 * （字符 3-gram FNV-1a 哈希落 128 维、L2 归一化）。P0 离线对拍依赖它；真向量见文件头注释。
 */
export function mockEmbedRefine(text) {
  const dim = 128;
  const v = new Array(dim).fill(0);
  const s = String(text ?? '').toLowerCase();
  for (let i = 0; i + 2 < s.length; i += 1) {
    const g = s.slice(i, i + 3);
    let h = 2166136261;
    for (let k = 0; k < g.length; k += 1) { h ^= g.charCodeAt(k); h = Math.imul(h, 16777619); }
    v[(h >>> 0) % dim] += 1;
  }
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

/** 向量 EMA（与 runner `emaVec` 同式；reality 向量只由 Fct 向量驱动）。 */
export function emaVecRefine(oldVec, oldCount, newVec) {
  if (!oldVec || oldVec.length !== (newVec || []).length) return newVec;
  const n = Math.max(0, Number(oldCount) || 0);
  const w = n / (n + 1);
  const v = oldVec.map((x, i) => x * w + newVec[i] * (1 - w));
  let s = 0; for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return v.map((x) => x / s);
}

/**
 * 由 op 材料生成 code 档 Fct —— 与 runner `fctViaCode` 同口径：
 * `hdl` 由 `parseFct` 从 elmText 兜底推导；`conclusion` = 各 op text 截 240。
 * @param {Array<{operationId:number, text:string}>} slice
 * @param {string} elmText
 */
export function codeFctFromSlice(slice, elmText) {
  const list = Array.isArray(slice) ? slice : [];
  let hdl = '';
  try {
    const parsed = parseFct(JSON.stringify({ hdl: '', conclusion: [] }), {
      elmText, firstOp: list[0] ? list[0].operationId : 0, lastOp: list.length > 0 ? list[list.length - 1].operationId : 0,
    });
    hdl = parsed && parsed.fct ? String(parsed.fct.hdl ?? '') : '';
  } catch { hdl = ''; }
  return { hdl, conclusion: list.map((m) => String(m.text).slice(0, 240)), status: 'completed' };
}

/** elmText 口径（与 runner L432 一致）：`【op N】\n<text>` 以空行分隔。 */
export function elmTextOf(slice) {
  return (Array.isArray(slice) ? slice : []).map((m) => '【op ' + m.operationId + '】' + NL + m.text).join(NL + NL);
}

// ────────────────────────────── 会话级内存 store ──────────────────────────────

/** `store.runs` 保留上限（纯历史，无需无限增长；F2）。 */
export const REFINE_RUNS_MAX = 200;

/** 会话级内存 reality store（P0 不持久化；跨会话持久化 = P4，另开工单）。 */
export function createRefineStore() {
  return {
    realities: [], realityVecs: [], realityCounts: [],
    doneTurns: new Set(), lastTurn: null, inflight: false,
    pending: null, failures: 0, circuitOpen: false,
    runs: [], memo: { window: REFINE_FALLBACK_DEFAULTS.refineMemoWindow, sumM: 0, sumS: 0, sumC0: 0, rounds: 0, alphaFa: 0, alphaMiss: 0 },
  };
}

/**
 * 会话 store 的 **LRU** 容器（task-26 F3）：容量上限内按最近使用淘汰，并记录
 * `evicted`（容量驱逐）/ `removed`（显式清理：session disposed / clearRuntimeState）。
 * 旧实现是「插入序 FIFO + 静默驱逐」——长跑里活跃会话被误伤且 diag 无痕。
 * @param {{max?:number, create?:()=>object}} [opts]
 */
export function createRefineStoreMap({ max = 256, create = createRefineStore } = {}) {
  const limit = Math.max(1, num(max, 256));
  const map = new Map();
  const counters = { evicted: 0, removed: 0 };
  const touch = (key, store) => { map.delete(key); map.set(key, store); };  // LRU：命中即刷新到队尾
  return {
    /** 取（命中即刷新 LRU）；未命中则新建并按容量淘汰最久未用者。 */
    getOrCreate(sessionId) {
      const key = String(sessionId);
      if (map.has(key)) { const existing = map.get(key); touch(key, existing); return existing; }
      const store = create();
      map.set(key, store);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
        counters.evicted += 1;
      }
      return store;
    },
    has(sessionId) { return map.has(String(sessionId)); },
    /** 显式删除（清理路径）；命中即计入 removed。 */
    delete(sessionId) {
      const key = String(sessionId);
      if (!map.has(key)) return false;
      map.delete(key);
      counters.removed += 1;
      return true;
    },
    clear() { counters.removed += map.size; map.clear(); },
    keys() { return [...map.keys()]; },
    /** 计数快照（供 diag/stats；不要直接暴露可变对象）。 */
    stats() { return { size: map.size, limit, evicted: counters.evicted, removed: counters.removed }; },
  };
}

/** 标记某轮进入 pending（异步档预留；P0 同步档只在测试里用）。 */
export function markRefinePending(store, turn) {
  if (!store) return null;
  store.pending = { turn, at: turn };
  return store.pending;
}

/** pending 超期 → 释放（放行主链，不阻塞）；返回是否发生超期。 */
export function expireRefinePending(store, currentTurn, maxTurns = REFINE_FALLBACK_DEFAULTS.refinePendingMaxTurns) {
  if (!store || !store.pending) return false;
  const age = num(currentTurn) - num(store.pending.turn);
  if (age >= Math.max(1, num(maxTurns, 2))) { store.pending = null; return true; }
  return false;
}

/** 连续失败计数 + 熔断判定。 */
export function noteRefineFailure(store, threshold = REFINE_FALLBACK_DEFAULTS.refineCircuitThreshold) {
  if (!store) return false;
  store.failures += 1;
  if (store.failures >= Math.max(1, num(threshold, 3))) { store.circuitOpen = true; return true; }
  return false;
}

/** 成功一次 → 失败计数清零（熔断不自动复位，需新会话/显式复位）。 */
export function noteRefineSuccess(store) {
  if (!store) return;
  store.failures = 0;
}

// ────────────────────────────── 触发与规划（纯同步） ──────────────────────────────

function phasesOf(material, boundaries) {
  const groups = groupsFromBoundaries(material.length, boundaries);
  return groups.map((grp) => {
    const ops = material.slice(grp.start, grp.end + 1);
    const tokens = new Set();
    const goalTokens = new Set();
    const goals = [];
    for (const o of ops) {
      for (const t of groupTokens([o.goal, o.text, (o.tools || []).join(' ')].filter(Boolean).join(' '))) tokens.add(t);
      for (const t of groupTokens(String(o.goal ?? ''))) goalTokens.add(t);
      if (o.goal) goals.push(String(o.goal));
    }
    return { span: [grp.start, grp.end], ops: ops.length, tokens: [...tokens], goalTokens: [...goalTokens], goals };
  });
}

/**
 * 触发判定（T1 轮末 / T2 冲突 / T3 采样）+ 输入装配。**纯同步、零 IO**。
 * @param {{sessionId:string, turn:number, material:Array<{operationId:number,goal?:string,text:string,tools?:string[]}>,
 *   store:object, config?:object}} input
 * @returns {{skip:string, round:object|null}}
 */
export function planRefineRound(input = {}) {
  const config = { ...REFINE_FALLBACK_DEFAULTS, ...(input.config || {}) };
  const base = { skip: '', round: null };
  if (config.refineEnabled !== true) return { ...base, skip: 'disabled' };
  const store = input.store;
  if (!store) return { ...base, skip: 'no-store' };
  if (store.circuitOpen === true) return { ...base, skip: 'circuit-open' };
  if (store.inflight === true) return { ...base, skip: 'inflight' };
  const material = Array.isArray(input.material) ? input.material.filter(Boolean) : [];
  const turn = num(input.turn);
  const key = String(input.sessionId) + '#' + turn;
  if (store.doneTurns.has(key)) return { ...base, skip: 'done' };
  if (material.length < Math.max(1, num(config.refineMinOps, 2))) return { ...base, skip: 'too-few-ops' };

  const source = config.refineBoundarySource === 'offline' ? 'offline' : 'causal';
  let boundaries = [];
  try {
    boundaries = source === 'offline'
      ? codePhaseBoundaries(material, { entry: config.refineEntry, lag: config.refineLag })
      : causalPhaseBoundaries(material, { entry: config.refineEntry, lag: config.refineLag }).boundaries;
  } catch { return { ...base, skip: 'boundary-error' }; }
  const groups = groupsFromBoundaries(material.length, boundaries);
  const fcts = groups.map((grp) => {
    const slice = material.slice(grp.start, grp.end + 1);
    return codeFctFromSlice(slice, elmTextOf(slice));
  });

  // 冲突信号（T2）：① 代码过切候选落在已切边界；② 相内混族；③ 采样（T3 另算）
  const signals = [];
  try {
    const cands = codeMergeCandidates(phasesOf(material, boundaries));
    const candGaps = new Set(cands.map((c) => (groups[c.right] ? groups[c.right].start : null)).filter((g) => Number.isInteger(g)));
    if ([...candGaps].some((g) => boundaries.includes(g))) signals.push('code-candidate-on-boundary');
  } catch { /* 冲突探测失败不阻断（fail-open） */ }
  try {
    for (const fct of fcts) {
      const mixed = assignFactsToRealities(fct, store.realities, { window: Math.max(0, num(config.refineMixedWindow)) });
      if (mixed.realityIds.length >= 2) { signals.push('mixed-phase'); break; }
    }
  } catch { /* 同上 */ }

  const modes = triggerModesOf(config);
  const every = Math.max(0, num(config.refineSampleEveryNTurns));
  const triggers = [];
  if (modes.has('turn') && (store.lastTurn === null || turn > store.lastTurn)) triggers.push('turn');
  if (modes.has('conflict') && signals.length > 0) triggers.push('conflict');
  if (modes.has('sample') && every > 0 && turn % every === 0) triggers.push('sample');
  if (triggers.length === 0) return { ...base, skip: 'no-trigger' };

  return { skip: '', round: { sessionId: String(input.sessionId), turn, material, boundaries, groups, fcts, signals, triggers, boundarySource: source, config } };
}

// ────────────────────────────── 执行（纯代码档，零 IO/零 LLM） ──────────────────────────────

/**
 * 离线主口径 **det2** 的三条确定性规则（`docs/REALITY-MAINLINE-2026-10-02.md` §5.3：
 * {code70: sim≥0.70 ∧ shared≥2, cluster: sim≥0.62, code55: sim≥0.55 ∧ shared≥1}）。
 * P1 采纳判据 = 这三条规则中 ≥`refineMinSources` 条确认同一 gap（等价于 `ledgerConsensus(minSources=2)`）。
 */
export const REFINE_VOTE_RULES = [
  { id: 'code70', kind: 'code', minSim: 0.70, minShared: 2 },
  { id: 'cluster', kind: 'cluster', minSim: 0.62, minShared: 0 },
  { id: 'code55', kind: 'code', minSim: 0.55, minShared: 1 },
];

/** 材料条目的 opKey（与投影 `operationKey` / `group-summary.opKeyOf` 同格式：`turn:operationId`）。 */
export function materialOpKey(item, fallbackTurn = 0) {
  const turn = Number.isInteger(item?.turn) ? item.turn : fallbackTurn;
  return String(turn) + ':' + String(item?.operationId);
}

/** realities/向量/计数快照（投票 pass 在**本轮开始前**的状态上各跑一遍，避免相互污染）。 */
export function snapshotRefineState(store) {
  return {
    realities: JSON.parse(JSON.stringify(Array.isArray(store?.realities) ? store.realities : [])),
    realityVecs: (Array.isArray(store?.realityVecs) ? store.realityVecs : []).map((v) => (Array.isArray(v) ? v.slice() : v)),
    realityCounts: (Array.isArray(store?.realityCounts) ? store.realityCounts : []).slice(),
  };
}

/** primary pass 的规则：由既有配置推导（默认 = code55，保持 P0 读数口径不变）。 */
function primaryRuleOf(config) {
  return { id: 'primary', kind: 'code',
    minSim: num(config.refineDecideMinSim, REALITY_REFINE_DEFAULTS.decideMinSim),
    minShared: num(config.refineDecideMinShared, REALITY_REFINE_DEFAULTS.decideMinShared) };
}

/**
 * 单趟归属演算（纯函数，直接改传入的 state 三数组）：DECIDE → MERGE → 守卫 → salvage → M/S。
 * `rule.kind='code'` 用 `codeDecide` 双闸门；`'cluster'` 用 `decideAssignment(minSim, minShared)`（无 verdict）。
 */
function runAssignmentPass(round, state, deps, rule) {
  const config = round.config;
  const embed = typeof deps.embed === 'function' ? deps.embed : mockEmbedRefine;
  const realities = state.realities;
  const realityVecs = state.realityVecs;
  const realityCounts = state.realityCounts;
  const records = [];
  const guardRows = [];
  let capped = 0;
  let candidates = 0;
  // 候选预算 = **轮级**（一轮内所有相共享剩余预算）——task-26 F1：
  // 同名键 `refineMaxCandidatesPerTurn` 语义为「每轮」，不随相数放大（P1 接 LLM 后同一预算还要约束计费调用）。
  const cap = Math.max(0, num(config.refineMaxCandidatesPerTurn, 8));
  let budgetLeft = cap;

  for (let g = 0; g < round.groups.length; g += 1) {
    const grp = round.groups[g];
    const slice = round.material.slice(grp.start, grp.end + 1);
    const fct = round.fcts[g];
    const fctVec = embed(fctAnchorTexts(fct).join(' '));
    const mixed = assignFactsToRealities(fct, realities, { window: Math.max(0, num(config.refineMixedWindow)) });
    const sims = adjacentAnchorSims(slice.map((o) => String(o.text)));
    const mixedIds = mixed.realityIds.filter((id) => id < realities.length);
    const want = Math.max(0, Math.min(mixedIds.length - 1, Math.max(0, slice.length - 1)));
    const internalGaps = pickLowestSimilarityGaps(sims, want).map((off) => grp.start + off);

    const all = prefilterCandidates(fctVec, realityVecs, { topK: num(config.refineTopK, 3), minSim: num(config.refinePrefilterMinSim, 0.3) });
    candidates += all.length;
    const take = Math.min(all.length, budgetLeft);
    const cands = all.slice(0, take);
    budgetLeft -= take;
    capped += all.length - cands.length;

    let decision;
    if (rule.kind === 'cluster') {
      decision = decideAssignment({ candidates: cands, minSim: rule.minSim, minShared: rule.minShared });
    } else {
      const verdicts = {};
      for (const c of cands) {
        c.bridge = anchorBridge(fctAnchorTexts(fct), realityAnchorTexts(realities[c.index]));
        verdicts[c.index] = codeDecide({ sim: c.sim, bridge: c.bridge, minSim: rule.minSim, minShared: rule.minShared });
      }
      decision = decideAssignment({ candidates: cands, verdicts, requireVerdict: true });
    }

    let realityId;
    let created = false;
    if (decision.index === null) {
      const r = realityFromFct(fct);
      realities.push(r); realityVecs.push(fctVec); realityCounts.push(1);
      realityId = realities.length - 1; created = true;
    } else {
      realityId = decision.index;
      const before = realities[realityId];
      const merged = mergeFctIntoReality(before, fct);
      const guard = guardRealityUpdate({ before: merged.before, after: merged.reality, sections: ['key_facts'] });
      let next = merged.reality;
      let salvaged = 0;
      if (!guard.approved) {
        const s = salvageReality(before, (fct && fct.conclusion) || [], { section: 'key_facts', cap: 5 });
        next = s.reality; salvaged = s.salvaged;
      }
      realities[realityId] = next;
      realityVecs[realityId] = emaVecRefine(realityVecs[realityId], realityCounts[realityId], fctVec);
      realityCounts[realityId] += 1;
      const factsOf = (r) => (r && r.current_status && Array.isArray(r.current_status.key_facts) ? r.current_status.key_facts.length : 0);
      guardRows.push({ kind: 'refineGuard', sessionId: round.sessionId, turn: round.turn, phaseIndex: g, realityId,
        source: 'code', approved: guard.approved, reason: guard.reason, failedSections: guard.failedSections,
        salvaged, keyFactsBefore: factsOf(before), keyFactsMerged: factsOf(merged.reality), keyFactsFinal: factsOf(next) });
    }
    records.push({ session: round.sessionId, turn: round.turn, phaseIndex: g, start: grp.start, end: grp.end,
      realityId, created, mixedRealities: mixedIds, internalGaps, decideStable: null });
  }

  const derived = deriveRealityReference({ turns: [{ session: round.sessionId, turn: round.turn, opCount: round.material.length,
    initial: round.boundaries, phases: records }] })[0];
  const events = (derived ? derived.events : []).map((e) => ({ kind: e.type === 'merge' ? 'refineMerge' : 'refineSplit',
    sessionId: round.sessionId, turn: round.turn, gapIndex: e.gapIndex, type: e.type,
    leftPhase: e.leftPhase, rightPhase: e.rightPhase, leftReality: e.leftReality, rightReality: e.rightReality,
    phaseIndex: e.phaseIndex, realities: e.realities, precise: e.precise === true, stable: e.stable ?? null,
    sources: ['code'], adopted: false, reason: round.triggers.join('+') }));
  const mergeGaps = new Set(events.filter((e) => e.type === 'merge').map((e) => e.gapIndex));
  return { records, events, guardRows, capped, candidates, c0: round.boundaries.length,
    m: mergeGaps.size, s: events.filter((e) => e.type === 'split').length, mergeGaps };
}

/**
 * 执行一轮精炼（code 档，零 LLM）：**primary pass**（P0 口径）+ **det2 投票**（三条确定性规则）。
 *
 * 顺序：先在 **primary 之前**取一份「本轮开始前」的 realities 快照，再跑 primary（它会改写 store），
 * 之后每条规则在**各自一份快照副本**上跑一遍（三票互不污染，且都不看 primary 的改写）；
 * primary pass 与某条规则同参时复用其结果，省一趟演算。
 * 产出 `mergeRows`（每个候选 gap 一行，带 `adoptedBy`/`votes`/`adopted`）与 `suppressions`（可采纳集）。
 * @param {object} round planRefineRound 的产出
 * @param {{embed?:(text:string)=>number[], store:object}} deps
 */
export function executeRefineRound(round, deps = {}) {
  const config = round.config;
  const store = deps.store;
  if (!store || !Array.isArray(store.realities)) throw new Error('executeRefineRound 需要 deps.store（createRefineStore 产出）');
  const primaryRule = primaryRuleOf(config);
  // 投票快照必须在 **primary 之前**取：primary 会改写 store（合并内容/新增 reality），
  // 若在其后取快照，三票看到的就不是「本轮开始前的历史」（task-29 F3）。
  const preRoundState = snapshotRefineState(store);
  const primary = runAssignmentPass(round, store, deps, primaryRule);

  const voteCounts = {};
  const gapVotes = new Map();
  for (const rule of REFINE_VOTE_RULES) {
    const sameAsPrimary = rule.kind === 'code' && Math.abs(rule.minSim - primaryRule.minSim) < 1e-9 && rule.minShared === primaryRule.minShared;
    // 每条规则各拿一份 preRoundState 的**独立副本**（pass 会就地改数组；三票之间互不污染）
    const mergeGaps = sameAsPrimary ? primary.mergeGaps : runAssignmentPass(round, snapshotRefineState(preRoundState), deps, rule).mergeGaps;
    voteCounts[rule.id] = mergeGaps.size;
    for (const gap of mergeGaps) {
      if (!gapVotes.has(gap)) gapVotes.set(gap, new Set());
      gapVotes.get(gap).add(rule.id);
    }
  }

  const minSources = Math.max(1, num(config.refineMinSources, 2));
  const fallbackTurn = num(round.turn);
  const mergeRows = [...gapVotes.entries()].sort((a, b) => a[0] - b[0]).map(([gap, set]) => {
    const voters = [...set].sort();
    const left = round.material[gap - 1];
    const right = round.material[gap];
    const turnOfLeft = Number.isInteger(left?.turn) ? left.turn : fallbackTurn;
    const turnOfRight = Number.isInteger(right?.turn) ? right.turn : fallbackTurn;
    return { kind: 'refineMerge', sessionId: round.sessionId, turn: round.turn, gapIndex: gap, type: 'merge',
      votes: voters.length, adoptedBy: voters, sources: voters, adopted: voters.length >= minSources,
      inPrimary: primary.mergeGaps.has(gap),
      leftOpKey: left ? materialOpKey(left, fallbackTurn) : '', rightOpKey: right ? materialOpKey(right, fallbackTurn) : '',
      turnOfLeft, turnOfRight, sameTurn: turnOfLeft === turnOfRight,
      applied: false, applyReason: 'pending', reason: round.triggers.join('+') };
  });
  const adopted = mergeRows.filter((r) => r.adopted === true);
  // F5：suppression 形态与 mergeRows 统一（带 sameTurn/turnOfLeft/turnOfRight），
  // 让 applyRefineSuppressions 内部的 cross-turn 守卫**真正生效**（否则跨轮候选在上游被静默丢弃、
  // 守卫成死代码；现在跨轮候选会走到校验层并明确记为 applyReason='cross-turn'）。
  const suppressions = adopted.map((r) => ({
    gapIndex: r.gapIndex, turn: r.turnOfLeft, leftOpKey: r.leftOpKey, rightOpKey: r.rightOpKey,
    turnOfLeft: r.turnOfLeft, turnOfRight: r.turnOfRight, sameTurn: r.sameTurn === true,
    adoptedBy: r.adoptedBy, votes: r.votes }));
  return { ...primary, votes: voteCounts, mergeRows, adoptedMerges: adopted.length, suppressions };
}

/**
 * 采纳：把已采纳的 M（相邻两相确认同一条工作线）**抑制为同一个组**。
 *
 * 语义 = 边界抑制（两相并一组，走 `coalesceGroupFolds` 路径），**不删会话内容**：
 * 只合并分组计划里的组条目（opKeys/seqs 取并集），后续分组摘要/折叠照旧——
 * 合并后的组合法性由调用方原有的折叠校验（`validateFoldRegion`）兜底，任何异常保留原文。
 * 改前校验（全部通过才落地，否则 `applied:false` + 原因）：
 *   ① 同一 turn；② 左右组都能按 opKey 找到；③ 两组在计划里**相邻**；
 *   ④ 左组最后一个 opKey / 右组第一个 opKey 正是被抑制的边界对；⑤ seqs 非空；⑥ 合并 token ≤ `maxGroupTokens`（>0 时）。
 * @param {Array<object>} groups planClosedGroups 产出（按 turn/op 顺序）
 * @param {Array<object>} suppressions adoptable 集（见 executeRefineRound）
 * @param {{maxGroupTokens?:number}} [opts]
 * @returns {{groups:Array<object>, applied:number, skipped:number, results:Array<object>}}
 */
export function applyRefineSuppressions(groups, suppressions, { maxGroupTokens = 0 } = {}) {
  const list = (Array.isArray(groups) ? groups : []).map((g) => g);
  const input = Array.isArray(suppressions) ? suppressions : [];
  const limit = num(maxGroupTokens);
  const outcome = new Map();          // 抑制对象 → 结果（按对象身份，避免 gapIndex 跨轮重复）

  /** 单条抑制的改前校验（在**当前** list 上重算相邻性）。 */
  const evaluate = (s) => {
    if (s.turnOfLeft !== undefined && s.turnOfRight !== undefined && s.turnOfLeft !== s.turnOfRight) return { reason: 'cross-turn' };
    if (s.sameTurn === false) return { reason: 'cross-turn' };
    const idxLeft = list.findIndex((g) => Array.isArray(g?.opKeys) && g.opKeys.includes(s.leftOpKey));
    const idxRight = list.findIndex((g) => Array.isArray(g?.opKeys) && g.opKeys.includes(s.rightOpKey));
    if (idxLeft < 0) return { reason: 'left-group-not-found' };
    if (idxRight < 0) return { reason: 'right-group-not-found' };
    // task-33 ②：左右已在同一组 = 目标（两相并一组）已达成 → 无需动作，单独归因
    if (idxLeft === idxRight) return { reason: 'already-same-group' };
    if (idxRight !== idxLeft + 1) return { reason: 'not-adjacent' };
    const left = list[idxLeft];
    const right = list[idxRight];
    const lastLeft = left.opKeys[left.opKeys.length - 1];
    const firstRight = right.opKeys[0];
    const seqs = [...new Set([...(Array.isArray(left.seqs) ? left.seqs : []), ...(Array.isArray(right.seqs) ? right.seqs : [])])].sort((a, b) => a - b);
    const tokens = num(left.tokens) + num(right.tokens);
    if (lastLeft !== s.leftOpKey || firstRight !== s.rightOpKey) return { reason: 'boundary-mismatch' };
    if (seqs.length === 0) return { reason: 'empty-seqs' };
    if (limit > 0 && tokens > limit) return { reason: 'over-token-budget' };
    return { ok: true, idxLeft, left, right, seqs, tokens };
  };

  // task-33 ①：**按轮迭代重算组**——同轮内先应用可合并的抑制，再对剩余抑制重新计算相邻性，
  // 直到某一轮不再产生新合并（fixed point）。这样「A 先把 g0+g1 并了，B 的 (g1,g2) 在旧实现里被判
  // 非相邻而作废」这类同批兄弟冲突可被回收；跨轮不迭代（组计划按 turn 独立，且跨轮本就拒绝）。
  const byTurn = new Map();
  for (const s of input) {
    const key = String(s.turnOfLeft !== undefined ? s.turnOfLeft : s.turn);
    if (!byTurn.has(key)) byTurn.set(key, []);
    byTurn.get(key).push(s);
  }
  let applied = 0;
  for (const [, batch] of byTurn) {
    let pending = batch.slice();
    while (pending.length > 0) {
      const next = [];
      let mergedThisPass = 0;
      let pass = 1;
      for (const s of pending) {
        const v = evaluate(s);
        if (v.ok === true) {
          list.splice(v.idxLeft, 2, { ...v.left, ops: [...(v.left.ops || []), ...(v.right.ops || [])],
            opKeys: [...v.left.opKeys, ...v.right.opKeys], startSeq: v.seqs[0], endSeq: v.seqs[v.seqs.length - 1],
            seqs: v.seqs, tokens: v.tokens, source: 'refine-suppress' });
          applied += 1;
          mergedThisPass += 1;
          outcome.set(s, { gapIndex: s.gapIndex, applied: true, reason: 'ok', pass, mergedTokens: v.tokens, adoptedBy: s.adoptedBy ?? [] });
          continue;
        }
        if (v.reason === 'not-adjacent') { next.push(s); continue; }   // 留待下一轮（可能被兄弟合并桥接）
        outcome.set(s, { gapIndex: s.gapIndex, applied: false, reason: v.reason, adoptedBy: s.adoptedBy ?? [] });
      }
      if (mergedThisPass === 0) {
        for (const s of next) outcome.set(s, { gapIndex: s.gapIndex, applied: false, reason: 'not-adjacent', adoptedBy: s.adoptedBy ?? [] });
        pending = [];
      } else {
        pending = next;
      }
    }
  }
  const results = input.map((s) => outcome.get(s)
    ?? { gapIndex: s.gapIndex, applied: false, reason: 'not-adjacent', adoptedBy: s.adoptedBy ?? [] });
  const skipped = results.filter((r) => r.applied !== true);
  return { groups: list, applied, skipped: skipped.length, results,
    alreadySameGroup: skipped.filter((r) => r.reason === 'already-same-group').length,
    notAdjacent: skipped.filter((r) => r.reason === 'not-adjacent').length,
    recovered: results.filter((r) => r.applied === true && (r.pass ?? 1) > 1).length };
}

/**
 * 应用结果回填账本行：`refineMerge.applied/applyReason` + `refineRun.apply.mergesApplied/errors`。
 * 由 `lib/index.js` 在实际跑完折叠计划后调用（P0 dry-run 时 results 为空 → 全部 `dry-run`）。
 */
export function finalizeRefineApplication(rows, results) {
  const list = Array.isArray(rows) ? rows : [];
  const byGap = new Map((Array.isArray(results) ? results : []).map((r) => [r.gapIndex, r]));
  let appliedCount = 0;
  const errors = [];
  let alreadySameGroup = 0;
  for (const row of list) {
    if (!row || (row.kind !== 'refineMerge' && row.type !== 'merge')) continue;
    if (row.adopted !== true) { row.applied = false; row.applyReason = row.applyReason === 'pending' ? 'not-adopted' : row.applyReason; continue; }
    const r = byGap.get(row.gapIndex);
    if (!r) { row.applied = false; row.applyReason = 'dry-run'; continue; }
    row.applied = r.applied === true;
    row.applyReason = r.reason || 'ok';
    if (row.applied) appliedCount += 1;
    else if (row.applyReason === 'already-same-group') alreadySameGroup += 1;   // task-33 ②：无需动作，不算失败
    else errors.push('gap' + row.gapIndex + ':' + (r.reason || 'unknown'));
  }
  for (const row of list) {
    if (row && row.kind === 'refineRun' && row.apply && typeof row.apply === 'object') {
      row.apply.mergesApplied = appliedCount;
      row.apply.mergesApplicable = list.filter((x) => x && x.kind === 'refineMerge' && x.adopted === true).length;
      row.apply.alreadySameGroup = alreadySameGroup;
      row.apply.errors = errors.slice(0, 8);
    }
  }
  return { applied: appliedCount, alreadySameGroup, errors };
}

/**
 * 采纳策略口径（P0/P1 共用的 run 行字段）：dry-run 时恒 0；
 * 非 dry-run 时**实际落地数**由 `finalizeRefineApplication` 回填（本函数只报「可采纳数」）。
 * @returns {{dryRun:boolean, mergesApplied:number, splitsApplied:number, guardApplied:number, mergesApplicable:number, errors:string[]}}
 */
export function applyRefineEvents(events, { dryRun = true } = {}) {
  const list = Array.isArray(events) ? events : [];
  const applicable = list.filter((e) => e && e.kind === 'refineMerge' && e.adopted === true).length;
  return { dryRun: dryRun !== false, mergesApplied: 0, splitsApplied: 0, guardApplied: 0, mergesApplicable: applicable, errors: [] };
}

// ────────────────────────────── 汇总（run 行 + memo + 账本） ──────────────────────────────

/** α 读数（池化定义，对齐 REALITY-MAINLINE §5.5/§5.6：α_fa=ΣM/ΣC0、α_miss=ΣS/ΣC0）。 */
export function updateMemo(store, run, window = REFINE_FALLBACK_DEFAULTS.refineMemoWindow) {
  if (!store) return null;
  const w = Math.max(1, num(window, 20));
  const rounds = Array.isArray(store.memo && store.memo.roundsList) ? store.memo.roundsList : [];
  rounds.push({ m: num(run.m), s: num(run.s), c0: num(run.c0) });
  while (rounds.length > w) rounds.shift();
  const sumM = rounds.reduce((a, r) => a + r.m, 0);
  const sumS = rounds.reduce((a, r) => a + r.s, 0);
  const sumC0 = rounds.reduce((a, r) => a + r.c0, 0);
  store.memo = { window: w, roundsList: rounds, rounds: rounds.length, sumM, sumS, sumC0,
    alphaFa: sumC0 > 0 ? sumM / sumC0 : 0, alphaMiss: sumC0 > 0 ? sumS / sumC0 : 0 };
  return store.memo;
}

/** 构造 refineRun 行（schema 见设计 §2.3；`at`/`latencyMs` 由调用方注入）。 */
export function buildRefineRunRow(round, exec, extra = {}) {
  const merged = applyRefineEvents(exec.mergeRows, { dryRun: extra.dryRun !== false });
  const c0 = num(exec.c0);
  return { kind: 'refineRun', sessionId: round.sessionId, turn: round.turn,
    boundarySource: round.boundarySource, triggers: round.triggers, signals: round.signals,
    c0, m: num(exec.m), s: num(exec.s),
    alphaFa: c0 > 0 ? num(exec.m) / c0 : 0, alphaMiss: c0 > 0 ? num(exec.s) / c0 : 0,
    // P1：det2 等价投票（每规则各自的合并 gap 数）与采纳数
    votes: exec.votes ?? {}, adoptedMerges: num(exec.adoptedMerges),
    realityCount: num(extra.realityCount), reused: num(extra.reused), created: num(extra.created),
    candidates: num(exec.candidates), capped: num(exec.capped),
    llmCalls: 0, llmInvalid: 0, degraded: extra.degraded === true, degradeReason: String(extra.degradeReason ?? ''),
    latencyMs: num(extra.latencyMs), apply: merged, error: String(extra.error ?? '') };
}

/**
 * 影子档主入口（唯一含 try/catch 的边界）：规划 → 执行 → 行 → memo。
 * 任何异常都返回 `{error}`，**绝不抛出**（fail-open 不变量 2）。
 * @param {{sessionId:string, turn:number, material:Array, store:object, config?:object, now?:()=>number, deps?:object}} input
 */
export function runRefineShadow(input = {}) {
  const at0 = typeof input.now === 'function' ? num(input.now()) : Date.now();
  const config = { ...REFINE_FALLBACK_DEFAULTS, ...(input.config || {}) };
  try {
    if (typeof failureInjection === 'function') failureInjection();
    const store = input.store;
    const planned = planRefineRound({ sessionId: input.sessionId, turn: input.turn, material: input.material, store, config });
    if (planned.skip !== '' || !planned.round) return { skip: planned.skip, error: '', rows: [], run: null };
    store.inflight = true;
    let exec;
    try {
      exec = executeRefineRound(planned.round, { ...(input.deps || {}), store });
      // 测试用：允许注入/改写采纳集（合成「det2 多源一致 / 单源 / 校验失败」等宿主场景）
      if (typeof outcomeInjection === 'function') {
        const patch = outcomeInjection(planned.round, exec) || null;
        if (patch) exec = { ...exec, ...patch };
      }
    } finally {
      store.inflight = false;
    }
    const run = buildRefineRunRow(planned.round, exec, { dryRun: config.refineApplyDryRun !== false,
      realityCount: store.realities.length,
      reused: exec.records.filter((r) => r.created !== true).length,
      created: exec.records.filter((r) => r.created === true).length,
      latencyMs: (typeof input.now === 'function' ? num(input.now()) : Date.now()) - at0 });
    store.doneTurns.add(String(input.sessionId) + '#' + num(input.turn));
    store.lastTurn = num(input.turn);
    store.runs.push(run);
    // F2：runs 是纯历史（realities 才是设计上的累积状态）→ 保留最近 REFINE_RUNS_MAX 轮
    while (store.runs.length > REFINE_RUNS_MAX) store.runs.shift();
    noteRefineSuccess(store);
    const memo = updateMemo(store, run, config.refineMemoWindow);
    // rows = [run, ...primary split 事件, ...refineMerge 投票行, ...refineGuard]
    // （merge 只保留带投票证据的 mergeRows，避免同一 gap 两行）
    return { skip: '', error: '', rows: [run, ...exec.events.filter((e) => e.type !== 'merge'), ...exec.mergeRows, ...exec.guardRows],
      run, memo, suppressions: exec.suppressions ?? [], votes: exec.votes ?? {}, adoptedMerges: num(exec.adoptedMerges),
      mergeRows: exec.mergeRows ?? [] };
  } catch (error) {
    const store = input.store;
    if (store) noteRefineFailure(store, config.refineCircuitThreshold);
    return { skip: 'error', error: msgOf(error).slice(0, 200), rows: [], run: null };
  }
}

/** 账本行集合比较（A7 复现性断言用）：键 = `sessionId#turn#gapIndex`。 */
export function refineEventKeySet(rows) {
  const merges = new Set();
  const splits = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue;
    const gap = Number(r.gapIndex);
    if (!Number.isInteger(gap)) continue;
    const key = String(r.sessionId) + '#' + r.turn + '#' + gap;
    if (r.type === 'merge' || r.kind === 'refineMerge') merges.add(key);
    else if (r.type === 'split' || r.kind === 'refineSplit') splits.add(key);
  }
  return { merges: [...merges].sort(), splits: [...splits].sort() };
}
export { setJaccard };

// ────────────────────────────── 测试用故障注入（生产不使用） ──────────────────────────────

let failureInjection = null;
/**
 * **仅测试用**：注入一个抛错函数，用于验证 pre-step 级 fail-open（A4）。
 * 生产代码路径不设置该注入（`null` 时零开销）。
 */
export function __setRefineFailureInjection(fn) { failureInjection = typeof fn === 'function' ? fn : null; }

let outcomeInjection = null;
/**
 * **仅测试用**：`fn(round, exec) => patch|null`，用于在合成宿主里注入采纳集
 * （例如「det2 多源一致」「单源」「校验失败」场景），不经真实 reality 演化。
 * 生产代码路径不设置该注入（`null` 时零开销）。
 */
export function __setRefineOutcomeInjection(fn) { outcomeInjection = typeof fn === 'function' ? fn : null; }
