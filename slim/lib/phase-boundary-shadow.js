/**
 * lib/phase-boundary-shadow.js — D3「真实数据影子」纯函数模块（**只算不生效**）。
 *
 * 定位：对**已封闭轮**，用该轮全部闭合 op 按产线同源材料口径（`opGroupMaterial`）算出
 * 「生产边界」与「候选 A 边界」，产出待追加 JSONL 的**索引级**记录（不落任何原文）。
 * 计算面零效果：本模块不读不写会话状态、不做 IO、不看时钟（`at` 由调用方传入）。
 *
 * 冻结依据：`docs/process/DESIGN-detector-d3-shadow-2026-10-07.md`
 *   §2.2（签名）、§3.1/§3.2（材料与两套边界口径）、§5（JSONL schema）、§6（fail-open/去重）。
 *   `test/phase-boundary-shadow.test.ts` T4/T7 逐字段冻结本模块输出。
 *
 * 口径要点（DESIGN §3.2/§3.3）：
 *   - 材料 = `state.operations`（未注水）中该轮闭合 op → `opGroupMaterial`（与 Gst 分组同源）；
 *   - 候选 A = `causalPhaseBoundaries(material, {entry,lag,chain,pressure}).boundaries`
 *     （**不套** `resolveCausalBoundary` 半透传守卫：影子只有一条 causal 计算面）；
 *   - 生产边界 = `prodSource==='causal'` 走 causal 式，否则 `codePhaseBoundaries(material, {})`
 *     （注意 `codePhaseBoundaries` **直接返回数组**，没有 `.boundaries` 包装）；
 *   - 边界语义：升序整数，元素 = 右侧新 phase 的第一个 op index，∈ [1, ops-1]。
 *
 * 纪律：纯函数（零 IO / 零时钟 / 零副作用）；只读入参。
 */
import { opGroupMaterial } from './group-summary.js';
import { codePhaseBoundaries } from './op-grouping.js';
import { DEFAULT_CAUSAL_BOUNDARY, causalPhaseBoundaries } from './phase-boundary.js';

/** JSONL schema 版本（冻结：未知 `v` 的采样侧一律丢弃，不猜测）。 */
export const SHADOW_SCHEMA_VERSION = 1;
/** 材料口径指纹（冻结枚举；当前仅此一项）。 */
export const SHADOW_MATERIAL_STAMP = 'opGroupMaterial';
/** 影子候选标识（冻结：当前恒 1 项）。 */
export const SHADOW_CANDIDATE_ID = 'A';
/** 影子候选计算模式（冻结：causal）。 */
export const SHADOW_CANDIDATE_MODE = 'causal';

/** 有限数兜底（非有限 → fallback），用于把 config 值收敛成合法 number。 */
function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 整数兜底（非整数 → fallback）。 */
function intOr(value, fallback) {
  return Number.isInteger(value) ? value : fallback;
}

/**
 * 冻结四键的键名别名（短键 ↔ 插件配置长键）。
 * `buildShadowRecord` 的 `config` 入参是**参数载体**：生产调用方传 `{entry,lag,chain,pressure}`；
 * 单测（T7）传 `{phaseBoundaryEntry,…}` 长键并要求 `shadows[].params` 逐值回显 ⇒ 两种形状都要认。
 */
const PARAM_ALIASES = [
  ['entry', 'phaseBoundaryEntry'],
  ['lag', 'phaseBoundaryLag'],
  ['chain', 'phaseBoundaryChain'],
  ['pressure', 'phaseBoundaryPressure'],
];

/**
 * `shadows[].params` 回显（DESIGN §5：四键齐全）：**白名单**保留调用方给定的键名与值，
 * 不认识的键一律丢弃（脱敏：即使误传整份插件配置也不会把路径/模型名写进 JSONL）。
 */
function echoParams(config) {
  const out = {};
  for (const [short, long] of PARAM_ALIASES) {
    const key = config?.[short] !== undefined ? short : config?.[long] !== undefined ? long : null;
    if (key === null) continue;
    const value = Number(config[key]);
    if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/** 计算用参数（恒短键，形状 = `causalPhaseBoundaries` 契约；长键入参同样识别）。 */
function callParams(config) {
  const d = DEFAULT_CAUSAL_BOUNDARY;
  const out = {};
  for (const [short, long] of PARAM_ALIASES) {
    const raw = config?.[short] !== undefined ? config[short] : config?.[long];
    out[short] = raw === undefined ? d[short] : numOr(raw, d[short]);
  }
  return out;
}

/**
 * 影子去重键（DESIGN §6.2）：`sessionId + '|' + turn`。
 * @param {string} sessionId
 * @param {number} turn
 * @returns {string}
 */
export function shadowKeyOf(sessionId, turn) {
  return String(sessionId) + '|' + String(turn);
}

/**
 * 该轮材料（DESIGN §3.1 冻结）：只取 `closed === true && turn === T` 的 op，
 * 按 `operationId` 升序 → `opGroupMaterial`（与产线 Gst 分组材料同源）。
 * @param {Array<object>} ops 投影 state 的操作序列（未注水）
 * @param {number} turn 轮号
 * @returns {Array<ReturnType<typeof opGroupMaterial>>}
 */
export function collectTurnMaterial(ops, turn) {
  const list = Array.isArray(ops) ? ops : [];
  const wanted = Number(turn);
  const picked = [];
  for (const op of list) {
    if (!op || op.closed !== true) continue;
    if (Number(op.turn) !== wanted) continue;
    picked.push(op);
  }
  picked.sort((a, b) => numOr(a?.operationId, 0) - numOr(b?.operationId, 0));
  return picked.map(opGroupMaterial);
}

/** 本轮生效的候选 A 参数（DESIGN §5 `shadows[].params`：恰好四键 number）。 */
function shadowParamsOf(config) {
  return echoParams(config);
}

/** 边界不变量收敛：整数、去重、升序、⊆ [1, ops-1]（DESIGN §5）。 */
function normalizeBoundaries(raw, ops) {
  const n = intOr(ops, 0);
  const set = new Set();
  for (const b of Array.isArray(raw) ? raw : []) {
    if (!Number.isInteger(b)) continue;
    if (b < 1 || b > n - 1) continue;
    set.add(b);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * 构造一行影子记录（纯函数：不做 IO、不看时钟；`at` 由调用方传入）。
 * 字段严格按 DESIGN §5，`test/phase-boundary-shadow.test.ts` T4/T7 白名单式断言。
 * @param {{sessionId:string, turn:number, material:Array<object>, config:object,
 *   prodSource:'offline'|'causal', prodGuard:boolean, at:string}} input
 *   `config` = **参数载体**（生产传 `{entry,lag,chain,pressure}`；长键形状同样识别并回显）
 * @returns {object} JSONL 行对象（`v/at/sessionId/turn/ops/opKeys/material/prodSource/prodGuard/prodBoundaries/shadows`）
 */
export function buildShadowRecord({ sessionId, turn, material, config, prodSource, prodGuard, at } = {}) {
  const list = Array.isArray(material) ? material.slice() : [];
  list.sort((a, b) => numOr(a?.operationId, 0) - numOr(b?.operationId, 0));
  const params = shadowParamsOf(config);       // 回显（白名单四键）：进 JSONL 的 params
  const calc = callParams(config);             // 计算用短键视图：喂两套边界函数
  const guard = prodGuard === true;
  // 不变量（§5）：prodGuard ⇒ prodSource==='offline'（守卫命中时生产实际走 offline）。
  const source = guard ? 'offline' : prodSource === 'causal' ? 'causal' : 'offline';
  const prodRaw = source === 'causal' ? causalPhaseBoundaries(list, calc).boundaries : codePhaseBoundaries(list, {});
  const shadowRaw = causalPhaseBoundaries(list, calc).boundaries;
  return {
    v: SHADOW_SCHEMA_VERSION,
    at: String(at ?? ''),
    sessionId: String(sessionId ?? ''),
    turn: intOr(turn, 0),
    ops: list.length,
    opKeys: list.map((m) => String(intOr(m?.turn, 0)) + ':' + String(intOr(m?.operationId, 0))),
    material: SHADOW_MATERIAL_STAMP,
    prodSource: source,
    prodGuard: guard,
    prodBoundaries: normalizeBoundaries(prodRaw, list.length),
    shadows: [{
      id: SHADOW_CANDIDATE_ID,
      mode: SHADOW_CANDIDATE_MODE,
      params,
      boundaries: normalizeBoundaries(shadowRaw, list.length),
    }],
  };
}
