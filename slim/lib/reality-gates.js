/**
 * lib/reality-gates.js — reality 归并的**代码闸门**（移植自 Hermes ca/reality.py）。
 *
 * 定位：4B 负责归并（CREATE/MERGE/DECIDE），但这些闸门**不信任 4B**——它们在代码层校验、
 * 拒绝、抢救、截断，保证落库的 reality 不丢事实、不超限、时间线不重复。
 *
 * 权威锚点（~/.hermes/profiles/tester/plugins/ca_assembler/ca/reality.py）：
 *   - extract_lexical_anchors (:367)  事实锚点 = 日期 / 数字+单位 / 路径 / ASCII 专名
 *   - _section_anchor_coverage (:389) 新列表对旧列表的锚点覆盖率
 *   - guard_merge_consolidation (:402) 两道守卫：条数缩水 <50% 拒 / 锚点覆盖 <70% 拒
 *   - salvage_new_items (:432)        拒绝后只保留"旧列表里没有的新条目"（APPEND）
 *   - throttle_append (:452)          抢救追加也要节流（上限 5 条）
 *   - build_size_warnings (:463)      超限段 → 注入 merge prompt 的合并警告
 *   - build_force_note (:500)         上次超限被拒 → 强化重试指令
 *   - truncate_by_anchor_priority (:520) 代码兜底：按锚点丰富度截断
 *   - enforce_section_limits (:535)   落库前保证各段 ≤ 上限
 *   - append_timeline_hdl (:551)      timeline 追加防重（结构与末条一致才追加）
 *
 * 与 Hermes 的差异（层级对齐，2026-09-30）：输入单元是 **Fct（phase 级）** 而非 Hermes 的
 * strand（话题块级）；闸门本身与单元无关，故原样移植。SECTION_LIMITS 沿用 Hermes 取值。
 *
 * 纯函数：零 IO / 零 LLM / 不碰时钟（timeline 的 ts 由调用方传入）。
 */

/** 各段条数上限（对齐 Hermes SECTION_LIMITS，:334）。 */
export const REALITY_SECTION_LIMITS = {
  current_state: 5,
  key_facts: 5,
  goals: 8,
  context: 8,
};

/** 段中文名（注入 prompt 的警告文案用）。 */
export const SECTION_CN_NAMES = {
  current_state: '当前状态',
  key_facts: '持久事实',
  goals: '目标',
  context: '资源引用',
};

const ANCHOR_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const ANCHOR_NUMBER_RE = /\b\d+(?:\.\d+)?\s*(?:GB|MB|KB|TB|ms|秒|分钟|小时|天|次|条|个|人|万|亿)\b/gi;
// DSH 增量（相对 Hermes :353）：扩展名表补 jsonl / zstd / log / db / sqlite——
// 本仓库的核心载体就是 session.v4.jsonl.zstd 与 ca_topics.db，Hermes 的列表里没有它们。
const ANCHOR_PATH_RE = /(?:[A-Za-z]:\\[^\s"']+|[\w./\\-]+\.(?:py|ts|js|jsx|md|yaml|yml|json|jsonl|zstd|log|db|sqlite|sh|ps1|cmd|bat|toml|ini|cfg|rs|go|safetensors|gguf)|(?:https?:\/\/\S+|hf-mirror\.com|huggingface\.co))/gi;
const ANCHOR_ASCII_TOKEN_RE = /\b[A-Za-z][A-Za-z0-9_]{3,}\b/g;

/**
 * 锚点停用词。前半段对齐 Hermes _ANCHOR_STOPWORDS（:360）；后半段是 **DSH 增量**：
 * 真实库审计发现，日志里高频的通用代码词（skip/turn/stage/config…）会被 ASCII 专名规则
 * 误判成"可验证锚点"，既虚高 memberAnchors 又压低覆盖率（首个基线：覆盖率 0.647、
 * 低覆盖占比 47.6%，而丢失锚点 Top 全是这类词）。只拉黑**裸词**，
 * 路径锚点（lib/ca-db.js、config.py）不受影响——它们走 ANCHOR_PATH_RE。
 */
export const ANCHOR_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'been',
  'were', 'will', 'would', 'should', 'into', 'upon', 'after', 'before',
  // ── DSH 增量：通用代码/日志词 ──
  'skip', 'turn', 'turns', 'stage', 'role', 'type', 'types', 'data', 'name', 'names',
  'value', 'values', 'file', 'files', 'line', 'lines', 'path', 'paths', 'test', 'tests',
  'tool', 'tools', 'call', 'calls', 'result', 'results', 'error', 'errors',
  'content', 'message', 'messages', 'session', 'sessions', 'user', 'users',
  'assistant', 'config', 'cache', 'summary', 'state', 'status', 'index',
  'count', 'list', 'item', 'items', 'args', 'json', 'text', 'chars', 'tokens',
  'true', 'false', 'null', 'undefined', 'void', 'string', 'number', 'object',
]);

/**
 * 提取事实锚点：日期 / 数字+单位 / 路径 / ASCII 专名。
 * 中文正文不作为锚点（无法可靠比对），只取可验证载体。
 * @param {string|null|undefined} text
 * @returns {Set<string>} 小写锚点集合
 */
export function extractLexicalAnchors(text) {
  const anchors = new Set();
  const s = text === null || text === undefined ? '' : String(text);
  if (!s) return anchors;
  for (const m of s.matchAll(ANCHOR_DATE_RE)) anchors.add(m[0].toLowerCase());
  for (const m of s.matchAll(ANCHOR_NUMBER_RE)) anchors.add(m[0].toLowerCase());
  for (const m of s.matchAll(ANCHOR_PATH_RE)) anchors.add(m[0].toLowerCase());
  for (const m of s.matchAll(ANCHOR_ASCII_TOKEN_RE)) {
    const tok = m[0].toLowerCase();
    if (!ANCHOR_STOPWORDS.has(tok)) anchors.add(tok);
  }
  return anchors;
}

function anchorsOf(items) {
  const out = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    for (const a of extractLexicalAnchors(String(it))) out.add(a);
  }
  return out;
}

function nonEmptyStrings(items) {
  return (Array.isArray(items) ? items : []).map((x) => String(x)).filter((s) => s.trim() !== '');
}

/**
 * 新列表对旧列表的锚点覆盖率（0~1）。旧列表无锚点（纯中文）→ 返回 1（保守放行）。
 * @param {Array<string>} oldItems
 * @param {Array<string>} newItems
 * @returns {number}
 */
export function sectionAnchorCoverage(oldItems, newItems) {
  const oldAnchors = anchorsOf(oldItems);
  if (oldAnchors.size === 0) return 1;
  const newAnchors = anchorsOf(newItems);
  let inter = 0;
  for (const a of oldAnchors) if (newAnchors.has(a)) inter += 1;
  return inter / oldAnchors.size;
}

/**
 * merge 结果守卫（对齐 Hermes guard_merge_consolidation，:402）。
 * Layer 1 trivialShrink：新条数 < 旧条数 50% → 拒绝（合并过度，丢事实风险）
 * Layer 2 lowAnchorCoverage：锚点覆盖 < 70% → 拒绝（关键锚点丢失）
 * @param {Record<string, string[]>} oldCs 旧 current_status
 * @param {Record<string, string[]>} newCs 4B 给出的新 current_status
 * @param {{sections?:string[], shrinkRatio?:number, minCoverage?:number}} [opts]
 * @returns {{approved:boolean, reason:string|null, failedSections:string[]}}
 */
export function guardMergeConsolidation(oldCs, newCs, opts = {}) {
  const sections = Array.isArray(opts.sections) && opts.sections.length > 0 ? opts.sections : ['key_facts', 'goals'];
  const shrinkRatio = Number.isFinite(opts.shrinkRatio) ? opts.shrinkRatio : 0.5;
  const minCoverage = Number.isFinite(opts.minCoverage) ? opts.minCoverage : 0.7;
  const failed = [];
  let reason = null;
  for (const section of sections) {
    const oldItems = nonEmptyStrings(oldCs && oldCs[section]);
    const newItems = nonEmptyStrings(newCs && newCs[section]);
    if (oldItems.length === 0) continue;
    if (newItems.length < oldItems.length * shrinkRatio) {
      failed.push(section);
      reason = reason || 'trivial_shrink';
      continue;
    }
    if (sectionAnchorCoverage(oldItems, newItems) < minCoverage) {
      failed.push(section);
      reason = reason || 'low_anchor_coverage';
    }
  }
  return { approved: failed.length === 0, reason, failedSections: failed };
}

/**
 * 守卫拒绝后的抢救：只保留"旧列表里没有的新条目"（去重，保序）。
 * @returns {{op:'APPEND', items:string[]} | {op:'KEEP'}}
 */
export function salvageNewItems(oldCs, newCs, section) {
  const oldKeys = new Set(nonEmptyStrings(oldCs && oldCs[section]).map((s) => s.trim().toLowerCase()));
  const fresh = [];
  for (const it of nonEmptyStrings(newCs && newCs[section])) {
    const key = it.trim().toLowerCase();
    if (key && !oldKeys.has(key)) fresh.push(it);
  }
  return fresh.length > 0 ? { op: 'APPEND', items: fresh } : { op: 'KEEP' };
}

/**
 * 超限追加节流：只收真新增，上限 cap 条（对齐 Hermes throttle_append，:452）。
 * DSH 增量：**段内也去重**（Hermes 只与旧列表比），否则重复项会白占额度。
 */
export function throttleAppend(oldItems, newItems, cap = 5) {
  const seen = new Set(nonEmptyStrings(oldItems).map((s) => s.trim().toLowerCase()));
  const fresh = [];
  for (const it of nonEmptyStrings(newItems)) {
    const key = it.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fresh.push(it);
  }
  return fresh.slice(0, Math.max(0, cap));
}

/** 超限检测：返回 {section: count}（count > 上限）。 */
export function findOversizedSections(cs) {
  const out = {};
  if (!cs || typeof cs !== 'object') return out;
  for (const [section, limit] of Object.entries(REALITY_SECTION_LIMITS)) {
    const count = nonEmptyStrings(cs[section]).length;
    if (count > limit) out[section] = count;
  }
  return out;
}

/** 超限警告（注入 merge prompt；无超限返回空串）。 */
export function buildSizeWarnings(reality) {
  const cs = reality && reality.current_status;
  if (!cs || typeof cs !== 'object') return '';
  const warnings = [];
  for (const [section, limit] of Object.entries(REALITY_SECTION_LIMITS)) {
    const count = nonEmptyStrings(cs[section]).length;
    if (count > limit) {
      warnings.push(
        'WARNING: "' + (SECTION_CN_NAMES[section] || section) + '" 已有 ' + count + ' 条（上限 ' + limit + ' 条）。\n'
        + '本次必须合并该段：按主题归类，重复/已解决条目合并或删除，保留日期/数值/路径等关键锚点。',
      );
    }
  }
  return warnings.length > 0 ? '<section_size_warnings>\n' + warnings.join('\n\n') + '\n</section_size_warnings>' : '';
}

/** 强化重试指令（上次输出超限被拒时注入）。 */
export function buildForceNote(oversized) {
  const entries = Object.entries(oversized || {});
  if (entries.length === 0) return '';
  const lines = ['<force_consolidation>',
    '上次输出被拒绝：以下字段超过上限，本次必须压缩到限内（硬性要求，不允许逐条保留）：'];
  for (const [section, count] of entries.sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
    const limit = REALITY_SECTION_LIMITS[section] ?? 5;
    lines.push('- ' + (SECTION_CN_NAMES[section] || section) + ': ' + count + ' 条 → 必须 ≤' + limit + ' 条。'
      + ' 按主题归类合并，同主题多条并成一条，保留日期/数值/路径锚点，丢弃纯描述/已解决条目。');
  }
  lines.push('</force_consolidation>');
  return lines.join('\n');
}

/** 代码兜底：按锚点丰富度截断保留（带锚点的可验证事实优先）。 */
export function truncateByAnchorPriority(items, limit) {
  const scored = nonEmptyStrings(items).map((s) => ({ s, n: extractLexicalAnchors(s).size }));
  scored.sort((a, b) => b.n - a.n);
  return scored.slice(0, Math.max(0, limit)).map((x) => x.s);
}

/** 落库前强制各段不超限（原地修改并返回）。 */
export function enforceSectionLimits(cs) {
  if (!cs || typeof cs !== 'object') return cs;
  for (const [section, limit] of Object.entries(REALITY_SECTION_LIMITS)) {
    const items = nonEmptyStrings(cs[section]);
    if (items.length > limit) cs[section] = truncateByAnchorPriority(items, limit);
  }
  return cs;
}

/**
 * timeline 追加防重：空 hdl 不追加；与末条相同不追加（保持演变序列唯一）。
 * 末条兼容 str（存量）或 {hdl} 对象（新结构）。原地修改并返回。
 * @param {Array<string|{hdl:string, ts:number|null}>} timeline
 * @param {string} hdl
 * @param {number} ts 由调用方传入（本模块不碰时钟）
 */
export function appendTimelineHdl(timeline, hdl, ts) {
  const h = String(hdl ?? '').trim();
  if (!h) return timeline;
  const list = Array.isArray(timeline) ? timeline : [];
  if (list.length > 0) {
    const last = list[list.length - 1];
    const lastHdl = last && typeof last === 'object' ? last.hdl : last;
    if (String(lastHdl ?? '').trim() === h) return list;
  }
  list.push({ hdl: h, ts: Number.isFinite(ts) ? ts : null });
  return list;
}
