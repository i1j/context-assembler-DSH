/**
 * lib/json-repair.js — 4B 输出的 JSON 容错解析（确定性，纯函数）。
 *
 * 背景（2026-10-12 实测）：Gst/L2 的 parse 失败不是输出被截断（done_reason=stop、eval_count 远低于预算），
 * 已证伪的假设还包括「尾部多写 ]}」（括号配对已能容忍）。真实畸形在正文内部，为保证鲁棒，这里做**逐级容错**：
 *   ① 直解；② 括号层修复（丢不匹配闭合符/补齐缺失）；③ 文本清洗（字符串内裸控制字符转义、去尾随逗号）；④ 两者叠加。
 * 只做结构性修复，不改内容字符；结果仍要过语义校验与事实闸门（newFacts）。
 * 返回 repaired 字段标明用了哪一级（诊断可观测）。
 */

/** 修复从第一个 { 起的最外层 JSON 文本（括号层）。 */
export function repairJsonText(text) {
  const s = String(text ?? '').replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  const stack = [];
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '{' || ch === '[') { stack.push(ch); out += ch; continue; }
    if (ch === '}' || ch === ']') {
      const want = ch === '}' ? '{' : '[';
      if (stack.length > 0 && stack[stack.length - 1] === want) { stack.pop(); out += ch; continue; }
      if (stack.length === 0) break;
      continue;
    }
    out += ch;
  }
  if (inStr) out += '"';
  while (stack.length > 0) out += stack.pop() === '{' ? '}' : ']';
  return out;
}

/** 文本清洗：字符串内裸控制字符转义 + 去掉 ]/} 前的尾随逗号。 */
export function sanitizeJsonText(text) {
  const s = String(text ?? '');
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { out += ch; inStr = false; continue; }
      const code = ch.charCodeAt(0);
      if (code < 32) {
        if (code === 10) out += '\\n';
        else if (code === 13) out += '\\r';
        else if (code === 9) out += '\\t';
        else out += '\\u' + code.toString(16).padStart(4, '0');
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    out += ch;
  }
  if (inStr) out += '"';
  return out.replace(/,\s*([}\]])/g, '$1');
}

/** 按括号配对接出最外层对象并解析；失败返回 null。 */
function parseOutermost(cand) {
  const at = cand.indexOf('{');
  if (at < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = at; i < cand.length; i += 1) {
    const ch = cand[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { const v = JSON.parse(cand.slice(at, i + 1)); return v && typeof v === 'object' ? v : null; } catch { return null; }
      }
    }
  }
  return null;
}

/**
 * 预修：**把被写成数组的对象收回对象**（2026-10-15 线上实测）。
 *
 * 症状：4B 把 `"ooda":{"现象与问题":["…"],"背景与约束":[…]}` 写成
 *   `"ooda":{"现象与问题":["…**","背景与约束":**[…],…}` —— 键跑进了数组里，
 * 报错恒为 `Expected ',' or ']' after array element`（位置在第一个键处）。
 * 既有两级都救不了：`repairJsonText` 只增删括号（不换括号种类），`salvageJsonArrayPrefix` 只救截断。
 *
 * 做法：数组上下文里遇到「字符串后紧跟 `:`」（合法数组元素不可能是键）⇒ 在该元素**前的逗号处补 `]`** 收掉数组，
 * 让后面的键回到对象层；只插入结构字符，不改内容。合法 JSON 上恒等（返回同一内容）。
 * @param {string} text 4B 原始输出
 * @returns {string} 修好的文本（无需修时与入参等价）
 */
export function closeArraysBeforeKeys(text) {
  const s = String(text ?? '');
  let out = '';
  const stack = [];
  let inStr = false;
  let esc = false;
  let strStart = -1;
  let lastComma = -1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      out += ch;
      if (ch === '"') {
        inStr = false;
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j += 1;
        if (s[j] === ':' && stack.length > 0 && stack[stack.length - 1] === '[') {
          const at = lastComma >= 0 ? lastComma : strStart;
          out = out.slice(0, at) + ']' + out.slice(at);
          stack.pop();
          lastComma = -1;
        }
      }
      continue;
    }
    if (ch === '"') { inStr = true; strStart = out.length; out += ch; continue; }
    if (ch === '{' || ch === '[') { stack.push(ch); out += ch; lastComma = -1; continue; }
    if (ch === '}' || ch === ']') { if (stack.length > 0) stack.pop(); out += ch; lastComma = -1; continue; }
    if (ch === ',') { lastComma = out.length; out += ch; continue; }
    out += ch;
  }
  return out;
}

/**
 * 字符串值里的**非法转义**修复（2026-10-15 告警修补，根因已复现）。
 *
 * 症状：`affair-assemble:gen-parse` + reason=`no-json`（orange，该条不落库）。
 * 账本 id=10328/10346/10391（session-633bd9c9-f895-4fb2 turn 1）原文里，4B 把工具报错
 * `Expected ',', got 'ident'` 抄进 JSON 值时**按单引号字符串的习惯加了反斜杠** ⇒ 值里出现 `\'`。
 * `\'` 不是合法 JSON 转义（合法集只有 `" \ / b f n r t u`），JSON.parse 一律
 * `Bad escaped character` ⇒ 既有 9 级容错（直解/括号/清洗/内引号/收数组）全部 null ⇒ reason=no-json
 * ⇒ 重试同形（temp=0）⇒ 重试耗尽 ⇒ 该条 affair 不落库。
 *
 * 做法：**单遍扫描**（不能用正则——`\\'`（合法转义的反斜杠 + 撇号）会被正则误伤成 `\'`，把合法 JSON 改坏）：
 * 字符串内遇到 `\`，后继字符不在合法转义集 ⇒ **只丢这个反斜杠，保留模型自己写的字**；
 * 在合法转义集内 ⇒ 原样保留两个字符。合法 JSON 上恒等（逐字节不动）。
 * 与 `sanitizeJsonText` 一样只做「让字节合法」，内容仍要过语义校验与事实闸门。
 * @param {string} text 4B 原始输出
 * @returns {string} 修好的文本（无需修时与入参等价）
 */
export function repairInvalidEscapes(text) {
  const s = String(text ?? '');
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inStr) {
      out += ch;
      if (ch === '"') inStr = true;
      continue;
    }
    if (ch === '\\') {
      const nx = i + 1 < s.length ? s[i + 1] : '';
      if (nx === '') continue;                    // 行尾孤立 `\`（截断残迹）：不能是合法转义 ⇒ 丢
      // 合法转义（含 \\uXXXX 的 u，十六进制是否合法交给 JSON.parse 判）⇒ 原样保留；
      // 其它一律「非法转义」⇒ 丢反斜杠保留模型写的字。
      if ('"\\/bfnrtu'.includes(nx)) { out += ch + nx; i += 1; } else { out += nx; i += 1; }
      continue;
    }
    out += ch;
    if (ch === '"') inStr = false;
  }
  return out;
}

/**
 * 值结束后多出的**孤立引号**修复（2026-10-15 同一热点轮 id=10328 实测）。
 *
 * 症状：`"背景与约束":[["…法正确"]]` 之类位置出现 `]"` 后随 `,`（`…法正确"]","后续行动"`）——
 * 数组已收尾却又多一个 `"`，报错 `Expected ',' or '}' after property value`。
 * 判据：JSON 里**值一旦结束（上一有效字符是 `]`/`}`/收尾 `"`），下一个 token 不可能是 `"`**
 * （键只出现在 `{` 或 `,` 之后）⇒ 该引号必为非法，丢弃。合法 JSON 上恒等。
 * @param {string} text
 * @returns {string}
 */
export function dropStrayQuotes(text) {
  const s = String(text ?? '');
  let out = '';
  let inStr = false;
  let prev = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inStr && ch === '"' && (prev === ']' || prev === '}' || prev === '"')) continue;
    out += ch;
    if (inStr) {
      if (ch === '"') { inStr = false; prev = '"'; }
      continue;
    }
    if (ch === '"') { inStr = true; prev = '"'; continue; }
    if (!/\s/.test(ch)) prev = ch;
  }
  return out;
}

/**
 * 预修：**对象层里多写的 `[`**（2026-10-15 账本 id=7779 · session-c3aadcb8 turn 171 实测）。
 *
 * 症状：4B 把 `"ooda":{"现象与问题":[…],"背景与约束":[…]}` 写成
 *   `"现象与问题":[…]**,["背景与约束":**[…]` —— 键前面多了一个 `[`，报错
 *   `Expected double-quoted property name`（对象里出现 `[` 的位置）。
 * 与 closeArraysBeforeKeys 是同一族畸形的**对偶**：那个是「键跑进数组」（缺 `]`，补一个），
 * 这个是「键被包了一层 `[`」（多 `[`，删一个）。旧链两级都救不了：
 *   - repairJsonText 只增删括号种类，不判结构位置；
 *   - closeArraysBeforeKeys 会在键前补 `]` ⇒ 得到 `],[]"背景与约束":` —— 空数组 + 逗号，仍然非法。
 *
 * 判据（只在对象层生效，合法 JSON 上恒等）：`[` 的前一个有效字符是 `,` 或 `{`（即这里本该是键），
 * 且 `[` 之后跳过空白是一个**字符串后紧跟 `:`**（合法数组元素不可能是键）⇒ 这个 `[` 是多余的，丢弃。
 * @param {string} text 4B 原始输出
 * @returns {string} 修好的文本（无需修时与入参等价）
 */
export function dropStrayArrayBeforeKeys(text) {
  const s = String(text ?? '');
  let out = '';
  const stack = [];
  let inStr = false;
  let esc = false;
  let prev = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; prev = '"'; continue; }
    if (ch === '{' || ch === '[') {
      const drop = ch === '[' && stack[stack.length - 1] === '{' && (prev === ',' || prev === '{') && keyFollowsAt(s, i + 1);
      if (!drop) { stack.push(ch); out += ch; }
      prev = ch;
      continue;
    }
    if (ch === '}' || ch === ']') { if (stack.length > 0) stack.pop(); out += ch; prev = ch; continue; }
    out += ch;
    if (!/\s/.test(ch)) prev = ch;
  }
  return out;
}

/** `[` 之后（跳过空白）是否是一个后跟 `:` 的字符串（= 键，不可能出现在数组元素位）。 */
function keyFollowsAt(s, from) {
  let j = from;
  while (j < s.length && /\s/.test(s[j])) j += 1;
  if (s[j] !== '"') return false;
  j += 1;
  while (j < s.length && s[j] !== '"') { if (s[j] === '\\') j += 1; j += 1; }
  if (s[j] !== '"') return false;
  j += 1;
  while (j < s.length && /\s/.test(s[j])) j += 1;
  return s[j] === ':';
}

/** 逐级容错解析（唯一入口）。 */
export function parseJsonTolerant(text) {
  const s = String(text ?? '').replace(/```(?:json)?/gi, '');
  if (s.indexOf('{') < 0) return null;
  const bracketFixed = repairJsonText(s);
  const sanitized = sanitizeJsonText(s);
  const arrayFixed = closeArraysBeforeKeys(s);
  const innerFixed = escapeInnerQuotes(s);   // 【可选 hunk 3】legacy L2 (op-summarize) 也吃内引号修复
  // 非法转义（`\'` 等）必须**先修**：JSON.parse 遇到它直接 `Bad escaped character`，
  // 后面的收数组/内引号等级根本没机会跑；再叠既有结构修复（实测 10328/10346/10391 需要 +close-arrays、10328 还需 +stray-quotes）。
  const escFixed = repairInvalidEscapes(s);
  const escBase = escFixed === s ? null : escFixed;
  const strayFixed = escBase === null ? null : dropStrayQuotes(escBase);
  const strayBase = strayFixed !== null && strayFixed !== escBase ? strayFixed : null;
  const strayArrFixed = dropStrayArrayBeforeKeys(s);
  const strayArrBase = strayArrFixed === s ? null : strayArrFixed;
  const attempts = [
    ['none', s],
    ['brackets', bracketFixed],
    ['sanitize', sanitized],
    ['brackets+sanitize', bracketFixed ? sanitizeJsonText(bracketFixed) : null],
    ['sanitize+brackets', repairJsonText(sanitized)],
    ['inner-quotes', innerFixed === s ? null : innerFixed],
    ['inner-quotes+brackets', innerFixed === s ? null : repairJsonText(innerFixed)],
    // 键跑进数组（4B 实测畸形）⇒ 先收数组再配括号
    ['close-arrays', arrayFixed === s ? null : repairJsonText(arrayFixed)],
    ['close-arrays+sanitize', arrayFixed === s ? null : sanitizeJsonText(repairJsonText(arrayFixed))],
    // 非法转义（`\'`，2026-10-15 账本 10328/10346/10391）⇒ 先修转义，再叠加结构修复
    ['invalid-escapes', escBase],
    ['invalid-escapes+brackets', escBase === null ? null : repairJsonText(escBase)],
    ['invalid-escapes+close-arrays', escBase === null ? null : repairJsonText(closeArraysBeforeKeys(escBase))],
    ['invalid-escapes+stray-quotes+close-arrays', strayBase === null ? null : repairJsonText(closeArraysBeforeKeys(strayBase))],
    // 键被包了一层 `[`（2026-10-15 账本 7779）⇒ 删掉多余的 `[`，必要时再配括号/收数组
    ['stray-array-before-key', strayArrBase],
    ['stray-array-before-key+brackets', strayArrBase === null ? null : repairJsonText(strayArrBase)],
    ['stray-array-before-key+close-arrays', strayArrBase === null ? null : repairJsonText(closeArraysBeforeKeys(strayArrBase))],
    ['stray-array-before-key+esc', (strayArrBase !== null && escBase !== null) ? repairJsonText(dropStrayArrayBeforeKeys(escBase)) : null],
  ];
  for (const pair of attempts) {
    const how = pair[0];
    const cand = pair[1];
    if (typeof cand !== 'string' || cand === '') continue;
    const v = parseOutermost(cand);
    if (v) return { value: v, repaired: how === 'none' ? null : how };
  }
  return null;
}

/** 诊断：返回最外层切片直解时的 JSON.parse 原话（成功或无法判定时返回提示串）。 */
/**
 * 截断 JSON 的**前缀抢救**（2026-10-14 告警修补）。
 *
 * 症状：线上 `fallback:parse:no-json:Expected ',' or ']' after array element` —— 4B 输出被 `numPredict` 截断，
 * 数组元素切了一半；repairJsonText 只会补括号，补不上"缺了半个元素"的洞，于是整轮丢弃、退确定性兜底。
 * 对照：affair 路径早有 trimTruncatedTail（丢末项后落库），legacy 路径没有等价物——这是两条路的能力差。
 *
 * 做法：按「数组元素边界」从后往前丢，直到补括号后能解析出至少一条 —— **只保留模型自己写完整的元素，不造内容**。
 * @param {string} text 4B 原始输出
 * @param {string} [key] 数组所在的键（默认 affairs）
 * @param {{maxDrop?:number}} [opts] 最多往前丢几个元素（默认 8）
 * @returns {{value:object, kept:number, dropped:number}|null}
 */
export function salvageJsonArrayPrefix(text, key = 'affairs', opts = {}) {
  const s = String(text ?? '');
  const maxDrop = Number.isInteger(opts?.maxDrop) && opts.maxDrop > 0 ? opts.maxDrop : 8;
  const keyAt = s.indexOf('"' + String(key) + '"');
  if (keyAt < 0) return null;
  const open = s.indexOf('[', keyAt);
  if (open < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  const ends = [];
  for (let i = open + 1; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{' || ch === '[') { depth += 1; continue; }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) break;
      if (depth === 0 && ch === '}') ends.push(i);
      continue;
    }
  }
  if (ends.length === 0) return null;
  const from = Math.max(0, ends.length - 1 - maxDrop);
  for (let k = ends.length - 1; k >= from; k -= 1) {
    const candidate = repairJsonText(s.slice(0, ends[k] + 1) + ']}');
    if (!candidate) continue;
    let val = null;
    try { val = parseJsonTolerant(candidate)?.value ?? null; } catch { val = null; }   // parseJsonTolerant 返回 {value,repaired}
    if (val && Array.isArray(val[key]) && val[key].length > 0) {
      return { value: val, kept: val[key].length, dropped: ends.length - 1 - k };
    }
  }
  return null;
}

/**
 * 字符串值里的**未转义内引号**修复（2026-10-14 告警修补，根因已复现）。
 *
 * 症状：`fallback:parse:no-json:Expected ',' or ']' after array element` —— 4B 在中文值里直接写英文双引号
 * （如 `面板改名成 "现况" 三块`），JSON 字符串提前收尾，后面的内容被当成结构 ⇒ 整个对象报废、整轮丢给确定性兜底。
 *
 * 判据（只在**不合法**时才动）：处于字符串内遇到 `"`，跳过空白后看下一个字符——
 * 若是 `,` `}` `]` 或文本结束 ⇒ 这是合法收尾引号，原样保留；否则判定为内引号，转义为 \" 。
 * 对合法 JSON 恒等（不动任何字节）⇒ 可以安全地作为容错一级。
 *
 * 2026-10-15 补充（账本 id=9782，session-1c6b8108 turn 19）：值里内嵌的**JSON 片段**会被上面的
 * 「后随 `:` 也算收尾」误判——`模型结果恒为 ` + '`{"ok":false,"retryable":true}`' 这样把工具返回
 * 原样抄进中文值时，`"ok"` 的收尾引号后随 `:`，旧判据把它当合法收尾 ⇒ 只转义了第一个引号，
 * 剩余 `:false,"retryable":true}` 暴露成结构 ⇒ 三级容错全部 null ⇒ reason=no-json ⇒ 该条不落库。
 * 修法：**只对「本字符串内已经转义过至少一个内引号」的字符串**放宽——此时 `"` 后随 `:` 判为内引号
 * （合法 JSON 里值字符串不可能后随 `:` 收尾）。同一字符串的第一个引号仍按旧判据走，故
 * `"背景与约束":[…]`（键跑进数组，closeArraysBeforeKeys 负责）这类形态不受影响。
 * @param {string} text
 * @returns {string}
 */
export function escapeInnerQuotes(text) {
  const s = String(text ?? '');
  let out = '';
  let inStr = false;
  let esc = false;
  let innerEscaped = 0;   // 本字符串内已转义的内引号数（>0 ⇒ 该字符串已被判定为「泄漏」，后续 `":` 也要转义）
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inStr) {
      if (ch === '"') { inStr = true; innerEscaped = 0; }
      out += ch;
      continue;
    }
    if (esc) { out += ch; esc = false; continue; }
    if (ch === '\\') { out += ch; esc = true; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j += 1;
      const nxt = j < s.length ? s[j] : '';
      const colonClose = nxt === ':' && innerEscaped === 0;
      if (nxt === '' || nxt === ',' || nxt === '}' || nxt === ']' || colonClose) { inStr = false; out += ch; continue; }
      innerEscaped += 1;
      out += '\\"';
      continue;
    }
    out += ch;
  }
  return out;
}

export function jsonParseErrorOf(text) {
  const s = String(text ?? '').replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) return 'no-open-brace';
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  const slice = end >= 0 ? s.slice(start, end + 1) : s.slice(start);
  try { JSON.parse(slice); return end >= 0 ? 'shape-ok-but-unused' : 'unclosed-root'; } catch (e) { return String((e && e.message) || e).slice(0, 160); }
}