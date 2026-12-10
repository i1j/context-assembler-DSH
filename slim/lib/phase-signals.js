/**
 * lib/phase-signals.js — phase 边界的**多途径混合**判定（因果/在线）。
 *
 * 动机（2026-09-30 用户判断）：phase 与话题不同——**phase 有明确的结构**，
 * 而话题要模糊得多。所以除了词袋相似度（phase-boundary.js 那一路），还应利用结构性信号：
 *
 *   路 1 词袋相似度      ：当前 op vs 当前 phase 的累积词袋（已有，phase-boundary.js）
 *   路 2 **动作类型分布** ：探查/改写/执行/验证/收束 五类动作的分布突变 →
 *                          这是 phase 独有、话题没有的信号（tool 名 + 动词关键词，纯代码可得）
 *   路 3 **新对象出现率** ：当前 op 的"对象 token"（路径 + 标识符）里，有多少是本 phase 没见过的
 *                          → 新对象成片出现往往意味着换了工作对象（新 phase）
 *
 * 融合策略：**OR（宁切勿并）**。任一路判定"这里是新的"就切——多切可由下游 reality 合回，
 * 漏切不可逆（2026-09-30 用户裁定）。这也正是"多途径混合"的用法：不求单路精确，求覆盖率。
 *
 * 全部因果（只用已闭合的左侧）+ O(n) 增量；纯函数，零 IO / 零 LLM。
 */
import { groupTokens } from './op-grouping.js';

/** 动作类别（顺序即优先级：越靠后越"接近收束"）。 */
export const ACTION_CLASSES = ['explore', 'edit', 'exec', 'verify', 'ship'];

const TOOL_CLASS = [
  [/^(read|grep|glob|ls|cat|head|tail|find|search|fetch|webfetch|web_search)$/i, 'explore'],
  [/^(edit|write|apply_patch|str_replace|patch|multiedit|notebookedit)$/i, 'edit'],
  [/^(bash|run_code|execute|shell|cmd|node|python|npm|pnpm|yarn|curl|make|docker)$/i, 'exec'],
  [/^(test|vitest|jest|pytest|tsc|lint|eslint|typecheck)$/i, 'verify'],
  [/^(git|gh|deploy|systemctl|kubectl|pm2|restart)$/i, 'ship'],
];
const VERB_HINTS = [
  [/验证|校验|测试|回归|复验|自证|assert|expect|通过|失败|报错/i, 'verify'],
  [/上线|部署|重启|提交|合并|推送|发布|回滚|生效|挂载/i, 'ship'],
  [/修改|新增|实现|改写|重构|补齐|删除|替换|打补丁|写入/i, 'edit'],
  [/执行|运行|跑一次|命令|脚本|npx|node |bash/i, 'exec'],
  [/读取|查看|检索|搜索|定位|排查|勘察|摸底|确认结构|看一下/i, 'explore'],
];

/** 单个 op 的动作类别分布（未归一化的权重表）。 */
export function actionWeightsOf(op) {
  const w = new Map();
  const bump = (k, v) => w.set(k, (w.get(k) ?? 0) + v);
  for (const tool of Array.isArray(op?.tools) ? op.tools : []) {
    for (const [re, cls] of TOOL_CLASS) if (re.test(String(tool))) { bump('t:' + cls, 2); break; }
  }
  const text = String(op?.goal ?? '') + ' ' + String(op?.text ?? '');
  for (const [re, cls] of VERB_HINTS) {
    const m = text.match(new RegExp(re.source, 'gi'));
    if (m) bump('v:' + cls, Math.min(4, m.length));
  }
  return w;
}

/** 对象 token：路径（p:）与疑似标识符（含 -/_ 或驼峰的小写词）。 */
export function objectKeysOf(op) {
  const out = new Set();
  for (const t of groupTokens(String(op?.text ?? ''))) {
    if (t.startsWith('p:')) { out.add(t); continue; }
    const body = t.slice(2);
    if (/[-_]/.test(body) || /[a-z][A-Z]/.test(body)) out.add('w:' + body.toLowerCase());
  }
  return out;
}

function cosine(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let s = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) { const u = big.get(k); if (u !== undefined) s += v * u; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? s / d : 0;
}

function scaledAdd(profile, add, decay) {
  const out = new Map();
  for (const [k, v] of profile) out.set(k, v * decay);
  for (const [k, v] of add) out.set(k, (out.get(k) ?? 0) + v);
  return out;
}

export const DEFAULT_HYBRID = {
  // 词袋路（与 phase-boundary 同量纲，沿用其标定值）
  lexicalEntry: 0.25,
  lexicalDecay: 0.85,
  // 动作路：动作分布余弦低于此值 → 动作类型变了
  actionEntry: 0.30,
  // 新对象率超过此值 → 换了工作对象
  newObjectMax: 0.60,
  // 相位长度压力（长 phase 自动倾向切）；maxOps 硬上限
  pressure: 0.15,
  maxOps: 12,
  lag: 1,
};

/**
 * 多途径因果边界。
 * @param {Array<{text?:string, goal?:string, tools?:string[]}>} ops
 * @param {Partial<typeof DEFAULT_HYBRID>} [opts]
 * @returns {{boundaries:number[], groups:Array<{start:number,end:number}>, scores:Array<object>}}
 */
export function hybridPhaseBoundaries(ops, opts = {}) {
  const o = { ...DEFAULT_HYBRID, ...opts };
  const list = Array.isArray(ops) ? ops : [];
  const n = list.length;
  const lag = Number.isInteger(o.lag) && o.lag > 0 ? o.lag : 1;
  let lexProfile = new Map();
  let actProfile = new Map();
  let objProfile = new Map();
  let phaseStart = 0;
  const boundaries = [];
  const scores = [];
  for (let i = 0; i < n; i += 1) {
    const op = list[i];
    const lex = new Map();
    for (const t of groupTokens(String(op?.text ?? ''))) lex.set(t, (lex.get(t) ?? 0) + 1);
    const act = actionWeightsOf(op);
    const objs = objectKeysOf(op);
    if (i === phaseStart) {
      lexProfile = scaledAdd(new Map(), lex, 1);
      actProfile = scaledAdd(new Map(), act, 1);
      objProfile = new Map([...objs].map((k) => [k, 1]));
      scores.push({ index: i, fresh: true, reason: 'start' });
      continue;
    }
    const probeLex = lag === 1 ? lex : lex;
    const lexSim = cosine(probeLex, lexProfile);
    const actSim = cosine(act, actProfile);
    let fresh = null;
    for (const k of objs) if (!objProfile.has(k)) { fresh = k; break; }
    const newObjRate = objs.size > 0 ? [...objs].filter((k) => !objProfile.has(k)).length / objs.size : 0;
    const len = i - phaseStart;
    const pressure = o.pressure * Math.min(1, len / Math.max(1, o.maxOps));
    const reasons = [];
    if (lexSim - pressure < o.lexicalEntry) reasons.push('lexical');
    if (act.size > 0 && actSim < o.actionEntry) reasons.push('action');
    if (objs.size > 0 && newObjRate > o.newObjectMax) reasons.push('new-object');
    if (len >= o.maxOps) reasons.push('max-ops');
    const isBoundary = reasons.length > 0;
    scores.push({ index: i, lexSim, actSim, newObjRate, pressure, fresh: isBoundary, reasons });
    if (isBoundary) {
      boundaries.push(i);
      phaseStart = i;
      lexProfile = scaledAdd(new Map(), lex, 1);
      actProfile = scaledAdd(new Map(), act, 1);
      objProfile = new Map([...objs].map((k) => [k, 1]));
    } else {
      lexProfile = scaledAdd(lexProfile, lex, o.lexicalDecay);
      actProfile = scaledAdd(actProfile, act, o.lexicalDecay);
      for (const k of objs) objProfile.set(k, (objProfile.get(k) ?? 0) + 1);
    }
  }
  const groups = [];
  { let start = 0; for (const b of boundaries) { groups.push({ start, end: b - 1 }); start = b; } if (n > 0) groups.push({ start, end: n - 1 }); }
  return { boundaries, groups, scores };
}
