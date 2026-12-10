/**
 * lib/turn-dialogue.js — turn 级对话留档：把「用户指令 + LLM 正文」从会话事件流抽出来。
 *
 * 为什么需要（2026-10-12 用户裁定「先优先保存用户与 LLM 的对话，在 turn 这一级」）：
 *   摘要可以烂，原文不能丢。实测 ca_topics.db 全库没有任何一处保存对话正文——
 *   `turn_stream` 的 user/fin 行是 hermes 时代的空壳（Fct/Hdl 全 NULL，只有 role/seq），
 *   `llm_calls` 只存字符数不存文本。于是 L2 摘要在 turn 21 回显 prompt 示例（编造内容）时，
 *   库里没有可比对的 ground truth，错误一路进了上下文。
 *
 * 口径（最小）：
 *   - user 行：`user/message` 且 `data.source.kind === 'user'`（插件注入的 runtime-context 等不计），
 *     正文在 `data.content`（DSH 实测：user 消息不带 `data.turn`，正文也不在 `data.message.content`）；
 *   - assistant 行：`assistant/message` 的 text 块。带 tool-call 的记 `Elm='assistant'`（finish_reason='tool-calls'），
 *     纯文本回复记 `Elm='fin'`（finish_reason='stop'）——「最终回复」由此可辨；
 *   - `seq` 直接用**原事件 seq**：与 phase(800000)/affair(900000) 基址天然不冲突，
 *     且天然幂等（PK=(session_id,turn,seq)）+ 可回指 session 文件；
 *   - **只增不改**：对话是原文，不得被摘要重建覆盖（与 affair 行的「先清后插」相反）。
 *
 * 纯函数：零 IO、零 LLM；写库在 turn-db.js 的 writeDialogueRows。
 */

/** 对话行标识：用户指令 */
export const DIALOG_ELM_USER = 'user';
/** 对话行标识：带工具调用的助手正文（过程性说明） */
export const DIALOG_ELM_ASSISTANT = 'assistant';
/** 对话行标识：该轮的最终回复（无工具调用） */
export const DIALOG_ELM_FIN = 'fin';

/** 事件流读取（与 op-view.eventAtOf 同一条回退链） */
export function eventsOf(session) {
  try { if (typeof session?.snapshotEvents === 'function') { const a = session.snapshotEvents(); if (Array.isArray(a)) return a; } } catch { /* ignore */ }
  try { if (typeof session?.ownEvents === 'function') { const a = session.ownEvents(); if (Array.isArray(a)) return a; } } catch { /* ignore */ }
  return Array.isArray(session?.events) ? session.events : [];
}

/** 消息 text 块拼接（user 用 data.content、assistant 用 data.message.content，两者都兜）。 */
export function dialogueTextOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const parts = [];
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
  }
  return parts.join('');
}

/**
 * 事件流 → seq→turn 归属表。
 *
 * **权威是 `turn/start`**（op-view.applyTurnStart：`data.turn` 显式给号），不是「下一个带 turn 的事件」。
 * 踩坑实录（2026-10-12）：先用「下一个带整数 turn 的事件」规则，实测本会话把首条用户指令（seq 18）判给
 * turn 2 —— 因为 turn/start(seq 13, turn=1) 已经出现过，之后的 assistant 事件 turn=1 不满足「与上一个不同」，
 * 于是 pending 一直挂到 turn/start(seq 487, turn=2) 才归位，**整体错一轮**。
 * 现在：优先用 turn/start 归号；旧日志（无 turn/start）退回原启发式。
 * @param {ReadonlyArray<any>} events
 * @returns {{bySeq: Map<number,number>, mode: 'turn-start'|'fallback'}}
 */
export function turnMapOf(events) {
  const list = Array.isArray(events) ? events : [];
  const bySeq = new Map();
  const marks = [];
  for (const e of list) {
    if (!e || e.type !== 'turn/start' || !Number.isInteger(e.seq)) continue;
    const t = Number(e.data?.turn);
    if (Number.isInteger(t)) marks.push({ seq: e.seq, turn: t });
  }
  if (marks.length > 0) {
    marks.sort((a, b) => a.seq - b.seq);
    let i = 0;
    let cur = null;
    for (const e of list) {
      if (!e || !Number.isInteger(e.seq)) continue;
      while (i < marks.length && marks[i].seq <= e.seq) { cur = marks[i].turn; i += 1; }
      if (cur !== null) bySeq.set(e.seq, cur);
    }
    return { bySeq, mode: 'turn-start' };
  }
  let pending = null;
  let lastTurn = null;
  for (const e of list) {
    if (!e) continue;
    if (e.type === 'user/message') {
      if (e.data?.source?.kind !== 'user') continue;
      pending = e.seq;
      continue;
    }
    const t = e.data?.turn;
    if (!Number.isInteger(t)) continue;
    if (pending !== null && t !== lastTurn) { bySeq.set(pending, t); pending = null; }
    lastTurn = t;
  }
  if (pending !== null && lastTurn === null) bySeq.set(pending, 1);
  return { bySeq, mode: 'fallback' };
}

/**
 * 事件流 → turn 级对话行（按 seq 升序）。
 * @param {ReadonlyArray<any>} events
 * @returns {Array<{seq:number, turn:number, role:string, elm:string, text:string, finishReason:string|null}>}
 */
export function dialogueRowsOf(events) {
  const list = Array.isArray(events) ? events : [];
  const { bySeq: turnOfUserSeq } = turnMapOf(list);
  // pass 2：产出行
  const rows = [];
  for (const e of list) {
    if (!e || !Number.isInteger(e.seq)) continue;
    if (e.type === 'user/message') {
      if (e.data?.source?.kind !== 'user') continue; // 插件注入（runtime-context / time-context / instruction-hint…）不是用户对话
      const turn = turnOfUserSeq.get(e.seq);
      if (!Number.isInteger(turn)) continue;
      const text = dialogueTextOf(e.data?.message ?? e.data);
      if (text.trim() === '') continue;
      rows.push({ seq: e.seq, turn, role: 'user', elm: DIALOG_ELM_USER, text, finishReason: null });
      continue;
    }
    if (e.type !== 'assistant/message') continue;
    const turn = e.data?.turn;
    if (!Number.isInteger(turn)) continue;
    const message = e.data?.message ?? e.data;
    const text = dialogueTextOf(message);
    if (text.trim() === '') continue;
    const content = Array.isArray(message?.content) ? message.content : [];
    const hasToolCall = content.some((b) => b && b.type === 'tool-call');
    rows.push({
      seq: e.seq, turn, role: 'assistant',
      elm: hasToolCall ? DIALOG_ELM_ASSISTANT : DIALOG_ELM_FIN,
      text, finishReason: hasToolCall ? 'tool-calls' : 'stop',
    });
  }
  return rows;
}

/** 汇总（探针/统计用） */
export function dialogueStatsOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byElm = new Map();
  const turns = new Set();
  let chars = 0;
  for (const r of list) {
    byElm.set(r.elm, (byElm.get(r.elm) ?? 0) + 1);
    if (Number.isInteger(r.turn)) turns.add(r.turn);
    chars += String(r.text ?? '').length;
  }
  return { rows: list.length, chars, turns: turns.size, byElm: Object.fromEntries(byElm) };
}
