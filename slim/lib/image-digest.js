/**
 * lib/image-digest.js — **已停用**（历史 image digest / tesseract 版本；不再接线）
 *
 * 现状：本地 OCR CPU 成本过高，主路径已改为 lib/image-note.js（首轮云端识别结果 → L1 补充）。
 * 本文件仅保留为历史参考/未接线模块；不要在新配置中启用 imageDigestEnabled。
 *
 * 目标：在 agent/pre-step、next() 之前扫当前 surface，把旧图片块 OCR 成稳定文本，
 * 再用一条同 role 的 replacement 消息做 surface replace。这样：
 *   - 图片在进入下一次请求前就被换掉，不会先以原图进入 N 次请求；
 *   - tool/result 保留 toolCallId，配对不变，不引入 foreign-node；
 *   - 原始事件仍在日志里；surface/UI 显示 digest 文本（不是缩略图）；
 *   - 失败 fail-open 保留原图，并写固定失败/冷却，避免每次重试改写前缀。
 *
 * DSH 0.1.7 的 pre-step decision.messages 只是本步准入的 user 消息，不含 tool/result 历史；
 * 所以这里必须扫 session.surface，而不是只投影 decision.messages。
 *
 * 引擎默认是本地 tesseract（零云端调用）；只做 OCR，不做视觉理解。
 * 因此默认策略是 latest-k：最近 K 张保留原图，旧图才替换为 digest。
 * all 适合纯文本任务；视觉验收/像素级排查应保留原图。
 *
 * 纯函数（collectImageBlocks / replaceImageBlocks / renderImageDigest）不依赖 DSH；
 * 运行时包装（createImageDigestRuntime）才接触 session / attachments / tesseract / 缓存。
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_IMAGE_DIGEST = Object.freeze({
  enabled: false,
  mode: 'latest-k',
  keepLatest: 1,
  maxPerStep: 4,
  maxChars: 600,
  minChars: 24,
  timeoutMs: 4000,
  budgetMs: 12000,
  lang: 'chi_sim',
  psm: 6,
  binary: 'tesseract',
  dryRun: true,
  cachePath: '',
  diagPath: '',
  failureCooldownMs: 60000,
  maxCacheEntries: 2000,
});

const MEDIA_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
});

/** 把任意配置归一化成运行时参数；未知/非法值回落到安全默认。 */
export function normalizeImageDigestConfig(config = {}) {
  const mode = config.imageDigestMode === 'all' ? 'all' : 'latest-k';
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    enabled: config.imageDigestEnabled === true,
    mode,
    keepLatest: Math.max(0, Math.trunc(num(config.imageDigestKeepLatest, DEFAULT_IMAGE_DIGEST.keepLatest))),
    maxPerStep: Math.max(1, Math.trunc(num(config.imageDigestMaxPerStep, DEFAULT_IMAGE_DIGEST.maxPerStep))),
    maxChars: Math.max(80, Math.trunc(num(config.imageDigestMaxChars, DEFAULT_IMAGE_DIGEST.maxChars))),
    minChars: Math.max(0, Math.trunc(num(config.imageDigestMinChars, DEFAULT_IMAGE_DIGEST.minChars))),
    timeoutMs: Math.max(200, Math.trunc(num(config.imageDigestTimeoutMs, DEFAULT_IMAGE_DIGEST.timeoutMs))),
    budgetMs: Math.max(500, Math.trunc(num(config.imageDigestBudgetMs, DEFAULT_IMAGE_DIGEST.budgetMs))),
    lang: String(config.imageDigestLang || DEFAULT_IMAGE_DIGEST.lang),
    psm: Math.max(0, Math.min(13, Math.trunc(num(config.imageDigestPsm, DEFAULT_IMAGE_DIGEST.psm)))),
    binary: String(config.imageDigestBinary || DEFAULT_IMAGE_DIGEST.binary),
    dryRun: config.imageDigestDryRun !== false,
    cachePath: String(config.imageDigestCachePath || ''),
    diagPath: String(config.imageDigestDiagPath || ''),
    failureCooldownMs: Math.max(0, Math.trunc(num(config.imageDigestFailureCooldownMs, DEFAULT_IMAGE_DIGEST.failureCooldownMs))),
    maxCacheEntries: Math.max(1, Math.trunc(num(config.imageDigestMaxCacheEntries, DEFAULT_IMAGE_DIGEST.maxCacheEntries))),
  };
}

/** 递归判断 content 是否含 image（兼容 tool-result 的嵌套 content）。 */
export function contentHasImage(blocks) {
  return Array.isArray(blocks) && blocks.some((b) => b?.type === 'image' || (b?.type === 'tool-result' && contentHasImage(b.content)));
}

/** 递归统计图片块数量。 */
export function countImageBlocks(messages) {
  let n = 0;
  const walk = (blocks) => {
    for (const b of Array.isArray(blocks) ? blocks : []) {
      if (b?.type === 'image') n += 1;
      else if (b?.type === 'tool-result' && contentHasImage(b.content)) walk(b.content);
    }
  };
  for (const m of Array.isArray(messages) ? messages : []) walk(m?.content);
  return n;
}

/** OCR 文本清洗：去 NUL、行尾空白、连续空行，保留换行结构。 */
export function normalizeOcrText(text) {
  return String(text ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 图片块的稳定缓存键；attachmentId 缺失时退化为尺寸/名称。 */
export function imageDigestKey(block, opts = {}) {
  const ref = block?.attachment ?? {};
  const id = String(ref.attachmentId || '');
  const fallback = [ref.name, ref.bytes, ref.width, ref.height].filter((v) => v !== undefined && v !== '').join('|');
  return [id || fallback || 'unknown', opts.lang || '', String(opts.psm ?? ''), String(opts.maxChars ?? '')].join('\u0000');
}

/**
 * 生成模型可见的 digest 文本。不把可变错误文本写进这里（保护前缀缓存）。
 * @param {{attachment?:object, text:string, engine?:string, maxChars?:number, truncated?:boolean}} a
 * @returns {string}
 */
export function renderImageDigest({ attachment, text, engine, maxChars = 600, truncated = false }) {
  const body = normalizeOcrText(text);
  const clipped = body.length > maxChars ? body.slice(0, maxChars) + '\n[digest truncated]' : body;
  const ref = attachment ?? {};
  const size = ref.width && ref.height ? ref.width + 'x' + ref.height : 'unknown';
  const name = typeof ref.name === 'string' && ref.name !== '' ? ref.name : 'unnamed';
  const id = typeof ref.attachmentId === 'string' && ref.attachmentId !== '' ? ref.attachmentId : 'unknown';
  return [
    '[image digest]',
    'attachment: ' + id,
    'name: ' + name,
    'size: ' + size,
    'engine: ' + (engine || 'tesseract'),
    'ocr:',
    clipped || '[no text detected]',
    truncated || body.length > maxChars ? '[note: OCR text truncated]' : '',
    '[note: text-only digest; re-read the original image if pixel-level detail is needed]',
  ].filter((line) => line !== '').join('\n');
}

/** 把原图路径插进 digest（缓存文本不含 path，避免同一附件不同路径互相污染）。 */
function digestWithPath(text, path) {
  const value = String(path || '');
  if (value === '' || typeof text !== 'string') return text;
  if (text.includes('\npath: ')) return text;
  const line = 'path: ' + value;
  return text.includes('\nocr:') ? text.replace('\nocr:', '\n' + line + '\nocr:') : text + '\n' + line;
}

/**
 * 纯投影：保留最后 keepLatest 张原图，其余图片交给 digestOf 生成文本。
 * digestOf 返回 null/空串 = 该图 fail-open 保留原图。
 * 不修改入参；只克隆发生变化的 message / tool-result。
 * @param {object[]} messages
 * @param {{keepLatest?:number, digestOf?:((block:object, info:{index:number})=>Promise<string|null>|string|null)|null}} [opts]
 * @returns {Promise<{messages:any[], stats:{imagesTotal:number, imagesKept:number, imagesDigested:number,
 *   imagesFailed:number, chars:number, changed:boolean}, changed:boolean}>} messages 是 DSH 请求消息（异构，按块访问）
 */
export async function projectImageMessages(messages, { keepLatest = 0, digestOf } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const total = countImageBlocks(list);
  const keep = Math.max(0, Math.trunc(Number(keepLatest) || 0));
  const keepFrom = Math.max(0, total - keep);
  let index = 0;
  const stats = { imagesTotal: total, imagesKept: 0, imagesDigested: 0, imagesFailed: 0, chars: 0, changed: false };

  const walk = async (blocks) => {
    const out = [];
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block?.type === 'image') {
        const at = index++;
        if (at >= keepFrom) {
          out.push(block);
          stats.imagesKept += 1;
          continue;
        }
        const text = typeof digestOf === 'function' ? await digestOf(block, { index: at }) : null;
        if (typeof text === 'string' && text.trim() !== '') {
          out.push({ type: 'text', text });
          stats.imagesDigested += 1;
          stats.chars += text.length;
          stats.changed = true;
        } else {
          out.push(block);
          stats.imagesFailed += 1;
        }
        continue;
      }
      if (block?.type === 'tool-result' && contentHasImage(block.content)) {
        const content = await walk(block.content);
        out.push({ ...block, content });
        continue;
      }
      out.push(block);
    }
    return out;
  };

  const out = [];
  for (const message of list) {
    if (!contentHasImage(message?.content)) {
      out.push(message);
      continue;
    }
    out.push({ ...message, content: await walk(message.content) });
  }
  return { messages: out, stats };
}

/** 默认读附件：attachments.readImage；服务不可用则抛错由上层 fail-open。 */
async function defaultReadImage(ctx, block, signal) {
  const attachments = serviceOf(ctx, 'attachments');
  if (!attachments || typeof attachments.readImage !== 'function') {
    throw new Error('attachments service unavailable');
  }
  const stored = await attachments.readImage(block?.attachment, signal);
  if (!stored?.data) throw new Error("attachments.readImage returned no 'data' bytes");
  return {
    data: stored.data,
    mediaType: stored.ref?.mediaType ?? block?.attachment?.mediaType,
  };
}

function serviceOf(ctx, name) {
  if (typeof ctx?.get === 'function') {
    try {
      const value = ctx.get(name);
      if (value !== undefined) return value;
    } catch { /* fall through */ }
  }
  try { return ctx?.[name]; } catch { return undefined; }
}

/** 默认 OCR：本地 tesseract；临时文件 0600，结束即删。 */
export async function runTesseract({ data, mediaType, lang = 'chi_sim', psm = 6, timeoutMs = 4000, signal, binary = 'tesseract' }) {
  const ext = MEDIA_EXT[mediaType];
  if (!ext) throw new Error('unsupported image media type ' + String(mediaType));
  if (!data) throw new Error('empty image data');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-image-digest-'));
  try {
    const file = join(dir, 'image' + ext);
    await writeFile(file, Buffer.from(data), { mode: 0o600 });
    const { stdout } = await execFileAsync(binary, [file, 'stdout', '-l', lang, '--psm', String(psm)], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      signal,
      windowsHide: true,
    });
    return String(stdout ?? '');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 内存 + 可选 JSONL 的 digest 缓存；同一 attachment 只 OCR 一次。 */
export function createImageDigestCache({ path = '', maxEntries = 2000, failureCooldownMs = 60000, now = Date.now } = {}) {
  const map = new Map();
  const file = String(path || '');
  if (file !== '' && existsSync(file)) {
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        const row = JSON.parse(line);
        if (row && typeof row.key === 'string') map.set(row.key, row);
      }
    } catch { /* fail-open：坏缓存当空 */ }
  }
  const trim = () => {
    while (map.size > maxEntries) {
      const first = map.keys().next();
      if (first.done) break;
      map.delete(first.value);
    }
  };
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (hit.status === 'failed') {
        if (now() - Number(hit.at || 0) < failureCooldownMs) return hit;
        map.delete(key);
        return null;
      }
      return hit;
    },
    set(key, value) {
      const row = { key, at: now(), ...value };
      map.set(key, row);
      trim();
      if (file !== '') {
        try {
          mkdirSync(dirname(file), { recursive: true });
          appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
        } catch { /* fail-open */ }
      }
      return row;
    },
    size() { return map.size; },
    clear() { map.clear(); },
  };
}

/** 递归收集一个 content 数组里的图片块；index 是消息内深度优先序号。 */
export function collectImageBlocks(blocks) {
  const out = [];
  let index = 0;
  const walk = (list) => {
    for (const block of Array.isArray(list) ? list : []) {
      if (block?.type === 'image') {
        out.push({ index: index++, block });
      } else if (block?.type === 'tool-result' && Array.isArray(block.content)) {
        walk(block.content);
      }
    }
  };
  walk(blocks);
  return out;
}

/** 把指定序号的图片块替换成文本；texts: Map<index, text>。不修改入参。 */
export function replaceImageBlocks(blocks, texts) {
  let index = 0;
  const walk = (list) => {
    const out = [];
    for (const block of Array.isArray(list) ? list : []) {
      if (block?.type === 'image') {
        const text = texts.get(index++);
        out.push(typeof text === 'string' && text !== '' ? { type: 'text', text } : block);
        continue;
      }
      if (block?.type === 'tool-result' && Array.isArray(block.content)) {
        out.push({ ...block, content: walk(block.content) });
        continue;
      }
      out.push(block);
    }
    return out;
  };
  return walk(blocks);
}

/** 当前 surface 上所有带图片的 user/message 与 tool/result（按 surface 顺序）。 */
export function surfaceImageTargets(session) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const out = [];
  for (const seq of nodes) {
    const event = typeof session?.eventAt === 'function' ? session.eventAt(seq) : null;
    if (!event || (event.type !== 'user/message' && event.type !== 'tool/result')) continue;
    const message = event.type === 'user/message' ? event.data : event.data?.message;
    const images = collectImageBlocks(message?.content);
    if (images.length > 0) out.push({ seq, event, message, images });
  }
  return out;
}

function replacementData(target, message) {
  if (target.event.type === 'user/message') return { ...target.event.data, content: message.content };
  return { ...target.event.data, message };
}

/**
 * 运行时：读附件 -> tesseract -> digest 文本 -> 缓存。
 * readImage / runOcr 可注入（单测不碰真实附件与子进程）。
 *
 * 关掉时（enabled=false）`project` 原样返回且 **stats 为 null**（零成本、零字段），
 * 故调用方读 stats 前必须先判 `enabled`。
 * @param {{ctx?:object, config?:object, log?:object|null,
 *   readImage?:((block:object, signal:any)=>Promise<{data:any, mediaType?:string}>)|null,
 *   runOcr?:((a:object)=>Promise<string>)|null, now?:Function}} [opts]
 * @returns {{enabled:boolean, opts?:object,
 *   prepare:(session:any, signal?:any, meta?:object)=>Promise<{stats:any, changed:boolean}>,
 *   project:(messages:any[], signal?:any, meta?:object)=>
 *     Promise<{messages:any[], stats:any, changed:boolean}>}}
 */
export function createImageDigestRuntime({ ctx, config = {}, log = null, readImage = null, runOcr = null, now = Date.now } = {}) {
  const opts = normalizeImageDigestConfig(config);
  if (!opts.enabled) return {
    enabled: false,
    async prepare() { return { stats: null, changed: false }; },
    async project(messages) { return { messages, stats: null, changed: false }; },
  };

  const cache = createImageDigestCache({ path: opts.cachePath, maxEntries: opts.maxCacheEntries, failureCooldownMs: opts.failureCooldownMs, now });
  const read = typeof readImage === 'function' ? readImage : (block, signal) => defaultReadImage(ctx, block, signal);
  const ocr = typeof runOcr === 'function' ? runOcr : runTesseract;
  let warned = false;

  async function digestOf(block, signal, canWork = null) {
    const key = imageDigestKey(block, opts);
    const hit = cache.get(key);
    if (hit?.status === 'done' && typeof hit.text === 'string' && hit.text !== '') return { text: hit.text, work: false };
    if (hit?.status === 'failed' || hit?.status === 'empty') return { text: null, work: false };
    if (typeof canWork === 'function' && canWork() !== true) return { text: null, work: false, skipped: true };
    try {
      const stored = await read(block, signal);
      const raw = await ocr({
        data: stored?.data,
        mediaType: stored?.mediaType ?? block?.attachment?.mediaType,
        lang: opts.lang,
        psm: opts.psm,
        timeoutMs: opts.timeoutMs,
        signal,
        binary: opts.binary,
      });
      const text = normalizeOcrText(raw);
      if (text.length < opts.minChars) {
        cache.set(key, { status: 'empty' });
        return { text: null, work: true };
      }
      const rendered = renderImageDigest({
        attachment: block?.attachment,
        text,
        engine: opts.binary + ' -l ' + opts.lang + ' --psm ' + opts.psm,
        maxChars: opts.maxChars,
        truncated: text.length > opts.maxChars,
      });
      cache.set(key, { status: 'done', text: rendered, engine: opts.binary });
      return { text: rendered, work: true };
    } catch (error) {
      if (!warned) {
        warned = true;
        log?.warn?.('ca-op-slim image digest 失败（fail-open，保留原图）：' + String(error?.message ?? error).slice(0, 200));
      }
      cache.set(key, { status: 'failed' });
      return { text: null, work: true };
    }
  }

  return {
    enabled: true,
    opts,
    /**
     * 在 pre-step、next() 之前即时替换 surface 上的旧图片：
     * 读当前 surface 的 user/message 与 tool/result，保留最近 K 张，其余 OCR 后
     * 用一条同 role 的 replacement 消息做 surface replace（tool/result 保留 toolCallId，配对不变）。
     * 这是“step 结束后直接替换”——图片在进入下一次请求前就被换掉，不会先以原图进入 N 次请求。
     */
    async prepare(session, signal = undefined, meta = {}) {
      const started = now();
      const targets = surfaceImageTargets(session);
      const total = targets.reduce((n, t) => n + t.images.length, 0);
      if (total === 0) return { stats: null, changed: false };
      const keep = opts.mode === 'all' ? 0 : opts.keepLatest;
      const keepFrom = Math.max(0, total - keep);
      const stats = {
        imagesTotal: total, imagesKept: 0, imagesDigested: 0, imagesFailed: 0, imagesSkipped: 0,
        chars: 0, changed: false,
      };
      let work = 0;
      let budgetExceeded = false;
      let appendFailed = 0;
      let applied = 0;
      let at = 0;
      for (const target of targets) {
        const texts = new Map();
        for (const image of target.images) {
          const index = at++;
          if (index >= keepFrom) { stats.imagesKept += 1; continue; }
          const got = await digestOf(image.block, signal, () => work < opts.maxPerStep && now() - started <= opts.budgetMs);
          if (got?.work === true) work += 1;
          if (got?.skipped === true) { stats.imagesSkipped += 1; budgetExceeded = true; continue; }
          if (typeof got?.text === 'string' && got.text.trim() !== '') {
            const path = target.event?.data?.meta?.path ?? target.event?.data?.message?.meta?.path ?? '';
            const text = digestWithPath(got.text, path);
            texts.set(image.index, text);
            stats.imagesDigested += 1;
            stats.chars += text.length;
          } else {
            stats.imagesFailed += 1;
          }
        }
        if (texts.size === 0) continue;
        const message = { ...target.message, content: replaceImageBlocks(target.message.content, texts) };
        stats.changed = true;
        if (opts.dryRun) continue;
        try {
          session.append(target.event.type, replacementData(target, message), {
            surfaceOp: { op: 'replace', startSeq: target.seq, endSeq: target.seq },
            sourceEventSeqs: [target.seq],
          });
          applied += 1;
        } catch (error) {
          appendFailed += 1;
          stats.imagesDigested = Math.max(0, stats.imagesDigested - texts.size);
          stats.imagesFailed += texts.size;
          if (!warned) {
            warned = true;
            log?.warn?.('ca-op-slim image digest surface replace 失败（fail-open，保留原图）：' + String(error?.message ?? error).slice(0, 200));
          }
        }
      }
      const out = {
        ...stats,
        mode: opts.mode,
        keepLatest: keep,
        dryRun: opts.dryRun,
        newDigests: work,
        budgetExceeded,
        cacheSize: cache.size(),
        elapsedMs: Math.max(0, now() - started),
        applied,
        appendFailed,
      };
      if (opts.diagPath !== '') {
        try {
          mkdirSync(dirname(opts.diagPath), { recursive: true });
          appendFileSync(opts.diagPath, JSON.stringify({
            at: new Date().toISOString(),
            kind: 'image-digest-surface',
            sessionId: meta.sessionId ?? '',
            turn: meta.turn ?? null,
            ...out,
          }) + '\n', 'utf8');
        } catch { /* fail-open */ }
      }
      return { stats: out, changed: opts.dryRun !== true && applied > 0 };
    },
    async project(messages, signal = undefined, meta = {}) {
      const started = now();
      let work = 0;
      let budgetExceeded = false;
      const res = await projectImageMessages(messages, {
        keepLatest: opts.mode === 'all' ? 0 : opts.keepLatest,
        digestOf: async (block) => {
          const got = await digestOf(block, signal, () => work < opts.maxPerStep && now() - started <= opts.budgetMs);
          if (got?.work === true) work += 1;
          if (got?.skipped === true) budgetExceeded = true;
          return got?.text ?? null;
        },
      });
      const stats = {
        ...res.stats,
        mode: opts.mode,
        keepLatest: opts.mode === 'all' ? 0 : opts.keepLatest,
        dryRun: opts.dryRun,
        newDigests: work,
        budgetExceeded,
        cacheSize: cache.size(),
        elapsedMs: Math.max(0, now() - started),
      };
      if (opts.diagPath !== '' && stats.imagesTotal > 0) {
        try {
          mkdirSync(dirname(opts.diagPath), { recursive: true });
          appendFileSync(opts.diagPath, JSON.stringify({
            at: new Date().toISOString(),
            kind: 'image-digest',
            sessionId: meta.sessionId ?? '',
            turn: meta.turn ?? null,
            ...stats,
          }) + '\n', 'utf8');
        } catch { /* fail-open */ }
      }
      // dry-run 只留档，不改请求
      return { messages: opts.dryRun ? messages : res.messages, stats, changed: opts.dryRun !== true && res.stats.changed };
    },
  };
}
