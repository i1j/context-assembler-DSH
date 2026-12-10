/**
 * lib/fct-build.js — Fct（phase 级阶段结论）的 prompt / 解析 / 代码闸门（纯函数，零 IO / 零 LLM）。
 *
 * 与 scripts/offline-fct-pipeline.mjs 内联版本的差别：抽成模块以便多个离线 runner 复用与单测；
 * prompt 文案、hdl 闸门、数字白名单口径与 2026-09-30 离线验收版**保持一致**（不重新发明）。
 */
import { lenientJson } from './phase-refine.js';

const NL = String.fromCharCode(10);
const CJK_RE = /[\u4e00-\u9fff]/;

export const FCT_SYSTEM = '你是研发会话的阶段压缩器。你只做一件事：把一个任务阶段的材料压缩成阶段结论，供后续云端 LLM 继续推理。输出严格 JSON。';

export const FCT_RULES = [
  '【目标】最大化单位 token 对后续推理的可用信息——不是复述，不是重建。', '',
  '【必须留下】',
  '1) 本阶段在操作什么对象（模块/插件/脚本/配置/表/文档/系统），用它可被认出的名字；',
  '2) 这些对象发生了什么状态变化（新发现/被确认/被改写/被推翻/仍未定）；',
  '3) 决策与方案、约束、错误与修正、量化结论。', '',
  '【必须丢掉】',
  '- 工具调用与参数、文件读取动作、grep 过程、逐 step 操作；',
  '- 原始数据本身：文件行内容、输出摘录、行号、代码片段；',
  '- 只对单个 op 成立的过程性描述。', '',
  '【写法要求】每条结论写成「对象名 + 状态」的陈述句；不要以「执行了/测量了/检查了/验证了」开头。', '',
  '【hdl 规范】≤20 字中文语义短名，概括这条工作线做了什么。',
  '  ✅ 正确示例：「操作摘要落库」「桌面端部署校验」「压缩比口径统一」',
  '  ❌ 禁止（一律不合格）：英文或代码符号名，例如「strand-ooda-verify」「folded-summary-module」',
  '     「Windows Desktop Patch &amp; Deploy」「ca-op-slim-config」——文件名/函数名/英文短语都不是短名。', '',
  '【硬要求】每条结论必须点名至少一个材料里出现过的具体对象名（模块/脚本/文件/表/配置键/系统）。',
  '  纯泛化描述（如「配置被确认」「模块已就绪」而不说是哪个）一律不合格。', '',
  '【自检】每写一句问：删掉这句，后续还能不能据此做决策？不能→删；能但重复→合并。', '',
  '输出严格 JSON：{"hdl":"≤20字中文阶段名","conclusion":["结论1","结论2"],"status":"completed|pending"}',
].join(NL);

/** Fct 主 prompt：阶段材料 + 规则。 */
export function buildFctPrompt(elmText) {
  return ['【阶段材料】下面是同一任务阶段内各 op 的操作摘要（代码从原始工具输出提炼，保真但含大量过程与数据细节）。',
    '', String(elmText ?? ''), '', FCT_RULES].join(NL);
}

/** 数字越界纠正 prompt（追加到主 prompt 之后）。 */
export function buildFctCorrectionPrompt(elmText, badNumbers) {
  const bad = [...new Set((Array.isArray(badNumbers) ? badNumbers : []).map(String))].slice(0, 6);
  return buildFctPrompt(elmText) + NL + NL
    + '【纠正】上次输出里出现了材料中不存在的数字：' + JSON.stringify(bad)
    + '。禁止编造材料中没有的数字，请重写。';
}

/** 数字白名单：输出里的数字必须能在输入材料中找到（杀 prompt 泄漏/幻觉）。 */
export function numberViolations(output, material) {
  const nums = String(output ?? '').match(/\d+(?:\.\d+)?/g) ?? [];
  const bad = [];
  const m = String(material ?? '');
  for (const n of nums) if (!m.includes(n)) bad.push(n);
  return bad;
}

/** hdl 质量闸门：过短 / 无中文 → 违规。 */
export function hdlIssue(hdl) {
  const h = String(hdl ?? '').trim();
  if (h.length < 4) return 'too_short';
  if (!CJK_RE.test(h)) return 'no_cjk';
  return null;
}

/** 代码回退：取该 phase 首个 op 的「子目标」截 20 字；再不行用 op 区间兜底。 */
export function fallbackHdl(elmText, firstOp, lastOp) {
  const m = String(elmText ?? '').match(/子目标:\s*(.+)/);
  const s = m ? m[1].trim() : '';
  const clipped = [...s].slice(0, 20).join('');
  if (clipped.length >= 4 && CJK_RE.test(clipped)) return clipped;
  return '阶段 op' + firstOp + '–op' + lastOp;
}

/**
 * 解析 Fct 输出并过闸门。
 * @param {string} text LLM 原文
 * @param {{elmText?:string, firstOp?:number, lastOp?:number}} ctx
 * @returns {{fct:any, issue:string|null, fallback:boolean, violations:string[]}}
 */
export function parseFct(text, { elmText = '', firstOp = 0, lastOp = 0 } = {}) {
  const obj = lenientJson(text);
  if (!obj || typeof obj !== 'object') return { fct: null, issue: 'parse', fallback: false, violations: [] };
  const fct = {
    hdl: String(obj.hdl ?? ''),
    conclusion: (Array.isArray(obj.conclusion) ? obj.conclusion : []).map((x) => String(x)),
    status: obj.status === 'pending' ? 'pending' : 'completed',
  };
  let issue = hdlIssue(fct.hdl);
  let fallback = false;
  if (issue) { fct.hdl = fallbackHdl(elmText, firstOp, lastOp); fallback = true; }
  const violations = numberViolations(JSON.stringify(fct), elmText);
  return { fct, issue, fallback, violations };
}
