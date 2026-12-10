/**
 * lib/llm-endpoint.js — 本地 LLM 端点的「争用」判定与「饥饿熔断」（叶子模块，零依赖、零 IO）。
 *
 * 背景（2026-10-16 告警 affair-assemble:gen-threw，账本 id=11393..11410）：
 *   ca-op-slim 的 L2 affair 路径与离线 strand→reality backfill 共用同一个本地端点 :11435。
 *   backfill 用 9B 模型、单槽串行长跑；它一跑，交互侧 4B 的请求拿不到执行机会。
 *   实测（scripts/_diag-gen-threw-20261016.mjs，当场复现）：
 *     · 1024-token 请求（材料 4183 字符）**185s 未完成**；
 *     · 连 num_predict=8 的请求也 **62.3s 未完成**（两次都被自己的墙钟闸 abort）。
 *   而 affair 路径的墙钟超时只有 affairGenTimeoutMs(1024, 60000) = 66200ms（l2-run.js:442-446）
 *   ⇒ 每一次调用都必然被 abort。更糟：affair 每条有 3 次尝试（affairGenRetries=2，index.js:336），
 *   3 × 66.2s ≈ 200s/条，且下一个 pre-step 会重投 ⇒ 账本 gen-threw 长亮橙、4B 预算全烧在等待上。
 *
 * 本模块给调用方两个可注入的判据（不碰网络；fetch 由调用方注入，便于确定性单测）：
 *   1) endpointContention(psJson, model)：/api/ps 里除目标模型外仍有模型驻留 ⇒ 判为争用。
 *      （实测现场：`['Qwen3.5-9B-Uncensored-nothink-Q4_K_M','qwen3-4b-instruct-2507-Q4_K_M']`。）
 *   2) createLlmBreaker()：连续 N 次 abort/timeout ⇒ 开断 cooldownMs；期间调用方应**不发车**
 *      并记一条 record 级降级（按 DESIGN §28.25：自动处理的降级不亮灯），而不是继续烧 66.2s。
 */

/** 目标模型名是否命中 /api/ps 条目的 name/model/aliases（大小写不敏感，精确匹配）。 */
export function isTargetModel(entry, model) {
  const want = String(model ?? '').trim().toLowerCase();
  if (want === '') return false;
  const names = [entry?.name, entry?.model, ...(Array.isArray(entry?.aliases) ? entry.aliases : [])]
    .map((x) => String(x ?? '').trim().toLowerCase())
    .filter((x) => x !== '');
  return names.includes(want);
}

/** 该 /api/ps 条目是否仍在驻留（expires_at 可解析且已过期 ⇒ 视为已卸载）。 */
function resident(entry, nowMs) {
  const exp = entry?.expires_at;
  if (typeof exp === 'string' && exp !== '') {
    const t = Date.parse(exp);
    if (Number.isFinite(t) && t < nowMs) return false;
  }
  return true;
}

/**
 * /api/ps 争用判定。
 * @param {object|null|undefined} psJson /api/ps 的 JSON（`{models:[{name,model,aliases,expires_at}]}`）
 * @param {string} model 本侧配置的模型名（如 `qwen3-4b-instruct:32k`）
 * @param {number} [nowMs]
 * @returns {{contended:boolean, targetLoaded:boolean, foreign:string[]}}
 */
export function endpointContention(psJson, model, nowMs = Date.now()) {
  const models = (Array.isArray(psJson?.models) ? psJson.models : []).filter((m) => resident(m, nowMs));
  const targetLoaded = models.some((m) => isTargetModel(m, model));
  const foreign = models.filter((m) => !isTargetModel(m, model)).map((m) => String(m?.name ?? m?.model ?? '?'));
  // 目标模型没驻留也算争用的一种（要么被换出、要么正在换入），调用方同样应先等一等。
  return { contended: foreign.length > 0 || !targetLoaded, targetLoaded, foreign };
}

/**
 * 饥饿熔断器（闭包实现，避免 this 依赖；now 可注入以便确定性单测）。
 * @param {{threshold?:number, cooldownMs?:number, now?:()=>number}} [opts]
 */
export function createLlmBreaker(opts = {}) {
  const threshold = Number.isInteger(opts.threshold) && opts.threshold > 0 ? opts.threshold : 2;
  const cooldownMs = Number.isInteger(opts.cooldownMs) && opts.cooldownMs > 0 ? opts.cooldownMs : 300000;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  let fails = 0;
  let openedAt = 0;
  let openUntil = 0;
  const isOpen = () => {
    if (openUntil !== 0 && now() >= openUntil) { fails = 0; openedAt = 0; openUntil = 0; return false; }
    return openUntil !== 0;
  };
  const noteAbort = () => {
    fails += 1;
    if (openUntil === 0 && fails >= threshold) { openedAt = now(); openUntil = openedAt + cooldownMs; }
    return isOpen();
  };
  const noteSuccess = () => { fails = 0; openedAt = 0; openUntil = 0; };
  const reset = () => { fails = 0; openedAt = 0; openUntil = 0; };
  /**
   * 明确「端点被外部暂停」（proxy_paused 503 / `[P] PAUSE`）⇒ **立即开断**，不等阈值。
   * 理由（2026-10-18 告警）：暂停是确定性事实，重试只会拿 503；等 2 次等于白烧两轮墙钟。
   */
  const noteStarved = () => {
    fails = Math.max(fails, threshold);
    openedAt = now();
    openUntil = openedAt + cooldownMs;
    return true;
  };
  return {
    isOpen,
    noteAbort,
    noteStarved,
    noteSuccess,
    reset,
    snapshot: () => ({ open: isOpen(), fails, openedAt, openUntil, threshold, cooldownMs }),
  };
}
