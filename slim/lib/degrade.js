/**
 * lib/degrade.js — 「计划内降级」的记录、限频与**持久账本**（2026-10-11 立，2026-10-13 扩账本）。
 *
 * 纪律一（2026-10-11）：**计划内的降级不许进告警流**。
 *   4B 超时/解析失败 → 确定性兜底、幻觉门拒绝、守卫回退（surface 已变 / 校验不过）、
 *   embedding 不可用……这些都是设计内的 fail-open 路径。它们的正确去处是
 *   「账本 reason + diag 的 degraded 计数」，而不是每步刷一条 warn。
 *   只有**计划外异常**（库不可用、写盘失败、投影注册失败、pre-step 顶层异常）才 warn，
 *   且同一 key 只报一次（限频去重），避免把真正的异常淹在噪声里。
 *
 * 纪律二（2026-10-13 用户裁定）：**所有降级都必须可查，账本不进 ctx，不允许静默丢弃与降级**。
 *   原实现只有内存计数（进程重启即失、且无 per-turn 明细）⇒ 不满足「可查」。现在每次降级**同步追加**
 *   一行到 ca_degrade_ledger（见 lib/degrade-ledger.js），带 session/turn/layer/code/reason。
 *   账本数据**只写库、不进模型上下文**（不得参与任何 prompt 构造）。
 *   自指纪律：账本自己的失败也不能静默——写失败/缓冲溢出各自计数，见 degradeLedgerStats()。
 *
 * 默认静默：`degradedLogEnabled: true` 时才把首次降级打到 debug/info（便于排查）。
 */
import { degradeLedgerRow, degradeDedupeKeyOf } from './degrade-ledger.js';

let sink = null;              // { log, verbose }
const counts = new Map();     // key -> n

// ── 持久账本出口（懒注入；未注入 ⇒ 记入缓冲，注入时补写，绝不静默丢） ──
let ledgerWriter = null;
const buffer = [];            // 待写缓冲（有上限，避免内存无限增长）
const BUFFER_MAX = 500;
const ledgerStat = { written: 0, writeFailed: 0, overflow: 0 };

/** 由 key 推断层（仅用于账本分类；调用方可显式覆盖） */
export function layerOfKey(key) {
  const k = String(key ?? '');
  if (k.startsWith('l2-')) return 'L2';
  if (k.startsWith('gst-') || k.startsWith('phase-')) return 'phase';
  return 'L1';
}

/**
 * 设置日志出口（apply 时调用一次；fail-open）。
 * @param {{debug?:Function,info?:Function,warn?:Function}|null} log
 * @param {{verbose?:boolean}} [opts] verbose=true 时首次降级打日志
 */
export function setDegradeSink(log, { verbose = false } = {}) {
  sink = { log: log ?? null, verbose: verbose === true };
}

/**
 * 注入账本 writer（openDegradeLedger 的返回值；null ⇒ 关闭落库）。注入时先补写缓冲。
 * @param {{write:(rows:Array<object>)=>number}|null} writer
 * @returns {number} 补写成功的行数
 */
export function setDegradeLedger(writer) {
  ledgerWriter = writer && typeof writer.write === 'function' ? writer : null;
  return flushDegradeBuffer();
}

/** 把缓冲补写进账本（写失败保留在缓冲里，不丢） */
export function flushDegradeBuffer() {
  if (!ledgerWriter || buffer.length === 0) return 0;
  const rows = buffer.slice();
  try {
    const n = ledgerWriter.write(rows);
    buffer.length = 0;
    ledgerStat.written += n;
    return n;
  } catch {
    ledgerStat.writeFailed += 1;
    return 0;
  }
}

/**
 * 记一次计划内降级：计数 + 落账本 +（可选）首次打日志。**不 warn**。
 * @param {string} key 归并键（同 key 去重，如 "fold-append" / "gst-pass-through"）
 * @param {string} message 人类可读描述
 * @param {{sessionId?:string,turn?:number,layer?:string,detail?:unknown,materialHash?:string,at?:number,code?:string,foldPaused?:boolean,coalesce?:boolean}} [meta] 账本上下文
 *   （`foldPaused:false` = 即便 reason 含 proxy_paused 也要独立成行；用于止损留痕，见下方 2026-10-18 例外）
 *   （`coalesce:false` = 禁止逐字重复折叠，强制每次一行；默认对内容完全相同的行折叠为 repeat_count+1）
 * @returns {number} 该 key 的累计次数
 */
export function degrade(key, message, meta = {}) {
  const k = String(key ?? 'unknown');
  const n = (counts.get(k) ?? 0) + 1;
  counts.set(k, n);
  // ── 外部依赖暂停（proxy_paused）风暴折叠（2026-10-13 用户原则）──
  // 实测：ollama-proxy 被外部 POST /proxy/pause 暂停 2 分钟，ca-op-slim 每个子调用各写一行 ⇒ 614 行同因噪声。
  // 折叠规则：同一 **session** 的暂停期只落 **1 行**（代码 l2-local-llm-paused，橙），
  // 调用次数/轮号/层进 reason/detail ⇒ 一条不丢（可查），但不再淹没报警位。
  // 例外（2026-10-18）：`meta.foldPaused === false` 的**止损留痕**（如 affair-assemble:gen-starved）
  // 必须独立成行——它本来就是「暂停期间我们做了什么」的结论行，折进暂停窗口等于把它删掉。
  if (isPausedReason(message) && meta.foldPaused !== false) return notePausedCall(k, message, meta);
  const row = degradeLedgerRow({
    code: meta.code ?? k,
    layer: meta.layer ?? layerOfKey(k),
    reason: message,
    sessionId: meta.sessionId,
    turn: meta.turn,
    detail: meta.detail,
    materialHash: meta.materialHash,
    at: meta.at,
  });
  // 逐字重复折叠（2026-10-28）：同 code/session/turn/material/reason/detail 的重复行
  // 不再无限追加；DB writer 侧 upsert 成 repeat_count+1、last_at 前移。
  // 只折叠**信息完全相同**的行；真正不同的降级仍各自成行。需要保留每次一行时传 meta.coalesce=false。
  if (meta.coalesce !== false) row.dedupe_key = degradeDedupeKeyOf(row);
  if (ledgerWriter) {
    try {
      ledgerWriter.write([row]);
      ledgerStat.written += 1;
    } catch {
      ledgerStat.writeFailed += 1;
      pushBuffer(row);
    }
  } else {
    // 未注入账本：仍然留存，等注入时补写（否则「未接线」期间的降级会被静默丢掉）
    pushBuffer(row);
  }
  if (sink?.verbose === true && n === 1) {
    try {
      const out = sink.log?.debug ?? sink.log?.info ?? sink.log?.warn;
      if (typeof out === 'function') out.call(sink.log, 'ca-op-slim 计划内降级[' + k + ']：' + String(message ?? ''));
    } catch { /* fail-open */ }
  }
  return n;
}

function pushBuffer(row) {
  if (buffer.length >= BUFFER_MAX) {
    buffer.shift();
    ledgerStat.overflow += 1;
  }
  buffer.push(row);
}

// ── 暂停风暴折叠 ─────────────────────────────────────────────────────────────
// 2026-10-19 告警复盘：
//   · 旧实现按 (session,turn) 分窗，且「该轮出现非暂停事件」就提前结清。实测同一轮
//     l2-degenerate / l2-fallback-deterministic 与 proxy_paused 交替出现 ⇒ 4 分钟内
//     同一轮亮了 11 条橙行；一次外部暂停影响 4 个轮时又按轮亮 4 条。
//   · 暂停是**进程级外部依赖事件**，不是逐轮独立故障。现在按 **session** 聚合成一个
//     暂停期，只有静默 120s、会话销毁或收尾才结清 ⇒ 一段连续暂停最多 1 行/会话；轮号与次数
//     进 detail.turns/codes，一条不丢（可查），也不再把非暂停事件当作暂停结束信号。
// 静默窗 10s → 120s（2026-10-19）：实测暂停期内部调用间隔可达 70s，10s 仍会把一段暂停拆成多行。
const PAUSE_FLUSH_MS = 120000;         // 暂停窗口静默 120s ⇒ 结清
const pausedWindows = new Map();       // key = sessionId -> { calls, codes, turns, layers, firstAt, lastAt, layer, sessionId, timer }

/** 该 reason 是不是「本地 LLM 被外部暂停」 */
export function isPausedReason(message) {
  return String(message ?? '').includes('proxy_paused');
}

function pausedKey(sessionId) { return String(sessionId ?? '?'); }

function notePausedCall(k, message, meta) {
  const key = pausedKey(meta.sessionId);
  const now = Number.isFinite(meta.at) ? Number(meta.at) : Math.floor(Date.now() / 1000);
  let w = pausedWindows.get(key);
  if (!w) {
    w = {
      calls: 0, codes: new Map(), turns: new Map(), layers: new Set(),
      firstAt: now, lastAt: now, layer: meta.layer ?? layerOfKey(k),
      sessionId: meta.sessionId ?? null, timer: null,
    };
    pausedWindows.set(key, w);
  }
  w.calls += 1;
  w.codes.set(k, (w.codes.get(k) ?? 0) + 1);
  if (Number.isInteger(meta.turn)) w.turns.set(meta.turn, (w.turns.get(meta.turn) ?? 0) + 1);
  w.layers.add(String(meta.layer ?? layerOfKey(k)));
  w.lastAt = now;
  if (w.timer) clearTimeout(w.timer);
  w.timer = setTimeout(() => flushPausedWindow(key), PAUSE_FLUSH_MS);
  if (typeof w.timer?.unref === 'function') w.timer.unref();
  return 0;                             // 调用方拿到的计数无意义；真实次数在结清行里
}

/** 结清暂停窗口 ⇒ 落 1 行（橙：本地 LLM 被外部暂停，需要人看） */
export function flushPausedWindow(key) {
  const w = pausedWindows.get(key);
  if (!w) return null;
  pausedWindows.delete(key);
  if (w.timer) clearTimeout(w.timer);
  const codes = Object.fromEntries(w.codes);
  const turns = Object.fromEntries([...w.turns.entries()].sort((a, b) => a[0] - b[0]));
  const turnList = Object.keys(turns).map(Number);
  const row = degradeLedgerRow({
    code: 'l2-local-llm-paused',
    layer: w.layer,
    reason: '本地 LLM 代理暂停（proxy_paused）：' + w.calls + ' 次调用被 503 拒'
      + (turnList.length > 0 ? '，涉及 ' + turnList.length + ' 轮' : '') + '，按会话折叠为 1 行',
    sessionId: w.sessionId,
    // 单轮保留原 turn（历史查询/热点仍可定位）；跨轮聚合时 turn 置空，明细见 detail.turns。
    turn: turnList.length === 1 ? turnList[0] : null,
    detail: { calls: w.calls, codes, turns, layers: [...w.layers], firstAt: w.firstAt, lastAt: w.lastAt },
    at: w.lastAt,
  });
  try {
    if (ledgerWriter) { ledgerWriter.write([row]); ledgerStat.written += 1; } else { pushBuffer(row); }
  } catch {
    ledgerStat.writeFailed += 1;
    pushBuffer(row);                    // 写失败不能丢：进缓冲等补写（否则暂停风暴被静默）
  }
  return row;
}

/** 结清所有暂停窗口（测试 / 插件卸载 / 收尾用） */
export function flushAllPausedWindows() {
  const keys = [...pausedWindows.keys()];
  const rows = keys.map((k) => flushPausedWindow(k)).filter(Boolean);
  return rows;
}

/** 当前暂停窗口快照（diag/测试） */
export function pausedWindowStats() {
  return [...pausedWindows.entries()].map(([key, w]) => ({
    key, calls: w.calls, codes: Object.fromEntries(w.codes), turns: Object.fromEntries(w.turns),
    layers: [...w.layers], firstAt: w.firstAt, lastAt: w.lastAt,
  }));
}

/** 当前降级计数快照（diag 用）。 */
export function degradeCounts() { return Object.fromEntries(counts); }

/** 账本自状态：写入数 / 写失败数 / 溢出数 / 待补写行数（diag 与 audit 用）。 */
export function degradeLedgerStats() {
  return { ...ledgerStat, buffered: buffer.length, ledgerAttached: ledgerWriter !== null };
}

/** 清空计数（测试用）。 */
export function resetDegradeCounts() { counts.clear(); flushAllPausedWindows(); pausedWindows.clear(); }

/** 清空账本缓冲与自状态（测试用）。 */
export function resetDegradeLedger() {
  buffer.length = 0;
  ledgerStat.written = 0;
  ledgerStat.writeFailed = 0;
  ledgerStat.overflow = 0;
}

/**
 * 失败原因分类：计划内（expected）还是计划外（unexpected）。
 * 只用于**展示/汇总**，不改变账本存储语义。
 * @param {string} reason
 * @returns {"expected"|"unexpected"}
 */
export function classifyFailureReason(reason) {
  const r = String(reason ?? '');
  if (r === '') return 'unexpected';
  // 计划内：4B/网络失败（有确定性兜底）、解析失败、质量门拒绝、守卫回退、排队与水位跳过
  if (/^(run:|parse$|degenerate:|new-facts:|gst-queue-pending$|current-turn$|below-|not-on-surface$|hot-content$|known-failing$|already-folded$|turn-too-large$|raw-tool-result$|l1-not-ready$)/.test(r)) return 'expected';
  return 'unexpected';
}
