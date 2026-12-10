/**
 * lib/object-axis.js — 「窄任务分解」参照轴（纯函数，零 IO / 零 LLM）。
 *
 * 动机（PHASE-EVAL-STANDARD §5.4 选项 3）：让模型做全局语义判断（"这段里有没有两条工作线"）
 * 在真实材料上不稳（flip 14–72%）。本模块把它降敏成一个**更客观的窄任务**：
 *   模型只逐 op 回答"主要在操作哪个具体对象"，**不做边界判断**；
 *   边界完全由代码按"对象是否变化"聚合得出（确定性、可复跑、可审计）。
 *
 * 与 lib/phase-refine.js 的分工：本模块只产出**参照边界**；2×2 / P_D / P_FA / MCC / 互信息
 * 仍由 phase-refine.js 的 baselinesFor/detectionMetrics 计算，runner 负责组合。
 */
import { extractLexicalAnchors } from '../../lib/reality-gates.js';
import { lenientJson, normalizeBoundaries } from './phase-refine.js';

export const OBJECT_AXIS_VERSION = '1';
export const OBJECT_AXIS_DEFAULTS = { maxChars: 320 };

function clip(s, n) { return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n); }

/** 对象名归一：小写 + 去空白/标点（仅用于比较，不改写原串）。 */
export function normalizeObjectName(s) {
  return String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 对象标注 prompt（一轮一次调用，覆盖该轮全部 op）。
 * @param {Array<{operationId:number, goal?:string, text?:string}>} ops
 * @param {{maxChars?:number, variant?:'primary'|'fine'|'coarse'}} [opts]
 *   primary = 主对象粒度（偏文件/表）；fine = **对齐翻转**（精确到文件/表/键，同目录不同文件也必须分开）；
 *   coarse = **工作对象/交付物粒度**（"未来可能被单独问到的那件事"，同一件事里换文件不算换对象）
 */
export function buildObjectPrompt(ops, { maxChars = OBJECT_AXIS_DEFAULTS.maxChars, variant = 'primary' } = {}) {
  const rules = variant === 'fine'
    ? [
      '3. 主对象取**最细粒度**的载体（精确到文件 / 表 / 配置键），不要用目录或模块统称；',
      '4. 即使两个 op 在同一目录/同一插件下，只要具体文件、表或配置键不同，就必须给**不同的** object；',
    ]
    : variant === 'coarse'
      ? [
        '3. object 是**工作对象 / 交付物**：这件"事"未来会被单独问到（例如"wide-dock 布局"、"操作摘要落库链路"、"桌面端部署校验"），用 4–12 字命名；',
        '4. 同一件事里**换文件、换工具、换动作（探查→修改→验证→写文档）都不算换对象**；只有整件事换了才换；同一件事在不同 op 里必须写成**完全相同的字符串**；',
      ]
      : [
        '3. 一个 op 只给一个**主对象**（若涉及多个，选本 op 花力气最多的那个）；',
        '4. **同一个对象在不同 op 里必须写成完全相同的字符串**（大小写/空格/后缀一致），这样代码才能聚在一起；',
      ];
  const lines = [
    '你是「操作对象」标注器。下面是同一轮内**按时间顺序**排列的 op 摘要。',
    '对每个 op，回答它主要在操作什么**具体对象**（模块 / 文件 / 脚本 / 配置键 / 数据库表 / 文档 / 子系统）。',
    '规则：',
    '1. 只输出严格 JSON，不要围栏、不要解释；',
    '2. object 必须是材料里出现过的**具体**对象：路径、带扩展名的文件名、表名、配置键、系统/插件名；"配置""文档""代码""环境"这类泛化词不合格；',
    ...rules,
    '5. 无法判断时 object 填 ""（空串），**不要编造**；',
    '输出：{"ops":[{"id":<opId>,"object":"<对象名>"}, ...]}',
    '必须覆盖全部 op，id 用给定值。',
    '',
    'op 列表：',
  ];
  for (const op of Array.isArray(ops) ? ops : []) {
    lines.push('- id=' + String(op && op.operationId) + ' | 目标: ' + clip(op && op.goal, 120) + ' | 摘要: ' + clip(op && op.text, maxChars));
  }
  return lines.join('\n');
}

/**
 * 解析对象标注。缺 id / 非法 JSON 都如实记录（不静默补全）。
 * @returns {{labels:Array<{id:number,object:string}>, missing:number[], extra:number[], invalid:boolean}}
 */
export function parseObjectLabels(text, opIds) {
  const ids = (Array.isArray(opIds) ? opIds : []).map(Number);
  const obj = lenientJson(text);
  if (!obj || !Array.isArray(obj.ops)) return { labels: ids.map((id) => ({ id, object: '' })), missing: ids.slice(), extra: [], invalid: true };
  const byId = new Map();
  const extra = [];
  for (const row of obj.ops) {
    const id = Number(row && row.id);
    if (!ids.includes(id)) { if (Number.isFinite(id)) extra.push(id); continue; }
    byId.set(id, String((row && row.object) ?? '').trim());
  }
  const labels = ids.map((id) => ({ id, object: byId.has(id) ? byId.get(id) : '' }));
  return { labels, missing: labels.filter((l) => !byId.has(l.id)).map((l) => l.id), extra, invalid: false };
}

/**
 * 落地性闸门：object 里若含可验证锚点（路径/文件名/表名/数字），必须出现在该 op 的材料里。
 * 纯中文对象无法验证 → 放行（verifiable=false）。
 * @param {string} object
 * @param {string} opText
 */
export function groundObject(object, opText) {
  const anchors = [...extractLexicalAnchors(object)];
  if (anchors.length === 0) return { grounded: true, verifiable: false, anchors: [], present: 0 };
  const text = String(opText ?? '').toLowerCase();
  let present = 0;
  for (const a of anchors) if (text.includes(a)) present += 1;
  return { grounded: present > 0, verifiable: true, anchors, present };
}

/**
 * 标签归一（确定性）：
 *   ① 按归一化字符串分组（同一对象的写法差异）；
 *   ② 再把**锚点集合完全相同**（非空）的分组合并（"config.ts" 与 "配置文件 config.ts"）。
 * @param {Array<{id:number, object:string}>} labels
 * @returns {{labels:Array<{id:number,object:string,canon:string}>, groups:Array<{canon:string,members:number[],variants:string[]}>, merges:number}}
 */
export function canonicalizeLabels(labels) {
  const list = Array.isArray(labels) ? labels : [];
  const byNorm = new Map();
  for (const l of list) {
    const object = String((l && l.object) ?? '').trim();
    const norm = normalizeObjectName(object);
    if (norm === '') continue;
    if (!byNorm.has(norm)) byNorm.set(norm, { canon: object, members: [], variants: new Set() });
    const g = byNorm.get(norm);
    if (!g.variants.has(object)) g.variants.add(object);
    g.members.push(Number(l.id));
  }
  // ② 锚点集合相同的组再合并
  const byAnchors = new Map();
  const merged = [];
  let merges = 0;
  for (const g of byNorm.values()) {
    const anchors = [...extractLexicalAnchors(g.canon)].sort().join('|');
    if (anchors === '') { merged.push(g); continue; }
    if (!byAnchors.has(anchors)) { byAnchors.set(anchors, g); merged.push(g); continue; }
    const host = byAnchors.get(anchors);
    for (const m of g.members) host.members.push(m);
    for (const v of g.variants) host.variants.add(v);
    merges += 1;
  }
  const canonOf = new Map();
  const groups = merged.map((g) => {
    const canon = g.canon;
    for (const m of g.members) canonOf.set(m, canon);
    return { canon, members: g.members.slice().sort((a, b) => a - b), variants: [...g.variants] };
  });
  return {
    labels: list.map((l) => ({ id: Number(l && l.id), object: String((l && l.object) ?? '').trim(), canon: canonOf.get(Number(l && l.id)) ?? '' })),
    groups, merges,
  };
}

/**
 * 对象边界（代码聚合）：op i 与 i-1 的 canon 都非空且不同 → 在 gap i 切。
 * @param {Array<{id:number, object:string, canon:string}>} orderedLabels 按 op 顺序（0-based）
 * @returns {{boundaries:number[], runs:Array<{canon:string,start:number,end:number}>}}
 */
export function objectBoundaries(orderedLabels) {
  const list = Array.isArray(orderedLabels) ? orderedLabels : [];
  const boundaries = [];
  const runs = [];
  for (let i = 0; i < list.length; i += 1) {
    const canon = String((list[i] && list[i].canon) ?? '');
    if (i > 0) {
      const prev = String((list[i - 1] && list[i - 1].canon) ?? '');
      if (canon !== '' && prev !== '' && canon !== prev) boundaries.push(i);
    }
    if (runs.length === 0 || runs[runs.length - 1].canon !== canon) runs.push({ canon, start: i, end: i });
    else runs[runs.length - 1].end = i;
  }
  return { boundaries: normalizeBoundaries(boundaries, list.length), runs };
}

/** 两次标注的一致性（逐 op canon 相同率 + 边界集 Jaccard）。 */
export function labelStability(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  const n = Math.min(a.length, b.length);
  let same = 0;
  for (let i = 0; i < n; i += 1) if (String(a[i]?.canon ?? '') === String(b[i]?.canon ?? '')) same += 1;
  const A = new Set(objectBoundaries(a).boundaries);
  const B = new Set(objectBoundaries(b).boundaries);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  const union = A.size + B.size - inter;
  return { compared: n, same, ratio: n > 0 ? same / n : 1, boundaryJaccard: union > 0 ? inter / union : 1, leftCount: A.size, rightCount: B.size };
}

/** 对象参照的覆盖统计（供汇总：空标注 / 未落地 / 单对象轮）。 */
export function objectAxisStats(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const ops = list.reduce((a, r) => a + (Number(r.ops) || 0), 0);
  const labelled = list.reduce((a, r) => a + (Number(r.labelled) || 0), 0);
  const ungrounded = list.reduce((a, r) => a + (Number(r.ungrounded) || 0), 0);
  const boundaries = list.reduce((a, r) => a + (Number(r.boundaries) || 0), 0);
  return {
    turns: list.length, ops, labelled,
    labelRate: ops > 0 ? labelled / ops : 0,
    ungrounded, ungroundedRate: labelled > 0 ? ungrounded / labelled : 0,
    objectBoundaries: boundaries,
    objectBoundaryRate: ops > 1 ? boundaries / (ops - list.length) : 0,
  };
}
