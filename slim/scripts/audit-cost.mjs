/**
 * scripts/audit-cost.mjs — 折叠的 **费用** 口径审计（只读）。
 *
 * 与 audit-savings.mjs 的分工：后者只给 token 账（平台 tokenMeter 口径：A=遮蔽原文 / B=摘要 / 净省）。
 * 本脚本在同一份 token 账之上接上**真实 usage**（cache miss / cache hit / output，来自日志真值，
 * 不做任何推算）与账本单价，回答三个问题：
 *   一、本会话折了多少 token、ctx 现在多大、不折会多大
 *   二、实测花了多少钱（按 miss/hit/out 分别计）
 *   三、折叠对前缀缓存命中造成了多大代价 —— 用「上一步是否发生本插件折叠」分组实测
 *       再给两个反事实情景（假设明确写在下面）的 ¥ 对照
 *
 * 口径（全部可自证）：
 *   token 侧 ：meter.estimateMessage(deriveEventMessage(ev))；必须与 meter.measure(session).surfaceTokens 吻合，
 *              否则本脚本的 A/B 与 ctx 数不可信（脚本会打印 Δ 与 OK/不一致）。
 *   折叠账   ：foldSurface(events).replacements[].shadowedSeqs
 *              isOurs = ev.data.source.kind|plugin === 'ca-op-slim'（0.5.8 起 source.kind 为准）。
 *   usage 侧 ：assistant/message 的 data.usage，真值读取：
 *                inputTokens     = 未命中（miss）
 *                cacheReadTokens = 命中（hit）
 *                outputTokens    = 输出
 *              「input = miss 而非总额」的依据：实测样例 input 225 / cacheRead 256 / output 292，
 *              若 input 已是总额，则同一次调用的命中量会被重复计入。
 *   费用     ：miss/1e6*priceMiss + hit/1e6*priceHit + out/1e6*priceOut
 *              默认单价取「账本同模型多会话反解」的结果，可用 --price-* 覆盖。
 *
 * 反事实（两个情景，假设不同，务必连假设一起引用）：
 *   情景A「不折·缓存除轮首外全命中」= 对**不折最有利**的缓存假设：缓存按内容寻址，若不折则日志只追加、
 *        前缀永不改写 → 每轮首个请求冷启、其余近乎全命中。但注意本机还有 10 次非本插件的单节点改写，
 *        它们同样破坏前缀，故 A 略高估了不折的缓存表现。
 *   情景B「不折·miss 率不变」      = 保守：把实测 miss 率原样乘到不折的 ctx 总量上。
 *   两情景都用「逐调用不折 ctx = 实测 ctx + 该调用前已实现的折叠净省」的上界口径，
 *   忽略级联效应（不折会让后续内容更长，那部分无法从现有日志还原）。
 *
 * ⚠ 结论对口径敏感：用**静态末态**做反事实会得出「不折更便宜」的相反结论（2026-09-26 实测教训），
 *   因为静态口径漏掉了「不折时每次调用的 ctx 都更大」这一项（本会话逐调用总量 ×1.51）。
 *
 * 只读：不 append、不改日志、不写插件状态（插件以 enabled:false 挂载，仅借 tokenMeter）。
 *
 * 用法：
 *   node scripts/audit-cost.mjs [--file <session.v4.jsonl.zstd>] [--json]
 *                               [--price-miss 0.15] [--price-hit 0.003] [--price-out 0.6]
 *                               [--currency CNY]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { Context } from '@deepseek-ai/cordis';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { Session, SessionId, SessionLogOffset, foldSurface, deriveEventMessage } from '@deepseek-ai/dsh-session';
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import * as plugin from '../lib/index.js';

const SESSIONS_ROOT = '/home/i1j/.dsh/sessions/--home-i1j-dsh-workspace-ca-v7--';
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const argOf = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : d; };
const hasFlag = (f) => process.argv.includes(f);
const numOf = (f, d) => { const v = Number(argOf(f, String(d))); return Number.isFinite(v) ? v : d; };

const PRICE = {
  miss: numOf('--price-miss', 0.15),
  hit: numOf('--price-hit', 0.003),
  out: numOf('--price-out', 0.6),
  currency: argOf('--currency', 'CNY'),
};

function decodeRows(path) {
  const buf = readFileSync(path);
  const offs = []; let i = buf.indexOf(ZSTD_MAGIC, 0);
  while (i !== -1) { offs.push(i); i = buf.indexOf(ZSTD_MAGIC, i + 1); }
  let text = '';
  for (let k = 0; k < offs.length; k += 1) {
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length;
    try { text += zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8'); } catch { /* 撕裂末帧 */ }
  }
  return text.split('\n').filter((l) => l.trim() !== '')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function restore(rows) {
  const head = sessionFormatCatalog.readHeader(rows[0]);
  const r = sessionFormatCatalog.createRestore(rows[0], { validation: 'current' });
  for (let k = 1; k < rows.length; k += 1) r.decodeRow(rows[k]);
  return { ...r.finish(), storedVersion: head.storedVersion };
}

function newestLog() {
  const logs = [];
  for (const d of readdirSync(SESSIONS_ROOT)) {
    if (d.startsWith('.')) continue;
    const p = join(SESSIONS_ROOT, d); let fs = [];
    try { fs = readdirSync(p); } catch { continue; }
    for (const f of fs) if (f.endsWith('.zstd')) logs.push({ p: join(p, f), m: statSync(join(p, f)).mtimeMs });
  }
  logs.sort((a, b) => b.m - a.m);
  if (!logs.length) throw new Error('未找到会话日志');
  return { p: logs[0].p, mtime: logs[0].m };
}

const isRepl = (e) => e?.surfaceOp?.op === 'replace';
const isOurs = (e) => (e?.data?.source?.plugin === 'ca-op-slim' || e?.data?.source?.kind === 'ca-op-slim') && isRepl(e);
const money = (tokens, perM) => tokens / 1e6 * perM;
const fmt = (n, d = 4) => Number(n).toFixed(d);

/** usage 真值：assistant/message 上的 data.usage（兼容 data.message.usage 落点差异） */
function usageOf(ev) {
  const u = ev?.data?.usage ?? ev?.data?.message?.usage ?? null;
  if (!u || typeof u !== 'object') return null;
  const miss = Number(u.inputTokens ?? 0);
  const hit = Number(u.cacheReadTokens ?? 0);
  const out = Number(u.outputTokens ?? 0);
  if (!Number.isFinite(miss) || !Number.isFinite(hit) || !Number.isFinite(out)) return null;
  return { miss, hit, out, cacheWrite: Number(u.cacheWriteTokens ?? 0), reasoning: Number(u.reasoningTokens ?? 0) };
}

const explicit = argOf('--file', '');
const target = explicit !== '' ? { p: explicit, mtime: statSync(explicit).mtimeMs } : newestLog();
const art = restore(decodeRows(target.p));
const events = art.events;
const bySeq = new Map(events.map((e) => [e.seq, e]));

const app = new Context();
await app.plugin(SessionProjectionRegistry);
await app.plugin(TokenMeter);
await app.plugin(plugin, { enabled: false }); // 只借 tokenMeter，零副作用
const meter = app.tokenMeter;

const priceOf = (ev) => { try { const m = deriveEventMessage(ev); return m ? meter.estimateMessage(m) : 0; } catch { return 0; } };

const folded = foldSurface(events);
const repls = folded.replacements;

/** —— 折叠账（本插件）—— */
const folds = [];
for (const r of repls) {
  const ev = bySeq.get(r.seq);
  if (!ev || !isOurs(ev)) continue;
  const A = r.shadowedSeqs.reduce((s, q) => { const e = bySeq.get(q); return s + (e ? priceOf(e) : 0); }, 0);
  folds.push({ seq: r.seq, start: r.start, end: r.end, nodes: r.shadowedSeqs.length, A, B: priceOf(ev) });
}
const foldTotals = folds.reduce((o, f) => { o.A += f.A; o.B += f.B; o.nodes += f.nodes; return o; }, { folds: folds.length, A: 0, B: 0, nodes: 0 });
foldTotals.saving = foldTotals.A - foldTotals.B;

/** —— 口径自证 —— */
let selfCheck = { nodes: folded.nodes.length, nodeSum: 0, meterSurface: null, delta: null, ok: false, error: null };
try {
  selfCheck.nodeSum = folded.nodes.reduce((s, q) => { const e = bySeq.get(q); return s + (e ? priceOf(e) : 0); }, 0);
  const s = Session.create(SessionId(art.header.id), events, art.header, SessionLogOffset(art.inheritedEventCount ?? 0));
  const m = meter.measure(s);
  selfCheck.meterSurface = m?.surfaceTokens ?? null;
  if (selfCheck.meterSurface !== null) {
    selfCheck.delta = Math.abs(selfCheck.nodeSum - selfCheck.meterSurface);
    selfCheck.ok = selfCheck.delta === 0;
  }
} catch (err) { selfCheck.error = err instanceof Error ? err.message : String(err); }

/** —— usage 真值 + 分组（上一步是否发生本插件折叠）—— */
const foldSeqs = folds.map((f) => f.seq).sort((a, b) => a - b);
const calls = [];
let prevUsageSeq = -1;
for (const ev of events) {
  const u = usageOf(ev);
  if (!u) continue;
  const foldedSincePrev = foldSeqs.some((q) => q > prevUsageSeq && q < ev.seq);
  calls.push({ seq: ev.seq, turn: ev?.data?.turn ?? null, ...u, ctx: u.miss + u.hit, foldedSincePrev });
  prevUsageSeq = ev.seq;
}
const sumBy = (rows, k) => rows.reduce((s, r) => s + r[k], 0);
const withFold = calls.filter((c) => c.foldedSincePrev);
const withoutFold = calls.filter((c) => !c.foldedSincePrev);
const mean = (rows, k) => (rows.length ? Math.round(sumBy(rows, k) / rows.length) : null);
const median = (rows, k) => { if (!rows.length) return null; const a = rows.map((r) => r[k]).sort((x, y) => x - y); return a[Math.floor((a.length - 1) / 2)]; };

const total = calls.reduce((o, c) => { o.miss += c.miss; o.hit += c.hit; o.out += c.out; return o; }, { miss: 0, hit: 0, out: 0 });
const actualCost = money(total.miss, PRICE.miss) + money(total.hit, PRICE.hit) + money(total.out, PRICE.out);
const hitRate = total.miss + total.hit > 0 ? total.hit / (total.miss + total.hit) : null;

/** —— 反事实 —— */
const ctxNow = selfCheck.meterSurface;                          // 启用本插件后的真实 surface 规模
const ctxNoPlugin = ctxNow !== null ? ctxNow + foldTotals.saving : null;   // 不折的静态规模（上界口径）
// 逐调用的「不折 ctx」估计：实测 ctx + 该调用之前**已实现**的折叠净省。
// 这是上界口径：忽略级联效应（不折会让后续内容更长，但那部分无法从现有日志还原）。
const realizedBefore = (seq) => folds.reduce((s, f) => (f.seq < seq ? s + (f.A - f.B) : s), 0);
for (const c of calls) c.ctxNoFold = c.ctx + realizedBefore(c.seq);
const ctxTotalActual = sumBy(calls, 'ctx');
const ctxTotalNoFold = sumBy(calls, 'ctxNoFold');
const ctxGrowth = ctxTotalActual > 0 ? Number((ctxTotalNoFold / ctxTotalActual).toFixed(3)) : null;
// A「不折·每轮只冷启一次」（乐观下界）：miss 只发生在每轮首个请求，其余全命中，量取不折口径
const seenTurn = new Set();
let turnFirstMiss = 0, restHit = 0;
for (const c of calls) {
  const key = c.turn === null ? 'seq' + c.seq : 'turn' + c.turn;
  if (!seenTurn.has(key)) { seenTurn.add(key); turnFirstMiss += c.ctxNoFold; } else { restHit += c.ctxNoFold; }
}
const costA = money(turnFirstMiss, PRICE.miss) + money(restHit, PRICE.hit) + money(total.out, PRICE.out);
// B「不折·miss 率不变」（保守上界）：把实测 miss 率原样乘到不折总量上
const missRate = hitRate !== null ? 1 - hitRate : null;
const costB = missRate !== null
  ? money(ctxTotalNoFold * missRate, PRICE.miss) + money(ctxTotalNoFold * (1 - missRate), PRICE.hit) + money(total.out, PRICE.out)
  : null;
// 折叠的缓存代价（实测分组）：有折叠组的 miss 超额
const excessMissPerCall = mean(withFold, 'miss') !== null && mean(withoutFold, 'miss') !== null
  ? Math.max(0, mean(withFold, 'miss') - mean(withoutFold, 'miss')) : null;
const foldCacheCost = excessMissPerCall !== null ? money(excessMissPerCall * withFold.length, PRICE.miss) : null;

const out = {
  file: target.p.split('/').slice(-2).join('/'),
  logMtime: new Date(target.mtime).toISOString(),
  storedVersion: art.storedVersion,
  events: events.length,
  price: PRICE,
  selfCheck,
  fold: { ...foldTotals, foldsWithOurs: folds.length },
  ctx: { now: ctxNow, ifNoPlugin: ctxNoPlugin, ratio: ctxNoPlugin ? Number((ctxNow / ctxNoPlugin).toFixed(3)) : null },
  calls: { total: calls.length, withFold: withFold.length, withoutFold: withoutFold.length },
  usage: { ...total, hitRate: hitRate === null ? null : Number(hitRate.toFixed(4)) },
  costActual: actualCost,
  counterfactual: { A: costA, B: costB, deltaA: costA - actualCost, deltaB: costB === null ? null : costB - actualCost, ctxTotalActual, ctxTotalNoFold, ctxGrowth },
  cacheImpact: {
    missMeanWithFold: mean(withFold, 'miss'), missMedianWithFold: median(withFold, 'miss'),
    missMeanWithoutFold: mean(withoutFold, 'miss'), missMedianWithoutFold: median(withoutFold, 'miss'),
    excessMissPerCall, foldCacheCost,
  },
};

if (hasFlag('--json')) { console.log(JSON.stringify(out, null, 2)); } else {
  const c = PRICE.currency;
  console.log('文件        ' + out.file + '   mtime=' + out.logMtime + '   格式v' + out.storedVersion + '   事件 ' + out.events);
  console.log('口径自证    ' + (selfCheck.ok ? 'OK' : '!!! 不一致') + '  逐节点和=' + selfCheck.nodeSum + '  meter.surfaceTokens=' + selfCheck.meterSurface + '  Δ=' + selfCheck.delta + (selfCheck.error ? '  err=' + selfCheck.error : ''));
  console.log('');
  console.log('【折叠账 · 平台 tokenMeter 口径】');
  console.log('  折叠次数 ' + foldTotals.folds + '   遮蔽节点 ' + foldTotals.nodes + ' 个');
  console.log('  遮蔽原文 A=' + foldTotals.A + '   摘要 B=' + foldTotals.B + '   净省=' + foldTotals.saving + (foldTotals.A > 0 ? '  (' + (foldTotals.saving / foldTotals.A * 100).toFixed(1) + '%)' : ''));
  console.log('');
  console.log('【ctx 口径】');
  console.log('  现在(surface) = ' + out.ctx.now + '   若不折 ≈ ' + out.ctx.ifNoPlugin + '   比值 = ' + out.ctx.ratio);
  console.log('');
  console.log('【实测用量与费用 · usage 真值】');
  console.log('  调用 ' + out.calls.total + ' 次   命中率 ' + (out.usage.hitRate === null ? '?' : (out.usage.hitRate * 100).toFixed(2) + '%'));
  console.log('  miss ' + total.miss + ' → ' + c + fmt(money(total.miss, PRICE.miss)));
  console.log('  hit  ' + total.hit + ' → ' + c + fmt(money(total.hit, PRICE.hit)));
  console.log('  out  ' + total.out + ' → ' + c + fmt(money(total.out, PRICE.out)));
  console.log('  实测合计 = ' + c + fmt(actualCost));
  console.log('');
  console.log('【反事实费用】');
  console.log('  逐调用 ctx 总量：实测 ' + ctxTotalActual + ' → 不折 ≈ ' + ctxTotalNoFold + '（×' + out.counterfactual.ctxGrowth + '）');
  console.log('  A 不折·每轮只冷启一次 = ' + c + fmt(costA) + '   Δ=' + c + fmt(out.counterfactual.deltaA) + '（负=比实测便宜）');
  console.log('  B 不折·miss 率不变     = ' + (costB === null ? '?' : c + fmt(costB) + '   Δ=' + c + fmt(out.counterfactual.deltaB)));
  console.log('');
  console.log('【折叠对前缀缓存的影响 · 实测分组】');
  console.log('  上一步有折叠 n=' + withFold.length + '  miss 均值=' + out.cacheImpact.missMeanWithFold + ' 中位=' + out.cacheImpact.missMedianWithFold);
  console.log('  上一步无折叠 n=' + withoutFold.length + '  miss 均值=' + out.cacheImpact.missMeanWithoutFold + ' 中位=' + out.cacheImpact.missMedianWithoutFold);
  console.log('  每次超额 miss ≈ ' + out.cacheImpact.excessMissPerCall + ' tok → 折叠的缓存代价 ≈ ' + c + fmt(foldCacheCost ?? 0));
}
export default out;
