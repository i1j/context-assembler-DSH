/**
 * lib/op-grouping.js — op 分组的纯函数：小 T 多切 + 4B phase 边界候选 + 确定性校验。
 *
 * 背景：op 与 turn 之间是软性的 op 分组（phase）。分组是 Gst 的上限，因此这里采取
 * 「宁拆勿混」策略：默认小窗口、低阈值、强制 maxOps 上限；宁可多切一组，也不把不同
 * phase 合进同一组。
 *
 * 两层来源：
 *   1. 代码：op 摘要的词袋 TextTiling 风格相似度谷 → 候选边界；
 *   2. 4B：对连续 op 摘要做 phase 判别，输出 boundaries 候选（可选，仅作候选）。
 * 最终边界 = 合并 + minOps 校验 + maxOps 强制拆分；任何异常 fail-open 返回无边界。
 *
 * 另提供 budgeted 分组：与折叠水位线 T 解耦，按 4B 输入预算 B 分组，
 * 预算内优先切在第一个出现的 phase 边界；没有 phase 边界时取最后一个放得下的 op 边界。
 */
import { estimateTextTokens } from './token-estimate.js';

const STOP = new Set(['the','and','for','with','that','this','from','have','will','not','are','was','were','you','your','its','into','then','than','them','they','but','all','any','can','use','used','using','run','code','file','line','path','test','result','error','true','false','null','undefined','const','let','var','function','return','import','export','async','await','value','name','type','data','new','get','set','add','now','next','see','check','need','make','made','should','could','would','when','where','which','what','how','why','step','turn','op','summary']);

/** 默认参数：小 T 多切。 */
export const DEFAULT_GROUPING = {
  window: 2,
  minGap: 3,
  minOps: 2,
  maxOps: 12,
  std: 1.0,
  topRatio: 0.12,
};

/** 从一段文本抽取词袋 token（路径 + 标识符 + 小写词）。 */
export function groupTokens(text) {
  const out = [];
  const s = String(text ?? '');
  if (s === '') return out;
  for (const m of s.matchAll(/(?:[\w.@-]+\/)+[\w.@-]+(?:\.[A-Za-z]\w{0,7})?/g)) out.push('p:' + m[0]);
  for (const m of s.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g)) {
    const t = m[0].toLowerCase();
    if (STOP.has(t)) continue;
    out.push('w:' + t);
  }
  for (const m of s.matchAll(/\b\d{2,}\b/g)) out.push('n:' + m[0]);
  return out;
}

function termDocs(ops) {
  return ops.map((op) => {
    const terms = [];
    terms.push(...groupTokens(op.goal ?? ''));
    terms.push(...groupTokens(op.text ?? ''));
    for (const tool of Array.isArray(op.tools) ? op.tools : []) terms.push('t:' + String(tool));
    return terms;
  });
}

function buildVectors(docs) {
  const df = new Map();
  for (const doc of docs) {
    const seen = new Set(doc);
    for (const term of seen) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const N = Math.max(1, docs.length);
  return docs.map((doc) => {
    const tf = new Map();
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
    const vec = new Map();
    let norm = 0;
    for (const [term, count] of tf) {
      const idf = Math.log(1 + N / (1 + (df.get(term) ?? 0)));
      const v = count * idf;
      vec.set(term, v);
      norm += v * v;
    }
    const len = Math.sqrt(norm) || 1;
    for (const [term, v] of vec) vec.set(term, v / len);
    return vec;
  });
}

function sumVectors(vecs) {
  const out = new Map();
  for (const v of vecs) for (const [term, x] of v) out.set(term, (out.get(term) ?? 0) + x);
  let norm = 0;
  for (const x of out.values()) norm += x * x;
  const len = Math.sqrt(norm) || 1;
  for (const [term, x] of out) out.set(term, x / len);
  return out;
}

function cosine(a, b) {
  let s = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [term, v] of small) { const u = big.get(term); if (u !== undefined) s += v * u; }
  return s;
}

function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }
function std(a) { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) * (x - m)))); }

/** 代码侧候选边界：返回升序边界 op index（每个边界是右侧组的第一个 op index）。 */
export function codePhaseBoundaries(ops, opts = {}) {
  const o = { ...DEFAULT_GROUPING, ...opts };
  const n = Array.isArray(ops) ? ops.length : 0;
  if (n < o.window * 2 + 1) return [];
  const vecs = buildVectors(termDocs(ops));
  const win = (center, side) => {
    const out = [];
    if (side === 'left') for (let k = Math.max(0, center - o.window + 1); k <= center; k += 1) out.push(vecs[k]);
    else for (let k = center; k < Math.min(n, center + o.window); k += 1) out.push(vecs[k]);
    return out.length ? sumVectors(out) : new Map();
  };
  const sims = new Array(n).fill(null);
  for (let g = o.window; g < n - o.window; g += 1) sims[g] = cosine(win(g - 1, 'left'), win(g, 'right'));
  const depths = new Array(n).fill(null);
  for (let g = o.window; g < n - o.window; g += 1) {
    const l = sims[g - 1];
    const r = sims[g + 1];
    const neigh = [];
    if (l !== null) neigh.push(l);
    if (r !== null) neigh.push(r);
    depths[g] = (neigh.length ? mean(neigh) : 0) - (sims[g] ?? 0);
  }
  const valid = depths.filter((d) => d !== null && Number.isFinite(d));
  if (valid.length === 0) return [];
  const m = mean(valid);
  const s = std(valid);
  const threshold = m + o.std * s;
  const cand = [];
  for (let g = o.window; g < n - o.window; g += 1) {
    if (depths[g] === null || !Number.isFinite(depths[g])) continue;
    if (depths[g] <= threshold) continue;
    const left = depths[g - 1];
    const right = depths[g + 1];
    const isPeak = (left === null || depths[g] >= left) && (right === null || depths[g] >= right);
    if (isPeak) cand.push({ gap: g, depth: depths[g] });
  }
  cand.sort((a, b) => b.depth - a.depth);
  const picked = [];
  for (const c of cand) {
    if (picked.every((p) => Math.abs(p.gap - c.gap) >= o.minGap)) picked.push(c);
  }
  picked.sort((a, b) => a.gap - b.gap);
  return picked.map((c) => c.gap);
}

/**
 * 解析 4B phase 判别输出。
 * 支持 {"boundaries": [opId, ...]} 或 {"groups": [[opId...], ...]}；只接受严格递增、
 * 覆盖合法 op id 的结果；非法返回 null（调用方 fail-open 回到代码边界）。
 */
export function parsePhaseBoundaries(text, opIds) {
  const ids = Array.isArray(opIds) ? opIds.slice() : [];
  const idSet = new Set(ids);
  const raw = String(text ?? '');
  let obj = null;
  const start = raw.indexOf('{');
  if (start >= 0) {
    let depth = 0; let inStr = false; let esc = false;
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { try { obj = JSON.parse(raw.slice(start, i + 1)); } catch { obj = null; } break; } }
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  let boundaries = null;
  if (Array.isArray(obj.boundaries)) {
    boundaries = obj.boundaries.map((x) => Number(x)).filter((x) => Number.isInteger(x));
  } else if (Array.isArray(obj.groups)) {
    const groups = obj.groups.map((g) => (Array.isArray(g) ? g.map((x) => Number(x)).filter((x) => Number.isInteger(x)) : []));
    if (groups.some((g) => g.length === 0)) return null;
    boundaries = groups.slice(1).map((g) => g[0]);
  }
  if (!Array.isArray(boundaries)) return null;
  boundaries = [...new Set(boundaries)].sort((a, b) => a - b);
  if (boundaries.some((b) => !idSet.has(b))) return null;
  if (boundaries.includes(ids[0])) boundaries = boundaries.filter((b) => b !== ids[0]);
  // 边界必须能在 op 序列中形成每组至少 1 个 op 的切分
  let prev = -1;
  for (const b of boundaries) {
    const bi = ids.indexOf(b);
    if (bi <= prev || bi >= ids.length) return null;
    prev = bi;
  }
  return boundaries;
}

/** 构造 4B phase 判别 prompt（严格 JSON）。 */
export function buildPhaseJudgePrompt(ops) {
  const list = Array.isArray(ops) ? ops : [];
  const lines = [
    '你是任务阶段判别器。下面是连续 op 的摘要列表，每个 op 有唯一 id。',
    '请判断哪些 op 开启了新的任务阶段（phase）：例如“探查理解”->“设计实现”->“验证修复”->“收束”。',
    '只输出严格 JSON，不要围栏、不要解释：',
    '{"boundaries":[opId, ...]}',
    'boundaries 只包含“开启新阶段”的 op id，必须严格递增，不得包含第一个 op。',
    '如果所有 op 属于同一阶段，输出 {"boundaries":[]}。',
    '不得发明列表中不存在的 op id。',
    '',
    'op 列表：',
  ];
  for (const op of list) {
    const id = op && op.operationId !== undefined ? op.operationId : (op && op.id !== undefined ? op.id : '?');
    const goal = String(op && op.goal ? op.goal : '').replace(/\s+/g, ' ').slice(0, 120);
    const text = String(op && op.text ? op.text : '').replace(/\s+/g, ' ').slice(0, 600);
    lines.push('- id=' + String(id) + ' | 目标: ' + goal + ' | 摘要: ' + text);
  }
  return lines.join('\n');
}

/** 把 op index 边界变成分组数组。 */
export function groupsFromBoundaries(count, boundaries) {
  const n = Math.max(0, Number(count) || 0);
  const bs = [...new Set((Array.isArray(boundaries) ? boundaries : []).filter((b) => Number.isInteger(b) && b > 0 && b < n))].sort((a, b) => a - b);
  const groups = [];
  let start = 0;
  for (const b of bs) { groups.push({ start, end: b - 1 }); start = b; }
  groups.push({ start, end: n - 1 });
  return groups;
}

/**
 * 最终分组：合并代码边界与 LLM 边界，执行 minOps/minGap/maxOps。
 * 小 T 多切：maxOps 是硬上限；超过时按窗口内最大 depth 或等距强制拆。
 * @returns {{boundaries:number[], groups:Array<{start:number,end:number,source:string}>}}
 */
export function planOpGroups(ops, opts = {}) {
  const o = { ...DEFAULT_GROUPING, ...opts };
  const n = Array.isArray(ops) ? ops.length : 0;
  if (n <= 0) return { boundaries: [], groups: [] };
  const code = Array.isArray(opts.codeBoundaries) ? opts.codeBoundaries : codePhaseBoundaries(ops, o);
  const llm = Array.isArray(opts.llmBoundaries) ? opts.llmBoundaries : [];
  const merged = [...new Set([...code, ...llm].filter((b) => Number.isInteger(b) && b > 0 && b < n))].sort((a, b) => a - b);
  // minGap + minOps 贪心保留
  const kept = [];
  let last = 0;
  for (const b of merged) {
    if (b - last < o.minOps) continue;
    kept.push(b);
    last = b;
  }
  // maxOps 强制拆分
  const forced = [];
  for (const b of kept) forced.push(b);
  let segStart = 0;
  for (let i = 1; i <= n; i += 1) {
    const isBoundary = i === n || forced.includes(i);
    if (!isBoundary) continue;
    if (i - segStart > o.maxOps) {
      for (let cut = segStart + o.maxOps; cut < i; cut += o.maxOps) {
        if (!forced.includes(cut)) forced.push(cut);
      }
    }
    segStart = i;
  }
  forced.sort((a, b) => a - b);
  const boundaries = [...new Set(forced)].filter((b) => b > 0 && b < n);
  const groups = groupsFromBoundaries(n, boundaries).map((g) => ({ ...g, source: 'merged' }));
  return { boundaries, groups };
}

/**
 * 预算驱动的分组（与 T 解耦）：
 *   - B = budgetTokens；每个 op 的 token 取 op.tokens，缺省按 op.text 估算。
 *   - 在一个组内持续累加，直到再加下一个 op 会超过 B。
 *   - 若累加区间内出现 phase 边界，则切在第一个出现的 phase 边界（phase 优先）；
 *   - 否则切在最后一个落得下的 op 边界（即当前组的最后一个 op）。
 *   - 单个 op 本身 > B：单独成组并标 oversize=true（不切 op 内部；由调用方 carry 处理）。
 * @param {Array<{tokens?:number,text?:string,operationId?:number}>} ops
 * @param {{budgetTokens?:number, boundaries?:number[], codeBoundaries?:number[], llmBoundaries?:number[]}} [opts]
 * @returns {{groups:Array<{start:number,end:number,tokens:number,oversize:boolean,source:string}>, boundaries:number[], oversize:number, sourceCounts:{phase:number,'op-boundary':number,oversize:number}}}
 */
export function planBudgetedGroups(ops, opts = {}) {
  const list = Array.isArray(ops) ? ops : [];
  const n = list.length;
  if (n === 0) return { groups: [], boundaries: [], oversize: 0, sourceCounts: { phase: 0, 'op-boundary': 0, oversize: 0 } };
  const budget = Number.isInteger(opts.budgetTokens) && opts.budgetTokens > 0 ? opts.budgetTokens : 8192;
  const toks = (op) => Number.isFinite(op?.tokens) ? Math.max(0, Math.round(op.tokens)) : estimateTextTokens(String(op?.text ?? ''));
  const prefix = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i += 1) prefix[i + 1] = prefix[i] + toks(list[i]);
  let raw = [];
  if (Array.isArray(opts.boundaries)) raw = raw.concat(opts.boundaries);
  if (Array.isArray(opts.codeBoundaries)) raw = raw.concat(opts.codeBoundaries);
  if (Array.isArray(opts.llmBoundaries)) raw = raw.concat(opts.llmBoundaries);
  if (raw.length === 0) raw = codePhaseBoundaries(list, opts);
  const boundarySet = new Set(raw.filter((b) => Number.isInteger(b) && b > 0 && b < n));
  const groups = [];
  let start = 0;
  while (start < n) {
    let i = start;
    let firstBoundary = -1;
    let oversize = false;
    while (i < n) {
      const t = toks(list[i]);
      if (i === start && t > budget) { oversize = true; break; }
      if (prefix[i + 1] - prefix[start] > budget) break;
      i += 1;
      if (firstBoundary < 0 && boundarySet.has(i) && i < n) firstBoundary = i;
    }
    if (oversize) {
      groups.push({ start, end: start, tokens: prefix[start + 1] - prefix[start], oversize: true, source: 'oversize' });
      start += 1;
      continue;
    }
    if (firstBoundary > start) {
      const end = firstBoundary - 1;
      groups.push({ start, end, tokens: prefix[end + 1] - prefix[start], oversize: false, source: 'phase' });
      start = firstBoundary;
      continue;
    }
    const end = Math.max(start, i - 1);
    groups.push({ start, end, tokens: prefix[end + 1] - prefix[start], oversize: false, source: 'op-boundary' });
    start = end + 1;
  }
  const boundaries = groups.slice(1).map((g) => g.start);
  const sourceCounts = { phase: 0, 'op-boundary': 0, oversize: 0 };
  for (const g of groups) {
    if (g.source === 'phase') sourceCounts.phase += 1;
    else if (g.source === 'oversize' || g.oversize === true) sourceCounts.oversize += 1;
    else sourceCounts['op-boundary'] += 1;
  }
  return { groups, boundaries, oversize: sourceCounts.oversize, sourceCounts };
}

/** 反向召回索引：同签名 + 同结果哈希第 K 次出现 → promoted。 */
export function createRecallIndex(opts = {}) {
  return {
    threshold: Number.isInteger(opts.threshold) && opts.threshold > 0 ? opts.threshold : 3,
    calls: new Map(),
    promoted: new Set(),
    promotedLines: new Set(),
  };
}

/**
 * 观测一次 step 的执行结果；同签名 + 同结果哈希第 threshold 次出现时提升。
 * lineKeys 为该 step 候选行的 key；命中提升时会加入 promotedLines，供 mergeElms 强制入选。
 * @returns {boolean} 本次是否首次达到阈值
 */
export function observeRecall(index, signature, resultHash, opKey, lineKeys = []) {
  if (!index || typeof signature !== 'string' || typeof resultHash !== 'string') return false;
  const k = signature + '\u0000' + resultHash;
  const entry = index.calls.get(k) ?? { count: 0, ops: [] };
  entry.count += 1;
  if (entry.ops.length === 0 || entry.ops[entry.ops.length - 1] !== opKey) entry.ops.push(opKey);
  index.calls.set(k, entry);
  if (entry.count >= index.threshold) {
    index.promoted.add(k);
    if (Array.isArray(lineKeys)) {
      for (const key of lineKeys) {
        const s = String(key ?? '');
        if (s !== '') index.promotedLines.add(s);
      }
    }
    return true;
  }
  return false;
}

export function isPromoted(index, signature, resultHash) {
  if (!index) return false;
  return index.promoted.has(String(signature) + '\u0000' + String(resultHash));
}
