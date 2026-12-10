/**
 * lib/think-view.js — 事件流 → think-collect 所需视图（ca-op-slim 侧最小适配器）。
 *
 * 背景：lib/think-collect.js（7.2 K0，零依赖纯函数）要 (events, viewElms, toolRows) 三样输入；
 * 根仓库那三样由 lib/view.js（463 行投影）+ lib/tool-trace.js 提供，ca-op-slim 精简版没有这两块。
 * 本文件只重建 think-collect 真正消费的字段（buildThinkCtx 的 seqToTxn / finSeqByTxn /
 * userTextByTxn）与工具错误行，规则逐条对齐 lib/view.js：
 *   - 真实 user/message（data.source.kind === 'user'）→ 开新事务（transaction_id 从 1 递增），
 *     并隐式闭合上一事务（lib/view.js:200 applyRealUser）；
 *   - 闭合事务时把**末条 thought**提升为 fin（lib/view.js:183 closeTxn）；
 *   - assistant/message 含 tool-call 块 → type='toolCall'，否则 'thought'（lib/view.js:299）；
 *   - 真实 user 的 elm 带 text（think-collect 用它作 questionText）。
 * 不复刻 grade/carrierState/visibility 等 think-collect 不消费的字段。
 */
import { isErrorResult } from './tool-digest.js';

/** 消息 text 块拼接（user 提问用；reasoning 不在此函数口径内） */
export function messageTextOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const parts = [];
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text !== '') parts.push(b.text);
  }
  return parts.join('');
}

/** 是否有 tool-call 块（对齐 lib/view.js:299 的类型判定） */
function hasToolCallBlock(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.some((b) => b?.type === 'tool-call');
}

/** 闭合当前事务：末条 thought → fin（lib/view.js:183 closeTxn 同规则，逆序找首条 thought） */
function closeTxn(elms, openIdx) {
  if (openIdx === null) return;
  for (let i = elms.length - 1; i >= 0; i -= 1) {
    if (elms[i].transaction_id !== openIdx) break;
    if (elms[i].type === 'thought') {
      elms[i] = { ...elms[i], type: 'fin' };
      return;
    }
  }
}

/**
 * 事件流 → view Elm 列表（保事件顺序；字段 = {type, transaction_id, elm_ref, text}）。
 * type ∈ user / thought / fin / toolCall。
 * @param {object[]} events
 * @returns {Array<{type:string, transaction_id:number, elm_ref:any, text:string}>}
 */
export function viewElmsFromEvents(events) {
  const elms = [];
  let nextTxn = 1;
  let openTxn = null;
  for (const ev of events ?? []) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'user/message') {
      if (ev.data?.source?.kind !== 'user') continue;
      closeTxn(elms, openTxn);
      openTxn = nextTxn;
      nextTxn += 1;
      elms.push({ type: 'user', transaction_id: openTxn, elm_ref: ev.seq, text: messageTextOf(ev.data?.message) });
      continue;
    }
    if (ev.type === 'turn/end') {
      closeTxn(elms, openTxn);
      openTxn = null;
      continue;
    }
    if (ev.type !== 'assistant/message') continue;
    const message = ev.data?.message;
    elms.push({
      type: hasToolCallBlock(message) ? 'toolCall' : 'thought',
      transaction_id: openTxn === null ? nextTxn : openTxn,
      elm_ref: ev.seq,
      text: '',
    });
  }
  // 末个事务若未见 turn/end，保持开放（对齐 lib/view.js：截断的 turn 不凭空产生 fin）
  return elms;
}

/**
 * 事件流 → 工具痕迹行（think-collect 只用 turn / error / isError / exitCode 判错误信号）
 * @param {object[]} events
 * @returns {Array<{turn:number|null, callSeq:number|null, resultSeq:number|null, error:string|null,
 *   isError:boolean, exitCode:number|null}>}
 */
export function toolRowsFromEvents(events) {
  const rows = [];
  for (const ev of events ?? []) {
    if (!ev || ev.type !== 'tool/result') continue;
    const message = ev.data?.message;
    const isError = isErrorResult(message);
    rows.push({
      turn: Number.isInteger(ev.data?.turn) ? ev.data.turn : null,
      callSeq: null,
      resultSeq: Number.isInteger(ev.seq) ? ev.seq : null,
      error: isError ? 'tool_error' : null,
      isError,
      exitCode: null,
    });
  }
  return rows;
}
