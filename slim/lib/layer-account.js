/**
 * lib/layer-account.js — **分层水位线：每条线的额度 = 下一级的触发水位**（2026-10-13 用户裁定，§28.16）。
 *
 * 头部四条线（左→右，粒度递减，以预设图标为轴）：
 *
 *     原生压缩结果 · L2压缩结果 | 图标 | L1压缩结果 · 原生数据
 *
 * 右→左就是数据被逐级压缩的方向。一条线的额度 T **不是本层的预算，而是下一级折叠的触发水位**——
 * 由它的消费者决定；所以判据是「该折了没有」，不是「余额还剩多少」：
 *
 *   | 线           | used（当前占 ctx）        | T = 谁的触发水位                   |
 *   |--------------|--------------------------|-----------------------------------|
 *   | 原生数据      | 未折叠原文                | L1 触发水位（foldWatermarkTokens） |
 *   | L1 压缩结果   | 轮材料（L2 的输入准备量）  | L2 触发水位（L2 材料水位）          |
 *   | L2 压缩结果   | L2 折叠产物存货            | 平台（原生）压缩触发水位            |
 *   | 原生压缩结果  | 平台压缩产物               | ctx 窗口上限（按利用率判色）        |
 *
 * 四色带（T = 触发水位，M = 最高应折水位，默认 M = 1.5T，红 = 2M）：
 *
 *   used ≤ T        蓝灰 blue     本层不需要动
 *   T < used ≤ M    灰绿 green    **可以折、还没折**（在途）—— 只记账本，不亮灯
 *   M < used ≤ 2M   橙 orange     过了最高应折水位仍没折 = 该折没折，需人干预（系统仍能跑）
 *   used > 2M       红 red        堆到两倍，停
 *
 * 最左的「原生压缩结果」没有下一级：额度取 ctx 窗口上限，橙/红按 ctx 利用率（nativeBand）。
 * 0 = 未设额度 ⇒ 线画灰（off），不判色 —— 不能把「没设」当成「见底」。
 *
 * 纯函数：不读 io、不读 session。
 */

/** 层键（左→右，粒度递减）。 */
export const LAYER_KEYS = ['native', 'l2', 'l1', 'raw'];

/** 层的界面名（左→右）。 */
export const LAYER_LABELS = { native: '原生压缩结果', l2: 'L2压缩结果', l1: 'L1压缩结果', raw: '原生数据' };

/** 色带：off 未设额度（线灰）· blue 蓝灰 · green 灰绿 · orange 橙 · red 红。 */
export const BANDS = ['off', 'blue', 'green', 'orange', 'red'];

/** 色带 → 账本档位（用户原则：计划内的只记录不显示）。null = 不入账本。 */
export const BAND_TIERS = { off: null, blue: null, green: 'record', orange: 'orange', red: 'red' };

/** M = T × 该比例（实测超调 p99 之前的兜底）；红 = 2M。 */
export const DEFAULT_OVERSHOOT_RATIO = 1.5;

/** 最左「原生压缩结果」线的判色：按 ctx 利用率（它没有下一级，不用倍数）。 */
export const NATIVE_UTIL_BANDS = { orange: 0.85, red: 0.95 };

/** 压缩警戒线里「窗口比例」的兜底 = compaction-basic 的 thresholdRatio 默认（线上 0.8）。 */
export const DEFAULT_NATIVE_WARN_RATIO = 0.8;
/** 压缩警戒线里「留白」的兜底 = compaction-basic 的 headroomTokens 默认 65536。 */
export const DEFAULT_NATIVE_HEADROOM_TOKENS = 65536;

/**
 * 原生压缩警戒线（= compaction-basic 的 `thresholdTokens`），照抄平台的式子与实参：
 *   `floor(min(contextWindow × thresholdRatio, (contextWindow − reservedCompletionTokens) − headroomTokens))`
 * 其中 `contextWindow` / `defaultMaxTokens` 由调用方**引用**平台（ctx.llm.resolveModelInfo），
 * `ratio` / `headroom` 是压缩侧策略——它不暴露服务，只能在 CA 侧镜像（键 nativeWarnRatio / nativeHeadroomTokens）。
 * @param {{windowTokens?:number, ratio?:number, headroomTokens?:number, reservedTokens?:number}} input
 * @returns {number} 警戒线 token；0 = 窗口未知（线画灰，不判色）
 */
export function nativeWarnTokensOf(input = {}) {
  const windowTokens = num(input.windowTokens);
  if (windowTokens <= 0) return 0;
  const ratio = num(input.ratio) || DEFAULT_NATIVE_WARN_RATIO;
  const headroom = num(input.headroomTokens) || DEFAULT_NATIVE_HEADROOM_TOKENS;
  const pressureBudget = windowTokens - used(input.reservedTokens) - headroom;
  if (pressureBudget <= 0) return 0;
  return Math.floor(Math.min(windowTokens * ratio, pressureBudget));
}

/** 正有限数，否则 0。 */
function num(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0; }
/** 非负有限数，否则 0（用于 used：0 是合法读数）。 */
function used(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0; }

/**
 * 最高应折水位 M = round(T × ratio)。
 * @param {number} triggerTokens T
 * @param {number} [overshootRatio]
 * @returns {number} 0 = 未设额度
 */
export function maxTokensFor(triggerTokens, overshootRatio = DEFAULT_OVERSHOOT_RATIO) {
  const t = num(triggerTokens);
  if (t <= 0) return 0;
  const r = num(overshootRatio) || DEFAULT_OVERSHOOT_RATIO;
  return Math.round(t * r);
}

/**
 * 色带（纯函数）：T = 触发水位，M = 最高应折水位，红 = 2M。T ≤ 0 ⇒ off（线灰，不判色）。
 * @param {number} usedTokens
 * @param {number} triggerTokens
 * @param {number} [maxTokens] 缺省 = maxTokensFor(T)
 * @returns {'off'|'blue'|'green'|'orange'|'red'}
 */
export function layerBand(usedTokens, triggerTokens, maxTokens) {
  const t = num(triggerTokens);
  if (t <= 0) return 'off';
  const u = used(usedTokens);
  const m = num(maxTokens) || maxTokensFor(t);
  if (u <= t) return 'blue';
  if (u <= m) return 'green';
  if (u <= m * 2) return 'orange';
  return 'red';
}

/**
 * 最左线的判色：按 ctx 利用率（没有下一级，不套 T/M 倍数）。
 * @param {number} usedRatio used / ctx 窗口上限
 * @returns {'off'|'blue'|'orange'|'red'}
 */
export function nativeBand(usedRatio) {
  if (typeof usedRatio !== 'number' || !Number.isFinite(usedRatio) || usedRatio < 0) return 'off';
  if (usedRatio >= NATIVE_UTIL_BANDS.red) return 'red';
  if (usedRatio >= NATIVE_UTIL_BANDS.orange) return 'orange';
  return 'blue';
}

/**
 * 一条线的账（纯函数）。
 * @param {{triggerTokens?:number,maxTokens?:number,overshootRatio?:number,usedTokens?:number,compressedTokens?:number,exemptTokens?:number}} [input]
 * @returns {{t:number,m:number,r:number,used:number,compressed:number,exempt:number,ratio:number|null,band:string}}
 *   t 触发水位 · m 最高应折水位 · r 红（= 2m） · ratio = used / t（t = 0 时 null）
 */
export function layerAccount(input = {}) {
  const t = num(input.triggerTokens);
  const m = num(input.maxTokens) || maxTokensFor(t, input.overshootRatio);
  const compressed = used(input.compressedTokens);
  const exempt = used(input.exemptTokens);
  const u = used(input.usedTokens) || compressed + exempt;
  return {
    t, m, r: m > 0 ? m * 2 : 0,
    used: u, compressed, exempt,
    ratio: t > 0 ? u / t : null,
    band: layerBand(u, t, m),
  };
}

/**
 * 四条线一起算（键序 = LAYER_KEYS，左→右）。
 * @param {{overshootRatio?:number,lines?:Record<string,object>}} [input]
 * @returns {Record<'native'|'l2'|'l1'|'raw', ReturnType<typeof layerAccount>>}
 */
export function layerAccounts(input = {}) {
  const lines = input.lines ?? {};
  const out = {};
  for (const key of LAYER_KEYS) {
    out[key] = layerAccount({ overshootRatio: input.overshootRatio, ...(lines[key] ?? {}) });
  }
  return out;
}

/**
 * 档位跃迁（纯函数）：只在**发生变化**且新档位要入账本时返回新档位。
 * @param {string|null} prevBand 上一次的档位（null = 首次观测）
 * @param {string} nextBand
 * @returns {'green'|'orange'|'red'|null}
 */
export function bandTransition(prevBand, nextBand) {
  if (!BANDS.includes(nextBand)) return null;
  if (nextBand === prevBand) return null;
  if (BAND_TIERS[nextBand] === null) return null;
  return nextBand;
}

/**
 * 恢复（纯函数）：从橙/红回落到蓝灰/灰绿 —— 也入账本（record），否则"什么时候好的"无从查。
 * @param {string|null} prevBand
 * @param {string} nextBand
 * @returns {boolean}
 */
export function bandRecovered(prevBand, nextBand) {
  return (prevBand === 'orange' || prevBand === 'red') && (nextBand === 'off' || nextBand === 'blue' || nextBand === 'green');
}
