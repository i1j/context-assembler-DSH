/**
 * lib/affair-seg.js — affair 切分链的 S0（代码段化）+ S1（段目标归纳）接口。
 *
 * 设计口径：DESIGN-AFFAIR-LAYER-2026-10-12.md §13.3（S0–S4）。本文件只负责 S0 与 S1 的**纯函数**部分：
 *   - S0 段化：turn 事件流 → 段表（零 LLM）。段 = 一个含 reasoning 的 assistant/message（= 一个 step）。
 *   - S1：段首窗口 W → prompt（LLM 归纳每段目标）；LLM 调用由调用方注入，保持可单测。
 * S2/S3（轨迹分组、接缝复核）与 OODA 生成不在本文件。
 *
 * 依据（§13.6 实测，12 会话 / 469 turn）：段数 p50=8 / p90=44；段首 W=200 时每 turn p50=1600 字符。
 */
import { cleanReasoningText, normalizeWhitespace } from './reason-clean.js';
import { DEFAULT_MAX_OP_SIZE, firstSentence, isPivot } from './op-split.js';

const NL = String.fromCharCode(10);

/** 段首窗口字符数（§13.3 S1 口径；W 最终取值待 §13.7-3 实测，此处先固定 200） */
export const SEG_WINDOW_CHARS = 200;
/** 段目标字数上限 */
export const SEG_GOAL_MAX_CHARS = 30;
/** 段标记取值 */
export const SEG_MARKS = Object.freeze(['推进', '转向', '收束']);

/** 从 message.content 块数组取 reasoning 原文 */
function reasoningOf(blocks) {
  const parts = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && b.type === 'reasoning' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('');
}

/** 从 message.content 块数组取工具名 */
function toolsOf(blocks) {
  const out = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && b.type === 'tool-call' && typeof b.name === 'string' && b.name) out.push(b.name);
  }
  return out;
}

/** 一级清洗后的紧凑文本（段窗口共用一次清洗） */
function cleanedOf(reasoning) {
  // cleanReasoningText 返回 {text, stats}；它按 §12.9 口径丢掉「无具体宾语的导航动作句」，
  // 但保留带具体目标的动作句（`Let me implement X` 会被留下）——段窗口正需要后者。
  return normalizeWhitespace(cleanReasoningText(String(reasoning ?? '')).text).replace(/\s+/g, ' ').trim();
}

/** 段首窗口：先一级清洗（去工具回显/围栏/路径），再取前 N 字符 */
export function segWindowOf(reasoning, window = SEG_WINDOW_CHARS) {
  return cleanedOf(reasoning).slice(0, Math.max(0, window));
}

/**
 * 段首 + 段尾窗口（S2 接缝裁定要「前段收束 + 后段开场」，见 lib/affair-seam.js）。
 * @returns {{head:string, tail:string, chars:number}}

/** 取用户消息文本（用于块边界留痕；不参与 prompt 构造） */
function userTextOf(e) {
  const c = e?.data?.content ?? e?.data?.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((x) => (typeof x === 'string' ? x : (x?.text || ''))).join('');
}

/**
 * affair 路径的**段**（S0 段表元素）：一个带推理的 step 及其窗口/工具/插话标记。
 * `n` 是轮内 1 起的段号，切点/弧划分/收口选点全部按它对齐；其余字段按需存在
 * （切块/分单元只看 n/boundary/afterUser/seq/tools，单测夹具可以只给这几项）。
 * @typedef {{n:number, turn?:number, seq?:(number|null), reasoningChars?:number, window?:string,
 *   tools?:string[], afterUser?:boolean, userText?:string, boundary?:(string|null)}} AffairSegment
 */

/**
 * S0：turn 事件流 → 段表。**零 LLM、零 IO**。
 *
 * `afterUser` = 本段之前有轮内用户插话（user/message）——这是 §25 实测确认的**粗切块标志**：
 * 实测 20 个真实 turn，18 个有轮内插话，块数 p50=3 / p90=6；抽检 4f520f4f turn 8 的 4 次插话，
 * 每次都伴随任务语境切换（换方向 / 新调研 / 下指令 / 质疑转向）。相比之下 tool↔推理 类型切换
 * 平均只有 0.3 次/turn（DSH 几乎每步都调工具）⇒ 该标志**已证伪**，不得用作粗切块依据。
 * @param {Array<object>} events 会话事件（JSONL 行解析后的对象数组）
 * @param {number} turn 目标轮次
 * @param {{window?:number, keepUserText?:boolean}} [opts]
 * @returns {Array<{n:number,turn:number,seq:number|null,reasoningChars:number,window:string,tools:string[],afterUser:boolean,userText:string}>}
 */
export function segWindowsOf(reasoning, window = SEG_WINDOW_CHARS) {
  const w = Math.max(0, window);
  const s = cleanedOf(reasoning);
  return { head: s.slice(0, w), tail: s.slice(Math.max(0, s.length - w)), chars: s.length };
}

/**
 * @param {Array<object>} events 会话事件
 * @param {number} turn 目标轮次
 * @param {{window?:number, keepUserText?:boolean}} [opts]
 */
export function segmentsOfTurn(events, turn, opts = {}) {
  const window = Number.isInteger(opts.window) && opts.window > 0 ? opts.window : SEG_WINDOW_CHARS;
  const out = [];
  let n = 0;
  let pendingAfterUser = false;   // 边界标记（与 userText 解耦：不留文本时也必须能判「有插话」）
  let pendingUserText = '';
  for (const e of Array.isArray(events) ? events : []) {
    if (!e) continue;
    const evTurn = e?.data?.turn;
    if (e.type === 'user/message') {
      if (evTurn !== undefined && Number(evTurn) !== Number(turn)) continue;
      if (e?.data?.source?.kind !== 'user') continue;
      pendingAfterUser = true;
      // 同一段前多次插话：只留最后一次的文本
      pendingUserText = opts.keepUserText === true ? userTextOf(e).slice(0, 200) : '';
      continue;
    }
    if (e.type !== 'assistant/message') continue;
    if (Number(evTurn) !== Number(turn)) continue;
    const reasoning = reasoningOf(e?.data?.message?.content);
    if (reasoning.trim() === '') continue;
    n += 1;
    const seq = Number.isInteger(e?.seq) ? e.seq : (Number.isInteger(e?.data?.seq) ? e.data.seq : null);
    const win = segWindowsOf(reasoning, window);
    out.push({
      n, turn: Number(turn), seq, reasoningChars: reasoning.length,
      window: win.head, tail: win.tail, cleanedChars: win.chars, tools: toolsOf(e?.data?.message?.content),
      // boundary 精确区分「开启本轮的轮首用户消息」与「轮内的用户插话」——
      // 只有后者才是块边界（轮首不算「切」，它是整轮的开头）。实测 316 个真实 turn：
      // 轮首 316 次（每个 turn 一次）、轮内插话仅 22 次 ⇒ **插话是强边界但稀疏**，主力靠尺寸兜底。
      boundary: n === 1 ? 'turn-start' : (pendingAfterUser ? 'user-insert' : null),
      afterUser: pendingAfterUser,
      userText: pendingUserText,
    });
    pendingAfterUser = false;
    pendingUserText = '';
  }
  return out;
}

/**
 * S2 的**判定单元**：把段（step）聚回 **op**（操作功能块）。
 *
 * 为什么必须有这一步：§12 的机制是「op 层宁多切已自动满足，affair 层的全部工作 = 在候选接缝上做合并裁定」。
 * 若直接在 step 之间判接缝，单元粒度太细 ⇒ 实测变成「每 step 一条 affair」（28 段 → 25–28 条），
 * 这是**过度切分**，不是切分。复用 op-split 的既有判据（F2 pivot / F3 无工具 / F4 尺寸上限）聚 op，
 * 接缝数才回到 §12.2 实测的量级（≈9.8/turn）。
 * @param {AffairSegment[]} segments segmentsOfTurn 的输出
 * @param {{maxOpSize?:number}} [opts]
 * @returns {Array<{n:number, from:number, to:number, steps:number, head:string, tail:string, tools:string[], segments:AffairSegment[]}>}
 */
export function opsOfSegments(segments, opts = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const maxOpSize = Number.isInteger(opts.maxOpSize) && opts.maxOpSize > 0 ? opts.maxOpSize : DEFAULT_MAX_OP_SIZE;
  const ops = [];
  let cur = [];
  const flush = () => {
    if (cur.length === 0) return;
    const tools = [];
    for (const s of cur) for (const t of (Array.isArray(s.tools) ? s.tools : [])) if (!tools.includes(t)) tools.push(t);
    // head 取首段开场，tail 取末段收束——正是 §12.4 的「前 op 收束 + 后 op 开场」材料口径
    ops.push({
      n: ops.length + 1, from: cur[0].n, to: cur[cur.length - 1].n, steps: cur.length,
      head: String(cur[0].window ?? ''), tail: String(cur[cur.length - 1].tail ?? cur[cur.length - 1].window ?? ''),
      tools, segments: cur,
    });
    cur = [];
  };
  for (const s of list) {
    const seg = {
      tools: Array.isArray(s?.tools) ? s.tools : [],
      firstSentence: firstSentence(String(s?.window ?? '')),
    };
    const shouldSplit = cur.length > 0 && shouldSplitByOpRule(cur.length, seg, maxOpSize);
    if (shouldSplit) flush();
    cur.push(s);
  }
  flush();
  return ops;
}

/** op 切分判据（复用 op-split 的 F2/F3/F4；F5 结果字符在段表里没有原文，交由 op 层既有实现处理） */
function shouldSplitByOpRule(opSteps, nextStep, maxOpSize) {
  if (opSteps >= maxOpSize) return true;
  if (nextStep.tools.length === 0) return true;
  return isPivot(nextStep.firstSentence);
}

/** 块切分默认上限：块内 step 数超过它就在块内再切（§25 实测 step p50≈246/turn，max 1628）。 */
export const BLOCK_MAX_STEPS = 40;

/**
 * S1.5 粗切块：段表 → 块表。**零 LLM、零 IO**。
 *
 * 动机（用户 2026-10-13 指令）：「先简单地根据明显的标志将 turn 切割成包含若干 affair 的不同块，
 * 每块内不必只有唯一的 affair」——先粗分、块内再判接缝，不必一次把整个 turn 判完。
 *
 * 切块依据（§25 实测，**316 个真实 turn**，全量非采样）：
 *   1. **轮内用户插话**（段上的 boundary='user-insert'）——强边界但**稀疏**：316 个 turn 里只出现 22 次
 *      （抽检 4f520f4f turn 8 的 4 次插话全部对应语境切换：换方向 / 新调研 / 下指令 / 质疑转向）。
 *   2. **块内 step 数上限**（maxStepsPerBlock，默认 40）——**主力**：上述实测尺寸兜底切出 143 块
 *      （step p50=13 / p90=55 / max=1617 ⇒ 小轮根本不需要切，长尾才需要）。
 *   3. tool↔推理 类型切换**不作为依据**：实测 0.3 次/turn（DSH 几乎每步都调工具），已证伪。
 *
 * 块间边界**默认断开**（宁分不并）：用户插话本身就是强边界，不送 LLM 复核 ⇒ 省一次调用，也让失败局部化。
 * @param {AffairSegment[]} segments segmentsOfTurn 的输出
 * @param {{maxStepsPerBlock?:number}} [opts]
 * @returns {Array<{index:number, from:number, to:number, steps:number, reason:'turn-start'|'user'|'size', segments:AffairSegment[]}>}
 */
export function blocksOfTurn(segments, opts = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const maxSteps = Number.isInteger(opts.maxStepsPerBlock) && opts.maxStepsPerBlock > 0 ? opts.maxStepsPerBlock : BLOCK_MAX_STEPS;
  const blocks = [];
  let cur = [];
  let reason = 'turn-start';
  const flush = () => {
    if (cur.length === 0) return;
    blocks.push({ index: blocks.length, from: cur[0].n, to: cur[cur.length - 1].n, steps: cur.length, reason, segments: cur });
    cur = [];
  };
  for (const s of list) {
    if (cur.length > 0 && s?.boundary === 'user-insert') { flush(); reason = 'user'; }
    cur.push(s);
    if (cur.length >= maxSteps) { flush(); reason = 'size'; }
  }
  flush();
  return blocks;
}

/**
 * S1 prompt：段首窗口 → 每段一句当前目标 + 标记（只有窗口进 prompt，不整段进，§13.4）。
 * @param {Array<object>} segments segmentsOfTurn 的输出
 * @param {{turn?:number}} [opts]
 * @returns {string}
 */
export function buildSegmentGoalPrompt(segments, opts = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const turn = Number.isInteger(opts.turn) ? String(opts.turn) : '?';
  const lines = [
    '你在读一个 agent 在 turn ' + turn + ' 内的推理流。下面是各段推理的**开头 ' + String(SEG_WINDOW_CHARS) + ' 字**（段号 + 文本）。',
    '为**每一段**归纳一句「这一段当前正在追求的目标」：',
    '- 目标写「在做什么 / 要拿到什么」，不写怎么做；不写「分析代码」「继续处理」这类空话；',
    '- 若该段把前面某件事收口了，标记 收束；若换了方向，标记 转向；否则 推进；',
    '- 不超过 ' + String(SEG_GOAL_MAX_CHARS) + ' 字，中文。',
    '',
    '只输出一个严格 JSON 对象，不要围栏、不要解释：',
    '{"segments":[{"n":1,"goal":"...","mark":"推进"}]}',
    // 实测（2026-10-13）：只给 1 段时，4B 会自行续写到 5–6 段（编造）。必须把段数写成硬约束。
    '本 turn 恰好 **' + String(list.length) + ' 段**。必须输出恰好 **' + String(list.length) + '** 项，段号 1..' + String(list.length) + ' 各出现一次：',
    '不得多写、不得少写、不得跳号、不得编造没给出的段。',
    '',
    '【各段开头】',
  ];
  for (const s of list) lines.push('[' + String(s.n) + '] ' + String(s.window ?? ''));
  return lines.join(NL);
}

/**
 * S1 解析：严格 JSON → 规范化目标表；容忍围栏/前后说明，但**不编造段号**。
 * @param {string} text 模型输出
 * @param {number} expectedCount 期望段数
 * @returns {{ok:boolean, goals:Array<{n:number,goal:string,mark:string}>, missing:number[], extra:number[],
 *   reason:string, outOfRange?:number}}
 */
export function parseSegmentGoals(text, expectedCount) {
  const raw = String(text ?? '');
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, goals: [], missing: [], extra: 0, reason: 'no-json' };
  let obj = null;
  try { obj = JSON.parse(m[0]); } catch { return { ok: false, goals: [], missing: [], extra: 0, reason: 'bad-json' }; }
  const arr = Array.isArray(obj?.segments) ? obj.segments : null;
  if (!arr) return { ok: false, goals: [], missing: [], extra: 0, reason: 'no-segments' };
  const goals = [];
  const seen = new Set();
  let dup = 0;
  let outOfRange = 0;
  for (const it of arr) {
    const n = Number(it?.n);
    const goal = String(it?.goal ?? '').replace(/\s+/g, ' ').trim();
    // 段号不在 1..expectedCount ⇒ **编造**（实测：只给 1 段时 4B 会续写到 5–6 段）。必须单列，
    // 不能并进 dup，否则「编造」会被算成格式成功。
    if (!Number.isInteger(n) || n < 1 || n > expectedCount) { outOfRange += 1; continue; }
    if (goal === '') { dup += 1; continue; }
    if (seen.has(n)) { dup += 1; continue; }
    seen.add(n);
    const mark = SEG_MARKS.includes(String(it?.mark ?? '').trim()) ? String(it.mark).trim() : '推进';
    goals.push({ n, goal: [...goal].slice(0, SEG_GOAL_MAX_CHARS).join(''), mark });
  }
  goals.sort((a, b) => a.n - b.n);
  const missing = [];
  for (let i = 1; i <= expectedCount; i += 1) if (!seen.has(i)) missing.push(i);
  return {
    // ok = **严格合规**（每段恰好一次、无编造、无重复）。调用方可据 missing/outOfRange/extra 做降级，
    // 但任何一处不符都不算合规——统计口径必须严，否则"编造"会被算成成功。
    ok: goals.length === expectedCount && missing.length === 0 && outOfRange === 0 && dup === 0,
    goals, missing, extra: dup, outOfRange, reason: 'ok',
  };
}
/* ---------------------------------------------------------------------------
 * S2c：**收口选点**（2026-10-13，§27.9）
 *
 * 为什么不是 S1 的逐段标记：同批 turn 上 4B 的 mark **6/6 全是「推进」**——它不愿把任何一段叫作收束，
 * 于是硬断开拿不到信号。换成**选点任务**（「哪些段结束时前面的问题有了结论」⇒ 报段号）后，
 * 同一个模型立刻给出非空且正确的集合（69c305bf/5 → [9]；92def0c3/4 → [5]，理由里明确点出
 * 「第 6 段开始讨论新的话题」）。**任务形式比指令措辞更决定成败**。
 *
 * prompt 形态是实测出来的：一旦加「可以是 0 个 / 不要凑数 / 不要围栏」等约束，该 4B 会**返回空串**；
 * 保持最短版本（三行 + 段列表）才稳定产出。改这个 prompt 必须重新实测，不要凭直觉加规则。
 * ------------------------------------------------------------------------- */

/** S2c prompt：最短形态（实测：加约束会返回空串） */
export function buildConclusionPrompt(segments, opts = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const turn = Number.isInteger(opts.turn) ? String(opts.turn) : '?';
  const lines = [
    '你在读一个 agent 在 turn ' + turn + ' 内的推理流（每段 200 字开头）。',
    '请找出**把某个问题收口的位置**：这一段结束时，前面的问题已经有了结论。',
    '只输出一个严格 JSON 对象：{"conclusions":[3,6],"reason":"..."}',
    '本 turn 恰好 ' + String(list.length) + ' 段。',
    '',
    '【各段开头】',
  ];
  for (const s of list) lines.push('[' + String(s.n) + '] ' + String(s.window ?? ''));
  return lines.join(NL);
}

/**
 * S2c 解析：严格 JSON → 合法段号集合（越界/重复/非整数一律丢弃并留痕；空集合是合法答案）。
 * @returns {{ok:boolean, conclusions:number[], reason:string, dropped:Array<number|string>, error:string|null}}
 */
export function parseConclusions(text, expectedCount) {
  const count = Number.isInteger(expectedCount) ? expectedCount : 0;
  const raw = String(text ?? '');
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, conclusions: [], reason: '', dropped: [], error: 'no-json' };
  let obj = null;
  try { obj = JSON.parse(m[0]); } catch (error) { return { ok: false, conclusions: [], reason: '', dropped: [], error: 'bad-json:' + String(error?.message ?? error).slice(0, 60) }; }
  const arr = Array.isArray(obj?.conclusions) ? obj.conclusions : null;
  if (arr === null) return { ok: false, conclusions: [], reason: '', dropped: [], error: 'no-conclusions' };
  const out = []; const dropped = []; const seen = new Set();
  for (const v of arr) {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
    if (!Number.isInteger(n) || n < 1 || n > count || seen.has(n)) { dropped.push(v); continue; }
    seen.add(n); out.push(n);
  }
  out.sort((a, b) => a - b);
  return { ok: true, conclusions: out, reason: typeof obj?.reason === 'string' ? obj.reason.slice(0, 200) : '', dropped, error: null };
}
/* ---------------------------------------------------------------------------
 * S2d：**划分任务**（2026-10-13，§27.11）
 *
 * 实测对比（同批 5 个 turn，6–23 段，heretic，temp=0/seed=42/num_predict=1024）：
 *   - 收口选点（§27.9）：合规 5/5，但每 turn 只给 1–2 个断点（偏保守）；
 *   - **划分任务**：合规 4/5，平均 **6.75 条弧**，且要求"连续不重叠覆盖 1..N" ⇒ 模型无法回避承诺。
 *
 * ⚠ 两个实测坑：
 *   1. **num_predict 必须 ≥1024**：512 时较长 prompt（≥12 段）会返回**空串**（done_reason 可能仍是 stop），
 *      不是任务形式的问题，是 token 被思考吃光。
 *   2. 划分切点只有 **5/23** 落在 opsOfSegments 的 op 边界上 ⇒ 代码的 op 单元并不等于语义弧，
 *      用弧当切分单元时要按**段**重组单元（unitsFromArcs），不能硬套 op。
 * ------------------------------------------------------------------------- */

/**
 * 弧 → op 形状的单元（供 assembleTurnAffairs / materialOpsOfUnits 复用）。
 * 为什么能这样：单元只承载 segments[] 与 head/tail/tools，materialOpsOfUnits 按段读 seq，与 op 来源无关。
 * @param {Array<object>} segments segmentsOfTurn 的输出
 * @param {Array<[number,number]>} arcs parseArcs 的输出
 */
export function unitsFromArcs(segments, arcs) {
  const list = Array.isArray(segments) ? segments : [];
  const out = [];
  for (const [x, y] of Array.isArray(arcs) ? arcs : []) {
    const segs = list.filter((s) => Number(s?.n) >= x && Number(s?.n) <= y);
    if (segs.length === 0) continue;
    const tools = [];
    for (const s of segs) for (const t of (Array.isArray(s.tools) ? s.tools : [])) if (!tools.includes(t)) tools.push(t);
    out.push({
      n: out.length + 1, from: x, to: y, steps: segs.length,
      head: String(segs[0]?.window ?? ''), tail: String(segs[segs.length - 1]?.tail ?? segs[segs.length - 1]?.window ?? ''),
      tools, segments: segs, source: 'arc',
    });
  }
  return out;
}

/** 弧粒度下限（段）：同一轮 5 片实测弧数 6/10/17/40 —— 片 2 给出 40 条 1–2 段微弧（§28.10.2）。
 *  这个下限只写进 prompt 让模型自己收口，**不在代码里合并模型给出的弧**（合并＝覆盖模型判断，需另议）。 */
export const ARC_MIN_SEGMENTS = 3;

/** S2d prompt：划分任务（连续不重叠覆盖全部段） */
export function buildArcPrompt(segments, opts = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const turn = Number.isInteger(opts.turn) ? String(opts.turn) : '?';
  const minLen = Number.isInteger(opts.minArcSegments) ? opts.minArcSegments : ARC_MIN_SEGMENTS;
  const n = list.length;
  const upper = n > 0 ? Math.max(1, Math.ceil(n / minLen)) : 0;
  const lines = [
    // 纠正性重问（2026-10-13 实测坑）：64 段片上模型会吐出等距格点 [1,10]…[101,110] 再补一条 [111,64]，
    //   temp=0/seed 固定下**原样重问必然同一答案**，所以重问必须把上次的错误判据摆进 prompt。
    ...(opts.retryOf ? ['**上一次回答无效（' + String(opts.retryOf).slice(0, 120) + '）**：编号只能取 1..' + String(n)
      + '，不得出现超过 ' + String(n) + ' 的编号，也不要用等距格点（例如每 10 段一条）。请重新划分。'] : []),
    '你在读一个 agent 在 turn ' + turn + ' 内的推理流（每段 200 字开头）。',
    '请把它切成若干**操作弧**：一条弧 = 从提出/接手一个问题，到这个问题有了结论（确认事实 / 选定方案 / 给出判断）。',
    '**粒度**：一条弧通常覆盖 ' + String(minLen) + ' 段以上；不要一段一弧，也不要把整片当成一条弧。',
    '本片 ' + String(n) + ' 段 ⇒ 弧数通常在 ' + String(Math.max(1, Math.floor(upper / 2))) + '–' + String(upper) + ' 条之间。',
    '输出每条弧覆盖的段号区间。区间必须**连续、不重叠、合起来恰好覆盖 1..' + String(n) + '**（不得跳号、不得漏段）。',
    '只输出一个严格 JSON 对象：{"arcs":[[1,4],[5,9]],"reason":"..."}',
    '本 turn 恰好 ' + String(n) + ' 段。',
    '',
    '【各段开头】',
  ];
  for (const s of list) lines.push('[' + String(s.n) + '] ' + String(s.window ?? ''));
  return lines.join(NL);
}

/**
 * 判定「等距格点式」弧划分（2026-10-13 实测）：模型在给不出语义弧时会按固定步长切（如 64 段给
 * [1,10]…[51,60],[61,64]）。它**格式合规**（parseArcs 通过），但切点与语义无关。
 * 这里只做**识别并入账**，不改行为——是否改判要等有对照数据再定。
 * @returns {{uniform:boolean, span:number|null}}
 */
export function isUniformLattice(arcs) {
  const list = Array.isArray(arcs) ? arcs : [];
  if (list.length < 4) return { uniform: false, span: null };
  const lens = list.slice(0, -1).map(([x, y]) => y - x + 1);   // 末条常是余数，不参与判定
  const first = lens[0];
  return { uniform: lens.every((v) => v === first), span: first };
}

/**
 * S2d 解析：必须是**合法划分**（从 1 起、连续、无重叠、恰好覆盖到 count）。
 * 任何不合法 ⇒ ok=false（调用方回落到选点/接缝路径），不做「尽力修补」——修补出来的边界是编造。
 * @returns {{ok:boolean, arcs:Array<[number,number]>|null, reason:string, error:string|null,
 *   repaired?:'tail'}}  repaired='tail' 表示尾段一格修复已生效（调用方须入账）
 */
export function parseArcs(text, expectedCount) {
  const count = Number.isInteger(expectedCount) ? expectedCount : 0;
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, arcs: null, reason: '', error: 'no-json' };
  let obj = null;
  try { obj = JSON.parse(m[0]); } catch (error) { return { ok: false, arcs: null, reason: '', error: 'bad-json:' + String(error?.message ?? error).slice(0, 60) }; }
  const arr = Array.isArray(obj?.arcs) ? obj.arcs : null;
  if (!arr || arr.length === 0) return { ok: false, arcs: null, reason: '', error: 'no-arcs' };
  let cur = 1;
  const arcs = [];
  for (const a of arr) {
    if (!Array.isArray(a) || a.length !== 2) return { ok: false, arcs: null, reason: '', error: 'bad-item' };
    const x = Number(a[0]); const y = Number(a[1]);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x !== cur || y < x) return { ok: false, arcs: null, reason: '', error: 'not-partition@' + String(x) + '-' + String(y) + ':expected-from-' + String(cur) };
    arcs.push([x, y]); cur = y + 1;
  }
  // 尾段一格修复（2026-10-13 实测）：31 段时模型稳定给出 1..30 的划分（reason 里还自称「31 个段」），
  //   整片因此判失败、回落 op/接缝路径（更细且更慢）。缺口**恰是最后一段**时把末弧延到 count 即可；
  //   中间有洞仍判失败 —— 不能瞎补。修复动作由调用方入账。
  if (cur === count && arcs.length > 0) {
    arcs[arcs.length - 1] = [arcs[arcs.length - 1][0], count];
    return { ok: true, arcs, reason: (typeof obj?.reason === 'string' ? obj.reason.slice(0, 200) : ''), error: null, repaired: 'tail' };
  }
  if (cur !== count + 1) return { ok: false, arcs: null, reason: '', error: 'not-cover:end=' + String(cur - 1) + ':want=' + String(count) };
  return { ok: true, arcs, reason: typeof obj?.reason === 'string' ? obj.reason.slice(0, 200) : '', error: null };
}
