/**
 * lib/l2-gate.js — L2 轮资格门（P0-1）与区域观测字段的**纯函数**集合。
 *
 * 为什么单独成模块：门判据必须可离线复算（夹具/脚本/离线重放），且 `lib/index.js` 里的
 * `makeL2TurnGate`（frontier 门）已被单测与生产共用，语义不能动。这里只放：
 *   ① 配置解析与校验（l2GateMode / l1SurfaceFoldMode）；
 *   ② §5.5 判据（eligible = tailProtected ∧ (opClosed ∨ materialReady ∨ opAgeEscape)）；
 *   ③ 区域观测字段的纯计算（regionKey / N1_obs），不读会话、不写库。
 *
 * 纪律：
 *   - **gate 一律 stop=false**：拒绝只跳过当前轮，不 break 扫描（永不闭合 op 不得永久判死该轮）。
 *   - 缺字段/类型不对 ⇒ 保守拒绝（eligible=false），绝不抛错（调用方全是热路径）。
 *   - 默认值 = 生产现状（l1SurfaceFoldMode=always + l2GateMode=frontier ⇒ A臂/frontier 行为不变）。
 *
 * 依据：docs/process/TECH-PLAN-2026-10-25-L1L2.md §5.4/§5.5/§6/§8.1；任务书 P0-1 W2/W3。
 */
import { hasToolSteps } from './op-view.js';

/** 允许的 L2 轮资格门模式（'auto' 需显式配置后按 l1SurfaceFoldMode 解析） */
export const L2_GATE_MODES = Object.freeze(['frontier', 'op-closed', 'material-ready', 'auto']);
/** 允许的 L1 表层折叠模式（'always' = 现行 A臂；其余 = internal-only，禁止与 frontier 门组合） */
export const L1_SURFACE_FOLD_MODES = Object.freeze(['always', 'auto', 'off']);
/**
 * 缺省值（= 生产现状：A臂 + frontier 门）。
 * `l1SurfaceFoldMode` 缺省写 'always'：现行代码就是「L1 总是写表层」，
 * 写 'auto' 会让缺省配置在 §6 校验里被判非法（auto 需标定，属 P0-2）。
 */
export const L2_GATE_DEFAULTS = Object.freeze({
  l1SurfaceFoldMode: 'always',
  l2GateMode: 'frontier',
  l2KeepLastTurns: 1,
  l2GateMaxOpAgeTurns: 2,
});

/** 门拒绝/放行的原因标签（diag/账本按标签聚合；只增不改） */
export const L2_GATE_REASONS = Object.freeze([
  'op-closed', 'material-ready', 'op-age-escape', 'material-too-large',
  'tail-protected', 'op-open', 'no-material', 'unknown-turn',
]);

/** 区域 path 标记（§8.1：A臂/B臂/C臂/fallback/deterministic/failed-open-carry/gate-age-escape） */
export const L2_PATHS = Object.freeze(['arm-a', 'arm-b', 'arm-c', 'fallback', 'deterministic', 'failed-open-carry', 'gate-age-escape']);

const strOf = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** 整数兜底（非整数/负数 → 缺省值） */
function intOr(v, dflt, min = 0) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min ? n : dflt;
}

/**
 * 解析 l2GateMode（纯函数；不抛错）。
 *
 * 规则（§6 配置校验 + 任务书 W3）：
 *   - 未知模式 ⇒ ok=false（reason 'unknown-l2-gate-mode'），调用方按「拒绝启动 L2」处理；
 *   - `auto` ⇒ 按 l1SurfaceFoldMode 推导：always → frontier，否则 → op-closed；
 *   - `frontier` + l1SurfaceFoldMode != always ⇒ ok=false（否则 L2 永不调度 = 死锁组合）；
 *   - 其它返回原值。
 *
 * @param {{mode?:string, l1SurfaceFoldMode?:string}} [input]
 * @returns {{ok:boolean, mode:string|null, raw:string, l1SurfaceFoldMode:string, reason:string}}
 *   mode = 解析后的**生效模式**（frontier / op-closed / material-ready）；ok=false 时可能仍是原值
 */
export function resolveL2GateMode(input = {}) {
  const raw = strOf(input?.mode) || L2_GATE_DEFAULTS.l2GateMode;
  const foldMode = strOf(input?.l1SurfaceFoldMode) || L2_GATE_DEFAULTS.l1SurfaceFoldMode;
  if (L2_GATE_MODES.indexOf(raw) < 0) {
    return { ok: false, mode: null, raw, l1SurfaceFoldMode: foldMode, reason: 'unknown-l2-gate-mode' };
  }
  if (L1_SURFACE_FOLD_MODES.indexOf(foldMode) < 0) {
    return { ok: false, mode: null, raw, l1SurfaceFoldMode: foldMode, reason: 'unknown-l1-surface-fold-mode' };
  }
  if (raw === 'auto') {
    const mode = foldMode === 'always' ? 'frontier' : 'op-closed';
    return { ok: true, mode, raw, l1SurfaceFoldMode: foldMode, reason: 'auto' };
  }
  if (raw === 'frontier' && foldMode !== 'always') {
    return { ok: false, mode: raw, raw, l1SurfaceFoldMode: foldMode, reason: 'frontier-with-internal-only' };
  }
  return { ok: true, mode: raw, raw, l1SurfaceFoldMode: foldMode, reason: '' };
}

/**
 * 配置校验（启动期；§6 + T18）。除模式组合外，顺带校验两个数值键的形状
 * （离线脚本/直接调用方可能绕过 zod schema，故在这里兜一层）。
 * @param {object} [config]
 * @returns {{ok:boolean, reason:string, errors:string[], resolved:object}}
 */
export function validateL2GateConfig(config = {}) {
  const errors = [];
  const resolved = resolveL2GateMode({ mode: config?.l2GateMode, l1SurfaceFoldMode: config?.l1SurfaceFoldMode });
  if (resolved.ok !== true) errors.push(resolved.reason);
  const keep = config?.l2KeepLastTurns;
  if (keep !== undefined && keep !== null && !(Number.isInteger(Number(keep)) && Number(keep) >= 0)) errors.push('bad-l2-keep-last-turns');
  const age = config?.l2GateMaxOpAgeTurns;
  if (age !== undefined && age !== null && !(Number.isInteger(Number(age)) && Number(age) >= 0)) errors.push('bad-l2-gate-max-op-age-turns');
  return { ok: errors.length === 0, reason: errors[0] ?? '', errors, resolved };
}

/** 某轮的全部操作块（缺 state/无效 turn ⇒ 空数组） */
export function opsOfTurn(state, turn) {
  const t = Number.isInteger(turn) ? turn : null;
  if (t === null) return [];
  const ops = Array.isArray(state?.operations) ? state.operations : [];
  return ops.filter((op) => op && Number.isInteger(op.turn) && op.turn === t);
}

/**
 * 某轮「tool op 闭合状态」（复用 op-view.hasToolSteps 口径；纯文本轮 = 无 tool op ⇒ 视为闭合）。
 * @param {object} state 操作块投影 state
 * @param {number} turn
 * @returns {{ops:object[], toolOps:object[], openOps:object[]}}
 */
export function turnOpStateOf(state, turn) {
  const ops = opsOfTurn(state, turn);
  const toolOps = ops.filter((op) => hasToolSteps(op));
  return { ops, toolOps, openOps: toolOps.filter((op) => op.closed !== true) };
}

/** 材料是否非空（tokens 或原文任一非空；empty=true 优先判空） */
function materialReadyOf(material) {
  if (!material || typeof material !== 'object') return false;
  if (material.empty === true) return false;
  if (Number.isFinite(material.tokens) && material.tokens > 0) return true;
  return typeof material.text === 'string' && material.text.trim() !== '';
}

/**
 * §5.5 判据（纯函数）：eligible = tailProtected ∧ (opClosed ∨ materialReady ∨ opAgeEscape)。
 *
 * 判据细节：
 *   - tailProtected = turn <= currentTurn − l2KeepLastTurns；
 *     currentTurn 未知（投影 state.turn 常为 null，例如 turn/end 之后的 pre-step）⇒ 视为 true：
 *     此时 planTurnFold 自身的 keepLastTurns 尾部保护仍然生效，双重保护下不死锁。
 *   - opClosed = 该轮 tool op 全 closed（无 tool op 的纯文本轮视为闭合）。
 *   - materialReady = 材料非空。
 *   - opAgeEscape = 有未闭合 op 且已跨 >= l2GateMaxOpAgeTurns 轮，**或**材料超上限
 *     （超上限时按 §5.5 用 raw 材料，path=gate-age-escape）。
 *   - gate 一律 stop=false（拒绝只跳过当前轮）。
 *
 * @param {{
 *   turn?:number|null, ops?:object[]|null, state?:object|null,
 *   material?:{tokens?:number, text?:string, empty?:boolean}|null,
 *   currentTurn?:number|null, keepLastTurns?:number, maxOpAgeTurns?:number,
 *   materialLimitTokens?:number, gateMode?:string,
 * }} [input]
 * @returns {{eligible:boolean, reason:string, stop:false, materialMode:'raw'|'l1', path:string,
 *   tailProtected:boolean, opClosed:boolean, materialReady:boolean, opAgeEscape:boolean,
 *   openOpAgeTurns:number|null, materialTokens:number|null, gateMode:string, currentTurnKnown:boolean}}
 */
export function l2GateVerdict(input = {}) {
  const gateMode = strOf(input?.gateMode) === 'op-closed' || strOf(input?.gateMode) === 'material-ready' || strOf(input?.gateMode) === 'frontier'
    ? strOf(input?.gateMode)
    : 'frontier';
  const turn = Number.isInteger(input?.turn) ? input.turn : null;
  const currentTurn = Number.isInteger(input?.currentTurn) ? input.currentTurn : null;
  const keep = intOr(input?.keepLastTurns, L2_GATE_DEFAULTS.l2KeepLastTurns, 0);
  const maxAge = intOr(input?.maxOpAgeTurns, L2_GATE_DEFAULTS.l2GateMaxOpAgeTurns, 0);
  const limit = Number.isFinite(input?.materialLimitTokens) && input.materialLimitTokens > 0 ? input.materialLimitTokens : 0;
  const material = input?.material && typeof input.material === 'object' ? input.material : null;
  const materialTokens = material && Number.isFinite(material.tokens) ? Math.round(material.tokens) : null;
  const base = {
    stop: false, gateMode, currentTurnKnown: currentTurn !== null,
    tailProtected: false, opClosed: false, materialReady: materialReadyOf(material),
    opAgeEscape: false, openOpAgeTurns: null, materialTokens,
    materialMode: gateMode === 'frontier' ? 'l1' : 'raw',
    path: gateMode === 'frontier' ? 'arm-a' : 'arm-c',
    reason: 'unknown-turn', eligible: false,
  };
  if (turn === null) return base;
  const { openOps } = turnOpStateOf(input?.state ?? null, turn);
  const opClosed = openOps.length === 0;
  const tailProtected = currentTurn === null ? true : turn <= currentTurn - keep;
  const openOpAgeTurns = openOps.length > 0 && currentTurn !== null ? currentTurn - turn : null;
  const ageEscape = maxAge > 0 && openOps.length > 0 && openOpAgeTurns !== null && openOpAgeTurns >= maxAge;
  const overLimit = limit > 0 && materialTokens !== null && materialTokens > limit;
  const opAgeEscape = ageEscape || overLimit;
  const allowed = tailProtected && (opClosed || base.materialReady || opAgeEscape)
    // op-closed 模式收紧：不接受「仅材料就绪」放行（这正是 C臂 与 op-closed 的区别）
    && !(gateMode === 'op-closed' && !opClosed && !opAgeEscape);
  let reason;
  if (!tailProtected) reason = 'tail-protected';
  else if (allowed) {
    if (ageEscape) reason = 'op-age-escape';
    else if (overLimit) reason = 'material-too-large';
    else if (opClosed) reason = 'op-closed';
    else reason = 'material-ready';
  } else reason = openOps.length > 0 ? 'op-open' : 'no-material';
  return {
    ...base,
    eligible: allowed,
    reason,
    tailProtected,
    opClosed,
    opAgeEscape,
    openOpAgeTurns,
    // 逃逸一律用 raw 材料（§5.5：gate-age-escape 走 raw）；其余按门模式
    materialMode: opAgeEscape ? 'raw' : base.materialMode,
    path: opAgeEscape ? 'gate-age-escape' : base.path,
  };
}

/**
 * 生成可直接交给 `planTurnFold` / `scheduleTurnSummaries` 的 `turnGate` 函数（非 frontier 门）。
 *
 * 与 `lib/index.js` 的 `makeL2TurnGate`（frontier 门）并存：frontier 分支保持原样不动。
 * 返回值形状与 frontier 门一致：`{ok, reason, stop, materialMode, path}`——`stop` 恒 false。
 *
 * @param {{
 *   state?:object|null, gateMode?:string, currentTurn?:number|null,
 *   keepLastTurns?:number, maxOpAgeTurns?:number, materialLimitTokens?:number,
 *   materialOf?:(t:object)=>{tokens?:number,text?:string}|null,
 *   onVerdict?:(t:object, verdict:object)=>void,
 * }} [opts]
 * @returns {(t:object)=>{ok:boolean, reason:string, stop:false, materialMode:string, path:string}}
 */
export function makeModeTurnGate(opts = {}) {
  const materialOf = typeof opts.materialOf === 'function' ? opts.materialOf : null;
  const onVerdict = typeof opts.onVerdict === 'function' ? opts.onVerdict : null;
  return (t) => {
    let material = null;
    if (materialOf && t) {
      try { material = materialOf(t) ?? null; } catch { material = null; }
    }
    const verdict = l2GateVerdict({
      turn: Number.isInteger(t?.turnFrom) ? t.turnFrom : null,
      state: opts.state ?? null,
      material,
      currentTurn: Number.isInteger(opts.currentTurn) ? opts.currentTurn : null,
      keepLastTurns: opts.keepLastTurns,
      maxOpAgeTurns: opts.maxOpAgeTurns,
      materialLimitTokens: opts.materialLimitTokens,
      gateMode: opts.gateMode,
    });
    if (onVerdict) { try { onVerdict(t, verdict); } catch { /* fail-open：观测回调不得影响门 */ } }
    return { ok: verdict.eligible, reason: verdict.reason, stop: false, materialMode: verdict.materialMode, path: verdict.path };
  };
}

/**
 * 区域键（§8.1：turnFrom-turnTo + sourceEventSeqs 区间）。
 * 形状 `1-2#100-140` —— 轮区间 + 首个/末个被遮蔽 seq，跨重启可比、可聚合。
 * @param {{turnFrom?:number, turnTo?:number, startSeq?:number, endSeq?:number}} [input]
 * @returns {string} 参数不全时返回空串（调用方据此跳过观测字段，不伪造）
 */
export function regionKeyOf(input = {}) {
  const from = Number.isInteger(input?.turnFrom) ? input.turnFrom : null;
  const to = Number.isInteger(input?.turnTo) ? input.turnTo : from;
  const start = Number.isInteger(input?.startSeq) ? input.startSeq : null;
  const end = Number.isInteger(input?.endSeq) ? input.endSeq : start;
  if (from === null || start === null) return '';
  return String(from) + '-' + String(to) + '#' + String(start) + '-' + String(end);
}

/**
 * 区域观测记录（diag / 账本共用形状；纯函数，缺失字段保持 null 而不是猜值）。
 * R = 遮蔽原文 token（shadowedTokens）；S = 成文 token（framedTokens）；A1 = L1 落地时刻
 * rewrite endSeq 之后 surface 剩余 token（**只在 L1 落地时刻有效**，L2 记录时为 null）。
 * @param {{
 *   layer?:'L1'|'L2', path?:string, turnFrom?:number, turnTo?:number, startSeq?:number, endSeq?:number,
 *   r?:number|null, s?:number|null, a1?:number|null, l2Outcome?:string|null, l2Rollback?:string|null,
 *   n1Obs?:number|null, n1Censored?:boolean, sessionStep?:number|null, sessionId?:string|null, key?:string|null,
 * }} [input]
 * @returns {object} 只含已知字段的 plain object（可直接 JSON.stringify 进 diag）
 */
export function regionRecordOf(input = {}) {
  const intOrNull = (v) => (Number.isInteger(v) ? v : null);
  const numOrNull = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  const out = {
    layer: input?.layer === 'L2' ? 'L2' : 'L1',
    regionKey: regionKeyOf(input) || null,
    turnFrom: intOrNull(input?.turnFrom),
    turnTo: Number.isInteger(input?.turnTo) ? input.turnTo : intOrNull(input?.turnFrom),
    seqStart: intOrNull(input?.startSeq),
    seqEnd: Number.isInteger(input?.endSeq) ? input.endSeq : intOrNull(input?.startSeq),
    r: numOrNull(input?.r),
    s: numOrNull(input?.s),
    a1: numOrNull(input?.a1),
    path: typeof input?.path === 'string' && input.path !== '' ? input.path : null,
    l2Outcome: typeof input?.l2Outcome === 'string' && input.l2Outcome !== '' ? input.l2Outcome : null,
    l2Rollback: typeof input?.l2Rollback === 'string' && input.l2Rollback !== '' ? input.l2Rollback : null,
    n1Obs: Number.isInteger(input?.n1Obs) && input.n1Obs >= 0 ? input.n1Obs : null,
    n1Censored: input?.n1Censored === true,
    sessionStep: intOrNull(input?.sessionStep),
    sessionId: typeof input?.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : null,
  };
  if (typeof input?.key === 'string' && input.key !== '') out.key = input.key;
  return out;
}

/**
 * N1_obs（§8.1）：L1 落地 step → 同区域 L2 replace step 的 sessionStep 差。
 * 右删失（没有 L2 落地 / 没有 L1 step / 时间倒序）⇒ n1Obs=null + censored=true，**不猜值**。
 * @param {{l1Steps?:number[], l2Step?:number|null}} [input]
 * @returns {{n1Obs:number|null, censored:boolean, reason:string}}
 */
export function n1ObsOf(input = {}) {
  const l2 = Number.isInteger(input?.l2Step) ? input.l2Step : null;
  const steps = (Array.isArray(input?.l1Steps) ? input.l1Steps : []).filter((s) => Number.isInteger(s));
  if (l2 === null) return { n1Obs: null, censored: true, reason: 'no-l2-step' };
  if (steps.length === 0) return { n1Obs: null, censored: true, reason: 'no-l1-step' };
  const l1 = Math.max(...steps);
  if (l2 < l1) return { n1Obs: null, censored: true, reason: 'l1-after-l2' };
  return { n1Obs: l2 - l1, censored: false, reason: '' };
}

/**
 * L2 结算 outcome（纯函数；diag `l2Outcome` 口径）。
 * @param {{folded?:number, dryRun?:boolean, triggered?:boolean, skipped?:Array<{reason?:string}>}} [l2]
 * @returns {'done'|'dry-run'|'below-min-saving'|'skipped-gate'|'below-threshold'|'skipped'}
 */
export function l2OutcomeOf(l2 = {}) {
  const folded = Number.isFinite(l2?.folded) ? l2.folded : 0;
  const skipped = Array.isArray(l2?.skipped) ? l2.skipped : [];
  const reasons = skipped.map((s) => String(s?.reason ?? ''));
  if (folded > 0) return l2?.dryRun === true ? 'dry-run' : 'done';
  if (reasons.includes('below-min-saving')) return 'below-min-saving';
  if (reasons.some((r) => r === 'l1-not-past' || r === 'tail-protected' || r === 'op-open' || r === 'no-material' || r === 'unknown-turn')) return 'skipped-gate';
  if (l2?.triggered === false) return 'below-threshold';
  return 'skipped';
}
