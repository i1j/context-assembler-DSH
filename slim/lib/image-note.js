/**
 * lib/image-note.js — 首轮云端识别结果（image note）的抓取、缓存与查询。
 *
 * 定位：**L1 确定性摘要的补充**，不是独立的图片投影层。
 *   - 不调用本地 OCR（tesseract 已停用，CPU 成本不可接受）；
 *   - 不额外调用云端识别：首轮云端请求看到图，模型自己的 reasoning/正文就是识别结果；
 *   - 抓到 note 后按 attachment 缓存；L1 生成操作块摘要时把 note 拼进 resultText，
 *     操作块闭合折叠时 note 随摘要一起保留，图片原文被 L1 折掉；
 *   - 抓不到 note / 太短 / 多图歧义 → 不写缓存，L1 继续按原文处理（fail-open）。
 *
 * 边界：本模块只补 **tool/result 里的图片**。PTC read_image 的 user/message 图片不在 L1
 * 操作块内，L1 折不到；那类图片需要后续独立层处理，本模块只缓存 note，不改变 surface。
 *
 * 纯函数（extractImageNote / normalizeNoteText / surfaceImageTargets）不依赖 DSH。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_IMAGE_NOTE = Object.freeze({
  enabled: false,
  maxChars: 600,
  minChars: 40,
  cachePath: '',
  diagPath: '',
  maxCacheEntries: 2000,
  version: 'note-v1',
});

/** 配置归一化：未知/非法值回落到安全默认。 */
export function normalizeImageNoteConfig(config = {}) {
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    enabled: config.imageNoteEnabled === true,
    maxChars: Math.max(80, Math.trunc(num(config.imageNoteMaxChars, DEFAULT_IMAGE_NOTE.maxChars))),
    minChars: Math.max(0, Math.trunc(num(config.imageNoteMinChars, DEFAULT_IMAGE_NOTE.minChars))),
    cachePath: String(config.imageNoteCachePath || ''),
    diagPath: String(config.imageNoteDiagPath || ''),
    maxCacheEntries: Math.max(1, Math.trunc(num(config.imageNoteMaxCacheEntries, DEFAULT_IMAGE_NOTE.maxCacheEntries))),
    version: String(config.imageNoteVersion || DEFAULT_IMAGE_NOTE.version),
  };
}

/** 清洗 note：去 NUL、行尾空白、连续空行；保留段落。 */
export function normalizeNoteText(text) {
  return String(text ?? '')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从 assistant/message 抓首轮识别结果。
 * 优先级：<image_note> 标签 > reasoning > 可见正文。
 * 只输出 tool call、没有文字/推理 → null（保留原图）。
 *
 * @param {{content?: Array<any>}} message
 * @param {{maxChars?: number, minChars?: number}} [opts]
 * @returns {{text: string, source: 'tag'|'reasoning'|'text'}|null}
 */
export function extractImageNote(message, opts = {}) {
  const maxChars = Math.max(80, Number.isInteger(opts.maxChars) ? opts.maxChars : DEFAULT_IMAGE_NOTE.maxChars);
  const minChars = Math.max(0, Number.isInteger(opts.minChars) ? opts.minChars : DEFAULT_IMAGE_NOTE.minChars);
  const reasoning = [];
  const texts = [];
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') reasoning.push(block.text);
    else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') texts.push(block.text);
  }
  const joined = [...reasoning, ...texts].join('\n');
  const tag = /<image_note>([\s\S]*?)<\/image_note>/i.exec(joined);
  const source = tag ? 'tag' : (reasoning.length > 0 ? 'reasoning' : 'text');
  let raw = tag ? tag[1] : (reasoning.length > 0 ? reasoning.join('\n') : texts.join('\n'));
  let text = normalizeNoteText(raw);
  if (text.length < minChars) return null;
  if (text.length > maxChars) text = text.slice(0, maxChars) + '\n[note truncated]';
  return { text, source };
}

function imageAttachmentsIn(obj) {
  const out = [];
  const walk = (x) => {
    if (Array.isArray(x)) { for (const v of x) walk(v); return; }
    if (!x || typeof x !== 'object') return;
    if (x.type === 'image' && x.attachment && typeof x.attachment.attachmentId === 'string') out.push(x.attachment);
    for (const v of Object.values(x)) walk(v);
  };
  walk(obj);
  return out;
}

/**
 * 当前 surface 上所有带图片的 user/message 与 tool/result（按 surface 顺序）。
 * 只用于给 note 找 attachment；不修改 surface。
 */
export function surfaceImageTargets(session) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const out = [];
  for (const seq of nodes) {
    const event = typeof session?.eventAt === 'function' ? session.eventAt(seq) : null;
    if (!event || (event.type !== 'user/message' && event.type !== 'tool/result')) continue;
    const message = event.type === 'user/message' ? event.data : event.data?.message;
    const images = imageAttachmentsIn(message?.content);
    if (images.length > 0) {
      out.push({
        seq, event, message, images,
        turn: Number.isInteger(event.data?.turn) ? event.data.turn : null,
        step: Number.isInteger(event.data?.step) ? event.data.step : null,
      });
    }
  }
  return out;
}

/** 追加写 JSONL 的 note 缓存；同 attachment 首次写入后不再覆盖（稳定性优先）。 */
export function createImageNoteCache({ path = '', maxEntries = 2000, now = Date.now } = {}) {
  const map = new Map();
  const file = String(path || '');
  if (file !== '' && existsSync(file)) {
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        const row = JSON.parse(line);
        const id = String(row?.attachmentId || '');
        const text = normalizeNoteText(row?.text);
        if (id !== '' && text !== '') map.set(id, { ...row, text });
      }
    } catch { /* fail-open：坏缓存当空 */ }
  }
  const persist = (row) => {
    if (file === '') return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    } catch { /* fail-open */ }
  };
  return {
    get(id) {
      const key = String(id || '');
      return key === '' ? null : (map.get(key) ?? null);
    },
    set(id, entry) {
      const key = String(id || '');
      if (key === '' || map.has(key)) return false;
      const row = { attachmentId: key, at: now(), ...entry };
      map.set(key, row);
      if (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      persist(row);
      return true;
    },
    size() { return map.size; },
  };
}

function diag(opts, row) {
  if (opts.diagPath === '') return;
  try {
    mkdirSync(dirname(opts.diagPath), { recursive: true });
    appendFileSync(opts.diagPath, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n', 'utf8');
  } catch { /* fail-open */ }
}

/**
 * note 运行时：抓取 + 查询。不读写 surface，不调用任何 LLM/OCR。
 *
 * @returns {{
 *   enabled:boolean,
 *   noteOf:(attachmentOrBlock:any)=>string|null,
 *   capture:(session:any, event:any, meta?:object)=>{captured:number, reason:string, attachmentId?:string},
 *   cacheSize:()=>number
 * }}
 */
export function createImageNoteRuntime({ config = {}, log = null, now = Date.now } = {}) {
  const opts = normalizeImageNoteConfig(config);
  if (!opts.enabled) {
    return {
      enabled: false,
      noteOf() { return null; },
      capture() { return { captured: 0, reason: 'disabled' }; },
      cacheSize() { return 0; },
    };
  }
  const cache = createImageNoteCache({ path: opts.cachePath, maxEntries: opts.maxCacheEntries, now });

  const noteOf = (value) => {
    const id = typeof value === 'string'
      ? value
      : (value?.attachment?.attachmentId ?? value?.attachmentId ?? '');
    const hit = cache.get(id);
    return hit && typeof hit.text === 'string' && hit.text.trim() !== '' ? hit.text : null;
  };

  const capture = (session, event, meta = {}) => {
    if (event?.type !== 'assistant/message') return { captured: 0, reason: 'not-assistant' };
    const targets = surfaceImageTargets(session);
    const currentTurn = Number.isInteger(event.data?.turn) ? event.data.turn : null;
    const currentStep = Number.isInteger(event.data?.step) ? event.data.step : null;
    const pending = new Map();
    for (const target of targets) {
      // 只补 L1 能折的 tool/result 图片；PTC read_image 的 user/message 不在 L1 操作块内。
      if (target.event?.type !== 'tool/result') continue;
      // 只抓“图片出现后的下一步”这一次响应，避免把后面无关步骤的正文当成图注。
      if (currentTurn !== null && target.turn !== null && currentTurn !== target.turn) continue;
      if (currentStep !== null && target.step !== null && currentStep !== target.step + 1) continue;
      for (const image of target.images) {
        const id = String(image?.attachmentId || '');
        if (id !== '' && !cache.get(id)) pending.set(id, image);
      }
    }
    if (pending.size === 0) return { captured: 0, reason: 'no-pending-image' };
    if (pending.size > 1) {
      diag(opts, { kind: 'image-note-capture', sessionId: meta.sessionId ?? '', turn: meta.turn ?? null, captured: 0, reason: 'ambiguous', pending: pending.size });
      return { captured: 0, reason: 'ambiguous' };
    }
    const [attachmentId] = pending.keys();
    const note = extractImageNote(event.data?.message, opts);
    if (!note) {
      diag(opts, { kind: 'image-note-capture', sessionId: meta.sessionId ?? '', turn: meta.turn ?? null, captured: 0, reason: 'empty', attachmentId });
      return { captured: 0, reason: 'empty', attachmentId };
    }
    const added = cache.set(attachmentId, {
      text: note.text,
      source: note.source,
      version: opts.version,
      sessionId: meta.sessionId ?? '',
      turn: meta.turn ?? null,
    });
    diag(opts, {
      kind: 'image-note-capture',
      sessionId: meta.sessionId ?? '',
      turn: meta.turn ?? null,
      captured: added ? 1 : 0,
      reason: added ? 'ok' : 'duplicate',
      attachmentId,
      source: note.source,
      chars: note.text.length,
      cacheSize: cache.size(),
    });
    return { captured: added ? 1 : 0, reason: added ? 'ok' : 'duplicate', attachmentId };
  };

  return { enabled: true, noteOf, capture, cacheSize: () => cache.size() };
}
