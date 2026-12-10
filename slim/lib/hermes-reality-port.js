/**
 * ca-op-slim/lib/hermes-reality-port.js — Hermes reality merge 的纯函数移植（P1）。
 *
 * 只做决策层：S 匹配候选 / 多 strand DECIDE prompt / assignments 解析与校验。
 * 零 IO、零 LLM、不碰 DB；生产接线仍由 scripts/strand-reality.mjs 负责。
 *
 * 权威：release/hermes/ca/theme.py:find_s_candidates / parse_assignments /
 * resolve_assignments；release/hermes/ca/reality.py:format_decide_reality_input /
 * build_reality_decide_prompt。
 */
export const HERMES_REALITY_PORT_VERSION = '1';

const DECIDE_PROMPT = [
  '给定新工作线（strand）和候选 reality（现实工作对象），决定每个 strand 应归入哪个候选 reality，还是另立新 reality。',
  '',
  '## 衔接判定（核心：状态承接，不是语义相似）',
  '',
  '判断 strand 与候选 reality 是否是同一工作对象：',
  '- strand 的「现象与问题」是否承接该 reality.current_status.goals？（正在解决该 reality 的目标）',
  '- strand 是否推进/更新该 reality 的状态？（同一工作的延续/深化/修复）',
  '- **家族一致性**：候选 reality 的成员工作线（member hdls）与 strand 的语义家族是否一致？',
  '',
  '→ 是：merge（归入该 reality）',
  '→ 否：new（另立新 reality）',
  '→ 不确定：new（宁分不并）',
  '',
  '规则：',
  '- action "merge": target = 候选索引（0 起）',
  '- action "new": 所有候选都不合适',
  '- 只对有候选的 strand 决策',
  '',
  '## 输出格式（仅 JSON）',
  '',
  '{"assignments":{"strand_1":{"action":"merge","target":0},"strand_2":{"action":"new"}}}',
  '',
  '输入 strands（含候选）：',
  '{items}',
  '',
  '只输出 JSON 对象，不要其它文字。',
].join('\n');

function asArray(x) { return Array.isArray(x) ? x : []; }

/** S 匹配分候选生成（theme.py:find_s_candidates 的 JS 版）。 */
export function findSCandidates({
  anchors = [],
  realities = [],
  coocEdges = {},
  fusedIds = new Set(),
  alpha = 0.4,
  beta = 0.8,
  rThreshold = 0.5,
  topK = 3,
  idKey = 'reality_id',
} = {}) {
  if (!anchors.length || !realities.length) return [];
  const anchorIds = anchors.map((x) => x && x[idKey]).filter((x) => x !== undefined && x !== null);
  if (!anchorIds.length) return [];
  const edgeWeight = (a, b) => {
    const key = a < b ? a + ':' + b : b + ':' + a;
    const direct = coocEdges instanceof Map ? coocEdges.get(key) : coocEdges[key];
    if (direct !== undefined) return Number(direct) || 0;
    const alt = a < b ? [a, b] : [b, a];
    const mapKey = alt.join(',');
    const v = coocEdges instanceof Map ? coocEdges.get(mapKey) : coocEdges[mapKey];
    return Number(v) || 0;
  };
  const scored = [];
  for (const r of realities) {
    const rid = r && r[idKey];
    if (rid === undefined || rid === null) continue;
    let ws = 0;
    let num = 0;
    for (const a of anchorIds) {
      const w = fusedIds.has(a) ? beta : alpha;
      let d;
      if (rid === a) d = 0;
      else {
        const weight = edgeWeight(rid, a);
        if (!(weight > 0)) continue;
        d = 1 / (weight + 1);
      }
      ws += w * d;
      num += w;
    }
    const s = num > 0 ? ws / num : Infinity;
    if (s <= rThreshold) {
      scored.push({ ...r, [idKey]: rid, s_score: s });
    }
  }
  scored.sort((a, b) => (a.s_score - b.s_score) || (Number(a[idKey]) - Number(b[idKey])));
  return scored.slice(0, Math.max(0, Math.trunc(Number(topK) || 0)));
}

/** 多 strand 决策输入格式化（reality.py:format_decide_reality_input 的 JS 版）。 */
export function formatDecideRealityInput(strandsWithCandidates = []) {
  const sections = [];
  for (let i = 0; i < strandsWithCandidates.length; i += 1) {
    const item = strandsWithCandidates[i] || {};
    const st = item.strand || item;
    const lines = ['# Strand ' + (i + 1)];
    if (st.hdl) lines.push('hdl: ' + st.hdl);
    const ooda = st.ooda && typeof st.ooda === 'object' ? st.ooda : {};
    const order = ['现象与问题', '决策与方案', '依据与证据', '后续行动'];
    for (const group of order) {
      const items = asArray(ooda[group]);
      if (!items.length) continue;
      lines.push('## ' + group);
      for (const it of items) lines.push('- ' + it);
    }
    const cands = asArray(item.candidates);
    if (cands.length) {
      lines.push('## 候选 reality');
      for (let ci = 0; ci < cands.length; ci += 1) {
        const c = cands[ci] || {};
        const name = c.name || c.title || '';
        const h = c.hdl || '';
        const cs = c.current_status && typeof c.current_status === 'object' ? c.current_status : {};
        let goals = asArray(cs.goals);
        if (!goals.length && c.ooda && typeof c.ooda === 'object') goals = asArray(c.ooda['后续行动']);
        lines.push('  [' + ci + '] ' + (name || h || '(未命名)'));
        if (h && h !== name) lines.push('      hdl: ' + h);
        if (goals.length) lines.push('      goals: ' + goals.join('; '));
        const members = asArray(c.member_hdls);
        if (members.length) lines.push('      成员: ' + members.join('; '));
      }
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

/** 构建 Hermes 多 strand DECIDE prompt；无候选的 strand 自动过滤。 */
export function buildRealityDecidePromptMulti(strandsWithCandidates = []) {
  const withCand = strandsWithCandidates.filter((x) => asArray(x && x.candidates).length > 0);
  return DECIDE_PROMPT.replace('{items}', formatDecideRealityInput(withCand));
}

/** 宽松解析 assignments；非法/缺 target → new（宁分不并）。 */
export function parseRealityAssignments(text) {
  if (!text) return {};
  let data;
  try { data = JSON.parse(String(text)); } catch { return {}; }
  const assigns = data && typeof data === 'object' ? data.assignments : null;
  if (!assigns || typeof assigns !== 'object' || Array.isArray(assigns)) return {};
  const out = {};
  for (const [key, val] of Object.entries(assigns)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const action = String(val.action || '').toLowerCase();
    const entry = { action: action === 'merge' || action === 'new' ? action : 'new' };
    if (entry.action === 'merge') {
      const t = val.target;
      if (typeof t === 'number' && Number.isInteger(t) && t >= 0) entry.target = t;
      else entry.action = 'new';
    }
    out[String(key)] = entry;
  }
  return out;
}

/**
 * 补全 assignments：无候选/未覆盖 → new；target 越界 → new。
 * @param {Array<{hdl?:string, candidates?:Array<object>}>} [strands]
 * @param {Record<string, {action?:string, target?:number}>} [parsed]
 * @returns {Record<string, {action:string, target?:number}>} 键 = strand hdl
 */
export function resolveAssignments(strands = [], parsed = {}) {
  const withCand = strands.filter((s) => asArray(s && s.candidates).length > 0);
  const out = {};
  for (const s of strands) {
    const hdl = String(s && s.hdl || '');
    let entry = null;
    if (asArray(s && s.candidates).length > 0) {
      if (Object.prototype.hasOwnProperty.call(parsed, hdl)) entry = parsed[hdl];
      else {
        const idx = withCand.indexOf(s) + 1;
        entry = parsed['strand_' + idx];
      }
    }
    if (!entry || typeof entry !== 'object') entry = { action: 'new' };
    if (entry.action === 'merge') {
      const n = asArray(s.candidates).length;
      if (!Number.isInteger(entry.target) || entry.target < 0 || entry.target >= n) entry = { action: 'new' };
    }
    out[hdl] = { ...entry };
  }
  return out;
}
