#!/usr/bin/env node
/**
 * scripts/check-modules.mjs — 发布前自检：lib/ 的每个模块都要满足两条。
 *
 *   ① **静态**：源码里每条相对 specifier（'./x.js'、'../y.js'…）都必须解析到仓库内真实文件。
 *      这一条专治 0.4.0 那类缺陷——同目录兄弟写成 '../../lib/x.js'，在开发机按
 *      slim/src/lib 的深度是对的、拍平进 lib/ 后就指向 node_modules/lib/，运行期才 ENOENT。
 *   ② **动态**：每个模块再被 Node 真正 import 一次（含语法检查），让解析器自己验收。
 *
 * 为什么不能只靠 vitest：测试只覆盖被引用的路径，漏掉某个 import 边时测试照样全绿；
 * 缺陷真正暴露的时机是「装进 DSH profile → 启动 → 插件 fiber 起不来」。
 * prepublishOnly 挂本脚本，可保证发出去的 tarball 至少「模块图自洽」。
 *
 * 用法（在 slim/ 下）：
 *   node scripts/check-modules.mjs            # 静态 + 动态
 *   node scripts/check-modules.mjs --static   # 只静态（不执行模块，最快）
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SLIM_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB = join(SLIM_ROOT, 'lib');
const STATIC_ONLY = process.argv.includes('--static');

const STATIC_IMPORT_RE = /\b(?:import|export)\s+(?:[^'"();]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

/** 收集一段源码里的 (specifier, 行号)；注释里的示例 specifier 也会被收进来，按真实文件校验即可。 */
function specifiersOf(source) {
  const out = [];
  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source)) !== null) {
      const spec = m[1];
      if (!spec) continue;
      out.push({ spec, line: source.slice(0, m.index).split('\n').length });
    }
  }
  return out;
}

const files = readdirSync(LIB).filter((f) => f.endsWith('.js')).sort();
if (files.length === 0) {
  console.error('check-modules: lib/ 下没有 .js 模块');
  process.exit(2);
}

const problems = [];
let relCount = 0;

// ① 静态扫描：相对 specifier → 真实文件
for (const file of files) {
  const source = readFileSync(join(LIB, file), 'utf8');
  for (const { spec, line } of specifiersOf(source)) {
    if (!spec.startsWith('.')) continue; // 包名（zod / @deepseek-ai/*）交给 Node 解析
    relCount += 1;
    const target = resolve(dirname(join(LIB, file)), spec);
    if (!existsSync(target)) {
      problems.push(`${file}:${line}  ${spec}  →  ${target}（目标文件不存在）`);
    }
  }
}

// ② 动态 import：语法错误、exports 映射、运行时顶层 throw 都会在这里现形
if (!STATIC_ONLY) {
  for (const file of files) {
    try {
      await import(pathToFileURL(join(LIB, file)).href);
    } catch (error) {
      problems.push(`${file}  import 失败：${error?.code ?? ''} ${error?.message ?? error}`);
    }
  }
}

if (problems.length > 0) {
  console.error(`check-modules: ${problems.length} 处问题（${files.length} 个模块，${relCount} 条相对导入）`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log(`check-modules: ok（${files.length} 个模块，${relCount} 条相对导入${STATIC_ONLY ? '，仅静态' : '，已实际 import'}）`);
