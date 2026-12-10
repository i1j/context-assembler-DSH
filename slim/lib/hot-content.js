/**
 * lib/hot-content.js — 热点内容保护：被反复取用的内容不再折叠。
 *
 * 为什么需要：折叠是「有损」的。某块被折掉后，模型可能因为看不到内容而重新查询/重新推导同一份
 * 内容（实测探索型会话里 18.8% 的工具结果与前次高度重合）——形成「折掉 → 重读」的回流。
 * 与其拍一个「最后 N 个 op 不折」的窗口，不如**观测真实取用行为**：
 *   ① 调用签名（工具 + 规范化参数）在本会话重复出现 >=2 次 → 该签名的块标 hot；
 *   ② 新工具结果与**已折叠块**的显著行重合 >= 阈值 → 那个块的内容正在被重新推导 → 标 hot。
 * 计划阶段对 hot 块跳过折叠（reason='hot-content'）；不命中时不花任何代价。
 *
 * 设计约束：
 *   - 零依赖、零 I/O；哈希/规范化全是纯函数（可单测、可回放）；
 *   - 有界：每会话最多 hotMaxBlocks 个块、每块最多 hotMaxLines 行；**行内容零截断**（指纹用完整行）。
 *   - 只保护**未来**：已折块被命中后不再折叠，但不做内容级还原（那是 foldUndo 的话题）。
 */

/** 行规范化：折叠所有空白、去首尾；**零截断**（指纹用完整行，避免 200 字符后的分叉被误判同一行） */
export function normalizeLine(line) {
  const text = String(line === null || line === undefined ? '' : line);
  const parts = [];
  let buf = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isSpace = code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;
    if (isSpace) {
      if (buf !== '') { parts.push(buf); buf = ''; }
      continue;
    }
    buf += text.charAt(i);
  }
  if (buf !== '') parts.push(buf);
  return parts.join(' ');
}

/** 行哈希：FNV-1a 32bit -> 8 位十六进制（纯函数，同输入恒等输出） */
export function hashLine(line) {
  const text = String(line === null || line === undefined ? '' : line);
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 显著行：规范化后长度 >= minChars 的去重行（长日志的熵集中在少数关键行） */
export function salientLines(text, opts) {
  const maxLines = Number.isInteger(opts?.maxLines) ? opts.maxLines : 24;
  const minChars = Number.isInteger(opts?.minChars) ? opts.minChars : 12;
  const seen = new Set();
  const out = [];
  for (const raw of String(text === null || text === undefined ? '' : text).split(String.fromCharCode(10))) {
    const line = normalizeLine(raw);
    if (line.length < minChars) continue;
    const key = hashLine(line);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= maxLines) break;
  }
  return out;
}

/** 易变参数键（不参与签名——否则每次调用都不同） */
const VOLATILE_KEYS = new Set(['timeout', 'timeoutMs', 'timeout_ms', 'signal', 'stream', 'requestId', 'id']);

/** 参数规范化：键排序、剔除易变键；**零截断**（签名用完整参数，避免长参数被折成同形） */
export function canonicalArgs(args) {
  let value = args;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue;
      out[key] = value[key];
    }
    value = out;
  }
  let json = '';
  try { json = JSON.stringify(value); } catch { json = String(value); }
  if (typeof json !== 'string') json = String(json);
  if (json === undefined) json = '';
  return json;
}

/** 调用签名：工具名 + 规范化参数 */
export function stepSignatureOf(step) {
  const tool = String(step?.tool ?? step?.name ?? '');
  return tool + ' ' + canonicalArgs(step?.args);
}

/** 创建每会话热点索引 */
export function createHotIndex() {
  return {
    sigCounts: new Map(),
    hotSigs: new Set(),
    lineOwner: new Map(),
    blockLines: new Map(),
    hotKeys: new Set(),
    order: [],
  };
}

/** 签名可用性：工具名与参数都非空才参与判重（否则字段缺失会让所有块共享同一签名 → 假热点） */
export function usableSignature(signature) {
  if (typeof signature !== 'string') return false;
  const text = signature.trim();
  const cut = text.indexOf(' ');
  if (cut <= 0) return false;
  const args = text.slice(cut + 1).trim();
  return args !== '' && args !== '{}' && args !== 'undefined' && args !== 'null';
}

/** 观测一次调用签名：返回是否为「重复调用」（第 2 次及以后） */
export function observeCall(index, signature) {
  if (!index || !usableSignature(signature)) return false;
  const n = (index.sigCounts.get(signature) ?? 0) + 1;
  index.sigCounts.set(signature, n);
  if (n >= 2) {
    index.hotSigs.add(signature);
    return true;
  }
  return false;
}

/** 只读：某签名在历史中出现过几次（不改变索引）。行为学选行 hints 用。 */
export function signatureCountOf(index, signature) {
  if (!index || !usableSignature(signature)) return 0;
  return index.sigCounts.get(signature) ?? 0;
}

/** 只读：该行是否在之前登记过的块中出现过（用完整行指纹，与 registerBlock 同口径）。 */
export function lineSeenBefore(index, line) {
  if (!index) return false;
  return index.lineOwner.has(hashLine(normalizeLine(line)));
}

/**
 * 观测一批内容行：返回与已折块显著行重合达标的块 [{ key, hits, need }]。
 * excludeKey：当前正在观测的块自身（避免「自己命中自己」的假阳性）。
 */
export function observeContent(index, lines, opts) {
  if (!index || !Array.isArray(lines) || lines.length === 0) return [];
  const minLines = Number.isInteger(opts?.minLines) ? opts.minLines : 3;
  const ratio = Number.isFinite(opts?.ratio) ? opts.ratio : 0.2;
  const exclude = typeof opts?.excludeKey === 'string' ? opts.excludeKey : null;
  const hits = new Map();
  for (const line of lines) {
    const owner = index.lineOwner.get(hashLine(line));
    if (owner === undefined || owner === exclude) continue;
    hits.set(owner, (hits.get(owner) ?? 0) + 1);
  }
  const out = [];
  for (const entry of hits) {
    const key = entry[0];
    const count = entry[1];
    const total = index.blockLines.get(key)?.size ?? 0;
    const need = Math.max(minLines, Math.ceil(total * ratio));
    if (count >= need) {
      index.hotKeys.add(key);
      out.push({ key, hits: count, need });
    }
  }
  return out;
}

/** 登记一个已折叠块的内容（超上限时按登记顺序淘汰最老的，并释放其行归属） */
export function registerBlock(index, key, lines, opts) {
  if (!index || typeof key !== 'string' || key === '') return false;
  const maxBlocks = Number.isInteger(opts?.maxBlocks) ? opts.maxBlocks : 120;
  const set = new Set();
  for (const line of Array.isArray(lines) ? lines : []) {
    const h = hashLine(line);
    set.add(h);
    if (!index.lineOwner.has(h)) index.lineOwner.set(h, key);
  }
  index.blockLines.set(key, set);
  if (!index.order.includes(key)) index.order.push(key);
  while (index.order.length > maxBlocks) {
    const old = index.order.shift();
    const oldSet = index.blockLines.get(old);
    if (oldSet) {
      for (const h of oldSet) if (index.lineOwner.get(h) === old) index.lineOwner.delete(h);
    }
    index.blockLines.delete(old);
    index.hotKeys.delete(old);
  }
  return true;
}

/** 计划闸门：该块是否受保护（键命中 或 块内任一调用签名已重复出现） */
export function isProtected(index, key, steps) {
  if (!index) return false;
  if (typeof key === 'string' && index.hotKeys.has(key)) return true;
  for (const step of Array.isArray(steps) ? steps : []) {
    const signature = stepSignatureOf(step);
    if (usableSignature(signature) && index.hotSigs.has(signature)) return true;
  }
  return false;
}

/** 标记某块为热点（保护其未来不被折叠）；返回是否新增 */
export function markHot(index, key) {
  if (!index || typeof key !== 'string' || key === '') return false;
  if (index.hotKeys.has(key)) return false;
  index.hotKeys.add(key);
  return true;
}

/** 观测统计（诊断用） */
export function hotIndexStats(index) {
  if (!index) return { sigs: 0, hotSigs: 0, blocks: 0, lines: 0, hotKeys: 0 };
  return {
    sigs: index.sigCounts.size,
    hotSigs: index.hotSigs.size,
    blocks: index.blockLines.size,
    lines: index.lineOwner.size,
    hotKeys: index.hotKeys.size,
  };
}