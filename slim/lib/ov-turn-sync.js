/**
 * lib/ov-turn-sync.js — 轮摘要 → OpenViking 的定时点注入（2026-10-26）。
 *
 * 口径（用户裁定）：
 *   - **不按 turn 事件注入**：turn 摘要是异步生成的，turn/end 时还不存在；
 *   - **L2 折叠触发时同步注入**：折叠意味着该轮摘要已稳定，可安全写入 OV；
 *   - **下一次会话首步前补漏**：上一会话最后若干轮可能从未触发 L2 折叠，
 *     在新会话第一次 pre-step 前，把这些剩余轮摘要补写进 OV 并 commit。
 *
 * 与 DSH openviking-memory 插件的分工：
 *   - 该插件 autoCapture=true 时按 session/event 采原文；本模块只写**已定稿的轮摘要**，
 *     两者同时开会重复，故本模块默认关闭，且应在 autoCapture=false 时启用。
 *   - 写入走 OV 同一套 session id（dsh-<DSH session id>），commit 触发 OV 的 6 类记忆提取。
 *
 * 纪律：
 *   - fail-open：OV 不可达/超时/坏响应只 warn，不阻塞 pre-step；
 *   - 幂等：以「渲染后正文」的 sha256 为键，重复触发不会重复写；
 *   - 串行：同一进程内所有写入排队，保证 OV 中的轮序与 CA 轮序一致；
 *   - 不落正文到日志：只记 turn/字符数/状态。
 */
import { createHash } from 'node:crypto';
import { openTurnDb, readTurnAffairsBySession } from './turn-db.js';
import { renderTurnBlockFromRecord } from './turn-summary.js';

export const OV_TURN_SYNC_SCHEMA = 'ov-turn-sync/v1';
export const DEFAULT_OV_SESSION_PREFIX = 'dsh-';
export const DEFAULT_OV_TURN_TIMEOUT_MS = 3000;
export const DEFAULT_OV_TURN_MAX_SESSIONS = 3;

const WINDOWS_UNSAFE = /[<>:"/\\|?*\u0000-\u001F]/g;
const WINDOWS_UNSAFE_TRAILING = /[. ]+$/g;

/**
 * 与 @openviking/dsh-memory-plugin 的 deriveDshSessionId 同口径。
 * 两边必须一致，否则摘要和插件会话会落到两个 OV session。
 */
export function deriveOvSessionId(sessionId, prefix = DEFAULT_OV_SESSION_PREFIX) {
  const original = String(prefix) + String(sessionId ?? '');
  const portable = original
    .replace(WINDOWS_UNSAFE, '_')
    .replace(WINDOWS_UNSAFE_TRAILING, (match) => '_'.repeat(match.length));
  if (portable === original) return original;
  const digest = createHash('sha256').update(original).digest('hex').slice(0, 12);
  return portable + '__' + digest;
}

function normInt(value) {
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

/** turn_to 在同一轮落库时可能是 0/null（旧数据）；不能渲染成 turn 1–0。 */
function turnToOf(record, from) {
  const raw = normInt(record?.turnTo);
  return raw !== null && raw >= from ? raw : from;
}

function textLines(value) {
  return Array.isArray(value)
    ? value.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
}

/** 用户侧锚文本：只放逐字指令，正文留给 assistant 侧，避免两边完全重复。 */
export function renderOvTurnUserText(record) {
  const from = normInt(record?.turn);
  const to = turnToOf(record, from);
  const head = '[CA 轮摘要 turn ' + String(from ?? '?') + (to !== from ? '–' + String(to) : '') + ']';
  const userText = String(record?.userText ?? '').trim();
  if (userText !== '') return head + '\n用户提问（完整）:\n' + userText;
  const directives = textLines(record?.directives);
  if (directives.length === 0) return head + '\n（本轮无用户指令记录）';
  return [head, '用户指令（逐字）:', ...directives.map((d) => '- ' + d)].join('\n');
}

/** assistant 侧正文：优先用生成时的 rendered（逐字节稳定），否则从落库记录纯渲染。 */
export function renderOvTurnAssistantText(record) {
  const rendered = String(record?.rendered ?? '').trim();
  if (rendered !== '') return rendered;
  return renderTurnBlockFromRecord({
    turn: normInt(record?.turn),
    turnTo: turnToOf(record, normInt(record?.turn) ?? 0),
    directives: textLines(record?.directives),
    // user 锚已单独发；assistant 侧不再重复用户提问。
    userText: '',
    assistantText: String(record?.assistantText ?? '').trim(),
    affairs: Array.isArray(record?.affairs) ? record.affairs : [],
  }).trim();
}

/**
 * 一轮 → OV batch 的两条消息（user 锚 + assistant 摘要）。
 * message_kind 用 OV 既有枚举：user_query / assistant_step，便于 retention/extraction 识别。
 */
export function buildOvTurnMessages(record) {
  const turn = normInt(record?.turn);
  const to = turnToOf(record, turn);
  const assistant = renderOvTurnAssistantText(record);
  if (turn === null || assistant === '') return [];
  const turnId = 'ca-turn-' + String(turn) + (to !== turn ? '-' + String(to) : '');
  return [
    {
      role: 'user',
      content: renderOvTurnUserText(record),
      message_kind: 'user_query',
      turn_id: turnId,
    },
    {
      role: 'assistant',
      content: assistant,
      message_kind: 'assistant_step',
      turn_id: turnId,
    },
  ];
}

/** 内容指纹：同一轮正文变化（重新生成/人工修正）才重发。 */
export function ovTurnContentHash(messages) {
  return createHash('sha256')
    .update(JSON.stringify(Array.isArray(messages) ? messages : []))
    .digest('hex');
}

const DDL = [
  'CREATE TABLE IF NOT EXISTS ov_turn_sync (',
  '  session_id TEXT NOT NULL,',
  '  turn INTEGER NOT NULL,',
  '  content_hash TEXT NOT NULL,',
  '  ov_session_id TEXT NOT NULL,',
  '  synced_at REAL NOT NULL,',
  '  PRIMARY KEY (session_id, turn, content_hash)',
  ');',
  'CREATE INDEX IF NOT EXISTS ov_turn_sync_session ON ov_turn_sync(session_id, turn);',
  'CREATE TABLE IF NOT EXISTS ov_session_sync (',
  '  session_id TEXT PRIMARY KEY,',
  '  ov_session_id TEXT NOT NULL,',
  '  committed_at REAL,',
  '  committed_turn INTEGER',
  ');',
].join('\n');
/**
 * 幂等标记库。与 turn_stream 同库（ca_topics.db），但独立表；
 * 缺库/坏库时返回 null，由调用方降级为「只发不记」（重复风险由 OV 侧承担）。
 */
export function createOvTurnSyncStore({ db = null, dbPath = '', log = null } = {}) {
  let handle = db;
  let owned = false;
  try {
    if (!handle && dbPath !== '') {
      handle = openTurnDb(dbPath);
      owned = true;
    }
    if (!handle) return null;
    handle.exec(DDL);
  } catch (error) {
    try { if (owned && handle) handle.close(); } catch { /* ignore */ }
    log?.warn?.('ca-op-slim OV 轮同步标记库打开失败（fail-open，重复风险）：' + String(error?.message ?? error).slice(0, 160));
    return null;
  }

  function has(sessionId, turn, contentHash) {
    try {
      const row = handle.prepare(
        'SELECT 1 FROM ov_turn_sync WHERE session_id=? AND turn=? AND content_hash=? LIMIT 1',
      ).get(String(sessionId), Number(turn), String(contentHash));
      return row !== undefined;
    } catch { return false; }
  }

  function mark(sessionId, turn, contentHash, ovSessionId) {
    try {
      handle.prepare(
        'INSERT OR REPLACE INTO ov_turn_sync (session_id,turn,content_hash,ov_session_id,synced_at) VALUES (?,?,?,?,?)',
      ).run(String(sessionId), Number(turn), String(contentHash), String(ovSessionId), Math.floor(Date.now() / 1000));
      return true;
    } catch { return false; }
  }

  function committedAt(sessionId) {
    try {
      const row = handle.prepare('SELECT committed_at FROM ov_session_sync WHERE session_id=? LIMIT 1').get(String(sessionId));
      const n = Number(row?.committed_at);
      return Number.isFinite(n) ? n : null;
    } catch { return null; }
  }

  function markCommitted(sessionId, ovSessionId, throughTurn) {
    try {
      handle.prepare(
        'INSERT INTO ov_session_sync (session_id,ov_session_id,committed_at,committed_turn) VALUES (?,?,?,?) '
        + 'ON CONFLICT(session_id) DO UPDATE SET ov_session_id=excluded.ov_session_id, '
        + 'committed_at=excluded.committed_at, committed_turn=excluded.committed_turn',
      ).run(String(sessionId), String(ovSessionId), Math.floor(Date.now() / 1000), Number(throughTurn ?? 0));
      return true;
    } catch { return false; }
  }

  function hasAnySynced(sessionId) {
    try {
      const row = handle.prepare('SELECT 1 FROM ov_turn_sync WHERE session_id=? LIMIT 1').get(String(sessionId));
      return row !== undefined;
    } catch { return false; }
  }

  /** 最近写过 affair 的其他会话（新→旧）；用于“上次会话补漏”，不遍历全库。 */
  function recentOtherSessions(sessionId, limit = DEFAULT_OV_TURN_MAX_SESSIONS) {
    try {
      const rows = handle.prepare(
        'SELECT session_id, MAX(written_at) AS latest FROM turn_stream '
        + "WHERE Elm='affair' AND session_id<>? GROUP BY session_id ORDER BY latest DESC LIMIT ?",
      ).all(String(sessionId), Math.max(1, Number(limit) || DEFAULT_OV_TURN_MAX_SESSIONS));
      return (Array.isArray(rows) ? rows : []).map((r) => String(r.session_id)).filter(Boolean);
    } catch { return []; }
  }

  /** 全部写过 affair 的会话（新→旧）；limit=0 表示不设上限，since 为秒级 written_at 下限。 */
  function allAffairSessions({ limit = 0, since = 0 } = {}) {
    try {
      const rows = handle.prepare(
        'SELECT session_id, MAX(written_at) AS latest FROM turn_stream '
        + "WHERE Elm='affair' AND written_at>=? GROUP BY session_id ORDER BY latest DESC LIMIT ?",
      ).all(Number(since) || 0, Number(limit) > 0 ? Number(limit) : -1);
      return (Array.isArray(rows) ? rows : []).map((r) => String(r.session_id)).filter(Boolean);
    } catch { return []; }
  }

  function close() {
    if (!owned || !handle) return;
    try { handle.close(); } catch { /* ignore */ }
    handle = null;
  }

  return { has, mark, committedAt, markCommitted, hasAnySynced, recentOtherSessions, allAffairSessions, close };
}

function normalizeRecord(record) {
  const turn = normInt(record?.turn);
  if (turn === null) return null;
  return {
    turn,
    turnTo: turnToOf(record, turn),
    directives: textLines(record?.directives),
    userText: typeof record?.userText === 'string' ? record.userText : '',
    assistantText: typeof record?.assistantText === 'string' ? record.assistantText : '',
    affairs: Array.isArray(record?.affairs) ? record.affairs : [],
    rendered: typeof record?.rendered === 'string' ? record.rendered : '',
  };
}

function recordsFromDb(db, sessionId) {
  const map = readTurnAffairsBySession(db, sessionId);
  const out = [];
  for (const [turn, rec] of map.entries()) {
    const record = normalizeRecord({
      turn,
      turnTo: rec?.turnTo,
      directives: rec?.directives,
      userText: rec?.userText,
      assistantText: rec?.assistantText,
      affairs: rec?.affairs,
      rendered: '',
    });
    if (record) out.push(record);
  }
  out.sort((a, b) => a.turn - b.turn);
  return out;
}

/**
 * 创建同步器。必须显式开启 ovTurnSyncEnabled；默认关闭时不会构造。
 */
export function createOvTurnSync({ config = {}, log = null, fetchImpl = globalThis.fetch, store = null } = {}) {
  const endpoint = String(config?.ovEndpoint ?? 'http://127.0.0.1:1933').replace(/\/+$/, '');
  const user = String(config?.ovUser ?? '').trim();
  const account = String(config?.ovAccount ?? '').trim();
  const timeoutMs = Number.isFinite(config?.ovTurnSyncTimeoutMs)
    ? Math.max(100, config.ovTurnSyncTimeoutMs)
    : DEFAULT_OV_TURN_TIMEOUT_MS;
  const maxSessions = Number.isInteger(config?.ovTurnSyncMaxSessions)
    ? Math.max(1, Math.min(20, config.ovTurnSyncMaxSessions))
    : DEFAULT_OV_TURN_MAX_SESSIONS;
  const commitOnFold = config?.ovTurnSyncCommitOnFold === true;
  const commitChunkTurns = Number.isInteger(config?.ovTurnSyncCommitChunkTurns)
    ? Math.max(1, Math.min(50, config.ovTurnSyncCommitChunkTurns))
    : 12;
  const skipSubagent = config?.ovTurnSyncSkipSubagent !== false;
  const dbPath = String(config?.turnDbPath || '');

  let db = null;
  let ownedDb = false;
  if (dbPath !== '') {
    try {
      db = openTurnDb(dbPath);
      ownedDb = true;
    } catch (error) {
      log?.warn?.('ca-op-slim OV 轮同步读库打开失败（停用）：' + String(error?.message ?? error).slice(0, 160));
    }
  }
  // 生产路径：标记库与 turn_stream 共用一个连接（6 个 preset 实例 × 2 连接会无谓放大锁竞争）。
  const syncStore = store ?? (db ? createOvTurnSyncStore({ db, log }) : null);
  const seenSessions = new Set();
  /** 进程内上一个真正参与同步的会话（用于“前次会话补漏”，避免误 commit 其他活跃会话）。 */
  let lastSession = null;
  const warned = new Set();
  let chain = Promise.resolve();
  if (!syncStore || db === null) {
    log?.warn?.('ca-op-slim OV 轮同步已开但缺少 turnDbPath/标记库（停用）');
  }

  function headers() {
    const out = { 'Content-Type': 'application/json' };
    if (user !== '') out['X-OpenViking-User'] = user;
    if (account !== '') out['X-OpenViking-Account'] = account;
    return out;
  }

  async function postJson(pathname, body) {
    if (typeof fetchImpl !== 'function') return { ok: false, status: 0, error: 'fetch unavailable' };
    try {
      const resp = await fetchImpl(endpoint + pathname, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let payload = null;
      try { payload = await resp.json(); } catch { payload = null; }
      if (!resp.ok || payload?.status === 'error') {
        return {
          ok: false,
          status: Number(resp.status) || 0,
          error: String(payload?.error?.message ?? payload?.error ?? ('HTTP ' + String(resp.status))).slice(0, 240),
        };
      }
      return { ok: true, status: Number(resp.status) || 200, result: payload?.result ?? payload ?? {} };
    } catch (error) {
      return { ok: false, status: 0, error: String(error?.message ?? error).slice(0, 240) };
    }
  }

  function warnOnce(key, message) {
    if (warned.has(key)) return;
    warned.add(key);
    log?.warn?.(message);
  }

  async function syncRecords(sessionId, records, { commit = false, dryRun = false, commitIfPostedOnly = false } = {}) {
    const sid = String(sessionId ?? '');
    if (sid === '' || !syncStore || !db) return { posted: 0, failed: 0, committed: false, considered: 0, skipped: 0, pending: 0 };
    const ovSessionId = deriveOvSessionId(sid);
    const list = (Array.isArray(records) ? records : []).map(normalizeRecord).filter(Boolean);
    let posted = 0;
    let failed = 0;
    let considered = 0;
    let skipped = 0;
    let pending = 0;
    let lastTurn = null;

    // 每批最多 40 条消息（20 轮），远低于 OV batch max_length=100。
    for (let i = 0; i < list.length; i += 20) {
      const chunk = list.slice(i, i + 20);
      const messages = [];
      const marks = [];
      for (const record of chunk) {
        const built = buildOvTurnMessages(record);
        if (built.length === 0) continue;
        considered += 1;
        const hash = ovTurnContentHash(built);
        if (syncStore.has(sid, record.turn, hash)) { skipped += 1; lastTurn = record.turn; continue; }
        pending += 1;
        messages.push(...built);
        marks.push({ turn: record.turn, hash });
      }
      if (dryRun || messages.length === 0) continue;
      const result = await postJson('/api/v1/sessions/' + encodeURIComponent(ovSessionId) + '/messages/batch', { messages });
      if (!result.ok) {
        failed += 1;
        warnOnce('post:' + sid, 'ca-op-slim OV 轮摘要写入失败（fail-open，下次补写）：' + result.error);
        continue;
      }
      posted += marks.length;
      for (const mark of marks) {
        syncStore.mark(sid, mark.turn, mark.hash, ovSessionId);
        lastTurn = mark.turn;
      }
    }

    if (dryRun) return { posted: 0, failed: 0, committed: false, considered, skipped, pending };
    let committed = false;
    const needCommit = commit && failed === 0
      && (posted > 0 || (!commitIfPostedOnly && syncStore.hasAnySynced(sid)));
    if (needCommit) {
      const result = await postJson('/api/v1/sessions/' + encodeURIComponent(ovSessionId) + '/commit', { keep_recent_count: 0 });
      if (result.ok) {
        committed = true;
        syncStore.markCommitted(sid, ovSessionId, lastTurn ?? 0);
      } else {
        warnOnce('commit:' + sid, 'ca-op-slim OV commit 失败（fail-open，下次补）：' + result.error);
      }
    }
    return { posted, failed, committed, considered, skipped, pending };
  }

  /**
   * 分块提交：每 chunkTurns 轮写一批并 commit，避免单个 commit 的提取 prompt
   * 超过本地 4B 的 32k ctx（实测 52 轮 ≈ 51.8k tokens 直接 400）。
   */
  async function syncRecordsChunked(sessionId, records, { dryRun = false } = {}) {
    const list = (Array.isArray(records) ? records : []).map(normalizeRecord).filter(Boolean);
    const out = { posted: 0, failed: 0, commits: 0, considered: 0, skipped: 0, pending: 0 };
    if (dryRun) {
      const res = await syncRecords(sessionId, list, { commit: false, dryRun: true });
      return { ...out, ...res, commits: 0 };
    }
    for (let i = 0; i < list.length; i += commitChunkTurns) {
      const chunk = list.slice(i, i + commitChunkTurns);
      const res = await syncRecords(sessionId, chunk, { commit: true, commitIfPostedOnly: true });
      out.posted += Number(res.posted) || 0;
      out.failed += Number(res.failed) || 0;
      out.considered += Number(res.considered) || 0;
      out.skipped += Number(res.skipped) || 0;
      out.pending += Number(res.pending) || 0;
      if (res.committed) out.commits += 1;
      if (res.failed > 0) return out;
    }
    // 没有新消息可发、但此前已写入且从未 commit：补一次空提交触发提取。
    if (out.commits === 0 && list.length > 0) {
      const res = await syncRecords(sessionId, [], { commit: true });
      out.failed += Number(res.failed) || 0;
      if (res.committed) out.commits += 1;
    }
    return out;
  }

  function enqueue(task) {
    chain = chain.then(task).catch((error) => {
      log?.warn?.('ca-op-slim OV 轮同步任务失败（fail-open）：' + String(error?.message ?? error).slice(0, 200));
    });
    return chain;
  }

  /** L2 折叠触发：只同步本次真正折叠的轮（它们是“已稳定”的摘要）。 */
  function enqueueFoldedTurns(sessionId, records) {
    const list = (Array.isArray(records) ? records : []).map(normalizeRecord).filter(Boolean);
    if (list.length === 0) return Promise.resolve();
    return enqueue(() => syncRecords(sessionId, list, { commit: commitOnFold }));
  }

  /**
   * 新会话第一次 pre-step 前调用：把最近几个其他会话的**剩余轮摘要**补写进 OV，
   * 并在成功补写后 commit（触发 OV 记忆提取）。
   */
  async function flushPreviousSessions(session) {
    const currentId = String(session?.id ?? '');
    if (currentId === '') return { sessions: 0, posted: 0, failed: 0, committed: 0 };
    if (seenSessions.has(currentId)) return { sessions: 0, posted: 0, failed: 0, committed: 0 };
    seenSessions.add(currentId);
    if (skipSubagent && String(session?.header?.origin ?? '') === 'subagent') {
      return { sessions: 0, posted: 0, failed: 0, committed: 0 };
    }
    if (!syncStore || !db) return { sessions: 0, posted: 0, failed: 0, committed: 0 };

    // 有进程内“上一个会话”就只补它；重启后没有记忆，才回退到最近几个其他会话。
    const candidates = lastSession && lastSession.id !== currentId
      ? [lastSession.id]
      : syncStore.recentOtherSessions(currentId, maxSessions);
    let sessions = 0;
    let posted = 0;
    let failed = 0;
    let committed = 0;
    try {
      for (const sid of candidates) {
        sessions += 1;
        const records = recordsFromDb(db, sid);
        if (records.length === 0) continue;
        // 已 commit 且所有轮都已同步 ⇒ 无事可做（最常见的稳态）。
        const done = syncStore.committedAt(sid) !== null && records.every((record) => {
          const built = buildOvTurnMessages(record);
          return built.length > 0 && syncStore.has(sid, record.turn, ovTurnContentHash(built));
        });
        if (done) continue;
        const res = await syncRecordsChunked(sid, records);
        posted += res.posted;
        failed += res.failed;
        if (res.commits > 0) committed += 1;
      }
    } finally {
      // 即使补漏中途抛错，也要记住“上一个会话”，否则下一次会误补更旧/其他活跃会话。
      lastSession = { id: currentId, origin: String(session?.header?.origin ?? '') };
    }
    return { sessions, posted, failed, committed };
  }

  /**
   * 历史补写：把 turn_stream 里已有的轮摘要批量写入 OV。
   * - 默认新→旧；limitSessions=0 表示全部；since 为秒级 written_at 下限。
   * - commit=true 时每个会话写完后 commit（触发 OV 记忆提取）。
   * - dryRun 只统计 pending，不发请求。
   */
  async function backfill({ sessionId = '', limitSessions = 0, since = 0, commit = true, dryRun = false, excludeSessionIds = [], onProgress = null } = {}) {
    if (!syncStore || !db) return { sessions: 0, turns: 0, posted: 0, failed: 0, skipped: 0, committed: 0, pending: 0, error: 'disabled' };
    const excluded = new Set((Array.isArray(excludeSessionIds) ? excludeSessionIds : []).map(String));
    const sids = (sessionId !== ''
      ? [String(sessionId)]
      : syncStore.allAffairSessions({ limit: limitSessions, since })).filter((sid) => !excluded.has(sid));
    const out = { sessions: 0, turns: 0, posted: 0, failed: 0, skipped: 0, committed: 0, pending: 0 };
    for (let i = 0; i < sids.length; i += 1) {
      const sid = sids[i];
      const records = recordsFromDb(db, sid);
      if (records.length === 0) continue;
      const res = commit && !dryRun
        ? await syncRecordsChunked(sid, records)
        : await syncRecords(sid, records, { commit: false, dryRun });
      out.sessions += 1;
      out.turns += Number(res.considered) || 0;
      out.posted += Number(res.posted) || 0;
      out.failed += Number(res.failed) || 0;
      out.skipped += Number(res.skipped) || 0;
      out.pending += Number(res.pending) || 0;
      if (res.commits > 0) out.committed += 1;
      try {
        onProgress?.({ index: i + 1, total: sids.length, sessionId: sid, ...res });
      } catch { /* fail-open */ }
    }
    return out;
  }

  async function drain() { await chain; }
  function close() {
    if (ownedDb && db) { try { db.close(); } catch { /* ignore */ } db = null; }
    syncStore?.close?.();
  }

  return { enqueueFoldedTurns, flushPreviousSessions, backfill, drain, close, syncRecords, syncRecordsChunked };
}
