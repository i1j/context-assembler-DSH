/**
 * lib/vec-probe.js — 向量能力探测（试点用，fail-open、一次性、非阻塞）。
 *
 * 目的：回答「本进程能否加载 sqlite3(N-API) + sqlite-vec(vec0)」。关键在于**插件运行在 Electron 内**，
 * 而 Electron 的 node:sqlite 禁用了扩展加载；本探测在真实进程里跑一次并落盘，避免纸面推断。
 *
 * 依赖落位（不进 profile，只放插件目录）：<plugin>/node_modules/{sqlite3,bindings,file-uri-to-path,sqlite-vec,sqlite-vec-<platform>}
 * 其中 sqlite3 用 N-API 预编译（napi-v6-<platform>-<arch>/build/Release/node_sqlite3.node），无需编译、跨 Node/Electron。
 *
 * 纪律：任何失败只写一行日志 + 可选 warn，不抛错、不阻塞 apply。
 */
import { appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "..");

/**
 * 「依赖没装」不算异常：试点期只有 Windows 插件目录带 sqlite3/sqlite-vec，
 * 其它宿主上的 Cannot find module 是**预期状态**，只落盘不告警。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isExpectedProbeMiss(error) {
  return /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(String(error ?? ''));
}

/**
 * 探测一次向量能力并落盘。
 * @param {{mountLogPath?:string, log?:{warn?:(m:string)=>void}, enabled?:boolean}} opts
 *   mountLogPath 用于推导同目录的 op-slim-vec-probe.log；enabled 默认 false（**试点开关**）。
 */
export function probeVecCapability({ mountLogPath = "", log = null, enabled = false } = {}) {
  // 默认关闭（2026-10-12 修正）：这是**试点**能力探测，不是生产健康检查。
  // 之前无条件跑 ⇒ 未安装依赖的宿主（WSL）每次 apply 都写一行 ok:false 并 warn 一次
  // （线上实测 23:41/00:11/00:31 每约 30 分钟一条）——淹掉真告警的正是这种噪音。
  if (enabled !== true) return;
  const base = typeof mountLogPath === "string" ? mountLogPath : "";
  if (base === "") return;
  const probeLogPath = join(dirname(base), "op-slim-vec-probe.log");
  const write = (obj) => { try { appendFileSync(probeLogPath, JSON.stringify(obj) + "\n"); } catch { /* fail-open */ } };
  (async () => {
    const out = { at: new Date().toISOString(), pid: process.pid, electron: process.versions.electron ?? null, node: process.version, abi: process.versions.modules };
    let db = null;
    try {
      const { createRequire } = await import("node:module");
      const req = createRequire(join(pluginRoot, "index.cjs"));   // 解析根 = 插件目录（绕开宿主 import 策略）
      const sqlite3 = req("sqlite3");
      out.sqlite3 = "loaded";
      const vec = req("sqlite-vec");
      out.vecApi = Object.keys(vec).join(",");
      out.vecLoadablePath = typeof vec.getLoadablePath === "function" ? vec.getLoadablePath() : null;
      db = await new Promise((res, rej) => { const d = new sqlite3.Database(":memory:"); d.loadExtension(out.vecLoadablePath, (e) => (e ? rej(e) : res(d))); });
      out.loadExtension = "ok";
      const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => (e ? rej(e) : res(r))));
      out.vecVersion = (await all("select vec_version() v"))[0].v;
      await all("create virtual table v using vec0(id text primary key, embedding float[4])");
      await all("insert into v(id, embedding) values ('a','[1,0,0,0]'),('b','[0,1,0,0]'),('c','[0.9,0.1,0,0]')");
      out.knn = await all("select id, round(distance,3) d from v where embedding match '[1,0,0,0]' and k = 2 order by distance");
      out.ok = true;
    } catch (e) {
      out.ok = false;
      out.error = String(e?.message ?? e).slice(0, 300);
    } finally {
      try { db?.close?.(); } catch { /* ignore */ }
      write(out);
      if (out.ok === false && !isExpectedProbeMiss(out.error) && typeof log?.warn === "function") {
        log.warn("ca-op-slim 向量能力探测未通过（fail-open）：" + out.error);
      }
    }
  })().catch(() => { /* fail-open */ });
}