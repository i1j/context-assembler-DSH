/**
 * lib/degrade-alarm.js — **降级账本的报警分级**（2026-10-13 用户裁定）。
 *
 * 用户原则（原话）：
 *   - **计划内的降级、重做一律只记录不显示**；
 *   - **橙色** = 「还能跑，但有需要用户（启动会话）干预的异常」；
 *   - **红色** = 「需要立刻停下来」。
 *
 * 因此分级不是「严重程度排序」，而是**该不该让人看见、看见了要做什么**：
 *   - record（只记录不显示）：计划内的降级/重做/兜底——截断、切片、重试、回落旧路径、确定性兜底、回填记录。可查不可扰。
 *   - orange（橙）：本可以出产物却没出（该轮 L2 缺失/质量被拒），或外部依赖退化（向量不可用）——链路继续跑，但需要人看/干预。
 *   - red（红）：数据或状态已经不一致（落库失败、折叠追加失败、账本自身写失败）——继续跑只会把错误状态固化，**必须停**。
 *
 * 质量指标（如 affair:hdl-fallback）归 record：它是「某轮摘要没收拢」的度量，不需要逐轮人工干预，
 * 要看趋势去账本/报告里按码查询，不占报警位。
 *
 * 兼容：2026-10-13 早先写入的 info/warn/error/fatal 由 LEGACY_LEVEL_MAP 归一为 record/orange/red。
 * 纪律：**未知 code 不静默**——按前缀兜底为 orange 且 known=false，报告里单列，逼着补规则。
 */

/** 显示档（= severity 列的取值；只此三种） */
export const ALARM_TIERS = ['record', 'orange', 'red'];

/** 旧四级 → 新三档（读旧账本行时用） */
export const LEGACY_LEVEL_MAP = { info: 'record', warn: 'orange', error: 'red', fatal: 'red' };

/**
 * code → { tier, what }。what = 一句话说清「这行意味着什么」。
 * record = 计划内（只记录不显示）；orange = 需要人干预；red = 必须停。
 */
export const ALARM_RULES = {
  // ── record：计划内的降级与重做（只记录不显示）──
  'affair-assemble:step-truncated': { tier: 'record', what: '按 step 预算砍了推理正文（保留头+尾）' },
  'affair-assemble:material-truncated': { tier: 'record', what: '材料超上限按段截断' },
  'affair-assemble:tiny-group-merged': { tier: 'record', what: '过小的组按材料下限合并' },
  'affair-assemble:groups-capped': { tier: 'record', what: '组数超单轮上限，按规则合并' },
  'affair-assemble:gen-extra-affairs': { tier: 'record', what: '模型多吐了 affair，已截到允许条数' },
  'affair-assemble:gen-truncated-trimmed': { tier: 'record', what: '截断输出就地裁剪后仍可用' },
  'affair-assemble:gen-repaired': { tier: 'record', what: '成文 JSON 畸形，修复器救回（未重试未丢弃）' },
  'affair-assemble:gen-retry': { tier: 'record', what: '成文首答不可用，计划内重试' },
  'affair-assemble:gen-retry-truncated': { tier: 'record', what: '成文被截断，升预算重试（重做）' },
  // 2026-10-18 判据（`scripts/_gate-gen-threw-20261018.mjs` D）：**过程 ≠ 结果**。
  // 一次尝试抛错（超时/中止/503）只是过程，自动重试或熔断即处置完 ⇒ record；
  // 端点被外部暂停/停摆导致本轮整段跳过 ⇒ 止损留痕，同样 record（橙档交给 l2-local-llm-paused
  // 与 affair:no-affairs 这两个**结果**口径，避免一次暂停被读成「多次成文失败」）。
  'affair-assemble:gen-threw-attempt': { tier: 'record', what: '成文调用某次尝试抛错（可重试/端点停摆），自动重试或熔断' },
  'affair-assemble:gen-starved': { tier: 'record', what: '本地端点暂停/停摆 ⇒ 本轮成文整段止损（未逐条烧墙钟），回落旧路径/确定性' },
  'affair-assemble:seam-judge-parse': { tier: 'record', what: '接缝判据解析失败，按宁分不并全断（计划内兜底）' },
  'affair-assemble:seam-judge-threw': { tier: 'record', what: '接缝判据调用抛错，按宁分不并全断（计划内兜底）' },
  'affair-assemble:seam-judge-dropped': { tier: 'record', what: '接缝判据含越界编号，已丢弃' },
  'affair-assemble:forced-break-overrides-judge': { tier: 'record', what: '硬断开信号盖过判据（设计口径）' },
  'affair-assemble:reasoning-missing': { tier: 'record', what: '个别 op 没有 reasoning 原文（材料缺口）' },
  'affair:segments-too-few': { tier: 'record', what: '0 段（无材料），affair 路径不接管（回落旧路径）' },
  'affair:single-arc-short-turn': { tier: 'record', what: '短轮（1–2 段）单弧直通：整轮一条事务，跳过弧划分调用' },
  'affair:segments-sharded': { tier: 'record', what: '长轮切片后逐片处理' },
  'affair:arcs-tail-repaired': { tier: 'record', what: '弧划分缺最后一段，末弧延到段尾' },
  'affair:arcs-retry-ok': { tier: 'record', what: '弧划分首答不合规，纠正性重问后合规（重做）' },
  'affair:arcs-uniform': { tier: 'record', what: '弧划分呈等距格点（格式合规、切点可疑）' },
  'affair:arcs-fallback': { tier: 'record', what: '弧划分不合规，回落接缝判据路径' },
  'affair:arcs-threw': { tier: 'record', what: '弧划分调用抛错，回落接缝路径' },
  'affair:conclusions-parse': { tier: 'record', what: '收口选点解析失败（用强制断开兜底）' },
  'affair:conclusions-threw': { tier: 'record', what: '收口选点调用抛错，回落接缝路径' },
  'affair:fallback-old-path': { tier: 'record', what: 'affair 路径未接管，回落旧单次 prompt' },
  'affair:fallback-old-path-chunked': { tier: 'record', what: 'affair 路径未接管，回落旧逐块 prompt' },
  'affair:hdl-fallback': { tier: 'record', what: '质量指标：短名回退成「事务N」= 该条摘要未收拢（看趋势用，不占报警位）' },
  'l2-fallback-deterministic': { tier: 'record', what: '4B 路径未接管，用确定性兜底摘要（计划内 fail-open）' },
  'l2-write-skipped': { tier: 'record', what: 'L2 落库按计划跳过' },
  'l2-affair-skipped': { tier: 'record', what: 'affair 落库按计划跳过' },
  'l2-tool-leak': { tier: 'record', what: '质量指标：OODA 项含工具/命令过程叙述，已就地清洗（看趋势用，不占报警位）' },
  // 影子样本（2026-10-15 质量审计 Step 2）：new-facts 门命中时**额外**记一条，含被判新的样本与正文片段；
  // 标定 l2MaxNewFacts 用。行为不变（该轮仍走确定性兜底），故 record（不占报警位）。
  'l2-newfacts-shadow': { tier: 'record', what: '质量指标：new-facts 门命中的样本留痕（标定 l2MaxNewFacts 用，不占报警位）' },
  // 末级兜底（2026-10-15 告警处理）：facts 与 points 都空时改用材料里的散文行 ⇒ 该轮从「无 L2」变成「粗 L2」。
  // 质量显然低于 4B/确定性兜底，属于「宁粗勿缺」的取舍 ⇒ record + 可计数（看趋势决定要不要收紧）。
  'l2-fallback-prose': { tier: 'record', what: '质量指标：末级兜底（材料散文行）顶替缺失的 L2，看趋势用' },
  // ── 分层水位线（§28.16）：只记**档位跃迁**，不按采样记 ──
  'water:band-green': { tier: 'record', what: '某层越过触发水位、尚未折（可以折还没折的在途态，只记录不显示）' },
  'water:band-recovered': { tier: 'record', what: '某层从橙/红落回蓝灰或灰绿（恢复正常，留痕）' },
  'gst-pass-through': { tier: 'record', what: 'phase 守卫回退（计划内）' },
  'gst-orchestration': { tier: 'record', what: 'phase 编排降级（计划内）' },
  // 批折叠预检拒绝（2026-10-17 裁定）：validateFoldRegion 是**提交前**自检，拒绝时一行都没写
  // ⇒ 紧接着回退逐 op（逐块再校验、只落地合法块）⇒ 状态不变，属自动处理。
  // 契约见 DESIGN-AFFAIR-LAYER §28.25「自动处理的不亮灯」；红档只留真追加失败
  // （fold-append / fold-batch-append：那才是 ctx 与库分叉）。
  'fold-batch-validation': { tier: 'record', what: '批折叠预检不过，自动回退逐 op（无状态变化；看趋势用）' },
  'regen4b:rewritten': { tier: 'record', what: '离线回填：该轮已重算并重写' },
  'regen4b:dry-run-ok': { tier: 'record', what: '离线回填：试算通过未写库' },
  'regen4b:skipped-folded': { tier: 'record', what: '离线回填：轮已折叠/滑出，按纪律不重算' },
  'regen4b:kept-old-worse': { tier: 'record', what: '离线回填：新不如旧，保留原行（计划内保守）' },
  'regen4b:pipeline-no-output': { tier: 'record', what: '离线回填：无产出，保留原行（计划内保守）' },

  // ── orange：还能跑，但有需要人干预的异常 ──
  'l2-degenerate': { tier: 'orange', what: '产物是残片/空话被质量门拒收 ⇒ 该轮没有可用 L2，需要人看/重跑' },
  'affair:no-affairs': { tier: 'orange', what: 'affair 路径未产出任何 affair ⇒ 该轮 L2 缺失' },
  'affair-assemble:gen-parse': { tier: 'orange', what: '成文解析失败且重试耗尽 ⇒ 该条不落库' },
  // 结果口径（2026-10-18）：只有 **structural 终态**（ctx 接不下这份材料，同形重试必撞）
  // 导致该条 affair 真丢时才亮橙；超时/中止/端点暂停这类「过程」走 gen-threw-attempt / gen-starved（record）。
  'affair-assemble:gen-threw': { tier: 'orange', what: '成文调用结构性终态抛错（如 ctx 超限）⇒ 该条不落库' },
  'affair-assemble:empty-material': { tier: 'orange', what: '材料为空，无法成文 ⇒ 该轮 L2 缺失' },
  'reality-embed': { tier: 'orange', what: 'reality 向量化不可用 ⇒ 召回退化' },
  'regen4b:pipeline-threw': { tier: 'orange', what: '离线回填：重算抛错，保留原行（需要人看）' },
  'regen4b:session-unrestorable': { tier: 'orange', what: '离线回填：会话日志无法恢复，整会话跳过' },
  'l2-local-llm-paused': { tier: 'orange', what: '本地 LLM 代理被外部暂停（proxy_paused 503）⇒ 该轮 4B 路径整段不可用，需要人看/恢复后补算' },
  'water:band-orange': { tier: 'orange', what: '某层越过最高应折水位 M 仍没折（该折没折）⇒ 链路还在跑，但需要人看' },

  // ── red：必须停下来 ──
  'l2-write-failed': { tier: 'red', what: 'L2 落库失败 ⇒ 库与产物不一致，继续跑会固化错误状态' },
  'l2-affair-write-failed': { tier: 'red', what: 'affair 落库失败 ⇒ 同上' },
  'l2-fold-append': { tier: 'red', what: 'L2 折叠追加失败 ⇒ ctx 与库分叉' },
  'water:band-red': { tier: 'red', what: '某层堆到两倍最高应折水位（2M）⇒ 必须停下来看' },
  'fold-append': { tier: 'red', what: '折叠追加失败 ⇒ ctx 与库分叉' },
  'fold-batch-append': { tier: 'red', what: '批量折叠追加失败 ⇒ ctx 与库分叉' },
  'degrade-ledger-write-failed': { tier: 'red', what: '账本自身写库失败（记录能力受损）' },
  'degrade-ledger-overflow': { tier: 'red', what: '账本缓冲溢出（有降级记录丢失）' },
};

/** 前缀兜底：显式表里没有的新 code 不能静默 */
const PREFIX_RULES = [
  { prefix: 'regen4b:', tier: 'record' },
  { prefix: 'affair-assemble:', tier: 'record' },
  { prefix: 'affair:', tier: 'record' },
  { prefix: 'gst-', tier: 'record' },
  { prefix: 'l2-fallback', tier: 'record' },
  { prefix: 'l2-write-failed', tier: 'red' },
  { prefix: 'l2-affair-write-failed', tier: 'red' },
  { prefix: 'fold', tier: 'red' },
  { prefix: 'degrade-ledger-', tier: 'red' },
  { prefix: 'l2-', tier: 'orange' },
];

/** 归一：旧四级 / 未知值 → 三档 */
export function normalizeTier(level) {
  const s = String(level ?? '').trim().toLowerCase();
  if (ALARM_TIERS.includes(s)) return s;
  if (LEGACY_LEVEL_MAP[s]) return LEGACY_LEVEL_MAP[s];
  return 'orange';   // 未知：既不是计划内也不是确定可停 ⇒ 按「要人看」处理
}

/**
 * code → { tier, what, known }（纯函数）。未知 code ⇒ orange 且 known=false（报告里单列）。
 */
/**
 * 按 **reason** 细化（2026-10-13）：同一 code 的档位可因「为什么」而不同。
 * 例：l2-degenerate 的 reason 是 new-facts:N ⇒ 本轮确实没有新事实，属**计划内不落库**（record）；
 *     是 substance:0/其它 ⇒ 产物是残片（orange）。
 */
export function refineByReason(code, reason) {
  const c = String(code ?? '');
  const rs = String(reason ?? '');
  if (c === 'l2-degenerate' && /new-facts:\d+/.test(rs) && !/substance:0/.test(rs)) {
    return { tier: 'record', what: '本轮没有新事实（防回声门）⇒ 计划内不落库', known: true };
  }
  // 2026-10-19 告警复盘：一次外部暂停会让 affair 路径整体无产出。暂停本身已由
  // l2-local-llm-paused 亮橙，这里只记「结果缺失」的因果尾行；再亮橙等于一次事件亮两条。
  if (c === 'affair:no-affairs' && /根因=端点停摆/.test(rs)) {
    return { tier: 'record', what: '本轮 L2 缺失由端点暂停/停摆导致（暂停本身另记 l2-local-llm-paused 橙行）', known: true };
  }
  // 2026-10-20 复盘：暂停期间确定性兜底也拿不到材料，l2-degenerate 只是同一事件的第三行。
  // 只认「端点熔断/停摆」这一种原因；材料为空、质量门拒收等仍保持橙档。
  if (c === 'l2-degenerate' && /(endpoint-starved|starved-skip|本地端点[^。；]*熔断)/.test(rs)) {
    return { tier: 'record', what: '本轮 L2 缺失由端点暂停/停摆导致（暂停本身另记 l2-local-llm-paused 橙行）', known: true };
  }
  return null;
}

/**
 * code(+reason) → { tier, what, known }（纯函数）。未知 code ⇒ orange 且 known=false（报告里单列）。
 * @param {string} code
 * @param {string} [reason] 账本行的原因串（用于按「为什么」细化档位）
 */
export function severityOfCode(code, reason) {
  const c = String(code ?? 'unknown');
  const byReason = refineByReason(c, reason);
  if (byReason) return { tier: byReason.tier, level: byReason.tier, what: byReason.what, known: true };
  const hit = ALARM_RULES[c];
  if (hit) return { tier: hit.tier, level: hit.tier, what: hit.what, known: true };
  for (const p of PREFIX_RULES) if (c.startsWith(p.prefix)) return { tier: p.tier, level: p.tier, what: '（未登记的新 code，按前缀兜底）', known: false };
  return { tier: 'orange', level: 'orange', what: '（未登记的新 code）', known: false };
}

/** 档位序（0=record 1=orange 2=red）；未知按 orange */
export function severityRank(level) {
  const i = ALARM_TIERS.indexOf(normalizeTier(level));
  return i < 0 ? 1 : i;
}

/** **是否显示**（用户原则：计划内只记录不显示） */
export function isAlarm(code, reason) { return severityOfCode(code, reason).tier !== 'record'; }

// 这两类「结果」行的档位在 2026-10-19/20 被按 reason 收窄。旧进程写入的行
// severity 仍是 orange；报表与热点按修正后的 reason 重算，避免不重启就一直亮着。
// 只覆盖「reason 已判定为 record」的情况，不改写数据库历史行。
const REASON_CORRECTED_CODES = new Set(['affair:no-affairs', 'l2-degenerate']);

function tierOfRow(row) {
  const code = String(row?.code ?? 'unknown');
  const byRule = severityOfCode(code, row?.reason);
  if (row?.severity) {
    if (REASON_CORRECTED_CODES.has(code) && byRule.tier === 'record') return 'record';
    return normalizeTier(row.severity);
  }
  return byRule.tier;
}

/**
 * 汇总（纯函数，吃账本行；行里 severity 为旧值/NULL 时按 code 现算）。
 *
 * byCode 每项：tier = 窗口内**最坏档**，tierNow = **时间最新那一行**的档（回答「现在还需不需要人看」），
 * n = 该 code 达到最坏档的**发生次数**（含 repeat_count 权重），nAll = 该 code 的发生次数合计；
 * rowsAll = 折叠后的物理行数。时间用 COALESCE(last_at, at)（重复行 last_at 前移）。
 * @typedef {{code:string, tier:string, level:string, tierNow:string, what:string,
 *   n:number, nAll:number, rowsAll:number, counts:Record<string, number>,
 *   firstAt:(number|null), lastAt:(number|null), lastAtAll:(number|null)}} AlarmCodeSummary
 */

/**
 * 汇总（纯函数，吃账本行；行里 severity 为旧值/NULL 时按 code 现算）。
 * @param {Array<object>} rows 账本行
 * @param {{sinceAt?:number|null}} [opts] 窗口起点：折叠行的 repeat_count 若跨窗口，则窗口内至少算 1 次（避免把历史次数算进 15min 报警窗）
 * @returns {{byTier:Record<string, number>, byLevel:Record<string, number>,
 *   byCode:AlarmCodeSummary[], unknown:string[], total:number, totalRows:number, totalOccurrences:number}}
 */
export function summarizeAlarms(rows, { sinceAt = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const since = Number.isFinite(Number(sinceAt)) && Number(sinceAt) > 0 ? Number(sinceAt) : null;
  const byTier = { record: 0, orange: 0, red: 0 };
  const byCode = new Map();
  const unknown = new Set();
  let totalOccurrences = 0;
  for (const r of list) {
    const code = String(r?.code ?? 'unknown');
    const byRule = severityOfCode(code, r?.reason);
    const tier = tierOfRow(r);
    const storedWeight = Number.isInteger(r?.repeat_count) && r.repeat_count > 0 ? r.repeat_count : 1;
    // 折叠行可能横跨窗口：首次 at 在窗口外、last_at 在窗口内 ⇒ 只保证「窗口内至少 1 次」，
    // 不把窗口外的历史次数算进当前报警窗（否则 15min minCount 会被 2h 前的重复撑爆）。
    const firstAt = Number(r?.at);
    const weight = since !== null && Number.isFinite(firstAt) && firstAt < since ? 1 : storedWeight;
    totalOccurrences += weight;
    if (!byRule.known) unknown.add(code);
    byTier[tier] = (byTier[tier] ?? 0) + weight;
    let cur = byCode.get(code);
    if (!cur) {
      cur = { code, tier, level: tier, tierNow: tier, what: byRule.what, n: 0, nAll: 0, rowsAll: 0,
        counts: { record: 0, orange: 0, red: 0 }, firstAt: null, lastAt: null, lastAtAll: null };
      byCode.set(code, cur);
    }
    cur.nAll += weight;
    cur.rowsAll += 1;
    cur.counts[tier] = (cur.counts[tier] ?? 0) + weight;
    // **2026-10-15 修正**：code 档位 = 窗口内**最坏档**。
    // 旧实现用 `?? {...tier}` 只取「第一行」（窗口按时间升序 ⇒ 最老那行）的档：
    //   ① 假橙 —— 老的一条橙行会把整个 code 在长窗口里点亮（如 l2-degenerate new-facts 行本属 record）；
    //   ② 漏报 —— 首行是 record、后面出现橙行时，橙行被整段隐藏。
    if (severityRank(tier) > severityRank(cur.tier)) { cur.tier = tier; cur.level = tier; cur.what = byRule.what; }
    const at = Number(r?.at);
    const lastAt = Number.isFinite(r?.last_at) ? Number(r.last_at) : at;
    if (Number.isFinite(at)) {
      if (cur.firstAt === null || at < cur.firstAt) cur.firstAt = at;
      if (Number.isFinite(lastAt) && (cur.lastAt === null || lastAt > cur.lastAt)) cur.lastAt = lastAt;
      // tierNow = **时间最新那一行**的档 ⇒ 回答「现在还需不需要人看」
      if (Number.isFinite(lastAt) && (cur.lastAtAll === null || lastAt >= cur.lastAtAll)) { cur.lastAtAll = lastAt; cur.tierNow = tier; }
    }
  }
  for (const cur of byCode.values()) cur.n = cur.counts[cur.tier] ?? 0;   // n = 该 code 达到「最坏档」的发生次数（不是折叠后的行数）
  const codes = [...byCode.values()].sort((a, b) => severityRank(b.tier) - severityRank(a.tier) || b.n - a.n);
  return { byTier, byLevel: byTier, byCode: codes, unknown: [...unknown], total: list.length, totalRows: list.length, totalOccurrences };
}

/**
 * 热点：orange 及以上按 (session, turn) 聚 —— 「哪一轮真的需要人看」。
 * @param {Array<object>} rows
 * @param {{minLevel?:string, limit?:number, sinceAt?:number|null}} [opts]
 */
export function alarmHotspots(rows, { minLevel = 'orange', limit = 20, sinceAt = null } = {}) {
  const min = severityRank(minLevel);
  const since = Number.isFinite(Number(sinceAt)) && Number(sinceAt) > 0 ? Number(sinceAt) : null;
  const map = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const code = String(r?.code ?? 'unknown');
    const tier = tierOfRow(r);
    if (severityRank(tier) < min) continue;
    const key = String(r?.session_id ?? '?') + '#' + String(r?.turn ?? '?');
    const cur = map.get(key) ?? { sessionId: r?.session_id ?? null, turn: r?.turn ?? null, n: 0, worst: 'record', codes: new Set() };
    const storedWeight = Number.isInteger(r?.repeat_count) && r.repeat_count > 0 ? r.repeat_count : 1;
    const firstAt = Number(r?.at);
    cur.n += since !== null && Number.isFinite(firstAt) && firstAt < since ? 1 : storedWeight;
    cur.codes.add(code);
    if (severityRank(tier) > severityRank(cur.worst)) cur.worst = tier;
    map.set(key, cur);
  }
  return [...map.values()].map((x) => ({ ...x, codes: [...x.codes] }))
    .sort((a, b) => severityRank(b.worst) - severityRank(a.worst) || b.n - a.n)
    .slice(0, Math.max(1, limit));
}
