/**
 * lib/reality-topic.js — 话题切换时的 reality 检索与尾部注入（2026-10-18）。
 *
 * 参照 Hermes ca_assembler/topic_manager.py 的增量话题机制：
 *   - Jaccard（CJK 单字 + 二元组 + 英文词）对当前话题累积文本做增量归属；
 *   - 强制分割短语优先；≤5 字确认句延续当前话题；
 *   - 水位压力：会话 token 越大，Jaccard 越容易被扣减（长上下文里更愿意切）；
 *   - 切到新话题时，用当前提问检索 reality（embedding 预筛 + 4B 拣选，失败回落余弦），
 *     把参考资料作为**一条独立的一次性 reference 消息**附加到请求尾部
 *     （source.kind=ca-op-slim，不改用户消息内容；只在本步请求生效，不写会话日志）。
 *
 * 与 reality-startup.js 的分工：startup 只在会话起始注入一次；本模块只在**话题切换**时注入。
 * 两者共用同一个 reality 索引与检索/拣选/成文纯函数，不另起一套。
 *
 * 纪律：全链路 fail-open —— 索引缺失 / embedding 失败 / 4B 失败 / 解析失败一律不注入，
 * 绝不抛错击穿 pre-step；realityTopicSwitchEnabled=false（默认）时零网络、零行为变化。
 */
import {
  REALITY_REFERENCE_HEADER,
  claimedUserTextOf,
  embedText,
  centroidKeyForQuery,
  findRealityCandidates,
  pickRealities4B,
  buildStartupMessage,
} from './reality-startup.js';

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef]/;
const WORD_SPLIT_RE = /[a-zA-Z_][a-zA-Z0-9_]*|[0-9]+/g;

/** 强制话题分割短语（与 Hermes _FORCED_SPLIT_PATTERNS 同口径，去掉纯英文泛词）。 */
export const FORCED_SPLIT_PATTERNS = [
  '换话题', '聊点别的', '另一个', '说回', '下一个问题', '还有一个问题',
  '再问一个', '别提', '不管', '换个话题', '不说这个', '回到正题', '说重点',
  'topic switch', 'switching gears', 'shift topics', 'change of subject',
];

/** 中文实义字 + CJK 二元组 + 英文/数字词。 */
export function jaccardText(a, b) {
  const textA = String(a ?? '');
  const textB = String(b ?? '');
  const cjkA = new Set((textA.match(new RegExp(CJK_CHAR_RE.source, 'g')) ?? []));
  const cjkB = new Set((textB.match(new RegExp(CJK_CHAR_RE.source, 'g')) ?? []));
  const charsA = [...textA].filter((c) => CJK_CHAR_RE.test(c));
  const charsB = [...textB].filter((c) => CJK_CHAR_RE.test(c));
  const bigramA = new Set(charsA.slice(0, -1).map((c, i) => c + charsA[i + 1]));
  const bigramB = new Set(charsB.slice(0, -1).map((c, i) => c + charsB[i + 1]));
  const wordsA = new Set(textA.toLowerCase().match(WORD_SPLIT_RE) ?? []);
  const wordsB = new Set(textB.toLowerCase().match(WORD_SPLIT_RE) ?? []);
  const setA = new Set([...cjkA, ...bigramA, ...wordsA]);
  const setB = new Set([...cjkB, ...bigramB, ...wordsB]);
  if (setA.size === 0 && setB.size === 0) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter += 1;
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

/** 是否包含强制分割短语。 */
export function isForcedSplit(userText) {
  const s = String(userText ?? '').toLowerCase();
  if (!s) return false;
  return FORCED_SPLIT_PATTERNS.some((p) => s.includes(p.toLowerCase()));
}

/** 纯确认/简短消息（≤5 个字符）→ 延续当前话题；空消息也按延续。 */
export function isConfirmatory(userText) {
  const s = String(userText ?? '').trim();
  if (!s) return true;
  return [...s].length <= 5;
}

/**
 * 水位压力：会话 token 超过 start 后线性扣减 Jaccard，达到 peak 时扣满 penalty。
 * 与 Hermes _apply_water_pressure 同口径。
 */
export function applyWaterPressure(raw, totalTokens, opts = {}) {
  const j = Number(raw) || 0;
  const start = Number.isFinite(opts.startTokens) ? opts.startTokens : 5000;
  const peak = Number.isFinite(opts.peakTokens) ? opts.peakTokens : 20000;
  const penalty = Number.isFinite(opts.penalty) ? opts.penalty : 0.30;
  const tokens = Number(totalTokens) || 0;
  if (tokens <= start) return j;
  if (tokens >= peak) return j - penalty;
  return j - ((tokens - start) / Math.max(1, peak - start)) * penalty;
}

/** 新会话话题状态（不持久化；session/disposed 时清理）。 */
export function createTopicState() {
  return {
    topicId: null,
    profile: '',
    userTurns: 0,
    lastUserText: '',
    lastInjectTurn: 0,
    lastTransition: null,
  };
}

/**
 * 增量话题归属（纯函数：修改传入 state，返回本次判定）。
 * @param {ReturnType<typeof createTopicState>} state
 * @param {string} userText
 * @param {{entry?:number, chain?:number, totalTokens?:number, startTokens?:number, peakTokens?:number, penalty?:number}} [opts]
 * @returns {{type:'empty'|'same'|'start'|'continue'|'switch', topicId:number|null, previousTopicId:number|null, jaccard:number, rawJaccard?:number, reason?:string}}
 */
export function detectTopicTransition(state, userText, opts = {}) {
  const text = String(userText ?? '').trim();
  if (!text) return { type: 'empty', topicId: state.topicId, previousTopicId: null, jaccard: 0 };
  if (state.lastUserText === text) {
    return { type: 'same', topicId: state.topicId, previousTopicId: null, jaccard: 1 };
  }
  state.userTurns += 1;
  state.lastUserText = text;
  if (state.topicId === null) {
    state.topicId = 1;
    state.profile = text;
    const tr = { type: 'start', topicId: 1, previousTopicId: null, jaccard: 1 };
    state.lastTransition = tr;
    return tr;
  }
  const previousTopicId = state.topicId;
  if (isForcedSplit(text)) {
    state.topicId = previousTopicId + 1;
    state.profile = text;
    const tr = { type: 'switch', topicId: state.topicId, previousTopicId, jaccard: 0, reason: 'forced' };
    state.lastTransition = tr;
    return tr;
  }
  if (isConfirmatory(text)) {
    state.profile += ' ' + text;
    const tr = { type: 'continue', topicId: previousTopicId, previousTopicId, jaccard: 1, reason: 'confirmatory' };
    state.lastTransition = tr;
    return tr;
  }
  const raw = jaccardText(text, state.profile);
  const j = applyWaterPressure(raw, opts.totalTokens, opts);
  const entry = Number.isFinite(opts.entry) ? opts.entry : 0.04;
  if (j >= entry) {
    state.profile += ' ' + text;
    const tr = { type: 'continue', topicId: previousTopicId, previousTopicId, jaccard: j, rawJaccard: raw };
    state.lastTransition = tr;
    return tr;
  }
  state.topicId = previousTopicId + 1;
  state.profile = text;
  const tr = { type: 'switch', topicId: state.topicId, previousTopicId, jaccard: j, rawJaccard: raw, reason: 'jaccard' };
  state.lastTransition = tr;
  return tr;
}

/** 一条消息的纯文本（不限 source；用于取注入段文本）。 */
export function textOfMessage(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  const content = Array.isArray(message.content) ? message.content : [];
  return content.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}

/**
 * 创建话题切换注入器。
 * @param {{config?:object, index?:Array, getIndex?:() => Array, log?:object, estimate?:Function}} deps
 * @returns {{inject:(payload:any, decision:any)=>Promise<{messages:Array, realityIds:number[], transition:object}|null>, dispose:(sessionId:string)=>void, stateOf:(sessionId:string)=>object|null}}
 */
export function createTopicRealityInjector(deps = {}) {
  const config = deps.config ?? {};
  const indexOf = typeof deps.getIndex === 'function'
    ? deps.getIndex
    : () => (Array.isArray(deps.index) ? deps.index : []);
  const log = deps.log ?? {};
  const states = new Map();
  const topK = Number.isInteger(config.realityTopK) && config.realityTopK > 0 ? config.realityTopK : 3;
  const timeoutMs = Number.isFinite(config.realityTopicTimeoutMs) ? config.realityTopicTimeoutMs : 12000;
  const cooldown = Number.isInteger(config.realityTopicCooldownTurns) ? config.realityTopicCooldownTurns : 2;
  const pickMode = config.realityTopicPickMode === 'cosine' ? 'cosine' : '4b';

  return {
    async inject(payload, decision) {
      try {
        const sessionId = String(payload?.agent?.session?.id ?? '');
        const key = sessionId || '__unknown__';
        let state = states.get(key);
        if (!state) { state = createTopicState(); states.set(key, state); }
        const messages = Array.isArray(decision?.messages) ? decision.messages : [];
        const userText = claimedUserTextOf(messages);
        if (!userText) return null;
        let totalTokens = 0;
        for (const m of messages) totalTokens += Math.ceil(textOfMessage(m).length / 4);
        const transition = detectTopicTransition(state, userText, {
          entry: config.realityTopicEntry,
          chain: config.realityTopicChain,
          totalTokens,
          startTokens: config.realityTopicWaterStartTokens,
          peakTokens: config.realityTopicPeakTokens,
          penalty: config.realityTopicWaterPenalty,
        });
        if (transition.type !== 'switch') return null;
        if (state.userTurns - state.lastInjectTurn < cooldown) {
          log.info?.('ca-op-slim 话题切换 T' + transition.previousTopicId + '→T' + transition.topicId
            + '：冷却中（' + (state.userTurns - state.lastInjectTurn) + '/' + cooldown + '），不注入');
          return null;
        }
        let emb = null;
        try {
          emb = await embedText(userText, config.realityEmbedUrl, config.realityEmbedModel, { timeoutMs });
        } catch (error) {
          log.warn?.('ca-op-slim 话题切换注入：embedding 失败（不注入）：' + String(error?.message ?? error));
          return null;
        }
        if (!emb) return null;
        // 热加载：每次话题切换读取当前索引；timer 新写入的 reality 不必重启才可见。
        const index = indexOf();
        if (!Array.isArray(index) || index.length === 0) return null;
        const centroidKey = centroidKeyForQuery(userText, config.realityCentroidKey, config.realityShortQueryMaxChars);
        const pool = findRealityCandidates(emb, index, sessionId, {
          minScore: config.realityMinScore,
          poolSize: config.realityPoolSize,
          profiles: config.realityProfiles,
          centroidKey,
          kinds: config.realityInjectKinds,
        });
        if (pool.length === 0) return null;
        let chosen = [];
        if (pickMode === 'cosine') {
          chosen = pool.slice(0, topK);
        } else {
          const picked = await pickRealities4B(userText, pool, {
            url: config.realityPickUrl, model: config.realityPickModel, topK, timeoutMs,
          });
          if (picked.status !== 'ok') {
            chosen = pool.slice(0, topK);
            log.info?.('ca-op-slim 话题切换注入：4B 拣选失败，回落余弦 top-' + topK);
          } else {
            chosen = picked.picked.map((p) => pool[p.index]).filter(Boolean);
          }
        }
        if (chosen.length === 0) return null; // 4B 判「全新话题」= 合法空注入
        const built = buildStartupMessage(chosen, { tokenLimit: config.realityTokenLimit, estimate: deps.estimate });
        if (!built?.message) return null;
        state.lastInjectTurn = state.userTurns;
        log.info?.('ca-op-slim 话题切换注入：T' + transition.previousTopicId + '→T' + transition.topicId
          + ' j=' + Number(transition.jaccard || 0).toFixed(3) + ' 条=' + built.realityIds.length
          + '（reality_id=' + built.realityIds.join(',') + '）');
        return {
          // 一次性附加：作为独立 reference 消息放在请求尾部，不改用户消息内容。
          messages: [...messages, built.message],
          realityIds: built.realityIds,
          transition,
        };
      } catch (error) {
        log.warn?.('ca-op-slim 话题切换注入失败（fail-open，不改请求）：' + String(error?.message ?? error));
        return null;
      }
    },
    dispose(sessionId) { states.delete(String(sessionId ?? '')); },
    stateOf(sessionId) { return states.get(String(sessionId ?? '')) ?? null; },
  };
}

/** 兼容显式引用（避免 bundler 把 header 当未使用）。 */
export { REALITY_REFERENCE_HEADER };
