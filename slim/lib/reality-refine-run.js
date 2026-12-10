/**
 * ca-op-slim/lib/reality-refine-run.js — reality 精炼（zombie 清理 + 4B 去冗余/纠错 + 守卫）。
 *
 * 定位：slim 产线的「归并后精炼」一跳。与根 summarize-history --stage refine 的区别：
 *   - profile 作用域（只动 profile='dsh'）；
 *   - 只处理选中 reality（默认按空字段/重复/陈旧/大成员），不全库扫；
 *   - 保留 name 与 hdl（注入身份稳定），只精炼 current_status；
 *   - 守卫直接复用 ca-op-slim/lib/reality-refine.js 的 guardRealityUpdate；
 *   - 默认 dry-run，--apply --yes 才写；单事务 + refinement_meta 记账。
 *
 * 纯函数（select / prompt / parse / apply / zombie）与 DB 编排分开，便于单测。
 */
import { guardRealityUpdate } from './reality-refine.js';
import { anchorCoverageOf } from '../../lib/reality-metrics.js';

export const REALITY_REFINE_VERSION = '1';
export const REFINE_SECTIONS = ['current_state', 'key_facts', 'goals', 'context'];
export const REFINE_DEFAULTS = {
  limit: 20,
  staleDays: 30,
  manyMembers: 10,
  maxSectionItems: 8,
  minAnchorCoverage: 0.70,
  maxPromptMembers: 6,
};

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const arr = (x) => (Array.isArray(x) ? x : []);
const s = (x) => String(x ?? '').trim();
const uniq = (list) => {
  const seen = new Set();
  const out = [];
  for (const x of arr(list)) {
    const v = s(x);
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
};
const clip = (x, n) => { const v = s(x).replace(/\s+/g, ' '); return v.length > n ? v.slice(0, n) + '…' : v; };
const js = (x, fb) => {
  if (isObj(x) || Array.isArray(x)) return x;
  try { const v = JSON.parse(String(x ?? 'null')); return v === null || v === undefined ? fb : v; } catch { return fb; }
};
const statusOf = (r) => {
  const cs = js(r?.current_status, {});
  return isObj(cs) ? cs : {};
};
const textsOf = (cs) => REFINE_SECTIONS.flatMap((k) => uniq(cs[k]));

/** Hermes 口径 health_score（成员数/新鲜度/centroid/内容四因子；0..1）。 */
export function healthScoreOf(reality, now = Date.now() / 1000) {
  const src = isObj(reality?.source_strands) ? reality.source_strands : js(reality?.source_strands, {});
  const n = Object.values(src).flat().length;
  const tl = Array.isArray(reality?.timeline) ? reality.timeline : js(reality?.timeline, []);
  const changes = tl.flatMap((e) => (Array.isArray(e?.changes) ? e.changes : []));
  const cs = statusOf(reality);
  let score = 1.0;
  if (n >= 3) score *= 1.0; else if (n === 2) score *= 0.9; else if (n === 1) score *= 0.7; else score *= 0.3;
  const upd = Number(reality?.updated_at) || Number(reality?.created_at) || 0;
  if (upd > 0) { const days = (now - upd) / 86400; if (days > 90) score *= 0.6; else if (days > 30) score *= 0.8; }
  const centroid = reality?.centroid_json;
  if (!centroid || centroid === 'null' || centroid === '[]') score *= 0.5;
  if (!changes.length && !uniq(cs.key_facts).length) score *= 0.3;
  return Math.round(Math.min(Math.max(score, 0), 1) * 1000) / 1000;
}

/** 一条 reality 是否值得精炼，以及原因/优先级。 */
export function refineReasonsOf(reality, { now = Date.now() / 1000, staleDays = REFINE_DEFAULTS.staleDays, manyMembers = REFINE_DEFAULTS.manyMembers } = {}) {
  const cs = statusOf(reality);
  const reasons = [];
  const add = (why, priority) => reasons.push({ why, priority });
  const facts = uniq(cs.key_facts);
  const goals = uniq(cs.goals);
  const state = uniq(cs.current_state);
  if (facts.length === 0) add('empty_key_facts', 100);
  if (!s(reality?.hdl)) add('empty_hdl', 90);
  if (state.length === 0) add('empty_current_state', 80);
  if (goals.length === 0) add('empty_goals', 70);
  for (const key of REFINE_SECTIONS) {
    const raw = arr(cs[key]).map(s).filter(Boolean);
    if (raw.length !== new Set(raw).size) { add('duplicate_items', 60); break; }
  }
  if (Number(reality?.member_count) >= manyMembers) add('many_members', 40);
  const updated = Number(reality?.updated_at) || 0;
  if (updated > 0 && now - updated >= staleDays * 86400) add('stale', 10);
  reasons.sort((a, b) => b.priority - a.priority);
  return reasons;
}

/**
 * 选精炼目标（按原因优先级 + 最旧优先）。
 * @param {Array<any>} realities
 * @param {object} [opts]
 * @returns {{targets:Array<any>, reviewed:number}}
 */
export function selectRefineTargets(realities, opts = {}) {
  const limit = Math.max(0, Number(opts.limit ?? REFINE_DEFAULTS.limit));
  const items = arr(realities).map((r) => {
    const reasons = refineReasonsOf(r, opts);
    return { ...r, _reasons: reasons, _priority: reasons.reduce((m, x) => Math.max(m, x.priority), 0) };
  }).filter((r) => r._reasons.length > 0);
  items.sort((a, b) => (b._priority - a._priority) || ((Number(a.updated_at) || 0) - (Number(b.updated_at) || 0)) || (Number(a.reality_id) - Number(b.reality_id)));
  return { targets: limit > 0 ? items.slice(0, limit) : items, reviewed: items.length };
}

/** 清理 source_strands 中已不存在的 strand；返回新对象，不改入参。 */
export function cleanupZombieSources(reality, liveStrandKeys) {
  const live = liveStrandKeys instanceof Set ? liveStrandKeys : new Set(arr(liveStrandKeys).map(String));
  const src = isObj(reality?.source_strands) ? reality.source_strands : js(reality?.source_strands, {});
  const next = {};
  let removed = 0;
  let kept = 0;
  for (const [sid, ids] of Object.entries(isObj(src) ? src : {})) {
    const list = arr(ids).filter((id) => live.has(String(sid) + ':' + String(id)));
    removed += arr(ids).length - list.length;
    if (list.length > 0) { next[sid] = list; kept += list.length; }
  }
  return { reality: { ...reality, source_strands: next }, removed, kept, emptySource: kept === 0 };
}

/** 构造精炼 prompt；只给当前状态与成员材料，不给别的 reality（避免跨线污染）。 */
export function buildRealityRefinePrompt(reality, members = [], opts = {}) {
  const maxMembers = Math.max(1, Number(opts.maxPromptMembers ?? REFINE_DEFAULTS.maxPromptMembers));
  const cs = statusOf(reality);
  const lines = [];
  lines.push('你是工作线（reality）精炼器。只输出严格 JSON，不输出解释、不要围栏。');
  lines.push('');
  lines.push('【reality】');
  lines.push('name=' + clip(reality?.name, 80));
  lines.push('hdl=' + clip(reality?.hdl, 120));
  lines.push('current_state=' + JSON.stringify(uniq(cs.current_state)));
  lines.push('key_facts=' + JSON.stringify(uniq(cs.key_facts)));
  lines.push('goals=' + JSON.stringify(uniq(cs.goals)));
  lines.push('context=' + JSON.stringify(uniq(cs.context)));
  if (members.length > 0) {
    lines.push('');
    lines.push('【成员 strand（只用于核对事实，不得引入未出现的新事实）】');
    for (const m of arr(members).slice(0, maxMembers)) {
      lines.push('- hdl=' + clip(m.hdl, 100) + ' | facts=' + JSON.stringify(uniq(js(m.key_facts_json, [])).slice(0, 5)));
    }
  }
  lines.push('');
  lines.push('【规则】');
  lines.push('1. 只做去重、同义合并、明显错字/矛盾修正；不得编造新事实、不得改工作对象。');
  lines.push('2. 保留所有具体锚点（文件路径、URL、数值、版本、专名、错误码）；宁缺勿错。');
  lines.push('3. 每段 0-5 条（context/goals 最多 8 条），每条独立、具体、可核对；按重要性降序。');
  lines.push('4. 不改 name；hdl 仅在为空时补一个中文短名。');
  lines.push('5. 输出形状：');
  lines.push('{"current_state":["..."],"key_facts":["..."],"goals":["..."],"context":["..."],"reason":"一句话说明改了什么"}');
  return lines.join('\n');
}

/** 宽松解析精炼输出。非法/空段 → error（调用方 fail-open，保持原文）。 */
export function parseRealityRefineResult(text) {
  const raw = s(text);
  if (!raw) return { status: 'error', reason: 'empty' };
  const body = raw.replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/,'').trim();
  let obj = null;
  try { obj = JSON.parse(body); } catch {
    const a = body.indexOf('{'); const b = body.lastIndexOf('}');
    if (a >= 0 && b > a) { try { obj = JSON.parse(body.slice(a, b + 1)); } catch { obj = null; } }
  }
  if (!isObj(obj)) return { status: 'error', reason: 'json' };
  const src = isObj(obj.current_status) ? obj.current_status : obj;
  const out = {};
  let nonEmpty = 0;
  for (const key of REFINE_SECTIONS) {
    const v = src[key] ?? src[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())];
    if (v === undefined) continue;
    if (!Array.isArray(v)) return { status: 'error', reason: 'shape:' + key };
    out[key] = uniq(v).slice(0, REFINE_DEFAULTS.maxSectionItems);
    if (out[key].length > 0) nonEmpty += 1;
  }
  if (nonEmpty === 0) return { status: 'error', reason: 'all-empty' };
  return { status: 'ok', sections: out, hdl: s(src.hdl ?? obj.hdl), reason: clip(obj.reason, 160) };
}

/**
 * 应用精炼结果（纯函数）。保留 name；hdl 仅在原为空时补；key_facts/goals 过 shrink/覆盖守卫。
 * @returns {{reality:any, changed:boolean, guardRejected?:string, coverage?:{before:number,after:number}}}
 */
export function applyRealityRefine(reality, parsed, opts = {}) {
  if (!parsed || parsed.status !== 'ok' || !isObj(parsed.sections)) {
    return { reality, changed: false, guardRejected: 'invalid-result' };
  }
  const before = { ...reality, current_status: statusOf(reality) };
  const cs = { ...statusOf(reality) };
  let changed = false;
  for (const key of REFINE_SECTIONS) {
    if (!Array.isArray(parsed.sections[key])) continue;
    const next = uniq(parsed.sections[key]).slice(0, REFINE_DEFAULTS.maxSectionItems);
    if (JSON.stringify(next) !== JSON.stringify(uniq(cs[key]))) { cs[key] = next; changed = true; }
  }
  if (!changed) return { reality, changed: false, reason: 'no-change' };
  let hdl = s(reality?.hdl);
  if (!hdl && s(parsed.hdl)) { hdl = s(parsed.hdl); changed = true; }
  const after = { ...reality, hdl, current_status: cs };
  const guard = guardRealityUpdate({ before, after, sections: ['key_facts', 'goals'] });
  if (guard.approved !== true) return { reality, changed: false, guardRejected: guard.reason || 'guard' };
  const memberTexts = arr(opts.memberTexts);
  const oldTexts = textsOf(statusOf(reality));
  const newTexts = textsOf(cs);
  const covBefore = anchorCoverageOf(memberTexts, oldTexts).coverage;
  const covAfter = anchorCoverageOf(memberTexts, newTexts).coverage;
  const floor = Math.min(Number(opts.minAnchorCoverage ?? REFINE_DEFAULTS.minAnchorCoverage), covBefore);
  if (covAfter + 1e-9 < floor) return { reality, changed: false, guardRejected: 'anchor-coverage', coverage: { before: covBefore, after: covAfter } };
  return { reality: after, changed: true, coverage: { before: covBefore, after: covAfter } };
}

/** 读库：profile 作用域的 realities + 成员 + live strand key。 */
export function loadRefineRows(db, profile) {
  const realities = db.prepare('SELECT reality_id,name,hdl,current_status,timeline,source_strands,centroid_json,created_at,updated_at FROM realities WHERE profile=? ORDER BY reality_id').all(profile);
  const memberRows = db.prepare(`SELECT sr.reality_id, s.strand_id, s.session_id, s.topic_id, s.hdl, s.key_facts_json, s.ooda_json, s.turns
    FROM strand_to_reality sr JOIN strand_summaries s ON s.strand_id=sr.strand_id WHERE s.profile=? ORDER BY sr.reality_id, s.strand_id`).all(profile);
  const members = new Map();
  for (const m of memberRows) {
    const rid = Number(m.reality_id);
    if (!members.has(rid)) members.set(rid, []);
    members.get(rid).push({ ...m, strand_id: Number(m.strand_id) });
  }
  const live = new Set(db.prepare('SELECT session_id, strand_id FROM strand_summaries WHERE profile=?')
    .all(profile).map((r) => String(r.session_id) + ':' + String(r.strand_id)));
  return {
    realities: realities.map((r) => ({ ...r, current_status: js(r.current_status, {}), source_strands: js(r.source_strands, {}), timeline: js(r.timeline, []) })),
    members,
    live,
  };
}

/**
 * 批量精炼编排。db 由调用方打开（apply 时需可写）；本函数不负责备份/打开。
 * @param {any} db
 * @param {{profile:string, llm?:Function, apply?:boolean, limit?:number, now?:number, requireLlm?:boolean, allowDeterministic?:boolean, memberTexts?:Function, staleDays?:number, manyMembers?:number}} opts
 */
export async function runRealityRefineBatch(db, opts = {}) {
  const profile = String(opts.profile || 'dsh');
  const apply = opts.apply === true;
  const requireLlm = opts.requireLlm === true;
  const now = Number(opts.now) || Date.now() / 1000;
  const llm = typeof opts.llm === 'function' ? opts.llm : null;
  const t0 = Date.now();
  const { realities, members, live } = loadRefineRows(db, profile);
  const withMembers = realities.map((r) => ({ ...r, member_count: (members.get(Number(r.reality_id)) ?? []).length }));
  const { targets, reviewed } = selectRefineTargets(withMembers, { ...opts, now });
  const report = {
    version: REALITY_REFINE_VERSION, profile, apply, reviewed, selected: targets.length,
    modified: 0, zombieRemoved: 0, emptySource: 0, llmCalls: 0, llmErrors: 0,
    guardRejected: 0, skippedNoLlm: 0, changes: [], errors: [],
  };
  if (targets.length === 0) {
    report.durationMs = Date.now() - t0;
    return report;
  }
  if (apply) db.exec('BEGIN');
  try {
    const upd = apply ? db.prepare('UPDATE realities SET hdl=?, current_status=?, source_strands=?, health_score=?, updated_at=? WHERE reality_id=? AND profile=?') : null;
    const updSource = apply ? db.prepare('UPDATE realities SET source_strands=?, health_score=?, updated_at=? WHERE reality_id=? AND profile=?') : null;
    for (const target of targets) {
      const rid = Number(target.reality_id);
      const memberRows = members.get(rid) ?? [];
      const cleaned = cleanupZombieSources(target, live);
      let row = cleaned.reality;
      let changed = false;
      if (cleaned.removed > 0) {
        report.zombieRemoved += cleaned.removed;
        changed = true;
        if (cleaned.emptySource) report.emptySource += 1;
        if (apply) updSource.run(JSON.stringify(row.source_strands), healthScoreOf(row, now), now, rid, profile);
      }
      if (memberRows.length === 0) {
        report.changes.push({ reality_id: rid, name: target.name, reasons: target._reasons?.map((x) => x.why), changed, skipped: 'no-members' });
        continue;
      }
      if (!llm) {
        if (requireLlm) { report.skippedNoLlm += 1; report.changes.push({ reality_id: rid, name: target.name, skipped: 'no-llm' }); continue; }
        // 无 LLM 时只做确定性去重（不合并语义、不新增事实）。
        const cs = statusOf(row);
        let det = false;
        for (const key of REFINE_SECTIONS) {
          const next = uniq(cs[key]);
          if (JSON.stringify(next) !== JSON.stringify(arr(cs[key]))) { cs[key] = next; det = true; }
        }
        if (det) {
          row = { ...row, current_status: cs };
          changed = true;
          if (apply) upd.run(s(row.hdl), JSON.stringify(cs), JSON.stringify(row.source_strands), healthScoreOf(row, now), now, rid, profile);
        }
        report.changes.push({ reality_id: rid, name: target.name, changed, path: 'deterministic' });
        continue;
      }
      let parsed = null;
      try {
        report.llmCalls += 1;
        const prompt = buildRealityRefinePrompt(row, memberRows, opts);
        const text = await llm(prompt, { reality: row, members: memberRows });
        parsed = parseRealityRefineResult(text);
      } catch (e) {
        report.llmErrors += 1;
        report.errors.push({ reality_id: rid, error: String(e?.message ?? e) });
      }
      if (!parsed || parsed.status !== 'ok') {
        report.changes.push({ reality_id: rid, name: target.name, changed: false, skipped: parsed?.reason ?? 'llm-error' });
        continue;
      }
      const memberTexts = memberRows.flatMap((m) => [s(m.hdl), ...uniq(js(m.key_facts_json, []))]);
      const out = applyRealityRefine(row, parsed, { memberTexts, minAnchorCoverage: opts.minAnchorCoverage });
      if (!out.changed) {
        if (out.guardRejected) report.guardRejected += 1;
        report.changes.push({ reality_id: rid, name: target.name, changed: false, skipped: out.guardRejected ?? out.reason ?? 'no-change' });
        continue;
      }
      row = out.reality;
      changed = true;
      report.modified += 1;
      if (apply) upd.run(s(row.hdl), JSON.stringify(row.current_status), JSON.stringify(row.source_strands), healthScoreOf(row, now), now, rid, profile);
      report.changes.push({ reality_id: rid, name: target.name, hdl: row.hdl, changed: true, reasons: target._reasons?.map((x) => x.why), coverage: out.coverage, reason: parsed.reason });
    }
    if (apply) {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='refinement_meta'").get();
      if (table) {
        db.prepare(`INSERT INTO refinement_meta (tasks_run, entries_reviewed, entries_modified, fcts_cross_checked, inconsistencies, duration_sec, status, created_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(
          JSON.stringify(['zombie_cleanup', 'internal_refine']), report.reviewed, report.modified, 0, report.guardRejected,
          Math.max(0, (Date.now() - t0) / 1000), report.llmErrors > 0 ? 'partial' : 'completed', now);
      }
      db.exec('COMMIT');
    }
  } catch (e) {
    if (apply) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } }
    throw e;
  }
  report.durationMs = Date.now() - t0;
  return report;
}
