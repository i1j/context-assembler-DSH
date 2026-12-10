/**
 * lib/l2-run.js — L2「轮摘要」编排层（2026-10-08）。
 *
 * 两步（都在 agent/pre-step，纯同步、零等待；4B 在后台队列结算）：
 *   ① scheduleTurnSummaries：已滑出的「工具往返已折尽」的旧 turn → 入队 4B 生成轮摘要 → 写 turnCache；
 *      4B 失败/解析失败/截断 → **确定性兜底**（status='deterministic'，保证前缀不因单轮永久卡死）。
 *   ② applyL2：planTurnFold 判定 eligible 前缀 → 一次 surface replace 遮蔽；带经济门槛（minSavingTokens）。
 *
 * 触发口径（用户 2026-10-08 裁定）：eligible 材料 token ≥ ratio × foldWatermarkTokens；
 * 不设 total ctx 安全线（宿主 compaction-basic 0.8 兜底）。
 *
 * 纪律：整体 fail-open（任何异常只落 stats.error，不阻塞 pre-step）；默认 l2Enabled=false ⇒ 零行为变化。
 */
import { estimateFoldTextTokens, estimateTextTokens } from './token-estimate.js';
import { planSummaryChunks } from './summary-layers.js';
import { groupKeyOf, opKeyOf } from './group-summary.js';
import { blockSeqsOf } from './op-view.js';
import {
  buildSurfaceTurns,
  buildTurnSummaryPrompt,
  defaultTurnGate,
  deterministicTurnSummary,
  executeTurnFold,
  materialHashOf,
  turnResidualText,
  parseTurnSummary,
  planTurnFold,
  renderTurnBlockFromRecord,
  renderTurnFoldMessage,
  renderTurnSummary,
  turnFactCoverage,
  turnMaterialText,
  userDirectivesOf,
  assistantAnswerOf,
} from './turn-summary.js';
import { affairToLegacyParsed, buildTurnAffairsPrompt, DETERMINISTIC_AFFAIR_FORMAT, exampleEchoOf, FCT_FORMAT_V3, parseFctOoda } from './fct-affair.js';
import { jsonParseErrorOf } from './json-repair.js';
import { qualityMetricsOf, sanitizeAffairToolLeak } from './affair-quality.js';
import { summarizeOperation4B } from './op-summarize.js';
import { makeTurnAffairRunner } from './l2-affair-run.js';
import { degrade } from './degrade.js';
import { createLlmBreaker } from './llm-endpoint.js';
import { genErrorKind, endpointStarvedError } from './gen-error.js';
import { l2OutcomeOf, n1ObsOf } from './l2-gate.js';

// ── affair 成文端点熔断器（2026-10-18 告警 `affair-assemble:gen-threw`）──────────────
// 现场：外部 `POST /proxy/pause` + `/proxy/cancel-all` 后，成文调用等满 66.2s 墙钟才 abort，
// 重试又拿 503 `proxy_paused`，4 个 turn 各烧一轮、各亮一条橙行。llm-endpoint.js 的
// `createLlmBreaker` 早在 2026-10-16 就写好了，但**一直没接线**（全仓只有测试引用）——
// 这里把它接到 affair 路径的唯一发车点。口径：
//   · 连续 2 次 transient abort（阈值 2）⇒ 开断 120s；
//   · 明确 `proxy_paused` ⇒ 立即开断（不必等阈值，重试只会拿 503）；
//   · 开断期间抛 `endpoint-starved`（**不发车**，affair-assemble 不计 attempt）；
//   · 每次成功 noteSuccess 清零，避免陈旧失败长期压住端点。
const affairBreaker = createLlmBreaker({ threshold: 2, cooldownMs: 120000 });

/** 仅供单测/排障：重置 affair 端点熔断器（生产不调用）。 */
export function resetAffairBreaker() { affairBreaker.reset(); }

/** 默认值（Config schema 同源；此处只作兜底，便于单测直接调用） */
export const L2_DEFAULTS = {
  l2KeepLastTurns: 1,
  l2KeepTokens: 0,
  l2MaterialWatermarkRatio: 1,
  l2MaterialWatermarkTokens: 0,
  l2MinSavingTokens: 512,
  l2DryRun: true,
  l2SummaryMode: '4b',
  l2FactCoverageMin: 0,
  l2MaxNewFacts: 0,
  turnSummaryMaxInputTokens: 12000,
  turnSummaryUrl: 'http://127.0.0.1:11435',
  turnSummaryModel: 'qwen3:4b-instruct-2507-q4_K_M',
  turnSummaryTimeoutMs: 30000,
  turnSummaryNumPredict: 1600,
  // 主判据 = 进度（后续 op/turn/ctx 节点数），见 isPendingAbandoned；时长为**兜底**（0=关闭兜底）。
  turnSummaryPendingRetryMs: 1800000,
  turnSummaryPendingRetryOps: 2,
  // 失败重试预算（2026-10-12）：L2 原无上限 ⇒ 每步重投。默认 2 次尝试 + 30s 冷却，超出即终态。
  turnSummaryMaxAttempts: 2,   // 「不行就试一次」：初次 + 1 次重试
  turnSummaryRetryDelayMs: 30000,
};

const numOr = (v, d) => (Number.isFinite(v) ? v : d);

/**
 * 把「一大块整文」按段落边界切成多个不超过 budgetTokens 的 unit（供 planSummaryChunks 装箱）。
 * 为什么需要：phase 缺失时材料是整块残差，若原样作为一个 unit，一旦超预算就 chunks.length===1
 * ⇒ 生成侧退化成「本轮不生成」（线上实测 session-1a65a6a0 turn 2：18.6k 整块 ⇒ skippedLarge 死锁）。
 * 段落 = 两个换行（buildTurnMaterial 的节点分隔符）；单段落本身超预算时按字符硬切。
 */
export function splitTextForChunks(text, budgetTokens) {
  const budget = Number.isInteger(budgetTokens) && budgetTokens > 0 ? budgetTokens : L2_DEFAULTS.turnSummaryMaxInputTokens;
  const s = String(text ?? '');
  if (s === '') return [];
  const paras = s.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p !== "");
  const out = [];
  let cur = '';
  const flush = () => { if (cur !== '') { out.push(cur); cur = ''; } };
  for (const p of paras) {
    if (estimateTextTokens(p.length) > budget) {
      flush();
      const charsPerChunk = Math.max(256, Math.floor(budget * 4));
      for (let i = 0; i < p.length; i += charsPerChunk) out.push(p.slice(i, i + charsPerChunk));
      continue;
    }
    const cand = cur === '' ? p : cur + "\n\n" + p;
    if (estimateTextTokens(cand.length) > budget) { flush(); cur = p; } else { cur = cand; }
  }
  flush();
  return out.length > 0 ? out : [s];
}

/**
 * 会话「进度戳」——用来判断 pending 是在飞还是已被丢弃（2026-10-11 用户裁定：**不该靠时长**，
 * 该看会话有没有真的往前走）。
 * 三个互相独立的量：当前轮号、已闭合 op 数、表层节点数（ctx 形状）。
 */
export function progressStampOf(state, turns) {
  const ops = Array.isArray(state?.operations) ? state.operations.filter((o) => o?.closed === true).length : -1;
  return {
    turn: Number.isInteger(state?.turn) ? state.turn : -1,
    ops,
    nodes: Array.isArray(turns) ? turns.length : -1,
  };
}

/**
 * pending 是否「已被放弃」（孤儿任务）——2026-10-11。
 *
 * 背景：入队后未结算的轮会永久停在 pending —— `prev.status === 'pending' && 同 materialHash`
 * 被 scheduleTurnSummaries 短路跳过（防重复入队的本意），任务若因**进程重启/队列丢弃/4B 超时**丢了
 * 就再没人结算；而折叠侧「连续就绪前缀」是遇第一个未就绪即截断 ⇒ 一个孤儿就能把该会话的 L2 折叠永久钉死。
 *
 * 判据（优先进度，而非墙钟）：
 *   - 自入队以来 **会话又翻过 ≥1 轮**、或 **又闭合 ≥opDelta 个 op**、或 **表层又多出 ≥nodeDelta 个节点**
 *     ⇒ 说明「时间真的在走、会话在推进」，而这条 pending 还没结算 ⇒ 判定被丢弃，可以重投。
 *   - 三者都不动（会话静止）⇒ 不重投：既没证据、也没必要（没有新内容就没有新的折叠需求）。
 *   - ttlMs 仅作**兜底**（默认 30 分钟；0=关闭）：覆盖「会话推进方式未落入上述三量」的极端情况。
 *   - 无进度戳（迁移前的老条目）⇒ 保守当孤儿。
 *
 * @param {{status?:string, progressAt?:{turn:number,ops:number,nodes:number}, updatedAt?:number}} entry
 * @param {{turn:number,ops:number,nodes:number}} stamp 本次 pre-step 的进度戳
 * @param {{turnDelta?:number,opDelta?:number,nodeDelta?:number,ttlMs?:number}} [opts]
 */
export function isPendingAbandoned(entry, stamp, opts = {}) {
  if (!entry || entry.status !== 'pending') return false;
  const at = entry.progressAt;
  if (!at || typeof at !== 'object') return true;
  const d = (a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) ? Number(a) - Number(b) : -Infinity);
  const turnDelta = Number.isFinite(Number(opts.turnDelta)) ? Number(opts.turnDelta) : 1;
  const opDelta = Number.isFinite(Number(opts.opDelta)) ? Number(opts.opDelta) : 2;
  const nodeDelta = Number.isFinite(Number(opts.nodeDelta)) ? Number(opts.nodeDelta) : 4;
  if (turnDelta > 0 && d(stamp?.turn, at.turn) >= turnDelta) return true;
  if (opDelta > 0 && d(stamp?.ops, at.ops) >= opDelta) return true;
  if (nodeDelta > 0 && d(stamp?.nodes, at.nodes) >= nodeDelta) return true;
  const ttl = Number(opts.ttlMs);
  if (Number.isFinite(ttl) && ttl > 0) {
    const t = Number(entry.updatedAt);
    if (!Number.isFinite(t) || Date.now() - t >= ttl) return true;
  }
  return false;
}

function msgOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 生成即落库（CA 契约）：把该 turn 的 affairs[] 写 turn_stream 的 Elm='affair' 行；fail-open 返回 0。 */
function writeTurnAffairs(turnDb, { sessionId, turn, affairs, materialHash = null, directives = null, turnTo = null, userText = '', assistantText = '', format = null, path = null, model = null, doneReason = null, materialChars = null, cutter = null, quality = null }) {
  try {
    if (!turnDb || typeof turnDb.write !== 'function') return 0;
    const list = Array.isArray(affairs) ? affairs : [];
    if (list.length === 0) return 0;
    return turnDb.write({
      sessionId, turn, affairs: list, materialHash, directives, turnTo, userText, assistantText,
      ...(format ? { format } : {}),
      ...(path ? { path } : {}),
      ...(model ? { model } : {}),
      ...(doneReason ? { doneReason } : {}),
      ...(Number.isFinite(materialChars) ? { materialChars } : {}),
      ...(cutter ? { cutter } : {}),
      // 前向质量埋点（2026-10-15 质量审计 Step 1）：只对 4B done 产物透传；兜底路径不带。
      ...(quality && typeof quality === 'object' ? { quality } : {}),
      // 丢弃点上报：空 OODA 的 affair 落不了库，必须入账，不能 continue 了事。
      onSkip: (index, hdl) => degrade('l2-write-skipped', 'affair 无有效 OODA 内容，未落库：index=' + String(index) + ' hdl=' + String(hdl).slice(0, 40),
        { sessionId, turn, materialHash }),
    }) || 0;
  } catch (error) {
    // 落库失败原先完全静默（catch { return 0 }）⇒ 违反「不允许静默降级」（2026-10-13）
    degrade('l2-write-failed', 'affair 行未落库（写入抛错，已忽略）：' + String(error?.message ?? error).slice(0, 200),
      { sessionId, turn, materialHash });
    return 0;
  }
}

/**
 * 来源归因（2026-10-15 质量审计 P0）：三种产物原先都写 v3、无来源字段，审计只能靠内容签名猜。
 *   path='affair'        4B affair 路径（弧划分 + 逐条成文）
 *   path='old-path'      affair 路径未接管，回落旧 prompt（含逐块）
 *   path='llm'           未走 affair 路径的普通 4B 单次调用（affairOn=false）
 *   path='deterministic' 确定性兜底（非 4B 产物，format=v1-deterministic）
 */
export function affairPathOf(result) {
  const src = String(result?.source ?? '');
  if (src === 'affair') return 'affair';
  if (src.startsWith('affair-fallback')) return 'old-path';
  return 'llm';
}
function modelOf(config) {
  const m = String(config?.turnSummaryModel ?? '').trim();
  return m === '' ? null : m;
}
/** 确定性兜底的落库来源块（model/material_chars 也从调用点带上，便于按行归因）。 */
function deterministicProv(why, config, material) {
  return {
    format: DETERMINISTIC_AFFAIR_FORMAT, path: 'deterministic', model: modelOf(config),
    doneReason: String(why ?? '') || null, materialChars: String(material ?? '').length,
  };
}

/**
 * 轮摘要正文（渲染契约 v1）：**同一份落库记录 ⇒ 同一段文本**。
 * 生成路径与回填路径都走这里，保证「生成时写进上下文的」与「重启后从库里重建的」逐字节一致。
 */
function turnBlockOf(entry, directives, affairs) {
  const userText = Array.isArray(directives) ? directives.join('\n\n') : '';
  return renderTurnBlockFromRecord({
    turn: entry?.turnFrom,
    turnTo: Number.isInteger(entry?.turnTo) ? entry.turnTo : entry?.turnFrom,
    directives: Array.isArray(directives) ? directives : [],
    userText,
    assistantText: assistantAnswerOf(entry),
    affairs: Array.isArray(affairs) ? affairs : [],
  });
}

/**
 * 落库质量门（2026-10-11）：OODA 四段实质内容合计 **< 16 字符** ⇒ 判定为「残片」，不落库、不折叠。
 *
 * 阈值怎么定的（实测，不是拍的）：
 *   - 残片类（要拦的）：`决策与方案: {` = **1 字符**；全库 117 行 <80 字符里，这一类是真正的解析残片。
 *   - 合法短轮（不能误伤）：实测下限约 **50–70 字符**（如「已取消定时触发，并把这条规则固化下来；Windows 桌面侧也已同步。」），
 *     单句助手回复轮约 16–20 字符（如「端口已改到 3000，测试通过。」）。
 * 若按「<80 字符」一刀切，会把合法短轮也挡在门外 ⇒ 该轮永远不折叠，恰好把 deterministic 兜底当初要治的
 * 「前缀被单轮卡死」重新引回来。故取 **16**：完全覆盖已观测到的残片类，同时不碰合法短轮。
 */
export const MIN_AFFAIR_SUBSTANCE_CHARS = 16;

/** OODA 四段实质字符数合计（空段/空白不计）。 */
export function affairSubstance(affairs) {
  let n = 0;
  for (const a of Array.isArray(affairs) ? affairs : []) {
    const ooda = a?.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    for (const key of Object.keys(ooda)) {
      const list = Array.isArray(ooda[key]) ? ooda[key] : [];
      for (const v of list) n += String(v ?? '').trim().length;
    }
  }
  return n;
}

/**
 * 结算一条轮摘要生成结果（成功 → done；失败/截断/解析失败/覆盖不达标 → 确定性兜底 done）。
 * 兜底也标 done：否则单轮失败会永久切断 eligible 前缀（fail-open 底线）。
 * @param {{sessionId:string, entry:object, material:string, hash:string, config?:object, cache:object,
 *   ok:boolean, result?:object|null, reason?:string|null, turnDb?:object|null}} a
 * @returns {{status:string}}
 */
export function finalizeTurnSummary({ sessionId, entry, material, hash, config = {}, cache, ok, result, reason, turnDb = null }) {
  // 重试预算（2026-10-12 用户裁定）：L2 原先**没有次数上限** —— 材料 hash 不变且状态 failed
  // ⇒ 每步重投（反复烧 4B，且账本长期显示 failed = UI 上的橙色假告警）。现在记 attempts + 冷却。
  const attemptedPrev = cache.get(sessionId, entry.turnFrom);
  const nextAttempts = (Number.isInteger(attemptedPrev?.attempts) ? attemptedPrev.attempts : 0) + 1;
  const retryDelayMs = numOr(config.turnSummaryRetryDelayMs, L2_DEFAULTS.turnSummaryRetryDelayMs);
  const failToDeterministic = (why) => {
    const parsed = deterministicTurnSummary(entry, material);
    // 兜底产物自己也是残片 ⇒ 不写库、不折叠：保留原文，只记状态（fail-open，绝不落脏数据）。
    if (affairSubstance(parsed?.affairs) < MIN_AFFAIR_SUBSTANCE_CHARS) {
      const r = 'degenerate:' + String(why);
      // 降级入账（2026-10-13 用户裁定：不允许静默丢弃/降级）——不落库不等于不留痕
      // 判据（diagnostic；2026-10-15 告警处理）：只记 substance=0 无法判断「材料本身空」还是「判据太窄」，
      // 这里把材料行数/事实行/散文行/助手节点数一并落账（有界，MAX_DETAIL 2000）。
      degrade('l2-degenerate', '兜底产物也是残片 ⇒ 不落库、不折叠：' + String(why),
        { sessionId, turn: entry.turnFrom, materialHash: hash, detail: {
          substance: affairSubstance(parsed?.affairs), tier: parsed?.fallbackTier ?? null,
          diag: parsed?.fallbackDiag ?? null, materialChars: String(material ?? '').length,
          firstLine: String(String(material ?? '').split('\n')[0] ?? '').slice(0, 120) } });
      cache.set(sessionId, entry.turnFrom, {
        status: 'failed', materialHash: hash, materialTokens: entry.tokens, reason: r,
        attempts: nextAttempts, retryAt: Date.now() + retryDelayMs,
      });
      return { status: 'failed', reason: r, attempts: nextAttempts };
    }
    const directives = Array.isArray(parsed?.directives) ? parsed.directives : userDirectivesOf(entry);
    const rendered = turnBlockOf(entry, directives, parsed?.affairs);
    degrade('l2-fallback-deterministic', '4B 路径未产出 ⇒ 走确定性兜底：' + String(why),
      { sessionId, turn: entry.turnFrom, materialHash: hash });
    if (parsed?.fallbackTier === 'prose') {
      degrade('l2-fallback-prose', '两路皆空（无事实行、无未折叠助手节点）⇒ 末级兜底搬材料散文行：' + String(parsed?.fallbackDiag?.proseLines ?? '?') + ' 行取 ' + String(parsed?.facts?.length ?? 0) + ' 条',
        { sessionId, turn: entry.turnFrom, materialHash: hash, detail: parsed?.fallbackDiag ?? null });
    }
    // 来源可归因（2026-10-15）：末级兜底在 done_reason 上打标 ⇒ 审计脚本不必 join 账本就能数出「粗兜底」占比。
    // prov 同时进缓存：折库路径要**重发**这批 affairs（见 applyL2 的 fold 段），不带 prov 就会写出「冒充 v3」的行。
    const prov = deterministicProv(parsed?.fallbackTier === 'prose' ? String(why) + ':prose-tier' : why, config, material);
    cache.set(sessionId, entry.turnFrom, {
      status: 'deterministic', parsed, rendered, affairs: parsed?.affairs ?? null, materialHash: hash,
      materialTokens: entry.tokens, framedTokens: estimateFoldTextTokens(rendered),
      source: 'deterministic', reason: why, directives, prov,
    });
    writeSettled(parsed, hash, directives, prov);
    return { status: 'deterministic', reason: why };
  };
  const writeSettled = (parsed, hash2, directives, prov = {}) => {
    try {
      writeTurnAffairs(turnDb, {
        sessionId, turn: entry.turnFrom, affairs: parsed?.affairs, materialHash: hash2,
        directives, turnTo: Number.isInteger(entry?.turnTo) ? entry.turnTo : entry.turnFrom,
        userText: Array.isArray(directives) ? directives.join('\n\n') : '',
        assistantText: assistantAnswerOf(entry), ...prov,
      });
    } catch { /* fail-open */ }
  };
  if (!ok) return failToDeterministic('run:' + String(reason ?? 'error'));
  const text = String(result?.text ?? '');
  // 分块结果（简易分块）：texts[] 非空时以它为解析源（text 只是拼接预览，可能为空串）。
  const chunkTexts = Array.isArray(result?.texts) && result.texts.length > 1 ? result.texts : null;
  if (text.trim() === '' && !chunkTexts) return failToDeterministic('empty');
  if (result?.truncated === true && config.summaryTruncationFails !== false) return failToDeterministic('truncated');
  // 示例回显门（2026-10-12）：4B 把 prompt 里的 few-shot 示例**逐字当答案**吐回来 —— 编造内容随轮摘要进模型上下文，
  // 是唯一会污染上下文的缺陷。实测：本会话 turn 21 命中 ratio=1.00；全库 723 条真实产物只有这 1 条命中（平均 0.0019）
  // ⇒ 两端夹逼、零误判。命中即走确定性兜底（丢弃 4B 内容，不落库、不折叠）。
  const echo = exampleEchoOf(text);
  if (echo.echoed) return failToDeterministic('example-echo:' + echo.ratio.toFixed(2) + ':' + echo.hits.slice(0, 2).join('/'));
  if (chunkTexts) {
    for (const tx of chunkTexts) {
      const e = exampleEchoOf(tx);
      if (e.echoed) return failToDeterministic('example-echo:' + e.ratio.toFixed(2) + ':chunk');
    }
  }
  // 分块（简易分块，2026-10-10）：逐块解析后按 hdl 合并；同 hdl 的 OODA 四段做并集去重。
  let affairsRes = null;
  if (chunkTexts) {
    const merged = [];
    const seen = new Map();
    const repairs = [];
    for (const tx of chunkTexts) {
      const r = parseFctOoda(tx, { loose: config.l2LooseParse === true });
      if (r && typeof r.repaired === 'string' && r.repaired !== '') repairs.push(r.repaired);
      for (const affair of (r && r.status === 'ok' && Array.isArray(r.affairs)) ? r.affairs : []) {
        const k = String(affair?.hdl ?? '');
        const prev = seen.get(k);
        if (!prev) { seen.set(k, affair); merged.push(affair); continue; }
        const ooda = { ...(prev.ooda ?? {}) };
        for (const key of Object.keys(ooda)) {
          const list = Array.isArray(ooda[key]) ? [...ooda[key]] : [];
          for (const v of (affair?.ooda?.[key] ?? [])) if (!list.includes(v)) list.push(v);
          ooda[key] = list;
        }
        prev.ooda = ooda;
      }
    }
    if (merged.length > 0) affairsRes = { status: 'ok', affairs: merged, repaired: repairs[0] ?? null };
  }
  if (!affairsRes) affairsRes = parseFctOoda(text, { loose: config.l2LooseParse === true });
  // 容错级别（2026-10-12）：落库可观测；截断抢救（2026-10-14）单独标注，便于统计「这条是抢救来的」
  const repaired = affairsRes?.repaired ?? (affairsRes?.salvaged ? 'salvaged:kept' + String(affairsRes.salvaged.kept) + ',drop' + String(affairsRes.salvaged.dropped) : null);
  if (!affairsRes || affairsRes.status !== 'ok' || !Array.isArray(affairsRes.affairs) || affairsRes.affairs.length === 0) {
    // 诊断（2026-10-12）：原先只写两个字 'parse'，把「解析器原话 / 形状原因 / 输出头尾」全丢了
    // （线上实测近 3h 87/87 条 L2 全是 fallback:parse ⇒ 4B 路径实际没在产出，却无从定位）。
    const parserMsg = (() => { try { return jsonParseErrorOf(text); } catch { return 'n/a'; } })();
    const flat = String(text ?? '').replace(/\s+/g, ' ');
    return failToDeterministic(
      'parse:' + String(affairsRes?.reason ?? 'unparsed')
      + ':' + String(parserMsg).slice(0, 120)
      + ' | head=' + flat.slice(0, 160)
      + ' | tail=' + flat.slice(-80),
    );
  }
  // 过程泄漏清洗（2026-10-15 质量审计 P0-2）：10-15 实测 18.6% 的 4B 产物把工具/命令过程写进 OODA
  // （「使用 grep 确认…执行 create 命令」）。就地删除「过程叙述」项；删后会成空条则整条保留（守卫见 affair-quality.js）。
  try {
    const q = sanitizeAffairToolLeak(affairsRes.affairs, { minSubstance: MIN_AFFAIR_SUBSTANCE_CHARS });
    if (q.dropped > 0 || q.keptFlagged > 0) {
      if (q.dropped > 0) affairsRes.affairs = q.affairs;
      degrade('l2-tool-leak', 'OODA 含工具/命令过程叙述：清洗 ' + q.dropped + ' 项'
        + (q.keptFlagged > 0 ? '，另有 ' + q.keptFlagged + ' 条清洗后会成空条、整条保留（' + q.flaggedItems + ' 项）' : ''),
        { sessionId, turn: entry.turnFrom, materialHash: hash });
    }
  } catch { /* fail-open：清洗失败不阻塞生成 */ }
  // 4B 可能回一个残片（实测 `{"affairs":[{"ooda":{"决策与方案":["{"]}}]}`）⇒ 同样走质量门，
  // 交给确定性兜底；兜底也残片则整体不落库（见 failToDeterministic）。
  const substance = affairSubstance(affairsRes.affairs);
  if (substance < MIN_AFFAIR_SUBSTANCE_CHARS) return failToDeterministic('fragment:' + substance);
  // 前向质量埋点（2026-10-15 质量审计 Step 1）：**只算不判**。材料从未落库，事后算复制率必须重建，
  // 而只有 18.4% 的行带 material_hash 可自校验；生成时顺手算完写下来，1-2 周即可积累真实分布，
  // 再据此走「分布 → 小样本标签 → 只开高精度尾部」的标定，不在此处设门。
  let quality = null;
  try { quality = qualityMetricsOf({ affairs: affairsRes.affairs, material }); } catch { quality = null; }
  const directives = userDirectivesOf(entry);
  const parsed = affairToLegacyParsed(affairsRes.affairs);
  parsed.affairs = affairsRes.affairs;
  const rendered = turnBlockOf(entry, directives, affairsRes.affairs);
  let cov = { coverage: 1, total: 0, missing: 0, evaluated: false, newFacts: 0, newSamples: [] };
  try { cov = turnFactCoverage([material], rendered, { minFacts: 2 }); } catch { /* fail-open */ }
  const minCoverage = numOr(config.l2FactCoverageMin, L2_DEFAULTS.l2FactCoverageMin);
  if (minCoverage > 0 && cov.evaluated && cov.coverage < minCoverage) return failToDeterministic('fact-coverage:' + cov.coverage.toFixed(2));
  const maxNewFacts = numOr(config.l2MaxNewFacts, L2_DEFAULTS.l2MaxNewFacts);
  // evaluated === false（材料里可核对事实 < minFacts=2）⇒ **不做幻觉判定**：没有基准就没有「新增」。
  // 实测（2026-10-15 20:30 重启后影子样本）：材料事实数 0、摘要写「code 1」，旧逻辑判 newFacts=1 ⇒ 整轮被丢。
  // 与覆盖率门同口径（那门本来就要求 cov.evaluated）。
  if (cov.evaluated === true && Number.isInteger(cov.newFacts) && cov.newFacts > maxNewFacts) {
    // 影子样本（2026-10-15 质量审计 Step 2）：门禁命中即把整轮 4B 产物丢掉，样本**从不落库**
    // ⇒ 事后只能看到「new-facts:N」这个计数，判不了「真幻觉 vs 合法改写」（实测同一 turn 最多重投 16 次，
    // 每次都拿不到证据）。这里额外记一条 **record** 级样本行，**行为不变**：仍走确定性兜底。
    // detail 上限 2000 字符（degrade-ledger.MAX_DETAIL）⇒ rendered 截 900、样本最多 6 个。
    const samples = Array.isArray(cov.newSamples) ? cov.newSamples.slice(0, 6) : [];
    degrade('l2-newfacts-shadow', 'new-facts 门命中（4B 产物已丢弃）⇒ 记样本供离线标定：newFacts=' + cov.newFacts
      + ' total=' + cov.total + (samples.length > 0 ? ' samples=' + samples.join(',') : ''), {
      sessionId, turn: entry.turnFrom, materialHash: hash,
      detail: {
        newFacts: cov.newFacts, coverage: +Number(cov.coverage ?? 0).toFixed(3), total: cov.total,
        evaluated: cov.evaluated === true, maxNewFacts, samples, rendered: String(rendered ?? '').slice(0, 900),
      },
    });
    return failToDeterministic('new-facts:' + cov.newFacts + (samples.length > 0 ? ':' + samples.join(',') : ''));
  }
  const prov = {
    format: FCT_FORMAT_V3, path: affairPathOf(result), model: modelOf(config),
    doneReason: String(result?.doneReason ?? '') || null,
    materialChars: String(material ?? '').length,
    cutter: typeof result?.stats?.cutter === 'string' ? result.stats.cutter : null,
    quality,
  };
  cache.set(sessionId, entry.turnFrom, {
    status: 'done', ...(repaired ? { repaired } : {}), parsed, rendered, affairs: parsed?.affairs ?? null, materialHash: hash,
    materialTokens: entry.tokens, framedTokens: estimateFoldTextTokens(rendered),
    source: '4b', coverage: cov.coverage, newFacts: cov.newFacts, directives, prov,
  });
  writeSettled(parsed, hash, directives, prov);
  return { status: 'done' };
}

/**
 * affair 成文路径的请求超时（2026-10-15 标定，实测不是拍的）。
 *
 * 病：affair 路径的 numPredict 有下限 1024（见 L2_DEFAULTS 注释），而 timeoutMs 一直沿用
 *   轮摘要旧路径的 30000（那个契约只生成 ~400 token）。实测本机 4B（11435）速度
 *   25.6–35.7 tok/s ⇒ 光生成 1024 token 就要 29–40s，还没算提示词回填（实测 1201–2334 tok）
 *   ⇒ **超时必然发生**，落账为 `affair-assemble:gen-threw` reason=`This operation was aborted`
 *   （2026-10-15 24h 内 10 条，全在长轮上），该条 affair 丢弃、且旧实现不重试。
 *
 * 判据：按 20 tok/s 下限估生成时间（50ms/token）+ 15s 回填/排队余量，取与会话超时的较大者，封顶 300s。
 *   1024 → 66s；2048（截断重试升 2× 预算）→ 117s；3072 → 168s。
 * @param {number} numPredict 本次请求的生成上限（含截断重试的升预算倍数）
 * @param {number} baseMs 会话侧配置的超时（作为下限，不缩小原有配置）
 * @returns {number}
 */
export function affairGenTimeoutMs(numPredict, baseMs) {
  const np = Math.max(1, Math.round(Number(numPredict) || 0));
  const base = Math.max(1000, Math.round(Number(baseMs) || 0));
  return Math.min(300000, Math.max(base, 15000 + np * 50));
}

/** 抛错分类见叶子模块（affair-assemble 也用，故不放本文件）；这里再导出供测试与外部调用。 */
export { isRetryableGenError } from './gen-error.js';


/**
 * L2 失败分类（2026-10-12 用户裁定「按分类处理」）：
 *   transient  —— 端点/超时/解析/空输出：**重试有意义**（同一份材料换个采样可能就成）
 *   content    —— 内容问题（空轮 degenerate / 残片 fragment / 幻觉门 new-facts / 覆盖率）：
 *                 重试必然得到同样结果 ⇒ **一次即终态**，不再烧 4B
 *   structural —— 超限/跳过类：要靠分块或配置解，重试无用 ⇒ 终态
 * @param {string} reason
 * @returns {'transient'|'content'|'structural'}
 */
export function classifyL2Failure(reason) {
  const r = String(reason ?? '');
  if (/^(degenerate|fragment|new-facts|fact-coverage)/.test(r)) return 'content';
  if (/^(run:|parse|empty|truncated|timeout|aborted)/.test(r)) return 'transient';
  return 'structural';
}

/**
 * 该 turn 的 phase(Gst) 摘要（按分组顺序；只取已结算的）。
 * phase→turn 两级（2026-10-10 用户裁定）：turn 摘要的材料必须优先来自 phase 摘要，而不是整轮原文。
 */
function turnPhaseTexts(sessionId, turn, groups, groupCache) {
  const out = [];
  if (!Array.isArray(groups) || !groupCache || typeof groupCache.get !== 'function') return out;
  for (const g of groups) {
    if (Number(g?.turn) !== Number(turn)) continue;
    let key = null;
    try { key = groupKeyOf(sessionId, g); } catch { key = null; }
    if (!key) continue;
    const e = groupCache.get(sessionId, key);
    if (e && e.status === 'done' && typeof e.summary?.rendered === 'string' && e.summary.rendered.trim() !== '') out.push(e.summary.rendered);
  }
  return out;
}

/** 该 turn 内「已被 phase 分组覆盖」的 op 表层 seq 集合（用于算残差）。 */
function coveredSeqsOfTurn(sessionId, turn, groups, groupCache, state) {
  const covered = new Set();
  if (!Array.isArray(groups)) return covered;
  const opsByKey = new Map();
  for (const op of Array.isArray(state?.operations) ? state.operations : []) {
    try { opsByKey.set(opKeyOf(op), op); } catch { /* ignore */ }
  }
  for (const g of groups) {
    if (Number(g?.turn) !== Number(turn)) continue;
    for (const key of Array.isArray(g?.opKeys) ? g.opKeys : []) {
      const op = opsByKey.get(key);
      if (!op) continue;
      for (const seq of blockSeqsOf(op)) covered.add(seq);
    }
  }
  return covered;
}

/**
 * 该 turn 在**分组缓存**里的全部已结算 phase 组（不依赖本步 gstGroups）。
 *
 * 为什么必须走缓存：phase 组的计划窗口只有「最近 2 轮 + 最多 gstBackfillTurns 个未铺 phase 的轮」，
 * 一轮一旦有了 phase 就再也不会出现在后续步骤的 gstGroups 里。若只看 gstGroups，旧轮永远取不到
 * phase 成品 ⇒ L2 材料退回整轮原文（线上实测：turn 1/3 已有 phase 行，仍被判 turn-too-large）。
 * 键形状 `sessionId::g::<turn>::<opKeys>` 可还原 coveredSeqsOfTurn 需要的 opKeys。
 */
function cachedPhaseGroupsOf(sessionId, turn, groupCache) {
  const out = [];
  if (!groupCache || typeof groupCache.list !== 'function') return out;
  let entries = [];
  try { entries = groupCache.list(sessionId) ?? []; } catch { entries = []; }
  const prefix = String(sessionId) + '::g::' + String(turn) + '::';
  for (const e of entries) {
    if (!e || typeof e.key !== 'string' || !e.key.startsWith(prefix)) continue;
    if (e.status !== 'done') continue;
    const rendered = e.summary?.rendered;
    if (typeof rendered !== 'string' || rendered.trim() === '') continue;
    const opKeys = e.key.slice(prefix.length).split(',').filter((x) => x !== '');
    out.push({ turn, opKeys, rendered });
  }
  return out;
}

/**
 * 该 turn 交给 4B 的材料（phase 优先 + 未覆盖残差）与其 token 数。
 *
 * **生成侧与折叠计划必须同口径**（2026-10-11 §5-5）：否则巨轮即使 phase 已成，
 * 折叠计划仍按整轮原文 token 判 turn-too-large ⇒ 该轮只有生成、永远进不了折叠。
 * phase 来源优先取**分组缓存**（覆盖所有已铺 phase 的轮），缓存不可用时退回本步 gstGroups。
 * @returns {{material:string, materialTokens:number, phaseTexts:string[], residual:string}}
 */
export function buildTurnMaterial(t, { sessionId, state, groups = [], groupCache = null } = {}) {
  const turn = t?.turnFrom;
  const cached = cachedPhaseGroupsOf(sessionId, turn, groupCache);
  const phaseGroups = cached.length > 0
    ? cached
    : (Array.isArray(groups) ? groups.filter((g) => Number(g?.turn) === Number(turn)) : []);
  const phaseTexts = cached.length > 0 ? cached.map((g) => g.rendered) : turnPhaseTexts(sessionId, turn, groups, groupCache);
  let residual = '';
  let material = turnMaterialText(t);
  if (phaseTexts.length > 0) {
    // phase→turn：主材料 = phase 成品；再补上 phase 覆盖不到的残差（user / op 外助手正文 / 裁剪消息）。
    const covered = coveredSeqsOfTurn(sessionId, turn, phaseGroups, groupCache, state);
    residual = turnResidualText(t, covered);
    material = '【本 turn 的 phase 摘要】\n' + phaseTexts.join('\n\n')
      + (residual !== '' ? '\n\n【未纳入 phase 的原文（必须保留）】\n' + residual : '');
  }
  return { material, materialTokens: estimateTextTokens(material) + 4, phaseTexts, residual };
}

/**
 * 终态空轮：质量门判定「该轮材料没有实质内容」而拒绝落库（reason `degenerate:*`）。
 * 与「可重试失败」（4B 报错 / parse）区分：前者换多少次 4B 都是空，必须视为已终结。
 */
export function isTerminallyEmpty(entry) {
  return Boolean(entry) && entry.status === 'failed' && /^degenerate/.test(String(entry.reason ?? ''));
}

/**
 * ① 生成侧：已滑出、已折尽、未缓存的旧 turn → 入队/确定性生成。
 *
 * `queue`/`cache`/`turnDb`/`turnGate`/`groupCache` 都是**注入的协作者**（单测传桩，产线传真实实现），
 * 故按 object 声明——JSDoc 只描述形状，不做内部方法校验（本仓 checkJs=false）。
 * @param {{session:object, state:object, sessionId:string, config?:object, log?:object|null,
 *   cache:object, queue?:object|null, turnGate?:Function|null, turnDb?:object|null,
 *   gstGroups?:object[], groupCache?:object|null}} a
 * @returns {{turns:number, considered:number, enqueued:number, generatedDet:number, skippedCached:number,
 *   retried:number, frozen:number, skippedRaw:number, skippedL1:number, skippedLarge:number, chunked:number,
 *   affairsWritten:number, fromPhase:number, oversize:number, affairEnqueued:number, error:string|null}}
 */
export function scheduleTurnSummaries({ session, state, sessionId, config = {}, log = null, cache, queue = null, turnGate = null, turnDb = null, gstGroups = [], groupCache = null }) {
  const out = { turns: 0, considered: 0, enqueued: 0, generatedDet: 0, skippedCached: 0, retried: 0, frozen: 0, skippedRaw: 0, skippedL1: 0, skippedLarge: 0, chunked: 0, affairsWritten: 0, fromPhase: 0, oversize: 0, affairEnqueued: 0, error: null,
    // ── 按 SPEC-L1L2-2026-10-10 的层口径计数（phase 层 / turn 层）────────────────────────
    // turnMaterial：turn 层的**输入准备**（确定性、幂等、无重试概念）——每步按 SPEC §3 重算材料；
    turnMaterial: { fromPhase: 0, residualOnly: 0, empty: 0, chunked: 0, tooLarge: 0 },
    // turnGen：turn 层的 4B 生成（**有成本**）——只有瞬时失败吃重试预算，内容类一次即终态
    turnGen: { considered: 0, enqueued: 0, generatedDet: 0, fallback: 0, retried: 0, frozen: 0, settledFailed: 0, affairsWritten: 0 },
    materialSkipped: [],
  };
  try {
    if (!cache) return out;
    const currentTurn = Number.isInteger(state?.turn) ? state.turn : null;
    const turns = buildSurfaceTurns(session);
    out.turns = turns.length;
    const mode = config.l2SummaryMode === 'deterministic' ? 'deterministic' : '4b';
    const maxInput = numOr(config.turnSummaryMaxInputTokens, L2_DEFAULTS.turnSummaryMaxInputTokens);
    const pendingRetryMs = numOr(config.turnSummaryPendingRetryMs, L2_DEFAULTS.turnSummaryPendingRetryMs);
    const pendingRetryOps = numOr(config.turnSummaryPendingRetryOps, L2_DEFAULTS.turnSummaryPendingRetryOps);
    const stamp = progressStampOf(state, turns);   // 本次 pre-step 的进度戳（判孤儿用）
    for (const t of turns) {
      if (t.pinned) continue;                                          // 钉住节点（system/developer/compaction 事件）不摘
      if (!Number.isInteger(t.turnFrom) || t.unknownTurn) continue;
      if (currentTurn !== null && t.turnFrom >= currentTurn) continue; // 当前轮材料可变：不收
      const gateIn = typeof turnGate === 'function' ? turnGate : defaultTurnGate;
      const verdict = gateIn(t);
      if (verdict && verdict.ok === false) {
        if (verdict.reason === 'raw-tool-result') out.skippedRaw += 1; else out.skippedL1 += 1;
        continue;                                                      // 未过轮资格门：等 L1 / 等 op 闭合
      }
      if (t.isL2Summary) { out.skippedCached += 1; continue; }          // 已是 L2 摘要：作为 carry 保留
      // 材料优先取该轮的 phase 摘要（已压过一轮的成品）；没有 phase 才退回整轮原文。
      const built = buildTurnMaterial(t, { sessionId, state, groups: gstGroups, groupCache });
      const phaseTexts = built.phaseTexts;
      const residualForChunks = built.residual;
      const material = built.material;
      if (material === '') { out.turnMaterial.empty += 1; out.materialSkipped.push({ turn: t.turnFrom, reason: 'material:empty' }); continue; }
      // 上限按**材料**（4B 实际输入）判，而不是整轮表层 token：大轮只要 phase 后材料已小，就照样能生成。
      const materialTokens = built.materialTokens;
      // 超限 ⇒ 简易分块（复用 summary-layers.planSummaryChunks 的贪心装箱）：
      // 以「每条 phase 成品 / 一段残差」为 unit 顺序装箱，逐块 4B，最后把各块的 affairs 合并。
      // 装不进（单 unit 本身超预算）才退回「本轮不生成」。
      let chunkTexts = null;
      if (maxInput > 0 && materialTokens > maxInput) {
        // phase 存在 ⇒ 以「phase 成品 / 残差」为 unit 装箱（残差有自然边界）；
        // phase 缺失 ⇒ 材料是**一大块整文**，必须按段落切成多个 unit，否则一个 unit 超预算
        // 就退化成「本轮不生成」（线上实测 1a65a6a0 turn 2：18.6k 整块 ⇒ skippedLarge 死锁）。
        const units = phaseTexts.length > 0 ? [...phaseTexts, ...(residualForChunks !== '' ? [residualForChunks] : [])] : splitTextForChunks(material, maxInput);
        const chunks = planSummaryChunks(units.map((text) => ({ text })), { budgetTokens: maxInput });
        if (chunks.length > 1) { chunkTexts = chunks.map((ch) => ch.units.map((u) => u.text).join('\n\n')); out.turnMaterial.chunked += 1; }
        else { out.skippedLarge += 1; out.turnMaterial.tooLarge += 1; out.materialSkipped.push({ turn: t.turnFrom, reason: 'material:too-large' }); continue; }
      }
      if (phaseTexts.length > 0) { out.fromPhase += 1; out.turnMaterial.fromPhase += 1; } else { out.turnMaterial.residualOnly += 1; }
      const hash = materialHashOf(material);
      const prev = cache.get(sessionId, t.turnFrom);
      // 冻结：已有成品（done/deterministic）的**旧轮**不因材料漂移重算。
      // 动机（2026-10-11 线上实测）：宿主 pruner 与 L1 折叠会改写旧轮内容、离线重算的 hash 也与线上不同
      // ⇒ 重算把它们打回 pending ⇒ 「连续就绪前缀」归零（重启后 readyTokens 7937→0、pending 56→66，L2 因此永不触发）。
      // 只有仍在保护尾窗内的轮才允许重算（它们还可能继续长内容）。
      const keepTail = numOr(config.l2KeepLastTurns, L2_DEFAULTS.l2KeepLastTurns);
      const inTail = currentTurn !== null && t.turnFrom > currentTurn - Math.max(1, keepTail) - 1;
      if (prev && (prev.status === 'done' || prev.status === 'deterministic') && !inTail && prev.materialHash !== hash) {
        out.frozen += 1;
        continue;
      }
      if (prev && prev.materialHash === hash) {
        const stalePending = prev.status === 'pending'
          && isPendingAbandoned(prev, stamp, { opDelta: pendingRetryOps, ttlMs: pendingRetryMs });
        // done / deterministic：已有成品，跳过；pending 且会话未推进：视为在飞，跳过；
        // pending 且会话已明显推进（或超兜底时长）：**孤儿任务 ⇒ 重新入队**（否则它会把就绪前缀永久钉死）。
        if (prev.status === 'done' || prev.status === 'deterministic' || (prev.status === 'pending' && !stalePending)) {
          out.skippedCached += 1;
          continue;
        }
        if (stalePending) out.retried += 1;
        // failed：按预算重试（上限 + 冷却）。超出 ⇒ 终态，不再重投（否则每步烧 4B 且账本常亮橙色）。
        if (prev.status === 'failed') {
          // 分类处理：内容/结构类失败重试必得同结果 ⇒ 一次即终态（重试预算只花在瞬时类上）
          if (classifyL2Failure(prev.reason) !== 'transient') {
            out.settledFailed = (out.settledFailed ?? 0) + 1;
            continue;
          }
          const maxAttempts = numOr(config.turnSummaryMaxAttempts, L2_DEFAULTS.turnSummaryMaxAttempts);
          const attempts = Number.isInteger(prev.attempts) ? prev.attempts : 1;
          if (attempts >= maxAttempts || Date.now() < (prev.retryAt ?? 0)) {
            out.settledFailed = (out.settledFailed ?? 0) + 1;
            continue;
          }
          out.failedRetried = (out.failedRetried ?? 0) + 1;
        }
      }
      out.considered += 1;
      if (mode === 'deterministic' || !queue) {
        const parsed = deterministicTurnSummary(t, material);
        const directives = Array.isArray(parsed?.directives) ? parsed.directives : userDirectivesOf(t);
        const rendered = turnBlockOf(t, directives, parsed?.affairs);
        // prov 先算：折库重发（applyL2 fold 段）要复用同一份来源标记（2026-10-15 告警处理）。
        const detProv = deterministicProv('mode-deterministic', config, material);
        cache.set(sessionId, t.turnFrom, {
          status: 'deterministic', parsed, rendered, affairs: parsed?.affairs ?? null, materialHash: hash,
          materialTokens: t.tokens, framedTokens: estimateFoldTextTokens(rendered), source: 'deterministic', directives, prov: detProv,
        });
        out.generatedDet += 1;
        out.affairsWritten += writeTurnAffairs(turnDb, {
          sessionId, turn: t.turnFrom, affairs: parsed?.affairs, materialHash: hash,
          directives, turnTo: Number.isInteger(t.turnTo) ? t.turnTo : t.turnFrom,
          userText: Array.isArray(directives) ? directives.join('\n\n') : '',
          assistantText: assistantAnswerOf(t),
          ...detProv,
        });
        continue;
      }
      // 记进度戳：下次 pre-step 若发现「会话已明显向前」而这条仍是 pending ⇒ 判为被丢弃并重投。
      cache.set(sessionId, t.turnFrom, { status: 'pending', materialHash: hash, materialTokens: t.tokens, progressAt: stamp });
      const turnPrompts = chunkTexts
        ? chunkTexts.map((text) => buildTurnAffairsPrompt(text, { turnFrom: t.turnFrom, turnTo: Number.isInteger(t.turnTo) ? t.turnTo : t.turnFrom }))
        : null;
      // affair 路径（2026-10-13，config.l2AffairPipeline='per-affair'）：一条 turn 由「弧划分 + 逐条成文」多次 LLM 调用完成
      // ⇒ 用 per-task run 交给队列（走分块路径的仍用旧的一次调用，避免两套逻辑纠缠）。
      // 判据类调用强制 temp=0 + 固定 seed：实测 temp=0.1 时收口选点跨次不稳（DESIGN §27.9）。
      const pipeline = String(config.l2AffairPipeline ?? '').trim().toLowerCase();
      // 兼容旧写法：'l3' 是 2026-10-13 当天用过、当天废弃的层号名；'single' 是旧路径的原值。
      // 2026-10-13（长轮纳入）：原先带 `&& !chunkTexts` ⇒ **材料超 12000 token 的轮被排除在 affair 路径外**，
      //   改走 instruct 实测 0/6 的旧整块 prompt（真实会话说 7.8% 的轮段数 >64，材料超限的更多）⇒ 质量路径对长轮整体失效。
      //   现在长轮也进 affair 路径：段数由 runner 切片（AFFAIR_MAX_SEGMENTS_PER_CALL=64，弧划分 prompt ≈7–8k tok < perRequest 32768）。
      //   分块（chunkTexts）仍保留：affair 路径没产出时回落旧路径仍按块跑。
      const affairOn = (pipeline === 'per-affair' || pipeline === 'l3') && config.l2SummaryMode !== 'deterministic';
      const affairRunOpts = affairOn ? {
        api: config.turnSummaryApi ?? 'ollama',
        url: config.turnSummaryUrl ?? L2_DEFAULTS.turnSummaryUrl,
        model: config.turnSummaryModel ?? L2_DEFAULTS.turnSummaryModel,
        timeoutMs: numOr(config.turnSummaryTimeoutMs, L2_DEFAULTS.turnSummaryTimeoutMs),
        // ⚠ affair 路径的判据调用有**下限 1024**：实测 num_predict=512 时较长的划分 prompt（≥12 段）会返回空串
        // （done_reason 仍是 stop），看起来像「模型不会做」，实际是 token 被思考吃光（DESIGN §27.11）。
        numPredict: Math.max(1024, numOr(config.turnSummaryNumPredict, L2_DEFAULTS.turnSummaryNumPredict)),
        numCtx: numOr(config.summaryNumCtx, 32768),
        parallel: 1,
        temperature: numOr(config.affairTemperature, 0),
        seed: numOr(config.affairSeed, 42),
      } : null;
      const basePrompt = buildTurnAffairsPrompt(material, { turnFrom: t.turnFrom, turnTo: Number.isInteger(t.turnTo) ? t.turnTo : t.turnFrom });
      // ⚠ 返回**完整结果对象**而非 String(text)：affair-assemble 靠 truncated/doneReason 判「未收尾」并升预算重试；
      // 第 4 个参数 ctl.numPredictScale 是生成器给的升预算倍数（截断后重试用）。
      const affairCall = affairRunOpts
        ? async (prompt, _index, _attempt, ctl) => {
          // 端点健康门（2026-10-18）：熔断中 ⇒ 不投车、不烧墙钟（上层按「未尝试」处理）。
          if (affairBreaker.isOpen()) {
            throw endpointStarvedError('本地端点连续失败/暂停，熔断中（cooldown ' + affairBreaker.snapshot().cooldownMs + 'ms）');
          }
          const scale = Number.isFinite(ctl?.numPredictScale) && ctl.numPredictScale > 1 ? ctl.numPredictScale : 1;
          const numPredict = scale > 1 ? Math.round(affairRunOpts.numPredict * scale) : affairRunOpts.numPredict;
          // 超时必须跟着 numPredict 走（2026-10-15 标定）：30s 的旧上限量不出 1024 token，
          // 实测 4B 25.6–35.7 tok/s ⇒ 未升超时前每次都在生成中途被 abort（账本 gen-threw）。
          try {
            const out = await summarizeOperation4B(prompt, { ...affairRunOpts, numPredict, timeoutMs: affairGenTimeoutMs(numPredict, affairRunOpts.timeoutMs) });
            affairBreaker.noteSuccess();
            return out;
          } catch (error) {
            // 分类喂熔断器：暂停=立即开断；transient（超时/中止/5xx）=累计到阈值；structural 不计（不是端点健康问题）。
            if (genErrorKind(error) === 'paused') affairBreaker.noteStarved();
            else if (genErrorKind(error) === 'transient') affairBreaker.noteAbort();
            throw error;
          }
        }
        : null;
      const enqueued = queue.enqueue({
        key: 'turn:' + String(sessionId) + ':' + String(t.turnFrom),
        // ⚠ 参数顺序：第一个是**材料**，第二个是 opts（2026-10-12 修复）
        // 原先写成 buildTurnAffairsPrompt(t, material) ⇒ 提示词里的【材料】是 "[object Object]"
        // ⇒ 4B 每次都如实回 {"affairs":[]} ⇒ parseFctOoda 返 empty-affairs ⇒ 100% 走确定性兜底
        // （线上实证：近 3h 87/87 条 L2 全是 fallback:parse，即 4B 质量路径实际从未产出）。
        prompt: basePrompt,
        ...(turnPrompts ? { prompts: turnPrompts } : {}),
        ...(affairOn ? {
          run: makeTurnAffairRunner({
            session, turn: t.turnFrom, sessionId, callLlm: affairCall, fallbackPrompt: basePrompt,
            // 分块轮：affair 路径没产出时按块回落（整轮 prompt 会超 ctx）
            ...(turnPrompts ? { fallbackPrompts: turnPrompts } : {}),
            opts: {
              materialCapChars: numOr(config.affairMaterialCapChars, undefined),
              minMaterialChars: numOr(config.affairMinMaterialChars, undefined),
              genRetries: numOr(config.affairGenRetries, undefined),
            },
          }),
        } : {}),
        runOpts: {
          api: config.turnSummaryApi ?? 'ollama',
          url: config.turnSummaryUrl ?? L2_DEFAULTS.turnSummaryUrl,
          model: config.turnSummaryModel ?? L2_DEFAULTS.turnSummaryModel,
          timeoutMs: numOr(config.turnSummaryTimeoutMs, L2_DEFAULTS.turnSummaryTimeoutMs),
          numPredict: numOr(config.turnSummaryNumPredict, L2_DEFAULTS.turnSummaryNumPredict),
          // 上下文预算同样按并发槽切分（否则并发下每请求真实可用只有一半，撞 500）
          numCtx: numOr(config.summaryNumCtx, 32768),
          parallel: numOr(config.turnSummaryConcurrency, 2),
        },
        finalize: ({ ok, result, reason }) => finalizeTurnSummary({ sessionId, entry: t, material, hash, config, cache, ok, result, reason, turnDb }),
        meta: { sessionId, turn: t.turnFrom },
      });
      if (enqueued) { out.enqueued += 1; if (chunkTexts) out.chunked += 1; if (affairOn) out.affairEnqueued = (out.affairEnqueued ?? 0) + 1; }
    }
  } catch (error) {
    out.error = msgOf(error).slice(0, 200);
    if (log?.warn) log.warn('ca-op-slim L2 轮摘要生成编排失败（fail-open）：' + out.error);
  }
  // turnGen 汇总（与扁平计数同源，便于按层读 diag；settledFailed/failedRetried 是分类处置的产物）
  Object.assign(out.turnGen, {
    considered: out.considered, enqueued: out.enqueued, generatedDet: out.generatedDet,
    retried: out.retried, frozen: out.frozen,
    settledFailed: out.settledFailed ?? 0, failedRetried: out.failedRetried ?? 0,
    affairsWritten: out.affairsWritten,
  });
  return out;
}

/**
 * 折库重发（applyL2 fold 段）用的 provenance（2026-10-15 告警处理）。
 * 优先用生成时写进缓存的 prov；老条目/跨进程恢复的条目没有 prov 时按 source 推断——
 * 宁可标「未知来源」，也不让行看起来像 4B v3 产物（P0-1：来源可归因）。
 * @param {{source?:string, prov?:object, reason?:string}} e 缓存条目
 * @param {object} config
 * @returns {object} 可直接展开进 turnDb.write 的 provenance
 */
function foldRepublishProv(e, config) {
  if (e?.prov && typeof e.prov === 'object') return e.prov;
  // status 也要认：重启/回填恢复的缓存条目只有 status（'deterministic'/'done'），没有 source。
  const det = e?.source === 'deterministic' || e?.status === 'deterministic';
  const fourB = e?.source === '4b' || e?.status === 'done';
  return {
    format: det ? DETERMINISTIC_AFFAIR_FORMAT : FCT_FORMAT_V3,
    path: det ? 'deterministic' : (fourB ? 'affair' : 'unknown'),
    model: modelOf(config),
    ...(typeof e?.reason === 'string' && e.reason !== '' ? { doneReason: e.reason } : {}),
  };
}

/**
 * ② 消费侧：触发判定 + 一次 surface replace。
 * @param {{session:object, state:object, sessionId:string, config?:object, log?:object|null,
 *   cache:object, turnGate?:Function|null, turnDb?:object|null, gstGroups?:object[], groupCache?:object|null,
 *   sessionStep?:number|null, gatePath?:string|null, l1StepOfTurn?:(turn:number)=>number[]|null}} a
 *   sessionStep/gatePath/l1StepOfTurn 只服务区域观测（P0-1 §8.1）：缺省 ⇒ path=arm-a、N1_obs 记右删失。
 * @returns {{closed:number, eligible:number, carry:number, materialTokens:number, readyTokens:number,
 *   actionableTokens:number, pending:number, threshold:number, triggered:boolean, framedTokens:number, savingTokens:number,
 *   ratio:number|null, folded:number, dryRun:boolean, entry:(string|object|null),
 *   skipped:Array<{turnFrom?:number, turnTo?:number, reason?:string}>, oversize:number, error:string|null,
 *   outcome:string|null, path:string, rollback:null, regions:object[],
 *   foldedMaterialTokens?:number, affairsWritten?:number, runs?:object[],
 *   foldedTurns:Array<{turn:number, turnTo:number, directives:string[], affairs:object[], rendered:string}>}} stats（diag 直接消费）
 */
export function applyL2({ session, state, sessionId, config = {}, log = null, cache, turnGate = null, turnDb = null, gstGroups = [], groupCache = null, sessionStep = null, gatePath = null, l1StepOfTurn = null }) {
  // 区域观测（P0-1 §8.1）：path 由门模式决定（frontier=arm-a；op-closed/material-ready=arm-c）；
  // sessionStep / l1StepOfTurn 只用于算 N1_obs，缺省时记为右删失，绝不猜值。
  const pathMarker = typeof gatePath === 'string' && gatePath !== '' ? gatePath : 'arm-a';
  const out = {
    closed: 0, eligible: 0, carry: 0, materialTokens: 0, readyTokens: 0, actionableTokens: 0, pending: 0, threshold: 0, triggered: false,
    framedTokens: 0, savingTokens: 0, ratio: null, folded: 0, dryRun: config.l2DryRun !== false,
    entry: null, skipped: [], oversize: 0, error: null,
    // OV 轮同步（lib/ov-turn-sync.js）：本次真正折叠、摘要已稳定的轮。
    // 只在本步内存里传给 index.js；不写 diag / 不落库（避免把正文塞进统计）。
    foldedTurns: [],
    // ── 区域观测（P0-1）：l2Outcome / path / l2Rollback / regions ──
    outcome: null, path: pathMarker, rollback: null, regions: [],
  };
  const finish = () => { out.outcome = l2OutcomeOf(out); return out; };
  try {
    if (!cache) return finish();
    const plan = planTurnFold(session, {
      currentTurn: Number.isInteger(state?.turn) ? state.turn : null,
      keepLastTurns: numOr(config.l2KeepLastTurns, L2_DEFAULTS.l2KeepLastTurns),
      keepTokens: numOr(config.l2KeepTokens, L2_DEFAULTS.l2KeepTokens),
      watermarkTokens: config.foldWatermarkTokens,
      ratio: numOr(config.l2MaterialWatermarkRatio, L2_DEFAULTS.l2MaterialWatermarkRatio),
      materialWatermarkTokens: numOr(config.l2MaterialWatermarkTokens, 0),
      maxTurnMaterialTokens: numOr(config.turnSummaryMaxInputTokens, L2_DEFAULTS.turnSummaryMaxInputTokens),
      turnGate,
      // §5-5：超限判据与生成侧同口径（phase 材料）。无 phase 覆盖时返回 null ⇒ plan 回退 t.tokens（原行为）。
      materialTokensOf: (t) => {
        try {
          const b = buildTurnMaterial(t, { sessionId, state, groups: gstGroups, groupCache });
          return b.phaseTexts.length > 0 ? b.materialTokens : null;
        } catch { return null; }
      },
      // 就绪 = 有成品（done/4B 或 deterministic 兜底）**或**已被质量门判为「终态空」。
      // 终态空轮（材料本身没有实质内容）永远拿不到成品，若不算就绪，它会把「连续就绪前缀」钉死，
      // 该会话之后的 L2 折叠永久停摆（§5-5 之外的第二类前缀陷阱，2026-10-11 发现）。
      isReady: (t) => {
        const e = cache.get(sessionId, t.turnFrom);
        return Boolean(e) && (e.status === 'done' || e.status === 'deterministic' || isTerminallyEmpty(e));
      },
    });
    out.closed = plan.candidates.length;
    out.eligible = plan.eligible.length;
    out.carry = plan.carry.length;
    out.materialTokens = plan.materialTokens;
    out.readyTokens = plan.readyTokens ?? 0;
    out.actionableTokens = Number.isFinite(plan.actionableTokens) ? plan.actionableTokens : 0;
    out.pending = Array.isArray(plan.pendingTurns) ? plan.pendingTurns.length : 0;
    out.threshold = plan.threshold;
    out.triggered = plan.triggered;
    out.skipped = plan.skipped.slice(0, 8);
  out.oversize = Array.isArray(plan.oversize) ? plan.oversize.length : 0; // 材料超限轮数（新口径：不再跳过，仅观测）
    const runs = Array.isArray(plan.prefixRuns) ? plan.prefixRuns : [];
    if (!plan.triggered) return finish();
    // 触发但本次没有可落的就绪前缀：不替代、不跳折，等下一 pre-step（2026-10-10 用户纪律）。
    if (runs.length === 0 || out.readyTokens === 0) {
      out.skipped.push({ turn: null, reason: 'summaries-pending' });
      return finish();
    }
    if (plan.eligible.length === 0) {
      out.skipped.push({ turn: null, reason: 'no-new-turn' });
      return finish();
    }
    out.runs = runs.length;
    const minSaving = numOr(config.l2MinSavingTokens, L2_DEFAULTS.l2MinSavingTokens);
    let foldedRuns = 0;
    let affairsWritten = 0;
    let foldedMaterial = 0;
    let foldedFramed = 0;
    for (const run of runs) {
      if (run.eligible.length === 0) { out.skipped.push({ turn: run.turnFrom, reason: 'carry-only' }); continue; }
      const blocks = [];
      for (const t of run.carry) {
        const text = turnMaterialText(t);
        if (text !== '') blocks.push(text);
      }
      for (const t of run.eligible) {
        const entry = cache.get(sessionId, t.turnFrom);
        const text = entry?.rendered ?? renderTurnSummary(t, deterministicTurnSummary(t, turnMaterialText(t)));
        if (typeof text === 'string' && text.trim() !== '') blocks.push(text);   // 终态空轮不产出块，也不占位
      }
      const text = renderTurnFoldMessage(blocks, { turnFrom: run.turnFrom, turnTo: run.turnTo, startSeq: run.startSeq, endSeq: run.endSeq });
      const framedTokens = estimateFoldTextTokens(text);
      if (run.materialTokens - framedTokens < minSaving) {
        out.skipped.push({ turn: run.turnFrom, reason: 'below-min-saving' });
        continue;
      }
      // N1_obs（§8.1）：本区域各轮的 L1 落地 sessionStep → 本次 L2 replace 的 sessionStep 差；
      // 任一环缺失即右删失（n1Obs=null），不猜。与 A1 不同：A1 只属 L1 落地时刻，L2 记录恒 null。
      const l1Steps = (() => {
        if (typeof l1StepOfTurn !== 'function') return [];
        const acc = [];
        for (const t of (Array.isArray(run.turns) ? run.turns : [])) {
          try {
            const steps = l1StepOfTurn(t?.turnFrom);
            if (Array.isArray(steps)) for (const s of steps) acc.push(s);
          } catch { /* fail-open：观测缺失不影响折叠 */ }
        }
        return acc;
      })();
      const n1 = n1ObsOf({ l1Steps, l2Step: Number.isInteger(sessionStep) ? sessionStep : null });
      const res = executeTurnFold(session, {
        startSeq: run.startSeq, endSeq: run.endSeq, seqs: run.seqs, text,
        turnFrom: run.turnFrom, turnTo: run.turnTo, materialTokens: run.materialTokens, framedTokens,
        path: pathMarker, n1Obs: n1.n1Obs, n1Censored: n1.censored,
      }, { dryRun: out.dryRun, log, sessionStep });
      if (res.failed > 0) {
        out.skipped.push({ turn: run.turnFrom, reason: res.entry?.reason ?? 'fold-failed' });
        continue;
      }
      foldedRuns += res.applied;
      foldedMaterial += run.materialTokens;
      foldedFramed += framedTokens;
      if (res.entry?.region && out.regions.length < 8) out.regions.push(res.entry.region);
      // CA 契约落库（2026-10-09）：本 run 内每个已折 turn 的 affairs[] → turn_stream 的 Elm='affair' 行。
      // dry-run 不会走到这里（executeTurnFold 在 dry-run 下 applied=0）。
      if (res.applied > 0) {
        for (const t of run.eligible) {
          const e = cache.get(sessionId, t.turnFrom);
          const aff = Array.isArray(e?.affairs) ? e.affairs : null;
          // 折叠即“本轮摘要定稿”：把同一份缓存记录交给 OV 同步器（不重新渲染，
          // 保证写进 OV 的正文 === 写进上下文的正文）。
          if (e) {
            out.foldedTurns.push({
              turn: t.turnFrom,
              turnTo: Number.isInteger(e.turnTo) ? e.turnTo : t.turnFrom,
              directives: Array.isArray(e.directives) ? e.directives : userDirectivesOf(t),
              affairs: aff ?? [],
              rendered: typeof e.rendered === 'string' ? e.rendered : '',
            });
          }
          // 来源可归因（2026-10-15 告警处理）：这里原先**只传 affairs** ⇒ 重发的行 args_json 只有
          // {format,affair_index,turns,ooda}，看起来与 4B 产物一样，但既无 path/model，也把确定性兜底
          // 冒充成 v3（违反 P0-1「确定性兜底不再冒充 v3」）。实测：某 session 单秒批量写 48 行这种形状，
          // 把该 session 的 path 覆盖率从 13/164 拖到 13/164（13 行有 provenance）。
          // 现在带上生成时记下的 prov；老缓存条目（无 prov）按 source 兜底推断，仍有据可查。
          if (turnDb && aff && aff.length > 0) affairsWritten += turnDb.write({ sessionId, turn: t.turnFrom, affairs: aff, ...foldRepublishProv(e, config) }) || 0;
        }
      }
      out.entry = res.entry?.status ?? null;
    }
    out.folded = foldedRuns;
    out.affairsWritten = affairsWritten;
    out.foldedMaterialTokens = foldedMaterial;
    out.framedTokens = foldedFramed;
    out.savingTokens = foldedMaterial - foldedFramed;
    out.ratio = foldedMaterial > 0 ? Number((foldedFramed / foldedMaterial).toFixed(3)) : null;
    if (out.dryRun) out.entry = 'dry-run';
    return finish();
  } catch (error) {
    out.error = msgOf(error).slice(0, 200);
    if (log?.warn) log.warn('ca-op-slim L2 消费编排失败（fail-open，保留原文）：' + out.error);
    return finish();
  }
}
