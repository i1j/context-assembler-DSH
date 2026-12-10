#!/usr/bin/env node
/**
 * scripts/validate-group-pipeline.mjs — Elm/Fct/Gst + 小 T 分组 + 反向召回 的离线验证（只读）。
 *
 * 用法：
 *   node scripts/validate-group-pipeline.mjs --file <session.v3/v4.jsonl.zstd>
 *   node scripts/validate-group-pipeline.mjs --all-projects --limit 400 --min-first-steps 100 --json
 *   node scripts/validate-group-pipeline.mjs --file <session> --live-phase --phase-ops 24
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { historicalSessionFormatCatalog, sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog';
import { applyOpsState, closedToolOperations, createOpsState, hydrateOperation } from '../lib/op-view.js';
import { buildElms, buildFct, buildGst } from '../lib/summary-layers.js';
import { planFoldBatches } from '../lib/fold-batch.js';
import { estimateTextTokens } from '../lib/token-estimate.js';
import { buildPhaseJudgePrompt, codePhaseBoundaries, createRecallIndex, observeRecall, parsePhaseBoundaries, planBudgetedGroups, planOpGroups } from '../lib/op-grouping.js';
import { hashLine, stepSignatureOf } from '../lib/hot-content.js';
import { DEFAULT_OLLAMA_URL, DEFAULT_MODEL, summarizeOperation4B } from '../lib/op-summarize.js';

const NL = String.fromCharCode(10);
const ROOT = '/home/i1j/.dsh/sessions';
const ZM = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const hasFlag = (n) => argv.includes('--' + n);
const FILE = argOf('file', '');
const LIMIT = Number(argOf('limit', '400'));
const MIN_EVENTS = Number(argOf('min-events', '10'));
const MIN_FIRST_STEPS = Number(argOf('min-first-steps', '100'));
const MAX_TURNS = Number(argOf('max-turns', '3'));
const RATIO = Number(argOf('ratio', '0.8'));
const LIVE_PHASE = hasFlag('live-phase');
const PHASE_OPS = Number(argOf('phase-ops', '24'));
const JSON_OUT = hasFlag('json');
const OUT = argOf('out', '');
const GROUP_OPTS = { window: 2, minGap: 2, minOps: 2, maxOps: 10, std: 0.9 };
const BUDGET_TOKENS = Number(argOf('budget-tokens', '0'));

function decode(p) {
  const buf = readFileSync(p); const offs = []; let i = buf.indexOf(ZM, 0);
  while (i !== -1) { offs.push(i); i = buf.indexOf(ZM, i + 1); }
  let text = '';
  for (let k = 0; k < offs.length; k += 1) { const end = k + 1 < offs.length ? offs[k + 1] : buf.length; try { text += zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8'); } catch { /* 撕裂末帧 */ } }
  return text.split(NL).filter((l) => l.trim() !== '').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function restore(rows) {
  const attempts = [[sessionFormatCatalog, { validation: 'current' }], [historicalSessionFormatCatalog, { validation: 'current' }], [historicalSessionFormatCatalog, {}]];
  let lastError = null;
  for (const [catalog, opts] of attempts) { try { const r = catalog.createRestore(rows[0], opts); for (let k = 1; k < rows.length; k += 1) r.decodeRow(rows[k]); return r.finish(); } catch (e) { lastError = e; } }
  throw lastError ?? new Error('restore failed');
}
function list() {
  const out = [];
  for (const project of readdirSync(ROOT).filter((d) => !d.startsWith('.'))) {
    let dirs = []; try { dirs = readdirSync(join(ROOT, project)); } catch { continue; }
    for (const id of dirs) {
      if (id.startsWith('.')) continue;
      let files = []; try { files = readdirSync(join(ROOT, project, id)).map((f) => join(ROOT, project, id, f)); } catch { continue; }
      const file = files.find((f) => f.endsWith('.jsonl.zstd')) || files.find((f) => f.endsWith('.jsonl'));
      if (!file) continue;
      let size = 0; try { size = statSync(file).size; } catch { continue; }
      out.push({ project, id, file, size });
    }
  }
  out.sort((a, b) => b.size - a.size); return out;
}

function stepSignature(step) {
  const names = Array.isArray(step?.names) && step.names.length > 0 ? step.names.join('+') : 'tool';
  const args = Array.isArray(step?.callArgs) ? step.callArgs.map((c) => String(c?.argsSummary ?? '')).join('|') : '';
  return stepSignatureOf({ tool: names, args });
}

function analyze(entry, opts = {}) {
  const rows = decode(entry.file);
  if (rows.length < MIN_EVENTS) return null;
  let art; try { art = restore(rows); } catch { return null; }
  const events = art.events;
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const state = events.reduce((s, e) => applyOpsState(s, e), createOpsState({ maxOpSize: 8 }));
  const ops = closedToolOperations(state).map((op) => hydrateOperation({ eventAt: (seq) => bySeq.get(seq) }, op, {}));
  if (ops.length === 0) return null;
  const turns = [...new Set(ops.map((o) => o.turn))].sort((a, b) => a - b);
  if (turns.length > MAX_TURNS) return null;
  const firstTurn = turns[0];
  const firstOps = ops.filter((o) => o.turn === firstTurn);
  const firstSteps = firstOps.reduce((sum, o) => sum + o.steps.length, 0);
  if (firstSteps < MIN_FIRST_STEPS) return null;

  // Fct（op 摘要）+ 反向召回观测：先观测本 op 各 step，再把 promoted 行带入本 op 的 Fct
  const recall = createRecallIndex({ threshold: 3 });
  const fcts = [];
  let promotions = 0;
  let promotedSelected = 0;
  for (const op of firstOps) {
    const shadowChars = op.steps.reduce((sum, s) => sum + (typeof s.resultText === 'string' ? s.resultText.length : 0), 0);
    const elms = buildElms(op);
    for (let i = 0; i < op.steps.length; i += 1) {
      const step = op.steps[i];
      const sig = stepSignature(step);
      const resultHash = hashLine(String(step.resultText ?? ''));
      const lineKeys = Array.isArray(elms[i]?.lines) ? elms[i].lines.map((l) => l.key) : [];
      if (observeRecall(recall, sig, resultHash, op.key, lineKeys)) promotions += 1;
    }
    const fct = buildFct(op, {
      elms,
      shadowTokens: estimateTextTokens(shadowChars),
      minSavingRatio: RATIO,
      foldMinSavingTokens: 64,
      promotedKeys: recall.promotedLines,
    });
    promotedSelected += fct.merged.stats.promotedSelected;
    fcts.push({ operationId: op.operationId, text: fct.text, merged: fct.merged });
  }
  const groups = BUDGET_TOKENS > 0
    ? planBudgetedGroups(fcts.map((f) => ({ operationId: f.operationId, text: f.text, tokens: estimateTextTokens(String(f.text ?? '')) })), { budgetTokens: BUDGET_TOKENS })
    : planOpGroups(fcts, { ...GROUP_OPTS, ...opts });
  let duplicateLines = 0; let duplicateTokens = 0; let keptTokens = 0;
  const groupStats = [];
  const groupFctTokens = [];
  const foldUnits = [];
  for (const g of groups.groups) {
    const slice = fcts.slice(g.start, g.end + 1);
    const gst = buildGst(slice);
    duplicateLines += gst.stats.duplicateLines;
    duplicateTokens += gst.stats.duplicateTokens;
    keptTokens += gst.stats.keptTokens;
    const rawTokens = slice.reduce((sum, f) => sum + estimateTextTokens(String(f.text ?? '').length), 0);
    groupFctTokens.push(rawTokens);
    groupStats.push({ start: g.start, end: g.end, ops: slice.length, duplicateLines: gst.stats.duplicateLines, duplicateTokens: gst.stats.duplicateTokens });
    const framedTokens = estimateTextTokens(gst.stats.keptTokens + gst.stats.duplicateTokens);
    foldUnits.push({
      key: String(firstTurn) + ':' + String(g.start) + '-' + String(g.end),
      turn: firstTurn,
      operationId: slice[0]?.operationId ?? g.start + 1,
      startSeq: g.start + 1,
      endSeq: g.end + 1,
      seqs: Array.from({ length: g.end - g.start + 1 }, (_, i) => g.start + 1 + i),
      text: gst.text,
      framedTokens,
      savingTokens: Math.max(0, rawTokens - framedTokens),
    });
  }
  const batches = planFoldBatches(foldUnits, { maxGroups: 8, maxBatchTokens: 12000 });
  const batchStats = batches.reduce((a, b) => {
    a.duplicateTokens += Number.isFinite(b.stats?.duplicateTokens) ? b.stats.duplicateTokens : 0;
    a.keptTokens += Number.isFinite(b.stats?.keptTokens) ? b.stats.keptTokens : 0;
    return a;
  }, { duplicateTokens: 0, keptTokens: 0 });
  return {
    id: entry.id, file: entry.file, turn: firstTurn, ops: firstOps.length, steps: firstSteps,
    groups: groups.groups.length, sourceCounts: groups.sourceCounts ?? null, groupStats,
    recall: { promotions, threshold: recall.threshold, promotedKeys: recall.promoted.size, promotedLineKeys: recall.promotedLines.size, promotedSelected },
    gst: { duplicateLines, duplicateTokens, keptTokens, savedRatio: keptTokens + duplicateTokens > 0 ? Number((duplicateTokens / (keptTokens + duplicateTokens) * 100).toFixed(2)) : 0 },
    groupFctTokens,
    batch: { groups: groups.groups.length, batches: batches.length, duplicateTokens: batchStats.duplicateTokens, keptTokens: batchStats.keptTokens },
    fcts: fcts.map((f) => ({ operationId: f.operationId, text: f.text })),
  };
}

async function livePhase(r) {
  const sample = r.fcts.slice(0, Math.min(PHASE_OPS, r.fcts.length));
  if (sample.length < 4) return null;
  const prompt = buildPhaseJudgePrompt(sample.map((f) => ({ operationId: f.operationId, goal: '', text: f.text })));
  const t0 = Date.now();
  let out = null; let error = null;
  try {
    const res = await summarizeOperation4B(prompt, { url: DEFAULT_OLLAMA_URL, model: DEFAULT_MODEL, timeoutMs: 60000, numPredict: 256, temperature: 0 });
    out = res;
  } catch (e) { error = String(e?.message ?? e); }
  const ms = Date.now() - t0;
  const boundaries = out ? parsePhaseBoundaries(out.text, sample.map((f) => f.operationId)) : null;
  const sampleOps = sample.map((f) => ({ operationId: f.operationId, goal: '', text: f.text }));
  const codeIdx = codePhaseBoundaries(sampleOps, GROUP_OPTS);
  const codeBoundaries = codeIdx.map((i) => sample[i]?.operationId).filter((x) => x !== undefined);
  const posOf = new Map(sample.map((f, i) => [f.operationId, i]));
  const llmSet = new Set(Array.isArray(boundaries) ? boundaries : []);
  const aligned = codeBoundaries.filter((b) => {
    const p = posOf.get(b);
    if (!Number.isInteger(p)) return false;
    for (let d = -1; d <= 1; d += 1) { const cand = sample[p + d]; if (cand && llmSet.has(cand.operationId)) return true; }
    return false;
  }).length;
  return { ms, error, text: out?.text ?? '', boundaries, codeBoundaries, aligned, codeCount: codeBoundaries.length, sampleOps: sample.length };
}

const targets = FILE !== '' ? [{ project: 'explicit', id: FILE.split('/').slice(-2).join('/'), file: FILE }] : list().slice(0, LIMIT);
const results = [];
for (const entry of targets) {
  try { const r = analyze(entry); if (r) results.push(r); } catch (e) { console.error('[group-pipeline] 跳过 ' + entry.id + ': ' + String(e?.message ?? e)); }
}
if (LIVE_PHASE && results.length > 0) {
  results[0].livePhase = await livePhase(results[0]);
}
const agg = {
  sessions: results.length,
  ops: results.reduce((a, r) => a + r.ops, 0),
  groups: results.reduce((a, r) => a + r.groups, 0),
  sourceCounts: (() => {
    const out = { phase: 0, 'op-boundary': 0, oversize: 0 };
    for (const r of results) {
      if (!r.sourceCounts) continue;
      out.phase += Number(r.sourceCounts.phase ?? 0);
      out['op-boundary'] += Number(r.sourceCounts['op-boundary'] ?? 0);
      out.oversize += Number(r.sourceCounts.oversize ?? 0);
    }
    return out;
  })(),
  promotions: results.reduce((a, r) => a + r.recall.promotions, 0),
  promotedLineKeys: results.reduce((a, r) => a + r.recall.promotedLineKeys, 0),
  promotedSelected: results.reduce((a, r) => a + r.recall.promotedSelected, 0),
  duplicateTokens: results.reduce((a, r) => a + r.gst.duplicateTokens, 0),
  keptTokens: results.reduce((a, r) => a + r.gst.keptTokens, 0),
  groupFctTokens: results.flatMap((r) => Array.isArray(r.groupFctTokens) ? r.groupFctTokens : []),
  batches: results.reduce((a, r) => a + Number(r.batch?.batches ?? 0), 0),
  batchDuplicateTokens: results.reduce((a, r) => a + Number(r.batch?.duplicateTokens ?? 0), 0),
  batchKeptTokens: results.reduce((a, r) => a + Number(r.batch?.keptTokens ?? 0), 0),
};
const groupTok = agg.groupFctTokens.slice().sort((a, b) => a - b);
const qTok = (p) => groupTok.length > 0 ? groupTok[Math.min(groupTok.length - 1, Math.floor((groupTok.length - 1) * p))] : null;
agg.groupFctTokenStats = {
  count: groupTok.length,
  p50: qTok(0.5), p90: qTok(0.9), p99: qTok(0.99), max: groupTok.length > 0 ? groupTok[groupTok.length - 1] : null,
  over28k: groupTok.filter((x) => x + 400 > 28672).length,
  over32k: groupTok.filter((x) => x + 400 > 32768).length,
};
delete agg.groupFctTokens;
agg.gstSavedRatio = agg.keptTokens + agg.duplicateTokens > 0 ? Number((agg.duplicateTokens / (agg.keptTokens + agg.duplicateTokens) * 100).toFixed(2)) : 0;
agg.avgGroupOps = agg.groups > 0 ? Number((agg.ops / agg.groups).toFixed(2)) : null;
const out = { params: { file: FILE || null, limit: LIMIT, minFirstSteps: MIN_FIRST_STEPS, maxTurns: MAX_TURNS, groupOpts: GROUP_OPTS, ratio: RATIO, livePhase: LIVE_PHASE, budgetTokens: BUDGET_TOKENS, maxBatchGroups: 8, maxBatchTokens: 12000 }, aggregate: agg, sessions: results.map((r) => ({ id: r.id, ops: r.ops, groups: r.groups, sourceCounts: r.sourceCounts, promotions: r.recall.promotions, gst: r.gst, batch: r.batch })) };
if (FILE !== '') out.detail = results[0];
if (OUT) { try { writeFileSync(OUT, JSON.stringify(out, null, 2)); } catch (e) { console.error('[group-pipeline] 写 --out 失败: ' + String(e?.message ?? e)); } }
if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
else {
  console.log('=== Elm/Fct/Gst + 分组验证 ===');
  console.log('  会话/op/分组/组均 op: ' + agg.sessions + ' / ' + agg.ops + ' / ' + agg.groups + ' / ' + agg.avgGroupOps);
  console.log('  切点来源: ' + JSON.stringify(agg.sourceCounts));
  console.log('  Gst 组内重复 token / 保留 token / 省比: ' + agg.duplicateTokens + ' / ' + agg.keptTokens + ' / ' + agg.gstSavedRatio + '%');
  console.log('  反向召回 promoted: ' + agg.promotions + ' / promoted 行键 ' + agg.promotedLineKeys + ' / 实际入选 ' + agg.promotedSelected);
  console.log('  分组 Fct token p50/p90/p99/max: ' + agg.groupFctTokenStats.p50 + ' / ' + agg.groupFctTokenStats.p90 + ' / ' + agg.groupFctTokenStats.p99 + ' / ' + agg.groupFctTokenStats.max + '（>28672 组 ' + agg.groupFctTokenStats.over28k + '，>32768 组 ' + agg.groupFctTokenStats.over32k + '）');
  console.log('  遮蔽批：分组 ' + agg.groups + ' → 批 ' + agg.batches + '；批内重复 token ' + agg.batchDuplicateTokens + '，保留 token ' + agg.batchKeptTokens);
  if (results[0]) {
    const r = results[0];
    console.log('  -- ' + r.id + ' ops=' + r.ops + ' groups=' + r.groups + ' promotions=' + r.recall.promotions);
    for (const g of r.groupStats) console.log('     group ' + String(g.start) + '-' + String(g.end) + ' ops=' + g.ops + ' dupLines=' + g.duplicateLines + ' dupTokens=' + g.duplicateTokens);
    if (r.livePhase) console.log('     livePhase ms=' + r.livePhase.ms + ' llm=' + JSON.stringify(r.livePhase.boundaries) + ' code=' + JSON.stringify(r.livePhase.codeBoundaries) + ' aligned=' + r.livePhase.aligned + '/' + r.livePhase.codeCount + ' err=' + String(r.livePhase.error));
  }
}
