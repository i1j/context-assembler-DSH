/**
 * scripts/audit-savings.mjs — 生产折叠的**平台 token 口径**审计（调参用）。
 *
 * 与 audit-tokens.mjs 的关系：后者用「摘掉本插件折叠事件 + 重编号」造反事实日志（B），
 * 实测该反事实 surface 会变空（seed 连续性/基准 offset 敏感）→ A/B 差分不可用。
 * 本脚本改用**平台自己的 surface 语义**，不需要反事实日志：
 *   foldSurface(log).replacements[].shadowedSeqs  = 该次 replace **实际移除了哪些 surface 节点**
 *   A(遮蔽原文 token) = Σ estimateMessage(deriveEventMessage(ev[s]))  over shadowedSeqs
 *   B(摘要 token)     = estimateMessage(deriveEventMessage(foldEvent))
 *   saving = A − B
 * 好处：① 天然不重复计数（被别的插件先折过的节点不在 shadowedSeqs 里）；② 逐块精确归属。
 *
 * 口径自证：Σ over 最终 surface 节点 的 estimateMessage 必须 ≈ meter.measure(session).surfaceTokens。
 *   —— 若两者吻合，说明「按消息定价」与「平台按会话定价」同口径，上面的 A/B 才可信。
 *
 * 只读：不 append、不改日志。
 * 用法：node scripts/audit-savings.mjs [--file <path>] [--top <n>] [--json]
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
const textOf = (c) => Array.isArray(c) ? (c.find((b) => b && typeof b.text === 'string')?.text ?? '') : (typeof c === 'string' ? c : '');
const isRepl = (e) => e?.surfaceOp?.op === 'replace';
const isOurs = (e) => (e?.data?.source?.plugin === 'ca-op-slim' || e?.data?.source?.kind === 'ca-op-slim') && isRepl(e);
const pct = (a, b) => (b > 0 ? Number((a / b * 100).toFixed(1)) : null);

const explicit = argOf('--file', '');
const target = explicit !== '' ? { p: explicit, mtime: statSync(explicit).mtimeMs } : newestLog();
const art = restore(decodeRows(target.p));
const events = art.events;

const app = new Context();
await app.plugin(SessionProjectionRegistry);
await app.plugin(TokenMeter);
await app.plugin(plugin, { enabled: false }); // 只借 tokenMeter，零副作用
const meter = app.tokenMeter;

const bySeq = new Map(events.map((e) => [e.seq, e]));
const msgOf = (ev) => { try { return deriveEventMessage(ev); } catch { return null; } };
const priceOf = (ev) => { const m = msgOf(ev); if (!m) return { tokens: 0, message: null }; try { return { tokens: meter.estimateMessage(m), message: m }; } catch { return { tokens: 0, message: m }; } };

const folded = foldSurface(events);
const repls = folded.replacements;

/** 逐条 replace 的成本/收益 */
const rows = [];
for (const r of repls) {
  const ev = bySeq.get(r.seq);
  if (!ev) continue;
  const ours = isOurs(ev);
  const a = r.shadowedSeqs.reduce((s, q) => { const e = bySeq.get(q); return s + (e ? priceOf(e).tokens : 0); }, 0);
  const b = priceOf(ev).tokens;
  const txt = textOf(ev.data?.content);
  const mm = /\[操作块摘要 turn (\d+) · 操作 (\d+)\]/.exec(txt);
  rows.push({
    seq: r.seq, ours, start: r.start, end: r.end, shadowedNodes: r.shadowedSeqs.length,
    A: a, B: b, saving: a - b, ratio: a > 0 ? b / a : null,
    turn: mm ? Number(mm[1]) : null, op: mm ? Number(mm[2]) : null,
    chars: txt.length,
    plugin: ev.data?.source?.plugin ?? null, type: ev.type,
  });
}

/** 口径自证：最终 surface 逐节点定价之和 vs 平台会话级 surfaceTokens */
let selfCheck = { surfaceNodes: folded.nodes.length, nodeSumTokens: 0, meterSurfaceTokens: null, meterTotalTokens: null, meterOrphanedNodes: null, ok: null, error: null };
try {
  selfCheck.nodeSumTokens = folded.nodes.reduce((s, q) => { const e = bySeq.get(q); return s + (e ? priceOf(e).tokens : 0); }, 0);
  const s = Session.create(SessionId(art.header.id), events, art.header, SessionLogOffset(art.inheritedEventCount ?? 0));
  const m = meter.measure(s);
  selfCheck.meterSurfaceTokens = m?.surfaceTokens ?? null;
  selfCheck.meterTotalTokens = m?.totalTokens ?? null;
  selfCheck.meterOrphanedNodes = (m?.nodes?.length ?? 0) - selfCheck.surfaceNodes;
  if (selfCheck.meterSurfaceTokens !== null) {
    const d = Math.abs(selfCheck.nodeSumTokens - selfCheck.meterSurfaceTokens);
    selfCheck.deltaTokens = d;
    selfCheck.deltaPct = selfCheck.meterSurfaceTokens > 0 ? Number((d / selfCheck.meterSurfaceTokens * 100).toFixed(2)) : null;
    selfCheck.ok = d === 0;
  }
} catch (err) { selfCheck.error = err instanceof Error ? err.message : String(err); }

const ours = rows.filter((r) => r.ours);
const foreign = rows.filter((r) => !r.ours);
const sum = (rs, k) => rs.reduce((s, r) => s + r[k], 0);
const rollup = (rs, keyOf) => {
  const o = {};
  for (const r of rs) { const k = keyOf(r); const a = o[k] ?? { folds: 0, A: 0, B: 0, saving: 0 }; a.folds += 1; a.A += r.A; a.B += r.B; a.saving += r.saving; o[k] = a; }
  return o;
};

/** A 侧分布 → 给 foldMinSavingTokens 定标 */
const aSorted = ours.map((r) => r.A).sort((x, y) => x - y);
const q = (p) => aSorted.length === 0 ? null : aSorted[Math.min(aSorted.length - 1, Math.floor((aSorted.length - 1) * p))];
const buckets = [[0, 0], [1, 15], [16, 63], [64, 255], [256, 1023], [1024, 4095], [4096, Infinity]];
const hist = buckets.map(([lo, hi]) => {
  const inB = ours.filter((r) => r.A >= lo && r.A <= hi);
  return { range: hi === Infinity ? '>=' + lo : lo + '-' + hi, folds: inB.length, A: sum(inB, 'A') };
});

const out = {
  file: target.p.split('/').slice(-2).join('/'),
  logMtime: new Date(target.mtime).toISOString(),
  storedVersion: art.storedVersion,
  events: events.length,
  surface: { nodesNow: folded.nodes.length, replacementsTotal: repls.length, ours: ours.length, foreign: foreign.length },
  selfCheck,
  oursTotals: { A: sum(ours, 'A'), B: sum(ours, 'B'), saving: sum(ours, 'saving') },
  oursSavedPct: pct(sum(ours, 'saving'), sum(ours, 'A')),
  foreignTotals: { A: sum(foreign, 'A'), B: sum(foreign, 'B'), saving: sum(foreign, 'saving') },
  ctxTokensNow: selfCheck.meterSurfaceTokens,
  ctxTokensIfNoPlugin: selfCheck.meterSurfaceTokens !== null ? selfCheck.meterSurfaceTokens + sum(ours, 'saving') : null,
  byTurn: rollup(ours, (r) => (r.turn === null ? 'turn?' : 'turn' + r.turn)),
  byPlugin: rollup(rows, (r) => r.plugin ?? '?'),
  aDistribution: { min: aSorted[0] ?? null, p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9), max: aSorted[aSorted.length - 1] ?? null, histogram: hist },
  top: ours.slice().sort((a, b) => b.A - a.A).slice(0, Number(argOf('--top', '12'))).map((r) => ({ seq: r.seq, turn: r.turn, op: r.op, nodes: r.shadowedNodes, A: r.A, B: r.B, saving: r.saving })),
};
if (hasFlag('--json')) { console.log(JSON.stringify(out, null, 2)); } else {
  const t = (o) => Object.entries(o).map(([k, v]) => '  ' + k.padEnd(12) + String(v.folds).padStart(4) + ' 折  A=' + String(v.A).padStart(8) + '  B=' + String(v.B).padStart(6) + '  省=' + String(v.saving).padStart(8) + '  (' + pct(v.saving, v.A) + '%)').join('\n');
  console.log('文件        ' + out.file + '   mtime=' + out.logMtime + '   格式v' + out.storedVersion);
  console.log('事件 ' + out.events + '   surface 节点 ' + out.surface.nodesNow + '   replace 总数 ' + out.surface.replacementsTotal + '（本插件 ' + out.surface.ours + ' / 其它 ' + out.surface.foreign + '）');
  console.log('口径自证    ' + (selfCheck.ok ? 'OK' : '!!! 不一致') + '  逐节点和=' + selfCheck.nodeSumTokens + '  meter.surfaceTokens=' + selfCheck.meterSurfaceTokens + '  Δ=' + selfCheck.deltaTokens + (selfCheck.deltaPct !== null ? ' (' + selfCheck.deltaPct + '%)' : '') + (selfCheck.error ? '  err=' + selfCheck.error : ''));
  console.log('\n[本插件] 遮蔽原文 A=' + out.oursTotals.A + '  摘要 B=' + out.oursTotals.B + '  净省=' + out.oursTotals.saving + ' (' + out.oursSavedPct + '%)');
  console.log('  ctx 现在=' + out.ctxTokensNow + '   若无本插件≈' + out.ctxTokensIfNoPlugin);
  console.log('[其它插件] A=' + out.foreignTotals.A + ' B=' + out.foreignTotals.B + ' 省=' + out.foreignTotals.saving);
  console.log('\n按轮:\n' + t(out.byTurn));
  console.log('\n按插件:\n' + t(out.byPlugin));
  console.log('\nA 侧分布: ' + JSON.stringify(out.aDistribution));
  console.log('\nTop 折叠块:');
  for (const r of out.top) console.log('  seq ' + r.seq + '  turn' + r.turn + ' op' + r.op + '  节点' + String(r.nodes).padStart(3) + '  A=' + String(r.A).padStart(7) + '  B=' + String(r.B).padStart(5) + '  省=' + String(r.saving).padStart(7));
}
