/**
 * lib/alarm-watch.js — **告警 → 起智能体** 的选单闸门（纯函数，零 IO / 零进程）。
 *
 * 2026-10-15：用户裁定把「需干预的告警」自动交给智能体分析。本模块只负责**该不该起、起哪条**，
 * 不起进程也不落盘（CLI 在 scripts/alarm-watch.mjs），所以可单测。
 *
 * 判据来源：ca_degrade_ledger 的三档 severity（见 lib/degrade-alarm.js）：
 *   record = 计划内 ⇒ **永不派发**；orange = 要人干预 ⇒ 达到 minCount 才派发；red = 必须停下来 ⇒ 立即派发。
 *
 * 闸门（缺一不可，防「告警风暴烧模型」）：
 *   ① 档位+次数阈值  ② 同 code 冷却窗  ③ 每日派发上限  ④ 同一时刻只允许一个在跑（CLI 用锁文件）
 */
import { severityRank, normalizeTier } from './degrade-alarm.js';

export const WATCH_DEFAULTS = Object.freeze({
  windowMin: 15,     // 看多长的窗口
  level: 'orange',   // 门槛档
  minCount: 3,       // orange 需在窗口内累计到几次才派发（red 不受此限）
  cooldownMin: 60,   // 同一 code 两次派发的最小间隔
  maxPerDay: 4,      // 每日派发上限
  timeoutSec: 900,   // 单次智能体运行上限
  profile: 'headless',
});

/** 派发键：按 code（修复是代码级的；同一 code 跨会话也只起一次） */
export function watchKeyOf(entry) { return String(entry?.code ?? 'unknown'); }

/** UTC 日键（每日额度按 UTC 日滚动 —— 固定时区，便于测试） */
export function dayKeyOf(nowSec) { return new Date(Number(nowSec) * 1000).toISOString().slice(0, 10); }

/** 状态滚动：跨日清零 */
export function rollDay(state, nowSec) {
  const s = state && typeof state === 'object' ? state : {};
  const day = dayKeyOf(nowSec);
  const codes = s.codes && typeof s.codes === 'object' ? s.codes : {};
  if (s.day?.date === day) return { ...s, codes };
  return { ...s, codes, day: { date: day, count: 0 } };
}

/**
 * 选单：从 alarm-report 的 codes[]（已按 level 过滤过）里挑出该派发的条目。
 * @returns {{ picks: Array, skipped: Array, day: {date:string,count:number} }}
 */
export function selectDispatches({ entries, state, nowSec, opts } = {}) {
  const o = { ...WATCH_DEFAULTS, ...(opts ?? {}) };
  const st = rollDay(state, nowSec);
  const minRank = severityRank(o.level);
  const cooldownSec = Math.max(0, Number(o.cooldownMin) || 0) * 60;
  let used = Number(st.day?.count) || 0;

  const picks = [];
  const skipped = [];
  const cands = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    const key = watchKeyOf(e);
    const tier = e?.severity ? normalizeTier(e.severity) : normalizeTier(e?.tier ?? e?.level);
    const n = Number(e?.n) || 0;
    if (severityRank(tier) < minRank) { skipped.push({ key, reason: 'below-level', tier, n }); continue; }
    // red = 必须停下来 ⇒ 立刻起；orange = 累计到阈值才起（单次抖动不值得烧模型）
    if (tier !== 'red' && n < (Number(o.minCount) || 1)) { skipped.push({ key, reason: 'below-min-count', tier, n }); continue; }
    const lastAt = Number(st.codes?.[key]?.lastAt) || 0;
    if (lastAt > 0 && Number(nowSec) - lastAt < cooldownSec) {
      skipped.push({ key, reason: 'cooldown', tier, n, lastAt, waitSec: Math.round(cooldownSec - (Number(nowSec) - lastAt)) });
      continue;
    }
    cands.push({ ...e, key, tier, n, attempts: Number(st.codes?.[key]?.attempts) || 0 });
  }

  cands.sort((a, b) => severityRank(b.tier) - severityRank(a.tier) || b.n - a.n || String(a.key).localeCompare(String(b.key)));
  for (const c of cands) {
    if (used >= (Number(o.maxPerDay) || 1)) { skipped.push({ key: c.key, reason: 'daily-budget', tier: c.tier, n: c.n }); continue; }
    used += 1;
    picks.push(c);
  }
  return { picks, skipped, day: { date: st.day.date, count: used } };
}

/**
 * 派发用的 prompt。**边界写死在代码里**（不靠模型自觉）：只诊断 + 给补丁草案，
 * 不提交、不重启服务、不写生产库、不改 profile。
 * @param {{entry?:{code?:string, tier?:string, n?:number, what?:string},
 *   report?:{windowLabel?:string, hotspots?:Array<{sessionId?:string, turn?:number, n?:number, codes?:string[]}>},
 *   nowIso?:string, repo?:string}} [a]
 * @returns {string}
 */
export function buildPrompt({ entry, report, nowIso, repo = '/home/i1j/dsh-workspace/ca-v7' } = {}) {
  const e = entry ?? {};
  const hot = (Array.isArray(report?.hotspots) ? report.hotspots : [])
    .filter((h) => (Array.isArray(h?.codes) ? h.codes : []).includes(String(e.code)))
    .slice(0, 5)
    .map((h) => `- ${String(h.sessionId ?? '?').slice(0, 24)} turn ${h.turn ?? '?'} ×${h.n}（${(h.codes ?? []).join(',')}）`);
  const lines = [
    '你是 ca-v7 项目的排障智能体，这是一次**一次性只读诊断任务**（不是开发任务）。',
    '',
    `【告警】code=${e.code} | 档=${e.tier ?? e.level} | ${e.what ?? ''}`,
    `【规模】窗口 ${report?.windowLabel ?? report?.windowMin ?? '?'} 内 ${e.n ?? '?'} 次；首见 ${e.firstAt ?? '?'}；最近 ${e.lastAt ?? '?'}`,
    hot.length ? '【热点轮】\n' + hot.join('\n') : '【热点轮】（无）',
    '',
    `【时间】${nowIso ?? new Date().toISOString()}`,
    `【工作目录】${repo}（插件代码在 ca-op-slim/）`,
    '',
    '【你要做的】',
    '1. 只读排查，定位**根因**（读代码 / 读日志 / 读库 / 跑现有测试或脚本复现）。优先用现成入口：',
    '   - 告警报表：node ca-op-slim/scripts/alarm-report.mjs --since 2h --level orange',
    '   - 降级账本：ca_cache/ca_topics.db 的 ca_degrade_ledger（reason/detail 列有原始证据）',
    '   - 运行 diag：ca_cache/op-slim-diag.log；服务日志：journalctl --user -u dsh-web.service',
    '2. 给出**最小补丁草案**（可直接 apply 的 diff 或精确到 path:line 的改法）。',
    '3. 给**判据**：修好后账本里该 code 的读数应变成什么（可验证的判据，不是"应该好了"）。',
    '',
    '【硬边界 —— 违反即任务失败】',
    '- 不得 git commit / push / rebase；不得改 profile 配置（~/.dsh/profiles/**）；不得重启 dsh-web 服务。',
    '- 不得写生产库 ca_cache/ca_topics.db（只读）；不得删改 ca_cache 下的日志。',
    '- 允许：在工作区里新建/修改**测试与脚本**并跑 gate 证明补丁可行（改动留在工作区，等人类裁决）。',
    '',
    '【输出（stdout，markdown）】',
    '## 根因（证据：path:line / 命令与输出）',
    '## 补丁草案',
    '## 判据与验证方式',
    '## 风险与是否需要人批',
  ];
  return lines.join('\n');
}
