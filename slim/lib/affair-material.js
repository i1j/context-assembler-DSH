/**
 * lib/affair-material.js — affair 生成的材料供给层：session + ops → 一级清洗后的本轮材料。
 *
 * 为什么需要这一层（2026-10-12 第十六轮定位）：材料的**契约**已就绪（reason-clean 的
 * `assembleTurnMaterialText` 消费 reasoning），生成器**已就绪**（affair-gen 的 `generateTurnAffairs`
 * 接受 material），但**没有任何代码把 op 的 reasoning 原文喂进去** —— op 投影只登记 `textChars`
 * （op-view stepSchema），文本要按 step.seq 回捞。本模块就是那个断点的补丁：
 *   op.steps[i].seq --readReasoningTextAt--> reasoning 原文 --cleanReasoningText--> 材料。
 *
 * 纯函数（零 IO、零 LLM）：session 由调用方注入（dsh Session 或 { eventAt } 测试替身）。
 */
import { hasToolSteps, readReasoningTextAt } from './op-view.js';
import { turnMapOf } from './turn-dialogue.js';
import { assembleTurnMaterialText } from './reason-clean.js';

/**
 * op 块 → assembleTurnMaterialText 的 ops 项（reasoning 从 session 现读）。
 * @param {{eventAt?: Function}} session
 * @param {Array<any>} operations 操作块（投影元数据）
 * @returns {OpWithReasoning[]}
 */
export function opsWithReasoning(session, operations) {
  const out = [];
  for (const op of Array.isArray(operations) ? operations : []) {
    if (!op) continue;
    const tools = [];
    for (const s of Array.isArray(op.steps) ? op.steps : []) {
      for (const n of Array.isArray(s?.names) ? s.names : []) if (n && !tools.includes(n)) tools.push(n);
    }
    const steps = [];
    for (const s of Array.isArray(op.steps) ? op.steps : []) {
      const reasoning = readReasoningTextAt(session, s?.seq);
      steps.push({ reasoning, empty: reasoning.trim() === '' });
    }
    out.push({
      id: Number.isInteger(op.operationId) ? op.operationId : out.length + 1,
      kind: hasToolSteps(op) ? 'tool' : 'decide',
      tools,
      steps,
    });
  }
  return out;
}

/**
 * 带推理正文的 op（affair 路径的最小材料单元）。
 * @typedef {{id:number, kind:string, tools:string[], steps:Array<{reasoning:string, empty:boolean}>}} OpWithReasoning
 */

/**
 * 一轮的 affair 输入材料（= assembleTurnMaterialText 的 session 版）。
 * @param {{session:{eventAt?:Function}, operations:Array<any>, userText?:string, mapPreviewChars?:number, keepNavigational?:boolean}} input
 * @returns {{text:string, stats:{opCount?:number, stepCount?:number, chars?:number}, ops:OpWithReasoning[]}}
 */
export function buildTurnMaterialFromSession(input = {}) {
  const ops = opsWithReasoning(input.session, input.operations);
  const res = assembleTurnMaterialText({
    userText: input.userText,
    ops,
    mapPreviewChars: input.mapPreviewChars,
    keepNavigational: input.keepNavigational,
  });
  return { text: res.text, stats: res.stats, ops };
}

/** 消息 text 块拼接（user 指令用；空值安全） */
function messageTextOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const parts = [];
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
  }
  return parts.join('');
}

/**
 * 事件流 → {turn: 真实用户指令文本}。
 *
 * 形态注意（2026-10-12 实测踩坑）：DSH 的 `user/message` **不带 `data.turn`**，正文在 `data.content`（不是
 * `data.message.content`）；turn 号只出现在 assistant/tool 侧的 `data.turn`。因此归属规则是：
 * 记住最近一条真实 user 文本，等遇到**第一个带整数 turn 的事件**时把它记为该 turn 的指令。
 * @param {Array<any>} events
 * @returns {Map<number,string>}
 */
export function userTextByTurn(events) {
  const list = Array.isArray(events) ? events : [];
  const { bySeq } = turnMapOf(list); // 归属口径单一来源（turn/start 优先，见 turn-dialogue.js）
  const out = new Map();
  for (const e of list) {
    if (!e || e.type !== 'user/message') continue;
    if (e.data?.source?.kind !== 'user') continue;
    const turn = bySeq.get(e.seq);
    if (!Number.isInteger(turn)) continue;
    const text = messageTextOf(e.data?.message ?? e.data);
    if (text.trim() === '') continue;
    out.set(turn, text);
  }
  return out;
}

/**
 * 取一轮的真实用户指令。
 * @param {Array<any>} events
 * @param {number} turn
 * @returns {string}
 */
export function userTextOfTurn(events, turn) {
  return userTextByTurn(events).get(turn) ?? '';
}
