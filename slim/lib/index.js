/**
 * lib/index.js — ca-op-slim 插件入口（CA-V7 精简版；适配 dsh 0.1.5-rc.2）。
 *
 * 唯一职责：**按操作（op）块对工具输出做摘要**，并用该摘要折叠掉块内冗余的工具往返。
 *
 *   会话事件流 ──[sessionProjections 纯函数 fold]──▶ 操作块（含块内 tool step 元数据）
 *                                                        │
 *                       agent/pre-step（每步一次）       ▼
 *        ①已闭合块入队 4B 生成块摘要（异步 fail-open）→ 摘要缓存（pending/done/failed）
 *        ②摘要就绪的滑出轮块 → surface replace 折叠（N 条 tool 消息 → 1 条块摘要消息）
 *
 * ## 0.1.5 适配要点（与 ca-v7 7.3.0 / dsh 0.1.1-rc.2 的差异）
 *   1. **不再包装 ctx.llm**：0.1.5 的 agent-loop 请求对象深冻结且被 markAgentLoopRequest 标记，
 *      契约是「listeners read it, never rewrite it」（请求体 = 会话日志的纯函数）。ca-v7 旧版
 *      包装 llm.stream 替换 request.messages 的做法在 0.1.5 破坏该不变量，故本版改为走
 *      官方扩展点：**session.append('user/message', 摘要, { surfaceOp: {op:'replace', startSeq, endSeq} })**。
 *   2. **SurfaceOp 字段改名**：0.1.1 的 {start, end} 在 0.1.5 是 {startSeq, endSeq}（+sourceEventSeqs
 *      覆盖全部被遮蔽节点），本版按 0.1.5 形状构造。
 *   3. **宿主内部读取面**：用 0.1.5 的 ctx.sessionProjections.stateOf(session, key) 读投影 state
 *      （本插件是 host-only 投影，不注册 wire，无前端负载）。
 *   4. **时机门（缓存纪律，两层）**：
 *      ① 水位线（foldWatermarkTokens > 0）：全部未折叠原文 token 估算 > T 才允许折叠——短会话/普通轮
 *         一块都不折，对话中段不动，云端前缀缓存始终命中；只有上下文压到水位线才折一次（2026-09-28 用户裁定：
 *         遮蔽的唯一收益是长会话后期少付输入 token，短会话频繁折叠入不敷出）。
 *      ② 默认只折叠 turn < 当前轮 的块（foldOnlyPastTurns）；但后段 ctx（最后一个已遮蔽块之后，
 *         含前面若干轮）压过 foldWatermarkTokens 时（卸压阀），允许折当前轮/保留段闭合块。
 *   5. inject 只依赖 sessionProjections（不再需要 llm）；生成走本地 HTTP（ollama），零 dsh 依赖。
 *
 * ## fail-open 底线
 *   投影注册失败 → 整体停用；pre-step 编排异常 → 只 warn 不抛错；4B 失败 → 确定性兜底；
 *   折叠校验不过/append 抛错 → 保留原文。任何路径都不阻塞主流程。
 */
import { appendFileSync } from 'node:fs';
import z from '@deepseek-ai/schemastery';
import { OPS_KEY, closedToolOperations, createOpsProjection, hasToolSteps, hydrateOperation } from './op-view.js';
import { createSummaryCache, createSummaryQueue, summarizeClosedOperations, summarizeOperation4B, summaryCacheStats } from './op-summarize.js';
import { buildFct, summarizeGst4B } from './summary-layers.js';
import { classifyGroupMaterial, coalesceGroupFolds, collectGroupMaterial, createGroupCache, gstFactCoverage, groupKeyOf, opKeyOf, phaseShrinkOf, planClosedGroups, resolveCausalBoundary } from './group-summary.js';
import { DEFAULT_CAUSAL_BOUNDARY } from './phase-boundary.js';
import { buildShadowRecord, collectTurnMaterial, shadowKeyOf } from './phase-boundary-shadow.js';
import { buildSummaryMessage, planOperationFolds, executeOperationFolds, executeFoldBatches, getFoldStates, tailRawOf } from './op-fold.js';
import { collectForeignSeqs, planFoldBatches, surfacePositionOf } from './fold-batch.js';
import { blockSeqsOf } from './op-view.js';
import { REFINE_FALLBACK_DEFAULTS, applyRefineSuppressions, createRefineStoreMap, expireRefinePending, finalizeRefineApplication, runRefineShadow } from './refine-fallback.js';
import { createOpPersister, toOpSummaryRow } from './op-persist.js';
import { applyL2, buildTurnMaterial, scheduleTurnSummaries } from './l2-run.js';
import { makeModeTurnGate, resolveL2GateMode, validateL2GateConfig } from './l2-gate.js';
import { affairToLegacyParsed, clipContextText } from './fct-affair.js';
import { buildSurfaceTurns, messageTextOf, renderTurnBlockFromRecord, renderTurnSummary, userDirectivesOf } from './turn-summary.js';
import { createTurnDbWriter } from './turn-db.js';
import { dialogueRowsOf, dialogueStatsOf, eventsOf } from './turn-dialogue.js';
import { createLedgerWriter, toLedgerRow } from './slim-ledger.js';
import { estimateFoldTextTokens, estimateTextTokens } from './token-estimate.js';
import { opGroupMaterial } from './group-summary.js';
import { createTurnCache } from './turn-summary.js';
import { createStartupRealityInjector, createRealityIndexProvider, appendReferenceAsUserTail, startupPromotionDeferred } from './reality-startup.js';
import { createTopicRealityInjector } from './reality-topic.js';
import { createOvShadow, promotionStateOf } from './ov-shadow.js';
import { createOvRecall } from './ov-recall.js';
import { createOvTurnSync } from './ov-turn-sync.js';
import { createImageNoteRuntime } from './image-note.js';
import { probeVecCapability } from './vec-probe.js';
import { degrade, degradeCounts, degradeLedgerStats, setDegradeLedger, setDegradeSink, flushAllPausedWindows } from './degrade.js';
import { LAYER_KEYS, LAYER_LABELS, bandRecovered, bandTransition, layerAccounts, nativeWarnTokensOf } from './layer-account.js';

/** 上一次发布的分层色带：`${sessionId}/${layer}` → band。只用来判跃迁，不参与读数。 */
const lastLayerBands = new Map();

/** 正有限数，否则 0（额度/读数口径：0 = 未设）。 */
function posNum(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0; }

/**
 * 水位档位跃迁入账（§28.16）：**只记跃迁，不按采样记** —— diag 每 tick 记一条会把真失败淹掉。
 * 首次观测只在橙/红时入账；从橙/红回落也入账（否则"什么时候好的"无从查）。
 */
function recordLayerBandTransitions(sessionId, layerBudgets, turn) {
  if (lastLayerBands.size > 2000) lastLayerBands.clear();
  for (const key of LAYER_KEYS) {
    const acc = layerBudgets?.[key] ?? {};
    const band = acc.band ?? 'off';
    const mapKey = sessionId + '/' + key;
    const prev = lastLayerBands.has(mapKey) ? lastLayerBands.get(mapKey) : null;
    lastLayerBands.set(mapKey, band);
    if (prev === null && band !== 'orange' && band !== 'red') continue;
    const tail = LAYER_LABELS[key] + ' used=' + (acc.used ?? 0) + ' T=' + (acc.t ?? 0) + ' M=' + (acc.m ?? 0);
    const jump = bandTransition(prev, band);
    if (jump) { degrade('water:band-' + jump, tail, { sessionId, turn, layer: key, band: jump }); continue; }
    if (prev !== null && bandRecovered(prev, band)) degrade('water:band-recovered', tail, { sessionId, turn, layer: key, band });
  }
}
import { openDegradeLedger } from './degrade-ledger.js';
import { jsonParseErrorOf } from './json-repair.js';

/** 插件名（DSH 插件树标识） */
export const name = 'ca-op-slim';
/** 依赖服务：仅会话投影注册表（host-only 单元读取面） */
export const inject = ['sessionProjections'];

/** 插件配置（schemastery；默认值即「安全可用」档：折叠 dry-run 开、生成走本地 4B + 确定性兜底） */
export const Config = z.object({
  /** 总开关 */
  enabled: z.boolean().default(true),
  /** 操作 step 上限 K（F4 强制闭合边界） */
  opMaxSize: z.number().step(1).min(1).default(8),
  /** 操作原始结果字符上限（F5 边界）；0 = 关闭。默认 131072 只拆极端大 op，离线全量验证无回退。 */
  opMaxResultChars: z.number().step(1).min(0).default(131072),

  // ---- 生成侧（闭合操作块 → 1 条块摘要）----
  summaryEnabled: z.boolean().default(true),
  // 摘要模式：'deterministic'（默认，零 LLM：按 step 直接成文）| 'llm'（本地 4B，失败/截断回落确定性）
  summaryMode: z.string().default('deterministic'),
  // ---- L1 操作摘要落库（ca_topics.db operation_summaries；2026-10-09 用户裁定）----
  /** 落库开关：结算后的 op 摘要 upsert 进 CA 自带库的 operation_summaries（默认 false = 零行为变化）。 */
  operationSummaryPersistEnabled: z.boolean().default(false),
  /** CA 库路径（ca_topics.db）；开启落库时必填。懒打开、fail-open、内存缓存仍是权威消费源。 */
  operationSummaryDbPath: z.string().default(''),
  // ── 零截断（2026-09-26 用户裁定）──
  // 以下字符/条数上限键全部保留（旧 preset 兼容、避免配置校验失败），但运行时**不再生效**。
  // 压缩比只能由下游基于互信息的去冗余/选行逻辑提升，禁止用硬截断充数。
  /** @deprecated 已忽略：保真渲染器现在输出 digest 选中的全部行 */
  summaryStepLines: z.number().step(1).min(1).default(4),
  /** @deprecated 已忽略：保真渲染器不再逐行截断 */
  summaryStepChars: z.number().step(1).min(20).default(220),
  /** @deprecated 已忽略：保真渲染器不再整块截断 */
  summaryStepTotalChars: z.number().step(1).min(200).default(6000),
  summaryUrl: z.string().default('http://127.0.0.1:11435'),
  summaryModel: z.string().default('qwen3:4b-instruct-2507-q4_K_M'),
  summaryTimeoutMs: z.number().step(1).min(100).default(20000),
  // 2026-10-13 上调（与模型无关）：实测 L2 单轮可产出 6–8 条 affair（1314–1539ch ≈ 700+ tok），
  // 700 会截断 JSON ⇒ 解析失败 ⇒ 又回到确定性兜底。预算校验：12000(材料)+1600+512 < 32768/2。
  // 另：affair 路径的判据调用另有**下限 1024**（lib/l2-run.js），别再往下调。
  summaryNumPredict: z.number().step(1).min(32).default(800),
  summaryTemperature: z.number().min(0).max(2).default(0.1),
  summaryConcurrency: z.number().step(1).min(1).default(2),
  // ── Gst（分组摘要）4B 预算门（§6.2；默认关闭，先离线/探针验证）──
  /** 本地 4B 运行期上下文（ollama Modelfile num_ctx 的显式化；默认 32768）。 */
  summaryNumCtx: z.number().step(1).min(512).default(32768),
  /** op 摘要失败重试上限（进度判据：自上次失败起又有 op 闭合才重试；2026-10-12 用户裁定）。 */
  opRetryMaxAttempts: z.number().step(1).min(1).max(100).default(3),
  /** 单次 Gst prompt 的估算 token 上限（estimateTextTokens 口径；默认 12000，为中文实际 tokenizer 留 ~2× 余量）。 */
  summaryMaxPromptTokens: z.number().step(1).min(512).default(12000),
  /** Gst 超限分块时每块的材料预算（estimateTextTokens 口径；默认 12000）。 */
  chunkBudgetTokens: z.number().step(1).min(512).default(12000),
  /** Gst（分组摘要）4B 总开关；true = 闭合 op 先做 phase 分组，再让本地 4B 生成组摘要并整组折叠。 */
  gstSummaryEnabled: z.boolean().default(false),
  /** phase 摘要的字符目标（放宽值，避免事实被压掉；0/缺省 = prompt 内置 480）。 */
  gstTargetChars: z.number().step(1).min(0).default(480),
  /** 摘要后端 API：'ollama'（/api/generate，默认）| 'openai'（/v1/chat/completions，llama.cpp server）。 */
  summaryApi: z.string().default('ollama'),
  /** L2 轮摘要后端 API（同上）。 */
  turnSummaryApi: z.string().default('ollama'),
  /** Gst 分组的 4B 输入预算 B（与折叠水位线 T 解耦；2026-09-28 扫描建议 16384）。 */
  gstGroupBudgetTokens: z.number().step(1).min(512).default(16384),
  /** 组摘要失败后的有界重试次数上限（0=不重试，沿用旧终态语义）。2026-10-12 用户裁定。 */
  gstMaxRetryAttempts: z.number().step(1).min(0).default(3),
  /** 重试冷却（毫秒）：同一组两次尝试之间的最小间隔，避免每步都烧 4B。 */
  gstRetryDelayMs: z.number().step(1).min(0).default(30000),
  /** phase 边界来源（2026-09-30）：
   *  'offline' = codePhaseBoundaries（对称窗口 + 整轮全局阈值；需要整轮 ops 才可算；**默认，行为不变**）；
   *  'causal'  = causalPhaseBoundaries（只用左侧、O(n) 增量、轮内可判；实测离线版轮内会撤回边界）。
   *  切换前先用 scripts/audit-phase-boundary.mjs 标定 entry / lag。 */
  phaseBoundaryMode: z.union([z.const('offline'), z.const('causal')]).default('offline'),
  /** causal 模式 entry：eff < entry 即开新 phase（越高越易切；宁切勿并 = 取高）。
   *  默认 0.25 = 2026-09-30 标定的**成本约束选点**（scripts/calibrate-phase-boundary.mjs）：
   *  F1 0.395、ops/phase 2.53；F1 峰值 0.60 被否（ops/phase 1.15 ≈ 每 op 一个 phase）。 */
  phaseBoundaryEntry: z.number().min(0).max(1).default(0.25),
  /** causal 模式滞后复核窗口（1=纯因果；≥2 用右侧 op 平滑离群，代价是延迟 lag-1 个 op 定案）。 */
  phaseBoundaryLag: z.number().step(1).min(1).max(8).default(1),
  /** Gst 侧 causal 分叉参数 chain（默认 = DEFAULT_CAUSAL_BOUNDARY.chain，改默认行为不变）：
   *  只在 phaseBoundaryMode='causal' 时生效；默认值即现行默认 ⇒ 新增键本身零行为变化。 */
  phaseBoundaryChain: z.number().min(0).max(1).default(DEFAULT_CAUSAL_BOUNDARY.chain),
  /** Gst 侧 causal 分叉参数 pressure（默认 = DEFAULT_CAUSAL_BOUNDARY.pressure）：
   *  与 phaseBoundaryChain 同属 Gst 入口；与 refine 侧半透传守卫联动（resolveCausalBoundary）——
   *  非默认值 + refineBoundarySource='causal' 却未同参 ⇒ 守卫强制降级 offline 并记 boundaryGuard。 */
  phaseBoundaryPressure: z.number().min(0).max(1).default(DEFAULT_CAUSAL_BOUNDARY.pressure),
  /** D3 影子记录（只算不生效）总开关：默认 false ⇒ 不写文件、`stats` 无 `shadow` 键、
   *  产线分组/折叠/stats 逐字段不变；true ⇒ 每个已封闭轮追加一行 JSONL（§4/§9.2 回滚开关）。
   *  设计：docs/process/DESIGN-detector-d3-shadow-2026-10-07.md §2.1-P1、§4。 */
  phaseBoundaryShadowEnabled: z.boolean().default(false),
  /** D3 影子 JSONL 落盘路径；`''` = 不写（即使开关为 true）。路径不得硬编码在 `lib/`。 */
  phaseBoundaryShadowLogPath: z.string().default(''),
  /** 事实覆盖率门（**默认 0 = 关闭**）：Gst 是设计上的有损阶段摘要，不能要求它保留 Fct 的全部事实。
   *  >0 时才作为可选硬门；省略是否正确应由离线 later-use / taskSuccessDelta 验收，而非内联覆盖率。 */
  gstMinFactCoverage: z.number().min(0).max(1).default(0),
  /** 事实总数少于该值 ⇒ 不做覆盖率判定（只记指标、不拦组；2026-10-10 用户裁定：2 → 4，
   *  避免「只有 2 条事实的小组少 1 条就被判 0%」这种抖动）。 */
  gstMinFacts: z.number().step(1).min(1).max(64).default(4),
  /** phase 旧轮补齐：每次 pre-step 最多为几个「尚未生成 phase」的已闭合旧轮排组（2026-10-10 用户裁定；
   *  默认 2；线上 4。**不要调太大**——每组一次 4B，会顶满本地推理显存/槽位。
   *  选取顺序 = **FIFO（最老优先）+ 失败组插队**（2026-10-12 修正：此前实现是最新优先，
   *  与本注释「旧轮补齐」相反，导致老轮永久饿死；phase 的强消费者只有 L2，而 L2 从最老轮开始吃）。 */
  gstBackfillTurns: z.number().step(1).min(0).max(16).default(2),
  /** Gst 幻觉闸门：摘要里允许编造的「材料中不存在的可核对标识」条数；默认 0。只查 hash/文件:行/比值/错误码。 */
  gstMaxNewFacts: z.number().step(1).min(0).default(0),
  /** @deprecated 已忽略：renderOpSummary 不再按 maxChars 夹逼 */
  summaryMaxChars: z.number().step(1).min(80).default(420),
  /** @deprecated 已忽略：renderOpSummary 现在输出全部 points */
  summaryMaxPoints: z.number().step(1).min(0).default(3),
  /** @deprecated 已忽略：4B 提示词材料不再截断 */
  summaryPromptChars: z.number().step(1).min(500).default(6000),
  /** @deprecated 已忽略：单条结果摘要不再按字符上限截断 */
  summaryDigestChars: z.number().step(1).min(100).default(600),
  /** @deprecated 已忽略：整块 digest 不再按字符上限截断 */
  summaryDigestTotalChars: z.number().step(1).min(200).default(2400),
  /** @deprecated 已忽略：hydrateOperation 不再裁剪工具结果原文 */
  summaryResultChars: z.number().step(1).min(500).default(6000),
  /** @deprecated 已忽略：hydrateOperation 不再裁剪工具结果原文 */
  summaryTotalChars: z.number().step(1).min(1000).default(24000),
  /** 截断即失败（K5-G §3.6-a：半截摘要比没有更糟） */
  summaryTruncationFails: z.boolean().default(true),
  /** 宽松解析（false = 必须严格 JSON；true = 自由文本也接受） */
  summaryLooseParse: z.boolean().default(false),
  /** 4B 失败/解析失败时用确定性摘要兜底 */
  deterministicFallbackEnabled: z.boolean().default(true),
  /** 跨 step 摘要：块内重复行只保留首次，后续写 [≡ step N]（显式省略；新引擎已内建，保留兼容） */
  summaryCrossStepDedupe: z.boolean().default(false),
  /** 摘要相对遮蔽的最小节省比例（0..0.95）：摘要 tokens ≤ (1-ratio)×遮蔽 tokens；
   *  默认 0.7 = 至少省 70% 遮蔽 token。这是**经济目标**，不是 per-step 行数/字符上限；
   *  选行仍由全局 MI 排序决定，未入选项写显式省略标记。 */
  summaryMinSavingRatio: z.number().min(0).max(0.95).default(0.8),

  // ---- 消费侧（折叠：N 条 tool 消息 → 1 条块摘要消息）----
  foldEnabled: z.boolean().default(true),
  /** true = 只校验+留痕不落盘（先自证再启用） */
  foldDryRun: z.boolean().default(true),
  /** 经济门槛：saving = 遮蔽 tokens − 摘要 framed tokens ≥ N（token 口径） */
  foldMinSavingTokens: z.number().step(1).min(0).default(64),
  /** 只折叠「已滑出的轮」（turn < 当前轮）：同轮前缀稳定，护云端 prompt 缓存 */
  foldOnlyPastTurns: z.boolean().default(true),
  /** 折叠水位线 T（token）：仍在 surface 上、尚未折叠的 tool 原文估算总量须 > T 才允许折叠；0 = 关闭。
   *  遮蔽收益 = 长会话后期少付输入 token；代价 = 每次折叠在对话中段改写 → 该点之后前缀缓存失效、
   *  尾部全价重算。短会话频繁折叠净亏，故生产用「水位阀」语义：没压到 T 就一块都不折。
   *  ⚠ 本键是 L1 的唯一触发门；foldCurrentTurnOverflowTokens 不再决定「当前轮能不能折」，
   *  只作为保留窗口 W 的基准与 4B Gst 分块预算。 */
  foldWatermarkTokens: z.number().step(1).min(0).default(0),
  /** **每条线的额度 = 下一级的触发水位**（2026-10-13 用户裁定，§28.16）：
   *  额度不由本层预算决定，而由消费者决定 ⇒ 判据是「该折了没有」。头部四条线（左→右）：
   *  原生压缩结果 · L2压缩结果 | 图标 | L1压缩结果 · 原生数据。
   *  本插件出 raw（← L1 触发水位 foldWatermarkTokens）与 l1（← L2 触发水位）两条；
   *  l2（平台压缩触发水位 = nativeTriggerTokens）与 native（ctx 窗口上限 = ctxLimitTokens）由 dock host 补读。
   *  0 = 未设额度 ⇒ 线画灰，不判色（不能把「没设」当成「见底」）。 */
  nativeTriggerTokens: z.number().step(1).min(0).default(0),
  /** 最左「原生压缩结果」线的额度 = ctx 窗口上限；该线没有下一级，按利用率判橙/红（85% / 95%），不套倍数。 */
  ctxLimitTokens: z.number().step(1).min(0).default(0),
  /** 原生压缩警戒线的「窗口比例」——compaction-basic 的 `thresholdRatio`。默认 0.8 与线上压缩配置一致。
   *  ⚠ 该插件不 provide 任何服务/事件，**取不到**它的策略值，只能在 CA 侧镜像；改压缩侧比例时必须同步这里，
   *  否则 l2 线的额度（= 警戒线）会与该线的判色依据脱节。显式额度优先：nativeTriggerTokens > 本键推导。 */
  nativeWarnRatio: z.number().min(0.01).max(1).default(0.8),
  /** 原生压缩警戒线的「留白」——compaction-basic 的 `headroomTokens`（默认 65536）。同上，只能镜像。 */
  nativeHeadroomTokens: z.number().step(1).min(0).default(65536),
  /** 引用 ctx 窗口失败时的显式兜底（0 = 每步引用 ctx.llm.resolveModelInfo 的 context.contextWindow）。 */
  nativeWindowTokens: z.number().step(1).min(0).default(0),
  /** 「L1压缩结果」线的额度 = L2 触发水位；0 = 自动取 L2 有效材料水位（与 T 线同源）。 */
  l2TriggerTokens: z.number().step(1).min(0).default(0),
  /** 最高应折水位 M = T × 该比例（先用兜底 1.5，待实测超调 p99 后校准）。红 = 2M。 */
  layerOvershootRatio: z.number().min(0.1).max(10).default(1.5),
  /** 保留窗口 W 的基准 / 4B Gst 分块预算；**不再作为 L1 触发门**（2026-10-25 用户裁定）。
   *  L1 触发统一由 foldWatermarkTokens 的后段 ctx（对话历史）决定。 */
  foldCurrentTurnOverflowTokens: z.number().step(1).min(0).default(131072),
  /** 触发当前轮折叠时，保护区占水位线的比例：W = round(T × ratio)。
   *  T 是绝对可调参数（何时折），该比例决定保多少最近原文（保真互信息）。默认 0.25。 */
  foldCurrentTurnKeepRecentRatio: z.number().min(0).max(1).default(0.25),
  /** 保护区绝对 token 数；>0 时覆盖 ratio 派生值（0 = 由 ratio 派生）。 */
  foldCurrentTurnKeepRecentTokens: z.number().step(1).min(0).default(0),
  /** ── 分层尾部保护（2026-10-07 用户裁定；四键全 0 = 关闭，默认关闭 ⇒ 产线逐字段不变） ──
   * 语义：最新 OP 无条件整块保留；外层三档增量预算从新到旧依次吃、且依次缩小：
   *   ① lastGroupTokens      = 最后一个 op 组内、除最新 OP 外的 op；
   *   ② lastTwoGroupsTokens  = 最后两个 op 组内尚未保护的 op；
   *   ③ lastTurnTokens       = 最后一个 turn 内尚未保护的 op。
   * 与 foldCurrentTurnKeepRecent*（旧平面 W，仅 current-turn overflow 生效）正交：四键任一 >0 时，
   * 分层保护在**水位阀触发时**生效并接管旧平面 W；四键全 0 时旧路径行为不变。
   * "op 组" = 生产同源 phase 分组（planClosedGroups 的 opKeys，与 Gst 同边界口径）。 */
  /** 最新 OP 的参考预算（token）；仅用于诊断“保证档是否被超出”，最新 OP 本身无条件整块保留。 */
  foldKeepLastOpTokens: z.number().step(1).min(0).default(0),
  /** 最后一个 op 组内、除最新 OP 外的 op 的增量预算（token）。 */
  foldKeepLastGroupTokens: z.number().step(1).min(0).default(0),
  /** 最后两个 op 组内尚未保护的 op 的增量预算（token）。 */
  foldKeepLastTwoGroupsTokens: z.number().step(1).min(0).default(0),
  /** 最后一个 turn 内尚未保护的 op 的增量预算（token）。 */
  foldKeepLastTurnTokens: z.number().step(1).min(0).default(0),
  /** 遮蔽批：把同 turn、连续的多个 op 折叠合并为一次 surface replace（不与摘要分组混淆）。 */
  foldBatchingEnabled: z.boolean().default(false),
  /** 单批最多合并的 op 数。 */
  foldBatchMaxGroups: z.number().step(1).min(1).default(8),
  /** 单批合并摘要的 token 上限（framed）。 */
  foldBatchMaxTokens: z.number().step(1).min(1).default(12000),
  /** 折叠消息保留来源指针：末尾追加 [源: seq 起–止 · 文件:行]。默认开启。
   *  原始事件仍在日志里（surface 只遮蔽派生消息），指针让折叠「有损但可回取」。
   *  指针计入 framedTokens，参与经济门槛，不会把其实不省的块误判为可折。 */
  foldProvenanceEnabled: z.boolean().default(true),
  /** 来源指针里最多列出的「文件:行」引用数；默认 0 = 只留 seq 区间（文件:行 实测与正文重复）。 */
  foldProvenanceMaxRefs: z.number().step(1).min(0).default(0),

  // ---- 图片首轮识别 note（**L1 确定性摘要的补充**；默认关闭）----
  // 不 OCR、不额外调云端：从 assistant/message 的 reasoning/正文抓首轮识别结果，按 attachment 缓存；
  // L1 生成操作块摘要时把 note 拼进 resultText，随摘要一起折叠。抓不到就保留原文（fail-open）。
  /** 总开关。 */
  imageNoteEnabled: z.boolean().default(false),
  /** note 字符上限（不是原图上限）；默认 600 ≈ 300–600 token。 */
  imageNoteMaxChars: z.number().step(1).min(80).default(600),
  /** note 少于此字符数视为“没有可用识别结果”，不写缓存。 */
  imageNoteMinChars: z.number().step(1).min(0).default(40),
  /** note 缓存 JSONL（'' = 仅进程内存；重启后重抓会改变 L1 摘要）。 */
  imageNoteCachePath: z.string().default(''),
  /** 抓取观测 JSONL（'' = 不写）。 */
  imageNoteDiagPath: z.string().default(''),
  /** 缓存条目上限（超出按插入顺序淘汰）。 */
  imageNoteMaxCacheEntries: z.number().step(1).min(1).default(2000),
  /** note 契约版本；变更提取口径时递增，避免旧 note 混用。 */
  imageNoteVersion: z.string().default('note-v1'),

  // ---- 旧 image digest（已停用；仅保留配置键兼容 live 旧配置，不再接线/不调用 tesseract）----
  // 设计：agent/pre-step、next() 之前扫 surface，旧图 OCR 后用同 role 的 replacement 消息做 surface replace；
  // tool/result 保留 toolCallId，配对不变；原始事件仍在日志里。
  // 默认 latest-k：最近 1 张保留原图，旧图 digest；不适合像素级视觉验收。
  /** 总开关。 */
  imageDigestEnabled: z.boolean().default(false),
  /** 策略：latest-k = 最近 K 张保留原图；all = 全部替换为 digest。 */
  imageDigestMode: z.union([z.const('latest-k'), z.const('all')]).default('latest-k'),
  /** latest-k 的 K（0 = 等价 all）。 */
  imageDigestKeepLatest: z.number().step(1).min(0).default(1),
  /** 单次 pre-step 最多新 OCR 几张（防首轮几十张图一次打满本地 CPU）。 */
  imageDigestMaxPerStep: z.number().step(1).min(1).default(4),
  /** digest 文本字符上限（不是原图 OCR 上限；超出会标 truncated）。默认 600 ≈ 300–600 token。 */
  imageDigestMaxChars: z.number().step(1).min(80).default(600),
  /** OCR 文本少于此字符数时视为“无有效文本”，保留原图（图表/纯视觉图）。 */
  imageDigestMinChars: z.number().step(1).min(0).default(24),
  /** 单张 tesseract 超时（毫秒）。 */
  imageDigestTimeoutMs: z.number().step(1).min(200).default(4000),
  /** 单次 pre-step 的识图总预算（毫秒）；超出后剩余图片保留原图。 */
  imageDigestBudgetMs: z.number().step(1).min(500).default(12000),
  /** tesseract 语言包。默认 chi_sim（实测本机 chi_sim+eng 在 2200x1400 截图约 68s，
   *  chi_sim 单独约 1s；需要英文可设 eng，二者同时用前先测延迟）。 */
  imageDigestLang: z.string().default('chi_sim'),
  /** tesseract --psm（6=统一文本块，适合截图）。 */
  imageDigestPsm: z.number().step(1).min(0).max(13).default(6),
  /** tesseract 可执行文件（默认 PATH 中的 tesseract）。 */
  imageDigestBinary: z.string().default('tesseract'),
  /** true = 只识别/留档、不改请求（先自证再启用）；默认 true。 */
  imageDigestDryRun: z.boolean().default(true),
  /** digest 缓存 JSONL（'' = 仅进程内存；重启后重 OCR 会改变前缀）。 */
  imageDigestCachePath: z.string().default(''),
  /** 每步观测 JSONL（'' = 不写）。 */
  imageDigestDiagPath: z.string().default(''),
  /** OCR 失败冷却（毫秒），期间同一附件不再重试。 */
  imageDigestFailureCooldownMs: z.number().step(1).min(0).default(60000),
  /** 缓存条目上限（超出按插入顺序淘汰）。 */
  imageDigestMaxCacheEntries: z.number().step(1).min(1).default(2000),

  // ---- L2 轮摘要（2026-10-08 用户裁定；**默认关闭** ⇒ 生产逐字段零变化）----
  /** L2 总开关：最后一个 L2 摘要之后的全量 ctx ≥ 有效阈值时，一次 replace 遮蔽保护区外的旧 turn。 */
  /** 计划内降级是否打日志（默认静默；只计数进 diag.degraded）。计划外异常始终 warn 且同 key 去重。 */
  degradedLogEnabled: z.boolean().default(false),
  /** 向量能力试点探测（默认关；只在装了 sqlite3+sqlite-vec 的宿主上开）。2026-10-12：它曾无条件运行并每约 30 分钟告警一次。 */
  vecProbeEnabled: z.boolean().default(false),
  l2Enabled: z.boolean().default(false),
  /**
   * L1 表层折叠模式（P0-1）：'always'（默认 = 现行 A臂：L1 总是写表层）| 'auto' | 'off'（internal-only）。
   * 缺省写 'always' 而不是技术方案的 'auto'：**未标定前不得启用 auto 判据**（TECH-PLAN §5.1），
   * 且 §6 配置校验禁止 frontier 门 + internal-only 组合，缺省组合必须合法。
   */
  l1SurfaceFoldMode: z.string().default('always'),
  /**
   * 2026-10-25 用户裁定：L2 先替换，再在 L2 未覆盖的保留段内做 L1 尾段遮蔽。
   * 开启后 L2 改走 op-closed 门（不再依赖 L1 frontier），L1 只在后段 ctx 超
   * foldWatermarkTokens 时折尾段闭合 op；默认关 = 保持现行 L1→L2 顺序。
   */
  l1TailFoldAfterL2: z.boolean().default(false),
  /**
   * L2 轮资格门模式（P0-1）：'frontier'（默认 = 现行判据：更晚轮已有 L1 折叠的 op）|
   * 'op-closed'（该轮 tool op 全闭合，或 op 超龄/材料超限逃逸）|
   * 'material-ready'（再加材料就绪）|
   * 'auto'（按 l1SurfaceFoldMode 推导：always→frontier，否则→op-closed；**必须显式配置**）。
   * gate 一律 stop=false：拒绝只跳过当前轮，不 break 扫描。
   */
  l2GateMode: z.string().default('frontier'),
  /** op 超龄逃逸阈值（轮）：存在未闭合 op 且已跨 >= N 轮 ⇒ 放行并改用 raw 材料（0 = 禁用，不推荐）。 */
  l2GateMaxOpAgeTurns: z.number().step(1).min(0).default(2),
  /** 摘要模式：'4b'（本地模型）| 'deterministic'（零 LLM，仅链路自证）。 */
  l2SummaryMode: z.string().default('4b'),
  /** 有效阈值 = l2MaterialWatermarkTokens > 0 ? 该值 : round(foldWatermarkTokens × l2MaterialWatermarkRatio)。 */
  l2MaterialWatermarkRatio: z.number().min(0.01).default(1),
  /** 绝对阈值覆盖（>0 生效；0 = 由 ratio 派生）。 */
  l2MaterialWatermarkTokens: z.number().step(1).min(0).default(0),
  /** 尾部保护：至少保留最近 N 个 turn（默认 1 = 当前轮之外再保一轮）。 */
  l2KeepLastTurns: z.number().step(1).min(0).default(1),
  /** @deprecated 已废弃（2026-10-10 恒开门、2026-10-15 foldFrontier 门，代码均不读）。
   *  保留键只为兼容仍写它的旧 profile / 旧回滚档；改值或删除均不影响行为。 */
  l2RawTurnsEnabled: z.boolean().default(false),
  /** 尾部保护：再从新到旧按 token 预算多保几个 turn（0 = 关）。 */
  l2KeepTokens: z.number().step(1).min(0).default(0),
  /** 经济门槛：materialTokens − framedTokens ≥ 该值才落地。 */
  l2MinSavingTokens: z.number().step(1).min(0).default(512),
  /** true = 只校验/留痕不落盘（先自证再启用）。 */
  l2DryRun: z.boolean().default(true),
  /** 覆盖率硬门（0 = 关；>0 时不达标回落确定性摘要）。 */
  l2FactCoverageMin: z.number().min(0).max(1).default(0),
  /** 幻觉闸门：摘要里允许的新增可核对事实条数（默认 0）。 */
  l2MaxNewFacts: z.number().step(1).min(0).default(0),
  /** 单 turn 材料 token 上限：超限则该轮不进前缀（并切断前缀）。 */
  turnSummaryMaxInputTokens: z.number().step(1).min(512).default(12000),
  turnSummaryUrl: z.string().default('http://127.0.0.1:11435'),
  turnSummaryModel: z.string().default('qwen3:4b-instruct-2507-q4_K_M'),
  turnSummaryTimeoutMs: z.number().step(1).min(100).default(30000),
  turnSummaryNumPredict: z.number().step(1).min(32).default(1600),
  turnSummaryConcurrency: z.number().step(1).min(1).default(2),
  /** L2 affair 的**成文粒度**（2026-10-13，名字直接指粒度与对象）：
   *  'per-affair'（默认）= 先把一轮切成操作弧，**每条弧一次成文**；一条 turn 需多次 4B 调用（走 per-task runner）。
   *  'per-turn'          = 旧路径：整轮材料**一次调用**、一次吐多条 affair。
   *  任一步失败都自动回落旧的整轮单次提示（fail-open）。旧写法 'l3'→per-affair、'single'→per-turn 仍接受。 */
  l2AffairPipeline: z.string().default('per-affair'),
  /** affair 路径判据类调用的温度/种子：实测 temp=0.1 时收口选点跨次不稳，temp=0+seed 固定后两轮一致（DESIGN §27.9）。 */
  affairTemperature: z.number().min(0).max(2).default(0),
  affairSeed: z.number().step(1).default(42),
  /** 单条 affair 的材料字符上限（0/未设 = 用 lib/affair-assemble 的默认 6000）。 */
  affairMaterialCapChars: z.number().step(1).min(0).default(6000),
  /** 材料低于此字符数的「微弧」并入相邻 affair（0=关闭）。实测 131 字符材料只产 83 字符空话。 */
  affairMinMaterialChars: z.number().step(1).min(0).default(500),
  /** 单条成文的解析失败重试次数（实测 8/36 次调用吐不出可解析 JSON，重试 1 次仍丢弧）。 */
  affairGenRetries: z.number().step(1).min(0).max(5).default(2),
  /** 孤儿 pending 的**进度**判据：自入队后会话又闭合 ≥N 个 op 即认为任务被丢弃并重投（默认 2）。 */
  turnSummaryPendingRetryOps: z.number().step(1).min(0).max(1000).default(2),
  /** 兜底时长（毫秒；0=关闭）。主判据是进度（轮/op/节点），此项只覆盖「推进方式未落入三量」的极端情况。 */
  turnSummaryPendingRetryMs: z.number().step(1).min(0).max(86400000).default(1800000),
  /** 轮摘要失败重试上限（0/1 = 不重试）。2026-10-12：L2 原先**没有上限**，每步重投 ⇒ 烧 4B + 账本常亮橙色假告警。 */
  turnSummaryMaxAttempts: z.number().step(1).min(0).max(100).default(2),
  /** 轮摘要失败重试冷却（毫秒）。 */
  turnSummaryRetryDelayMs: z.number().step(1).min(0).max(86400000).default(30000),

  // ---- 部署诊断 ----
  /** 诊断 JSONL 路径（non-empty 时把每次 pre-step 的编排结论/早退原因/异常落盘）。
   *  存在理由：web 进程日志在 /tmp，沙箱内不可读；生产排查「为什么没折叠」需要一条可读的链路证据。
   *  去重：同一签名只写一次；进程内总量上限 500 行。 */
  diagLogPath: z.string().default(''),

  // ---- 精炼轮兜底·影子档（P0；设计 docs/REFINE-FALLBACK-DESIGN-2026-10-02.md §4.2）----
  /** 总开关。**默认 false**：关闭时本组配置零作用，stats/diag 不新增任何字段（逐字段不变）。 */
  refineEnabled: z.boolean().default(false),
  /** 触发时机（逗号分隔）：'turn' 轮末 / 'conflict' 冲突（代码过切候选落在已切边界、相内混族）/ 'sample' 每 N 轮采样。 */
  refineTriggerMode: z.string().default(REFINE_FALLBACK_DEFAULTS.refineTriggerMode),
  /** 触发所需最小闭合 op 数。 */
  refineMinOps: z.number().step(1).min(1).default(REFINE_FALLBACK_DEFAULTS.refineMinOps),
  /** 'sample' 触发的轮间隔；0 = 关。 */
  refineSampleEveryNTurns: z.number().step(1).min(0).default(REFINE_FALLBACK_DEFAULTS.refineSampleEveryNTurns),
  /** 边界来源：**默认 `'offline'`**（= 生产 Gst 分组同源的 `codePhaseBoundaries`，采纳动作与分组对齐）；
   *  `'causal'` 显式指定时用于离线评估 ΣC0 口径对拍（见 docs/REFINE-ADOPTION-EFFECT-2026-10-02.md）。 */
  refineBoundarySource: z.union([z.const('causal'), z.const('offline')]).default(REFINE_FALLBACK_DEFAULTS.refineBoundarySource),
  refineEntry: z.number().min(0).max(1).default(REFINE_FALLBACK_DEFAULTS.refineEntry),
  refineLag: z.number().step(1).min(1).max(8).default(REFINE_FALLBACK_DEFAULTS.refineLag),
  refineDecideMinSim: z.number().min(0).max(1).default(REFINE_FALLBACK_DEFAULTS.refineDecideMinSim),
  refineDecideMinShared: z.number().step(1).min(0).default(REFINE_FALLBACK_DEFAULTS.refineDecideMinShared),
  refineTopK: z.number().step(1).min(1).default(REFINE_FALLBACK_DEFAULTS.refineTopK),
  refinePrefilterMinSim: z.number().min(0).max(1).default(REFINE_FALLBACK_DEFAULTS.refinePrefilterMinSim),
  /** 相内混族窗口（era B 口径 8；0=全部历史）。 */
  refineMixedWindow: z.number().step(1).min(0).default(REFINE_FALLBACK_DEFAULTS.refineMixedWindow),
  /** 单轮候选上限（P0 无 LLM，预算门落在候选数上；超出计入 capped）。 */
  refineMaxCandidatesPerTurn: z.number().step(1).min(0).default(REFINE_FALLBACK_DEFAULTS.refineMaxCandidatesPerTurn),
  /** 采纳策略：`true` = 只记录不改 surface（默认）；`false` = 允许已采纳的 M 抑制边界（P1 opt-in）。 */
  refineApplyDryRun: z.boolean().default(REFINE_FALLBACK_DEFAULTS.refineApplyDryRun),
  /** det2 等价物：三条确定性规则中「≥ N 条确认同一 gap」才判 adopted（默认 2 = 主口径 det2）。 */
  refineMinSources: z.number().step(1).min(1).default(REFINE_FALLBACK_DEFAULTS.refineMinSources),
  /** 合并后组的 token 上限（0 = 不额外设限；Gst 超 summaryMaxPromptTokens 自动分块 + carry）。 */
  refineApplyMaxGroupTokens: z.number().step(1).min(0).default(REFINE_FALLBACK_DEFAULTS.refineApplyMaxGroupTokens),
  /** 连续失败熔断阈值（达到后本会话停止精炼）。 */
  refineCircuitThreshold: z.number().step(1).min(1).default(REFINE_FALLBACK_DEFAULTS.refineCircuitThreshold),
  /** pending 超期轮数（超过即释放，不阻塞主链）。 */
  refinePendingMaxTurns: z.number().step(1).min(1).default(REFINE_FALLBACK_DEFAULTS.refinePendingMaxTurns),
  /** α 滚动窗口（展示用；池化定义不变）。 */
  refineMemoWindow: z.number().step(1).min(1).default(REFINE_FALLBACK_DEFAULTS.refineMemoWindow),
  /** 逐事件账本路径（non-empty 时 append 4 类 refine 行；fail-open）。默认空 = 不写。 */
  refineLogPath: z.string().default(''),

  // ---- 会话起始参考资料注入（2026-10-09 用户裁定：从 full ca-v7 移入 slim，见 B71）----
  /** 总开关。默认 false ⇒ 零网络、零行为变化。开 = 仅真正的会话起始（会话日志尚无真实
   *  user/message）注入一次参考资料；注入为**当轮瞬态**（改本步请求 messages 尾部，不写日志），
   *  之后任何轮（含话题切换）都不再注入。 */
  realityStartupEnabled: z.boolean().default(false),
  /** CA 库路径（realities 表；只读）。缺库/缺表/缺列 → 召回停用（fail-open，不抛错击穿 pre-step）。 */
  realityDbPath: z.string().default('./ca_cache/ca_topics.db'),
  /** profile 作用域；默认 ['dsh'] 只召回 DSH 自有工作线（hermes:* 参考数据需显式加进来）。 */
  realityProfiles: z.array(z.string()).default(['dsh']),
  /** 注入 reality 条数（4B 拣选 top-k）。 */
  realityTopK: z.number().step(1).min(1).default(3),
  /** 注入层白名单：默认只注入 lesson（R 层）；episodic 是中间产物，trace 永不注入。
   *  需要临时回退混合池时显式设为 ['lesson','episodic']。 */
  realityInjectKinds: z.array(z.string()).default(['lesson']),
  /** 注入消息 token 上限（超预算按块截断，sections 不虚报）。 */
  realityTokenLimit: z.number().step(1).min(1).default(500),
  /** 余弦预筛阈值（低于它不进候选池；宁缺勿错）。 */
  realityMinScore: z.number().min(0).max(1).default(0.5),
  /** 形心选择（M2，对齐 ca-v7）：'auto' = 有提问云形心（成员历史提问均值）用云、无云回退摘要
   *  （默认）；'query' = 恒用云；'summary' = 恒用摘要形心。提问云与用户提问同域，实测 0.55 阈值下
   *  候选数 1 → 5 条。 */
  realityCentroidKey: z.union([z.const('auto'), z.const('query'), z.const('summary')]).default('auto'),
  /** 短查询回退上限（字符；0 = 关）：≤ 该长度的提问（「继续」「现在呢」）改用摘要形心，
   *  避免提问云对泛化短句整体抬分导致乱注入（ca-v7 B11 同口径）。 */
  realityShortQueryMaxChars: z.number().step(1).min(0).default(10),
  /** 预筛候选池大小（送 4B 的上限）。 */
  realityPoolSize: z.number().step(1).min(1).default(15),
  /** 拣选模式：'4b' = 本地 4B（失败回落余弦 top-k）；'cosine' = 纯余弦 top-k（零 LLM）。 */
  realityPickMode: z.union([z.const('4b'), z.const('cosine')]).default('4b'),
  realityEmbedUrl: z.string().default('http://127.0.0.1:11435/api/embed'),
  realityEmbedModel: z.string().default('qwen3-embedding:0.6b'),
  realityPickUrl: z.string().default('http://127.0.0.1:11435'),
  realityPickModel: z.string().default('qwen3:4b-instruct-2507-q4_K_M'),
  /** embedding / 4B 单次调用超时（毫秒）。 */
  realityTimeoutMs: z.number().step(1).min(100).default(30000),
  /** reality 索引热加载间隔（毫秒；0 = 每次注入都重读；默认 60s，timer 新写入无需重启）。 */
  realityIndexRefreshMs: z.number().step(1).min(0).max(3600000).default(60000),

  // ---- 话题切换 reality 注入（2026-10-18，参照 Hermes topic_manager）----
  /** 总开关。默认 false ⇒ 零网络、零行为变化。开 = 用户话题切换时检索关联 reality，
   *  把参考资料追加到**当前用户输入尾部**（当轮瞬态，不新增消息、不写日志）。 */
  realityTopicSwitchEnabled: z.boolean().default(false),
  /** 当前话题累积文本的 Jaccard 入口阈值（≥ 即延续；Hermes 默认 0.04）。 */
  realityTopicEntry: z.number().min(0).max(1).default(0.04),
  /** 链内扩展阈值（Hermes 默认 0.08；仅用于日志/标定，判定仍以 entry 为准）。 */
  realityTopicChain: z.number().min(0).max(1).default(0.08),
  /** 水位压力起点（会话 token；低于此值不扣减）。 */
  realityTopicWaterStartTokens: z.number().step(1).min(0).default(5000),
  /** 水位压力峰值（达到即扣满 penalty；Hermes TOPIC_PEAK_TOKEN=20000）。 */
  realityTopicPeakTokens: z.number().step(1).min(1).default(20000),
  /** 水位压力最大扣减（Hermes JACCARD_PENALTY_MAX=0.30）。 */
  realityTopicWaterPenalty: z.number().min(0).max(1).default(0.30),
  /** 注入冷却（话题轮数）：两次注入之间至少隔多少轮，防连续切换刷 4B。 */
  realityTopicCooldownTurns: z.number().step(1).min(0).default(2),
  /** 话题切换拣选模式：'4b'（失败回落余弦）或 'cosine'（零 LLM）。 */
  realityTopicPickMode: z.union([z.const('4b'), z.const('cosine')]).default('4b'),
  /** 话题切换单次 embedding/4B 超时（毫秒；默认比会话起始短，避免阻塞用户消息）。 */
  realityTopicTimeoutMs: z.number().step(1).min(100).default(12000),

  // ---- OpenViking 影子只读（P0，2026-10-18）----
  /** 总开关。默认 false ⇒ 零网络、零行为变化。true = 晋升后的首个 pre-step 查询 OV，
   *  只把候选写入 shadow 日志，不注入、不写 OV、不改请求。 */
  knowledgeShadowEnabled: z.boolean().default(false),
  /** 二阶段晋升投影键；必须与 tool-bootstrap 的 keepPromotedAfterCompaction 配置一致。
   *  默认 stay-promoted 版（线上 dev-DSH/worker 均为 true）。 */
  knowledgePromotionProjectionKey: z.string().default('two-stage-promotion/bootstrap-stay-promoted'),
  /** 与 tool-bootstrap 的 anchorGate 同口径；投影缺失/不匹配时 fail-closed（不查询）。 */
  knowledgePromotionAnchorGate: z.boolean().default(true),
  /** 与 tool-bootstrap 的 maxBootstrapSteps 同口径。 */
  knowledgePromotionMaxBootstrapSteps: z.number().step(1).min(1).default(4),
  /** OV HTTP 端点（不带尾斜杠）。 */
  ovEndpoint: z.string().default('http://127.0.0.1:1933'),
  /** OV 用户头；dev 模式可留空。 */
  ovUser: z.string().default('default'),
  /** OV 账号头；留空 = 不发送（本地 trusted 模式默认即可）。 */
  ovAccount: z.string().default(''),

  // ---- 轮摘要 → OpenViking（2026-10-26 用户裁定）----
  /** 总开关。默认 false ⇒ 零网络、零行为变化。
   *  开启后：① L2 折叠落地时把该轮摘要写入 OV；② 新会话首步前补齐上一会话
   *  尚未折叠/尚未写入的轮摘要并 commit。要求 openviking-memory 的 autoCapture=false，
   *  否则原文与摘要会重复入库。 */
  ovTurnSyncEnabled: z.boolean().default(false),
  /** 折叠时就 commit（默认 false：只写消息；commit 留到下一会话首步，避免每折一次都触发提取）。 */
  ovTurnSyncCommitOnFold: z.boolean().default(false),
  /** 单次 batch/commit 的 HTTP 超时（毫秒）。 */
  ovTurnSyncTimeoutMs: z.number().step(1).min(100).default(3000),
  /** 每个 commit 前最多攒多少轮摘要；避免单个提取 prompt 超过 32k ctx（52 轮实测 51.8k）。 */
  ovTurnSyncCommitChunkTurns: z.number().step(1).min(1).max(50).default(12),
  /** 新会话首步补漏时最多检查几个“其他会话”（新→旧）。 */
  ovTurnSyncMaxSessions: z.number().step(1).min(1).max(20).default(3),
  /** 子会话（subagent）不参与轮摘要同步（默认 true）。 */
  ovTurnSyncSkipSubagent: z.boolean().default(true),
  /** 分域召回目标；list 模式才支持 target_uri。 */
  ovRecallTargets: z.array(z.string()).default([
    'viking://resources/DSH++',
    'viking://user/default/resources/dsh-sessions',
    'viking://user/default/memories',
  ]),
  /** 候选上限（影子阶段只记录，不注入）。 */
  ovRecallLimit: z.number().step(1).min(1).max(20).default(6),
  /** 余弦/混合分数底线；宁缺勿错。 */
  ovRecallMinScore: z.number().min(0).max(1).default(0.45),
  /** OV level 过滤；1/2 为摘要层，0 为目录层（噪声较多，默认不用）。 */
  ovRecallLevels: z.array(z.number().step(1).min(0).max(2)).default([1, 2]),
  /** 单次查询软超时（毫秒）；影子查询不阻塞 pre-step。 */
  ovRecallTimeoutMs: z.number().step(1).min(100).default(2500),
  /** shadow JSONL 路径；空 = 不写。注入模式也写同一份日志（带 injected 字段）。 */
  ovShadowLogPath: z.string().default(''),
  /** 只读注入总开关。默认 false；true 时晋升后首个 pre-step 会把 OV 候选渲染成
   *  一条独立 reference 消息追加到请求尾部（不拼用户提问文本）。 */
  knowledgeInjectEnabled: z.boolean().default(false),
  /** 注入条数上限（人工 MCP 为主，默认只给 2 条入口）。 */
  ovInjectTopK: z.number().step(1).min(1).max(5).default(2),
  /** 注入消息 token 上限（estimatePromptTokens 的 CJK 保守口径）。 */
  ovInjectTokenLimit: z.number().step(1).min(80).max(1200).default(300),
  /** 注入候选的分数底线；高于召回底线，宁缺勿错。 */
  ovInjectMinScore: z.number().min(0).max(1).default(0.55),
  /** 注入模式的候选池大小（默认 12；影子仍用 ovRecallLimit=6）。更宽的池子让 resource 配额有资源可选。 */
  ovInjectRecallLimit: z.number().step(1).min(1).max(50).default(12),
  /** 注入时优先保留的 resource 条数（0=不保底；默认 1）。人工 MCP 为主，但资源比 memory 更适合做入口。 */
  ovInjectResourceQuota: z.number().step(1).min(0).max(5).default(1),
  /** resource 排序加权（只影响排序，不改变 minScore 过滤）。默认 0.08。 */
  ovInjectResourceBoost: z.number().min(0).max(0.5).default(0.08),

  // ---- L2 事务落库（2026-10-09 用户裁定）----
  /** 把 L2 的 affairs[] 写进 ca_topics.db 的 turn_stream（Elm='affair'，CA 契约 v3-multi-affair-ooda）。 */
  turnAffairPersistEnabled: z.boolean().default(false),
  /** turn_stream 所在库（默认空 = 关闭落库）。 */
  turnDbPath: z.string().default(''),

  // ---- turn 级对话留档（2026-10-12 用户裁定「先优先保存用户与 LLM 的对话」）----
  /** 开关：把「用户指令 + LLM 正文」按 turn 写进 turn_stream（Elm=user/assistant/fin）。
   *  默认 true = 只要配了 turnDbPath 就存原文；**与 L2/折叠开关解耦**（摘要可以烂，原文不能丢）。 */
  turnDialoguePersistEnabled: z.boolean().default(true),

  // ---- 部署自证 ----
  /** 装配标记文件路径（non-empty 时 apply() 追加一行 JSON：加载时间/pid/生效配置）。
   *  用途：DSH 插件 bundle 不热加载，重启后需要一个**可核验的加载证据**；
   *  且 web 进程日志写在 /tmp（沙箱内不可读），故标记落在工作区内最可靠。 */
  mountLogPath: z.string().default(''),

  // ---- 处理记录表（2026-10-10 用户裁定）：只记状态/原因/计数，不写正文 ----
  /** 开关：把 L1/phase/L2 的「处理过 / 漏掉 / 异常」写进 ca_slim_ledger（默认关，关闭时零行为变化） */
  slimLedgerEnabled: z.boolean().default(false),
  /** 账本库路径；空则回退 turnDbPath（同一 ca_topics.db） */
  slimLedgerDbPath: z.string().default(''),
});

// ─── 模块级共享运行时（多 preset 实例共用一份缓存/队列；投影注册按 refcount 复用） ───
import { createHotIndex, hotIndexStats } from './hot-content.js';

const summaryCache = createSummaryCache();
/** sessionId → 已折叠块键集合（turn:operationId） */
const foldedKeysBySession = new Map();
/** sessionId → 稳定失败块键集合（校验类失败；避免每 step 对同一块无限重试——诊断发现的抖动） */
const deadKeysBySession = new Map();
/** sessionId → 已回填 phase 的会话（重启免重算；与 affair 回填并列） */
const backfilledPhaseSessions = new Set();

/**
 * phase 摘要落库（turn_stream 的 Elm='phase' 行）：把本轮 Gst 计划里已结算的组成品写入。
 * 按 turn 聚组、每轮先清后插（幂等，组数变少时旧行会被清掉）；整体 fail-open。
 * @returns {{written:number, skipped:number, error:string|null}}
 */
function persistPhaseSummaries(config, log, sessionId, gst) {
  const out = { written: 0, skipped: 0, error: null };
  try {
    const groups = Array.isArray(gst?.groups) ? gst.groups : [];
    if (groups.length === 0) return out;
    const writer = turnDbWriterFor(config, log);
    if (!writer || writer.available !== true) return out;
    const byTurn = new Map();
    for (const g of groups) {
      const turn = Number(g?.turn);
      if (!Number.isInteger(turn)) continue;
      const key = groupKeyOf(sessionId, g);
      const entry = groupCache.get(sessionId, key);
      if (!entry || entry.status !== 'done') { out.skipped += 1; continue; }
      const text = entry.summary?.rendered;
      if (typeof text !== 'string' || text.trim() === '') { out.skipped += 1; continue; }
      if (!byTurn.has(turn)) byTurn.set(turn, []);
      byTurn.get(turn).push({
        groupKey: key, text,
        opKeys: Array.isArray(g.opKeys) ? g.opKeys : [],
        seqs: Array.isArray(g.seqs) ? g.seqs : [],
        seqStart: g.startSeq, seqEnd: g.endSeq,
        tokens: g.tokens, coverage: entry.coverage,
      });
    }
    byTurn.forEach((phases, turn) => {
      out.written += writer.writePhase({ sessionId, turn, phases }) || 0;
    });
  } catch (error) {
    out.error = error instanceof Error ? error.message : String(error);
    if (log?.warn) log.warn('ca-op-slim phase 落库编排失败（fail-open）：' + out.error);
  }
  return out;
}

/** sessionId → 已写入影子的轮键集合（`shadowKeyOf`；D3 影子去重，DESIGN §6.2） */
const shadowWrittenBySession = new Map();
/** sessionId → 热点内容索引（被反复取用的内容不折叠；见 lib/hot-content.js） */
const hotIndexBySession = new Map();
/** sessionId → 最近一次 pre-step 编排统计（观测/自证） */
const lastRunBySession = new Map();
/**
 * sessionId → 单调 sessionStep（P0-1 W1）：每个 pre-step 自增一次，从 1 开始；进程重启后从 1 重来。
 * 用途：① diag 去重签名（否则「连续两步同状态」会被整条吞掉）；② N1_obs = L2 replace step − L1 落地 step。
 * 有界（MAX_TRACKED_SESSIONS，超出淘汰最旧），会话销毁时清理。
 */
const sessionStepBySession = new Map();
/** sessionId → turn → 该轮 L1 落地时的 sessionStep（N1_obs 分子用；只在内存，重启即右删失） */
const l1StepBySession = new Map();

/** 取本次 pre-step 的 sessionStep（自增；空 sessionId ⇒ 0 = 不参与观测） */
export function bumpSessionStep(sessionId) {
  const id = String(sessionId ?? '');
  if (id === '') return 0;
  const next = (sessionStepBySession.get(id) ?? 0) + 1;
  sessionStepBySession.set(id, next);
  if (sessionStepBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionStepBySession.keys().next().value;
    if (oldest !== undefined) sessionStepBySession.delete(oldest);
  }
  return next;
}

/** 读某会话当前 sessionStep（0 = 还没跑过 pre-step） */
export function sessionStepOf(sessionId) {
  return sessionStepBySession.get(String(sessionId ?? '')) ?? 0;
}

/** 记一条 L1 落地区域（turn → sessionStep；N1_obs 观测面，失败不影响主链路） */
function recordL1LandingStep(sessionId, sessionStep, regions) {
  const id = String(sessionId ?? '');
  if (id === '' || !Number.isInteger(sessionStep) || sessionStep <= 0) return;
  const list = Array.isArray(regions) ? regions : [];
  if (list.length === 0) return;
  let byTurn = l1StepBySession.get(id);
  if (!byTurn) { byTurn = new Map(); l1StepBySession.set(id, byTurn); }
  for (const r of list) {
    if (!Number.isInteger(r?.turnFrom)) continue;
    const prev = byTurn.get(r.turnFrom);
    // 同一轮多次 L1 落地：保留**最早**那次（N1_obs 要的是「该区域第一次被 L1 动过」的时刻）
    if (Number.isInteger(prev) && prev <= sessionStep) continue;
    byTurn.set(r.turnFrom, sessionStep);
  }
  if (l1StepBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = l1StepBySession.keys().next().value;
    if (oldest !== undefined) l1StepBySession.delete(oldest);
  }
}

/** 某轮全部 L1 落地 sessionStep（升序；无记录 ⇒ 空数组 ⇒ N1_obs 记右删失） */
export function l1LandingStepsOf(sessionId, turn) {
  const byTurn = l1StepBySession.get(String(sessionId ?? ''));
  if (!byTurn || !Number.isInteger(turn)) return [];
  const step = byTurn.get(turn);
  return Number.isInteger(step) ? [step] : [];
}
/** sessionId → 已落库 op 摘要指纹（`turn:op` → fingerprint；避免每 step 重复 upsert） */
const persistedOpKeysBySession = new Map();
/** 已做过后端回填的会话（首次 pre-step 把库里 done 摘要灌回内存缓存） */
const backfilledOpSessions = new Set();
/** sessionId → 已从 turn_stream 回填过轮摘要（affair 行）的会话 */
const backfilledTurnSessions = new Set();
/** op 落库器（按 dbPath 复用；懒打开 fail-open） */
let opPersister = null;
let opPersisterKey = '';
/** 处理记录表写入器（按 dbPath 复用；懒打开 fail-open） */
let ledgerWriter = null;
let ledgerWriterKey = '';
/** sessionId → 上次写账本的时间（节流：同一会话最多 5s 写一次，避免每 pre-step 全量 UPSERT） */
const lastLedgerAtBySession = new Map();
const LEDGER_MIN_INTERVAL_MS = 5000;
function ensureLedger(config) {
  const dbPath = String(config?.slimLedgerDbPath || config?.turnDbPath || '');
  if (config?.slimLedgerEnabled !== true || dbPath === '') return null;
  if (!ledgerWriter || ledgerWriterKey !== dbPath) {
    ledgerWriter = createLedgerWriter({ dbPath, log: null });
    ledgerWriterKey = dbPath;
  }
  return ledgerWriter;
}
const MAX_TRACKED_SESSIONS = 256;

/** 惰性建/取会话热点索引（有界：最多 MAX_TRACKED_SESSIONS 个会话，超出淘汰最旧） */
function hotIndexOf(sessionId) {
  let index = hotIndexBySession.get(sessionId);
  if (!index) {
    index = createHotIndex();
    hotIndexBySession.set(sessionId, index);
    if (hotIndexBySession.size > MAX_TRACKED_SESSIONS) {
      const oldest = hotIndexBySession.keys().next().value;
      if (oldest !== undefined) hotIndexBySession.delete(oldest);
    }
  }
  return index;
}
/** sessionId → 上次已记录的 dry-run 计划签名（防每 step 重复刷日志） */
const dryRunLoggedPlans = new Map();
/** 诊断行签名去重表 + 进程内写入上限 */
const diagLogged = new Map();
const DIAG_MAX_LINES = 500;
let summaryQueue = null;
/** Gst（分组摘要）缓存与队列：与 op 级摘要独立，键为 groupKeyOf。 */
const groupCache = createGroupCache();
let gstQueue = null;
/** Gst 队列端点指纹（api|url|model|timeout|并发|预算）：变化即重建，保证 profile 热更新生效。 */
let gstQueueKey = '';
/** L2 轮摘要缓存（key = sessionId::turn）与生成队列（独立于 op/Gst 队列）。 */
const turnCache = createTurnCache();

/** turn_stream 写入器按 dbPath 复用（懒打开；fail-open：库坏只 warn，不阻塞） */
const turnDbWriters = new Map();
function turnDbWriterFor(config, log) {
  const path = String(config?.turnDbPath ?? '');
  if (path === '') return null;
  let writer = turnDbWriters.get(path);
  if (!writer) {
    writer = createTurnDbWriter({ dbPath: path, log });
    turnDbWriters.set(path, writer);
  }
  return writer;
}
let turnQueue = null;
/** 精炼轮兜底（影子档）：会话级内存 reality store 的 **LRU** 容器（task-26 F3：命中刷新 + 驱逐计数） */
const refineStores = createRefineStoreMap({ max: MAX_TRACKED_SESSIONS });
/** 影子档单轮材料上限（防长会话 O(n) 组装；只取最近 REFINE_MATERIAL_TURNS 轮的闭合 op） */
const REFINE_MATERIAL_TURNS = 2;
const REFINE_MATERIAL_MAX_OPS = 64;

/** 惰性建队列（并发上限取首见配置） */
function ensureQueue(config) {
  if (!summaryQueue) {
    summaryQueue = createSummaryQueue({ concurrency: config.summaryConcurrency ?? 2 });
  }
  return summaryQueue;
}

/** 命名日志（宿主 logger 缺省回退 console；永不抛错） */
function namedLogger(ctx) {
  try {
    const factory = ctx?.logger;
    if (typeof factory === 'function') {
      const l = factory('ca-op-slim');
      if (l && typeof l === 'object') return l;
    }
  } catch {
    /* 回退 console */
  }
  return console;
}

/** 安全整数（P1 统计用；非有限值 → 0） */
function num0(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }

/** 有限数兜底（D3 影子候选 A 参数：缺键/非法 → 给定默认值） */
function numOr(value, fallback) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }

/** 错误信息归一 */
function msgOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * diag 行去重签名（纯函数；导出供单测）。
 *
 * sessionStep 进入签名（P0-1 W1）：语义是「每个 pre-step 至少要留下一条可还原的链路证据」，
 * 否则连续两步状态完全相同时，第二步会被当成重复整条吞掉——而「为什么这一步什么都没做」
 * 恰恰要靠这几条同状态行才看得出来。`at` 不参与（同一行重放应当命中同一签名）。
 * @param {object} record 诊断记录
 * @returns {string}
 */
export function diagSignatureOf(record) {
  const { at: _at, ...rest } = record ?? {};
  const stepTag = Number.isInteger(record?.sessionStep) ? String(record.sessionStep) : '';
  return String(record?.sessionId ?? '') + '#' + stepTag + '#' + JSON.stringify(rest);
}

/**
 * 写一条诊断行（fail-open；同签名只写一次；进程内总量受限）。
 * @param {object} config 插件配置（读 diagLogPath）
 * @param {object} record 诊断记录
 */
function writeDiag(config, record) {
  const path = typeof config?.diagLogPath === 'string' ? config.diagLogPath : '';
  if (path === '') return;
  try {
    // 签名 = 整条记录（去掉 at）+ sessionStep：任何状态迁移都留下一条，便于还原「链路走到哪一步」
    const key = diagSignatureOf(record);
    if (diagLogged.get(key) === true) return;
    // 去重表是**有界 LRU**，不是硬闸：旧实现 `size >= 500 ⇒ return` 会在累计 500 条不同签名后
    // **整进程永久停止写 diag**（2026-10-17 实测：22:14 重启后 14:14–15:00 正好写满 500 条，
    // 此后 17:08 那条红色告警在 diag 里完全无痕，只剩账本一行 NULL 上下文）。
    // 现在淘汰最旧签名后继续写：内存仍有界，但不再失明（重复签名至多多写一行）。
    if (diagLogged.size >= DIAG_MAX_LINES) {
      const oldest = diagLogged.keys().next().value;
      if (oldest !== undefined) diagLogged.delete(oldest);
    }
    diagLogged.set(key, true);
    appendFileSync(path, JSON.stringify(record) + '\n');
  } catch {
    /* fail-open：诊断写不了不影响主链路 */
  }
}

/**
 * 写装配标记（部署自证；fail-open，只在 apply 时写一次）。
 * @param {object} config
 */
function writeMountMarker(config) {
  const path = typeof config?.mountLogPath === 'string' ? config.mountLogPath : '';
  if (path === '') return;
  try {
    // 2026-10-28 观测补全：tail 模式会把配置里的 l2GateMode 强制改成 op-closed；
    // marker 必须同时记录「原始配置」与「实际生效门」，否则重启后无法核验加载了哪套。
    const resolvedGate = resolveL2GateMode({
      mode: config?.l1TailFoldAfterL2 === true ? 'op-closed' : config?.l2GateMode,
      l1SurfaceFoldMode: config?.l1SurfaceFoldMode,
    });
    appendFileSync(path, JSON.stringify({
      at: new Date().toISOString(),
      pid: process.pid,
      plugin: name,
      summaryEnabled: config?.summaryEnabled !== false,
      summaryMode: config?.summaryMode ?? '',
      summaryModel: config?.summaryModel ?? '',
      foldEnabled: config?.foldEnabled !== false,
      foldDryRun: config?.foldDryRun !== false,
      foldMinSavingTokens: config?.foldMinSavingTokens ?? null,
      foldOnlyPastTurns: config?.foldOnlyPastTurns !== false,
      foldWatermarkTokens: config?.foldWatermarkTokens ?? null,
      // P0-1：门模式与 L1 折叠模式必须能从装配标记核验（否则「重启后到底加载了哪套门」无从查）
      l1SurfaceFoldMode: config?.l1SurfaceFoldMode ?? null,
      l2GateMode: config?.l2GateMode ?? null,
      l1TailFoldAfterL2: config?.l1TailFoldAfterL2 === true,
      l2GateEffective: resolvedGate.ok === true ? resolvedGate.mode : null,
      l2GateMaxOpAgeTurns: config?.l2GateMaxOpAgeTurns ?? null,
      nativeBudgetTokens: config?.nativeBudgetTokens ?? null,
      l1BudgetTokens: config?.l1BudgetTokens ?? null,
      l2BudgetTokens: config?.l2BudgetTokens ?? null,
      foldCurrentTurnOverflowTokens: config?.foldCurrentTurnOverflowTokens ?? null,
      foldKeepLastOpTokens: config?.foldKeepLastOpTokens ?? null,
      foldKeepLastGroupTokens: config?.foldKeepLastGroupTokens ?? null,
      foldKeepLastTwoGroupsTokens: config?.foldKeepLastTwoGroupsTokens ?? null,
      foldKeepLastTurnTokens: config?.foldKeepLastTurnTokens ?? null,
      gstSummaryEnabled: config?.gstSummaryEnabled === true,
      refineEnabled: config?.refineEnabled === true,
      realityStartupEnabled: config?.realityStartupEnabled === true,
      realityTopicSwitchEnabled: config?.realityTopicSwitchEnabled === true,
      realityTopicPickMode: config?.realityTopicPickMode ?? '',
      knowledgeShadowEnabled: config?.knowledgeShadowEnabled === true,
      knowledgeInjectEnabled: config?.knowledgeInjectEnabled === true,
      ovInjectTopK: config?.ovInjectTopK ?? null,
      ovInjectTokenLimit: config?.ovInjectTokenLimit ?? null,
      ovInjectRecallLimit: config?.ovInjectRecallLimit ?? null,
      ovInjectResourceQuota: config?.ovInjectResourceQuota ?? null,
      ovInjectResourceBoost: config?.ovInjectResourceBoost ?? null,
      ovShadowLogPath: config?.ovShadowLogPath ?? '',
      ovRecallTargets: Array.isArray(config?.ovRecallTargets) ? config.ovRecallTargets : [],
    }) + '\n');
  } catch {
    /* fail-open：标记写不了不影响装配 */
  }
}

/** 会话 id 字符串化 */
function sessionIdOf(session) {
  const id = session?.id;
  if (typeof id === 'string' && id !== '') return id;
  if (id === undefined || id === null) return '';
  return String(id);
}

/** 某会话已折叠块键集合（按需创建） */
function foldedKeysOf(sessionId) {
  let set = foldedKeysBySession.get(sessionId);
  if (!set) {
    set = new Set();
    foldedKeysBySession.set(sessionId, set);
  }
  return set;
}

/** dry-run 日志去重表上限保护（FIFO 淘汰最旧） */
function trimDryRunLog() {
  while (dryRunLoggedPlans.size > MAX_TRACKED_SESSIONS) {
    dryRunLoggedPlans.delete(dryRunLoggedPlans.keys().next().value);
  }
}

/** 某会话稳定失败块键集合（按需创建；只增不减——校验类失败通常不会自愈） */
function deadKeysOf(sessionId) {
  let set = deadKeysBySession.get(sessionId);
  if (!set) {
    set = new Set();
    deadKeysBySession.set(sessionId, set);
  }
  return set;
}

/** 某会话已写入影子的轮键集合（按需创建；写入成功后才 add——DESIGN §6.2「先写后标记」） */
function shadowWrittenOf(sessionId) {
  let set = shadowWrittenBySession.get(sessionId);
  if (!set) {
    set = new Set();
    shadowWrittenBySession.set(sessionId, set);
  }
  return set;
}

/** 失败标签（诊断直方图用）：reason 头段 + 第二段（或外来节点类型），保留「哪一类」而丢掉易变详情 */
function failLabel(reason, foreignType) {
  const parts = String(reason ?? '').trim().split(':');
  const head = parts[0].trim() || '?';
  // tail 只在「像标识符」时保留：reason 第二段常是自由文本解释（如 validate 的异常消息），
  // 直接入直方图会把同一类失败炸成无数条，失去聚合意义。
  let tail = foreignType ? String(foreignType) : (parts[1] ?? '').trim();
  if (!/^[A-Za-z0-9_\-./]+$/.test(tail)) tail = '';
  return tail ? head + ':' + tail : head;
}

/**
 * 是否为「稳定失败」（值得剪枝）：校验类失败不会自愈；瞬时类不进剪枝。
 * append/validate = 本次尝试本身出错；no-surface = 该步 surface 还不可读（尚未就绪），
 * 下一轮读得到就能折——曾因未列入瞬时而把好块永久拉黑（生产会话 3a04ae77 实测 637 次失败）。
 */
const TRANSIENT_FAILURES = new Set(['append', 'validate', 'no-surface']);
function isStableFailure(reason) {
  const head = String(reason ?? '').split(':')[0].trim();
  return head !== '' && !TRANSIENT_FAILURES.has(head);
}

/** 会话级跟踪表上限保护（FIFO 淘汰最旧） */
function trimTracked() {
  while (foldedKeysBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = foldedKeysBySession.keys().next().value;
    foldedKeysBySession.delete(oldest);
    lastRunBySession.delete(oldest);
    deadKeysBySession.delete(oldest);
    shadowWrittenBySession.delete(oldest);
    sessionStepBySession.delete(oldest);
    l1StepBySession.delete(oldest);
  }
}

/**
 * 读投影 state（host 内部单元：stateOf 优先；回退 snapshot.values）。
 * @returns {object|null}
 */
function readOpsState(ctx, session) {
  try {
    if (typeof ctx?.sessionProjections?.stateOf === 'function') {
      const st = ctx.sessionProjections.stateOf(session, OPS_KEY);
      if (st) return st;
    }
  } catch {
    /* 回退 snapshot */
  }
  try {
    const values = ctx?.sessionProjections?.snapshot?.(session)?.values;
    const value = values ? values[OPS_KEY] : undefined;
    return value ?? null;
  } catch {
    return null;
  }
}

/**
 * 造「平台同口径」定价器：tokenMeter.measure(session).nodes 是逐 surface 节点定价
 * （与云端计价同一启发式实现），用它替代字符启发式可避免小块被门槛误判。
 * 任何一步不可用 → 返回 null，调用方回退启发式（fail-open）。
 * @param {object} ctx
 * @param {object} session
 * @returns {object|null} { estimateShadowedTokens(op), estimateFramedTokens(text) }
 */
function makePricing(ctx, session) {
  let meter = null;
  try {
    meter = typeof ctx?.get === 'function' ? ctx.get('tokenMeter') : null;
  } catch {
    meter = null;
  }
  if (!meter || typeof meter.measure !== 'function') return null;
  let nodes = null;
  let tokensBySeq = null;
  let indexBySeq = null;
  try {
    const measured = meter.measure(session);
    if (!measured || !Array.isArray(measured.nodes)) return null;
    nodes = measured.nodes;
    // 0.1.5 实测形态：nodes 是 [{seq, tokens, heuristicTokens}, …]，**且不按 surface 顺序排列**
    // （首几个 entry 的 seq 非升序）——因此必须以 seq 为键，不能按位置对齐。
    // 兼容旧形态（纯数字数组，位置与 surface.nodes 对齐）。
    tokensBySeq = new Map();
    for (const entry of nodes) {
      if (entry && Number.isFinite(entry.tokens) && Number.isInteger(entry.seq)) tokensBySeq.set(entry.seq, entry.tokens);
    }
    indexBySeq = new Map();
    const seqs = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
    for (let i = 0; i < seqs.length; i += 1) indexBySeq.set(seqs[i], i);
  } catch {
    return null;
  }
  return {
    estimateShadowedTokens(operation) {
      let sum = 0;
      let hit = false;
      for (const seq of blockSeqsOf(operation)) {
        let t;
        if (tokensBySeq.size > 0) t = tokensBySeq.get(seq);
        else {
          const idx = indexBySeq.get(seq);
          t = idx === undefined ? undefined : nodes[idx];
        }
        if (!Number.isFinite(t)) continue;
        hit = true;
        sum += t;
      }
      return hit ? sum : null;
    },
    estimateFramedTokens(text) {
      if (typeof meter.estimateMessage !== 'function') return null;
      try {
        const t = meter.estimateMessage(buildSummaryMessage(text));
        return Number.isFinite(t) ? t : null;
      } catch {
        return null;
      }
    },
  };
}

/** 惰性建 Gst 队列（并发与 op 级一致；run 走 summarizeGst4B 的分块 + carry）。 */
function ensureGstQueue(config) {
  // 端点指纹：热更新换了 4B 端点/模型/并发时必须重建队列，否则闭包里仍是旧端点（曾导致 47 次 run:fetch failed）。
  const queueKey = [config?.summaryApi, config?.summaryUrl, config?.summaryModel, config?.summaryTimeoutMs,
    config?.summaryConcurrency, config?.gstTargetChars, config?.summaryMaxPromptTokens, config?.chunkBudgetTokens,
    config?.summaryNumCtx, config?.summaryNumPredict].join('|');
  if (!gstQueue || gstQueueKey !== queueKey) {
    gstQueueKey = queueKey;
    gstQueue = createSummaryQueue({
      concurrency: Number.isInteger(config?.summaryConcurrency) && config.summaryConcurrency > 0 ? config.summaryConcurrency : 2,
      run: (task) => summarizeGst4B(task.material, {
        carry: task.carry,
        contextHead: task.contextHead,
        targetChars: config?.gstTargetChars,
        run: (prompt) => summarizeOperation4B(prompt, {
          api: config?.summaryApi,
          url: config?.summaryUrl,
          model: config?.summaryModel,
          timeoutMs: config?.summaryTimeoutMs,
          numPredict: config?.summaryNumPredict,
          temperature: config?.summaryTemperature,
        }),
        maxPromptTokens: config?.summaryMaxPromptTokens,
        chunkBudgetTokens: config?.chunkBudgetTokens,
        // 发送前硬闸门：num_ctx ÷ 并发槽 = 每请求真实可用预算（2026-10-11 ctx 超限修复）
        numCtx: config?.summaryNumCtx,
        numPredict: config?.summaryNumPredict,
        parallel: Number.isInteger(config?.summaryConcurrency) && config.summaryConcurrency > 0 ? config.summaryConcurrency : 2,
      }),
    });
  }
  return gstQueue;
}

/** 惰性建 op 落库器（按 dbPath 复用；路径变更即重建）。 */
function ensureOpPersister(config, log) {
  const dbPath = String(config?.operationSummaryDbPath ?? '');
  if (config?.operationSummaryPersistEnabled !== true || dbPath === '') return null;
  if (!opPersister || opPersisterKey !== dbPath) {
    try { opPersister?.close?.(); } catch { /* ignore */ }
    opPersister = createOpPersister({ dbPath, log });
    opPersisterKey = dbPath;
  }
  return opPersister;
}

/**
 * L1 摘要落库：把本会话已结算（status='done'）的闭合 op 摘要 upsert 进 operation_summaries。
 * 只写指纹变化的项（status + rendered 长度 + hdl）；整段 fail-open，绝不阻塞主流程。
 */
function persistOpSummaries(config, log, state, sessionId) {
  const out = { persisted: 0, skipped: 0, error: null };
  const persister = ensureOpPersister(config, log);
  if (!persister) return out;
  try {
    let seen = persistedOpKeysBySession.get(sessionId);
    if (!seen) { seen = new Map(); persistedOpKeysBySession.set(sessionId, seen); }
    for (const op of closedToolOperations(state)) {
      const ref = { turn: op.turn, operationId: op.operationId };
      const entry = summaryCache.get(sessionId, ref);
      if (!entry || entry.status !== 'done') continue;
      const fingerprint = entry.status + ':' + String(entry.summary?.rendered?.length ?? 0) + ':' + String(entry.summary?.hdl ?? '');
      const key = op.turn + ':' + op.operationId;
      if (seen.get(key) === fingerprint) { out.skipped += 1; continue; }
      const seqs = blockSeqsOf(op);
      const row = toOpSummaryRow({
        ...entry,
        seqs,
        seqStart: Number.isInteger(entry.seqStart) ? entry.seqStart : (seqs[0] ?? null),
        seqEnd: Number.isInteger(entry.seqEnd) ? entry.seqEnd : (seqs[seqs.length - 1] ?? null),
      }, {
        sessionId,
        turn: op.turn,
        operationId: op.operationId,
        // ⑤（2026-10-12）：provider/model 的「只在真 4B 调用时写」由 toOpSummaryRow 强制（纯函数、可测）；
        // 此处照常传配置值，映射层会按 summary.source 决定是否落库。
        provider: config?.summaryProvider ?? null,
        model: config?.summaryModel ?? null,
      });
      if (!row) continue;
      if (persister.upsert(row)) { seen.set(key, fingerprint); out.persisted += 1; }
    }
  } catch (error) {
    out.error = error instanceof Error ? error.message : String(error);
    if (log?.warn) log.warn('ca-op-slim op 摘要落库编排失败（fail-open）：' + out.error);
  }
  return out;
}

/** 惰性建 L2 轮摘要队列（run 走默认 ollama 客户端；runOpts 由任务携带）。 */
function ensureTurnQueue(config) {
  if (!turnQueue) {
    turnQueue = createSummaryQueue({
      concurrency: Number.isInteger(config?.turnSummaryConcurrency) && config.turnSummaryConcurrency > 0 ? config.turnSummaryConcurrency : 2,
      // 分块（简易分块，2026-10-10）：任务带 prompts[] 时逐块调用同一次 4B，返回 {texts} 供结算按 hdl 合并。
      run: async (task) => {
        const prompts = Array.isArray(task?.prompts) && task.prompts.length > 1 ? task.prompts : null;
        if (!prompts) return summarizeOperation4B(task?.prompt, task?.runOpts ?? {});
        const texts = [];
        let truncated = false;
        let promptEvalCount = 0;
        for (const p of prompts) {
          const out = await summarizeOperation4B(p, task.runOpts ?? {});
          texts.push(typeof out === 'string' ? out : String(out?.text ?? ''));
          if (out && typeof out === 'object' && out.truncated === true) truncated = true;
          promptEvalCount += Number(out?.promptEvalCount ?? 0) || 0;
        }
        return { text: texts.join('\n'), texts, truncated, promptEvalCount };
      },
    });
  }
  return turnQueue;
}

/**
 * 该 turn 第一个已结算 op 的 L1 正文（语境头用：本轮"先分析再决定走哪几步"的线索）。
 * @returns {string}
 */
function firstOpTextOfTurn(state, cache, sessionId, turn) {
  const ops = (Array.isArray(state?.operations) ? state.operations : [])
    .filter((o) => o?.closed === true && o.turn === turn)
    .sort((x, y) => (Number(x?.operationId) || 0) - (Number(y?.operationId) || 0));
  for (const op of ops) {
    const e = typeof cache?.get === 'function' ? cache.get(sessionId, { turn: op.turn, operationId: op.operationId }) : undefined;
    if (e && e.status === 'done' && typeof e.summary?.rendered === 'string' && e.summary.rendered.trim() !== '') return e.summary.rendered;
  }
  return '';
}

/**
 * phase 语境头（2026-10-10 用户裁定）：目标（用户输入，受限窗口）+ 本轮首个操作摘要（计划/切分线索）。
 * 仅供 4B 理解语境，prompt 里明确「不要复述」；超限时按 head60%+tail40% 裁并附显式省略标记。
 * @returns {string}
 */
function buildPhaseContextHead({ turn, entry, state, sessionId, config, ctxStats = null }) {
  try {
    const parts = [];
    const maxTokens = Number.isInteger(config?.phaseContextTokens) ? config.phaseContextTokens : 2000;
    if (entry && maxTokens > 0) {
      const userText = userDirectivesOf(entry).join('\n');
      const clipped = clipContextText(userText, maxTokens);
      if (clipped.text !== '') {
        parts.push('目标（用户输入' + (clipped.truncated ? '，已按上限截断' : '') + '）:\n' + clipped.text);
        if (clipped.truncated && ctxStats) ctxStats.truncated += 1;
      }
    }
    const firstOp = firstOpTextOfTurn(state, summaryCache, sessionId, turn);
    if (firstOp !== '') parts.push('本轮首个操作摘要（计划/切分线索）:\n' + firstOp);
    return parts.join('\n\n');
  } catch {
    return '';
  }
}

/**
 * 记录组失败，并带上**有界重试**所需的元数据（2026-10-12 用户裁定）。
 * 旧语义：failed 写进缓存 = 终态，本进程内不再重试（线上实测：9 组 parse 长期挂死，只能重启或人工重算）。
 * 新语义：attempts 计数 + 冷却时间；超过 gstMaxRetryAttempts 才真正终态。
 */
function markGroupFailed(sessionId, key, config, reason) {
  const prev = groupCache.get(sessionId, key);
  const attempts = (Number.isInteger(prev?.attempts) ? prev.attempts : 0) + 1;
  const delayMs = Number.isInteger(config?.gstRetryDelayMs) && config.gstRetryDelayMs >= 0 ? config.gstRetryDelayMs : 30000;
  groupCache.set(sessionId, key, { status: 'failed', reason, attempts, retryAt: Date.now() + delayMs });
  return { status: 'failed', reason, attempts };
}

/**
 * 选本轮要补 phase 的轮：**FIFO（最老优先）+ 失败组插队**。
 *
 * 为什么不是「最新优先」（2026-10-12 修正，感谢指出）：
 *   - phase 的**强消费者只有 L2 轮摘要**，而 L2 的就绪前缀**从最老的轮开始吃**；
 *     老轮缺 phase ⇒ 材料退化成整轮原文 ⇒ 4B 输入暴涨甚至 `turn-too-large` 死锁（1a65a6a0 实证）。
 *   - **L1 折叠不依赖 phase**：op 摘要是确定性的（summaryMode: deterministic），没有 phase 也照折；
 *     phase 只影响 `coalesceGroupFolds` 的**压缩率**（有成品折得更狠，没成品退化为逐 op），
 *     以及在飞的组会把成员 fold 延后 ≤2 轮（之后 `gst-timeout` 放行）。所以「最新」没有时效上的必要性。
 *   - 与配置意图本应一致：`gstBackfillTurns` 的注释写的就是「phase **旧轮**补齐」。
 *     之前实现是 `sort((a,b)=>b-a)`（最新优先）⇒ 与意图相反，导致老轮永久饿死
 *     （c4b53b69 的 25 个失败组在 turn 6/7/10、08d4b5de 的 10 个在 turn 1，离线回填跑完一条没动）。
 *
 * @param {Array<{turn:number, hasFailure:boolean}>} candidates
 * @param {number} cap
 * @returns {number[]}
 */
export function pickBackfillTurns(candidates, cap) {
  const list = Array.isArray(candidates) ? candidates : [];
  const n = Number.isInteger(cap) && cap > 0 ? cap : 0;
  if (n === 0) return [];
  const failed = [];
  const rest = [];
  for (const c of list) {
    if (!c || !Number.isInteger(c.turn)) continue;
    (c.hasFailure ? failed : rest).push(c.turn);
  }
  failed.sort((a, b) => a - b);   // 失败组插队（组内同样最老优先）
  rest.sort((a, b) => a - b);     // 其余 FIFO：这就是「旧轮补齐」的本意
  return failed.concat(rest).slice(0, n);
}

/** Gst 容错计数（按修复级别）：diag 暴露，用来确认「容错真的在救」而不是只靠失败数没涨。 */
const gstRepairedCounts = {};

/** Gst 结算：解析失败/事实覆盖率不达标 → failed（该组退回逐 op 确定性折叠，fail-open）。 */
function finalizeGroupSummary(sessionId, key, material, config, ok, result, reason) {
  if (!ok) {
    return markGroupFailed(sessionId, key, config, 'run:' + String(reason ?? 'error'));
  }
  const text = result?.text;
  if (!result?.parsed || typeof text !== 'string' || text.trim() === '') {
    // 诊断（2026-10-11）：parse 是**终态**，重算常再次失败 ⇒ 必须能看到模型原始输出，
    // 否则永远只能看到两个字「parse」。取头部去换行后前 160 字。
    const rawOut = String(result?.rawText ?? text ?? '');
    const head = rawOut.replace(/\s+/g, ' ').trim().slice(0, 160);
    let parseWhy = '';
    try { parseWhy = jsonParseErrorOf(rawOut) ?? ''; } catch { parseWhy = ''; }
    const tail = rawOut.trim().slice(-60).replace(/\s+/g, ' ');
    const reason = head === '' ? 'parse:empty-output'
      : 'parse:' + (parseWhy ? parseWhy + ' | ' : '') + 'head=' + head + ' | tail=' + tail;
    return markGroupFailed(sessionId, key, config, reason);
  }
  let cov = { coverage: 1, total: 0, missing: 0, evaluated: false, newFacts: 0 };
  try {
    // minFacts 默认 4（2026-10-10 用户裁定）：事实总数 <4 的组只记指标、不做覆盖率判定，
    // 避免「2 条事实的小组少 1 条即判 0%」的抖动。
    const minFacts = Number.isInteger(config?.gstMinFacts) && config.gstMinFacts > 0 ? config.gstMinFacts : 4;
    cov = gstFactCoverage(material.map((m) => m.text), text, { minFacts, phaseLevelOnly: true });
  } catch { /* fail-open */ }
  // 覆盖率默认不设门：Gst 是有损压缩（handoff §9.4），
  // 「省略得对不对」由 later-use / taskSuccessDelta 离线验收，而不是内联覆盖率。
  const minCoverage = Number.isFinite(config?.gstMinFactCoverage) ? config.gstMinFactCoverage : 0;
  if (minCoverage > 0 && cov.evaluated && cov.coverage < minCoverage) {
    groupCache.set(sessionId, key, { status: 'failed', reason: 'fact-coverage:' + cov.coverage.toFixed(2)
      + ':' + String(cov.missing) + '/' + String(cov.total)
      + (Array.isArray(cov.missingSamples) && cov.missingSamples.length > 0 ? ':' + cov.missingSamples.join(',') : '') });
    return { status: 'failed', reason: 'fact-coverage' };
  }
  // 同 l2-run：evaluated === false（该组可核对事实 < gstMinFacts）时不做幻觉判定——没有基准就没有「新增」。
  if (cov.evaluated === true && Number.isInteger(cov.newFacts) && cov.newFacts > (Number.isInteger(config?.gstMaxNewFacts) ? config.gstMaxNewFacts : 0)) {
    groupCache.set(sessionId, key, { status: 'failed', reason: 'new-facts:' + cov.newFacts + (cov.newSamples?.length ? ':' + cov.newSamples.join(',') : '') });
    return { status: 'failed', reason: 'new-facts' };
  }
  // 「不收缩」判定（SPEC §1；2026-10-12 用户裁定：分母 = **该组各 op 的 L1 代码生成摘要**）：
  // 4B 产物不比输入小 ⇒ 这一步净增 token（信息还可能被有损改写）⇒ 判不合格、不替换材料。
  // 计为**计划内终态**（账本 skipped 灰，不告警——见 isDesignInternalPhaseReason）。
  const shrink = phaseShrinkOf(material, text);
  if (!shrink.shrinking) {
    groupCache.set(sessionId, key, { status: 'failed', reason: 'not-shrinking:' + shrink.framedTokens + '/' + shrink.materialTokens });
    return { status: 'failed', reason: 'not-shrinking' };
  }
  // 容错级别落库（2026-10-12）：让「4B 输出畸形被救回多少次、靠哪一级」变成可读读数，
  // 而不是只能靠「失败数没涨」间接推断。
  const repaired = result?.parsed?.repaired ?? null;
  if (typeof repaired === 'string' && repaired !== '') gstRepairedCounts[repaired] = (gstRepairedCounts[repaired] ?? 0) + 1;
  groupCache.set(sessionId, key, {
    status: 'done',
    repaired,
    summary: { rendered: text, source: 'gst-4b', affairs: result?.parsed?.affairs ?? null },
    chunks: result?.chunks ?? null,
    coverage: cov.coverage,
  });
  return { status: 'done' };
}

/**
 * 解析生产同源 phase 边界（Gst 与分层尾部保护共用同一口径；半透传守卫只在 Gst 侧告警一次）。
 * @param {object} config 插件配置
 * @returns {{mode:'offline'|'causal', causal:object, guard:boolean, reason:string}}
 */
function resolveGroupBoundary(config) {
  return resolveCausalBoundary({
    mode: config?.phaseBoundaryMode,
    causal: {
      entry: config?.phaseBoundaryEntry,
      lag: config?.phaseBoundaryLag,
      chain: config?.phaseBoundaryChain,
      pressure: config?.phaseBoundaryPressure,
    },
    refineBoundarySource: config?.refineBoundarySource,
    // refineChain/refinePressure 尚非 schema 键（§5-G3 选项 (a) 后续工作包）⇒ 仅只读探测。
    refineCausal: config?.refineChain !== undefined || config?.refinePressure !== undefined
      ? { chain: config?.refineChain, pressure: config?.refinePressure }
      : null,
  });
}

/**
 * 折叠前沿（foldFrontier）：L1 已经动过的最大轮号。
 *   = max{ op.turn | op 已被 L1 折叠（key ∈ foldedKeys），或 op 的全部节点已不在 surface }。
 * 无任何已折/已消失的 op ⇒ -Infinity（L2 一律不放行）。
 * 供 makeL2TurnGate 与 diag（turnFrontier）共用，避免两处口径漂移。
 *
 * @param {object} state 操作块投影 state
 * @param {Set<string>|null} foldedKeys 已折叠 op 键
 * @param {Set<number>|null} surfaceSeqs 当前 surface 节点 seq 集
 * @returns {number} 前沿轮号；-Infinity 表示无
 */
export function l2FoldFrontier(state, foldedKeys = null, surfaceSeqs = null) {
  let foldFrontier = -Infinity;
  for (const op of Array.isArray(state?.operations) ? state.operations : []) {
    if (!hasToolSteps(op)) continue;
    const turn = Number(op.turn);
    if (!Number.isInteger(turn)) continue;
    const key = typeof op.key === 'string' ? op.key : String(turn) + ':' + String(op.operationId);
    const folded = typeof foldedKeys?.has === 'function' && foldedKeys.has(key) === true;
    let gone = false;
    if (!folded && surfaceSeqs && typeof surfaceSeqs.has === 'function') {
      const seqs = blockSeqsOf(op);
      gone = seqs.length > 0 && seqs.every((s) => surfaceSeqs.has(s) !== true);
    }
    if ((folded || gone) && turn > foldFrontier) foldFrontier = turn;
  }
  return foldFrontier;
}

/**
 * L2 轮资格门（2026-10-15 用户裁定：只看「L1 已越过该轮」）。
 *
 * 判据：foldFrontier > t.turnFrom 才放行（更晚轮已有被 L1 折叠的 op）。
 * 不判该轮自身 op 是否闭合、不判摘要队列——若要求「该轮全部 op 闭合」，遇到永不闭合的 op
 * 会把整轮永久判死并截断 run（10-09 l1-not-complete 同类故障）。
 * 「前面轮次是候选」由 planTurnFold 的连续 run/就绪前缀保证，不在本门里重复判。
 *
 * @param {object} state 操作块投影 state
 * @param {string} sessionId （保留签名；本判据不需要）
 * @param {Set<string>|null} foldedKeys 已折叠 op 键（foldedKeysOf）
 * @param {Set<number>|null} surfaceSeqs 当前 surface 节点 seq 集
 * @returns {(t:object)=>{ok:boolean,reason?:string}}
 */
export function makeL2TurnGate(state, sessionId, foldedKeys = null, surfaceSeqs = null) {
  void sessionId;
  const foldFrontier = l2FoldFrontier(state, foldedKeys, surfaceSeqs);
  return (t) => {
    if (!t || !Number.isInteger(t.turnFrom)) return { ok: false, reason: 'unknown-turn' };
    return t.turnFrom < foldFrontier ? { ok: true } : { ok: false, reason: 'l1-not-past' };
  };
}

/**
 * Gst 编排：闭合 op → 按 turn 分组 → 成员 Fct 全就绪的组入队 4B。
 * 本函数只入队与消费已就绪项（不等待 4B）；任何异常 fail-open 返回统计。
 */
/** 构建「op 材料解析器」（2026-10-10 实测定案）：
 *  L1 结果 = op 摘要 + 该 op 位置上的**替换事件正文**。原 seq 早已不在表层，但替换事件
 *  （ca-op-slim 折叠 / 宿主裁剪 / 宿主压缩）都在表层且自带 surfaceOp{op:'replace',startSeq,endSeq}
 *  ⇒ 从表层节点建 range→seq 反查表即可 100% 找回（实测 287 个 op：31 自身在表层、256 经替换找回、0 消失）。
 *  @param {object} session dsh Session
 *  @returns {{residualOf:(op:object)=>string}}
 */
function buildOpMaterialResolver(session) {
  const surfaceSeqs = new Set(Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []);
  const events = (() => {
    try { if (typeof session?.snapshotEvents === 'function') { const a = session.snapshotEvents(); if (Array.isArray(a)) return a; } } catch { /* ignore */ }
    try { if (typeof session?.ownEvents === 'function') { const a = session.ownEvents(); if (Array.isArray(a)) return a; } } catch { /* ignore */ }
    return Array.isArray(session?.events) ? session.events : [];
  })();
  // 替换表必须建自**全量事件**（不只表层）：替换的替换（嵌套）会让中间替换事件离开表层。
  // 同一 seq 取**最新**（seq 最大）的替换；解析时沿链上溯到第一个仍在表层的节点。
  const replOfSeq = new Map();
  for (const evt of events) {
    const opMeta = evt && evt.surfaceOp;
    if (!opMeta || opMeta.op !== 'replace') continue;
    // 首选 sourceEventSeqs（作者给出的**完整被遮蔽节点清单**）：表层顺序 ≠ seq 顺序，
    // 一次替换的 [startSeq..endSeq] 可能是「倒序」区间（实测事件 5347: range=[2333–1424]，
    // 因为区间首节点是后追加的折叠消息、末节点是更早的原文），按数值区间枚举会漏掉中间节点。
    const src = Array.isArray(evt.sourceEventSeqs) ? evt.sourceEventSeqs : null;
    if (src && src.length > 0) {
      for (const s of src) {
        if (!Number.isInteger(s)) continue;
        const prev = replOfSeq.get(s);
        if (prev === undefined || evt.seq > prev) replOfSeq.set(s, evt.seq);
      }
      continue;
    }
    const a = Number(opMeta.startSeq);
    const b = Number(opMeta.endSeq);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) continue;
    for (let s = a; s <= b; s += 1) {
      const prev = replOfSeq.get(s);
      if (prev === undefined || evt.seq > prev) replOfSeq.set(s, evt.seq);
    }
  }
  const resolveSeq = (seq) => {
    let cur = seq;
    for (let i = 0; i < 8 && !surfaceSeqs.has(cur); i += 1) {
      const next = replOfSeq.get(cur);
      if (!Number.isInteger(next) || next === cur) break;
      cur = next;
    }
    return cur;
  };
  const textOfSurfaceSeq = (seq) => {
    const evt = typeof session?.eventAt === 'function' ? session.eventAt(seq) : null;
    if (!evt) return '';
    const msg = evt.data?.message ?? evt.data;
    const text = msg ? messageTextOf(msg) : '';
    return typeof text === 'string' ? text : '';
  };
  const residualOf = (op) => {
    const parts = [];
    const seenTexts = new Set();
    try {
      for (const seq of blockSeqsOf(op)) {
        const target = surfaceSeqs.has(seq) ? seq : resolveSeq(seq);
        if (!surfaceSeqs.has(target)) continue;
        const text = textOfSurfaceSeq(target);
        if (typeof text === 'string' && text.trim() !== '' && !seenTexts.has(text)) { seenTexts.add(text); parts.push(text); }
      }
    } catch { /* fail-open：取不到残余就不贡献材料 */ }
    return parts.join('\n');
  };
  return { residualOf, resolveSeq };
}

/**
 * L2 压缩产物存货（纯函数，2026-10-14）。
 *
 * §28.16 原把 native/l2 两条线的 used 留给「dock host 补读」；但 dock 只**透传**插件发布的值
 * （dsh-wide-dock src/ca-levels-host.ts 逐键读出），没有任何一侧去补 ⇒ 两条线恒 t=0/used=0 ⇒ 界面不显示。
 * L2 线的产物是**本插件自己写进 surface 的**（`[轮摘要 turn …]` 摘要消息，见 renderTurnSummary /
 * renderTurnBlockFromRecord），不需要平台侧信息 ⇒ 就地可算，不必外求。
 * @param {Set<number>|Array<number>} surfaceSeqs 表层节点 seq
 * @param {Array<object>} events 全量事件（session.snapshotEvents() / ownEvents()）
 * @returns {number} token 之和（口径 estimateTextTokens，与其余各线一致）
 */
export function l2StockTokensOf(surfaceSeqs, events) {
  const surface = surfaceSeqs instanceof Set ? surfaceSeqs : new Set(Array.isArray(surfaceSeqs) ? surfaceSeqs : []);
  if (surface.size === 0) return 0;
  let total = 0;
  for (const evt of (Array.isArray(events) ? events : [])) {
    if (!evt || !surface.has(evt.seq)) continue;
    const text = messageTextOf(evt);
    if (typeof text === 'string' && text.startsWith('[轮摘要 turn ')) total += estimateTextTokens(text);
  }
  return total;
}

/** 从会话对象取表层 seq 与事件，喂给纯函数（IO 边界）。 */
function l2StockTokens(session) {
  try {
    const surfaceSeqs = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
    if (surfaceSeqs.length === 0) return 0;
    const events = (() => {
      try { const a = session?.snapshotEvents?.(); if (Array.isArray(a)) return a; } catch { /* ignore */ }
      try { const a = session?.ownEvents?.(); if (Array.isArray(a)) return a; } catch { /* ignore */ }
      return Array.isArray(session?.events) ? session.events : [];
    })();
    return l2StockTokensOf(surfaceSeqs, events);
  } catch { return 0; }
}

/**
 * L2 逐轮缓存条目 → 账本 {status, reason}（纯函数；2026-10-11 §5-4 修映射）。
 *
 * reason 语义严格 = 「为什么是这个状态」：
 *   - summarized 且 4B 成功 → 无原因（null）；deterministic 是**兜底**，触发因加 `fallback:` 前缀；
 *   - pending 尚无结果 ⇒ 不写原因（缓存里的历史兜底因不得冒充 pending 的原因）；
 *   - failed → 原样保留失败因。
 * 历史错位（summarized/parse、pending/parse）正是「把上一步的兜底因当成当前状态的原因」。
 * @param {{status?:string, reason?:string|null, attempts?:number, repaired?:string|null}} entry turnCache 条目
 * @param {{turnSummaryMaxAttempts?:number}} [config] 插件配置（attempts 判据用）
 * @returns {{status:'summarized'|'failed'|'pending'|'skipped', reason:string|null}}
 */
export function l2LedgerStatusReason(entry, config = {}) {
  // 分级（2026-10-12 用户裁定）：可重试的失败 ⇒ pending（不是橙色）；计划内终态（degenerate:* / fragment:*）
  // ⇒ skipped（保留原因）；只有计划外且重试预算耗尽才是 failed。
  if (entry?.status === 'failed') {
    const maxAttempts = Number.isInteger(config?.turnSummaryMaxAttempts) && config.turnSummaryMaxAttempts >= 0 ? config.turnSummaryMaxAttempts : 3;
    const attempts = Number.isInteger(entry?.attempts) ? entry.attempts : 1;
    if (Number.isInteger(entry?.attempts) && attempts < maxAttempts) {
      return { status: 'pending', reason: 'retry:' + attempts + '/' + maxAttempts + ':' + String(entry.reason ?? 'failed') };
    }
    if (/^(degenerate|fragment)/.test(String(entry.reason ?? ''))) {
      return { status: 'skipped', reason: entry.reason ?? null };
    }
  }
  const status = (entry?.status === 'done' || entry?.status === 'deterministic') ? 'summarized'
    : entry?.status === 'failed' ? 'failed' : 'pending';
  const base = status === 'summarized'
    ? (entry?.status === 'deterministic' ? 'fallback:' + String(entry?.reason ?? 'deterministic') : (entry?.reason ?? null))
    : status === 'failed' ? (entry?.reason ?? null) : null;
  // 容错级别（2026-10-12）：summarized 但输出是被修复过的 ⇒ 标出来，让「容错是否真在救」可读。
  const reason = (status === 'summarized' && typeof entry?.repaired === 'string' && entry.repaired !== '')
    ? (base ? base + '+repaired=' + entry.repaired : 'repaired=' + entry.repaired)
    : base;
  return { status, reason };
}

/** phase 组的「计划内终态」原因（不该作为橙色失败暴露）：幻觉门/覆盖率门/空轮/超时。 */
export function isDesignInternalPhaseReason(reason) {
  const r = String(reason ?? '');
  return /^(new-facts|fact-coverage|degenerate|gst-timeout|not-shrinking)\b/.test(r) || r === 'gst-timeout';
}

/**
 * phase 组的账本状态/原因（2026-10-12 用户裁定：**可重试的尝试不该显示成失败**，更不该是橙色）。
 *   - done → summarized
 *   - failed 但重试预算未用尽 → **pending**（reason 前缀 retry:n/max:），UI 上是"还在跑"而非"出错"
 *   - failed 且属计划内终态（幻觉门/覆盖率/空轮/超时）→ **skipped**（保留原因，便于溯源）
 *   - 其余 failed（计划外且重试耗尽）→ failed（唯一的橙色来源）
 * @param {{status?:string, reason?:string|null, attempts?:number, repaired?:string|null}|null} entry groupCache 条目
 * @param {object} config 插件配置
 * @returns {{status:'summarized'|'pending'|'skipped'|'failed', reason:string|null}}
 */
export function phaseLedgerStatusReason(entry, config = {}) {
  const reason = entry?.reason ?? (entry?.repaired ? 'repaired=' + entry.repaired : null);
  if (!entry) return { status: 'pending', reason: null };
  if (entry.status === 'done') return { status: 'summarized', reason };
  if (entry.status === 'pending') return { status: 'pending', reason: null };
  if (entry.status !== 'failed') return { status: 'skipped', reason };
  const maxAttempts = Number.isInteger(config?.gstMaxRetryAttempts) && config.gstMaxRetryAttempts >= 0 ? config.gstMaxRetryAttempts : 3;
  const attempts = Number.isInteger(entry.attempts) ? entry.attempts : 1;
  if (Number.isInteger(entry.attempts) && attempts >= 1 && attempts <= maxAttempts) {
    return { status: 'pending', reason: 'retry:' + attempts + '/' + maxAttempts + ':' + String(entry.reason ?? 'failed') };
  }
  if (isDesignInternalPhaseReason(entry.reason)) return { status: 'skipped', reason };
  return { status: 'failed', reason };
}

/**
 * 写处理记录表（2026-10-10 用户裁定）：L1 / phase / L2 三层各写「状态 + 原因 + 区间」。
 * 只记状态，不写正文；节流 5s/会话；整体 fail-open。
 * @returns {{rows:number, error:string|null}}
 */
/** 对话留档节流（5s/会话，与账本同档） */
const DIALOG_MIN_INTERVAL_MS = 5000;
const lastDialogueAtBySession = new Map();

/**
 * turn 级对话留档：把会话事件流里的「用户指令 + LLM 正文」写进 turn_stream。
 *
 * 为什么独立于摘要链：实测 ca_topics.db 全库没有任何一处保存对话正文（turn_stream 的 user/fin 行是
 * hermes 时代的空壳，llm_calls 只存字符数）。L2 摘要在 turn 21 回显 prompt 示例时，库里没有可比对的
 * ground truth，编造内容一路进了上下文。原文保真是底线，不能挂在「L2 是否成功」上。
 *
 * 写入纪律：**只增不改**（INSERT OR IGNORE，seq = 原事件 seq）——重放/重算都不改写既有原文。
 * fail-open：库不可用只 warn 一次，不阻塞会话主流程。
 */
function persistTurnDialogue({ session, sessionId, config, log }) {
  const out = { rows: 0, chars: 0, error: null };
  try {
    if (String(config?.turnDbPath ?? '') === '') return out;
    if (config?.turnDialoguePersistEnabled === false) return out;
    const now = Date.now();
    if (now - (lastDialogueAtBySession.get(sessionId) ?? 0) < DIALOG_MIN_INTERVAL_MS) return out;
    lastDialogueAtBySession.set(sessionId, now);
    const rows = dialogueRowsOf(eventsOf(session));
    if (rows.length === 0) return out;
    const writer = turnDbWriterFor(config, log);
    out.rows = typeof writer?.writeDialogue === 'function' ? writer.writeDialogue({ sessionId, rows }) : 0;
    out.chars = dialogueStatsOf(rows).chars;
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e);
  }
  return out;
}

function persistSlimLedger({ session, sessionId, state, config, stats }) {
  const out = { rows: 0, error: null };
  try {
    const writer = ensureLedger(config);
    if (!writer) return out;
    const now = Date.now();
    const last = lastLedgerAtBySession.get(sessionId) ?? 0;
    if (now - last < LEDGER_MIN_INTERVAL_MS) return out;
    lastLedgerAtBySession.set(sessionId, now);
    const resolver = buildOpMaterialResolver(session);
    const rows = [];
    // ── 区域观测（P0-1 W2）：本步落地的区域按 op 键/轮号 join 到对应行 ────────────────
    // 只有真正 replace 过的区域才有 region_key/R/S/A1；缺就写 NULL，绝不写 0 冒充读数。
    const sessionStep = Number.isInteger(stats?.sessionStep) ? stats.sessionStep : null;
    const l1RegionByKey = new Map();
    for (const r of (Array.isArray(stats?.regions) ? stats.regions : [])) {
      if (typeof r?.key === 'string' && r.key !== '') l1RegionByKey.set(r.key, r);
    }
    const l2Regions = Array.isArray(stats?.l2?.regions) ? stats.l2.regions : [];
    const l2RegionOfTurn = (turn) => {
      if (!Number.isInteger(turn)) return null;
      for (const r of l2Regions) {
        if (Number.isInteger(r?.turnFrom) && Number.isInteger(r?.turnTo) && turn >= r.turnFrom && turn <= r.turnTo) return r;
      }
      return null;
    };
    // ── L1：逐 op（summarized = 有 done 摘要；residual = 无摘要但可取回残余；vanished = 两者皆无）──
    for (const op of closedToolOperations(state)) {
      const ref = String(op.turn) + ':' + String(op.operationId);
      const entry = summaryCache.get(sessionId, { turn: op.turn, operationId: op.operationId });
      let status = 'pending';
      let reason = entry?.reason ?? null;
      if (entry && entry.status === 'done') status = 'summarized';
      else if (entry && entry.status === 'failed') status = 'failed';
      else if (entry && entry.status === 'pending') status = 'pending';
      else {
        const residual = resolver.residualOf(op);
        status = residual.trim() !== '' ? 'residual' : 'vanished';
        reason = residual.trim() !== '' ? 'shadowed' : 'no-material';
      }
      const seqs = blockSeqsOf(op);
      // ④(a)（2026-10-12）：填上材料/成文/节省三列——此前列建了但调用方从没传值，
      // 账本 6957 行全是 0，导致「这次折叠到底省了多少 / 有没有反而变长」事后无从核对。
      const l1Material = (() => { try { return opGroupMaterial(op).tokens; } catch { return 0; } })();
      const l1Framed = entry?.status === 'done' && entry?.summary?.rendered
        ? estimateTextTokens(String(entry.summary.rendered)) : 0;
      const l1Region = l1RegionByKey.get(ref) ?? null;
      rows.push(toLedgerRow({ sessionId, layer: 'L1', ref, status, reason,
        materialTokens: l1Material, framedTokens: l1Framed, savingTokens: l1Framed > 0 ? l1Material - l1Framed : 0,
        seqStart: seqs[0] ?? null, seqEnd: seqs[seqs.length - 1] ?? null, at: now,
        sessionStep,
        regionKey: l1Region?.regionKey ?? null, rTokens: l1Region?.r ?? null,
        sTokens: l1Region?.s ?? null, a1Tokens: l1Region?.a1 ?? null, path: l1Region?.path ?? null }));
    }
    // ── phase：逐组 ──
    for (const g of (Array.isArray(stats?.gst?.groups) ? stats.gst.groups : [])) {
      const key = groupKeyOf(sessionId, g);
      const entry = groupCache.get(sessionId, key);
      const status = entry?.status === 'done' ? 'summarized'
        : entry?.status === 'failed' ? 'failed'
          : entry?.status === 'pending' ? 'pending' : 'skipped';
      const mapped = phaseLedgerStatusReason(entry, config);
      const phaseStatus = entry?.status === 'done' ? status : mapped.status;
      const phaseReason = mapped.reason;
      // ④(a)：材料 = 组原文 token（分组器已算好 g.tokens）；成文 = phase 摘要文本 token（折叠口径）。
      const phaseMaterial = Number.isFinite(g.tokens) ? Math.round(g.tokens) : 0;
      const phaseFramed = entry?.status === 'done' && entry?.summary?.rendered
        ? estimateFoldTextTokens(String(entry.summary.rendered)) : 0;
      rows.push(toLedgerRow({ sessionId, layer: 'phase', ref: key, status: phaseStatus, reason: phaseReason,
        materialTokens: phaseMaterial, framedTokens: phaseFramed,
        savingTokens: phaseFramed > 0 ? phaseMaterial - phaseFramed : 0,
        seqStart: g.startSeq ?? null, seqEnd: g.endSeq ?? null, at: now }));
    }
    // ── L2：逐轮（缓存状态 + 本步 skip 原因）──
    const seenTurns = new Set();
    for (const e of turnCache.list(sessionId)) {
      seenTurns.add(e.turn);
      const { status, reason } = l2LedgerStatusReason(e);
      // ④(a)：turn 缓存条目本就带 materialTokens/framedTokens（l2-run 写入），此前只是没往账本传。
      const l2Material = Number.isFinite(e.materialTokens) ? Math.round(e.materialTokens) : 0;
      const l2Framed = Number.isFinite(e.framedTokens) ? Math.round(e.framedTokens) : 0;
      const l2Region = l2RegionOfTurn(e.turn);
      rows.push(toLedgerRow({ sessionId, layer: 'L2', ref: String(e.turn), status, reason,
        materialTokens: l2Material, framedTokens: l2Framed,
        savingTokens: l2Framed > 0 ? l2Material - l2Framed : 0, at: now,
        sessionStep,
        regionKey: l2Region?.regionKey ?? null, rTokens: l2Region?.r ?? null,
        sTokens: l2Region?.s ?? null, a1Tokens: null, path: l2Region?.path ?? null,
        l2Outcome: l2Region?.l2Outcome ?? (stats?.l2?.outcome ?? null),
        l2Rollback: stats?.l2?.rollback ?? null, n1Obs: l2Region?.n1Obs ?? null }));
    }
    for (const sk of (Array.isArray(stats?.l2?.skipped) ? stats.l2.skipped : [])) {
      if (!Number.isInteger(sk?.turn) || seenTurns.has(sk.turn)) continue;
      rows.push(toLedgerRow({ sessionId, layer: 'L2', ref: String(sk.turn), status: 'skipped', reason: sk.reason ?? null, at: now }));
    }
    // turn 层输入准备的终态跳过（确定性、幂等、无重试）——单独可见，免得「这轮为什么一直没有摘要」无从查
    for (const sk of (Array.isArray(stats?.l2Summary?.materialSkipped) ? stats.l2Summary.materialSkipped : [])) {
      if (!Number.isInteger(sk?.turn) || seenTurns.has(sk.turn)) continue;
      rows.push(toLedgerRow({ sessionId, layer: 'L2', ref: String(sk.turn), status: 'skipped', reason: sk.reason ?? null, at: now }));
    }
    out.rows = writer.upsert(rows);
    out.error = writer.error;
  } catch (error) {
    out.error = msgOf(error).slice(0, 200);
  }
  return out;
}

function scheduleGroupSummaries(ctx, config, log, queue, session, state, sessionId, suppressions = null, opts = {}) {
  const out = { groups: [], total: 0, enqueued: 0, ready: 0, failed: 0, skipped: 0, vanishedOps: 0, skippedVanished: 0, error: null };
  try {
    const allClosed = (Array.isArray(state?.operations) ? state.operations : []).filter((op) => op?.closed === true);
    // 2026-10-10 用户裁定（phase→turn 两级）：Gst 不只覆盖最近两轮——**已闭合但尚无 phase 分组的旧轮**
    // 也要补（每次最多 2 轮，从新到旧），否则旧轮没有 phase，turn 摘要只能吃整轮原文（巨轮必超限）。
    const boundaryForTurn = resolveGroupBoundary(config);
    // 轮锚点（2026-10-11 修正）：turn/end 会把投影 state.turn 置回 null（op-view.applyTurnEnd）⇒
    // **已结束/空闲的会话**在离线回填里 cur=null，补铺窗口被整段跳过、recent 退化成「全部闭合 op」，
    // 分组按 turn 升序入队 ⇒ 每次进程重启都从 turn 1 重来，旧会话永远只铺出最早几轮
    // （实测 session-20614d8c：affair 在 turn 67–89，phase 却反复只写出 1–8）。锚点缺失时取最大闭合轮号。
    const anchorTurn = Number.isInteger(state?.turn)
      ? state.turn
      : (allClosed.length > 0
        ? allClosed.reduce((m, op) => (Number.isInteger(op?.turn) && op.turn > m ? op.turn : m), 0)
        : null);
    // 只分组最近几轮：折叠发生在轮末，久远未折块已被 deadKeys/skipKeys 剪枝，全量分组是浪费。
    const recent = anchorTurn !== null ? allClosed.filter((op) => op.turn >= anchorTurn - 2) : allClosed;
    // 半透传守卫（DESIGN-D3 §5-G3 / E1）：Gst 侧 causal 分叉参数非默认、而 refine 侧同为 causal 源
    // 却未显式同参 ⇒ 拒绝启用（强制降级 offline）。默认 offline 时本步恒为放行，stats 形状不变。
    const { residualOf: residualOfOp } = buildOpMaterialResolver(session);
    const boundary = resolveGroupBoundary(config);
    if (boundary.guard) {
      out.boundaryGuard = { reason: boundary.reason };
      degrade('gst-pass-through', 'Gst phase 半透传守卫：' + boundary.reason);   // 计划内降级，不告警
    }
    try {
      const cur = anchorTurn;
      if (cur !== null) {
        const byTurn = new Map();
        for (const op of allClosed) { if (op.turn < cur) { if (!byTurn.has(op.turn)) byTurn.set(op.turn, []); byTurn.get(op.turn).push(op); } }
        const candidates = [];
        for (const [turn, opsOfTurn] of byTurn) {
          let gs = [];
          try { gs = planClosedGroups(opsOfTurn, { budgetTokens: config?.gstGroupBudgetTokens, phaseBoundaryMode: boundaryForTurn.mode, causal: boundaryForTurn.causal }); } catch { gs = []; }
          if (gs.length === 0) continue;
          const keys = gs.map((g) => groupKeyOf(sessionId, g));
          if (!keys.some((k) => !groupCache.get(sessionId, k))) continue;         // 该轮 phase 已铺齐
          const hasFailure = keys.some((k) => groupCache.get(sessionId, k)?.status === 'failed');
          candidates.push({ turn, hasFailure });
        }
        const backfillCap = Number.isInteger(config?.gstBackfillTurns) && config.gstBackfillTurns >= 0
          ? config.gstBackfillTurns : 2;
        const picked = pickBackfillTurns(candidates, backfillCap);
        const extra = new Set(picked);
        if (extra.size > 0) {
          const inRecent = new Set(recent.map((op) => op.turn));
          for (const op of allClosed) if (extra.has(op.turn) && !inRecent.has(op.turn)) recent.push(op);
          out.backfillTurns = picked;
        }
      }
    } catch { /* fail-open：补 phase 失败不影响近期分组 */ }
    out.groups = planClosedGroups(recent, {
      budgetTokens: config?.gstGroupBudgetTokens,
      phaseBoundaryMode: boundary.mode,
      causal: boundary.causal,
    });
    // P1 采纳：det2 已采纳的 M → 把相邻两组并成一个组（边界抑制），随后照常入队/结算/整组折叠。
    // 必须在**入队之前**合并，否则合并组没有组摘要（coalesceGroupFolds 只认 done 的组）。
    if (Array.isArray(suppressions) && suppressions.length > 0 && out.groups.length > 0) {
      const res = applyRefineSuppressions(out.groups, suppressions, { maxGroupTokens: config?.refineApplyMaxGroupTokens });
      out.groups = res.groups;
      out.suppress = { applied: res.applied, skipped: res.skipped, results: res.results };
    }
    out.total = out.groups.length;
    const deferKeys = new Set();
    for (let gi = 0; gi < out.groups.length; gi += 1) {
      const group = out.groups[gi];
      const key = groupKeyOf(sessionId, group);
      let entry = groupCache.get(sessionId, key);
      // 有界重试（2026-10-12 用户裁定）：**run/parse 类失败不再视为终态**。
      // 只有带 attempts 的失败（run: / parse:）才重试；事实门（new-facts / fact-coverage）与 gst-timeout
      // 不带 attempts ⇒ 保持终态——幻觉是内容判定，重试同 prompt 无意义（temperature 0.1 近确定性）。
      if (entry && entry.status === 'failed' && Number.isInteger(entry.attempts)) {
        const maxAttempts = Number.isInteger(config?.gstMaxRetryAttempts) && config.gstMaxRetryAttempts >= 0 ? config.gstMaxRetryAttempts : 3;
        if (entry.attempts <= maxAttempts && Date.now() >= (entry.retryAt ?? 0)) {
          entry = undefined;
          out.retryEnqueued = (out.retryEnqueued ?? 0) + 1;
        }
      }
      if (!entry) {
        const rawMaterial = collectGroupMaterial(group, sessionId, summaryCache, { residualOf: residualOfOp });
        // 文档 §16.6：Gst 的判据只有「不得编造标识」；材料缺失的成员**不进 prompt**（占位符只作账本/diag 信号），
        // 否则模型会拿占位符当题材编故事（实测）。
        const material = Array.isArray(rawMaterial) ? rawMaterial.filter((x) => x.vanished !== true) : rawMaterial;
        // 护栏（2026-10-10）：真实材料太少（全是「材料缺失」占位符）⇒ 跳过该组，不烧 4B、不落库。
        // 判据必须读 **未 filter 的原数组**：realMembers/realChars/vanished 是 collectGroupMaterial 挂的
        // 非枚举属性，filter 会新建数组丢掉它们 ⇒ `(realChars ?? 0) < 200` 恒真、所有组被判 noMaterial
        // （2026-10-11 修正；曾致 2026-10-10T15:10Z 起 gstEnqueued 恒 0、phase 全停摆）。见 classifyGroupMaterial。
        const mat = classifyGroupMaterial(rawMaterial);
        if (mat.skip === 'all-vanished') { out.skippedVanished += 1; out.skipped += 1; continue; }
        if (mat.skip === 'no-material') {
          out.skipped += 1;
          out.noMaterial = (out.noMaterial ?? 0) + 1;
          continue;
        }
        if (mat.vanished > 0) out.vanishedOps += mat.vanished;
        if (!material) { out.skipped += 1; continue; }
        // 组间 carry（2026-10-10 用户裁定：在 phase 生成**之前**做）：把上一组的成品结论作为
        // 本组上下文，让 4B 不重复已述背景、只写新增/变化。上一组未就绪则不 carry（fail-open）。
        let carry = '';
        if (gi > 0) {
          const prev = groupCache.get(sessionId, groupKeyOf(sessionId, out.groups[gi - 1]));
          if (prev && prev.status === 'done' && typeof prev.summary?.rendered === 'string') carry = prev.summary.rendered;
        }
        // 语境头（目标 + 首 op 线索）：仅供理解语境，4B 被明确要求不复述。
        const contextHead = typeof opts.contextHeadOf === 'function' ? String(opts.contextHeadOf(group.turn) ?? '') : '';
        const queued = queue.enqueue({
          key: 'gst:' + key,
          material,
          carry,
          contextHead,
          finalize: ({ ok, result, reason }) => finalizeGroupSummary(sessionId, key, material, config, ok, result, reason),
          meta: { sessionId, turn: group.turn, ops: group.opKeys },
        });
        if (queued) {
          out.enqueued += 1;
          entry = groupCache.set(sessionId, key, { status: 'pending', pendingTurn: state?.turn });
        }
      }
      if (!entry) continue;
      if (entry.status === 'done') { out.ready += 1; continue; }
      if (entry.status === 'failed') { out.failed += 1; continue; }
      // pending：本轮不许逐 op 折，等组摘要就绪后整组折；超过 2 轮仍未好 → 转 failed，放行逐 op。
      const age = Number.isInteger(state?.turn) && Number.isInteger(entry.pendingTurn) ? state.turn - entry.pendingTurn : 0;
      if (age >= 2) {
        groupCache.set(sessionId, key, { status: 'failed', reason: 'gst-timeout' });
        out.failed += 1;
        continue;
      }
      for (const k of group.opKeys) deferKeys.add(k);
    }
    out.deferKeys = deferKeys;
  } catch (error) {
    out.error = msgOf(error);
    degrade('gst-orchestration', 'Gst 编排失败（退回逐 op）：' + out.error);   // 计划内降级，不告警
  }
  return out;
}

/**
 * D3 影子记录编排（**只算不生效**）：已封闭轮的闭合 op → 两套边界索引 → 追加 JSONL。
 * 契约见 DESIGN-detector-d3-shadow-2026-10-07 §3（口径）、§5（schema）、§6（fail-open/去重/轮次）。
 *
 * 纪律：只读 `state`/`config`；不写会话事件、不改投影 state、不碰任何生产缓存/队列；
 * 整体 try/catch（fail-open 不变量）：任何异常只落在返回对象 `error` 字段，不阻塞 pre-step。
 * 去重「先写后标记」：写盘失败不标记 ⇒ 下一 pre-step 自然重试（最坏是可检测的重复行，而非静默丢行）。
 *
 * @param {object} config 插件配置（读 phaseBoundaryShadowLogPath / phaseBoundary* 口径）
 * @param {object} log 命名日志
 * @param {object} state 投影 op state
 * @param {string} sessionId 会话 id
 * @returns {{turns:number, written:number, error:string|null}} turns=本轮入选（未写过）的封闭轮数
 */
function recordPhaseBoundaryShadow(config, log, state, sessionId) {
  const out = { turns: 0, written: 0, error: null };
  try {
    const path = typeof config?.phaseBoundaryShadowLogPath === 'string' ? config.phaseBoundaryShadowLogPath : '';
    if (path === '') return out;
    const ops = Array.isArray(state?.operations) ? state.operations : [];
    // 轮封闭性（DESIGN §3.1-4/§6.3）：state.turn 为整数 = 当前轮（材料可变 ⇒ 不记）；
    // turn/end 后 state.turn=null ⇒ Infinity ⇒ 所有已闭合轮都可记。
    const currentTurn = Number.isInteger(state?.turn) ? state.turn : Infinity;
    const written = shadowWrittenOf(sessionId);
    const pending = [];
    const seen = new Set();
    for (const op of ops) {
      if (op?.closed !== true || !Number.isInteger(op.turn)) continue;
      if (op.turn >= currentTurn || seen.has(op.turn)) continue;
      seen.add(op.turn);
      if (written.has(shadowKeyOf(sessionId, op.turn))) continue; // 短路在材料构造之前（§6.3）
      pending.push(op.turn);
    }
    pending.sort((a, b) => a - b);
    out.turns = pending.length;
    if (pending.length === 0) return out;
    // 生产边界来源 = resolveCausalBoundary **解析后** mode（守卫命中 ⇒ 降级 offline 且记 prodGuard）；
    // 与 Gst 入口同参同判（DESIGN §3.2 / §10.1-K7）。
    const boundary = resolveCausalBoundary({
      mode: config?.phaseBoundaryMode,
      causal: {
        entry: config?.phaseBoundaryEntry,
        lag: config?.phaseBoundaryLag,
        chain: config?.phaseBoundaryChain,
        pressure: config?.phaseBoundaryPressure,
      },
      refineBoundarySource: config?.refineBoundarySource,
      refineCausal: config?.refineChain !== undefined || config?.refinePressure !== undefined
        ? { chain: config?.refineChain, pressure: config?.refinePressure }
        : null,
    });
    const at = new Date().toISOString();
    // 参数载体（DESIGN §5 `shadows[].params` 冻结四键）：值取本轮生效 config（缺键回默认）。
    const shadowParams = {
      entry: numOr(config?.phaseBoundaryEntry, DEFAULT_CAUSAL_BOUNDARY.entry),
      lag: numOr(config?.phaseBoundaryLag, DEFAULT_CAUSAL_BOUNDARY.lag),
      chain: numOr(config?.phaseBoundaryChain, DEFAULT_CAUSAL_BOUNDARY.chain),
      pressure: numOr(config?.phaseBoundaryPressure, DEFAULT_CAUSAL_BOUNDARY.pressure),
    };
    const rows = [];
    for (const turn of pending) {
      const material = collectTurnMaterial(ops, turn);
      if (material.length === 0) continue; // 空轮不落（schema 不变量 ops ≥ 1）
      rows.push(buildShadowRecord({
        sessionId, turn, material,
        config: shadowParams,
        prodSource: boundary.mode,
        prodGuard: boundary.guard === true,
        at,
      }));
    }
    if (rows.length === 0) return out;
    const res = writePhaseBoundaryShadow(config, rows);
    if (res.error !== '') {
      out.error = res.error;
      if (log?.warn) log.warn('ca-op-slim 影子写盘失败（fail-open，不标记 ⇒ 下轮重试）：' + res.error);
      return out;
    }
    for (const row of rows) written.add(shadowKeyOf(sessionId, row.turn));
    out.written = res.written;
  } catch (error) {
    out.error = msgOf(error).slice(0, 200);
    if (log?.warn) log.warn('ca-op-slim 影子记录失败（fail-open，主链不受影响）：' + out.error);
  }
  return out;
}

/**
 * 精炼轮兜底·影子档（P0）：组装材料 → 纯代码档精炼 → 只写 stats/diag/账本，**不改任何会话状态**。
 * 契约见 `docs/REFINE-FALLBACK-DESIGN-2026-10-02.md` §2；实现见 `lib/refine-fallback.js`。
 * 本函数自身 try/catch（fail-open 不变量 2）：任何异常只返回 error 字段，不影响 pre-step。
 */
function runRefineForSession(config, log, session, state, sessionId) {
  try {
    const turn = Number.isInteger(state?.turn) ? state.turn : 0;
    const store = refineStores.getOrCreate(sessionId);   // LRU：命中即刷新；容量驱逐计入 stats.evicted
    expireRefinePending(store, turn, config?.refinePendingMaxTurns);
    const material = refineMaterialOf(session, state, turn);
    const out = runRefineShadow({ sessionId, turn, material, store, config });
    const guards = out.rows.filter((r) => r.kind === 'refineGuard');
    const storeStats = refineStores.stats();
    const base = { rows: out.rows ?? [], suppressions: out.suppressions ?? [], mergeRows: out.mergeRows ?? [],
      storeEvicted: storeStats.evicted, storeRemoved: storeStats.removed, storeSize: storeStats.size };
    if (!out.run) return { ...base, stats: { ran: false, skip: out.skip, error: out.error,
      storeEvicted: storeStats.evicted, storeRemoved: storeStats.removed, storeSize: storeStats.size } };
    return { ...base, stats: { ran: true, skip: '', turn: out.run.turn, c0: out.run.c0, m: out.run.m, s: out.run.s,
      alphaFa: out.run.alphaFa, alphaMiss: out.run.alphaMiss,
      triggers: out.run.triggers, signals: out.run.signals,
      candidates: out.run.candidates, capped: out.run.capped, llmCalls: 0, llmInvalid: 0,
      votes: out.votes ?? {}, adoptedMerges: out.adoptedMerges ?? 0, appliedMerges: 0, applySkipped: 0,
      guardRejected: guards.filter((r) => r.approved === false).length,
      salvaged: guards.reduce((a, r) => a + (Number(r.salvaged) || 0), 0),
      memo: out.memo ? { window: out.memo.window, rounds: out.memo.rounds, alphaFa: out.memo.alphaFa, alphaMiss: out.memo.alphaMiss } : null,
      // F3：LRU 驱逐/清理计数（诊断用；容量驱逐时该会话 realities 归零，必须留痕）
      storeEvicted: storeStats.evicted, storeRemoved: storeStats.removed, storeSize: storeStats.size,
      error: out.error } };
  } catch (error) {
    log?.warn?.('ca-op-slim 精炼影子档失败（fail-open，主链不受影响）：' + msgOf(error));
    return { rows: [], suppressions: [], mergeRows: [], storeEvicted: 0, storeRemoved: 0, storeSize: 0,
      stats: { ran: false, skip: 'throw', error: msgOf(error).slice(0, 200) } };
  }
}

/** 精炼账本 append（fail-open；`at` 由这里补，模块本身保持无时钟）。 */
function writeRefineLedger(config, rows) {
  const path = typeof config?.refineLogPath === 'string' ? config.refineLogPath : '';
  if (path === '' || !Array.isArray(rows) || rows.length === 0) return;
  try {
    const at = new Date().toISOString();
    appendFileSync(path, rows.map((r) => JSON.stringify({ ...r, at })).join('\n') + '\n');
  } catch { /* fail-open：账本写不了不影响主链 */ }
}

/**
 * D3 影子 JSONL 追加（一次写全部行；fail-open 但**不静默**：写盘异常回报进返回对象 `error`）。
 * 契约见 DESIGN-detector-d3-shadow-2026-10-07 §2.1-P4、§6.1-2；`rows` 已含 `at`（本函数不看时钟）。
 * @returns {{written:number, error:string}} error='' 表示成功（或路径为 '' 无需写）
 */
function writePhaseBoundaryShadow(config, rows) {
  const path = typeof config?.phaseBoundaryShadowLogPath === 'string' ? config.phaseBoundaryShadowLogPath : '';
  if (path === '' || !Array.isArray(rows) || rows.length === 0) return { written: 0, error: '' };
  try {
    appendFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return { written: rows.length, error: '' };
  } catch (error) {
    // 写盘失败：不抛给 pre-step（fail-open），但必须留痕（调用方把 error 放进 stats.shadow.error）
    return { written: 0, error: msgOf(error).slice(0, 200) };
  }
}

/** 影子档材料：最近 REFINE_MATERIAL_TURNS 轮的闭合 op → {operationId, goal, text}（text 口径与离线 runner 一致）。 */
function refineMaterialOf(session, state, turn) {
  const out = [];
  try {
    const closed = closedToolOperations(state);
    const fromTurn = Number.isInteger(turn) && turn > 0 ? turn - (REFINE_MATERIAL_TURNS - 1) : -Infinity;
    const recent = closed.filter((op) => (Number.isInteger(op?.turn) ? op.turn >= fromTurn : true)).slice(-REFINE_MATERIAL_MAX_OPS);
    for (const op of recent) {
      const hydrated = hydrateOperation(session, op);
      const text = String(buildFct(hydrated, {}).text ?? '');
      if (text === '') continue;
      out.push({ operationId: op.operationId, turn: Number.isInteger(op.turn) ? op.turn : turn,
        goal: String(op.goal ?? ''), text,
        tools: (Array.isArray(op.steps) ? op.steps : []).flatMap((s) => (Array.isArray(s?.names) ? s.names : [])) });
    }
  } catch { /* 材料组装失败 → 返回已收集部分（runRefineShadow 会按 too-few-ops 跳过） */ }
  return out;
}

/**
 * pre-step 编排：①已闭合块入队生成摘要 ②就绪摘要的滑出轮块折叠。
 * 纯同步、零等待（4B 在后台队列结算；本函数只入队与消费已就绪项）。
 */
function handlePreStep(ctx, config, log, queue, payload, turnSync = null) {
  const session = payload?.agent?.session;
  if (!session) return { sessionId: '', reason: 'no-agent-session' };
  const sessionId = sessionIdOf(session);
  if (sessionId === '') return { sessionId: '', reason: 'no-session-id' };
  // P0-1 W1：每 pre-step 单调自增（早退分支也要有 step，否则「早退那步」在 diag 里没有序号可对齐）
  const sessionStep = bumpSessionStep(sessionId);
  const state = readOpsState(ctx, session);
  if (!state) return { sessionId, sessionStep, reason: 'no-ops-state' };
  const surfaceSeqs = new Set(Array.isArray(session.surface?.nodes) ? session.surface.nodes : []);
  const ops = Array.isArray(state.operations) ? state.operations : [];
  const stats = {
    sessionId, sessionStep, reason: '', turn: state.turn,
    opsTotal: ops.length, opsClosed: ops.filter((op) => op?.closed === true).length,
    surfaceNodes: surfaceSeqs.size,
    summary: null, fold: null, planned: 0, folded: 0, dryRun: config.foldDryRun !== false,
    // 区域观测（P0-1 W2）：本步 L1 落地的区域记录（R/S/A1/regionKey）与 L2 落地区域
    regions: null,
  };
  const hotIndex = hotIndexOf(sessionId);

  // 精炼轮兜底（P0 影子 / P1 可采纳）：**在 Gst 分组与折叠之前**算，采纳结果才能作用于本轮分组计划。
  // 默认 refineEnabled=false → 这段不执行，stats 不新增字段（逐字段零变化）。
  const refineOut = config.refineEnabled === true
    ? runRefineForSession(config, log, session, state, sessionId)
    : null;
  // 首次见到会话且开启落库：把库里 done 的 op 摘要灌回内存缓存（免重算；fail-open）
  if (config.operationSummaryPersistEnabled === true && !backfilledOpSessions.has(sessionId)) {
    backfilledOpSessions.add(sessionId);
    const persister = ensureOpPersister(config, log);
    const n = persister ? persister.backfill(summaryCache, sessionId) : 0;
    if (n > 0) stats.opBackfill = n;
  }
  // 首次见到会话且开启落库：把 Elm='phase' 行灌回组缓存（L2 中间产品，重启免重算 4B；fail-open）
  // 只读回填：判据用「配了 turnDbPath」而不是「开了落库」——这两段只读库、不写库，
  // 用 persist 开关挡会让 dry-run / 关落库的会话拿不到已有 phase/turn 成品（材料退回整轮原文，
  // 离线性验收因此失真：实测 turn-too-large 假阳性 1/3/9/25）。
  const dbReadable = String(config?.turnDbPath ?? '') !== '';
  if (dbReadable && !backfilledPhaseSessions.has(sessionId)) {
    backfilledPhaseSessions.add(sessionId);
    const phaseWriter = turnDbWriterFor(config, log);
    try {
      const phases = typeof phaseWriter?.readPhases === 'function' ? phaseWriter.readPhases({ sessionId }) : null;
      if (phases && typeof phases.forEach === 'function') {
        phases.forEach((rec, turn) => {
          for (const p of Array.isArray(rec?.phases) ? rec.phases : []) {
            if (typeof p?.groupKey !== 'string' || p.groupKey === '' || typeof p.text !== 'string' || p.text === '') continue;
            groupCache.set(sessionId, p.groupKey, {
              status: 'done',
              summary: { rendered: p.text, source: 'gst-4b', affairs: Array.isArray(p?.affairs) ? p.affairs : null },
              coverage: 0,
              reason: 'db-backfill',
            });
          }
        });
      }
    } catch { /* fail-open */ }
  }
  // 首次见到会话且开启 affair 落库：把库里 Elm='affair' 行灌回轮摘要缓存（重启免重算；fail-open）
  if (dbReadable && !backfilledTurnSessions.has(sessionId)) {
    backfilledTurnSessions.add(sessionId);
    const writer = turnDbWriterFor(config, log);
    let n = 0;
    try {
      const rows = typeof writer?.read === 'function' ? writer.read({ sessionId }) : null;
      if (rows && typeof rows.forEach === 'function') {
        rows.forEach((rec, turn) => {
          if (turnCache.has(sessionId, turn)) return;
          const affairs = Array.isArray(rec?.affairs) ? rec.affairs : [];
          if (affairs.length === 0) return;
          const parsed = affairToLegacyParsed(affairs);
          // 渲染契约 v1：用落库记录里的 turn_to/directives 做纯渲染 ⇒ 与生成时逐字节一致
          const rendered = renderTurnBlockFromRecord({
            turn, turnTo: Number.isInteger(rec?.turnTo) ? rec.turnTo : turn,
            directives: Array.isArray(rec?.directives) ? rec.directives : [], affairs,
          });
          turnCache.set(sessionId, turn, {
            status: 'deterministic', parsed, rendered, affairs,
            materialHash: rec?.materialHash ?? '', source: 'db', reason: 'backfill',
          });
          n += 1;
        });
      }
    } catch { /* fail-open */ }
    if (n > 0) stats.turnBackfill = n;
  }
  if (config.summaryEnabled !== false) {
    const detMode = config.summaryMode === 'deterministic';
    stats.summary = summarizeClosedOperations({
      session,
      state,
      cache: summaryCache,
      queue: detMode ? null : queue,
      config: { ...config, surfaceSeqs, hotIndex },
      log,
    });
  }
  // L1 摘要落库（默认关闭；只加 side-effect，不参与折叠决策）
  if (config.operationSummaryPersistEnabled === true) {
    stats.opPersist = persistOpSummaries(config, log, state, sessionId);
  }
  // P1 采纳开关 = 显式 opt-in：refineEnabled=true ∧ refineApplyDryRun=false ∧ gstSummaryEnabled ∧ foldEnabled
  // 且仅对 **turn < 当前轮**（滑出轮）的闭合组生效；跨轮 gap 不采纳。
  let refineSuppressions = null;
  if (refineOut && config.refineApplyDryRun === false && Array.isArray(refineOut.suppressions) && refineOut.suppressions.length > 0) {
    const currentTurn = Number.isInteger(state.turn) ? state.turn : null;
    refineSuppressions = refineOut.suppressions.filter((sp) => currentTurn !== null && sp.turn < currentTurn);
  }
  if (config.gstSummaryEnabled === true && config.foldEnabled !== false) {
    // 语境头素材（用户输入 + 本轮首个操作摘要）：surface turns 每步只算一次。
    const ctxStats = { truncated: 0 };
    let turnEntryByTurn = new Map();
    try {
      for (const tt of buildSurfaceTurns(session)) {
        if (!tt || tt.unknownTurn || !Number.isInteger(tt.turnFrom)) continue;
        if (!turnEntryByTurn.has(tt.turnFrom)) turnEntryByTurn.set(tt.turnFrom, tt);
      }
    } catch { turnEntryByTurn = new Map(); }
    stats.gst = scheduleGroupSummaries(ctx, config, log, ensureGstQueue(config), session, state, sessionId, refineSuppressions, {
      contextHeadOf: (turn) => buildPhaseContextHead({
        turn, entry: turnEntryByTurn.get(turn), state, sessionId, config, ctxStats,
      }),
    });
    if (stats.gst) stats.gst.ctxTruncated = ctxStats.truncated;
    // phase（阶段）摘要落库：L2 的中间产品，重启后必须能原样重建（不重算 4B）。
    // 与 affair 共用 turn_stream（Elm='phase'）与同一个开关/库路径。
    if (config.turnAffairPersistEnabled === true) {
      stats.gst = { ...(stats.gst ?? {}), persist: persistPhaseSummaries(config, log, sessionId, stats.gst) };
    }
  }
  // L1 的尾段 ctx（对话历史记录）token：与 L2 同一 buildSurfaceTurns 口径，
  // 统计最后一个已遮蔽块之后的全部 surface 节点（user/agent/tool 文本都算），不再只看 tool raw。
  const ctxTokensOfTail = (seqs) => {
    let total = 0;
    try {
      for (const tt of buildSurfaceTurns(session)) {
        for (const n of Array.isArray(tt?.nodes) ? tt.nodes : []) {
          if (n.pinned === true) continue; // 与 L2 材料口径一致：注入型/非对话节点不计入 ctx
          if (seqs.has(n.seq)) total += Number(n.tokens) || 0;
        }
      }
    } catch { return 0; }
    return total;
  };

  const runL1FoldPhase = ({ afterL2 = false, force = false } = {}) => {
  if (config.foldEnabled === false) return;
  const phaseSurfaceSeqs = afterL2 ? new Set(Array.isArray(session.surface?.nodes) ? session.surface.nodes : []) : surfaceSeqs;
  let tailSeqs = null;
  if (afterL2) {
    // 2026-10-26 用户裁定：L1 卸压阀的触发量 = **后段 ctx**（最后一个已遮蔽块之后的完整对话历史，
    // 含前面若干轮；与 L2 同一 buildSurfaceTurns token 口径），不再是 tool result raw。阈值仍用 foldWatermarkTokens。
    const limit = Number.isFinite(config.foldWatermarkTokens) ? config.foldWatermarkTokens : 0;
    const tail = tailRawOf(state, session);
    // 2026-10-26 用户裁定：L1 触发量统一到 **ctx**（与 L2 同一 buildSurfaceTurns token 口径），
    // 不再用 tool result raw 作为判据；rawTokens 仅保留为观测字段。
    const ctxTokens = ctxTokensOfTail(tail.tailSeqs);
    const info = { ctxTokens, rawTokens: tail.tailRawTokens, limit, overflow: limit > 0 && ctxTokens > limit, forced: force === true, startIndex: tail.tailStartIndex };
    stats.l1Tail = info;
    // L2 已触发后 L1 **无条件**后置折叠；L2 未触发/不可用时，L1 按后段 ctx 超阈值独立卸压。
    if (!force && !info.overflow) { stats.planned = 0; stats.batches = 0; stats.fold = null; return; }
    tailSeqs = tail.tailSeqs;
  }
    const skipKeys = foldedKeysOf(sessionId);
    const deadKeys = deadKeysOf(sessionId);
    const beforeTurn = config.foldOnlyPastTurns === true && Number.isInteger(state.turn) ? state.turn : undefined;
    const keepRecentTokens = config.foldCurrentTurnKeepRecentTokens > 0
      ? config.foldCurrentTurnKeepRecentTokens
      : (config.foldCurrentTurnOverflowTokens > 0 && config.foldCurrentTurnKeepRecentRatio > 0
        ? Math.max(1, Math.round(config.foldCurrentTurnOverflowTokens * config.foldCurrentTurnKeepRecentRatio))
        : 0);
    // 分层尾部保护（2026-10-07）：四键任一 >0 才启用；分组走生产同源边界（与 Gst 同口径）。
    const keepTiers = (config.foldKeepLastOpTokens > 0 || config.foldKeepLastGroupTokens > 0
      || config.foldKeepLastTwoGroupsTokens > 0 || config.foldKeepLastTurnTokens > 0)
      ? {
        lastOpTokens: config.foldKeepLastOpTokens,
        lastGroupTokens: config.foldKeepLastGroupTokens,
        lastTwoGroupsTokens: config.foldKeepLastTwoGroupsTokens,
        lastTurnTokens: config.foldKeepLastTurnTokens,
      }
      : null;
    let opGroups = null;
    if (keepTiers) {
      try {
        const boundary = resolveGroupBoundary(config);
        opGroups = planClosedGroups(ops.filter((op) => op?.closed === true), {
          budgetTokens: config.gstGroupBudgetTokens,
          phaseBoundaryMode: boundary.mode,
          causal: boundary.causal,
        });
      } catch { opGroups = null; /* fail-open：分组失败 → op-fold 回退“最新 op 所在 turn 即一个组” */ }
    }
    const pricing = makePricing(ctx, session);
    const basePlan = planOperationFolds(state, summaryCache, sessionId, {
      minSavingTokens: config.foldMinSavingTokens,
      beforeTurn,
      watermarkTokens: afterL2 ? 0 : config.foldWatermarkTokens,
      pressureOverflow: afterL2,
      currentTurnKeepRecentTokens: afterL2 ? 0 : keepRecentTokens,
      tailSeqs,
      keepTiers,
      opGroups,
      skipKeys,
      deadKeys,
      hotIndex,
      surfaceSeqs: phaseSurfaceSeqs,
      pricing,
      deferKeys: stats.gst?.deferKeys instanceof Set ? stats.gst.deferKeys : undefined,
      provenanceEnabled: config.foldProvenanceEnabled !== false,
      provenanceMaxRefs: config.foldProvenanceMaxRefs,
    });
    stats.watermark = basePlan.watermark ?? null;
    // 仅启用时新增键（四键全 0 ⇒ stats/diag 逐字段不变，同 refineEnabled 惯例）
    if (basePlan.keepTiers) stats.foldKeep = basePlan.keepTiers;
    // Gst 合并：已就绪的分组摘要把「一组 N 个 op」合并成一次 replace；其余保持逐 op（fail-open）。
    let folds = basePlan.folds;
    if (config.gstSummaryEnabled === true && folds.length > 0) {
      const groups = Array.isArray(stats.gst?.groups) ? stats.gst.groups : [];
      const coalesced = coalesceGroupFolds(folds, groups, sessionId, groupCache, {
        minSavingTokens: config.foldMinSavingTokens,
        pricing,
        provenanceEnabled: config.foldProvenanceEnabled !== false,
        provenanceMaxRefs: config.foldProvenanceMaxRefs,
      });
      stats.gstCoalesced = { before: folds.length, after: coalesced.length };
      folds = coalesced;
    }
    stats.planned = folds.length;
    // 跳过原因分布（观测用：dry-run 期判断「为什么不折叠」的主要依据）
    const planSkipped = {};
    for (const s of basePlan.skipped) planSkipped[s.reason] = (planSkipped[s.reason] ?? 0) + 1;
    stats.planSkipped = planSkipped;
    // 定价来源（meter = 平台 tokenMeter 同口径；heuristic = 字符启发式兜底）
    const pricedBy = { meter: 0, heuristic: 0 };
    for (const f of folds) pricedBy[f.pricedBy === 'meter' ? 'meter' : 'heuristic'] += 1;
    stats.pricedBy = pricedBy;
    const useBatching = config.foldBatchingEnabled === true;
    // 批切分不得跨外来节点（2026-10-12）：与 validateFoldRegion 同一判据——区间内**会派生消息**
    // 且不属于任何 fold 的节点（最常见=用户消息）预计算出来交给 planFoldBatches 避让。
    // 之前不做这一层 ⇒ 批被整体拒为 foreign-node、batches 恒为 0、永远退化成逐 op。
    // **2026-10-17 修正**：判据必须按 surface **索引区间**（surface.nodes 不是 seq 升序——
    // replace 把大 seq 的摘要 splice 到旧位置）；旧数值区间会漏掉这种摘要 ⇒ red 告警
    // `fold-batch-validation`（见 fold-batch.js collectForeignSeqs 注释）。
    let foreignSeqs = null;
    const positionOf = useBatching ? surfacePositionOf(session) : null;
    if (useBatching && folds.length > 1) {
      try {
        foreignSeqs = collectForeignSeqs(session, folds, positionOf);
      } catch { foreignSeqs = null; }
    }
    const batches = useBatching
      ? planFoldBatches(folds, { maxGroups: config.foldBatchMaxGroups, maxBatchTokens: config.foldBatchMaxTokens, foreignSeqs, positionOf })
      : folds.map((f) => ({ turn: f.turn, folds: [f], keys: [f.key], startSeq: f.startSeq, endSeq: f.endSeq, seqs: f.seqs, framedTokens: f.framedTokens, savingTokens: f.savingTokens, text: f.text }));
    stats.batched = useBatching;
    stats.batches = batches.length;
    if (folds.length > 0) {
      const result = useBatching
        ? executeFoldBatches(session, batches, {
          dryRun: config.foldDryRun !== false,
          log,
          skipKeys,
          sessionId,
          sessionStep,
        })
        : executeOperationFolds(session, folds, {
          dryRun: config.foldDryRun !== false,
          log,
          skipKeys,
          minSavingTokens: config.foldMinSavingTokens,
          sessionStep,
        });
      stats.fold = { applied: result.applied, appliedOps: result.appliedOps ?? result.applied, failed: result.failed, dryRun: result.dryRun, entries: result.entries, error: result.error ?? null };
      stats.folded = result.applied;
      stats.foldedOps = result.appliedOps ?? result.applied;
      // 失败原因直方图（诊断）：区分「一次性/瞬时」与「永不成立」的块；后者进 deadKeys，不再每 step 重试
      const foldFailReasons = {};
      for (const e of result.entries) {
        if (e?.status !== 'failed') continue;
        const label = failLabel(e.reason, e.foreignType ?? e.diag?.foreignType);
        foldFailReasons[label] = (foldFailReasons[label] ?? 0) + 1;
        const key = typeof e.key === 'string' ? e.key : '';
        if (key !== '' && isStableFailure(e.reason)) deadKeys.add(key);
      }
      if (result.failed > 0) stats.foldFailReasons = foldFailReasons;
      // ── 区域观测（P0-1 W2）：只收**真正落地**的条目（done/done-partial）──────────────
      // dry-run 没有 replace ⇒ 没有区域，不写区域行（否则 R/S/A1 会被当成真实落地读数）。
      // A1 已在 op-fold 的 append 之前按位置采集（L1 落地时刻），这里只是搬运，绝不重算。
      const landedRegions = (Array.isArray(result.entries) ? result.entries : [])
        .filter((e) => e && e.region && (e.status === 'done' || e.status === 'done-partial'))
        .map((e) => e.region);
      if (landedRegions.length > 0) {
        stats.regions = landedRegions.slice(0, 8);
        recordL1LandingStep(sessionId, sessionStep, landedRegions);
      }
      // dry-run 可观测性：计划有变化才记一条（否则每个 step 都会重复刷日志）
      if (result.dryRun && stats.planned > 0) {
        const signature = folds.map((f) => f.key + ':' + f.savingTokens).join(',');
        if (dryRunLoggedPlans.get(sessionId) !== signature) {
          dryRunLoggedPlans.set(sessionId, signature);
          trimDryRunLog();
          const shadowed = folds.reduce((n, f) => n + f.shadowedTokens, 0);
          const saving = folds.reduce((n, f) => n + f.savingTokens, 0);
          log.info?.('ca-op-slim 折叠 dry-run：计划 ' + stats.planned + ' 块（遮蔽 ' + shadowed + ' → 省 ' + saving
            + ' token，未落盘；设 foldDryRun=false 才生效）'
            + ' | 跳过 ' + JSON.stringify(planSkipped));
          const sample = folds[0];
          log.info?.('ca-op-slim 摘要样例（turn ' + sample.turn + ' · 操作 ' + sample.operationId + '）：'
            + String(sample.text).slice(0, 200).replace(/\n/g, ' / '));
        }
      }
    }
  };
  if (config.l1TailFoldAfterL2 !== true) runL1FoldPhase();
  // L2 轮摘要（2026-10-08；默认关闭 ⇒ stats 无 l2/l2Summary 键，逐字段零变化）。
  // 顺序：先生成（入队/确定性）→ 再消费（eligible 前缀一次 replace），4B 在后台队列结算、零等待。
  if (config.l2Enabled === true && config.foldEnabled !== false) {
    // 轮资格门（2026-10-15 用户裁定，回到 10-08 设计精神）：判据 = **更晚轮已有 L1 折叠的 op**
    //   （foldFrontier = max{op.turn | 已折 或 全部节点已不在 surface}）；该轮自身 op 状态/摘要队列都不判。
    //   10-09/10-10 的「轮闭合 + 队列排空」判据放得太宽，会把 L1 还没动过的 raw 轮也交给 L2，已废弃。
    const l2FoldedKeys = foldedKeysOf(sessionId);
    const l2Frontier = l2FoldFrontier(state, l2FoldedKeys, surfaceSeqs);
    stats.l2Frontier = Number.isFinite(l2Frontier) ? l2Frontier : null;
    // ── 门模式解析 + 配置校验（P0-1 W3 / T18）──────────────────────────────────────
    // 默认（l1SurfaceFoldMode=always + l2GateMode=frontier）⇒ 走 **原封不动的 frontier 门**，
    // 生产 A臂 行为逐字段不变。op-closed/material-ready/auto 只在此处解析后才会出现。
    const requestedGateMode = config.l1TailFoldAfterL2 === true ? 'op-closed' : config.l2GateMode;
    const gateRes = resolveL2GateMode({ mode: requestedGateMode, l1SurfaceFoldMode: config.l1SurfaceFoldMode });
    if (gateRes.ok !== true) {
      // 启动期拒绝（§6）：frontier 门 + internal-only 是死锁组合（L1 不写表层 ⇒ frontier 永不推进）。
      // 这里不抛错（插件不得打断宿主），而是 **本步不启动 L2** + 留痕；apply() 里另有启动期 warn。
      stats.l2GateError = gateRes.reason;
      stats.l2Gate = { mode: null, raw: gateRes.raw, l1SurfaceFoldMode: gateRes.l1SurfaceFoldMode, error: gateRes.reason };
    } else {
      stats.l2Gate = { mode: gateRes.mode, raw: gateRes.raw, l1SurfaceFoldMode: gateRes.l1SurfaceFoldMode };
      const currentTurn = Number.isInteger(state?.turn) ? state.turn : null;
      // 材料读数缓存（每步一次/轮）：门判据与 applyL2 的 materialTokensOf 同口径，避免重复组装材料。
      const materialCache = new Map();
      const materialOfTurn = (t) => {
        const key = Number.isInteger(t?.turnFrom) ? t.turnFrom : null;
        if (key === null) return null;
        if (materialCache.has(key)) return materialCache.get(key);
        let out = { tokens: Number.isFinite(t?.tokens) ? t.tokens : 0, text: '' };
        try {
          const built = buildTurnMaterial(t, { sessionId, state, groups: Array.isArray(stats.gst?.groups) ? stats.gst.groups : [], groupCache });
          out = { tokens: Number.isFinite(built?.materialTokens) ? built.materialTokens : out.tokens, text: String(built?.material ?? '') };
        } catch { /* fail-open：材料算不出来 ⇒ 用 surface token 估算 */ }
        materialCache.set(key, out);
        return out;
      };
      const gatePath = gateRes.mode === 'frontier' ? 'arm-a' : 'arm-c';
      const turnGate = gateRes.mode === 'frontier'
        ? makeL2TurnGate(state, sessionId, l2FoldedKeys, surfaceSeqs)
        : makeModeTurnGate({
          state,
          gateMode: gateRes.mode,
          currentTurn,
          keepLastTurns: config.l2KeepLastTurns,
          maxOpAgeTurns: config.l2GateMaxOpAgeTurns,
          materialLimitTokens: config.turnSummaryMaxInputTokens,
          materialOf: materialOfTurn,
        });
      stats.l2Summary = scheduleTurnSummaries({
        gstGroups: Array.isArray(stats.gst?.groups) ? stats.gst.groups : [],
        groupCache,
        session, state, sessionId, config, log, cache: turnCache, turnGate,
        queue: config.l2SummaryMode === 'deterministic' ? null : ensureTurnQueue(config),
        turnDb: config.turnAffairPersistEnabled === true ? turnDbWriterFor(config, log) : null,
      });
      stats.l2Gate.requested = requestedGateMode;
      stats.l2 = applyL2({
        gstGroups: Array.isArray(stats.gst?.groups) ? stats.gst.groups : [],
        groupCache,
        session, state, sessionId, config, log, cache: turnCache, turnGate,
        turnDb: config.turnAffairPersistEnabled === true ? turnDbWriterFor(config, log) : null,
        // 区域观测（P0-1 §8.1）：sessionStep 用于 N1_obs；gatePath 记 A臂/C臂；l1StepOfTurn 查 L1 落地 step
        sessionStep,
        gatePath,
        l1StepOfTurn: (turn) => l1LandingStepsOf(sessionId, turn),
      });
      // 轮摘要 → OV：只在 L2 真正折叠后触发；不按 turn 事件（摘要此时才定稿）。
      // 入队即返回，不阻塞 pre-step；失败 fail-open，下一会话首步补漏。
      const foldedTurns = stats.l2?.foldedTurns;
      if (Array.isArray(foldedTurns) && foldedTurns.length > 0) {
        try { turnSync?.enqueueFoldedTurns?.(sessionId, foldedTurns); } catch (error) {
          log?.warn?.('ca-op-slim OV 轮摘要入队失败（fail-open）：' + msgOf(error));
        }
        // 正文只交给同步器，不进 lastRun/diag（避免上下文统计里出现整段摘要）。
        delete stats.l2.foldedTurns;
      }
    }
  }
  if (config.l1TailFoldAfterL2 === true) {
    // 2026-10-25 用户裁定：两个触发口归一——L2 末端 ctx 超限 / L1 末端 raw 超限；
    // L2 已触发则 L1 无条件后置折叠（即使 folded=0）；L2 未触发/不可用才走 raw 阈值卸压。
    const l2 = stats.l2;
    const l2Triggered = l2?.triggered === true;
    // 两个触发口（L2 末端 ctx 超限 / L1 末端 raw 超限）归一为同一条 pre-step 流程：
    // 先 applyL2（只消费此刻已就绪的 turn 摘要），再由 L1 折余下 raw。
    // force 由「触发」而不是「已折成」决定：摘要还没就绪时，余下 raw 仍由 L1 卸压。
    runL1FoldPhase({ afterL2: true, force: l2Triggered });
  }
  // turn 级对话留档（用户裁定 2026-10-12「先优先保存用户与 LLM 的对话，在 turn 这一级」）：
  // 与摘要链完全解耦——L2 关着/失败/超时都照写，原文是 ground truth（摘要可重建，原文不可）。
  stats.dialogue = persistTurnDialogue({ session, sessionId, config, log });
  // 处理记录表（L1/phase/L2 状态账本；默认关 ⇒ 零行为变化；仅开启时进 diag）
  stats.ledger = persistSlimLedger({ session, sessionId, state, config, stats });
  // 精炼轮结果落账与统计（在折叠计划之后：采纳是否真正落地要等分组/折叠校验跑完）
  if (refineOut) {
    // 归因口径（task-29 F1，结构性）：先判「轮次过滤」，再判「Gst 是否真的产出了抑制结果」，
    // 两者互不覆盖——避免「全部被 turn 过滤」时被误标成 gst-disabled。
    let applyResults = [];
    if (refineSuppressions !== null) {
      const pastGaps = new Set(refineSuppressions.map((sp) => sp.gapIndex));
      const notPast = refineOut.suppressions.filter((sp) => !pastGaps.has(sp.gapIndex))
        .map((sp) => ({ gapIndex: sp.gapIndex, applied: false, reason: 'turn-not-past' }));
      const gstResults = Array.isArray(stats.gst?.suppress?.results) ? stats.gst.suppress.results : [];
      // 通过轮次过滤、但 Gst 未产出抑制结果（Gst 关闭 / 无可分组）→ 归因 gst-disabled
      const gstMissing = refineSuppressions.length > 0 && stats.gst?.suppress == null
        ? refineSuppressions.map((sp) => ({ gapIndex: sp.gapIndex, applied: false, reason: 'gst-disabled' }))
        : [];
      applyResults = [...gstResults, ...notPast, ...gstMissing];
    }
    const applied = finalizeRefineApplication(refineOut.rows, applyResults);
    writeRefineLedger(config, refineOut.rows);
    const statsRefine = refineOut.stats;
    statsRefine.appliedMerges = num0(applied.applied);
    statsRefine.applySkipped = applyResults.filter((r) => r.applied !== true).length;
    statsRefine.applyErrors = (applied.errors ?? []).slice(0, 4);
    stats.refine = statsRefine;
  }
  // D3 影子记录（只算不生效）：默认关闭 ⇒ stats 逐字段零变化；开启只追加 JSONL 与 stats.shadow。
  // 位置 = **全部生产状态变更之后**、lastRunBySession.set 之前（DESIGN §2.1-P6 / §6.4）：
  // 即使影子抛错也不可能影响生产；整体 fail-open 由 recordPhaseBoundaryShadow 自身保证。
  if (config.phaseBoundaryShadowEnabled === true) {
    stats.shadow = recordPhaseBoundaryShadow(config, log, state, sessionId);
  }
  lastRunBySession.set(sessionId, { ...stats, at: Date.now() });
  trimTracked();
  return stats;
}

/**
 * 插件装配（cordis apply）。
 * @param {object} ctx cordis 上下文
 * @param {object} config 已校验配置（Config schema 默认值已填）
 */
export function apply(ctx, config) {
  const log = namedLogger(ctx);
  if (config?.enabled === false) {
    log.info?.('ca-op-slim 未启用（enabled=false）：不注册投影、不接线');
    return;
  }
  // 1.0) 配置校验（P0-1 W3 / T18，启动期）：frontier 门 + internal-only 是死锁组合，必须显式拒绝。
  //   插件不得打断宿主 ⇒ 这里只 warn（拒绝体现在「该组合下不启动 L2」，见 handlePreStep 的 l2GateError）。
  try {
    const gateCfg = validateL2GateConfig(config ?? {});
    if (gateCfg.ok !== true) {
      log.warn('ca-op-slim 配置校验失败（拒绝启动 L2 门）：' + gateCfg.errors.join(',')
        + '（l1SurfaceFoldMode=' + String(config?.l1SurfaceFoldMode ?? '') + ' · l2GateMode=' + String(config?.l2GateMode ?? '') + '）');
    }
  } catch { /* fail-open：校验本身抛错不得影响装配 */ }
  // 1) 投影注册（host-only 单元；同键同 stateVersion 可被多实例复用——注意 opMaxSize 取
  //    **首个注册者**的配置，多 preset 若需不同 K 应改用独立投影键）
  try {
    const registration = ctx.sessionProjections.register(createOpsProjection({ maxOpSize: config?.opMaxSize, maxOpResultChars: config?.opMaxResultChars }));
    // DSH 0.2.3 起 register() 返回 Promise<ProjectionHandle>：同步 throw 由下面的 catch 接，
    // 拒绝态必须自己吞掉——否则 unhandledRejection 会把宿主带崩，违背本插件「不打断宿主」的口径。
    if (registration && typeof registration.catch === 'function') {
      registration.catch((error) => log.warn('ca-op-slim 投影注册失败（整体停用，fail-open）：' + msgOf(error)));
    }
  } catch (error) {
    log.warn('ca-op-slim 投影注册失败（整体停用，fail-open）：' + msgOf(error));
    return;
  }
  const queue = config?.summaryMode === 'deterministic' ? null : ensureQueue(config ?? {});
  // 1.5) reality 起始 / 话题切换注入器（默认关；索引加载 fail-open：缺库/缺表 → 空索引 → 注入停用）
  let startupReality = null;
  let topicReality = null;
  let ovShadow = null;
  let ovRecall = null;
  let ovTurnSync = null;
  if (config?.ovTurnSyncEnabled === true) {
    try {
      if (String(config?.turnDbPath ?? '') === '') {
        log.warn('ca-op-slim OV 轮同步已开但 turnDbPath 为空（停用；无可写的轮摘要）');
      } else {
        ovTurnSync = createOvTurnSync({ config, log });
      }
    } catch (error) {
      log.warn('ca-op-slim OV 轮同步装配失败（fail-open，停用）：' + msgOf(error));
    }
  }
  if (config?.realityStartupEnabled === true || config?.realityTopicSwitchEnabled === true) {
    // 热加载（2026-10-21）：进程内按 refreshMs 重新读库；timer 新写入的 reality 不再要重启才可见。
    const realityIndex = createRealityIndexProvider(config.realityDbPath, {
      profiles: config.realityProfiles,
      refreshMs: config.realityIndexRefreshMs,
    });
    const initial = realityIndex.get();
    if (initial.length === 0) {
      log.warn('ca-op-slim reality 注入已开但 CA 库无可用 reality 索引（' + config.realityDbPath + '），注入停用');
    }
    let lastIndexCount = initial.length;
    const getIndex = () => {
      const rows = realityIndex.get();
      if (rows.length !== lastIndexCount) {
        log.info?.('ca-op-slim reality 索引刷新：' + lastIndexCount + '→' + rows.length);
        lastIndexCount = rows.length;
      }
      return rows;
    };
    if (config?.realityStartupEnabled === true) {
      startupReality = createStartupRealityInjector({ config, getIndex, log });
    }
    if (config?.realityTopicSwitchEnabled === true) {
      topicReality = createTopicRealityInjector({ config, getIndex, log });
    }
  }
  // 1.6) OV 只读（默认关）：影子只记录；注入模式在同一查询上渲染 reference 消息。
  //   两者互斥，避免同一步查两次 OV。
  if (config?.knowledgeInjectEnabled === true) {
    ovRecall = createOvRecall({ ctx, config, log });
  } else if (config?.knowledgeShadowEnabled === true) {
    ovShadow = createOvShadow({ ctx, config, log });
  }
  // 1.9) 平台真值引用（§28.16，2026-10-14 用户裁定）：四条线的额度里，前两条**引用**平台而非在 CA 侧写死——
  //   native 线额度 = ctx 窗口上限        ← ctx.llm.resolveModelInfo(provider, model).context.contextWindow
  //   l2 线额度     = 原生压缩警戒线      ← 同上的窗口 × nativeWarnRatio（compaction 的 thresholdRatio 镜像）
  //                                        与 (窗口 − 保留 − nativeHeadroomTokens) 取小，式子照抄 compaction-basic
  // 取不到（无 llm 服务 / 无 provider-model / 抛错）⇒ 0，两条线画灰不判色（不把「没设」当成「见底」）。
  const windowCache = new Map();
  const WINDOW_TTL_MS = 10 * 60 * 1000;
  let windowRefWarned = false;
  /** 安全取用 llm 服务：cordis 的 `ctx.foo` 对**未 inject** 的服务会抛「cannot get property "llm" without inject」
   *  （2026-10-14 线上 19:54Z 的 `phase=throw` 就是这条，会把整个 pre-step 打掉），必须走 `ctx.get(name)`。
   *  老宿主/测试假 ctx 没有 get ⇒ 退回属性访问，且属性访问本身也 try（属性可能是抛错 getter）。 */
  function llmServiceOf(scope) {
    if (typeof scope?.get === 'function') {
      try { return scope.get('llm'); } catch { /* 落到属性访问 */ }
    }
    try { return scope?.llm; } catch { return undefined; }
  }
  async function referencedContextWindow(payload) {
    const explicit = posNum(config?.nativeWindowTokens);
    if (explicit > 0) return explicit;
    const options = payload?.agent?.options ?? {};
    const provider = typeof options.provider === 'string' ? options.provider : '';
    const model = typeof options.model === 'string' ? options.model : '';
    if (provider.length === 0 || model.length === 0) return 0;
    const hit = windowCache.get(provider + '\u0000' + model);
    if (hit !== undefined && Date.now() - hit.at < WINDOW_TTL_MS) return hit.tokens;
    const llm = llmServiceOf(ctx);
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') {
      if (windowRefWarned === false) {
        windowRefWarned = true;
        log.warn('ca-op-slim 取不到 llm 服务（插件未 inject）：native/l2 两条水位线额度只能画灰');
      }
      return 0;
    }
    try {
      const info = await llm.resolveModelInfo(provider, model);
      const tokens = posNum(info?.context?.contextWindow);
      windowCache.set(provider + '\u0000' + model, { at: Date.now(), tokens });
      return tokens;
    } catch (error) {
      log.warn('ca-op-slim 引用 ctx 窗口失败（native/l2 两条线退回画灰）：' + msgOf(error));
      return 0;
    }
  }

  // 2) pre-step 编排（每步一次；任何异常只 warn）
  // 2.4) 图片首轮识别 note（默认关）：只抓 assistant/message 的识别结果并缓存。
  //   不调 tesseract、不调云端、不写 surface；L1 生成操作块摘要时把 note 拼进 resultText，
  //   操作块闭合折叠时 note 随摘要保留，图片原文被 L1 折掉。抓不到/歧义 → 不缓存，保留原文。
  let imageNote = null;
  try {
    imageNote = createImageNoteRuntime({ config, log });
  } catch (error) {
    log.warn('ca-op-slim image note 装配失败（fail-open，不补图注）：' + msgOf(error));
  }
  if (imageNote?.enabled) {
    ctx.on('session/event', (session, event) => {
      try {
        imageNote.capture(session, event, {
          sessionId: typeof session?.id === 'string' ? session.id : '',
          turn: event?.data?.turn ?? null,
        });
      } catch (error) {
        log.warn('ca-op-slim image note 抓取失败（fail-open，保留原文）：' + msgOf(error));
      }
    });
  }
  ctx.on('agent/pre-step', async (payload, next) => {
    let record = null;
    try {
      // image note 只补 L1 的 hydrate：把首轮识别 note 拼进 resultText，随 L1 摘要一起折叠。
      // 不改变门控/折叠/计费逻辑；关闭时 config 逐字段不变。
      const effectiveConfig = imageNote?.enabled
        ? {
            ...(config ?? {}),
            hydrate: (session, op) => hydrateOperation(session, op, {
              withReasoning: true,
              imageNoteOf: imageNote.noteOf,
            }),
          }
        : (config ?? {});
      // 新会话第一次 pre-step：先把上一会话尚未折叠/尚未写入 OV 的剩余轮摘要补齐并 commit，
      // 再进入本会话的编排。仅首步触发；fail-open，OV 不可达不阻塞会话。
      if (ovTurnSync) {
        try { await ovTurnSync.flushPreviousSessions(payload?.agent?.session); } catch (error) {
          log.warn('ca-op-slim OV 轮摘要补漏失败（fail-open）：' + msgOf(error));
        }
      }
      const stats = handlePreStep(ctx, effectiveConfig, log, queue, payload, ovTurnSync);
      const summary = stats?.summary ?? null;
      // 分层水位线（§28.16，2026-10-14 用户裁定最终映射）：额度 = 下一级的触发水位。
      //   native（最左）← ctx 窗口上限（**引用**平台）      used = 平台压缩产物（本机未触发 ⇒ 0，插件看不到平台侧）
      //   l2            ← 原生压缩警戒线（引用窗口 × 镜像比例）used = 本插件自己写的 L2 折叠产物存货
      //   l1            ← L2 触发水位 = L1 的值 × 系数（l2MaterialWatermarkRatio）  used = 轮材料
      //   raw（最右）   ← L1 触发水位 foldWatermarkTokens  used = 未折叠原文
      const l2Trigger = posNum(config?.l2TriggerTokens) || posNum(stats?.l2?.threshold) || posNum(config?.foldWatermarkTokens);
      const session = payload?.agent?.session;
      const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : null;
      const windowTokens = await referencedContextWindow(payload);
      const nativeWarnTokens = posNum(config?.nativeTriggerTokens) || nativeWarnTokensOf({
        windowTokens,
        ratio: config?.nativeWarnRatio,
        headroomTokens: config?.nativeHeadroomTokens,
        reservedTokens: posNum(header?.config?.maxTokens),
      });
      const layerBudgets = layerAccounts({
        overshootRatio: config?.layerOvershootRatio,
        lines: {
          // 最左线：T = 引用的 ctx 窗口上限（显式 ctxLimitTokens 优先）
          native: { triggerTokens: posNum(config?.ctxLimitTokens) || windowTokens, usedTokens: 0 },
          // L2 线：T = 原生压缩警戒线（显式 nativeTriggerTokens 优先；否则 = 引用窗口 × nativeWarnRatio）
          l2: { triggerTokens: nativeWarnTokens, usedTokens: l2StockTokens(session) },
          l1: { triggerTokens: l2Trigger, usedTokens: posNum(stats?.l2?.materialTokens) },
          raw: { triggerTokens: stats?.watermark?.limit ?? config?.foldWatermarkTokens, usedTokens: posNum(stats?.watermark?.rawTokens) },
        },
      });
      recordLayerBandTransitions(stats?.sessionId ?? '', layerBudgets, stats?.turn ?? null);
      // 观测面：把四条线的额度/读数挂到本轮 stats 上（diag 行已有 layerBudgets；这里让离线驱动与单测也能读到）。
      // handlePreStep 用 { ...stats } 拷了一份进 lastRunBySession ⇒ 要改的是那一份；且**只在已有记录时**补写，
      // 否则会破坏「没跑完 handlePreStep（如投影 state 未物化）就没有 lastRun」这条既有不变量。
      if (stats !== null && typeof stats === 'object') {
        stats.layerBudgets = layerBudgets;
        const recorded = lastRunBySession.get(String(stats.sessionId ?? ''));
        if (recorded !== undefined) recorded.layerBudgets = layerBudgets;
      }
      record = {
        at: new Date().toISOString(), pid: process.pid, phase: 'ok',
        sessionId: stats?.sessionId ?? '', reason: stats?.reason ?? '',
        // P0-1 W1：sessionStep 进 diag **与去重签名**（否则连续同状态 pre-step 会被整条吞掉）
        sessionStep: Number.isInteger(stats?.sessionStep) ? stats.sessionStep : null,
        turn: stats?.turn ?? null, opsTotal: stats?.opsTotal ?? null, opsClosed: stats?.opsClosed ?? null,
        surfaceNodes: stats?.surfaceNodes ?? null, dryRun: stats?.dryRun ?? null,
        summaryMode: config?.summaryMode ?? null,
        considered: summary?.considered ?? null, enqueued: summary?.enqueued ?? null,
        generatedDet: summary?.generatedDet ?? null,
        skippedCached: summary?.skippedCached ?? null, skippedShadowed: summary?.skippedShadowed ?? null,
        summaryError: summary?.error ?? null,
        planned: stats?.planned ?? 0, skipped: stats?.planSkipped ?? null,
        watermark: stats?.watermark ?? null,
        folded: stats?.folded ?? 0,
        // L1 tail 判据：仅在 l1TailFoldAfterL2=true 时出现（旧路径不写，保持逐字段兼容）
        ...(stats?.l1Tail ? { l1Tail: stats.l1Tail } : {}),
        layerBudgets,
        // 分层尾部保护字段：仅在启用时出现（默认关闭 → diag 行与改动前逐字段一致）
        ...(stats?.foldKeep ? { foldKeep: stats.foldKeep } : {}),
        // 区域观测（P0-1 W2）：仅在**真的落地**时出现（dry-run / 无落地 ⇒ 逐字段与改动前一致）
        ...(Array.isArray(stats?.regions) && stats.regions.length > 0 ? { regions: stats.regions } : {}),
        // L2 字段：仅在 l2Enabled 时出现（默认关闭 → diag 行与改动前逐字段一致）
        ...(stats?.l2 ? {
          turnClosed: stats.l2.closed ?? null,
          turnFrontier: stats?.l2Frontier ?? null,
          turnEligible: stats.l2.eligible ?? null,
          turnCarry: stats.l2.carry ?? null,
          turnMaterialTokens: stats.l2.materialTokens ?? null,
          turnReadyTokens: stats.l2.readyTokens ?? null,
          // 可执行折叠量：连续就绪前缀里的非 carry 轮（已排除 current-turn / 尾部保护 / 未就绪断点）
          turnActionableTokens: stats.l2.actionableTokens ?? null,
          turnPending: stats.l2.pending ?? null,
          turnThreshold: stats.l2.threshold ?? null,
          turnTriggered: stats.l2.triggered === true,
          turnFramedTokens: stats.l2.framedTokens ?? null,
          turnSavingTokens: stats.l2.savingTokens ?? null,
          turnRatio: stats.l2.ratio ?? null,
          turnFolded: stats.l2.folded ?? 0,
          turnRuns: stats.l2.runs ?? null,
          turnEntry: stats.l2.entry ?? null,
          turnDryRun: stats.l2.dryRun === true,
          turnSkipped: stats.l2.skipped ?? null,
          turnError: stats.l2.error ?? null,
          turnEnqueued: stats?.l2Summary?.enqueued ?? null,
          turnRetried: stats?.l2Summary?.retried ?? null,
          turnFrozen: stats?.l2Summary?.frozen ?? null,
          degraded: degradeCounts(),
          degradeLedger: degradeLedgerStats(),
          turnOversize: stats?.l2?.oversize ?? null,
          turnChunked: stats?.l2Summary?.chunked ?? null,
          turnGenDet: stats?.l2Summary?.generatedDet ?? null,
          turnFromPhase: stats?.l2Summary?.fromPhase ?? null,
          turnCached: stats?.l2Summary?.skippedCached ?? null,
          turnSkippedRaw: stats?.l2Summary?.skippedRaw ?? null,
          turnSkippedLarge: stats?.l2Summary?.skippedLarge ?? null,
          // 层口径可观测（SPEC-L1L2-2026-10-10）：turnMaterial=输入准备（确定性/幂等）· turnGen=4B 生成（有成本/分类重试）
          turnMaterial: stats?.l2Summary?.turnMaterial ?? null,
          turnGen: stats?.l2Summary?.turnGen ?? null,
          turnSummaryError: stats?.l2Summary?.error ?? null,
        turnAffairsWritten: stats?.l2?.affairsWritten ?? null,
          // 区域观测（P0-1 §8.1）：l2Outcome / path / l2Rollback / 落地区域（含 N1_obs）
          turnOutcome: stats.l2.outcome ?? null,
          turnPath: stats.l2.path ?? null,
          turnRollback: stats.l2.rollback ?? null,
          ...(Array.isArray(stats.l2.regions) && stats.l2.regions.length > 0 ? { l2Regions: stats.l2.regions } : {}),
          ...(stats?.l2Gate ? { l2Gate: stats.l2Gate } : {}),
        } : {}),
        // 门配置被拒（frontier+internal-only 等）：必须留痕，否则「为什么 L2 完全不动」无从查
        ...(stats?.l2GateError ? { l2GateError: stats.l2GateError } : {}),
        ...(config.operationSummaryPersistEnabled === true ? {
          opPersisted: stats?.opPersist?.persisted ?? null,
          opPersistSkipped: stats?.opPersist?.skipped ?? null,
          opPersistError: stats?.opPersist?.error ?? null,
          opBackfill: stats?.opBackfill ?? null,
        } : {}),
        batched: stats?.batched ?? null, batches: stats?.batches ?? null, foldedOps: stats?.foldedOps ?? null,
        foldFailed: stats?.fold?.failed ?? null, foldError: stats?.fold?.error ?? null,
        foldFailReasons: stats?.foldFailReasons ?? null,
        gstGroups: stats?.gst?.total ?? null, gstEnqueued: stats?.gst?.enqueued ?? null,
        gstReady: stats?.gst?.ready ?? null, gstFailed: stats?.gst?.failed ?? null,
        gstSkipped: stats?.gst?.skipped ?? null, gstSkippedNoMaterial: stats?.gst?.noMaterial ?? null, gstError: stats?.gst?.error ?? null,
        gstRetried: stats?.gst?.retryEnqueued ?? null,
        gstRepaired: gstRepairedCounts,
        ...(config.slimLedgerEnabled === true ? { ledgerRows: stats?.ledger?.rows ?? null, ledgerError: stats?.ledger?.error ?? null } : {}),
        // 异常可见性（2026-10-10 用户裁定）：材料缺失的 op / 全组皆缺的组——正常语料恒为 0。
        gstVanishedOps: stats?.gst?.vanishedOps ?? null, gstSkippedVanished: stats?.gst?.skippedVanished ?? null,
        gstCoalesced: stats?.gstCoalesced ?? null,
        hotHits: summary?.hotHits ?? null,
        hotKeys: (() => {
          const sid = typeof stats?.sessionId === 'string' ? stats.sessionId : '';
          if (sid === '' || !hotIndexBySession.has(sid)) return null;
          return hotIndexStats(hotIndexBySession.get(sid)).hotKeys;
        })(),
        // 精炼影子档字段：**仅在开启时**出现（默认关闭 → diag 行与改动前逐字段一致）
        ...(stats?.refine ? {
          refineRan: stats.refine.ran === true,
          refineSkip: stats.refine.skip ?? '',
          refineTurn: stats.refine.turn ?? null,
          refineC0: stats.refine.c0 ?? null,
          refineM: stats.refine.m ?? null,
          refineS: stats.refine.s ?? null,
          refineAlphaFa: stats.refine.alphaFa ?? null,
          refineAlphaMiss: stats.refine.alphaMiss ?? null,
          refineGuardRejected: stats.refine.guardRejected ?? null,
          refineSalvaged: stats.refine.salvaged ?? null,
          refineCandidates: stats.refine.candidates ?? null,
          refineCapped: stats.refine.capped ?? null,
          refineLlmCalls: stats.refine.llmCalls ?? null,
          refineMemo: stats.refine.memo ?? null,
          refineError: stats.refine.error ?? '',
          refineVotes: stats.refine.votes ?? null,
          refineAdoptedMerges: stats.refine.adoptedMerges ?? null,
          refineAppliedMerges: stats.refine.appliedMerges ?? null,
          refineApplySkipped: stats.refine.applySkipped ?? null,
          refineApplyErrors: stats.refine.applyErrors ?? null,
          refineStoreEvicted: stats.refine.storeEvicted ?? null,
          refineStoreRemoved: stats.refine.storeRemoved ?? null,
          refineStoreSize: stats.refine.storeSize ?? null,
        } : {}),
      };
      if (record.reason !== '') log.info?.('ca-op-slim pre-step 早退：' + record.reason);
    } catch (error) {
      record = {
        at: new Date().toISOString(), pid: process.pid, phase: 'throw', error: msgOf(error),
        stack: String(error?.stack ?? '').split('\n').slice(0, 4).join(' | '),
      };
      log.warn('ca-op-slim pre-step 编排失败（fail-open，保留原文）：' + msgOf(error));
    }
    writeDiag(config ?? {}, record);
    const decision = await next();
    let out = decision;
    // 会话起始参考资料注入（默认关）：作为独立 user 消息追加到本步请求尾部，与话题切换同口径；
    // 不改用户提问文本。DSH 0.2 无“零历史”注入通道，reference 会作为带 source 标记的消息记录。
    if (startupReality) {
      try {
        // B 方案（2026-10-24 用户裁定）：两段晋升未完成时暂缓 reality 起始注入。
        // 原因：tool-bootstrap 在未晋升阶段只放行 source.kind ∈ [user, goal]，
        // ca-op-slim reference 会被其 pre-step 过滤掉；此时注入等于白烧 4B/embedding。
        // 无晋升投影（非两段 preset / 投影不可用）时保持旧行为，不因缺投影停用 reality。
        const session = payload?.agent?.session;
        const promotion = session
          ? promotionStateOf(ctx, session, config.knowledgePromotionProjectionKey)
          : null;
        const deferred = startupPromotionDeferred(promotion, {
          anchorGate: config.knowledgePromotionAnchorGate !== false,
          maxBootstrapSteps: config.knowledgePromotionMaxBootstrapSteps,
          promoteAfterFirstResponse: true,
        });
        if (!deferred) {
          // 有晋升投影 = 两段 preset：允许在「首个已晋升 pre-step」注入（此时已有首轮真实 user），
          // 一次性仍由 injector 的 done 集合保证；无投影走旧的首轮语义。
          const injected = await startupReality(payload, { allowAfterFirstTurn: promotion !== null });
          if (injected && out && Array.isArray(out.messages)) {
            out = { ...out, messages: appendReferenceAsUserTail(out.messages, injected) };
          }
        }
      } catch (error) {
        log.warn('ca-op-slim reality 起始注入失败（fail-open，不改请求）：' + msgOf(error));
      }
    }
    // 话题切换参考资料注入（默认关）：把 reference 追加到当前用户输入尾部，当轮瞬态。
    if (topicReality) {
      try {
        const switched = await topicReality.inject(payload, out);
        if (switched && out && Array.isArray(out.messages)) {
          out = { ...out, messages: switched.messages };
        }
      } catch (error) {
        log.warn('ca-op-slim reality 话题切换注入失败（fail-open，不改请求）：' + msgOf(error));
      }
    }
    // OV 只读（默认关）：注入模式 await 一次并把 reference 追加到 messages 尾部；
    // 影子模式不 await、不改 out，只写候选日志。
    if (ovRecall) {
      try {
        const recalled = await ovRecall.recall(payload);
        if (recalled?.message && out && Array.isArray(out.messages)) {
          out = { ...out, messages: [...out.messages, recalled.message] };
          ovRecall.markAppended?.(payload?.agent?.session?.id, { messagesAfter: out.messages.length });
        }
      } catch (error) {
        log.warn('ca-op-slim OV 注入失败（fail-open，不改请求）：' + msgOf(error));
      }
    } else if (ovShadow) {
      try {
        void ovShadow.observe(payload).catch((error) => {
          log.warn('ca-op-slim OV shadow 观察失败（fail-open）：' + msgOf(error));
        });
      } catch (error) {
        log.warn('ca-op-slim OV shadow 启动失败（fail-open）：' + msgOf(error));
      }
    }
    return out;
  });
  // 3) 会话销毁清理
  ctx.on('session/disposed', (session) => {
    flushAllPausedWindows();        // 暂停风暴窗口先结清（否则最后一段折叠中的调用会被静默丢掉）
    const sessionId = sessionIdOf(session);
    if (sessionId !== '') {
      topicReality?.dispose?.(sessionId);
      ovShadow?.dispose?.(sessionId);
      ovRecall?.dispose?.(sessionId);
      foldedKeysBySession.delete(sessionId);
      hotIndexBySession.delete(sessionId);
      lastRunBySession.delete(sessionId);
      shadowWrittenBySession.delete(sessionId);
      refineStores.delete(sessionId);
      // P0-1：sessionStep 与 L1 落地 step 也跟着会话回收（否则长跑进程会攒住已销毁会话的计数）
      sessionStepBySession.delete(sessionId);
      l1StepBySession.delete(sessionId);
    }
  });
  writeMountMarker(config);
  setDegradeSink(log, { verbose: config?.degradedLogEnabled === true });
  // 降级账本（ca_degrade_ledger，2026-10-13 用户裁定「所有降级都必须可查」）：与 turn_stream 同库；
  // 懒打开、fail-open；数据只写库、**不进模型上下文**。注入时会把此前缓冲的降级行补写。
  try {
    const ledgerPath = String(config?.slimLedgerDbPath || config?.turnDbPath || '');
    if (ledgerPath !== '') setDegradeLedger(openDegradeLedger(ledgerPath));
  } catch (error) {
    log?.warn?.('ca-op-slim 降级账本装配失败（fail-open，降级仍计数与缓冲）：' + String(error?.message ?? error).slice(0, 160));
  }
  // 向量能力试点探测（一次性、非阻塞、fail-open）：结果落 <mountLog 同目录>/op-slim-vec-probe.log
  probeVecCapability({ mountLogPath: config?.mountLogPath ?? '', log, enabled: config?.vecProbeEnabled === true });
  log.info?.('ca-op-slim 已装配：操作块摘要（生成=' + (config?.summaryEnabled !== false ? 'on' : 'off')
    + '，折叠=' + (config?.foldEnabled !== false ? (config?.foldDryRun !== false ? 'dry-run' : 'on') : 'off')
    + '，模型=' + String(config?.summaryModel ?? '') + '）');
}

// ─── 观测面（调试/自证；不参与热路径） ──────────────────────────────────────────

/** 某会话全部块摘要缓存条目（升序） */
export function getSummaries(sessionId) {
  return summaryCache.list(String(sessionId));
}

/** 某会话摘要统计（done/pending/failed + token 收益） */
export function getSummaryStats(sessionId) {
  return summaryCacheStats(summaryCache, String(sessionId));
}

/** 某会话折叠留痕（升序） */
export function getFolds(session) {
  return getFoldStates(session);
}

/** 某会话最近一次 pre-step 编排统计 */
export function getLastRun(sessionId) {
  return lastRunBySession.get(String(sessionId)) ?? null;
}

/**
 * 三条 4B 队列的在飞状态（离线回填驱动的「真正排空」判据，2026-10-11 §5-3）。
 *
 * 为什么不能用账本 pending 当判据：账本只在 **pre-step 内**刷新，且跨进程重启后会残留
 * 旧 ref 的 pending 行 ⇒ 既滞后又永不清零。队列 gauge 是进程内实时值，dry-run 下也可用。
 * 队列是进程内单例（跨会话共享；离线脚本一次只跑一个会话）。
 * @returns {{ops:{waiting:number,active:number},gst:{waiting:number,active:number},turn:{waiting:number,active:number},total:number}}
 */
export function getQueueStats() {
  const one = (q) => ({
    waiting: typeof q?.size === 'function' ? q.size() : 0,
    active: typeof q?.active === 'function' ? q.active() : 0,
  });
  const ops = one(summaryQueue);
  const gst = one(gstQueue);
  const turn = one(turnQueue);
  return { ops, gst, turn, total: ops.waiting + ops.active + gst.waiting + gst.active + turn.waiting + turn.active };
}

/** 测试/运维：清空全部进程内运行时状态 */
export function clearRuntimeState() {
  summaryCache.clear();
  sessionStepBySession.clear();
  l1StepBySession.clear();
  hotIndexBySession.clear();
  foldedKeysBySession.clear();
  persistedOpKeysBySession.clear();
  backfilledOpSessions.clear();
  backfilledTurnSessions.clear();
  backfilledPhaseSessions.clear();
  lastRunBySession.clear();
  dryRunLoggedPlans.clear();
  shadowWrittenBySession.clear();
  refineStores.clear();
  if (summaryQueue) summaryQueue = null;
  if (gstQueue) gstQueue = null;
  if (turnQueue) turnQueue = null;
  ledgerWriter = null; ledgerWriterKey = '';
  lastLedgerAtBySession.clear();
  turnCache.clear();
  groupCache.clear();
}

export { OPS_KEY };
/** 失败分类器：仅供测试与诊断复用（纯函数，无状态） */
export { failLabel, isStableFailure };
