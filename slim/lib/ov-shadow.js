/**
 * lib/ov-shadow.js — OpenViking 影子只读（P0，2026-10-18）。
 *
 * 目的：在晋升后的首个 pre-step 查询 OV，记录候选与耗时，**不注入、不写回、不改请求**。
 * 用于先验证“OV 作为 L3 知识库”能否补足本地 realities，再决定是否进入只读注入阶段。
 *
 * 纪律：
 *   - 阶段一零请求：只有读到晋升投影且判定已晋升才查询。
 *   - 只读：不写 OV、不改 messages、不写会话日志。
 *   - fail-open：任何异常只落 shadow 日志，不影响 pre-step。
 *   - 不落正文：日志只记 URI/类型/分数/摘要长度与短预览，不记完整摘要。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { estimatePromptTokens } from './token-estimate.js';
import { semanticQueryOf } from './query-normalize.js';

export const OV_SHADOW_SCHEMA = 'ov-shadow/v1';

export const DEFAULT_OV_TARGETS = [
  'viking://resources/DSH++',
  'viking://user/default/resources/dsh-sessions',
  'viking://user/default/memories',
];

const PLACEHOLDER_RE = /(Directory overview is not generated|Directory abstract is not ready|abstract is not ready|\[no abstract\]|no abstract available)/i;
const USER_SOURCE_OK = (source) => source === undefined || source === null || source.kind === undefined || source.kind === 'user';

/** 会话事件（0.1.7+ snapshotEvents；回退 ownEvents / .events）。 */
export function sessionEventsOf(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const all = session.snapshotEvents();
      if (Array.isArray(all)) return all;
    }
    if (typeof session?.ownEvents === 'function') {
      const all = session.ownEvents();
      if (Array.isArray(all)) return all;
    }
  } catch { /* 回退 */ }
  return Array.isArray(session?.events) ? session.events : [];
}

/** 一条消息的纯文本。 */
export function textOfMessage(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  const content = Array.isArray(message.content) ? message.content : [];
  return content.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}

/**
 * 会话第一条真实用户消息。阶段一晋升可能发生在首轮中段或轮末；无论哪种，
 * 起始召回都应该针对“这个会话最初要做什么”，而不是触发时当前轮。
 */
export function firstRealUserText(session) {
  for (const evt of sessionEventsOf(session)) {
    if (!evt || evt.type !== 'user/message') continue;
    const msg = evt.data?.message ?? evt.data;
    if (!USER_SOURCE_OK(msg?.source)) continue;
    const text = textOfMessage(msg).trim();
    if (text) return text;
  }
  return '';
}

/** pre-step payload 里最后一条真实用户消息（回退；不认插件注入）。 */
export function claimedUserTextOf(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!USER_SOURCE_OK(msg?.source)) continue;
    const text = textOfMessage(msg).trim();
    if (text) return text;
  }
  return '';
}

/** 读二阶段晋升投影（只读；缺失/异常 → null，调用方 fail-closed）。 */
export function promotionStateOf(ctx, session, projectionKey) {
  const key = projectionKey || 'two-stage-promotion/bootstrap-stay-promoted';
  try {
    const state = ctx?.sessionProjections?.stateOf?.(session, key);
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null;
  }
}

/**
 * 与 tool-bootstrap 的 decidePromotion 同口径的只读镜像。
 * promoted 不是新投影字段，而是既有投影 flags 的纯函数；这里只读，不写回。
 */
export function isPromotedByProjection(state, opts = {}) {
  if (!state || typeof state !== 'object') return false;
  const anchorGate = opts.anchorGate !== false;
  const maxSteps = Number.isInteger(opts.maxBootstrapSteps) ? opts.maxBootstrapSteps : 4;
  const afterFirstResponse = opts.promoteAfterFirstResponse !== false;
  if (state.toolCalled && !anchorGate) return true;
  if (state.toolCalled && anchorGate && (state.anchored || state.steps >= maxSteps)) return true;
  if (state.toolCalled && anchorGate && afterFirstResponse && state.turnEnded) return true;
  if (!state.toolCalled && state.responded && afterFirstResponse) return true;
  return false;
}

function typeWeight(type) {
  if (type === 'resource') return 3;
  if (type === 'skill') return 2;
  return 1;
}

/** 单条 OV 命中 → 统一候选形状。 */
export function normalizeCandidate(raw, type, opts = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const uri = String(raw.uri ?? '').trim();
  if (!uri) return null;
  const abstract = String(raw.abstract ?? raw.overview ?? '').trim();
  if (!abstract || PLACEHOLDER_RE.test(abstract)) return null;
  const score = Number(raw.score);
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 0;
  if (!Number.isFinite(score) || score < minScore) return null;
  return {
    type,
    uri,
    score,
    level: Number.isInteger(raw.level) ? raw.level : null,
    abstract,
    title: String(raw.title ?? raw.name ?? '').trim() || uri.split('/').filter(Boolean).pop() || uri,
  };
}

/**
 * 解析 /api/v1/search/search?mode=list 的响应，过滤占位/空摘要/低分，按 URI 去重，
 * 再按分数与类型权重排序。
 */
export function normalizeCandidates(payload, opts = {}) {
  const result = payload?.result ?? payload ?? {};
  const buckets = [
    ['resource', result.resources],
    ['skill', result.skills],
    ['memory', result.memories],
  ];
  const byUri = new Map();
  for (const [type, list] of buckets) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const item = normalizeCandidate(raw, type, opts);
      if (!item) continue;
      const prev = byUri.get(item.uri);
      if (!prev || item.score > prev.score) byUri.set(item.uri, item);
    }
  }
  return [...byUri.values()]
    .sort((a, b) => (b.score - a.score) || (typeWeight(b.type) - typeWeight(a.type)))
    .slice(0, Number.isInteger(opts.limit) ? opts.limit : 8);
}

/** 构造 shadow 记录；只保留短预览，不落完整摘要。 */
export function buildShadowRecord(input) {
  const items = Array.isArray(input.candidates) ? input.candidates.slice(0, 8).map((item) => ({
    type: item.type,
    uri: item.uri,
    score: Number(item.score?.toFixed?.(4) ?? item.score),
    level: item.level,
    title: String(item.title ?? '').slice(0, 120),
    abstractChars: String(item.abstract ?? '').length,
    abstractPreview: String(item.abstract ?? '').slice(0, 160),
  })) : [];
  return {
    schema: OV_SHADOW_SCHEMA,
    ts: new Date().toISOString(),
    sessionId: String(input.sessionId ?? ''),
    turn: Number.isInteger(input.turn) ? input.turn : null,
    stage: input.stage ?? 'promoted-first-step',
    promoted: input.promoted === true,
    queryChars: String(input.query ?? '').length,
    queryPreview: String(input.query ?? '').slice(0, 120),
    ...(input.rawQuery !== undefined ? {
      queryRawChars: String(input.rawQuery ?? '').length,
      queryRawPreview: String(input.rawQuery ?? '').slice(0, 120),
    } : {}),
    latencyMs: Number.isFinite(input.latencyMs) ? Math.round(input.latencyMs) : null,
    counts: {
      resources: items.filter((i) => i.type === 'resource').length,
      skills: items.filter((i) => i.type === 'skill').length,
      memories: items.filter((i) => i.type === 'memory').length,
      total: items.length,
    },
    items,
    error: input.error ? String(input.error).slice(0, 240) : null,
  };
}

/** 调 OV search（list 模式；list 才支持 target_uri 分域）。 */
export async function searchOvCandidates(config, query, opts = {}) {
  const endpoint = String(config?.ovEndpoint ?? 'http://127.0.0.1:1933').replace(/\/+$/, '');
  const timeoutMs = Number.isFinite(config?.ovRecallTimeoutMs) ? config.ovRecallTimeoutMs : 2500;
  const limit = Number.isInteger(opts.limit)
    ? opts.limit
    : (Number.isInteger(config?.ovRecallLimit) ? config.ovRecallLimit : 6);
  const minScore = Number.isFinite(config?.ovRecallMinScore) ? config.ovRecallMinScore : 0.45;
  const targets = Array.isArray(config?.ovRecallTargets) && config.ovRecallTargets.length > 0
    ? config.ovRecallTargets
    : DEFAULT_OV_TARGETS;
  const levels = Array.isArray(config?.ovRecallLevels) && config.ovRecallLevels.length > 0
    ? config.ovRecallLevels
    : [1, 2];
  const body = {
    query: String(query ?? '').slice(0, 3000),
    mode: 'list',
    target_uri: targets,
    limit,
    score_threshold: minScore,
    level: levels,
    read_content: false,
  };
  const headers = { 'Content-Type': 'application/json' };
  const user = String(config?.ovUser ?? '').trim();
  if (user) headers['X-OpenViking-User'] = user;
  const resp = await fetch(endpoint + '/api/v1/search/search', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(100, timeoutMs)),
  });
  if (!resp.ok) throw new Error('OV search HTTP ' + resp.status);
  const payload = await resp.json();
  if (payload?.status && payload.status !== 'ok') {
    throw new Error('OV search status ' + payload.status + (payload.error ? ': ' + (payload.error.message ?? payload.error) : ''));
  }
  return normalizeCandidates(payload, { minScore, limit });
}

/**
 * 创建影子观察器。observe() 是异步的、内部吞错；调用方可以不 await，避免阻塞 pre-step。
 */
export function createOvShadow(deps = {}) {
  const ctx = deps.ctx;
  const config = deps.config ?? {};
  const log = deps.log ?? {};
  const seen = new Set();
  const gateMissing = new Set();
  let dirReady = false;
  const logPath = String(config.ovShadowLogPath ?? '');

  function append(record) {
    if (!logPath) return;
    try {
      if (!dirReady) {
        mkdirSync(dirname(logPath), { recursive: true });
        dirReady = true;
      }
      appendFileSync(logPath, JSON.stringify(record) + '\n');
    } catch (error) {
      log.warn?.('ca-op-slim OV shadow 日志写入失败（fail-open）：' + String(error?.message ?? error).slice(0, 160));
    }
  }

  async function observe(payload) {
    const session = payload?.agent?.session;
    const sessionId = String(session?.id ?? '');
    if (!sessionId || seen.has(sessionId)) return null;
    const state = promotionStateOf(ctx, session, config.knowledgePromotionProjectionKey);
    if (state === null) {
      if (!gateMissing.has(sessionId)) {
        gateMissing.add(sessionId);
        append(buildShadowRecord({ sessionId, turn: payload?.turn ?? null, stage: 'gate-missing', error: 'promotion projection unavailable' }));
      }
      return null;
    }
    const promoted = isPromotedByProjection(state, {
      anchorGate: config.knowledgePromotionAnchorGate !== false,
      maxBootstrapSteps: config.knowledgePromotionMaxBootstrapSteps ?? 4,
      promoteAfterFirstResponse: true,
    });
    if (!promoted) return null;
    seen.add(sessionId);
    const rawQuery = firstRealUserText(session) || claimedUserTextOf(payload?.messages);
    if (!rawQuery) {
      const rec = buildShadowRecord({ sessionId, turn: payload?.turn ?? null, stage: 'empty-query', promoted: true });
      append(rec);
      return rec;
    }
    const query = semanticQueryOf(rawQuery);
    const started = Date.now();
    try {
      const candidates = await searchOvCandidates(config, query);
      const rec = buildShadowRecord({
        sessionId,
        turn: payload?.turn ?? null,
        query,
        rawQuery,
        promoted: true,
        latencyMs: Date.now() - started,
        candidates,
      });
      append(rec);
      log.info?.('ca-op-slim OV shadow：session=' + sessionId + ' 候选=' + candidates.length + ' 耗时=' + rec.latencyMs + 'ms（只记录，不注入）');
      return rec;
    } catch (error) {
      const rec = buildShadowRecord({
        sessionId,
        turn: payload?.turn ?? null,
        query,
        rawQuery,
        promoted: true,
        latencyMs: Date.now() - started,
        error: error?.message ?? String(error),
      });
      append(rec);
      log.warn?.('ca-op-slim OV shadow 查询失败（fail-open，不影响 pre-step）：' + String(error?.message ?? error).slice(0, 160));
      return rec;
    }
  }

  function dispose(sessionId) {
    const id = String(sessionId ?? '');
    if (!id) return;
    seen.delete(id);
    gateMissing.delete(id);
  }

  return { observe, dispose };
}
