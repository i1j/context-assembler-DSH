/**
 * lib/sqlite-runtime.js — node:sqlite 的**惰性**取用（可移植性兜底，2026-10-12）。
 *
 * 为什么需要它：L2 那批模块（op-persist / slim-ledger / turn-db / reality-startup）原先在
 * **模块顶层静态** `import { DatabaseSync } from 'node:sqlite'`，而 lib/index.js 又静态 import 这四个
 * ⇒ 只要宿主进程不提供 `node:sqlite`，**整个插件模块求值即失败**，cordis 连 fiber 都建不出来，
 * 表现是 agent 预设面板 `ca-op-slim (…): never started` + 预设「加载失败」。
 * 桌面端（Electron 44 / Node 24.18.1）实测正是这个症状；而这几处调用**本来就全部 fail-open**
 * （打开失败 → warn 一次 → 落库停用，内存缓存仍是权威源），所以「模块加载失败」是过重的惩罚。
 *
 * 语义：取不到 `node:sqlite` 时返回 null，由调用方按既有的 fail-open 分支处理；
 * 真正的失败原因用 sqliteUnavailableReason() 取，便于账本/告警写清「为什么没落库」。
 */

import { createRequire } from 'node:module';

let probed = false;
let ctor = null;
let reason = null;

function probe() {
  if (probed) return;
  probed = true;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    ctor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
    if (ctor === null) reason = 'node:sqlite 未导出 DatabaseSync';
  } catch (error) {
    ctor = null;
    reason = error instanceof Error ? error.message : String(error);
  }
}

/**
 * 取 `node:sqlite` 的 DatabaseSync 构造器；宿主不提供时返回 null（不抛）。
 * @returns {Function|null}
 */
export function loadSqlite() {
  probe();
  return ctor;
}

/**
 * 取不可用原因（可用时为 null）。
 * @returns {string|null}
 */
export function sqliteUnavailableReason() {
  probe();
  return reason;
}
