/**
 * scripts/smoke-load.mjs — 真实 dsh 0.1.7 加载冒烟（不是 mock：真 cordis + 真投影注册表 + 真 Session）。
 *
 * 验证链（这是「适配当前 dsh 版本」的实证）：
 *   1. 插件能在真 cordis 上装配（inject=[sessionProjections] 由真注册表满足）；
 *   2. 投影真的被注册表驱动 → ctx.sessionProjections.stateOf(session, OPS_KEY) 可读；
 *   3. 真 Session 事件（含 0.1.7 必填 stream 字段与扁平 tool/result）驱动出操作块切分；
 *   4. ctx.waterfall('agent/pre-step', ...)（DSH 的派发方式）触发本插件编排；
 *   5. 折叠走 0.1.7 的 surfaceOp {op:'replace', startSeq, endSeq} → deriveMessages 收缩、
 *      配对不变式仍成立、前缀消息引用不变。
 *
 * 用法：
 *   node scripts/smoke-load.mjs              # 默认走 summaryMode='deterministic'（零 LLM，秒级）
 *   node scripts/smoke-load.mjs --real-llm   # 走 summaryMode='llm' 并调本机 ollama 真 4B（验证真实生成链路）
 */
import { createRequire } from 'node:module';
import { Context } from '@deepseek-ai/cordis';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import * as plugin from '../lib/index.js';
import { validateToolPairing } from '../lib/op-fold.js';

const require = createRequire(import.meta.url);
const realLlm = process.argv.includes('--real-llm');
const dshVersion = require('@deepseek-ai/dsh-session/package.json').version;

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? '  [ok] ' : '  [FAIL] ') + name + (detail ? ' — ' + detail : ''));
}

const BIG = 'const PORT = 3000;\n' + ('noise line\n'.repeat(40)) + 'error: missing DATABASE_URL\n';

function buildSession(id) {
  const session = Session.create(SessionId(id));
  const asstContent = [
    { type: 'reasoning', text: 'Let me read the config file' },
    { type: 'tool-call', id: ToolCallId('call-1'), name: 'read', arguments: '{"file_path":"/app/config.js"}' },
  ];
  return { session, asstContent };
}

async function main() {
  console.log('[smoke] ca-op-slim 真实 DSH 加载冒烟');
  console.log('  dsh-session 版本: ' + dshVersion + '（本包 peer 要求 ^0.1.7-rc.2）');
  console.log('  摘要模式: ' + (realLlm ? "llm（真实 ollama）" : "deterministic（零 LLM）"));

  const app = new Context();
  await app.plugin(SessionProjectionRegistry);
  check('会话投影服务挂载', typeof app.sessionProjections?.register === 'function');

  // ── 注入式假 4B（--real-llm 时不给 fetch，走真实 ollama）──
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ response: '{"hdl":"读取应用配置","conclusion":"发现缺少 DATABASE_URL","points":["/app/config.js 定义 PORT=3000"]}', done: true, done_reason: 'stop' }),
    };
  };
  const config = {
    enabled: true,
    opMaxSize: 8,
    summaryEnabled: true,
    // 默认验证 win/桌面端要用的零 LLM 代码摘要路径；--real-llm 才显式切到 4B。
    summaryMode: realLlm ? 'llm' : 'deterministic',
    summaryTimeoutMs: 20000,
    foldEnabled: true,
    foldDryRun: false, // 冒烟要验证落地形态
    // 冒烟验的是「折叠链路能落地」，不是折叠的经济性：夹具只有 1 个闭合块，
    // 默认 foldMinSavingTokens=64 会把 saving=61 的它判 below-threshold 跳过。
    foldMinSavingTokens: 0,
    foldOnlyPastTurns: true,
    ...(realLlm ? {} : { summaryFetch: fakeFetch }),
  };

  await app.plugin(plugin, config);
  check('插件装配（inject 满足，apply 未抛错）', true);

  // ── 真 Session + 手工派发 session/created、session/event（等价于 SessionStore 的驱动）──
  const session = Session.create(SessionId('smoke-' + Date.now()));
  app.emit('session/created', session);
  const append = (type, data, opts) => {
    const evt = session.append(type, data, opts);
    app.emit('session/event', session, evt);
    return evt;
  };

  append('turn/start', { turn: 1 });
  append('user/message', createUserMessage({ content: [{ type: 'text', text: '请检查配置' }], source: { kind: 'user' } }), { surfaceOp: 'append' });
  append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({ content: buildSession('x').asstContent, source: { provider: 'p', model: 'm' } }),
    stream: [], // 0.1.5 必填
  }, { surfaceOp: 'append' });
  append('tool/call', { turn: 1, step: 1, callId: ToolCallId('call-1'), name: 'read', arguments: '{"file_path":"/app/config.js"}' });
  append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [{ type: 'text', text: BIG }], isError: false }),
  }, { surfaceOp: 'append' });
  append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  append('turn/start', { turn: 2 });

  // ── 1) 投影被真注册表驱动 ──
  const state = app.sessionProjections.stateOf(session, plugin.OPS_KEY);
  check('投影注册并被真注册表 fold（stateOf 可读）', Boolean(state));
  check('操作块切分：1 个闭合块', state?.operations?.length === 1 && state.operations[0].closed === true,
    'operations=' + JSON.stringify((state?.operations ?? []).map((o) => [o.key, o.closed, o.steps.length])));
  check('块内工具元数据齐备（callId/结果字符数）',
    state?.operations?.[0]?.steps?.[0]?.callIds?.[0] === 'call-1' && state.operations[0].steps[0].resultChars > 0);

  // ── 2) 用 DSH 的派发方式触发 pre-step（waterfall + next）──
  const dispatchPreStep = async () => app.waterfall('agent/pre-step', {
    agent: { session },
    messages: [],
    turn: 2,
    step: 1,
    signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter' }));

  const msgsBefore = session.deriveMessages();
  const nodesBefore = [...session.surface.nodes];

  await dispatchPreStep();
  const run1 = plugin.getLastRun(String(session.id));
  const summaryOk = realLlm ? run1?.summary?.enqueued === 1 : run1?.summary?.generatedDet === 1 && run1?.summary?.enqueued === 0;
  check(realLlm ? 'pre-step 编排被触发（4B 入队）' : 'pre-step 编排被触发（确定性摘要当场生成）', summaryOk, JSON.stringify(run1?.summary));

  // ── 3) 等 4B 结算（有界轮询，不 sleep 碰运气）──
  const deadline = Date.now() + (realLlm ? 60000 : 5000);
  while (Date.now() < deadline) {
    const s = plugin.getSummaries(String(session.id))[0];
    if (s && s.status !== 'pending') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const summaryEntry = plugin.getSummaries(String(session.id))[0];
  check('块摘要就绪（status=done）', summaryEntry?.status === 'done', 'source=' + summaryEntry?.summary?.source + ' reason=' + summaryEntry?.reason);
  check('摘要文本非空且含结论', typeof summaryEntry?.summary?.rendered === 'string' && summaryEntry.summary.rendered.length > 0,
    JSON.stringify(summaryEntry?.summary?.rendered ?? '').slice(0, 160));
  if (realLlm) {
    check('注入的 4B 被真实调用（含 num_predict/temperature）', calls.length === 1 && calls[0].body.options.num_predict > 0);
  } else {
    check('确定性模式零 4B（未发任何 HTTP）', calls.length === 0);
  }

  // ── 4) 折叠落地（surface replace）──
  // 确定性模式在同一个 pre-step 内生成并折叠；llm 模式需再派发一次消费已就绪摘要。
  if (realLlm) await dispatchPreStep();
  const runFold = plugin.getLastRun(String(session.id));
  const msgsAfter = session.deriveMessages();
  const nodesAfter = [...session.surface.nodes];
  check('折叠落地（applied=1, dryRun=false）', runFold?.fold?.applied === 1 && runFold.fold.dryRun === false, JSON.stringify({ fold: runFold?.fold, planned: runFold?.planned, skipped: runFold?.skipped }));
  check('surface 收缩：' + nodesBefore.length + ' → ' + nodesAfter.length, nodesAfter.length < nodesBefore.length);
  check('deriveMessages 收缩：' + msgsBefore.length + ' → ' + msgsAfter.length, msgsAfter.length < msgsBefore.length);
  check('被遮蔽 seq 已不在 surface', state.operations[0].steps[0].resultSeqs.every((s) => !nodesAfter.includes(s)));
  check('派生消息含块摘要', msgsAfter.some((m) => JSON.stringify(m).includes('操作块摘要')));
  check('配对不变式仍成立（validateToolPairing）', validateToolPairing(msgsAfter) === true);
  check('前缀消息引用不变（护 prompt 缓存）', msgsAfter[0] === msgsBefore[0]);

  // ── 5) 幂等：再跑一次 pre-step 不再折叠 ──
  await dispatchPreStep();
  const run3 = plugin.getLastRun(String(session.id));
  check('幂等：二次 pre-step 无新折叠', run3?.fold === null, 'planned=' + run3?.planned);

  const failed = checks.filter((c) => !c.ok);
  console.log('');
  console.log('[smoke] ' + (checks.length - failed.length) + '/' + checks.length + ' 项通过');
  if (failed.length > 0) {
    console.log('[smoke] 失败项：' + failed.map((f) => f.name).join('；'));
    process.exitCode = 1;
  }
  await app.stop?.();
}

main().catch((error) => {
  console.error('[smoke] 异常：' + (error instanceof Error ? error.stack : String(error)));
  process.exitCode = 1;
});
