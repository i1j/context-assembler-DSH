/**
 * scripts/replay-sessions.mjs — 真实会话日志回放验证台（最强的一层验证）。
 *
 * 与 smoke-load.mjs 的区别：smoke 用**合成会话**，本脚本用**你机器上真实跑出来的会话日志**。
 *
 * 链路（全真）：
 *   真实 .jsonl.zstd（多帧 zstd 串联）
 *     → 逐帧解压 → 行
 *     → dsh-session-format-catalog 解码 + 迁移（真实日志多为 v0，当前 v3）
 *     → Session.create(seed) —— 真 Session
 *     → 真 cordis + 真 sessionProjections 注册表 + 本插件（stateOf 惰性 fold 真实日志）
 *     → agent/pre-step 派发 → 生成（确定性兜底档）→ 折叠落地（surface replace，真 append）
 *     → 断言：配对不变式 / 前缀引用稳定 / surface 与 deriveMessages 收缩
 *
 * 用法：
 *   node scripts/replay-sessions.mjs                       # 最大 10 个会话，确定性摘要档（离线、快）
 *   node scripts/replay-sessions.mjs --limit 20            # 扩大样本
 *   node scripts/replay-sessions.mjs --real-llm 3          # 另取 3 个真实块跑真 4B，打印摘要与质量观测量
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { Context } from '@deepseek-ai/cordis';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session';
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import * as plugin from '../lib/index.js';
import { validateToolPairing } from '../lib/op-fold.js';
import { blockSeqsOf, closedToolOperations, hydrateOperation } from '../lib/op-view.js';
import { buildSummaryMessage } from '../lib/op-fold.js';
import { buildOperationDigest } from '../lib/tool-digest.js';
import { buildOpSummaryPrompt, parseOpSummary, renderOpSummary, summarizeOperation4B } from '../lib/op-summarize.js';
import { estimateFoldTextTokens, estimateTextTokens } from '../lib/token-estimate.js';

// ─── 参数 ───
const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt;
};
const PROJECT = argOf('project', '--home-i1j-dsh-workspace-ca-v7--');
const LIMIT = Number(argOf('limit', '10'));
const SESSION = argOf('session', ''); // 只回放匹配该片段的会话 id
const MIN_EVENTS = Number(argOf('min-events', '80'));
const REAL_LLM_BLOCKS = Number(argOf('real-llm', '0'));
const NO_METER = argv.includes('--no-meter'); // 关掉平台 tokenMeter → 走字符启发式（用于量化校准差）
const SESSIONS_ROOT = '/home/i1j/.dsh/sessions';

// ─── 多帧 zstd 解码（与 dsh-session-persistence-jsonl 同容器约定）──
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
function decodeSessionFile(path) {
  const buf = readFileSync(path);
  const offsets = [];
  let i = buf.indexOf(ZSTD_MAGIC, 0);
  while (i !== -1) {
    offsets.push(i);
    i = buf.indexOf(ZSTD_MAGIC, i + 1);
  }
  let text = '';
  for (let k = 0; k < offsets.length; k += 1) {
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
    text += zstdDecompressSync(buf.subarray(offsets[k], end)).toString('utf8');
  }
  return text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}

/** 行 → 当前格式（v3）artifact；返回 {header, events, inheritedEventCount, storedVersion} */
function restoreArtifact(rows) {
  const headerRow = rows[0];
  const head = sessionFormatCatalog.readHeader(headerRow);
  const restore = sessionFormatCatalog.createRestore(headerRow, { validation: 'current' });
  for (let k = 1; k < rows.length; k += 1) restore.decodeRow(rows[k]);
  const artifact = restore.finish();
  return { ...artifact, storedVersion: head.storedVersion, status: head.status };
}

// ─── 聚合统计 ───
const totals = {
  sessions: 0, sessionsSkipped: 0, storedV0: 0, storedV3: 0,
  events: 0, turns: 0, opsAll: 0, opsWithTools: 0, opsClosedWithTools: 0, steps: 0,
  toolResultChars: 0,
  generated: 0, genDone: 0, genDeterministic: 0, genFailed: 0,
  planned: 0, folded: 0, foldFailed: 0,
  shadowedTokens: 0, framedTokens: 0, savedTokens: 0,
  pairingOk: 0, pairingBad: 0, prefixStable: 0, prefixUnstable: 0, shrinkOk: 0,
  dryRunClean: 0, restartSafe: 0, pairingPreexisting: 0, pairingImproved: 0,
  sessionsWithPriorReplacement: 0, foldsInPriorReplacementSessions: 0,
  genSkippedShadowed: 0, genSkippedEmpty: 0, genSkippedCached: 0, compactionSummaries: 0,
  pricedByMeter: 0, pricedByHeuristic: 0,
  surfaceReplaces: 0, sessionsWithPriorSurfaceReplace: 0,
};
const extraChecked = { dryRun: false, restart: false };
const skipReasons = new Map();
const execFailReasons = new Map();
const failures = [];
const skipLogs = [];
const qualitySamples = [];

function bump(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** 造一个装配好的宿主（真 cordis + 真注册表 + 本插件） */
async function makeHost(config) {
  const app = new Context();
  await app.plugin(SessionProjectionRegistry);
  if (!NO_METER) await app.plugin(TokenMeter); // 平台定价（门槛同口径）；--no-meter 时不挂 → 插件回退启发式
  await app.plugin(plugin, config);
  return app;
}

async function main() {
  const projectDir = join(SESSIONS_ROOT, PROJECT);
  const dirs = readdirSync(projectDir).filter((d) => !d.startsWith('.'));
  const sized = [];
  for (const id of dirs) {
    try {
      const dir = join(projectDir, id);
      const files = readdirSync(dir).map((f) => join(dir, f));
      const size = files.reduce((s, f) => s + statSync(f).size, 0);
      sized.push({ id, file: files.find((f) => f.endsWith('.zstd') || f.endsWith('.jsonl')), size });
    } catch { /* 跳过不可读 */ }
  }
  sized.sort((a, b) => b.size - a.size);
  // --session <id 前缀/片段>：只回放指定会话（用于生产诊断「我这个会话为什么没折」）
  const candidates = SESSION === '' ? sized : sized.filter((e) => e.id.includes(SESSION));
  if (SESSION !== '' && candidates.length === 0) {
    console.log('[replay] --session ' + SESSION + ' 未匹配到会话（项目=' + PROJECT + '，共 ' + sized.length + ' 个）');
    return;
  }
  console.log('[replay] 项目=' + PROJECT + ' 会话总数=' + sized.length + ' 取最大 ' + LIMIT + ' 个（>= ' + MIN_EVENTS + ' 事件）'
    + (SESSION === '' ? '' : ' | --session=' + SESSION + '（匹配 ' + candidates.length + ' 个）')
    + ' | 定价=' + (NO_METER ? '字符启发式（--no-meter）' : '平台 tokenMeter'));

  // 注入式 4B：统计档用「抛错 → 确定性兜底」（真实代码路径、离线、快）
  const instantFailureFetch = async () => { throw new Error('replay: 4B 关闭（统计档）'); };

  let processed = 0;
  for (const entry of candidates) {
    if (processed >= LIMIT) break;
    let rows;
    try {
      rows = decodeSessionFile(entry.file);
    } catch (error) {
      // 解压/解析失败 = 日志本身的问题，不算本包失败
      totals.sessionsSkipped += 1;
      skipLogs.push({ id: entry.id, reason: 'decode: ' + String(error && error.message).slice(0, 100) });
      continue;
    }
    if (rows.length < MIN_EVENTS) { totals.sessionsSkipped += 1; continue; }

    let artifact;
    try {
      artifact = restoreArtifact(rows);
    } catch (error) {
      // 官方迁移链拒绝（历史日志含非标准字段等）= 既有数据问题，记录但不计入失败
      totals.sessionsSkipped += 1;
      skipLogs.push({ id: entry.id, reason: 'restore: ' + String(error && error.message).slice(0, 140) });
      continue;
    }
    processed += 1;
    totals.sessions += 1;
    totals.events += artifact.events.length;
    if (artifact.storedVersion === 0) totals.storedV0 += 1;
    if (artifact.storedVersion === 3) totals.storedV3 += 1;

    const session = Session.create(
      SessionId(artifact.header.id ?? entry.id),
      artifact.events,
      artifact.header,
      SessionLogOffset(artifact.inheritedEventCount ?? 0),
    );

    const app = await makeHost({
      enabled: true,
      summaryEnabled: true,
      summaryFetch: instantFailureFetch,
      deterministicFallbackEnabled: true,
      foldEnabled: true,
      foldDryRun: false,
      foldOnlyPastTurns: false, // 历史会话：全部视为已滑出
      summaryConcurrency: 8,
    });

    // 1) 投影：真注册表惰性 fold 真实日志
    const state = app.sessionProjections.stateOf(session, plugin.OPS_KEY);
    const ops = state?.operations ?? [];
    const withTools = ops.filter((o) => o.steps.some((s) => s.callIds.length > 0));
    const closedWithTools = closedToolOperations(state);
    // 既有替换：① dsh-compaction-basic 的 compaction/summary；② 任何带 surfaceOp=replace 的 surface 事件
    // （真实会话里主要是 dsh-compaction-tool-result-pruner 对长工具结果的裁剪替换）
    const priorReplacements = artifact.events.filter((e) => e.type === 'compaction/summary').length;
    const surfaceReplaces = artifact.events.filter((e) => e.surfaceOp && typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace').length;
    totals.surfaceReplaces += surfaceReplaces;
    if (priorReplacements > 0) {
      totals.sessionsWithPriorReplacement += 1;
      totals.compactionSummaries += priorReplacements;
    }
    if (surfaceReplaces > 0) totals.sessionsWithPriorSurfaceReplace += 1;
    const turns = new Set(ops.map((o) => o.turn)).size;
    totals.turns += turns;
    totals.opsAll += ops.length;
    totals.opsWithTools += withTools.length;
    totals.opsClosedWithTools += closedWithTools.length;
    totals.steps += ops.reduce((n, o) => n + o.steps.length, 0);
    totals.toolResultChars += ops.reduce((n, o) => n + o.steps.reduce((m, s) => m + (s.resultChars || 0), 0), 0);

    // 2) 生成 + 3) 折叠：走插件自己的 pre-step（DSH 的 waterfall 派发）
    const msgsBefore = session.deriveMessages();
    const nodesBefore = [...session.surface.nodes];
    const surfaceBefore = session.surface.nodes;

    const dispatchPreStep = () => app.waterfall('agent/pre-step', {
      agent: { session },
      messages: [],
      turn: (state?.turn ?? turns ?? 1) + 1,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' }));

    // 生成是异步队列：首轮派发只入队（此时摘要还是 pending，折叠计划必然为空）；
    // 等队列空闲后**再派发一次**，这一轮才消费已就绪的摘要。之后若仍有新折叠则继续（有界）。
    let foldedThisSession = 0;
    for (let round = 0; round < 8; round += 1) {
      await dispatchPreStep();
      await waitIdle(session, app);
      const run = plugin.getLastRun(String(session.id));
      const applied = run?.fold?.applied ?? 0;
      foldedThisSession += applied;
      totals.pricedByMeter += run?.pricedBy?.meter ?? 0;
      totals.pricedByHeuristic += run?.pricedBy?.heuristic ?? 0;
      totals.genSkippedShadowed += run?.summary?.skippedShadowed ?? 0;
      totals.genSkippedEmpty += run?.summary?.skippedEmpty ?? 0;
      totals.genSkippedCached += run?.summary?.skippedCached ?? 0;
      for (const [reason, count] of Object.entries(run?.planSkipped ?? {})) {
        for (let i = 0; i < count; i += 1) bump(skipReasons, reason);
      }
      // 执行期失败原因（多为「块的部分节点已被既有替换遮蔽」）
      for (const e of run?.fold?.entries ?? []) {
        if (e.status === 'failed') bump(execFailReasons, e.reason ?? 'unknown');
      }
      if (applied === 0 && round >= 1) break; // 连续无新折叠 → 收敛
    }

    // 4) 断言
    const msgsAfter = session.deriveMessages();
    const nodesAfter = [...session.surface.nodes];
    const pairingOk = validateToolPairing(msgsAfter);
    const pairingBefore = validateToolPairing(msgsBefore);
    if (pairingOk) totals.pairingOk += 1;
    else totals.pairingBad += 1;
    if (pairingBefore && !pairingOk) {
      // 真失败：原始日志是平衡的，我们的折叠把它破坏了
      const v = firstPairingViolation(msgsAfter);
      failures.push({ id: entry.id, stage: 'pairing', error: '折叠后配对不变式被破坏：' + JSON.stringify(v) });
    } else if (!pairingBefore && !pairingOk) {
      // 日志本身就不平衡（如中断轮留下的孤儿 tool-call）→ 记录为「既有」，并确认折叠没有加重
      totals.pairingPreexisting += 1;
      const vb = firstPairingViolation(msgsBefore);
      const va = firstPairingViolation(msgsAfter);
      console.log('    ↳ 注：该会话折叠前后配对均不平衡（日志既有特性）before=' + JSON.stringify(vb) + ' after=' + JSON.stringify(va));
    } else if (!pairingBefore && pairingOk) {
      totals.pairingImproved += 1;
    }
    if (msgsAfter.length <= msgsBefore.length && nodesAfter.length <= nodesBefore.length) totals.shrinkOk += 1;
    else failures.push({ id: entry.id, stage: 'shrink', error: 'surface/消息数异常增大' });
    if (msgsBefore.length > 0 && msgsAfter[0] === msgsBefore[0]) totals.prefixStable += 1;
    else if (msgsBefore.length > 0) { totals.prefixUnstable += 1; failures.push({ id: entry.id, stage: 'prefix', error: '首条消息引用变化（前缀不稳定）' }); }

    // 5) 摘要与折叠统计
    const entries = plugin.getSummaries(String(session.id));
    for (const e of entries) {
      totals.generated += 1;
      if (e.status === 'done') {
        totals.genDone += 1;
        if (e.summary?.source === 'deterministic') totals.genDeterministic += 1;
      } else if (e.status === 'failed') totals.genFailed += 1;
    }
    const saveStats = plugin.getSummaryStats(String(session.id));
    totals.shadowedTokens += saveStats.savedTokens > 0 ? 0 : 0; // 逐块口径在下面累加
    for (const fold of plugin.getFolds(session)) {
      if (fold.status === 'done') {
        totals.shadowedTokens += fold.shadowedTokens || 0;
        totals.framedTokens += fold.framedTokens || 0;
        totals.savedTokens += fold.savingTokens || 0;
      }
    }
    totals.planned += foldedThisSession;
    totals.folded += foldedThisSession;
    if (priorReplacements > 0) totals.foldsInPriorReplacementSessions += foldedThisSession;

    // 6) 附加验证（只在首个有折叠的会话上做一次，避免样本爆炸）
    if (foldedThisSession > 0 && !extraChecked.dryRun) {
      extraChecked.dryRun = true;
      // 6a) dry-run 必须零写入：另建一个同源 Session（id 必须与 header 一致）+ dryRun 档宿主
      //     先清空进程内运行时，避免与主会话的会话级跟踪混淆
      plugin.clearRuntimeState();
      const drySession = Session.create(SessionId(artifact.header.id), artifact.events, artifact.header, SessionLogOffset(artifact.inheritedEventCount ?? 0));
      const dryApp = await makeHost({
        enabled: true, summaryEnabled: true, summaryFetch: instantFailureFetch,
        deterministicFallbackEnabled: true, foldEnabled: true, foldDryRun: true, foldOnlyPastTurns: false, summaryConcurrency: 8,
      });
      const drySeqBefore = drySession.seq;
      const dryNodesBefore = drySession.surface.nodes.length;
      let dryPlanned = 0;
      for (let round = 0; round < 4; round += 1) {
        await dryApp.waterfall('agent/pre-step', { agent: { session: drySession }, messages: [], turn: 999, step: 1, signal: new AbortController().signal }, () => Promise.resolve({ kind: 'enter' }));
        await waitIdle(drySession, dryApp);
        const r = plugin.getLastRun(String(drySession.id));
        dryPlanned = Math.max(dryPlanned, r?.planned ?? 0);
        if (round >= 2) break;
      }
      if (drySeqBefore === drySession.seq && dryNodesBefore === drySession.surface.nodes.length && dryPlanned > 0) {
        totals.dryRunClean += 1;
        console.log('    ↳ dry-run 零写入校验：通过（计划 ' + dryPlanned + ' 块，seq/surface 未变）');
      } else {
        failures.push({ id: entry.id, stage: 'dry-run', error: 'dryRun 仍写入了日志或未产生计划（planned=' + dryPlanned + '）' });
      }
      void dryApp;
    }
    if (foldedThisSession > 0 && !extraChecked.restart) {
      extraChecked.restart = true;
      // 6b) 模拟进程重启：清空进程内运行时（缓存/已折叠键），再对同一 Session 派发
      //     预期：已折叠块的 surface 节点已被遮蔽 → 不再重复折叠（不产生二次替换事件）
      plugin.clearRuntimeState();
      const restartApp = await makeHost({
        enabled: true, summaryEnabled: true, summaryFetch: instantFailureFetch,
        deterministicFallbackEnabled: true, foldEnabled: true, foldDryRun: false, foldOnlyPastTurns: false, summaryConcurrency: 8,
      });
      const seqBefore = session.seq;
      let restartApplied = 0;
      for (let round = 0; round < 4; round += 1) {
        await restartApp.waterfall('agent/pre-step', { agent: { session }, messages: [], turn: 999, step: 1, signal: new AbortController().signal }, () => Promise.resolve({ kind: 'enter' }));
        await waitIdle(session, restartApp);
        restartApplied += plugin.getLastRun(String(session.id))?.fold?.applied ?? 0;
      }
      const replaceEventsBefore = seqBefore;
      if (restartApplied === 0 && session.seq >= replaceEventsBefore && validateToolPairing(session.deriveMessages())) {
        totals.restartSafe += 1;
        console.log('    ↳ 模拟重启防重折：通过（新折叠 0 块，seq ' + seqBefore + '→' + session.seq + '，配对仍 OK）');
      } else {
        failures.push({ id: entry.id, stage: 'restart', error: '重启后重复折叠或配对破坏（applied=' + restartApplied + '）' });
      }
      void restartApp;
    }

    // 样本质量观测（供 --real-llm 段复用）：取本会话工具输出最大的块
    pluginOpIndex.set(String(session.id), closedWithTools);
    if (REAL_LLM_BLOCKS > 0) {
      // 折叠前先取平台定价（逐节点），供 4B 抽样做「同口径」收益对照
      let meterTokensBySeq = new Map();
      try {
        const measured = app.tokenMeter?.measure(session);
        for (const e of measured?.nodes ?? []) if (e && Number.isFinite(e.tokens)) meterTokensBySeq.set(e.seq, e.tokens);
      } catch { meterTokensBySeq = new Map(); }
      const surfaceNow = new Set(session.surface.nodes);
      for (const op of closedWithTools) {
        if (!op.steps.some((s) => s.resultSeqs.length > 0)) continue;
        // 只取「真正可折叠」的块（全部节点仍在 surface 上）——否则平台定价只覆盖残余节点，
        // 口径与折叠侧不一致（真实环境里长工具结果多已被 tool-result-pruner 替换）
        const blockSeqs = blockSeqsOf(op);
        if (!blockSeqs.every((seq) => surfaceNow.has(seq))) continue;
        let meterShadowed = 0;
        let priced = 0;
        for (const seq of blockSeqs) {
          const t = meterTokensBySeq.get(seq);
          if (Number.isFinite(t)) { meterShadowed += t; priced += 1; }
        }
        if (priced !== blockSeqs.length) continue; // 定价不全 → 不取样（保证同口径）
        qualitySamples.push({
          session,
          sessionId: String(session.id),
          turn: op.turn,
          operationId: op.operationId,
          steps: op.steps.length,
          chars: op.steps.reduce((m, s) => m + (s.resultChars || 0), 0),
          toolLine: [...new Set(op.steps.flatMap((s) => s.names))].join('+'),
          meterShadowed: priced > 0 ? meterShadowed : null,
        });
      }
    }

    console.log('  · ' + String(session.id).slice(0, 12) + ' v' + artifact.storedVersion
      + ' | 事件 ' + artifact.events.length + ' | 轮 ' + turns + ' | 操作 ' + ops.length + '（工具 ' + withTools.length + '，闭合工具 ' + closedWithTools.length + '）'
      + ' | 工具字符 ' + ops.reduce((n, o) => n + o.steps.reduce((m, s) => m + (s.resultChars || 0), 0), 0)
      + ' | 折叠 ' + foldedThisSession + ' | 消息 ' + msgsBefore.length + '→' + msgsAfter.length
      + (pairingOk ? ' | 配对 OK' : ' | 配对 FAIL'));
    void surfaceBefore;
    void blockSeqsOf;
  }

  // ─── 汇总 ───
  console.log('');
  console.log('══ 汇总（真实会话回放）══');
  const pct = (a, b) => (b > 0 ? (a / b * 100).toFixed(1) + '%' : 'n/a');
  console.log('会话：处理 ' + totals.sessions + ' / 跳过 ' + totals.sessionsSkipped + '（格式 v0=' + totals.storedV0 + '，v3=' + totals.storedV3 + '）');
  console.log('规模：事件 ' + totals.events + '；轮 ' + totals.turns + '；操作 ' + totals.opsAll + '（含工具 ' + totals.opsWithTools + '；闭合含工具 ' + totals.opsClosedWithTools + '）；step ' + totals.steps);
  console.log('工具输出总量：' + totals.toolResultChars + ' 字符');
  console.log('生成：条 ' + totals.generated + '（done ' + totals.genDone + ' / 确定性兜底 ' + totals.genDeterministic + ' / failed ' + totals.genFailed + '）');
  console.log('折叠：落地 ' + totals.folded + ' 块；跳过原因分布 ' + JSON.stringify([...skipReasons.entries()]));
  console.log('token：遮蔽 ' + totals.shadowedTokens + ' → 摘要 ' + totals.framedTokens + '，省 ' + totals.savedTokens
    + '（' + pct(totals.savedTokens, totals.shadowedTokens) + '）');
  console.log('不变式：配对 OK ' + totals.pairingOk + '/' + totals.sessions
    + '（折叠前即不平衡 ' + totals.pairingPreexisting + '，折叠后反而变好 ' + totals.pairingImproved + '）'
    + '；前缀稳定 ' + totals.prefixStable + '/' + totals.sessions
    + '；规模不增 ' + totals.shrinkOk + '/' + totals.sessions);
  console.log('附加校验：dry-run 零写入 ' + totals.dryRunClean + '/1；模拟重启防重折 ' + totals.restartSafe + '/1');
  console.log('与既有压缩共存：含 compaction/summary 的会话 ' + totals.sessionsWithPriorReplacement
    + ' 个（共 ' + totals.compactionSummaries + ' 条），其中我们的折叠落地 ' + totals.foldsInPriorReplacementSessions + ' 块');
  console.log('生成侧剪枝：已被遮蔽跳过 ' + totals.genSkippedShadowed + '；无结果跳过 ' + totals.genSkippedEmpty + '；已缓存跳过 ' + totals.genSkippedCached);
  console.log('定价来源：平台 tokenMeter ' + totals.pricedByMeter + ' 块；字符启发式兜底 ' + totals.pricedByHeuristic + ' 块');
  console.log('既有替换：带 surfaceOp=replace 的事件 ' + totals.surfaceReplaces + ' 个（涉及 ' + totals.sessionsWithPriorSurfaceReplace + '/' + totals.sessions
    + ' 个会话；真实环境里主要是 dsh-compaction-tool-result-pruner 对长工具结果的裁剪）');
  console.log('执行期失败原因：' + JSON.stringify([...execFailReasons.entries()].slice(0, 6)));
  if (skipLogs.length > 0) {
    console.log('跳过（日志自身不可还原，非本包问题）' + skipLogs.length + ' 条：');
    for (const s of skipLogs.slice(0, 6)) console.log('   - ' + String(s.id).slice(0, 12) + ' ' + s.reason);
  }
  if (failures.length > 0) {
    console.log('失败项 ' + failures.length + '：');
    for (const f of failures.slice(0, 12)) console.log('   - ' + String(f.id).slice(0, 12) + ' [' + f.stage + '] ' + f.error);
    process.exitCode = 1;
  } else {
    console.log('断言：全部通过（无失败项）');
  }
  return { totals, qualitySamples };
}

/** 等队列空闲：轮询 getSummaries 直到没有 pending（有界） */
async function waitIdle(session, app) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const entries = plugin.getSummaries(String(session.id));
    if (!entries.some((e) => e.status === 'pending')) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  void app;
}

/**
 * 真 4B 质量抽样：对「工具输出最大的 N 个真实块」走与插件完全相同的生成链路
 * （hydrateOperation → buildOperationDigest → buildOpSummaryPrompt → summarizeOperation4B
 *  → parseOpSummary → renderOpSummary），并算出该块的真实 token 收益与门槛判定。
 */
async function runRealLlmSamples(samples) {
  const meterHost = await makeHost({ enabled: false }); // 只取 tokenMeter 做定价对照（插件本身停用）
  const picked = [...samples].sort((a, b) => b.chars - a.chars).slice(0, REAL_LLM_BLOCKS);
  console.log('');
  console.log('══ 真 4B 质量抽样（本机 ollama，' + picked.length + ' 块，与插件同链路）══');
  const rows = [];
  for (const s of picked) {
    const op = (pluginOpIndex.get(s.sessionId) ?? []).find((o) => o.turn === s.turn && o.operationId === s.operationId);
    const target = op ?? s;
    const hydrated = op ? hydrateOperation(s.session, op, { maxResultChars: 6000, maxTotalChars: 24000 }) : target;
    const digest = buildOperationDigest(hydrated, { maxResultChars: 600, maxStepChars: 2400 });
    const prompt = buildOpSummaryPrompt(hydrated, digest, { maxPromptChars: 6000 });
    const t0 = Date.now();
    let raw = null;
    let error = null;
    try {
      raw = await summarizeOperation4B(prompt, { timeoutMs: 30000, numPredict: 400 });
    } catch (e) { error = e instanceof Error ? e.message : String(e); }
    const ms = Date.now() - t0;
    const parsed = raw ? parseOpSummary(raw.text, { loose: false }) : null;
    const rendered = parsed
      ? renderOpSummary(parsed, { turn: s.turn, operationId: s.operationId, source: '4b' }, { maxChars: 420, maxPoints: 4 })
      : null;
    const shadowedChars = hydrated.steps.reduce((m, st) => m + (st.resultChars || 0) + (st.textChars || 0), 0);
    const shadowedTokens = estimateTextTokens(shadowedChars);
    const framedTokens = rendered ? estimateFoldTextTokens(rendered) : 0;
    const saving = rendered ? shadowedTokens - framedTokens : 0;
    // 平台同口径（tokenMeter）：遮蔽侧取折叠前测得的逐节点定价；摘要侧用 estimateMessage
    let meterFramed = null;
    if (rendered && meterHost) {
      try { meterFramed = meterHost.tokenMeter.estimateMessage(buildSummaryMessage(rendered)); } catch { meterFramed = null; }
    }
    const meterSaving = (s.meterShadowed !== null && Number.isFinite(meterFramed)) ? s.meterShadowed - meterFramed : null;
    rows.push({
      block: 'turn ' + s.turn + ' · op ' + s.operationId,
      tools: s.toolLine || '-',
      steps: s.steps,
      rawChars: shadowedChars,
      digestChars: digest.text.length,
      promptChars: prompt.length,
      ms,
      jsonOk: Boolean(parsed),
      truncated: raw?.truncated === true,
      summaryChars: rendered ? rendered.length : 0,
      shadowedTokens,
      framedTokens,
      saving,
      gatePass: saving >= 64,
      meterShadowed: s.meterShadowed,
      meterFramed,
      meterSaving,
      meterGatePass: meterSaving === null ? null : meterSaving >= 64,
      summary: rendered,
      error,
    });
  }
  for (const r of rows) {
    console.log('');
    console.log('▸ ' + r.block + ' | 工具 ' + r.tools + ' | step ' + r.steps);
    console.log('  原文 ' + r.rawChars + ' 字符 → 摘要 ' + r.summaryChars + ' 字符'
      + ' | digest ' + r.digestChars + ' | prompt ' + r.promptChars
      + ' | 4B ' + r.ms + 'ms | JSON ' + (r.jsonOk ? 'ok' : 'FAIL') + (r.truncated ? ' | 截断' : ''));
    console.log('  token（启发式）：遮蔽 ' + r.shadowedTokens + ' → 摘要 ' + r.framedTokens
      + '，省 ' + r.saving + '（门槛 64 → ' + (r.gatePass ? '折叠' : '拒绝') + '）');
    if (r.meterSaving !== null) {
      console.log('  token（平台 meter）：遮蔽 ' + r.meterShadowed + ' → 摘要 ' + r.meterFramed
        + '，省 ' + r.meterSaving + '（门槛 64 → ' + (r.meterGatePass ? '折叠' : '拒绝') + '）'
        + (r.meterGatePass === r.gatePass ? ' | 与启发式判定一致' : ' | ⚠ 判定不一致'));
    }
    if (r.error) console.log('  错误：' + r.error);
    if (r.summary) {
      console.log('  摘要：');
      for (const line of r.summary.split('\n')) console.log('    ' + line);
    }
  }
  const ok = rows.filter((r) => r.jsonOk && !r.truncated).length;
  const gate = rows.filter((r) => r.gatePass).length;
  const withMeter = rows.filter((r) => r.meterSaving !== null);
  const agree = withMeter.filter((r) => r.meterGatePass === r.gatePass).length;
  console.log('');
  console.log('真 4B 抽样小结：' + ok + '/' + rows.length + ' 可解析未截断；' + gate + '/' + rows.length + ' 过 64 token 门槛'
    + '；平均耗时 ' + Math.round(rows.reduce((a, r) => a + r.ms, 0) / Math.max(1, rows.length)) + 'ms');
  if (withMeter.length > 0) {
    console.log('定价口径一致性：' + agree + '/' + withMeter.length + ' 与平台 tokenMeter 的折叠判定一致');
  }
}

/** 会话 → 操作块索引（供 4B 抽样回查块元数据） */
const pluginOpIndex = new Map();

/**
 * 找第一处 tool 配对违规（诊断用）：返回 {index, kind} 或 null。
 * kind: 'orphan-call'（有 call 无 result）/ 'unowned-result'（无主 result）/ 'interrupted-by-other'（call 后插了别的消息）
 */
function firstPairingViolation(messages) {
  const callIdsOf = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b && b.type === 'tool-call').map((b) => b.id);
  const resultIdsOf = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b && b.type === 'tool-result').map((b) => b.toolCallId);
  const pending = new Set();
  for (let i = 0; i < messages.length; i += 1) {
    const calls = callIdsOf(messages[i]);
    const results = resultIdsOf(messages[i]);
    if (pending.size > 0) {
      if (calls.length > 0 || results.length === 0) return { index: i, kind: 'interrupted-by-other', pending: [...pending] };
      for (const id of results) {
        if (!pending.has(id)) return { index: i, kind: 'unowned-result', id };
        pending.delete(id);
      }
      continue;
    }
    if (results.length > 0) return { index: i, kind: 'unowned-result', id: results[0] };
    for (const id of calls) pending.add(id);
  }
  return pending.size > 0 ? { index: messages.length - 1, kind: 'orphan-call', pending: [...pending] } : null;
}

main().then(async (res) => {
  if (res && res.qualitySamples && res.qualitySamples.length > 0 && REAL_LLM_BLOCKS > 0) {
    await runRealLlmSamples(res.qualitySamples);
  }
}).catch((error) => {
  console.error('[replay] 异常：' + (error instanceof Error ? error.stack : String(error)));
  process.exitCode = 1;
});
