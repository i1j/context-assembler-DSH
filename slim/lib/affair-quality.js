/**
 * lib/affair-quality.js — affair 产出的**内容级**质量判据（2026-10-15 质量审计 P0-2 的一部分）。
 *
 * 背景：`MIN_AFFAIR_SUBSTANCE_CHARS=16` 只拦 1 字符解析残片，拦不住「把工具/命令过程抄进 OODA」。
 * 只读审计（10-15，285 行）实测 **18.6%** 的行含 `run_code/grep/bash/[tool-call` 等过程叙述，例如
 * 「决策与方案: 使用 grep 确认 mount 调用锚点唯一性后，执行 create 命令…」。这类内容对下一轮云端
 * LLM 是噪声——它描述的是**工具机制**，不是工作对象/状态。
 *
 * 判据分两层（避免一刀切误删）：
 *   - `AFFAIR_TOOL_MENTION_RE`：**宽**判据，裸工具名也算，只用于计数/审计（不进清洗）。
 *   - `AFFAIR_TOOL_PROCESS_RE`：**严**判据，要求「动词 + 工具/命令」结构，用于就地清洗；
 *     以工具名作主语的合法事实（「grep 超时导致构建失败，已把匹配上限调低」）不命中。
 *
 * 清洗守卫：若删掉命中项后该 affair 的四段实质字符 < minSubstance，则**整条保持原样**并计入
 * `keptFlagged`（宁可留噪声，也不把一条 affair 洗成空条——空条会被落库层当无有效 OODA 跳过）。
 */
import { FCT_OODA_KEYS, normalizeStrList } from './fct-affair.js';

/** 宽判据：出现即算「提到工具」（计数/审计用，不用于删除）。 */
export const AFFAIR_TOOL_MENTION_RE = /(?:```|\[tool-call\b|\brun_code\b|\bgrep\b|\bbash\b|\bnpm\b|\bpnpm\b|\bsystemctl\b|\/api\/|Read\(|Bash\()/i;

/** 严判据：过程叙述（动词+工具/命令、围栏、原始工具回显、shell 退出行）。用于清洗。 */
export const AFFAIR_TOOL_PROCESS_RE = /(?:```|\[tool-call\b|\[Command finished|(?:执行|调用|运行|使用|通过|用)[\s\u0060]*(?:run_code|grep|bash|read|write|edit|命令|工具)|\b(?:run_code|grep|bash)\s*(?:调用|执行|命令|工具|确认|读取|查询|报错)|(?:命令|工具)\s*(?:输出|报错|回显)|\b(?:npm|pnpm)\s+(?:run|install|test)\b|\bgit\s+(?:commit|add|push|status|diff|log)\b|\bsystemctl\s+(?:restart|status|start|stop)\b|\bnode\s+scripts\/|\bnpx\s+)/i;

/** 单项是否过程叙述（严判据）。 */
export function isToolProcessItem(value) {
  return AFFAIR_TOOL_PROCESS_RE.test(String(value ?? ''));
}

/** OODA 四段实质字符数（与 l2-run.affairSubstance 同口径；此处自带实现避免循环依赖）。 */
function substanceOf(affairs) {
  let n = 0;
  for (const a of Array.isArray(affairs) ? affairs : []) {
    const ooda = a?.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    for (const key of Object.keys(ooda)) {
      const list = Array.isArray(ooda[key]) ? ooda[key] : [];
      for (const v of list) n += String(v ?? '').trim().length;
    }
  }
  return n;
}

/**
 * 质量计数（不改内容）：审计脚本/账本趋势用。
 * @returns {{oodaItems:number, toolMentions:number, toolProcessItems:number}}
 */
export function affairQualityFlags(affairs) {
  let oodaItems = 0;
  let toolMentions = 0;
  let toolProcessItems = 0;
  for (const a of Array.isArray(affairs) ? affairs : []) {
    const ooda = a?.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    for (const key of FCT_OODA_KEYS) {
      for (const v of normalizeStrList(ooda[key])) {
        oodaItems += 1;
        const s = String(v);
        if (AFFAIR_TOOL_MENTION_RE.test(s)) toolMentions += 1;
        if (AFFAIR_TOOL_PROCESS_RE.test(s)) toolProcessItems += 1;
      }
    }
  }
  return { oodaItems, toolMentions, toolProcessItems };
}

/** 复制率计入分母的最短项长：更短的项（「完成」「已修」）在材料里偶合，不当作搬运。 */
export const COPY_RATIO_MIN_ITEM_CHARS = 8;

/** 空白归一：折叠连续空白并 trim（材料与产出两侧同口径）。 */
function normalizeWs(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 前向质量埋点（确定性、零 LLM、不读盘）：生成时算一次，写进 args_json.quality。
 *
 * 为什么在生成时算（2026-10-15 用户问「能否靠统计积累标定 P0-2 两项判据」）：
 * 材料**从未落库**，事后算复制率必须重建材料，而只有 18.4% 的行带 material_hash 可自校验；
 * 生成时顺手算完写下来，零额外成本且可复现，1-2 周即可积累真实分布。
 *
 * 口径（冻结；改口径必须发新字段名，否则历史分布不可比）：
 *   - copy_ratio：长度 ≥ COPY_RATIO_MIN_ITEM_CHARS 的 OODA 项中，「空白归一后**原样包含于本轮材料**」的
 *     字符占比（保守下界）。整段搬运 ⇒ 1；改写/提炼 ⇒ 明显偏低；无长项 ⇒ null。
 *   - copy_basis_chars：上述分母（长项字符总数），供复算与分桶。
 *   - ooda_chars / ooda_items：四段实质字符与项数（含短项）。
 *   - material_chars：本轮材料字符数（空白归一后）。
 *   - double_empty：所有 affair 的「背景与约束」「后续行动」都为空（无 affair ⇒ false）。
 * @param {{affairs?:Array<object>, material?:string}} [a]
 */
export function qualityMetricsOf({ affairs, material } = {}) {
  const list = Array.isArray(affairs) ? affairs : [];
  const mat = normalizeWs(material);
  let oodaChars = 0;
  let oodaItems = 0;
  let basisChars = 0;
  let copiedChars = 0;
  let allDoubleEmpty = list.length > 0;
  for (const a of list) {
    const ooda = a?.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    const bg = normalizeStrList(ooda['背景与约束']).filter((v) => String(v ?? '').trim() !== '');
    const next = normalizeStrList(ooda['后续行动']).filter((v) => String(v ?? '').trim() !== '');
    if (bg.length > 0 || next.length > 0) allDoubleEmpty = false;
    for (const key of FCT_OODA_KEYS) {
      for (const v of normalizeStrList(ooda[key])) {
        const s = normalizeWs(v);
        if (s === '') continue;
        oodaItems += 1;
        oodaChars += s.length;
        if (s.length >= COPY_RATIO_MIN_ITEM_CHARS) {
          basisChars += s.length;
          if (mat.includes(s)) copiedChars += s.length;
        }
      }
    }
  }
  return {
    copy_ratio: basisChars > 0 ? +((copiedChars / basisChars).toFixed(3)) : null,
    copy_basis_chars: basisChars,
    ooda_chars: oodaChars,
    ooda_items: oodaItems,
    material_chars: mat.length,
    affair_count: list.length,
    double_empty: allDoubleEmpty,
  };
}

/**
 * 就地清洗过程叙述项。
 * @param {Array<object>} affairs
 * @param {{minSubstance?:number}} [opts]
 * @returns {{affairs:Array<object>, dropped:number, keptFlagged:number, flaggedItems:number}}
 *   dropped = 实际删除的项数；keptFlagged = 因清洗后会变空条而整条保留的条数；flaggedItems = 后者的命中项数。
 */
export function sanitizeAffairToolLeak(affairs, opts = {}) {
  const min = Number.isFinite(opts.minSubstance) && opts.minSubstance > 0 ? opts.minSubstance : 16;
  const list = Array.isArray(affairs) ? affairs : [];
  const out = [];
  let dropped = 0;
  let keptFlagged = 0;
  let flaggedItems = 0;
  for (const a of list) {
    if (!a || typeof a !== 'object') { out.push(a); continue; }
    const ooda = a.ooda && typeof a.ooda === 'object' ? a.ooda : {};
    const next = {};
    let removed = 0;
    for (const key of FCT_OODA_KEYS) {
      const items = normalizeStrList(ooda[key]);
      const kept = [];
      for (const v of items) {
        if (isToolProcessItem(v)) { removed += 1; continue; }
        kept.push(v);
      }
      next[key] = kept;
    }
    if (removed === 0) { out.push(a); continue; }
    const candidate = { ...a, ooda: next };
    if (substanceOf([candidate]) >= min) { out.push(candidate); dropped += removed; continue; }
    out.push(a);
    keptFlagged += 1;
    flaggedItems += removed;
  }
  return { affairs: out, dropped, keptFlagged, flaggedItems };
}
