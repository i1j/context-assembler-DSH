#!/usr/bin/env node
/**
 * scripts/audit-reality-refine.mjs — 离线 **Fct → reality 精炼（DECIDE/MERGE）** 实验台。
 *
 * 目标（HANDOFF-2026-10-01 §5-A）：
 *   ① 把 reality 段从「每簇一次 4B 综合」升级为 DECIDE/MERGE 流程（embedding 预筛 → 承接判定 →
 *      逐字段 MERGE → 守卫/抢救），先离线验，再谈生产路径；
 *   ② 用 reality 的**下游事件**给 phase 切割评估提供参照：
 *        - **merge（M，确认虚警）**：同一 turn 内相邻相被 reality 合回同一条工作线（非 prompt 依赖）；
 *        - **split（S，漏切候选）**：某相结论横跨 ≥2 条已存在 reality（相内混族）。
 *   ③ 与 phase-refine 的**代码级过切候选**对照，量出候选的 precision / recall。
 *
 * 只读：不改库、不改会话日志。只发本地 4B（ollama）或 Flash 请求；--mock 全程零 LLM。
 *
 * 用法：
 *   node scripts/audit-reality-refine.mjs --mock --sessions 1 --turns 2
 *   node scripts/audit-reality-refine.mjs --root <archive> --sessions 3 --turns 2 --min-ops 8 \
 *     --fct-source llm --decide code --out ca_cache/phase-ledger/reality-2026-10-01.jsonl
 *   node scripts/audit-reality-refine.mjs --root <archive> --session-ids a,b,c --order time ...  # 扩样本用时间序
 *   node scripts/audit-reality-refine.mjs --replay ca_cache/phase-ledger/reality-2026-10-01.jsonl
 *
 * embedding 缓存（--embed-cache，默认关；2026-10-03 增，只增不改默认行为）：
 *   本地 embedding 端点非确定（同输入两次向量不同）→ 同参两跑会漂移。传 --embed-cache <path> 后，
 *   向量按 sha256(model + NUL + text) 冻结到磁盘：命中复用、未命中写入（每批落盘）；从而**离线复现逐位一致**。
 *   ⚠️ 只冻结离线测量，不修端点本身；生产若也要确定性需另议。不传该参数 = 旧行为（不读不写缓存）。
 *
 * DECIDE 档（--decide，默认 code = 旧行为；**只增不改**）：
 *   code          双闸门 codeDecide(sim≥--decide-min-sim ∧ shared≥--decide-min-shared)。
 *   cluster       单源最近邻：decideAssignment(sim≥--threshold，默认 0.62；shared 不限)。
 *   llm           4B/Flash 逐候选承接判定（可 --decide-votes K 多数）。
 *   det2 (**新增**) **det2 等价**口径：三条确定性规则 {code70: sim≥0.70∧shared≥2, cluster: sim≥0.62,
 *                 code55: sim≥0.55∧shared≥1}（= lib/refine-fallback.js::REFINE_VOTE_RULES）对**同一候选**各投一票，
 *                 ≥--det2-min-sources（默认 2）票才承接。不传 det2 时旧档行为逐字不变。
 *
 * MERGE 档（--merge，默认 code = 旧行为）：
 *   --merge llm           承接后先让 LLM **综合**合并后的 reality 字段（可合并同义/删减 → 缩水才会发生），
 *                         再走 guardRealityUpdate({sections:['key_facts']})；拒绝则 salvageReality 兜底。
 *                         守卫结果写进账本：kind='guard' 行（approved/reason/failedSections/salvaged/capped/
 *                         llmRawHead）+ fct 行 merge 字段 + audit 行 guardApproved/guardRejected 计数。
 *                         汇总口径按来源分列（VERIFY-2026-10-02 L3）：
 *                         「LLM 有效 N（通过 x / 拒绝 y）；确定性回退 z；salvage a 次 / b 条」。
 *   --merge-provider ollama|flash   LLM 综合的 provider（默认 ollama，本地 qwen3-4b-instruct:32k）。
 *   --max-merge-checks N             LLM 综合调用上限（防御 OOM；默认不限）。触顶后转确定性并在汇总行
 *                                    单列「触顶转确定性 N」，不静默（VERIFY L5）。
 *   取值校验发生在 --mock 覆盖**之前**：--mock 下非法 --merge/--merge-provider 同样 exit 2（VERIFY L4）。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';
import { sessionFormatCatalog, historicalSessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog';
import { applyOpsState, closedToolOperations, createOpsState, hydrateOperation } from '../lib/op-view.js';
import { buildFct } from '../lib/summary-layers.js';
import { causalPhaseBoundaries } from '../lib/phase-boundary.js';
import { groupsFromBoundaries, groupTokens } from '../lib/op-grouping.js';
import { estimateTextTokens } from '../lib/token-estimate.js';
import { FCT_SYSTEM, buildFctPrompt, buildFctCorrectionPrompt, parseFct } from '../lib/fct-build.js';
import { aggregateAudits, buildAuditRow, codeMergeCandidates } from '../lib/phase-refine.js';
import {
  REALITY_MERGE_SYSTEM, REALITY_REFINE_DEFAULTS, adjacentAnchorSims, anchorBridge, assignFactsToRealities,
  buildRealityDecidePrompt, buildRealityMergePrompt, codeDecide, majorityVerdict,
  decideAssignment, deriveRealityReference, fctAnchorTexts, mergeFctIntoReality, mergeFctIntoRealityLLM, parseRealityDecide,
  parseRealityMerge, pickLowestSimilarityGaps, prefilterCandidates, realityAnchorTexts, realityAssignmentStats,
  realityFromFct, salvageReality, guardRealityUpdate,
} from '../lib/reality-refine.js';

const NL = String.fromCharCode(10);
const SESSIONS_ROOT = '/home/i1j/.dsh/sessions/--home-i1j-dsh-workspace-ca-v7--';
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const args = process.argv.slice(2);
const argOf = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
const has = (f) => args.includes(f);
/** 非空字符串条目（守卫/salvage 计数用；与 lib 内 nonEmpty 同口径）。 */
const nonEmptyList = (items) => (Array.isArray(items) ? items.map((x) => String(x)).filter((s) => s.trim() !== '') : []);

const ROOT_DIR = argOf('--root', SESSIONS_ROOT);
const ONLY_IDS = argOf('--session-ids', '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_SESSIONS = Number(argOf('--sessions', '1'));
const MAX_TURNS = Number(argOf('--turns', '2'));
const MIN_OPS = Number(argOf('--min-ops', '4'));
const ENTRY = Number(argOf('--entry', '0.25'));
const LAG = Number(argOf('--lag', '1'));
const OFFSET = Number(argOf('--offset', '0'));
/** 会话流入顺序：time=文件 mtime 升序（生产时间序，扩样本默认）；mtime=旧口径（mtime 降序，复现 10-01 账本用）。 */
const ORDER = argOf('--order', 'time');

const MOCK = has('--mock');
const AS_JSON = has('--json');
const QUIET = has('--quiet');
const OUT = argOf('--out', '');
const REPLAY = argOf('--replay', '');
const FCT_CACHE_PATH = argOf('--fct-cache', '');
const FCT_SOURCE = MOCK ? 'code' : argOf('--fct-source', 'llm');
const DECIDE = MOCK ? 'code' : argOf('--decide', 'code');
/** Fct 与 DECIDE 的 provider 分开：链路里 Fct 走本地 4B，DECIDE 可换 Flash 实测。 */
const FCT_PROVIDER = argOf('--fct-provider', argOf('--provider', 'ollama'));
const DECIDE_PROVIDER = argOf('--decide-provider', argOf('--provider', 'ollama'));
const MODEL = argOf('--model', 'qwen3-4b-instruct:32k');
const URL = argOf('--url', 'http://127.0.0.1:11435');
const EMBED_MODE = MOCK ? 'mock' : argOf('--embed', 'api');
const EMBED_URL = argOf('--embed-url', 'http://127.0.0.1:11435/api/embed');
const EMBED_MODEL = argOf('--embed-model', 'qwen3-embedding:0.6b');
/** embedding 磁盘缓存（**默认关**）：`--embed-cache <path>` 时按 sha256(model + NUL + text) 冻结向量——
 *  命中复用、未命中写入。用途：本地 embedding 端点**非确定**（同输入两次请求向量不同），缓存让**离线复现**逐位一致。
 *  ⚠️ 只冻结离线测量，不修端点本身；不传该参数时行为与旧版完全一致（不读不写缓存）。 */
const EMBED_CACHE_PATH = argOf('--embed-cache', '');
const FLASH_URL = argOf('--flash-url', 'https://api.deepseek.com');
const FLASH_MODEL = argOf('--flash-model', 'deepseek-flash');
/** flip 检验：同一对 (Fct, reality) 用 neutral 与 lean 两种框架各判一次，比较最终归属是否一致。 */
const DECIDE_FLIP = !MOCK && has('--flip');
const LLM_TIMEOUT = Number(argOf('--llm-timeout', '60000'));

const TOP_K = Number(argOf('--top-k', String(REALITY_REFINE_DEFAULTS.topK)));
const PREFILTER_MIN_SIM = Number(argOf('--prefilter-min-sim', String(REALITY_REFINE_DEFAULTS.prefilterMinSim)));
const DECIDE_MIN_SIM = Number(argOf('--decide-min-sim', String(REALITY_REFINE_DEFAULTS.decideMinSim)));
const DECIDE_MIN_SHARED = Number(argOf('--decide-min-shared', String(REALITY_REFINE_DEFAULTS.decideMinShared)));
const CLUSTER_THRESHOLD = Number(argOf('--threshold', '0.62'));
/** `--decide det2`：**det2 等价**口径（三条确定性规则同一候选 ≥N 票才承接）。
 *  规则口径 = `lib/refine-fallback.js::REFINE_VOTE_RULES`（docs/REALITY-MAINLINE-2026-10-02.md §5.3）：
 *  {code70: sim≥0.70 ∧ shared≥2, cluster: sim≥0.62, code55: sim≥0.55 ∧ shared≥1}。
 *  **只增不改默认**：不传 `--decide det2` 时本段完全不参与（旧档行为逐字不变）。 */
const DET2_RULES = [
  { id: 'code70', kind: 'code', minSim: 0.70, minShared: 2 },
  { id: 'cluster', kind: 'cluster', minSim: 0.62, minShared: 0 },
  { id: 'code55', kind: 'code', minSim: 0.55, minShared: 1 },
];
/** det2 承接所需票数（refineMinSources 默认 2，与 REFINE_VOTE_RULES 的采纳口径一致）。 */
const DET2_MIN_SOURCES = Math.max(1, Math.trunc(Number(argOf('--det2-min-sources', '2')) || 2));
const MAX_DECIDE_CHECKS = Number(argOf('--max-decide-checks', '999999'));
/** 相内混族检测只在最近 N 条 reality 里找匹配（0=旧口径，全部）；修长流下 S 爆炸。 */
const MIXED_WINDOW = Number(argOf('--mixed-window', '0'));
/** LLM DECIDE 每个候选重复 K 次取多数（K=1 旧行为）；降跨运行方差（era B 实测同 prompt 重跑 flash J=0.79 / 4B J=0.47）。 */
const DECIDE_VOTES = Math.max(1, Math.trunc(Number(argOf('--decide-votes', '1')) || 1));
/** 有 --flip 时，neutral 与 lean 判定不一致就不承接（宁分不并）。 */
const DECIDE_AGREE_ONLY = !MOCK && has('--decide-agree-only');
/** 断点续跑状态文件：每轮保存 realities/向量/已完成 turn；被杀后重跑自动跳过已完成轮次。 */
const STATE_PATH = argOf('--state', '');
/** MERGE 档：code = 确定性并集+截断（默认，与旧账本一致）；llm = LLM 综合合并（可缩水/删减）。 */
const MERGE_MODE_ARG = argOf('--merge', 'code');
/** LLM 综合 MERGE 的 provider：ollama（本地 4B）/ flash（云端）。 */
const MERGE_PROVIDER_ARG = argOf('--merge-provider', argOf('--provider', 'ollama'));
// 取值校验必须在 MOCK 覆盖**之前**（VERIFY-2026-10-02 L4：--mock 先强制 code 会让 --mock --merge foo 静默降级）。
if (!['code', 'llm'].includes(MERGE_MODE_ARG)) { console.error('--merge 只支持 code|llm，收到：' + MERGE_MODE_ARG); process.exit(2); }
if (!['ollama', 'flash'].includes(MERGE_PROVIDER_ARG)) { console.error('--merge-provider 只支持 ollama|flash，收到：' + MERGE_PROVIDER_ARG); process.exit(2); }
const MERGE_MODE = MOCK ? 'code' : MERGE_MODE_ARG;
const MERGE_PROVIDER = MERGE_PROVIDER_ARG;
if (MOCK && has('--merge') && MERGE_MODE_ARG !== 'code') console.log('[mock] --merge=' + MERGE_MODE_ARG + ' 被忽略：--mock 强制确定性 code 档（参数已校验通过）');
/** LLM 综合调用次数上限（防御 OOM / 长跑；默认不设限）。 */
const MAX_MERGE_CHECKS = Number(argOf('--max-merge-checks', '999999'));
const MERGE_MAX_TOKENS = Number(argOf('--merge-max-tokens', '700'));

// ────────────────────────── 会话读取（与其它离线脚本同口径） ──────────────────────────
function decodeRows(path) {
  const buf = readFileSync(path);
  const offs = []; let i = buf.indexOf(ZSTD_MAGIC, 0);
  while (i !== -1) { offs.push(i); i = buf.indexOf(ZSTD_MAGIC, i + 1); }
  let text = '';
  for (let k = 0; k < offs.length; k += 1) {
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length;
    try { text += zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8'); } catch { /* 撕裂末帧 */ }
  }
  return text.split(NL).filter((l) => l.trim() !== '')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function restore(rows) {
  const attempts = [
    [sessionFormatCatalog, { validation: 'current' }],
    [historicalSessionFormatCatalog, { validation: 'current' }],
    [historicalSessionFormatCatalog, {}],
  ];
  let lastErr = null;
  for (const [catalog, options] of attempts) {
    try {
      const r = catalog.createRestore(rows[0], options);
      for (let k = 1; k < rows.length; k += 1) r.decodeRow(rows[k]);
      return r.finish();
    } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error('restore 失败');
}
function sessionFiles() {
  const out = [];
  for (const d of readdirSync(ROOT_DIR)) {
    if (d.startsWith('.')) continue;
    if (ONLY_IDS.length > 0) {
      const bare = d.replace(/^session-/, '');
      if (!ONLY_IDS.some((x) => x === d || x === bare || x.replace(/^session-/, '') === bare)) continue;
    }
    const p = join(ROOT_DIR, d);
    let fs = []; try { fs = readdirSync(p); } catch { continue; }
    for (const f of fs) if (f.endsWith('.zstd')) out.push(join(p, f));
  }
  const stamped = out.map((p) => ({ p, t: statSync(p).mtimeMs }));
  stamped.sort((a, b) => (ORDER === 'mtime' ? b.t - a.t : a.t - b.t));
  return stamped.map((x) => x.p);
}

// ────────────────────────── LLM / embedding ──────────────────────────
async function llmOllama(system, user, { maxTokens = 900 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, LLM_TIMEOUT));
  try {
    const res = await fetch(URL + '/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal,
      body: JSON.stringify({ model: MODEL, stream: false, format: 'json',
        options: { temperature: 0.2, num_predict: maxTokens, num_ctx: 32768 },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    });
    const j = await res.json();
    return { text: j?.message?.content ?? '', tokens: j?.eval_count ?? 0 };
  } finally { clearTimeout(timer); }
}
function loadFlashKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  for (const p of [join(homedir(), '.dsh/.env-web'), join(homedir(), '.dsh/.credentials.yaml')]) {
    try {
      const m = readFileSync(p, 'utf8').match(/DEEPSEEK_API_KEY\s*[:=]\s*(\S+)/);
      if (m && m[1]) return m[1];
    } catch { /* 下一个来源 */ }
  }
  return '';
}
async function llmFlash(system, user, { maxTokens = 320 } = {}) {
  const apiKey = loadFlashKey();
  if (!apiKey) throw new Error('未找到 DEEPSEEK_API_KEY');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, LLM_TIMEOUT));
  try {
    const res = await fetch(FLASH_URL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: FLASH_MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        response_format: { type: 'json_object' }, thinking: { type: 'disabled' }, temperature: 0.1, max_tokens: maxTokens }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
    const j = await res.json();
    const u = j?.usage || {};
    return { text: j?.choices?.[0]?.message?.content ?? '', tokens: (u.prompt_tokens || 0) + (u.completion_tokens || 0) };
  } finally { clearTimeout(timer); }
}
async function callLlm(provider, system, user, opts) {
  return provider === 'flash' ? llmFlash(system, user, opts) : llmOllama(system, user, opts);
}

/** 确定性 mock embedding（字符 3-gram 哈希，L2 归一化）——无网络、可复跑。 */
function mockEmbed(text) {
  const dim = 128;
  const v = new Array(dim).fill(0);
  const s = String(text ?? '').toLowerCase();
  for (let i = 0; i + 2 < s.length; i += 1) {
    const g = s.slice(i, i + 3);
    let h = 2166136261;
    for (let k = 0; k < g.length; k += 1) { h ^= g.charCodeAt(k); h = Math.imul(h, 16777619); }
    v[(h >>> 0) % dim] += 1;
  }
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}
const embedKey = (text) => createHash('sha256').update(EMBED_MODEL + String.fromCharCode(0) + String(text)).digest('hex');
function loadEmbedCache() {
  if (!EMBED_CACHE_PATH) return null;
  try {
    const j = JSON.parse(readFileSync(EMBED_CACHE_PATH, 'utf8'));
    if (j && typeof j === 'object' && j.vectors && typeof j.vectors === 'object') {
      if (!j.model) j.model = EMBED_MODEL;
      return j;
    }
  } catch { /* 首次运行 / 文件损坏 → 新建 */ }
  return { model: EMBED_MODEL, vectors: {} };
}
function saveEmbedCache() {
  if (!EMBED_CACHE_PATH || !embedCache) return;
  try { mkdirSync(dirname(EMBED_CACHE_PATH), { recursive: true }); writeFileSync(EMBED_CACHE_PATH, JSON.stringify(embedCache)); } catch { /* 缓存失败不影响实验 */ }
}
let embedCache = loadEmbedCache();
let embedCacheHits = 0; let embedCacheMisses = 0;
/** 原路径：真正打 embedding 端点（默认行为不变）。 */
async function embedFetch(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 32) {
    const chunk = texts.slice(i, i + 32);
    let ok = false;
    for (let a = 0; a < 3 && !ok; a += 1) {
      try {
        const resp = await fetch(EMBED_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: EMBED_MODEL, input: chunk }) });
        if (!resp.ok) throw new Error('embed ' + resp.status);
        const data = await resp.json();
        const embs = Array.isArray(data.embeddings) ? data.embeddings : null;
        if (!embs || embs.length !== chunk.length) throw new Error('embed 数量不符');
        out.push(...embs); ok = true;
      } catch { await new Promise((r) => setTimeout(r, 1500)); }
    }
    if (!ok) throw new Error('embedding 失败：' + chunk.length + ' 条未能取得向量');
  }
  return out;
}
async function embedAll(texts) {
  if (EMBED_MODE === 'mock') return texts.map(mockEmbed);
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t));
  if (!embedCache) return embedFetch(list);           // ── 默认路径：与旧版逐字相同 ──
  const out = new Array(list.length);
  const missIdx = [];
  for (let i = 0; i < list.length; i += 1) {
    const hit = embedCache.vectors[embedKey(list[i])];
    if (Array.isArray(hit)) out[i] = hit; else missIdx.push(i);
  }
  embedCacheHits += list.length - missIdx.length;
  if (missIdx.length > 0) {
    const fresh = await embedFetch(missIdx.map((i) => list[i]));
    embedCacheMisses += missIdx.length;
    missIdx.forEach((idx, k) => { out[idx] = fresh[k]; embedCache.vectors[embedKey(list[idx])] = fresh[k]; });
    saveEmbedCache();
  }
  return out;
}
function emaVec(oldVec, oldCount, newVec) {
  if (!oldVec || oldVec.length !== (newVec || []).length) return newVec;
  const n = Math.max(0, Number(oldCount) || 0);
  const w = n / (n + 1);
  const v = oldVec.map((x, i) => x * w + newVec[i] * (1 - w));
  let s = 0; for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return v.map((x) => x / s);
}

/** Fct 构建（llm：本地 4B / Flash；code：确定性兜底）。带可选磁盘缓存。 */
function loadFctCache() {
  if (!FCT_CACHE_PATH) return {};
  try { return JSON.parse(readFileSync(FCT_CACHE_PATH, 'utf8')); } catch { return {}; }
}
function saveFctCache(cache) {
  if (!FCT_CACHE_PATH) return;
  try { mkdirSync(dirname(FCT_CACHE_PATH), { recursive: true }); writeFileSync(FCT_CACHE_PATH, JSON.stringify(cache, null, 1)); } catch { /* 缓存失败不影响实验 */ }
}
async function fctViaLlm(elmText, firstOp, lastOp, cacheKey, cache) {
  if (cache && cache[cacheKey] && cache[cacheKey].fct) return cache[cacheKey];
  const prompt = buildFctPrompt(elmText);
  let parsed = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt += 1) {
    try {
      const r = await callLlm(FCT_PROVIDER, FCT_SYSTEM, prompt, { maxTokens: 900 });
      const p = parseFct(r.text, { elmText, firstOp, lastOp });
      if (p.fct) parsed = p;
    } catch { /* 重试一次 */ }
  }
  if (!parsed) return null;
  if (parsed.violations.length > 0) {
    try {
      const r2 = await callLlm(FCT_PROVIDER, FCT_SYSTEM, buildFctCorrectionPrompt(elmText, parsed.violations), { maxTokens: 900 });
      const p2 = parseFct(r2.text, { elmText, firstOp, lastOp });
      if (p2.fct && p2.violations.length <= parsed.violations.length) parsed = p2;
    } catch { /* 保留原结果 */ }
  }
  if (cache) { cache[cacheKey] = parsed; saveFctCache(cache); }
  return parsed;
}
function fctViaCode(slice, elmText) {
  const hdl = parseFct(JSON.stringify({ hdl: '', conclusion: [] }), { elmText, firstOp: slice[0].operationId, lastOp: slice[slice.length - 1].operationId }).fct.hdl;
  return { fct: { hdl, conclusion: slice.map((m) => String(m.text).slice(0, 240)), status: 'completed' }, issue: 'code', fallback: true, violations: [] };
}

// ────────────────────────── replay ──────────────────────────
function printReplay(path) {
  const records = readFileSync(path, 'utf8').split(NL).filter((l) => l.trim() !== '')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const rows = records.filter((r) => r.kind === 'audit');
  const events = records.filter((r) => r.kind === 'event');
  const guardRows = records.filter((r) => r.kind === 'guard');
  printSummary(rows, events, path, guardRows);
  if (AS_JSON) console.log(JSON.stringify({ rows, events, guardRows }, null, 1));
}
/** 守卫分支统计（--merge llm 的账本里才有 kind='guard' 行；code 档为空 → 不打印）。
 *  VERIFY-2026-10-02 L3：**按来源分列**——LLM 有效（source='llm'）与确定性回退（code-fallback / 触顶 capped）
 *  不能混进同一个「通过」分母；对外引用只看 LLM 有效那一档的拒绝率。 */
function guardSummary(guardRows) {
  const list = Array.isArray(guardRows) ? guardRows.filter(Boolean) : [];
  const llm = list.filter((g) => g.source === 'llm');
  const fallback = list.filter((g) => g.source !== 'llm' && g.capped !== true);
  const capped = list.filter((g) => g.capped === true);
  const reasons = {};
  for (const g of llm) { if (g.approved === false) { const k = g.reason || 'unknown'; reasons[k] = (reasons[k] || 0) + 1; } }
  const rejected = list.filter((g) => g.approved === false);
  const reasonText = Object.entries(reasons).map(([k, v]) => k + '=' + v).join(' / ') || '-';
  const fallbackRejected = fallback.filter((g) => g.approved === false).length;
  const cappedRejected = capped.filter((g) => g.approved === false).length;
  return { total: list.length,
    llmEffective: llm.length, llmApproved: llm.filter((g) => g.approved !== false).length, llmRejected: llm.length - llm.filter((g) => g.approved !== false).length,
    fallback: fallback.length, fallbackRejected, capped: capped.length, cappedRejected,
    rejected: rejected.length, reasons, reasonText,
    salvagedRuns: rejected.length, salvagedItems: list.reduce((a, g) => a + (Number(g.salvaged) || 0), 0) };
}
/** 统一格式的守卫口径行（live 汇总与 replay 共用；双分母，避免把确定性回退算进「通过」）。 */
function mergeGuardLine(g) {
  const parts = ['MERGE 守卫（LLM 综合）：LLM 有效 ' + g.llmEffective + '（通过 ' + g.llmApproved + ' / 拒绝 ' + g.llmRejected
    + (g.llmRejected > 0 ? '：' + g.reasonText : '') + '）'];
  let tail = '确定性回退 ' + g.fallback + (g.fallbackRejected > 0 ? '（其中拒绝 ' + g.fallbackRejected + '）' : '');
  if (g.capped > 0) tail += '；触顶转确定性 ' + g.capped + (g.cappedRejected > 0 ? '（其中拒绝 ' + g.cappedRejected + '）' : '');
  parts.push(tail);
  parts.push('salvage ' + g.salvagedRuns + ' 次 / ' + g.salvagedItems + ' 条');
  return parts.join('；');
}
function printSummary(rows, events, replayPath, guardRows = []) {
  const agg = aggregateAudits(rows);
  const mConfirmed = rows.reduce((a, r) => a + (Number(r.mConfirmed) || 0), 0);
  const mStable = rows.reduce((a, r) => a + (Number(r.mStable) || 0), 0);
  const mCandidate = rows.reduce((a, r) => a + (Number(r.mCandidate) || 0), 0);
  const sCandidate = rows.reduce((a, r) => a + (Number(r.s) || 0), 0);
  const c0 = rows.reduce((a, r) => a + (Number(r.c0) || 0), 0);
  /** stable 为 true/false 才说明跑过 --flip；null=未测（无 --flip），不能算“flip 稳定”。 */
  const hasFlip = Array.isArray(events) && events.some((e) => e && e.type === 'merge' && (e.stable === true || e.stable === false));
  console.log('');
  console.log('=== reality-refine 汇总' + (replayPath ? '（replay: ' + replayPath + '）' : '') + ' ===');
  console.log('turns=' + rows.length + '  ops=' + agg.totals.ops + '  nGap=' + agg.totals.nGap + '  C0=' + c0);
  console.log('★ 下游合回（M，确认虚警）= ' + mConfirmed
    + (hasFlip ? '（其中 flip 稳定 ' + mStable + '）' : '（未跑 --flip，稳定列不适用）')
    + '   相内混族（S，漏切候选）= ' + sCandidate);
  console.log('代码级过切候选 = ' + mCandidate + '  candidateRate=' + (c0 ? (mCandidate / c0).toFixed(3) : '-'));
  {
    const g = guardSummary(guardRows);
    if (g.total > 0) console.log(mergeGuardLine(g));
  }  console.log('宏平均: P_D=' + agg.macro.pD.toFixed(3) + '  P_FA=' + agg.macro.pFa.toFixed(3)
    + '  MCC=' + agg.macro.mcc.toFixed(3) + '  U=' + agg.macro.uncertainty.toFixed(3)
    + '  I=' + agg.macro.info.toFixed(4) + 'bit');
  console.log('微平均: P_D=' + agg.micro.pD.toFixed(3) + '  P_FA=' + agg.micro.pFa.toFixed(3)
    + '  MCC=' + agg.micro.mcc.toFixed(3) + '  U=' + agg.micro.uncertainty.toFixed(3)
    + '  I=' + agg.micro.info.toFixed(4) + 'bit');
  const informative = rows.filter((r) => (Number(r.s) || 0) + (Number(r.mConfirmed) || 0) > 0).length;
  console.log('有修正的轮 = ' + informative + '/' + rows.length + (informative === 0 ? '  （仅一致：零修正 ≠ 全对）' : ''));
  for (const r of rows) {
    console.log('  · ' + String(r.session).slice(0, 16) + ' turn ' + r.turn + '  ops=' + r.ops
      + '  C0=' + r.c0 + ' M=' + r.m + ' S=' + r.s
      + '  候选=' + (r.mCandidate || 0) + '  精/召=' + (r.candPrecision === null || r.candPrecision === undefined ? '-' : Number(r.candPrecision).toFixed(2))
      + '/' + (r.candRecall === null || r.candRecall === undefined ? '-' : Number(r.candRecall).toFixed(2))
      + '  status=' + r.status);
  }
}

// ────────────────────────── 主流程 ──────────────────────────
const fctCache = loadFctCache();
const realities = [];
const realityVecs = [];
const realityCounts = [];
const records = [];
const allAuditRows = [];
const allEvents = [];
const allFctRows = [];
/** kind='guard' 行：--merge llm 档每次承接合并的守卫结果（approved/reason/failedSections/salvaged）。 */
const allGuardRows = [];
const turnMeta = [];
let decideCalls = 0;
let fctFails = 0;
/** DECIDE 诊断：候选规模与相似度/锚点分布——用于识别「全并/全分」退化。 */
const decideStats = { candidates: 0, simPass: 0, bridgePass: 0, assigned: 0, created: 0, simSum: 0, sharedSum: 0, n: 0,
  flipRun: 0, flipDiff: 0, flipChecks: 0, votes: 0, ruleVotes: {} };
/** MERGE 诊断：LLM 综合调用/解析失败/守卫分支/salvage——回答「守卫全路径是否真的被触发」。
 *  口径（VERIFY-2026-10-02 L3）：守卫裁决**按来源分列**——LLM 有效（source='llm'）与确定性回退
 *  （LLM 无效/异常 → code-fallback，或 --max-merge-checks 触顶 → capped）不可混在一个分母里。 */
const mergeStats = { mode: MERGE_MODE, provider: MERGE_PROVIDER, llmCalls: 0, llmOk: 0, llmInvalid: 0, llmError: 0,
  fallback: 0, capped: 0, approved: 0, rejected: 0,
  llmApproved: 0, llmRejected: 0, fallbackApproved: 0, fallbackRejected: 0, cappedApproved: 0, cappedRejected: 0,
  reasons: {}, llmReasons: {}, salvageRuns: 0, salvagedItems: 0 };

if (REPLAY) { printReplay(REPLAY); process.exit(0); }

let flushed = { audit: 0, event: 0, fct: 0, guard: 0 };
const doneTurns = new Set();
let resumeState = null;
if (STATE_PATH) { try { resumeState = JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { resumeState = null; } }
if (OUT && !resumeState) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, ''); }
if (resumeState) {
  if (Array.isArray(resumeState.realities)) realities.push(...resumeState.realities);
  if (Array.isArray(resumeState.realityVecs)) realityVecs.push(...resumeState.realityVecs);
  if (Array.isArray(resumeState.realityCounts)) realityCounts.push(...resumeState.realityCounts);
  if (Array.isArray(resumeState.records)) records.push(...resumeState.records);
  for (const k of (Array.isArray(resumeState.doneTurns) ? resumeState.doneTurns : [])) doneTurns.add(k);
  decideCalls = Number(resumeState.decideCalls) || 0;
  fctFails = Number(resumeState.fctFails) || 0;
  if (resumeState.decideStats) Object.assign(decideStats, resumeState.decideStats);
  if (resumeState.mergeStats) Object.assign(mergeStats, resumeState.mergeStats);
  if (OUT && existsSync(OUT)) {
    for (const line of readFileSync(OUT, 'utf8').split(NL)) {
      if (line.trim() === '') continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (!r) continue;
      if (r.kind === 'audit') allAuditRows.push(r);
      else if (r.kind === 'event') allEvents.push(r);
      else if (r.kind === 'fct') allFctRows.push(r);
      else if (r.kind === 'guard') allGuardRows.push(r);
    }
    flushed = { audit: allAuditRows.length, event: allEvents.length, fct: allFctRows.length, guard: allGuardRows.length };
  }
  if (!QUIET) console.log('[resume] realities=' + realities.length + ' doneTurns=' + doneTurns.size
    + ' ledgerRows=' + (allAuditRows.length + allEvents.length + allFctRows.length + allGuardRows.length));
}

/** 断点续跑状态：每轮落盘（realities/向量/已完成 turn/统计）。写失败不影响实验。 */
function saveState() {
  if (!STATE_PATH) return;
  try {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify({ v: 1, ids: ONLY_IDS.join(','), doneTurns: [...doneTurns],
      realities, realityVecs, realityCounts, records, decideCalls, fctFails, decideStats, mergeStats }));
  } catch { /* ignore */ }
}

/** 逐轮增量落账：长跑（扩样本）中断时已完成的轮次不丢；Fct 另有磁盘缓存。 */
function flushLedger() {
  if (!OUT) return;
  const lines = [
    ...allAuditRows.slice(flushed.audit).map((r) => JSON.stringify({ ...r, ts: Date.now() })),
    ...allEvents.slice(flushed.event).map((e) => JSON.stringify(e)),
    ...allFctRows.slice(flushed.fct).map((r) => JSON.stringify(r)),
    ...allGuardRows.slice(flushed.guard).map((g) => JSON.stringify(g)),
  ];
  flushed = { audit: allAuditRows.length, event: allEvents.length, fct: allFctRows.length, guard: allGuardRows.length };
  if (lines.length > 0) appendFileSync(OUT, lines.join(NL) + NL);
}

let seenSessions = 0;
for (const file of sessionFiles()) {
  if (seenSessions >= MAX_SESSIONS + OFFSET) break;
  const session = file.split('/').slice(-2)[0];
  let byTurn = [];
  try {
    const art = restore(decodeRows(file));
    const bySeq = new Map(art.events.map((e) => [e.seq, e]));
    const ops = closedToolOperations(art.events.reduce((s, e) => applyOpsState(s, e), createOpsState({ maxOpSize: 8 })))
      .map((op) => hydrateOperation({ eventAt: (seq) => bySeq.get(seq) }, op, {}));
    const m = new Map();
    for (const op of ops) { if (!m.has(op.turn)) m.set(op.turn, []); m.get(op.turn).push(op); }
    byTurn = [...m.entries()].map(([turn, list]) => ({ turn, list: list.slice().sort((a, b) => a.operationId - b.operationId) }));
  } catch (e) { if (!QUIET) console.log('[skip] ' + session + '：' + String(e?.message ?? e).slice(0, 80)); continue; }
  const picked = byTurn.filter((t) => t.list.length >= MIN_OPS).slice(0, MAX_TURNS);
  if (picked.length === 0) { if (!QUIET) console.log('[skip] ' + session + '：无 op≥' + MIN_OPS + ' 的轮次'); continue; }
  seenSessions += 1;
  if (seenSessions <= OFFSET) continue;
  if (!QUIET) console.log('[session] ' + session);
  for (const { turn, list } of picked) {
    if (doneTurns.has(session + '#' + turn)) { if (!QUIET) console.log('  [resume-skip] turn ' + turn); continue; }
    const material = list.map((op) => ({
      operationId: op.operationId,
      goal: String(op.goal ?? ''),
      text: buildFct(op, {}).text,
      tools: (Array.isArray(op.steps) ? op.steps : []).flatMap((s) => (Array.isArray(s?.names) ? s.names : [])),
    }));
    const opCount = material.length;
    const initial = causalPhaseBoundaries(material, { entry: ENTRY, lag: LAG }).boundaries;
    const groups = groupsFromBoundaries(opCount, initial);

    // 代码级过切候选（对照用；与 audit-phase-refine 同口径）
    const candPhases = groups.map((grp) => {
      const ops = material.slice(grp.start, grp.end + 1);
      const tokens = new Set(); const goalTokens = new Set(); const goals = [];
      for (const o of ops) {
        for (const t of groupTokens([o.goal, o.text, (o.tools || []).join(' ')].filter(Boolean).join(' '))) tokens.add(t);
        for (const t of groupTokens(String(o.goal ?? ''))) goalTokens.add(t);
        if (o.goal) goals.push(String(o.goal));
      }
      return { span: [grp.start, grp.end], ops: ops.length, tokens: [...tokens], goalTokens: [...goalTokens], goals };
    });
    const codeCands = codeMergeCandidates(candPhases);
    const candGaps = new Set(codeCands.map((c) => groups[c.right].start));

    const phaseRecs = [];
    /** 本轮守卫分支计数（merge llm 档写进 audit 行 meta；code 档保持旧格式不写）。 */
    const turnGuard = { approved: 0, rejected: 0, salvaged: 0, salvagedItems: 0, reasons: {} };
    for (let g = 0; g < groups.length; g += 1) {
      const grp = groups[g];
      const slice = material.slice(grp.start, grp.end + 1);
      const elmText = slice.map((m) => '【op ' + m.operationId + '】' + NL + m.text).join(NL + NL);
      const cacheKey = session + '#' + turn + '#' + g;
      let parsed = null;
      if (FCT_SOURCE === 'code') parsed = fctViaCode(slice, elmText);
      else {
        parsed = await fctViaLlm(elmText, slice[0].operationId, slice[slice.length - 1].operationId, cacheKey, fctCache);
      }
      if (!parsed || !parsed.fct) { fctFails += 1; if (!QUIET) console.log('  ! Fct 失败 turn ' + turn + ' phase ' + g); continue; }
      const fct = parsed.fct;
      const fctText = fctAnchorTexts(fct).join(' ');
      const fctVec = (await embedAll([fctText || 'empty']))[0];

      // 相内混族检测：只看**本相之前**已存在的 reality；--mixed-window>0 时只看最近 N 条
      const mixed = assignFactsToRealities(fct, realities, { window: MIXED_WINDOW });
      const sims = adjacentAnchorSims(slice.map((o) => String(o.text)));
      const mixedIds = mixed.realityIds.filter((id) => id < realities.length);
      const want = Math.max(0, Math.min(mixedIds.length - 1, Math.max(0, slice.length - 1)));
      const internalGaps = pickLowestSimilarityGaps(sims, want).map((off) => grp.start + off);

      // 预筛 + 承接判定
      const cands = prefilterCandidates(fctVec, realityVecs, { topK: TOP_K, minSim: PREFILTER_MIN_SIM });
      for (const c of cands) {
        c.bridge = anchorBridge(fctAnchorTexts(fct), realityAnchorTexts(realities[c.index]));
        decideStats.candidates += 1;
        decideStats.simSum += Number(c.sim) || 0;
        decideStats.sharedSum += Number(c.bridge.shared) || 0;
        decideStats.n += 1;
        if ((Number(c.sim) || 0) >= DECIDE_MIN_SIM) decideStats.simPass += 1;
        if ((Number(c.bridge.shared) || 0) >= DECIDE_MIN_SHARED) decideStats.bridgePass += 1;
      }
      let decision = { index: null, reason: 'decide-off' };
      let verdicts = null;
      let decideStable = null;
      if (DECIDE === 'cluster') {
        decision = decideAssignment({ candidates: cands, minSim: CLUSTER_THRESHOLD, minShared: 0 });
      } else if (DECIDE === 'code') {
        verdicts = {};
        for (const c of cands) verdicts[c.index] = codeDecide({ sim: c.sim, bridge: c.bridge, minSim: DECIDE_MIN_SIM, minShared: DECIDE_MIN_SHARED });
        decision = decideAssignment({ candidates: cands, verdicts, requireVerdict: true });
      } else if (DECIDE === 'det2') {
        // det2 等价：三条规则各自对**同一候选**投票（code70 / cluster0.62 / code55），≥DET2_MIN_SOURCES 票才承接。
        verdicts = {};
        for (const c of cands) {
          const voters = [];
          for (const r of DET2_RULES) {
            if (codeDecide({ sim: c.sim, bridge: c.bridge, minSim: r.minSim, minShared: r.minShared }).assign === true) voters.push(r.id);
          }
          verdicts[c.index] = { assign: voters.length >= DET2_MIN_SOURCES, votes: voters.length, voters };
          for (const id of voters) decideStats.ruleVotes[id] = (decideStats.ruleVotes[id] || 0) + 1;
        }
        decision = decideAssignment({ candidates: cands, verdicts, requireVerdict: true });
      } else if (DECIDE === 'llm') {
        verdicts = {};
        const flipVerdicts = DECIDE_FLIP ? {} : null;
        for (const c of cands) {
          const votes = [];
          for (let v = 0; v < DECIDE_VOTES; v += 1) {
            if (decideCalls >= MAX_DECIDE_CHECKS) break;
            decideCalls += 1;
            try {
              const r = await callLlm(DECIDE_PROVIDER, '你是工作线承接审查器。只输出严格 JSON。', buildRealityDecidePrompt(fct, realities[c.index]), { maxTokens: 260 });
              votes.push(parseRealityDecide(r.text));
            } catch (e) { votes.push({ assign: false, invalid: true, reason: String(e?.message ?? e).slice(0, 80) }); }
          }
          decideStats.votes += votes.length;
          verdicts[c.index] = DECIDE_VOTES > 1
            ? majorityVerdict(votes)
            : (votes[0] || { assign: false, invalid: true, reason: 'no-vote' });
          if (DECIDE_FLIP) {
            decideCalls += 1;
            decideStats.flipChecks += 1;
            try {
              const r2 = await callLlm(DECIDE_PROVIDER, '你是工作线承接审查器。只输出严格 JSON。', buildRealityDecidePrompt(fct, realities[c.index], { lean: true }), { maxTokens: 260 });
              flipVerdicts[c.index] = parseRealityDecide(r2.text);
            } catch (e) { flipVerdicts[c.index] = { assign: false, invalid: true, reason: String(e?.message ?? e).slice(0, 80) }; }
          }
        }
        decision = decideAssignment({ candidates: cands, verdicts, requireVerdict: true });
        if (DECIDE_FLIP) {
          const fd = decideAssignment({ candidates: cands, verdicts: flipVerdicts, requireVerdict: true });
          decideStable = fd.index === decision.index;
          decideStats.flipRun += 1;
          if (!decideStable) {
            decideStats.flipDiff += 1;
            if (DECIDE_AGREE_ONLY) decision = { index: null, reason: 'flip-disagree' };
          }
        }
      }

      let realityId;
      let created = false;
      /** 本 phase 的合并/守卫记录（--merge llm 档才写进账本；code 档保持旧格式）。 */
      let guardRec = null;
      if (decision.index === null) {
        const r = realityFromFct(fct);
        realities.push(r); realityVecs.push(fctVec); realityCounts.push(1);
        realityId = realities.length - 1; created = true;
        decideStats.created += 1;
      } else {
        decideStats.assigned += 1;
        realityId = decision.index;
        const before = realities[realityId];
        // MERGE 档：code = 确定性并集+截断（旧行为）；llm = LLM 综合（可合并同义/删减 → 缩水才可能发生）
        let merged;
        let mergeSource = 'code';
        let mergeInvalid = false;
        let mergeCapped = false;
        let llmRawHead = '';
        let llmError = '';
        if (MERGE_MODE === 'llm') {
          if (mergeStats.llmCalls < MAX_MERGE_CHECKS) {
            mergeStats.llmCalls += 1;
            let parsed = null;
            try {
              const r = await callLlm(MERGE_PROVIDER, REALITY_MERGE_SYSTEM, buildRealityMergePrompt(fct, before), { maxTokens: MERGE_MAX_TOKENS });
              parsed = parseRealityMerge(r.text);
              // VERIFY-2026-10-02 L2：无效样本原文片段落账（定位 700 token 截断 / 非对象输出）
              if (parsed.invalid) llmRawHead = String(r && r.text ? r.text : '').slice(0, 200);
            } catch (e) {
              mergeStats.llmError += 1;
              llmError = String(e?.message ?? e).slice(0, 120);
              parsed = { invalid: true, error: llmError };
            }
            mergeInvalid = !!parsed.invalid;
            if (mergeInvalid) mergeStats.llmInvalid += 1; else mergeStats.llmOk += 1;
            merged = mergeFctIntoRealityLLM(before, fct, parsed);
            mergeSource = merged.source;
            if (merged.fallback) mergeStats.fallback += 1;
          } else {
            // VERIFY-2026-10-02 L5：触顶不再静默——提示一次 + 计入 capped（口径与 LLM 无效回退分开）
            mergeCapped = true;
            mergeStats.capped += 1;
            if (mergeStats.capped === 1 && !QUIET) console.log('    [merge] 已达 --max-merge-checks=' + MAX_MERGE_CHECKS
              + '（LLM 综合调用上限），后续承接合并转确定性（fail-open，计入 capped）');
            merged = mergeFctIntoReality(before, fct);
          }
        } else {
          merged = mergeFctIntoReality(before, fct);
        }
        const guard = guardRealityUpdate({ before: merged.before, after: merged.reality, sections: ['key_facts'] });
        let next = merged.reality;
        let salvaged = 0;
        if (!guard.approved) {
          const incoming = fct.conclusion || [];
          const s = salvageReality(before, incoming, { section: 'key_facts', cap: 5 });
          next = s.reality; salvaged = s.salvaged;
          mergeStats.rejected += 1; turnGuard.rejected += 1;
          const rk = guard.reason || 'unknown';
          mergeStats.reasons[rk] = (mergeStats.reasons[rk] || 0) + 1;
          turnGuard.reasons[rk] = (turnGuard.reasons[rk] || 0) + 1;
          mergeStats.salvageRuns += 1; mergeStats.salvagedItems += salvaged;
          turnGuard.salvaged += 1; turnGuard.salvagedItems += salvaged;
          if (mergeCapped) mergeStats.cappedRejected += 1;
          else if (merged.fallback) mergeStats.fallbackRejected += 1;
          else { mergeStats.llmRejected += 1; mergeStats.llmReasons[rk] = (mergeStats.llmReasons[rk] || 0) + 1; }
        } else {
          mergeStats.approved += 1; turnGuard.approved += 1;
          if (mergeCapped) mergeStats.cappedApproved += 1;
          else if (merged.fallback) mergeStats.fallbackApproved += 1;
          else mergeStats.llmApproved += 1;
        }
        const factsBefore = nonEmptyList(before && before.current_status && before.current_status.key_facts);
        const factsMerged = nonEmptyList(merged.reality && merged.reality.current_status && merged.reality.current_status.key_facts);
        const factsFinal = nonEmptyList(next && next.current_status && next.current_status.key_facts);
        if (MERGE_MODE === 'llm') {
          guardRec = { kind: 'guard', session, turn, phaseIndex: g, realityId, decide: decision.reason,
            mode: 'llm', provider: MERGE_PROVIDER, source: mergeSource, llmInvalid: mergeInvalid, capped: mergeCapped,
            approved: guard.approved, reason: guard.reason, failedSections: guard.failedSections,
            salvaged, keyFactsBefore: factsBefore.length, keyFactsMerged: factsMerged.length, keyFactsFinal: factsFinal.length,
            ...(mergeInvalid ? { llmRawHead, ...(llmError ? { llmError } : {}) } : {}) };
          allGuardRows.push(guardRec);
        }
        realities[realityId] = next;
        realityVecs[realityId] = emaVec(realityVecs[realityId], realityCounts[realityId], fctVec);
        realityCounts[realityId] += 1;
        if (!QUIET && guard.approved === false) console.log('    [guard] ' + guard.reason + ' 抢救=' + salvaged
          + (MERGE_MODE === 'llm' ? '（LLM 综合 ' + (mergeCapped ? '触顶→确定性' : (mergeInvalid ? '解析失败→确定性回退' : mergeSource))
            + '：key_facts ' + factsBefore.length + '→' + factsMerged.length + '→抢救后 ' + factsFinal.length + '）' : ''));
      }
      const rec = { session, turn, phaseIndex: g, start: grp.start, end: grp.end,
        opIds: slice.map((o) => o.operationId), realityId, created, mixedRealities: mixedIds, internalGaps, decideStable };
      records.push(rec);
      phaseRecs.push(rec);
      allFctRows.push({ kind: 'fct', session, turn, phaseIndex: g, opIds: rec.opIds, hdl: fct.hdl,
        conclusion: fct.conclusion, realityId, created, mixedRealities: mixedIds, decision: decision.reason,
        mixedWindow: MIXED_WINDOW, elmTokens: estimateTextTokens(elmText),
        ...(guardRec ? { merge: { mode: 'llm', provider: MERGE_PROVIDER, source: guardRec.source, llmInvalid: guardRec.llmInvalid,
          capped: guardRec.capped === true,
          guard: { approved: guardRec.approved, reason: guardRec.reason, failedSections: guardRec.failedSections },
          salvaged: guardRec.salvaged, keyFactsBefore: guardRec.keyFactsBefore, keyFactsMerged: guardRec.keyFactsMerged,
          keyFactsFinal: guardRec.keyFactsFinal } } : {}) });
      if (!QUIET) console.log('  turn ' + turn + ' phase ' + g + ' op' + rec.opIds[0] + '–op' + rec.opIds[rec.opIds.length - 1]
        + ' → R' + realityId + (created ? '(新)' : '(承接)') + (mixedIds.length >= 2 ? '  混族=' + mixedIds.length : ''));
    }

    // 归属 → 参照分割 + 审计行
    const derived = deriveRealityReference({ turns: [{ session, turn, opCount, initial,
      phases: phaseRecs.map((p) => ({ phaseIndex: p.phaseIndex, start: p.start, end: p.end, realityId: p.realityId,
        mixedRealities: p.mixedRealities, internalGaps: p.internalGaps, decideStable: p.decideStable })) }] })[0];
    const events = (derived ? derived.events : []).map((e) => ({ ...e, detectedAtTurn: turn, lag: 0,
      repairTokens: 0, repairCalls: 0, carriedTokens: 0, escalated: false }));
    const mergeGaps = new Set(events.filter((e) => e.type === 'merge').map((e) => e.gapIndex));
    const both = [...candGaps].filter((g) => mergeGaps.has(g));
    const candPrecision = candGaps.size > 0 ? both.length / candGaps.size : null;
    const candRecall = mergeGaps.size > 0 ? both.length / mergeGaps.size : null;
    const row = buildAuditRow({ session, turn, opCount, initial,
      refined: derived ? derived.reference : initial, events, tol: 0, detector: 'causal', entry: ENTRY, lag: LAG,
      status: 'ok', meta: {
        mConfirmed: mergeGaps.size,
        mStable: events.filter((e) => e.type === 'merge' && e.stable === true).length,
        mCandidate: candGaps.size,
        sConfirmed: 0,
        sCandidate: events.filter((e) => e.type === 'split').length,
        candPrecision, candRecall,
        reasons: codeCands.map((c) => c.reasons.join('+')),
        // --merge llm 档：守卫分支计数进 audit 行（code 档不加字段，保持旧账本格式）
        ...(MERGE_MODE === 'llm' ? {
          mergeMode: 'llm', mergeProvider: MERGE_PROVIDER,
          guardApproved: turnGuard.approved, guardRejected: turnGuard.rejected,
          guardReasons: JSON.stringify(turnGuard.reasons), salvaged: turnGuard.salvaged,
          salvagedItems: turnGuard.salvagedItems,
        } : {}),
      } });
    row.status = (row.s > 0 || row.mConfirmed > 0) ? (row.mConfirmed > 0 ? 'ok' : 'split-candidate') : 'agreement-only';
    allAuditRows.push(row);
    allEvents.push(...events.map((e) => ({ kind: 'event', session, turn, ...e })));
    turnMeta.push({ session, turn, opCount, candGaps: [...candGaps], mergeGaps: [...mergeGaps] });
    if (!QUIET) {
      console.log('  → turn ' + turn + ' C0=' + row.c0 + ' 合回M=' + mergeGaps.size + ' 混族S=' + row.s
        + ' 代码候选=' + candGaps.size + ' 候选精确率=' + (candPrecision === null ? '-' : candPrecision.toFixed(2))
        + ' 候选召回=' + (candRecall === null ? '-' : candRecall.toFixed(2)));
    }
    doneTurns.add(session + '#' + turn);
    flushLedger();
    saveState();
  }
}

saveFctCache(fctCache);
saveState();

const stats = realityAssignmentStats(records);
console.log('');
console.log('=== reality 归属（decide=' + DECIDE + '@' + DECIDE_PROVIDER + ' fct=' + FCT_SOURCE + '@' + FCT_PROVIDER + '）===');
console.log('Fct=' + stats.fcts + '  realities=' + stats.realities + '  created=' + stats.created
  + '  reused=' + stats.reused + '（复用率 ' + stats.reuseRate.toFixed(3) + '）'
  + '  mergeRate=' + stats.mergeRate.toFixed(3));
console.log('相邻相合回=' + stats.adjacentMerges + '  相内混族 phase=' + stats.mixedPhases
  + '（mixed-window=' + MIXED_WINDOW + '）  Fct 失败=' + fctFails
  + (DECIDE === 'llm' ? '  decide 调用=' + decideCalls : ''));
console.log('DECIDE 诊断: 候选=' + decideStats.candidates + '  平均 sim=' + (decideStats.n ? (decideStats.simSum / decideStats.n).toFixed(3) : '-')
  + '  平均共享锚点=' + (decideStats.n ? (decideStats.sharedSum / decideStats.n).toFixed(2) : '-')
  + '  sim≥' + DECIDE_MIN_SIM + '=' + decideStats.simPass + '  锚点≥' + DECIDE_MIN_SHARED + '=' + decideStats.bridgePass
  + '  → 承接=' + decideStats.assigned + ' 新建=' + decideStats.created
  + (DECIDE_VOTES > 1 ? '  投票 K=' + DECIDE_VOTES + ' 投票调用=' + decideStats.votes : '')
  + (DECIDE_AGREE_ONLY ? '  agree-only(flip 不一致不承接)' : ''));
if (DECIDE === 'det2') {
  console.log('DECIDE det2（三规则 ≥' + DET2_MIN_SOURCES + ' 票）：'
    + DET2_RULES.map((r) => r.id + '=' + (r.kind === 'cluster' ? 'cluster@' + r.minSim : 'sim≥' + r.minSim + '∧shared≥' + r.minShared)).join(' ⊕ ')
    + '  各规则出票（候选计数）=' + DET2_RULES.map((r) => r.id + ':' + (decideStats.ruleVotes[r.id] || 0)).join(' '));
}
if (DECIDE_FLIP) {
  console.log('DECIDE flip（neutral↔lean，比较最终归属）: 判定 Fct=' + decideStats.flipRun
    + ' 翻转=' + decideStats.flipDiff + '（' + (decideStats.flipRun ? (decideStats.flipDiff / decideStats.flipRun * 100).toFixed(0) : '0') + '%）'
    + '  判定调用=' + decideStats.flipChecks + '×2');
}
{
  console.log('MERGE 档=' + MERGE_MODE + (MERGE_MODE === 'llm' ? '@' + MERGE_PROVIDER : '（确定性并集+截断，守卫/抢救照旧）'));
  if (MERGE_MODE === 'llm') {
    console.log('LLM 综合调用: 调用=' + mergeStats.llmCalls + ' 有效=' + mergeStats.llmOk
      + ' 无效(解析失败/四段全缺)=' + mergeStats.llmInvalid + ' 异常=' + mergeStats.llmError
      + (mergeStats.capped > 0 ? ' 触顶转确定性=' + mergeStats.capped : ''));
    // 口径（L3）：LLM 有效 / 确定性回退 / 触顶 三档分列，不再把回退算进「通过」
    const llmEff = mergeStats.llmApproved + mergeStats.llmRejected;
    const llmReasonText = Object.entries(mergeStats.llmReasons).map(([k, v]) => k + '=' + v).join(' / ');
    let tail = '确定性回退 ' + mergeStats.fallback
      + (mergeStats.fallbackRejected > 0 ? '（其中拒绝 ' + mergeStats.fallbackRejected + '）' : '');
    if (mergeStats.capped > 0) {
      tail += '；触顶转确定性 ' + mergeStats.capped
        + (mergeStats.cappedRejected > 0 ? '（其中拒绝 ' + mergeStats.cappedRejected + '）' : '');
    }
    console.log('MERGE 守卫（LLM 综合）：LLM 有效 ' + llmEff + '（通过 ' + mergeStats.llmApproved + ' / 拒绝 ' + mergeStats.llmRejected
      + (mergeStats.llmRejected > 0 ? '：' + (llmReasonText || '-') : '') + '）；' + tail
      + '；salvage ' + mergeStats.salvageRuns + ' 次 / ' + mergeStats.salvagedItems + ' 条');
  }
}
printSummary(allAuditRows, allEvents, '', allGuardRows);

if (OUT) {
  flushLedger();
  console.log('账本已写: ' + OUT + '（' + allAuditRows.length + ' audit + ' + allEvents.length + ' event + '
    + allFctRows.length + ' fct + ' + allGuardRows.length + ' guard）');
}
if (EMBED_CACHE_PATH) {
  console.log('embed 缓存: 命中 ' + embedCacheHits + ' / 未命中 ' + embedCacheMisses
    + '（' + EMBED_CACHE_PATH + '；共冻结 ' + Object.keys((embedCache && embedCache.vectors) || {}).length + ' 条向量）');
}
if (AS_JSON) console.log(JSON.stringify({ stats, mergeStats, rows: allAuditRows, events: allEvents, guardRows: allGuardRows, turnMeta }, null, 1));
