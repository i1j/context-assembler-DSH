/**
 * lib/affair-assemble.js — affair 路径的组装（2026-10-13）：切分结果 → 逐 affair 的材料与成文。
 *
 * 与旧路径（affair-gen.generateTurnAffairs）的差别，是本模块存在的理由：
 *   旧路径：**整轮材料一次丢给 4B，要它一次吐多条 affair** ⇒ 实测塌成 1 条、四字段各一句
 *           （12 个真实 turn：aff=1/turn，产出 8–142 字符，见 DESIGN §27）。
 *   新路径：S1.5 分块 + S2 接缝裁定先定**边界**，然后**每条 affair 单独一次调用**，
 *           材料只含这条弧自己的 op 区间（前后弧不进 prompt，避免模型把整轮糊成一条）。
 *
 * 纯函数边界：本模块**不碰 DB、不碰网络**。
 *   - reasoning 原文由注入的 readReasoning(seq) 现读（段只存窗口与 seq，正文不入内存）；
 *   - 接缝裁定与成文由注入的 judge(prompt) / gen(prompt) 完成。
 * 降级一律走 degrade() 入账（append-only），不静默丢弃。
 */
import { opsOfSegments, blocksOfTurn, unitsFromArcs } from './affair-seg.js';
import { planSeamJudgment, buildSeamJudgePrompt, parseSeamJudgments, mergeUnitsBySeams, forcedBreaksOfUnits, applyForcedBreaks } from './affair-seam.js';
import { assembleTurnMaterialText } from './reason-clean.js';
import { parseFctOoda } from './fct-affair.js';
import { repairMissingObjectClose } from './affair-gen.js';
import { repairJsonText } from './json-repair.js';
import { degrade } from './degrade.js';
import { genErrorKind } from './gen-error.js';

export const AFFAIR_ASSEMBLE_VERSION = 1;

export const ASSEMBLE_DEFAULTS = Object.freeze({
  maxStepsPerBlock: 40,
  materialCapChars: 6000,
  genRetries: 1,          // 成文解析失败重试次数（实测 4B 有 1/4–1/6 次吐不出 JSON）
  truncationRetries: 1,   // 成文**未收尾**（done_reason=length / truncated）重试次数：升预算再来一次
  truncationScale: 2,     // 升预算倍数（numPredict × scale，由调用方按 ctl.numPredictScale 落实）
  maxGroupsPerBlock: 8,   // 单块最多成文组数（粒度安全阀：判据失败 ⇒ 宁分不并会退化成一组一 affair）
  minMaterialChars: 0,    // 材料低于此长度的「微弧」并入相邻 affair（实测 131ch 材料 ⇒ 83ch 空话 affair）。
                          // 0 = 关闭（库默认不动别人的切分）；affair 路径由 affairMinMaterialChars 显式开启。
});

/**
 * op 单元 → assembleTurnMaterialText 能吃的 op 项（reasoning 由注入读者现读）。
 * 读者取不到原文时**回落到该 op 的 head/tail 窗口**（窗口是清洗后的原文片段，不是编造），
 * 并记一条降级——不允许「取不到就静默少喂」。
 * @param {Array<object>} units opsOfSegments 的输出
 * @param {(seq:number|null)=>string} readReasoning
 */
export function materialOpsOfUnits(units, readReasoning, opts = {}) {
  const read = typeof readReasoning === 'function' ? readReasoning : () => '';
  const perStepCap = Number.isInteger(opts.perStepCap) && opts.perStepCap > 0 ? opts.perStepCap : null;
  const list = Array.isArray(units) ? units : [];
  // 单次组装内汇总（2026-10-28）：原先每个 unit/每个组都写一条账本，同一轮 3–9 条；
  // 现在把被截断的 step 序号与 cap 收进调用方给的桶，由 assembleTurnAffairs 统一记 **1 行**。
  const truncation = opts.truncation && typeof opts.truncation === 'object' ? opts.truncation : null;
  if (truncation && !(truncation.seqs instanceof Set)) truncation.seqs = new Set();
  if (truncation && !(truncation.caps instanceof Set)) truncation.caps = new Set();
  let shortened = 0;
  const out = list.map((u, i) => {
    const segs = Array.isArray(u?.segments) ? u.segments : [];
    const steps = [];
    for (const s of segs) {
      const seq = Number.isInteger(s?.seq) ? s.seq : null;
      let reasoning = String(read(seq) ?? '');
      // 按 step 预算砍：保留**头 + 尾**（尾往往是这一步的结论，直接硬截会先丢它）。
      if (perStepCap !== null && reasoning.length > perStepCap) {
        const headLen = Math.max(1, Math.round(perStepCap * 0.6));
        const tailLen = Math.max(1, perStepCap - headLen);
        reasoning = reasoning.slice(0, headLen) + '\n…（本 step 中段略）…\n' + reasoning.slice(-tailLen);
        shortened += 1;
        if (truncation) {
          truncation.seqs.add(Number.isInteger(seq) ? 's' + seq : 'n' + String(i) + ':' + String(s?.n ?? ''));
          truncation.caps.add(perStepCap);
        }
      }
      if (reasoning.trim() !== '') steps.push({ seq, reasoning });
    }
    if (steps.length === 0) {
      const head = String(u?.head ?? '').trim();
      const tail = String(u?.tail ?? '').trim();
      if (head !== '' || tail !== '') {
        steps.push({ seq: null, reasoning: [head, tail === head ? '' : tail].filter(Boolean).join('\n'), fallback: 'window' });
        degrade('affair-assemble:reasoning-missing', 'op 的 seq 读不到 reasoning 原文，回落到窗口文本：op#' + String(u?.n ?? i + 1), {
          layer: 'affair-assemble', detail: 'op#' + String(u?.n ?? i + 1) + ' segs=' + String(segs.length), ...(opts.meta ?? {}),
        });
      }
    }
    return {
      id: Number.isInteger(u?.n) ? u.n : i + 1,
      kind: 'tool',
      tools: Array.isArray(u?.tools) ? u.tools : [],
      steps,
      head: u?.head, tail: u?.tail, from: u?.from, to: u?.to,
    };
  });
  // 直接调用（单测/离线探针）仍逐次留痕；组装路径传 logTruncation:false，统一由 assembleTurnAffairs 汇总。
  if (shortened > 0 && opts.logTruncation !== false) {
    degrade('affair-assemble:step-truncated', '按 step 预算砍了 ' + shortened + ' 个 step 的推理正文（保留头+尾）', { layer: 'affair-assemble', detail: 'perStepCap=' + String(perStepCap), ...(opts.meta ?? {}) });
  }
  return out;
}

/**
 * 纯计划：段 → 块（S1.5）→ 每块的 op 单元与接缝分桶（S2）。不含任何 LLM 结果。
 * @returns {{blocks:Array<{index:number, from:number, to:number, steps:number, reason:string, segments:Array<object>}>,
 *   planned:Array<{block:object, ops:Array<object>, seam:{seams:Array<object>, buckets:Array<Array<object>>,
 *   breaks:number[], forcedCuts:number[]}}>}}
 */
export function planTurnCut(segments, opts = {}) {
  const blocks = blocksOfTurn(segments, { maxStepsPerBlock: opts.maxStepsPerBlock ?? ASSEMBLE_DEFAULTS.maxStepsPerBlock });
  const planned = blocks.map((block) => {
    const ops = opsOfSegments(block.segments, opts);
    const seam = planSeamJudgment(ops, opts);
    return { block, ops, seam };
  });
  return { blocks, planned };
}

/**
 * 逐 affair 的成文 prompt。**一次只写一条**——这是与旧路径最关键的差别。
 * @param {{material:string, turn:number, index:number, total:number, prevHdl?:string}} input
 */
export function buildSingleAffairPrompt(input = {}) {
  const turn = Number.isInteger(input.turn) ? input.turn : 1;
  const index = Number.isInteger(input.index) ? input.index : 1;
  const total = Number.isInteger(input.total) ? input.total : 1;
  const lines = [
    '你在为一个 agent 会话写**一条操作弧（affair）**的 OODA 摘要。',
    '当前：turn ' + turn + '，本 turn 切出的第 ' + index + '/' + total + ' 条 affair。',
  ];
  if (input.prevHdl) lines.push('（上一条 affair 的标题是「' + input.prevHdl + '」——本条不要与它重复，写自己这段的事。）');
  lines.push(
    '',
    '【本 affair 的材料】（只含这条弧的推理与工具往返；前后其它弧没有给你，也不要写）',
    String(input.material ?? ''),
    '',
    '【输出】只输出一个 JSON 对象，不要解释、不要代码围栏；affairs 数组里**只能有一条**（本材料只够写一条）：',
    '{"affairs":[{"hdl":"这条弧的标题（≤20字，写对象与结果）","turns":[' + turn + '],"ooda":{"现象与问题":["…"],"背景与约束":["…"],"决策与方案":["…"],"后续行动":["…"]},"conclusion":"一句话收束（≤40字）"}]}',
    '',
    '【硬规则】',
    '0. affairs 数组只有一条；多写会被丢弃并记账。',
    '1. 四个字段各 1–4 条，每条 20–80 字，写**具体对象**（文件名/函数名/命令/数字/结论）；禁止「分析代码」「继续处理」「完成相关任务」这类空话。',
    '2. 只允许使用材料里出现过的事实。**不得编造**文件名、路径、数字、专名、工具名——材料里没有就不写。',
    '3. 材料只覆盖本 affair：前后其它弧的内容不要写进本条。',
    '4. 「决策与方案」写做了什么/选了哪条路；「后续行动」写接下来要做什么；两者不要互相复述。',
  );
  return lines.join('\n');
}

/**
 * 解析**单条** affair 输出。
 * @returns {{status:'ok'|'error', reason:string|null, affair?:object, extra:number}}
 */
/**
 * 成文调用结果归一（2026-10-13）：旧契约只给字符串；接线层（l2-run）改为透传 summarizeOperation4B 的
 * 完整返回 {text, truncated, doneReason} —— 截断信号在接线层被 String() 吃掉是「未收尾」看不见的根因。
 * @param {string|{text?:string,truncated?:boolean,doneReason?:string}} raw
 * @returns {{text:string, truncated:boolean, doneReason:string}}
 */
export function normalizeGenResult(raw) {
  if (raw !== null && typeof raw === 'object') {
    const doneReason = String(raw.doneReason ?? '');
    return { text: String(raw.text ?? ''), truncated: raw.truncated === true || doneReason === 'length', doneReason };
  }
  return { text: String(raw ?? ''), truncated: false, doneReason: '' };
}

/**
 * 未收尾裁剪：截断输出在 JSON 修复后仍可能留下**半个尾项**（实测：'执行 curl … --header \'Authorization: Bea'）。
 * 从最后一个非空 OODA 键的末项往前裁，裁到有东西为止；返回 null 表示裁无可裁（本条不该落库）。
 * @returns {{affair:object, dropped:string}|null}
 */
export function trimTruncatedTail(affair) {
  if (!affair || typeof affair !== 'object') return null;
  const ooda = affair.ooda && typeof affair.ooda === 'object' ? affair.ooda : null;
  if (!ooda) return null;
  const keys = Object.keys(ooda);
  let dropped = '';
  for (let k = keys.length - 1; k >= 0; k -= 1) {
    const arr = ooda[keys[k]];
    if (!Array.isArray(arr) || arr.length === 0) continue;
    dropped = String(arr[arr.length - 1] ?? '');
    arr.pop();
    // 裁完仍有内容 ⇒ 可用；裁空 ⇒ 本条只剩空壳，返回 null 让调用方判失败（不落空行）
    const rest = keys.some((kk) => Array.isArray(ooda[kk]) && ooda[kk].length > 0);
    if (!rest) return null;
    return { affair: { ...affair, ooda }, dropped };
  }
  return null;
}

export function parseSingleAffair(text, turn) {
  let parsed = parseFctOoda(text);
  // parseFctOoda 自己就可能用容错级别救回（brackets/sanitize/close-arrays/inner-quotes，见 fct-affair.js:276-295）；
  // 旧实现把它丢掉 ⇒ 命中 `gen-repaired` 落账（可观测「救回了多少条」）永远为 0。2026-10-15 账本 9782 后补。
  let repaired = parsed?.repaired ?? null;
  // 4B 的 JSON 畸形（2026-10-13 实测：相邻 affair 漏收尾 '}'、键被写坏）⇒ 先过两种修复器，
  // 能救回来的就不算 gen-parse（避免把可诊断的一次畸形当成质量失败扔掉）。
  if (!Array.isArray(parsed?.affairs) || parsed.affairs.length === 0) {
    for (const [how, fix] of [['missing-close', repairMissingObjectClose], ['json-repair', repairJsonText]]) {
      let fixedText = text;
      try { fixedText = fix(text); } catch { continue; }
      if (fixedText === text) continue;
      const again = parseFctOoda(fixedText);
      if (Array.isArray(again?.affairs) && again.affairs.length > 0) { parsed = again; repaired = how; break; }
    }
  }
  const list = Array.isArray(parsed?.affairs) ? parsed.affairs : [];
  if (list.length === 0) return { status: 'error', reason: String(parsed?.reason ?? 'no-affairs'), extra: 0 };
  const first = list[0];
  const ooda = first?.ooda ?? {};
  const filled = Object.values(ooda).flat().filter((x) => String(x).trim() !== '').length;
  if (filled === 0) return { status: 'error', reason: 'empty-ooda', extra: list.length - 1 };
  const turns = Array.isArray(first.turns) && first.turns.length > 0 ? first.turns : (Number.isInteger(turn) ? [turn] : []);
  return { status: 'ok', reason: null, extra: list.length - 1, repaired, affair: { ...first, turns } };
}

/**
 * 生成/判据调用的原始返回：裸字符串（旧契约）或 ollama 结果对象（生产接线，带未收尾信号）。
 * @typedef {string|{text?:string, truncated?:boolean, doneReason?:string}} GenRaw
 */

/**
 * 编排：段 → 每条 affair 的材料 → 成文。
 * @param {{
 *   segments:Array<object>, turn:number, userText?:string, sessionId?:string,
 *   goals?:Map<number,string>|Array<{n:number,mark:string}>, // S1 段标记（收束/转向 ⇒ 硬断开）；缺省则不加强制
 *   conclusions?:number[],                                     // S2c 收口选点（段号）⇒ 转成「收束」硬断开；优先于 goals
 *   arcs?:Array<[number,number]>,                              // S2d 弧划分 ⇒ **直接当切分单元**（优先于 ops+接缝）
 *   onAffair?:(info:{index:number, material:string, affair:object, group:Array<object>})=>void, // 观测钩子（审计用；material 不进落库对象）
 *   readReasoning?:(seq:number|null)=>string,
 *   judge?:(prompt:string, bucket:Array<object>)=>GenRaw|Promise<GenRaw>,
 *   gen?:(prompt:string, affairIndex:number, attempt:number, ctl:object)=>GenRaw|Promise<GenRaw>,
 *   opts?:object
 * }} input
 */
export async function assembleTurnAffairs(input = {}) {
  const turn = Number.isInteger(input.turn) ? input.turn : 1;
  const opts = input.opts ?? {};
  const cap = Number.isInteger(opts.materialCapChars) ? opts.materialCapChars : ASSEMBLE_DEFAULTS.materialCapChars;
  const meta = { turn, sessionId: input.sessionId };
  const stats = { blocks: 0, units: 0, seams: 0, buckets: 0, judgeCalls: 0, judgeFailed: 0, forcedBreaks: 0, forcedOverride: 0, groups: 0, tinyMerged: 0, genCalls: 0, genFailed: 0, truncated: 0, truncRetries: 0, truncatedTrimmed: 0, groupsCapped: 0, materialChars: 0, genRepaired: 0, stepTruncated: 0 };
  // 见 materialOpsOfUnits：整次组装的 step 截断只记 1 行（次数/序号/cap 汇总）。
  const truncation = { seqs: new Set(), caps: new Set() };
  const minMaterial = Number.isInteger(opts.minMaterialChars) ? opts.minMaterialChars : ASSEMBLE_DEFAULTS.minMaterialChars;
  const affairs = [];
  // 端点停摆/暂停（2026-10-18）：一旦确认是**外部依赖中断**，本次组装整段止损——
  // 不再逐条 affair、逐次尝试去撞 66.2s 墙钟。留痕由接线层每条 turn 记一条
  // `affair-assemble:gen-starved`（record），本函数只置 stats.starved 供上层判定。
  let starvedRun = false;
  // 切分器二选一：**弧划分**（语义，S2d）优先；不给或不合规时回落「块 + op 单元 + 接缝裁定」。
  const arcUnits = Array.isArray(input.arcs) && input.arcs.length > 0 ? unitsFromArcs(input.segments, input.arcs) : null;
  const cut = arcUnits && arcUnits.length > 0
    ? { blocks: [{ index: 0, from: arcUnits[0].from, to: arcUnits[arcUnits.length - 1].to, steps: 0, reason: 'arcs', segments: input.segments }],
        planned: [{ block: null, ops: arcUnits, seam: { seams: [], buckets: [] } }] }
    : planTurnCut(input.segments, opts);
  stats.cutter = arcUnits && arcUnits.length > 0 ? 'arcs' : 'ops';
  stats.blocks = cut.blocks.length;

  for (const p of cut.planned) {
    stats.units += p.ops.length;
    stats.seams += Math.max(0, p.ops.length - 1);
    // 接缝编号是**块内** 1-based；mergeUnitsBySeams 也按块内编号调用 ⇒ 逐块处理，不跨块偏移。
    let merges = [];
    if (typeof input.judge === 'function') {
      for (const bucket of p.seam.buckets) {
        stats.buckets += 1;
        stats.judgeCalls += 1;
        let raw = '';
        // ⚠ 形状契约（2026-10-13）：判据调用同样要经 normalizeGenResult —— 生产接线返回 {text,truncated,doneReason}，
        //   直接 String(obj) 会得到 '[object Object]' ⇒ 每个桶都判「解析失败」⇒ 全部按宁分不并断开（真实长轮实测 16/16 全失败、109 组）。
        try { raw = normalizeGenResult(await input.judge(buildSeamJudgePrompt(bucket, { turn }), bucket)).text; }
        catch (error) {
          // 端点停摆（未投车）：不是接缝判据的问题 ⇒ 整段止损，不再逐桶「全部断开」（2026-10-18）。
          if (genErrorKind(error) === 'starved-skip') { stats.judgeCalls -= 1; starvedRun = true; break; }
          stats.judgeFailed += 1;
          degrade('affair-assemble:seam-judge-threw', '接缝裁定调用抛错，本桶按「全部断开」处理（宁分不并）：' + String(error?.message ?? error).slice(0, 160), { ...meta, layer: 'affair-assemble' });
          continue;
        }
        const jd = parseSeamJudgments(raw, bucket);
        if (!jd.ok) {
          stats.judgeFailed += 1;
          degrade('affair-assemble:seam-judge-parse', '接缝裁定解析失败，本桶按「全部断开」处理（宁分不并）：' + String(jd.error), { ...meta, layer: 'affair-assemble' });
          continue;
        }
        if (jd.dropped.length > 0) degrade('affair-assemble:seam-judge-dropped', '接缝裁定含越界/非法编号，已丢弃：' + jd.dropped.join(','), { ...meta, layer: 'affair-assemble' });
        merges = merges.concat(jd.merges);
      }
      if (starvedRun) break;   // 端点停摆 ⇒ 本块剩余计划不再处理（stats.starved 交上层记一条 gen-starved）
    }
    // S2b：S1 段标记（收束/转向）给出的**硬断开**——二值裁定已被实测证为「全并」，这里用逐段分类的结论盖住它。
    const marks = Array.isArray(input.conclusions) && input.conclusions.length > 0
      ? input.conclusions.map((n) => ({ n, mark: '收束' }))
      : input.goals;
    const forced = forcedBreaksOfUnits(p.ops, marks);
    stats.forcedBreaks += forced.length;
    const applied = applyForcedBreaks(merges, forced);
    if (applied.dropped.length > 0) {
      stats.forcedOverride += applied.dropped.length;
      degrade('affair-assemble:forced-break-overrides-judge', '硬断开覆盖了 S2 的合并裁定：接缝 ' + applied.dropped.map((d) => d.index + '(' + d.why + ')').join(','), { ...meta, layer: 'affair-assemble' });
    }
    const groups = mergeUnitsBySeams(p.ops, applied.merges);
    // 先按 step 数算预算，再让每个 step 分到均等的额度 —— 避免「前面的 step 吃光额度、后面的整段丢失」。
    const build = (unitList) => {
      const totalSteps = unitList.reduce((a, u) => a + (Array.isArray(u?.segments) ? u.segments.length : 0), 0);
      const perStepCap = Math.max(200, Math.floor(cap / Math.max(1, totalSteps)));
      const ops = materialOpsOfUnits(unitList, input.readReasoning, { meta, perStepCap, truncation, logTruncation: false });
      const material = String(assembleTurnMaterialText({ userText: input.userText ?? '', ops })?.text ?? '');
      const bodyChars = ops.reduce((a, o) => a + o.steps.reduce((b, s) => b + String(s.reasoning ?? '').trim().length, 0), 0);
      return { ops, material, bodyChars };
    };
    // **微弧合并**：材料过小的组（实测 131 字符材料 ⇒ 83 字符空话 affair）并进相邻组，不单独成文。
    // 宁可少切一条，也不产出一条由占位撑起来的空话——但合并这个动作本身必须入账，不静默。
    const prepared = groups.map((g) => ({ g, origLen: g.length, ...build(g) }));
    const mergedGroups = [];
    for (const it of prepared) {
      const prev = mergedGroups[mergedGroups.length - 1];
      if (prev && it.material.length < minMaterial) { prev.g = prev.g.concat(it.g); stats.tinyMerged += 1; continue; }
      mergedGroups.push(it);
    }
    if (mergedGroups.length > 1 && mergedGroups[0].material.length < minMaterial) {
      mergedGroups[1].g = mergedGroups[0].g.concat(mergedGroups[1].g);
      mergedGroups.shift();
      stats.tinyMerged += 1;
    }
    // 粒度安全阀（2026-10-13 长轮实测）：判据失败时 S2 按「宁分不并」**全部断开** —— 一个 109 单元的块会切成 109 条 affair，
    // 真实长轮实测单 turn 101 条 affair（均长 321 字符）：既不是事务粒度，也把队列与上下文一起拖垮。
    // 只影响「判据失败」这种退化情形的粒度，判据成功的切分不动；每次合并都入账。
    const maxGroups = Number.isInteger(opts.maxGroupsPerBlock) && opts.maxGroupsPerBlock > 0 ? opts.maxGroupsPerBlock : ASSEMBLE_DEFAULTS.maxGroupsPerBlock;
    if (mergedGroups.length > maxGroups) {
      const before = mergedGroups.length;
      while (mergedGroups.length > maxGroups) {
        const next = [];
        for (let i = 0; i < mergedGroups.length; i += 2) {
          if (i + 1 < mergedGroups.length) { mergedGroups[i].g = mergedGroups[i].g.concat(mergedGroups[i + 1].g); stats.groupsCapped += 1; }
          next.push(mergedGroups[i]);
        }
        mergedGroups.length = 0;
        for (const it of next) mergedGroups.push(it);
      }
      degrade('affair-assemble:groups-capped', '块内分组 ' + before + ' 超过上限 ' + maxGroups + '（判据失败 ⇒ 宁分不并切得过细），已按相邻两两合并到 ' + mergedGroups.length + ' 组', { ...meta, layer: 'affair-assemble' });
    }
    for (const it of mergedGroups) {
      if (it.g.length !== it.origLen) { const again = build(it.g); it.ops = again.ops; it.material = again.material; it.bodyChars = again.bodyChars; }
    }
    if (stats.tinyMerged > 0) {
      degrade('affair-assemble:tiny-group-merged', '材料低于 ' + String(minMaterial) + ' 字符的微弧已并入相邻 affair，共 ' + String(stats.tinyMerged) + ' 次（宁少切不产空话）', { ...meta, layer: 'affair-assemble' });
    }
    for (const it of mergedGroups) {
      const g = it.g;
      stats.groups += 1;
      const affairIndex = affairs.length + 1;
      let material = it.material;
      if (material.length > cap) {
        degrade('affair-assemble:material-truncated', '单条 affair 材料超上限，已截断：' + material.length + ' → ' + cap, { ...meta, layer: 'affair-assemble' });
        material = material.slice(0, cap);
      }
      stats.materialChars += material.length;
      // 「空」的判据是**没有推理正文**，不是字符串为空：assembleTurnMaterialText 在 ops 有 id 时会输出
      // 一行「[操作地图]」占位，那种材料喂给 4B 只会催生空话。这里按正文长度判，绝不静默送占位。
      const bodyChars = it.bodyChars;
      if (material.trim() === '' || bodyChars === 0) {
        stats.genFailed += 1;
        degrade('affair-assemble:empty-material', '某条 affair 没有推理正文（材料只剩余占位），跳过成文不落空行：material=' + material.length + 'ch', { ...meta, layer: 'affair-assemble' });
        continue;
      }
      const prompt = buildSingleAffairPrompt({ material, turn, index: affairIndex, total: mergedGroups.length, prevHdl: affairs[affairs.length - 1]?.hdl });
      // onAffair：审计/观测用的旁路钩子（不改变落库对象形状——material 不写进 affair 本体，避免体积泄漏到持久层）。
      const onAffair = typeof input.onAffair === 'function' ? input.onAffair : (typeof opts.onAffair === 'function' ? opts.onAffair : null);
      const emit = (obj) => { if (onAffair) { try { onAffair({ index: affairIndex, material, affair: obj, group: g }); } catch { /* 观测失败不影响主流程 */ } } };
      if (typeof input.gen !== 'function') { const planned = { hdl: '', turns: [turn], material, materialChars: material.length, opIds: g.map((u) => u?.n), status: 'planned' }; affairs.push(planned); emit(planned); continue; }
      // 成文解析失败是**常态**而非异常：实测（temp=0、seed=42）4B 仍有约 1/4–1/6 次调用吐不出可解析 JSON。
      // 丢一条 affair 的代价远大于重试一次（后台任务、单槽串行），故默认重试 1 次；每次失败都入账。
      // 2026-10-13 追加「未收尾」：done_reason=length 的输出经 JSON 修复后仍会留半个尾项
      // （实测 '执行 curl … --header \'Authorization: Bea'）。截断 ⇒ 升预算重试一次；再截断 ⇒ 裁掉尾项落库 + 入账（不静默）。
      const genRetries = Number.isInteger(opts.genRetries) ? Math.max(0, opts.genRetries) : 1;
      const truncRetries = Number.isInteger(opts.truncationRetries) ? Math.max(0, opts.truncationRetries) : 1;
      const truncScale = Number.isFinite(opts.truncationScale) && opts.truncationScale > 1 ? opts.truncationScale : 2;
      let one = { status: 'error', reason: 'not-run' };
      let threw = false;
      let parseFails = 0;
      let truncFails = 0;
      // 抛错预算独立于解析预算（2026-10-16 告警）：旧实现让 catch 落进下面的 parse，
      // 空 raw ⇒ parseFails 被抛错偷走，且「端点被抢占/超时」被误报成 affair-assemble:gen-parse
      // （账本现场 gen-parse detail 恒为 `len=0 head= tail=`）。见 test/affair-gen-parse-misattrib.test.ts。
      let genThrows = 0;
      const maxAttempts = 1 + genRetries + truncRetries;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        stats.genCalls += 1;
        const ctl = truncFails > 0 ? { numPredictScale: truncScale ** truncFails } : undefined;
        let raw = '';
        try { raw = await input.gen(prompt, affairIndex, attempt, ctl); }
        catch (error) {
          // 端点停摆/熔断「未投车」（2026-10-18）：这不是一次尝试，不记 attempt、不烧第二个 66.2s。
          if (genErrorKind(error) === 'starved-skip') { stats.genCalls -= 1; starvedRun = true; threw = true; break; }
          stats.genFailed += 1;
          genThrows += 1;
          // 重试判据（2026-10-15）：旧实现在这里**无条件 break** ⇒ 一次瞬时中止（4B 侧超时/连接抖动）
          // 就把整条 affair 丢掉，与同文件 genRetries 的既有意图（「丢一条的代价远大于重试一次」）自相矛盾。
          // 实测 2026-10-15 24h：gen-threw 11 条，10 条是 'This operation was aborted'（长轮超时），
          // 其中 2 条发生在解析失败后的第 2 次尝试上 ⇒ 有预算却没用。
          // structural（接不下这份材料）仍立即终态：同形重试必然再撞，不烧 4B。
          // 预算口径（2026-10-16）：抛错只吃 genRetries（不含 truncationRetries）——
          // 截断重试是给「模型吐了但没吐完」的，不该被抛错挪用。
          // 记账口径（2026-10-18，判据 A/B）：**过程 ≠ 结果**。
          //   · 超时/中止/5xx（transient）只是「这一次没成」⇒ `gen-threw-attempt`（record）；
          //   · 端点被外部暂停（paused）⇒ 本轮立即止损 ⇒ remark 后由接线层记 `gen-starved`（record）；
          //   · 只有 structural（ctx 接不下）才是「这条 affair 真的丢」⇒ 保留橙档 `gen-threw`。
          // 旧口径把 3 次尝试各记一条橙行 ⇒ 一次端点停摆被读成「多次故障」（2026-10-18 告警的假规模）。
          const kind = genErrorKind(error);
          const structural = kind === 'structural';
          const giveUp = structural || genThrows > genRetries;
          if (kind === 'paused') starvedRun = true;      // 外部暂停：本轮不再试（重试只会 503，且各记一条）
          if (giveUp || starvedRun) threw = true;
          const code = structural ? 'affair-assemble:gen-threw' : 'affair-assemble:gen-threw-attempt';
          const stage = structural ? '终态' : (giveUp ? '可重试但预算已尽' : '可重试');
          degrade(code, '成文调用抛错（第 ' + (attempt + 1) + ' 次，' + stage + (starvedRun ? '；端点暂停/停摆⇒本轮止损' : '')
            + '，kind=' + kind + '）：' + String(error?.message ?? error).slice(0, 160),
            { ...meta, layer: 'affair-assemble', detail: 'kind=' + kind + ' attempt=' + (attempt + 1) });
          if (giveUp || starvedRun) break;
          continue;   // ← 关键：抛错后不得把空 raw 送进 parse（否则误报 gen-parse 并偷走解析预算）
        }
        const norm = normalizeGenResult(raw);
        one = parseSingleAffair(norm.text, turn);
        if (one.status === 'ok' && one.repaired) {
          stats.genRepaired += 1;
          degrade('affair-assemble:gen-repaired', '成文 JSON 畸形（' + one.repaired + '），修复后解析成功（未重试、未丢弃）', { ...meta, layer: 'affair-assemble' });
        }
        // (a) 解析成功且已收尾 ⇒ 收工
        if (one.status === 'ok' && !norm.truncated) break;
        // (b) 解析成功但**未收尾** ⇒ 升预算重试；预算用尽则裁尾项落库
        if (one.status === 'ok' && norm.truncated) {
          stats.truncated += 1;
          if (truncFails < truncRetries) {
            truncFails += 1;
            stats.truncRetries += 1;
            degrade('affair-assemble:gen-retry-truncated', '成文未收尾（done_reason=' + (norm.doneReason || 'length') + '），升 ' + String(truncScale ** truncFails) + '× 预算重试（第 ' + (attempt + 2) + ' 次）', { ...meta, layer: 'affair-assemble' });
            continue;
          }
          const trimmed = trimTruncatedTail(one.affair);
          if (trimmed === null) { one = { status: 'error', reason: 'truncated-empty' }; break; }
          stats.truncatedTrimmed += 1;
          degrade('affair-assemble:gen-truncated-trimmed', '成文未收尾且重试已尽，裁掉末项后落库：' + trimmed.dropped.slice(0, 200), { ...meta, layer: 'affair-assemble' });
          one = { ...one, affair: trimmed.affair };
          break;
        }
        // (c) 解析失败（含空 OODA）
        stats.genFailed += 1;
        parseFails += 1;
        const noBudget = parseFails > genRetries;
        degrade(noBudget ? 'affair-assemble:gen-parse' : 'affair-assemble:gen-retry',
          (noBudget ? '成文解析失败/空 OODA，本条不落库（已重试尽）：' : '成文解析失败，重试：') + String(one.reason),
          // 报警必须**可诊断**（2026-10-13）：只写 'no-json' 无法判断是模型坏还是解析器缺点，
          // 这里带上长度与首尾原文（截断），事后不必重跑就能定位。
          { ...meta, layer: 'affair-assemble', detail: 'len=' + String(norm.text.length) + ' head=' + String(norm.text).slice(0, 300) + ' tail=' + String(norm.text).slice(-150) });
        if (noBudget) break;
      }
      if (threw || one.status !== 'ok') { if (starvedRun) break; continue; }   // 端点停摆 ⇒ 本块剩余组不再投车
      if (one.extra > 0) degrade('affair-assemble:gen-extra-affairs', '单条 affair 的成文里多出了 ' + one.extra + ' 条，已丢弃（本路径一次只落一条）', { ...meta, layer: 'affair-assemble' });
      const done = { ...one.affair, materialChars: material.length, opIds: g.map((u) => u?.n), status: 'ok' };
      affairs.push(done);
      emit(done);
    }
  }
  // 单次组装汇总（2026-10-28）：原先每个 unit/每个组各写一条 step-truncated，
  // 线上 7 天 3,410 行/424 轮（63% 的降级流水），淹掉真告警。现在这里是唯一写入点。
  stats.stepTruncated = truncation.seqs.size;
  if (truncation.seqs.size > 0) {
    const caps = [...truncation.caps].sort((a, b) => a - b).join(',');
    degrade('affair-assemble:step-truncated',
      '按 step 预算砍了 ' + String(truncation.seqs.size) + ' 个 step 的推理正文（保留头+尾；单次组装汇总）',
      { ...meta, layer: 'affair-assemble', detail: 'perStepCap=' + caps + '; shortened=' + String(truncation.seqs.size) });
  }
  if (starvedRun) stats.starved = 1;
  return { turn, version: AFFAIR_ASSEMBLE_VERSION, affairs, stats };
}
