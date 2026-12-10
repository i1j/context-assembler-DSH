/**
 * lib/l2-affair-run.js — affair 路径的执行器（接线层，2026-10-13）。
 *
 * 这一层只做「把纯函数编排接到 Session 读取与插件 LLM 调用上」，本身不含判据逻辑：
 *   Session.events ──segmentsOfTurn──▶ 段
 *   段 ──buildConclusionPrompt──▶ callLlm ──parseConclusions──▶ 收口段号（S2c）
 *   ──assembleTurnAffairs(judge/gen/readReasoning 注入)──▶ affairs[]
 *   ──▶ 输出与旧路径**同形**的 {"affairs":[...]} 文本，交给既有 finalize 落库
 *      （这样缓存、重试分类、降级账本、确定性兜底全都不用动）
 *
 * 返回：{ok, text, affairs, stats, reason}。ok=false 时调用方应回落到旧路径（fail-open）。
 *
 * ⚠ 形状契约（2026-10-13 踩过）：队列把 runner 的返回值原样交给 finalize，而 finalizeTurnSummary 读的是
 * `result.text`（默认 runner summarizeOperation4B 的返回形状）。runner **必须返回 {text, truncated}**，
 * 返回裸字符串会被判成 `empty` ⇒ 静默回落确定性兜底 —— affair 路径的成果一条都落不了库。
 */
import { segmentsOfTurn, buildArcPrompt, parseArcs, buildConclusionPrompt, parseConclusions, ARC_MIN_SEGMENTS, isUniformLattice } from './affair-seg.js';
import { assembleTurnAffairs } from './affair-assemble.js';
import { readReasoningTextAt } from './op-view.js';
import { degrade } from './degrade.js';
import { genErrorKind, endpointStarvedError } from './gen-error.js';

/** 段数少于此值不值得走 affair 路径（判据与成文都拿不到材料） */
export const AFFAIR_MIN_SEGMENTS = 3;

/**
 * 判据类调用的文本归一（2026-10-13）：接线层改为透传 summarizeOperation4B 的**完整返回**后，
 * 这里的 String(x) 会把对象变成 '[object Object]' ⇒ 弧划分/收口选点直接崩。判据只吃文本。
 */
function textOfResult(r) {
  if (r !== null && typeof r === 'object') return String(r.text ?? '');
  return String(r ?? '');
}

function eventsOf(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') { const a = session.snapshotEvents(); if (Array.isArray(a)) return a; }
  } catch { /* fail-open：读不到就当空 */ }
  return Array.isArray(session?.events) ? session.events : [];
}

/**
 * 单片最大段数（2026-10-13 长轮纳入）：弧划分 prompt 实测 ≈110–130 tok/段（真实会话 617–1617 段的大轮
 * 全量 prompt 会到 28k–175k tok，远超 perRequest=32768）⇒ 超过就切片，逐片走「弧划分 + 逐条成文」。
 * 64 段 ≈ 7–8k tok，给判据/重试留足余量。
 */
export const AFFAIR_MAX_SEGMENTS_PER_CALL = 64;

/** 按段序切片（片内连续，片间也连续） */
export function shardSegments(segments, cap = AFFAIR_MAX_SEGMENTS_PER_CALL) {
  const list = Array.isArray(segments) ? segments : [];
  const size = Number.isInteger(cap) && cap > 0 ? cap : AFFAIR_MAX_SEGMENTS_PER_CALL;
  if (list.length <= size) return [list];
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * affair 路径执行器（接线层）：段→(弧划分|收口选点)→逐条成文→`{"affairs":[...]}`。
 *
 * 两条返回分支：
 *   ok=true  —— 已接管并产出成品（有 text/cutter/stats）；
 *   ok=false —— 未接管（段数不足/成文全失败/端点停摆），**没有 text/cutter**，调用方回落旧路径。
 * @param {{session?:object, events?:object[], turn?:number, sessionId?:string, callLlm:Function,
 *   opts?:object, log?:object, fallbackPrompt?:string, fallbackPrompts?:string[]}} input
 * @returns {Promise<{ok:true, reason:'ok', cutter:string, text:string, affairs:object[], starved:boolean,
 *   stats:Record<string, any>}
 *   | {ok:false, reason:string, affairs:object[], starved?:boolean, stats:Record<string, any>|null}>}
 */
export async function runAffairPipeline(input = {}) {
  const turn = Number.isInteger(input.turn) ? input.turn : 1;
  const meta = { turn, sessionId: input.sessionId };
  const callLlm = input.callLlm;
  if (typeof callLlm !== 'function') return { ok: false, reason: 'no-callLlm', affairs: [], stats: null };
  const events = Array.isArray(input.events) ? input.events : eventsOf(input.session);
  const segments = segmentsOfTurn(events, turn, { keepUserText: true });
  // 零段：整轮没有带推理的 step（连材料都没有）⇒ 仍然不接管。
  if (segments.length === 0) {
    degrade('affair:segments-too-few', '段数不足，affair 路径不接管（回落旧路径）：0 < ' + AFFAIR_MIN_SEGMENTS, { ...meta, layer: 'l2-affair' });
    return { ok: false, reason: 'segments-too-few:0', affairs: [], stats: null };
  }
  // 单弧直通（2026-10-16）：1–2 段的短轮**没有切分可言**——整轮就是一条事务，不必问模型怎么切。
  // 旧行为是直接判「段数不足」回落旧路径（旧 prompt：无短名契约、无四段契约、无 quality 埋点）。
  // 实测（10-15 21:09 → 10-16 11:53）：20 个 turn（1 段 13 次 / 2 段 11 次留痕）走旧路径；
  // 同日同会话按 path 分层，旧路径 clean 48% vs affair 路径 63%。单弧**不额外花 4B**（跳过弧划分调用，
  // 真实花费仍是一次成文）⇒ 同样的钱换更严的契约。
  const shortTurn = segments.length < AFFAIR_MIN_SEGMENTS;
  const cap = Number.isInteger(input.opts?.maxSegmentsPerCall) && input.opts.maxSegmentsPerCall > 0 ? input.opts.maxSegmentsPerCall : AFFAIR_MAX_SEGMENTS_PER_CALL;
  const shards = shardSegments(segments, cap);
  if (shards.length > 1) {
    degrade('affair:segments-sharded', '段数 ' + segments.length + ' 超过单片上限 ' + cap
      + ' ⇒ 切 ' + shards.length + ' 片，逐片走弧划分+成文（长轮不再被分块闸排除）',
      { ...meta, layer: 'l2-affair', detail: 'shards=' + shards.map((s) => s.length).join(',') });
  }
  const affairs = [];
  const merged = { shards: shards.length, segments: segments.length };
  let allArcs = true;
  // ── 端点停摆止损门（2026-10-18 告警 `affair-assemble:gen-threw`）────────────────────
  // 现场：外部 `POST /proxy/pause` + `/proxy/cancel-all` 把本地代理暂停，在飞的成文调用拿不到回错
  // ⇒ 只能等 66.2s 墙钟；重试立刻 503 `proxy_paused`（可重试）⇒ 一次暂停被记成多条橙行，
  // 且判据/收口/接缝/成文每一处都会再撞一次。这里做**每轮一次**的止损：
  //   ① 首次观察到 paused ⇒ starved=true，其余调用一律**不投车**（抛 starved-skip，不记 attempt）；
  //   ② 本轮结束记 **1 条** `affair-assemble:gen-starved`（record）——失败可查，但不逐条烧墙钟。
  let starved = false;
  const call = async (...args) => {
    if (starved) throw endpointStarvedError('本轮已判定端点暂停/停摆，跳过剩余调用');
    try {
      return await callLlm(...args);
    } catch (error) {
      if (genErrorKind(error) === 'paused') starved = true;
      throw error;
    }
  };
  for (let si = 0; si < shards.length; si += 1) {
    if (starved) break;                            // 端点停摆 ⇒ 剩余分片不再投车
    const segs = shards[si];
    const smeta = shards.length > 1 ? { ...meta, shard: si + 1 } : meta;
    // S2d：**弧划分**优先（语义切分单元）。合规 ⇒ 直接按弧分组，省掉接缝裁定；
    // 不合规 ⇒ 回落「收口选点 + 块/op 单元/接缝裁定」。判据调用必须 temp=0（调用方保证，见 §27.9）。
    let arcs = shortTurn ? { ok: true, arcs: [[1, segs.length]], repaired: null } : { ok: false, error: 'not-run' };
    if (shortTurn) {
      degrade('affair:single-arc-short-turn', '短轮（' + segs.length + ' 段 < ' + AFFAIR_MIN_SEGMENTS + '）单弧直通：整轮一条事务，跳过弧划分调用', { ...smeta, layer: 'l2-affair', detail: 'segments=' + segs.length });
    } else {
      try {
        arcs = parseArcs(textOfResult(await call(buildArcPrompt(segs, { turn, minArcSegments: ARC_MIN_SEGMENTS }))), segs.length);
        // 一次纠正性重问（实测：64 段片稳定吐等距格点 ⇒ 首答必败；temp=0 原样重问同答案，必须改题）。
        if (!arcs.ok) {
          const fix = parseArcs(textOfResult(await call(buildArcPrompt(segs, { turn, minArcSegments: ARC_MIN_SEGMENTS, retryOf: arcs.error }))), segs.length);
          if (fix.ok) {
            degrade('affair:arcs-retry-ok', '弧划分首答不合规（' + String(arcs.error) + '），纠正性重问后合规', { ...smeta, layer: 'l2-affair' });
            arcs = fix;
          } else {
            arcs = { ok: false, error: String(arcs.error) + ' / retry:' + String(fix.error) };
          }
        }
      } catch (error) {
        degrade('affair:arcs-threw', '弧划分调用抛错，回落接缝路径：' + String(error?.message ?? error).slice(0, 160), { ...smeta, layer: 'l2-affair' });
      }
      if (arcs.ok && isUniformLattice(arcs.arcs).uniform) {
        degrade('affair:arcs-uniform', '弧划分呈等距格点（每弧 ' + String(isUniformLattice(arcs.arcs).span) + ' 段）：格式合规但切点与语义无关，需人工复核', { ...smeta, layer: 'l2-affair' });
      }
      if (arcs.ok && arcs.repaired === 'tail') {
        degrade('affair:arcs-tail-repaired', '弧划分缺最后一段，已把末弧延到段尾（其余部分严格分区）', { ...smeta, layer: 'l2-affair' });
      }
    }
    if (!arcs.ok) {
      allArcs = false;
      degrade('affair:arcs-fallback', '弧划分不合规（' + String(arcs.error) + '），回落收口选点/接缝路径', { ...smeta, layer: 'l2-affair' });
    }
    let conclusions = null;
    if (!arcs.ok) {
      try {
        const parsed = parseConclusions(textOfResult(await call(buildConclusionPrompt(segs, { turn }))), segs.length);
        if (parsed.ok) conclusions = parsed.conclusions;
        else degrade('affair:conclusions-parse', '收口选点解析失败，本次不做硬断开（退回 S2 裁定）：' + String(parsed.error), { ...smeta, layer: 'l2-affair' });
      } catch (error) {
        degrade('affair:conclusions-threw', '收口选点调用抛错，本次不做硬断开：' + String(error?.message ?? error).slice(0, 160), { ...smeta, layer: 'l2-affair' });
      }
    }
    const userText = segs.find((s) => s.userText)?.userText ?? '';
    // 端点停摆已在判据阶段确认 ⇒ 不必再进成文组装（否则每个接缝桶各记一条 seam-judge-threw）。
    if (starved) break;
    const res = await assembleTurnAffairs({
      segments: segs, turn, userText, sessionId: input.sessionId,
      readReasoning: (seq) => (seq === null ? '' : readReasoningTextAt(input.session, seq)),
      conclusions,
      arcs: arcs.ok ? arcs.arcs : null,
      judge: async (prompt) => await call(prompt),
      // ⚠ 形状契约（2026-10-13）：成文调用**必须透传完整返回**（{text,truncated,doneReason}）与第 4 个 ctl 参数，
      // 否则截断信号在接线层被 String() 吃掉，「未收尾」在生成器里永远不可见（norm.truncated 恒为 false）。
      gen: async (prompt, index, attempt, ctl) => await call(prompt, index, attempt, ctl),
      opts: input.opts ?? {},
    });
    for (const a of res.affairs) affairs.push(a);
    for (const [k, v] of Object.entries(res.stats ?? {})) {
      // 数值项跨片求和；字符串项（cutter/version 等）取首片值——否则单片路径的 stats 形状会变（既有断言依赖 cutter）
      if (typeof v === 'number') merged[k] = (merged[k] ?? 0) + v;
      else if (!(k in merged)) merged[k] = v;
    }
    if (res?.stats?.starved) starved = true;       // 成文组装已判定端点停摆 ⇒ 剩余分片不再投车
  }
  // 止损留痕（**每轮一条**，record 档）：这是「本轮为什么没产出」的可查证据，
  // 与逐次尝试的 `gen-threw-attempt`、真丢件的橙档 `gen-threw` 三者口径互不重叠。
  if (starved) {
    merged.starved = 1;
    degrade('affair-assemble:gen-starved',
      '本地端点暂停/停摆（proxy_paused 或连续 abort）⇒ 本轮成文整段止损，未逐条烧 66.2s 墙钟；回落旧路径/确定性兜底',
      // foldPaused:false —— 结论行必须独立成行（否则被 2026-10-13 的暂停风暴折叠吃掉；
      // 那是给「每个子调用」的噪声用的，不该吞掉「本轮为什么没产出」的止损留痕）。
      { ...meta, layer: 'affair-assemble', foldPaused: false, detail: JSON.stringify({ shards: merged.shards, genCalls: merged.genCalls, genFailed: merged.genFailed }) });
  }
  if (affairs.length === 0) {
    degrade('affair:no-affairs', 'affair 路径未产出任何 affair（回落旧路径）' + (starved ? '；根因=端点停摆，见 affair-assemble:gen-starved' : ''),
      { ...meta, layer: 'l2-affair', detail: JSON.stringify(merged) });
    return { ok: false, reason: starved ? 'endpoint-starved' : 'no-affairs', starved, affairs: [], stats: merged };
  }
  // 质量报警（2026-10-13，与账本分级联动）：短名回退成「事务N」= 四段里没有一个可用短名候选，
  // 说明这条 affair 没被收拢成一句可命名的事实（实测占落库行 ~10%，典型是整段材料/代码行被搬进 OODA）。
  // 这是**要人看的 warn**，不是 info：它指向「摘要未完成」，而不是计划内的截断。
  const genericHdl = affairs.filter((a) => /^事务\d+$/.test(String(a?.hdl ?? ''))).length;
  merged.genericHdl = genericHdl;
  if (genericHdl > 0) {
    degrade('affair:hdl-fallback', 'affair 短名回退为「事务N」：' + genericHdl + '/' + affairs.length + ' 条四段内无可命名候选（摘要未收拢）',
      { ...meta, layer: 'l2-affair', detail: 'generic=' + genericHdl + '/' + affairs.length });
  }
  const text = JSON.stringify({ affairs: affairs.map(({ hdl, turns, ooda, conclusion }) => ({ hdl, turns, ooda, ...(conclusion ? { conclusion } : {}) })) });
  return { ok: true, reason: 'ok', cutter: allArcs ? 'arcs' : 'ops', text, affairs, starved, stats: merged };
}

/**
 * 队列执行器工厂：交给 createSummaryQueue 作为 task.run —— 失败即抛，让既有 finalize 记 failed。
 * @param {{session?:object, events?:object[], turn?:number, sessionId?:string, callLlm:Function,
 *   opts?:object, log?:object, fallbackPrompt?:string, fallbackPrompts?:string[]}} input
 */
export function makeTurnAffairRunner(input = {}) {
  return async function runAffairPath() {
    const r = await runAffairPipeline(input);
    if (r.ok) return { text: r.text, truncated: false, doneReason: 'stop', source: 'affair', stats: r.stats };
    // 回落旧路径：短 turn / 无产出时不能让这条 turn 直接变 failed（那是净退化）。
    // 分块轮（2026-10-13 长轮纳入后也会进这里）：**必须回落逐块提示**（fallbackPrompts），
    // 否则拿整轮巨型 prompt 去发车 ⇒ prompt-exceeds-ctx（净退化）。返回 texts[] 与旧分块结果同形。
    const fallbackChunks = Array.isArray(input.fallbackPrompts) ? input.fallbackPrompts.filter((p) => typeof p === 'string' && p !== '') : [];
    if (fallbackChunks.length > 0) {
      degrade('affair:fallback-old-path-chunked', 'affair 路径未接管（' + r.reason + '），回落旧路径**逐块**提示（' + fallbackChunks.length + ' 块）', { turn: Number.isInteger(input.turn) ? input.turn : null, sessionId: input.sessionId, layer: 'l2-affair' });
      const texts = [];
      // ⚠ 必须用 textOfResult：生产接线返回的是对象，String(obj) 会得到 '[object Object]'
      for (const p of fallbackChunks) texts.push(textOfResult(await input.callLlm(p)));
      return { text: texts.join('\n'), texts, truncated: false, doneReason: 'stop', source: 'affair-fallback-chunked' };
    }
    if (typeof input.fallbackPrompt === 'string' && input.fallbackPrompt !== '') {
      degrade('affair:fallback-old-path', 'affair 路径未接管（' + r.reason + '），回落到旧单次提示', { turn: Number.isInteger(input.turn) ? input.turn : null, sessionId: input.sessionId, layer: 'l2-affair' });
      return { text: textOfResult(await input.callLlm(input.fallbackPrompt)), truncated: false, doneReason: 'stop', source: 'affair-fallback' };
    }
    throw new Error('affair:' + r.reason);
  };
}
