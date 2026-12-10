/**
 * lib/group-summary.js — 闭合 op → phase 分组 → LLM（4B）分组摘要（Gst）的生产接线支撑。
 *
 * 定位：本模块只做「分组、材料、事实闸门、折叠合并」四件纯函数事；
 * 4B 调用与队列调度由 lib/index.js 注入（便于单测，不依赖真实网络）。
 *
 * 与既有模块的关系：
 *   - op-grouping.js：planBudgetedGroups / codePhaseBoundaries（分组算法，B=16384、phase 优先）；
 *   - summary-layers.js：summarizeGst4B（4B 整理 + 超限分块 carry + 确定性兜底）；
 *   - op-fold.js：withFoldProvenance（折叠消息来源指针）。
 *
 * 纪律：
 *   - 只用「已闭合且 op 摘要 done」的块做分组材料；任一成员未就绪 → 整组不生成（宁缺勿错）。
 *   - Gst 是 LLM 输出，必须过事实闸门（gstFactCoverage）才允许落库；不过 → 该组退回逐 op 确定性折叠。
 *   - 合并折叠只发生在「同一 turn、成员折叠全部存在」时；否则保持逐 op。
 */
import { codePhaseBoundaries, planBudgetedGroups } from './op-grouping.js';
import { DEFAULT_CAUSAL_BOUNDARY, causalPhaseBoundaries } from './phase-boundary.js';
import { blockSeqsOf } from './op-view.js';
import { withFoldProvenance } from './op-fold.js';
import { estimateFoldTextTokens, estimateTextTokens } from './token-estimate.js';

const NL = String.fromCharCode(10);

/** op 键口径与 planOperationFolds 完全一致（折叠合并靠它对齐）。 */
export function opKeyOf(op) {
  if (typeof op?.key === 'string' && op.key !== '') return op.key;
  return String(op?.turn) + ':' + String(op?.operationId);
}

/** 分组材料：供 codePhaseBoundaries / planBudgetedGroups 使用的轻量 op 视图（不截断原文）。 */
export function opGroupMaterial(op) {
  const steps = Array.isArray(op?.steps) ? op.steps : [];
  const tools = [];
  const parts = [];
  for (const step of steps) {
    const names = Array.isArray(step?.names) && step.names.length > 0 ? step.names.join('+') : 'tool';
    tools.push(names);
    const args = Array.isArray(step?.callArgs)
      ? step.callArgs.map((c) => String(c?.argsSummary ?? '')).filter((x) => x !== '').join(' | ')
      : '';
    const text = typeof step?.resultText === 'string' ? step.resultText : '';
    parts.push(names + (args !== '' ? ' ' + args : '') + (text !== '' ? NL + text : ''));
  }
  return {
    turn: Number.isInteger(op?.turn) ? op.turn : 0,
    operationId: Number.isInteger(op?.operationId) ? op.operationId : 0,
    goal: String(op?.goal ?? ''),
    text: parts.join(NL),
    tools,
    tokens: estimateTextTokens(parts.join(NL).length),
  };
}

/**
 * 「不收缩」判定（SPEC §1；2026-10-12 用户裁定口径）。
 *
 * 分子分母必须是**相邻两级**：phase 这一步的输入就是「该组各 op 的 **L1 代码生成摘要**」
 * （collectGroupMaterial 的产出，见 SPEC §2「输入 = 该组各成员 op 的 L1 正文」），
 * 不是原文——原文是**上一级（L1 折叠）**的比较对象，拿它当分母会把 L1 的压缩算进 phase 的头上。
 *
 * 若 4B 产物不比输入小（framed >= material），这一步在信息流上是净增（token 变多、信息还可能被有损改写）
 * ⇒ 判不合格：不用它替换材料，turn 层直接消费该组的 L1 摘要/残差。
 *
 * 实测基线（线上 67 个可在会话内比对的 phase 组）：中位 0.37×，≥1 占 20.9%，≥1.5 占 14.9%。
 * 对照：L1 自己（代码生成摘要 vs 它替换的原文，4430 行）只有 4.7% 不收缩、平均 0.27× ⇒ 该判定在 L1 层无对象。
 *
 * @param {Array<{text?:string}>} material collectGroupMaterial 的产出
 * @param {string} framed phase 4B 产物正文
 * @returns {{materialTokens:number, framedTokens:number, shrinking:boolean}} 材料为空 ⇒ 不拦（fail-open）
 */
export function phaseShrinkOf(material, framed) {
  const list = Array.isArray(material) ? material : [];
  const materialTokens = list.reduce((n, m) => n + estimateTextTokens(String(m?.text ?? '')), 0);
  const framedTokens = estimateFoldTextTokens(String(framed ?? ''));
  return { materialTokens, framedTokens, shrinking: materialTokens === 0 || framedTokens < materialTokens };
}

/** 分组缓存键（session 作用域；turn + op 键列表）。 */
export function groupKeyOf(sessionId, group) {
  const keys = Array.isArray(group?.opKeys) ? group.opKeys : [];
  return String(sessionId) + '::g::' + String(group?.turn) + '::' + keys.join(',');
}

/**
 * 半透传守卫（DESIGN-D3-2026-10-06 §5-G3 / E1，风险 K7）：causal 边界参数**不允许只透传一半**。
 *
 * 背景：Gst 分组入口（本模块 planClosedGroups）与 refine 入口（refine-fallback）是**两个**
 * 各自读 causal 参数的调用面。若 Gst 侧用 causal + 非默认 chain/pressure，而 refine 侧同源
 * 却仍按默认参数判边界，两侧口径分叉 ⇒ 评估与产线口径不一致（历史教训：口径只透传一半
 * ⇒ 整条链路失效）。本函数把这套判定收成一个纯函数：命中分叉即**拒绝启用**（强制降级
 * `offline`），把「半透传」变成可见的、可测的显式拒绝，而不是静默跑偏。
 *
 * 纪律：纯函数，零 IO / 零 LLM / 不依赖时钟；只读入参、不改任何状态。
 *
 * @param {{mode?:'offline'|'causal',
 *   causal?:{entry?:number, lag?:number, chain?:number, pressure?:number, decay?:number, maxOps?:number},
 *   refineBoundarySource?:'offline'|'causal',
 *   refineCausal?:{chain?:number, pressure?:number}|null}} [opts]
 * @returns {{mode:'offline'|'causal', causal:Record<string, any>, guard:boolean, reason:string}}
 *   causal 只保留入参中**已定义**的键（避免用 undefined 覆盖 DEFAULT_CAUSAL_BOUNDARY）；
 *   guard=true 时 mode 已被强制降级为 'offline' 且 reason 非空。
 */
export function resolveCausalBoundary(opts = {}) {
  const d = DEFAULT_CAUSAL_BOUNDARY;
  const mode = opts?.mode === 'causal' ? 'causal' : 'offline';
  const raw = opts?.causal && typeof opts.causal === 'object' ? opts.causal : {};
  // 只保留已定义键：{...DEFAULT_CAUSAL_BOUNDARY, ...causal} 会被显式 undefined 覆盖成 undefined。
  const causal = {};
  for (const key of Object.keys(raw)) {
    if (raw[key] !== undefined) causal[key] = raw[key];
  }
  const chain = raw.chain ?? d.chain;
  const pressure = raw.pressure ?? d.pressure;
  const nonDefault = chain !== d.chain || pressure !== d.pressure;
  const refine = opts?.refineCausal && typeof opts.refineCausal === 'object' ? opts.refineCausal : null;
  const sameRefine =
    !!refine &&
    refine.chain !== undefined && Number(refine.chain) === chain &&
    refine.pressure !== undefined && Number(refine.pressure) === pressure;
  const guard = mode === 'causal' && nonDefault && opts?.refineBoundarySource === 'causal' && !sameRefine;
  if (!guard) return { mode, causal, guard: false, reason: '' };
  const reason =
    'Gst 侧 causal 分叉参数非默认（chain=' + String(chain) + '、pressure=' + String(pressure) +
    '），但 refine 侧同为 causal 源却未显式提供同一 chain/pressure（半透传）⇒ 拒绝启用，强制降级 offline';
  return { mode: 'offline', causal, guard: true, reason };
}

/**
 * 按 turn 切分后做预算分组（phase 边界优先）。
 * @param {Array<object>} ops 已闭合 op（含 key/turn/operationId/steps）
 * @param {{budgetTokens?:number, codeBoundaries?:number[], minOps?:number,
 *   phaseBoundaryMode?:'offline'|'causal',
 *   causal?:{entry?:number, lag?:number, chain?:number, decay?:number, pressure?:number, maxOps?:number}}} [opts]
 * @returns {Array<{turn:number, ops:Array<object>, opKeys:Array<string>, startSeq:number, endSeq:number, seqs:number[], tokens:number, source:string}>}
 */
export function planClosedGroups(ops, opts = {}) {
  const budgetTokens = Number.isInteger(opts.budgetTokens) && opts.budgetTokens > 0 ? opts.budgetTokens : 16384;
  const byTurn = new Map();
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || op.closed !== true) continue;
    const turn = Number.isInteger(op.turn) ? op.turn : 0;
    if (!byTurn.has(turn)) byTurn.set(turn, []);
    byTurn.get(turn).push(op);
  }
  const out = [];
  for (const [turn, list] of [...byTurn.entries()].sort((a, b) => a[0] - b[0])) {
    const material = list.map(opGroupMaterial);
    // phase 边界来源（2026-09-30）：默认 'offline' 保持原行为；
    // 'causal' 走 phase-boundary.js 的因果（在线）版——只用左侧信息，轮内即可判定。
    const code = Array.isArray(opts.codeBoundaries)
      ? opts.codeBoundaries
      : opts.phaseBoundaryMode === 'causal'
        ? causalPhaseBoundaries(material, opts.causal ?? {}).boundaries
        : codePhaseBoundaries(material, opts);
    const planned = planBudgetedGroups(material, { budgetTokens, codeBoundaries: code, minOps: opts.minOps });
    // SPEC §2「**单 phase 的 turn 也走两步**」（2026-10-12 用户确认：集中功能、便于调试）：
    // 实测 planBudgetedGroups 对「轮内只有 1 个 op」也会给出 1 个组（source='op-boundary'），
    // 即单 op 的 turn 同样先过 phase 步、再做 turn 步；此处不再加特殊分支（见 test 回归断言）。
    for (const g of planned.groups) {
      const slice = list.slice(g.start, g.end + 1);
      const seqs = [];
      const seen = new Set();
      for (const op of slice) {
        for (const seq of blockSeqsOf(op)) {
          if (!seen.has(seq)) { seen.add(seq); seqs.push(seq); }
        }
      }
      if (seqs.length === 0) continue;
      seqs.sort((a, b) => a - b);
      out.push({
        turn,
        ops: slice,
        opKeys: slice.map(opKeyOf),
        startSeq: seqs[0],
        endSeq: seqs[seqs.length - 1],
        seqs,
        tokens: g.tokens,
        source: g.source,
      });
    }
  }
  return out;
}

/** 分组摘要缓存（pending/done/failed；与 op 摘要缓存同形，键为 groupKeyOf）。 */
export function createGroupCache() {
  const store = new Map();
  const get = (sessionId, key) => store.get(String(sessionId) + '|' + String(key));
  const set = (sessionId, key, patch = {}) => {
    const k = String(sessionId) + '|' + String(key);
    const prev = store.get(k) ?? null;
    const entry = { ...(prev ?? {}), ...patch, key, sessionId: String(sessionId), updatedAt: Date.now() };
    store.set(k, entry);
    return entry;
  };
  return {
    get,
    set,
    has: (sessionId, key) => store.has(String(sessionId) + '|' + String(key)),
    list: (sessionId) => [...store.values()].filter((e) => e.sessionId === String(sessionId)),
    listAll: () => [...store.values()],
    clear: () => store.clear(),
    get size() { return store.size; },
  };
}

/**
 * 收集分组材料（成员 op 的已生成 Fct 文本）。任一成员未就绪 → 返回 null。
 * @param {object} group planClosedGroups 条目
 * @param {string} sessionId
 * @param {{get?: (sessionId: string, ref: any) => any}} opCache summaryCache（只读 get）
 * @returns {Array<{operationId:number, text:string}>|null}
 */
export function collectGroupMaterial(group, sessionId, opCache, opts = {}) {
  const out = [];
  const residualOf = typeof opts.residualOf === 'function' ? opts.residualOf : null;
  let missing = 0;
  let vanished = 0;
  for (const op of Array.isArray(group?.ops) ? group.ops : []) {
    const entry = opCache?.get?.(sessionId, { turn: op.turn, operationId: op.operationId });
    const text = entry && entry.status === 'done' ? entry.summary?.rendered : null;
    if (typeof text === 'string' && text.trim() !== '') { out.push({ operationId: op.operationId, text }); continue; }
    // L1 结果 = op 摘要 + **无法摘要部分的残余**（2026-10-10 用户澄清）：
    // 缺条目的 op（原文已被宿主裁剪、L1 做不了）不应让整组失败——改用它的残余原文；
    // 真的什么都没有（彻底消失）⇒ 该成员不贡献材料（也不阻断整组）。
    let residual = '';
    if (residualOf) {
      try { residual = String(residualOf(op) ?? ''); } catch { residual = ''; }
    }
    if (residual.trim() !== '') {
      // 显式标记「退化」（2026-10-10 用户裁定：只标退化/异常，正常条目不标——它们占绝对多数，加标签是纯 ctx 开销）
      out.push({ operationId: op.operationId, text: '（退化：原文已被裁剪，材料取替换事件正文）\n' + residual, residual: true });
      continue;
    }
    // 异常路径（2026-10-10 用户裁定）：既无摘要也无残余 ⇒ **显式占位**、显式计数，绝不静默跳过。
    // 这是为避免更大事故的异常处理，不是常态；正常语料下 vanished 应恒为 0。
    out.push({
      operationId: op.operationId,
      text: '（异常：该 op 的材料缺失——原文已消失且无替换事件可回取；如遇此条请核查会话日志）',
      residual: true,
      vanished: true,
    });
    missing += 1;
    vanished += 1;
  }
  if (out.length === 0) return null;
  // 真实材料占比（2026-10-10 用户裁定）：占位符（材料缺失）占比过高时**不许拿去烧 4B**——
  // 实测全占位符的组会让 4B 凭空编造（且 newFacts 检测不到，因为占位符里没有标识符可比对）。
  const realEntries = out.filter((x) => x.vanished !== true);
  Object.defineProperty(out, 'realMembers', { value: realEntries.length, enumerable: false });
  Object.defineProperty(out, 'realChars', { value: realEntries.reduce((n, x) => n + String(x.text ?? '').length, 0), enumerable: false });
  // 非枚举附带计数：不影响既有相等断言（toEqual），调用方/diag 可读。
  if (missing > 0) Object.defineProperty(out, 'missingMembers', { value: missing, enumerable: false });
  if (vanished > 0) {
    Object.defineProperty(out, 'vanished', { value: vanished, enumerable: false });
    // 全组皆异常 ⇒ 标记 allVanished（调用方跳过生成并单独计数，而不是拿占位符去烧一次 4B）。
    if (vanished === out.length) Object.defineProperty(out, 'allVanished', { value: true, enumerable: false });
  }
  return out;
}

/**
 * 分组材料护栏判据（2026-10-10 用户裁定；2026-10-11 修正）。
 *
 * collectGroupMaterial 把真实材料计数（realMembers / realChars / vanished / allVanished）挂在返回数组的
 * **非枚举属性**上（为保护既有 toEqual 断言）。因此任何 `.filter()` / `.slice()` 都会新建数组并丢掉这些属性——
 * 曾直接对 filter 结果做护栏 ⇒ `(realChars ?? 0) < 200` 恒真 ⇒ 所有组被判 noMaterial、gstEnqueued 恒 0
 * （实测 2026-10-10T15:10Z 起 phase 全停摆、L2 只能吃整轮原文）。
 * 本函数只读**原数组**；属性缺失时按条目内容重算兜底，使判据与调用方是否 filter 无关。
 *
 * @param {any} rawMaterial collectGroupMaterial 的返回值（数组或 null）
 * @returns {{skip:'all-vanished'|'no-material'|null, total:number, realMembers:number, realChars:number, vanished:number}}
 */
export function classifyGroupMaterial(rawMaterial) {
  if (!Array.isArray(rawMaterial)) return { skip: null, total: 0, realMembers: 0, realChars: 0, vanished: 0 };
  const total = rawMaterial.length;
  const realEntries = rawMaterial.filter((x) => x?.vanished !== true);
  const realMembers = Number.isInteger(rawMaterial.realMembers) ? rawMaterial.realMembers : realEntries.length;
  const realChars = Number.isInteger(rawMaterial.realChars)
    ? rawMaterial.realChars
    : realEntries.reduce((n, x) => n + String(x?.text ?? '').length, 0);
  const vanished = Number.isInteger(rawMaterial.vanished) ? rawMaterial.vanished : total - realEntries.length;
  // 全组皆异常（异常路径）单独成一类：既跳过不烧 4B，又在 diag 里与「真实材料不足」区分开，不静默。
  const allVanished = total > 0 && realMembers === 0;
  const skip = allVanished ? 'all-vanished'
    : (realMembers === 0 || realChars < 200 || (realMembers / total) < 0.5) ? 'no-material'
      : null;
  return { skip, total, realMembers, realChars, vanished };
}

const FACT_RES = [
  // 带路径引用（可含 file:line）
  /(?:[\w.@~+-]+\/)+[\w.@~+-]+(?:\.[A-Za-z]\w{0,7})?(?::\d+)?/g,
  // 裸文件名（可含 file:line）
  /\b[\w.@~+-]+\.(?:js|ts|mjs|cjs|json|md|ya?ml|py|sh|toml|txt|log|css|html)\b(?::\d+)?/g,
  // 测试/进度比（3/3、12/14）
  /\b\d+\s*\/\s*\d+\b/g,
  // 错误码 / 退出码
  /\b(?:exit|code|http|err|error)[\s:=]+\d+\b/gi,
];

/**
 * 事实覆盖率（**离线指标，不是上线闸门**）+ 标识级幻觉检测。
 * Gst 是设计上的有损阶段摘要：覆盖率只用来离线评估“省略了什么”，
 * 生产默认不设覆盖率门（gstMinFactCoverage=0）；只有 newFacts 才默认拦截。
 * 事实总数少于 minFacts 时不做覆盖率判定（evaluated=false）。
 * @param {Array<string>} memberTexts
 * @param {string} gstText
 * @param {{minFacts?:number, phaseLevelOnly?:boolean, missingSamples?:number}} [opts]
 * @returns {{coverage:number, total:number, missing:number, evaluated:boolean, newFacts:number,
 *   newSamples:string[], missingSamples?:string[]}}
 */
export function gstFactCoverage(memberTexts, gstText, opts = {}) {
  const minFacts = Number.isInteger(opts.minFacts) && opts.minFacts >= 0 ? opts.minFacts : 3;
  const body = String(gstText ?? '');
  const facts = new Set();
  // phaseLevelOnly（2026-10-10 用户裁定）：Gst 有意筛除**操作层级**细节 ⇒ 覆盖率分母只算
  // 「跨 op 成立的 phase 级事实」（在 ≥2 个成员摘要里都出现过的事实）；单 op 独有事实不计。
  const phaseLevelOnly = opts.phaseLevelOnly === true;
  // 2026-10-10 用户裁定 A：phase **有意筛除操作层级事实** ⇒ 覆盖率分母也不能拿它们当基准，
  // 否则「照 prompt 正确删掉操作细节」反而被判不合格（实测一组 coverage=0.00）。仅 phaseLevelOnly 时生效。
  const OPERATIONAL_FACT_RES = [
    /\b\d+\s*\/\s*\d+\b/,                             // 比值 / 进度比 3/3
    /\b(?:exit|code|http|err|error)[\s:=]+\d+\b/i,       // 退出码 / 错误码
    /\bstep\s*\d+\b/i,                                 // step N
    /\bseq\s*[:=]?\s*\d+/i,                            // seq 引用
    /\[源:\s*seq/i,                                      // 来源指针
  ];
  const isOperationalFact = (v) => OPERATIONAL_FACT_RES.some((re) => re.test(v));
  const memberList = Array.isArray(memberTexts) ? memberTexts : [];
  const factCount = new Map();
  for (const raw of memberList) {
    const text = String(raw ?? '');
    const seen = new Set();
    for (const re of FACT_RES) {
      for (const m of text.matchAll(re)) {
        const v = String(m[0]).replace(/[)\]}>，,、。;；:]+$/, '');
        if (v.length >= 3) { seen.add(v); factCount.set(v, (factCount.get(v) ?? 0) + 1); }
      }
    }
  }
  for (const [v, n] of factCount) {
    if (phaseLevelOnly && n < 2) continue;
    if (phaseLevelOnly && isOperationalFact(v)) continue;
    facts.add(v);
  }
  const total = facts.size;
  // 新增事实检测（幻觉）：正文里出现、但材料里没有的数字（≥2 位）。
  // 只看正文行，跳过 [分组摘要 …] 头部（op 序号会天然产生小数字）。
  const memberBlob = (Array.isArray(memberTexts) ? memberTexts : []).map((t) => String(t ?? '')).join(NL);
  const scan = body.split(NL).filter((l) => !l.startsWith('[分组摘要')).join(NL);
  const newSamples = [];
  let newFacts = 0;
  // 只查「可核对标识」：hash/session id 片段、文件/文件:行、比值、错误码。
  // 不查普通计数（如“3 个阶段”“5 个 op”）——Gst 允许归纳，不允许编造标识。
  const NEW_FACT_RES = [
    /\b[A-Fa-f0-9]{6,}\b/g,
    /\b[\w.@~+-]+\.(?:js|ts|mjs|cjs|json|md|ya?ml|py|sh|toml|txt|log|css|html)(?::\d+)?\b/g,
    /\b\d+\s*\/\s*\d+\b/g,
    // 错误码/退出码（2026-10-15 标定收窄）：只认**标识形状**——字母前缀（E401 / ERR_12）或 ≥4 位数字。
    // 影子样本实测（账本 id=10716 / 10689）：`exit 1`、`code 1` 被判「标识幻觉」⇒ 整轮 4B 产物被丢、
    // 再叠兜底残片 ⇒ 该轮 L2 全缺。`1` 是普通 shell/退出码取值，不是可核对标识（§可核对标识的定义）。
    /\b(?:exit|code|http|err|error)[\s:=]+(?:[A-Za-z]{1,6}[-_]?\d{2,}|\d{4,})\b/gi,
  ];
  // 逐类判定（2026-10-15 标定）：判据不是「词面不在材料里 ⇒ 编造」，而是「这个标识有没有材料来源」。
  // 实测（audit-affair-quality.mjs / qwen3:4b-instruct-2507-q4_K_M / 5 个 turn 11 条 affair）：唯一命中是「303/200」
  // （HTTP 303→200），**两个数都在材料里**——比值是换算/改写关系，不是可核对标识；零容忍下它把整轮 affair 全丢。
  // 同日第二轮又实测到第二类：材料写 `node`、摘要写「Node.js」（生态名，非文件引用）⇒ 同属词面误判。
  // 放宽的只有这两类（都有实测证据）；hash / 小写文件:行 / 错误码仍按词面判定，等影子样本（l2-newfacts-shadow）给证据。
  const hasStandaloneNumber = (s) => new RegExp('(^|[^0-9])' + s + '([^0-9]|$)').test(memberBlob);
  const isSourcedRatio = (v) => {
    const ratio = /^(\d+)\s*\/\s*(\d+)$/.exec(v);
    return ratio !== null && hasStandaloneNumber(ratio[1]) && hasStandaloneNumber(ratio[2]);
  };
  // 产品/生态名（同日第二轮实测：材料写 `node`，摘要写「默认 Node.js 堆限制约 2GB」⇒ 词面不匹配被判编造）。
  // 判据：**无路径、无 :行号**、词干是单个大写开头的词、扩展名是代码/配置类 ⇒ 是生态名不是文件引用。
  // 仓库里的真实文件都是小写 kebab（l2-run.js / affair-quality.js），`README.md` 类改名不在放宽范围（扩展名限定）。
  const isProductNameToken = (v) => /^[A-Z][A-Za-z0-9]*\.(?:js|mjs|cjs|ts|json)$/.test(v);
  // 弱 hash 形状（重启后影子样本实测 2026-10-15 20:30）：`132707` 被判「标识幻觉」——纯数字 6+ 位是
  // 尺寸/计数/时间戳，不是标识；纯 a-f 字母的短串更像英文词（本仓 `facade` 就是领域词）。
  // 只有「字母+数字混合」或 ≥12 位纯字母才当 hash 形状；真实 id（8ab4f703 / 1a26c5bb…）仍会命中。
  const isWeakHashShape = (v) => /^[0-9]{6,}$/.test(v) || (/^[A-Fa-f]{6,}$/.test(v) && v.length < 12);
  for (const re of NEW_FACT_RES) {
    for (const m of scan.matchAll(re)) {
      const v = String(m[0]);
      if (v.length >= 3 && !memberBlob.includes(v) && !isSourcedRatio(v) && !isProductNameToken(v) && !isWeakHashShape(v)) {
        newFacts += 1;
        // 样本上限 3→8（2026-10-15 质量审计 Step 2）：这是**诊断字段**（newFacts 计数不受影响），
        // 标定 l2MaxNewFacts 需要足够样本判断「真幻觉 vs 改写」，3 个常常看不出是哪一类。
        if (newSamples.length < 8) newSamples.push(v);
      }
    }
  }
  if (total < minFacts) return { coverage: 1, total, missing: 0, evaluated: false, newFacts, newSamples };
  let missing = 0;
  const missingSamples = [];
  for (const f of facts) {
    if (body.includes(f)) continue;
    missing += 1;
    if (missingSamples.length < 3) missingSamples.push(f);
  }
  return { coverage: (total - missing) / total, total, missing, evaluated: true, newFacts, newSamples, missingSamples };
}

/**
 * 用已就绪的 Gst 把逐 op 折叠合并成「一组一折」。
 * 只有同一 turn、成员折叠全部存在、且过经济门槛的组才合并；其余保持逐 op。
 * @param {Array<object>} folds planOperationFolds 输出
 * @param {Array<object>} groups planClosedGroups 输出
 * @param {string} sessionId
 * @param {ReturnType<typeof createGroupCache>} groupCache
 * @param {{minSavingTokens?:number, pricing?:object, provenanceEnabled?:boolean, provenanceMaxRefs?:number}} [opts]
 * @returns {Array<any>}
 */
export function coalesceGroupFolds(folds, groups, sessionId, groupCache, opts = {}) {
  const list = Array.isArray(folds) ? folds : [];
  const byKey = new Map(list.map((f) => [f.key, f]));
  const consumed = new Set();
  const out = [];
  const minSavingTokens = Number.isFinite(opts.minSavingTokens) ? Math.max(0, Math.floor(opts.minSavingTokens)) : 64;
  for (const group of Array.isArray(groups) ? groups : []) {
    const key = groupKeyOf(sessionId, group);
    const entry = groupCache?.get?.(sessionId, key);
    if (!entry || entry.status !== 'done') continue;
    const text = entry.summary?.rendered;
    if (typeof text !== 'string' || text.trim() === '') continue;
    const memberFolds = [];
    let ok = true;
    for (const opKey of group.opKeys) {
      const f = byKey.get(opKey);
      if (!f) { ok = false; break; }
      memberFolds.push(f);
    }
    if (!ok || memberFolds.length < 2) continue;
    const seqs = [...new Set(memberFolds.flatMap((f) => (Array.isArray(f.seqs) ? f.seqs : [])))].sort((a, b) => a - b);
    const startSeq = Math.min(...memberFolds.map((f) => f.startSeq));
    const endSeq = Math.max(...memberFolds.map((f) => f.endSeq));
    const shadowedTokens = memberFolds.reduce((n, f) => n + (Number.isFinite(f.shadowedTokens) ? f.shadowedTokens : 0), 0);
    let framed = null;
    try { framed = opts.pricing?.estimateFramedTokens ? opts.pricing.estimateFramedTokens(text) : null; } catch { framed = null; }
    const framedTokens = Number.isFinite(framed) && framed >= 0 ? Math.round(framed) : estimateFoldTextTokens(text);
    const savingTokens = shadowedTokens - framedTokens;
    if (savingTokens < minSavingTokens) continue;
    const rendered = withFoldProvenance(text, { startSeq, endSeq, seqs }, {
      enabled: opts.provenanceEnabled !== false,
      maxFileRefs: Number.isInteger(opts.provenanceMaxRefs) ? opts.provenanceMaxRefs : 0,
    });
    out.push({
      key: 'g:' + String(group.turn) + ':' + String(group.opKeys[0]) + '-' + String(group.opKeys[group.opKeys.length - 1]),
      turn: group.turn,
      operationId: Number.isInteger(group.ops?.[0]?.operationId) ? group.ops[0].operationId : 0,
      seqs,
      startSeq,
      endSeq,
      callIds: [...new Set(memberFolds.flatMap((f) => (Array.isArray(f.callIds) ? f.callIds : [])))],
      text: rendered,
      shadowedChars: memberFolds.reduce((n, f) => n + (Number.isFinite(f.shadowedChars) ? f.shadowedChars : 0), 0),
      shadowedTokens,
      framedTokens,
      savingTokens,
      minSavingTokens,
      source: 'gst-4b',
      pricedBy: Number.isFinite(framed) && framed >= 0 ? 'meter' : 'heuristic',
      groupKeys: group.opKeys.slice(),
    });
    for (const f of memberFolds) consumed.add(f.key);
  }
  for (const f of list) if (!consumed.has(f.key)) out.push(f);
  out.sort((a, b) => (a.turn - b.turn) || (a.startSeq - b.startSeq));
  return out;
}
