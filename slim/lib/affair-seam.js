/**
 * lib/affair-seam.js — affair 切分链的 S2（接缝裁定）。依据 DESIGN-AFFAIR-LAYER-2026-10-12.md §12.4 / §13.3。
 *
 * 机制（用户 2026-10-12 裁定）：**判定落在「接缝」上**——接缝 = 前单元收束 + 后单元开场，按序编号；
 * LLM 只读接缝邻域（不读整轮），逐个接缝做二值判断，**index 引用、理由必填、默认全不合并（宁分不并）**；
 * 代码负责：材料构造（硬锚钉死）、越界/非相邻/重复校验、分桶、按裁定合并。
 *
 * 本文件是**纯函数**层（零 LLM、零 IO）：LLM 调用由调用方注入，便于离线实测与单测。
 *
 * 为什么不让 LLM 读整轮：§12.2 实测整轮 reasoning p50 8.7k tok、一半以上超 8k ⇒「把一轮读进来再切」
 * 不可行；只能「代码先给候选接缝，LLM 只读邻域」。这也正是 S1.5 粗切块存在的意义（把邻域装进预算）。
 */

/** 接缝邻域窗口：前后各取多少字符（§12.4 口径 200–400；默认 200，实测每接缝 ≈ 400 字符 ≈ 200 tok） */
export const SEAM_WINDOW_CHARS = 200;
/**
 * 单次调用最多判多少接缝；超过则分桶、**桶间接缝强制断开**（宁分不并）。
 *
 * 2026-10-13 实测把默认从 24 降到 8：同 4 个真实 turn 上
 *   cap=24：合规 50–100% 且判定**双峰**（要么 0 合并、要么全合并 ⇒ 整轮 1 条 affair）；
 *   cap=8 ：合规 **9/9（100%）**，affairs 9/7/8/3（平均 6.75）；
 *   cap=4 ：合规 **17/17（100%）**，affairs 8/4/5/6（平均 5.75）。
 * 接缝数 p50=4 ⇒ cap=8 时多数 turn 仍是**一次调用**，只有长尾分桶（p90=17 → 3 桶）。
 */
export const SEAM_MAX_COUNT = 8;

/** 取文本尾部（收束） */
export function seamTail(text, window = SEAM_WINDOW_CHARS) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= window ? s : s.slice(s.length - window);
}

/** 取文本首部（开场） */
export function seamHead(text, window = SEAM_WINDOW_CHARS) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.slice(0, window);
}

/**
 * 接缝材料：前单元收束（尾） + 后单元开场（首） + 两侧工具名。**硬锚由代码钉死**，LLM 不做定位。
 * @param {object} prev 前单元 {window?,text?,tail?,tools?}
 * @param {object} next 后单元 {window?,text?,head?,tools?}
 * @param {{index?:number, window?:number}} [opts]
 */
export function seamMaterialOf(prev, next, opts = {}) {
  const window = Number.isInteger(opts.window) && opts.window > 0 ? opts.window : SEAM_WINDOW_CHARS;
  const prevText = prev?.tail !== undefined ? prev.tail : (prev?.window ?? prev?.text ?? '');
  const nextText = next?.head !== undefined ? next.head : (next?.window ?? next?.text ?? '');
  return {
    index: Number.isInteger(opts.index) ? opts.index : 0,
    prevTail: seamTail(prevText, window),
    nextHead: seamHead(nextText, window),
    prevTools: Array.isArray(prev?.tools) ? prev.tools.slice(0, 4) : [],
    nextTools: Array.isArray(next?.tools) ? next.tools.slice(0, 4) : [],
  };
}

/**
 * 候选接缝：unit 序列的相邻对。n 个单元 ⇒ n−1 个接缝，编号**从 1 开始**（与 LLM 输出对齐）。
 * @param {Array<object>} units
 * @param {{window?:number}} [opts]
 */
export function seamsOfUnits(units, opts = {}) {
  const list = Array.isArray(units) ? units : [];
  const out = [];
  for (let i = 1; i < list.length; i += 1) out.push(seamMaterialOf(list[i - 1], list[i], { index: out.length + 1, window: opts.window }));
  return out;
}

/**
 * 分桶：接缝数 > maxSeams 时按序切成桶；**桶间接缝强制断开**（不送判定、恒不合并）。
 * @returns {{buckets:Array<Array<object>>, breaks:number[]}} breaks = 桶间那道接缝的 index
 */
export function bucketSeams(seams, maxSeams = SEAM_MAX_COUNT) {
  const list = Array.isArray(seams) ? seams : [];
  const cap = Number.isInteger(maxSeams) && maxSeams > 0 ? maxSeams : SEAM_MAX_COUNT;
  const buckets = [];
  for (let i = 0; i < list.length; i += cap) buckets.push(list.slice(i, i + cap));
  const breaks = [];
  for (const b of buckets) if (b.length > 0 && b[b.length - 1].index < list.length) breaks.push(b[b.length - 1].index);
  return { buckets, breaks };
}

/**
 * S2 prompt：只放接缝邻域（不读整轮）。默认全不合并，理由是「宁分不并」。
 * @param {Array<object>} seams seamsOfUnits 的输出（应为**同一个桶**）
 * @param {{turn?:number}} [opts]
 */
export function buildSeamJudgePrompt(seams, opts = {}) {
  const list = Array.isArray(seams) ? seams : [];
  const turn = Number.isInteger(opts.turn) ? String(opts.turn) : '?';
  const lines = [];
  lines.push('你是「事务切分裁定器」。下面是一个 turn（turn ' + turn + '）里相邻两段之间的若干**接缝**，按序编号。');
  lines.push('【事务（affair）的定义】一次为达成**某个具体目标**而进行的连续推进（观察 → 判断 → 行动 → 结论）。一个 turn 通常包含多个事务。');
  lines.push('【判据】看接缝两侧是不是**同一次 OODA 推进**：');
  lines.push('  合并 = 后段是前段目标的直接延续：仍为解决同一个问题、同一条手段链的下一步；');
  lines.push('  不合并 = 前段已对该问题给出结论后又开了新问题；目标被替换或扩大；后段在查另一个对象；用户插话已改要求。');
  lines.push('默认**不合并**：拿不准、信息不足、只是语气或措辞延续，一律不合并。');
  lines.push('注意两个极端都是错的：把每个接缝都断开 ⇒ 变成「一步一事务」（过切）；把每个接缝都合并 ⇒ 整轮只剩一条事务（欠切）。');
  lines.push('（2026-10-13 实测教训：清单若写成「前段收束（工具: x）：…」这种带标签的样式，4B 会把标签原样抄进 merges 变成对象数组 ⇒ 格式必须写明「merges 只能是数字」。）');
  lines.push('');
  lines.push('【输出格式】');
  lines.push('只输出一行 JSON：{"merges":[2,5],"reason":"同一目标的连续排查"}');
  lines.push('- merges = **整数编号数组**，只放你要合并的接缝编号；一个都不合并写 []。');
  lines.push('- **不要把接缝的文字、工具名、id、action 之类抄进 merges**；merges 里只能是数字。');
  lines.push('- 编号必须来自下面的接缝清单，不得越界、不得重复、不得编造。');
  lines.push('- reason ≤ 60 字。');
  lines.push('');
  lines.push('【接缝清单】');
  for (const s of list) {
    lines.push('【接缝 ' + s.index + '】');
    lines.push('  前段收束：' + s.prevTail + '（工具: ' + (s.prevTools.join('/') || '无') + '）');
    lines.push('  后段开场：' + s.nextHead + '（工具: ' + (s.nextTools.join('/') || '无') + '）');
  }
  return lines.join('\n');
}

/**
 * S2 解析：严格 JSON → 合法 merges。**越界/非整数/重复一律丢弃并留痕**（不编造、不猜）。
 * @param {string} text 模型输出
 * @param {number|Array<object>} expected 期望接缝数（或接缝数组）
 * @returns {{ok:boolean, merges:number[], reason:string, dropped:Array<number|string>, error:string|null}}
 */
export function parseSeamJudgments(text, expected) {
  const count = Array.isArray(expected) ? expected.length : Number(expected);
  const valid = new Set(Array.isArray(expected) ? expected.map((s) => s.index) : Array.from({ length: Number.isInteger(count) ? count : 0 }, (_, i) => i + 1));
  const src = String(text ?? '').trim();
  const fenced = src.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, merges: [], reason: '', dropped: [], error: 'no-json' };
  let obj = null;
  try { obj = JSON.parse(fenced.slice(start, end + 1)); } catch (error) {
    return { ok: false, merges: [], reason: '', dropped: [], error: 'parse:' + String(error?.message ?? error).slice(0, 80) };
  }
  const raw = Array.isArray(obj?.merges) ? obj.merges : null;
  if (raw === null) return { ok: false, merges: [], reason: '', dropped: [], error: 'no-merges-field' };
  const merges = []; const dropped = []; const seen = new Set();
  for (const v of raw) {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
    if (!Number.isInteger(n) || !valid.has(n) || seen.has(n)) { dropped.push(v); continue; }
    seen.add(n); merges.push(n);
  }
  merges.sort((a, b) => a - b);
  const reason = typeof obj?.reason === 'string' ? obj.reason.slice(0, 120) : '';
  return { ok: true, merges, reason, dropped, error: null };
}

/**
 * affair 路径的组装：单元序列 + 要合并的接缝 ⇒ 分组（每组一个 affair 的段集合）。
 * 接缝 i 位于 unit[i-1] 与 unit[i] 之间（1-based）：不合并即在此断开。
 * @param {Array<{n?:number, segments?:Array<object>}>} units
 * @param {number[]} merges 要合并的接缝编号
 * @returns {Array<Array<{n?:number, segments?:Array<object>}>>} 分组（顺序保持）
 */
export function mergeUnitsBySeams(units, merges) {
  const list = Array.isArray(units) ? units : [];
  const join = new Set((Array.isArray(merges) ? merges : []).filter((n) => Number.isInteger(n)));
  const groups = [];
  let cur = [];
  for (let i = 0; i < list.length; i += 1) {
    if (i > 0 && !join.has(i)) { groups.push(cur); cur = []; }
    cur.push(list[i]);
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

/** 便捷：接缝材料 → 分桶（纯函数编排；LLM 调用与解析由调用方按桶进行） */
export function planSeamJudgment(units, opts = {}) {
  const seams = seamsOfUnits(units, opts);
  const { buckets, breaks } = bucketSeams(seams, opts.maxSeams ?? SEAM_MAX_COUNT);
  return { seams, buckets, breaks, forcedCuts: breaks };
}

/* ---------------------------------------------------------------------------
 * S2b：S1 段标记驱动的**硬断开**（2026-10-13）
 *
 * 动机（DESIGN §27.7）：二值接缝判定的 A/B 已证——把「前段收口就断开、即使目标相同」写进 prompt 也没用，
 * 4B 仍全并（merges=[1,2,3]）。同一个模型在**逐段分类**（S1：这段在 推进/转向/收束）上反而稳：
 * 于是把「收口」这件事交给 S1 的 mark，S2 的二值裁定退为**只在没有硬信号的接缝上**起作用。
 *
 * 规则（宁分不并，只会**增加**断开，不会制造合并）：
 *   - 前单元的**区间内**有段标 `收束` ⇒ 这条弧已经合口 ⇒ 该接缝硬断
 *     （2026-10-13 实测修正：只认「末段」会漏——69c305bf/5 的收口落在 op#3 内部第 7 段，
 *      按末段判则硬断=0；按「区间内有收口」判则正确断开）；
 *   - 后单元的**首段**标 `转向` ⇒ 它另起炉灶 ⇒ 该接缝硬断。
 * 两条件都不满足 ⇒ 无硬信号，交回 S2 的裁定。
 * ------------------------------------------------------------------------- */

export const FORCED_BREAK_MARKS = Object.freeze(['收束', '转向']);

/** 段号 → mark 的查表（接受 Map / 数组 / 对象三种形态；空值安全） */
function markLookupOf(goals) {
  const m = new Map();
  if (goals instanceof Map) { for (const [k, v] of goals) m.set(Number(k), typeof v === 'string' ? v : String(v?.mark ?? '')); return m; }
  if (Array.isArray(goals)) { for (const g of goals) m.set(Number(g?.n), String(g?.mark ?? '')); return m; }
  if (goals && typeof goals === 'object') { for (const [k, v] of Object.entries(goals)) m.set(Number(k), String(v)); return m; }
  return m;
}

/**
 * 由 S1 段标记推出硬断开接缝（1-based，位于 unit[i-1] 与 unit[i] 之间）。
 * @param {Array<object>} units op 单元（须带 segments[]，段上有 n）
 * @param {Map<number,string>|Array<{n:number,mark:string}>|object|null} [goals] S1 目标表（空值 ⇒ 无硬信号）
 * @returns {Array<{index:number, why:string}>}
 */
export function forcedBreaksOfUnits(units, goals) {
  const list = Array.isArray(units) ? units : [];
  const markOf = markLookupOf(goals);
  const out = [];
  for (let i = 1; i < list.length; i += 1) {
    const prev = Array.isArray(list[i - 1]?.segments) ? list[i - 1].segments : [];
    const next = Array.isArray(list[i]?.segments) ? list[i].segments : [];
    const firstN = next.length ? next[0]?.n : null;
    // 前侧：该 op **区间内**任一有标注的段（收束/转向）
    let a = '';
    for (const s of prev) { if (String(markOf.get(Number(s?.n)) ?? '') === '收束') { a = '收束'; break; } }
    const b = firstN === null ? '' : String(markOf.get(Number(firstN)) ?? '');
    const why = [a === '收束' ? 'prev-收束' : '', b === '转向' ? 'next-转向' : ''].filter(Boolean).join('+');
    if (why !== '') out.push({ index: i, why });
  }
  return out;
}

/**
 * 把硬断开应用到 S2 的 merges 上：**硬断优先**，落其上的合并被丢弃并回报（不静默）。
 * @param {number[]} merges S2 裁定的合并接缝编号
 * @param {Array<{index:number, why:string}>} forcedBreaks
 * @returns {{merges:number[], dropped:Array<{index:number, why:string}>}}
 */
export function applyForcedBreaks(merges, forcedBreaks) {
  const forced = new Map();
  for (const f of Array.isArray(forcedBreaks) ? forcedBreaks : []) forced.set(Number(f?.index), String(f?.why ?? ''));
  const kept = []; const dropped = [];
  for (const m of Array.isArray(merges) ? merges : []) {
    if (forced.has(Number(m))) { dropped.push({ index: Number(m), why: forced.get(Number(m)) }); continue; }
    kept.push(m);
  }
  return { merges: kept, dropped };
}