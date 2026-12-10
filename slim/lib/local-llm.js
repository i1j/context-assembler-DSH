/**
 * ca-op-slim/lib/local-llm.js — 本地 LLM 唯一调用入口（2026-10-18）。
 *
 * 目标：所有本地 /api/generate 调用（strand-reality、reality-startup、strand-summary、
 * op-summarize、后续 4B 摘要）共用这一层；不在各脚本里重复 fetch/重试/超时/JSON 解析。
 *
 * 默认：4B / 127.0.0.1:11435 / normal 优先级 / 2 次尝试 / 60s。
 * 关键选项：url、model、api('ollama'|'openai')、timeoutMs、maxTokens、temperature、format、
 *           priority、keepAlive、think、retries、numCtx、seed、errorLabel、fetchFn（测试注入）。
 */
import { parseJsonTolerant } from './json-repair.js';

export const LOCAL_LLM_URL = 'http://127.0.0.1:11435';
export const LOCAL_LLM_MODEL = 'qwen3:4b-instruct-2507-q4_K_M';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normalizeUrl = (url) => String(url || LOCAL_LLM_URL).replace(/\/+$/, '');

/**
 * 本地 LLM 调用参数（generateLocalResult / Text / Json 共用）。
 * @typedef {{url?:string, model?:string, api?:string, timeoutMs?:number, maxTokens?:number,
 *   temperature?:number, retries?:number, format?:string, priority?:string, numCtx?:number,
 *   keepAlive?:string, seed?:number, think?:boolean, errorLabel?:string,
 *   fetchFn?:Function, allowArray?:boolean}} LocalLlmOpts
 */

/**
 * 生成并返回完整结果（text/truncated/usage），供需要 token 观测的调用方使用。
 * @param {string} prompt
 * @param {LocalLlmOpts} [opts]
 * @returns {Promise<{text:string,truncated:boolean,model:string,doneReason:string,promptEvalCount:number,evalCount:number}>}
 */
export async function generateLocalResult(prompt, opts = {}) {
  const url = normalizeUrl(opts.url);
  const model = String(opts.model || LOCAL_LLM_MODEL);
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 60000;
  const maxTokens = Number.isFinite(opts.maxTokens) ? opts.maxTokens : 512;
  const temperature = Number.isFinite(opts.temperature) ? opts.temperature : 0.1;
  const retries = Math.max(1, Number.isInteger(opts.retries) ? opts.retries : 2);
  const priority = ['high', 'normal', 'low'].includes(String(opts.priority ?? '').toLowerCase())
    ? String(opts.priority).toLowerCase() : 'normal';
  const format = opts.format === false || opts.format === null ? null : (opts.format || 'json');
  const api = opts.api === 'openai' ? 'openai' : 'ollama';
  const errorLabel = String(opts.errorLabel || 'local llm');
  const fetchFn = opts.fetchFn || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('local llm: fetch unavailable');

  const baseHeaders = { 'Content-Type': 'application/json', 'X-Queue-Priority': priority };
  const ollamaBody = {
    model,
    prompt: String(prompt ?? ''),
    stream: false,
    options: {
      temperature,
      num_predict: maxTokens,
      num_ctx: Number.isFinite(opts.numCtx) ? opts.numCtx : 8192,
      ...(Number.isInteger(opts.seed) ? { seed: opts.seed } : {}),
    },
  };
  if (format) ollamaBody.format = format;
  if (Number.isFinite(opts.keepAlive)) ollamaBody.keep_alive = opts.keepAlive;
  if (typeof opts.think === 'boolean') ollamaBody.think = opts.think;
  const openaiBody = {
    model,
    messages: [{ role: 'user', content: String(prompt ?? '') }],
    max_tokens: maxTokens,
    temperature,
    stream: false,
  };

  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const resp = await fetchFn(url + (api === 'openai' ? '/v1/chat/completions' : '/api/generate'), {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify(api === 'openai' ? openaiBody : ollamaBody),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp || resp.ok !== true) {
        let body = '';
        try { body = String(await resp.text()).replace(/\s+/g, ' ').trim().slice(0, 200); } catch { body = ''; }
        throw new Error(errorLabel + ' http ' + String(resp?.status ?? 'unknown') + (body ? ' :: ' + body : ''));
      }
      if (api === 'openai') {
        const j = await resp.json();
        const choice = Array.isArray(j?.choices) ? j.choices[0] : null;
        const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
        const finish = String(choice?.finish_reason ?? '');
        const usage = j?.usage ?? {};
        return {
          text,
          truncated: finish === 'length',
          model,
          doneReason: finish,
          promptEvalCount: Number.isFinite(Number(usage.prompt_tokens)) ? Number(usage.prompt_tokens) : 0,
          evalCount: Number.isFinite(Number(usage.completion_tokens)) ? Number(usage.completion_tokens) : 0,
        };
      }
      const j = await resp.json();
      const text = typeof j?.response === 'string' ? j.response : '';
      const doneReason = typeof j?.done_reason === 'string' ? j.done_reason : '';
      return {
        text,
        truncated: doneReason === 'length',
        model,
        doneReason,
        promptEvalCount: Number.isFinite(Number(j?.prompt_eval_count)) ? Number(j.prompt_eval_count) : 0,
        evalCount: Number.isFinite(Number(j?.eval_count)) ? Number(j.eval_count) : 0,
      };
    } catch (error) {
      lastErr = error;
    }
    if (attempt + 1 < retries) await sleep(800 * (attempt + 1));
  }
  throw new Error(errorLabel + ' generate failed: ' + String(lastErr?.message ?? lastErr ?? 'unknown'));
}

/**
 * 本地 LLM 可用性预检（2026-10-23，防 2026-10-20 proxy paused 事故复现）。
 *
 * 先查 ollama-proxy 的 `/proxy/status`（paused=true 直接判不可用，避免把 paused 当成
 * “模型返回空/解析失败”而走确定性兜底）；代理未部署（404）时回退 `/api/tags` 只证明端点可达。
 * 已知局限：tags 可达不等于模型已加载/可生成；本预检只挡端点停摆与显式 pause，不替代 generate 的失败处理。
 * @param {LocalLlmOpts} [opts]
 * @returns {Promise<{ok:boolean, paused?:boolean, checked:'proxy'|'tags'|'none', status?:number, models?:string[], model?:string, error?:string}>}
 */
export async function probeLocalLlm(opts = {}) {
  const url = normalizeUrl(opts.url);
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 5000;
  const model = String(opts.model || LOCAL_LLM_MODEL);
  if (typeof fetchFn !== 'function') return { ok: false, checked: 'none', error: 'fetch unavailable' };
  let lastErr = null;
  try {
    const resp = await fetchFn(url + '/proxy/status', { signal: AbortSignal.timeout(timeoutMs) });
    if (resp && resp.ok === true) {
      let status = null;
      try { status = await resp.json(); } catch { status = null; }
      if (status && typeof status === 'object') {
        const paused = status.paused === true;
        return { ok: !paused, paused, checked: 'proxy', status: Number(resp.status) || 200,
          ...(paused ? { error: 'proxy paused' } : {}) };
      }
    }
  } catch (error) { lastErr = error; }
  try {
    const resp = await fetchFn(url + '/api/tags', { signal: AbortSignal.timeout(timeoutMs) });
    if (resp && resp.ok === true) {
      let body = null;
      try { body = await resp.json(); } catch { body = null; }
      const models = Array.isArray(body?.models) ? body.models.map((m) => String(m?.name ?? m?.model ?? '')).filter(Boolean) : [];
      return { ok: true, paused: false, checked: 'tags', status: Number(resp.status) || 200, models, model };
    }
    return { ok: false, checked: 'tags', status: Number(resp?.status) || 0, error: 'tags http ' + String(resp?.status ?? 'unknown') };
  } catch (error) {
    return { ok: false, checked: 'none', error: String(error?.message ?? error ?? lastErr ?? 'unknown') };
  }
}

/**
 * 生成文本（/api/generate 或 /v1/chat/completions，stream=false）。
 * @param {string} prompt
 * @param {LocalLlmOpts} [opts] 同 generateLocalResult
 * @returns {Promise<string>}
 */
export async function generateLocalText(prompt, opts = {}) {
  const result = await generateLocalResult(prompt, opts);
  const text = String(result.text ?? '').trim();
  if (!text) throw new Error('local llm empty response');
  return text;
}

/**
 * 生成并解析 JSON 对象（宽松解析；数组默认拒绝）。
 * @param {string} prompt
 * @param {LocalLlmOpts} [opts] 同 generateLocalText，另有 allowArray
 * @returns {Promise<object|Array>}
 */
export async function generateLocalJson(prompt, opts = {}) {
  const text = await generateLocalText(prompt, opts);
  const raw = parseJsonTolerant(text);
  const parsed = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
  if (parsed === null || parsed === undefined) throw new Error('local llm json parse failed');
  if (Array.isArray(parsed) && !opts.allowArray) throw new Error('local llm json is array');
  if (typeof parsed !== 'object') throw new Error('local llm json is not object');
  return parsed;
}
