/**
 * lib/gen-error.js — 4B 调用抛错的分类（叶子模块，零依赖）。
 *
 * 放在这里而不是 l2-run.js：affair-assemble.js（纯函数层）与 l2-run.js（编排层）都要用它，
 * 从 affair-assemble 反向 import l2-run 会成环。
 */

/**
 * 抛错可不可重试（2026-10-15）。
 *   transient：超时/中止（本机 4B 25.6–35.7 tok/s，30s 上限量不出 1024 token）、连接类、5xx
 *              ⇒ 同一份材料换个采样就可能成 ⇒ 值得重试。
 *   structural：接不下这份材料（Context size has been exceeded / prompt-exceeds-ctx）
 *              ⇒ 同形重试必然再撞，不烧 4B。
 * @param {unknown} error 抛出的错误（Error 或任意值）
 * @returns {boolean} true = 可重试
 */
export function isRetryableGenError(error) {
  const msg = String((error !== null && typeof error === 'object' && 'message' in error) ? error.message : (error ?? ''));
  if (/context size has been exceeded|prompt-exceeds-ctx|context length/i.test(msg)) return false;
  return /aborted|abort|timeout|timed out|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed|network|http 5\d\d/i.test(msg);
}

/**
 * 抛错**性质**分类（2026-10-18 告警 `affair-assemble:gen-threw` 配套）。
 *
 * 为什么需要第四类：`isRetryableGenError` 只回答「要不要再试一次」，无法回答
 * 「这次失败该不该亮橙」。2026-10-18 现场（账本 14435/14439/14440/14444 前后的 4 条橙行）：
 *   02:50:44 外部 Python 客户端 `POST /proxy/pause`（连发 5 次）+ `/proxy/cancel-all` 把本地
 *   代理暂停并取消 3 个在飞 worker，客户端连接不被回错 ⇒ affair 成文调用只能等自己的 66.2s
 *   墙钟（`affairGenTimeoutMs(1024, 60000)`）→ `The operation was aborted due to timeout`；
 *   重试立刻撞 `503 {"error":"proxy_paused"}` → 又是「可重试」⇒ 一次外部暂停被记成多条橙行。
 *   ⇒ 端点暂停/停摆是**外部依赖中断（过程）**，不是「这条 affair 的材料终态（结果）」。
 *
 * 四类：
 *   structural   —— 接不下这份材料（ctx 超限）：同形重试必撞，且**必须亮橙**（终态丢件）。
 *   paused       —— 端点被外部暂停（`proxy_paused` 503）：本轮别再试，记 record + 止损留痕。
 *   starved-skip —— 调用方已开断/已判定停摆而**没有投车**（不是一次尝试，不该记 attempt）。
 *   transient    —— 超时/中止/连接抖动：可重试（过程），按 attempt 记 record。
 * @param {unknown} error
 * @returns {'structural'|'paused'|'starved-skip'|'transient'}
 */
export function genErrorKind(error) {
  const msg = String((error !== null && typeof error === 'object' && 'message' in error) ? error.message : (error ?? ''));
  if (/context size has been exceeded|prompt-exceeds-ctx|context length/i.test(msg)) return 'structural';
  if (/endpoint-starved/i.test(msg)) return 'starved-skip';
  if (/proxy_paused|proxy paused/i.test(msg)) return 'paused';
  return 'transient';
}

/**
 * 构造「端点停摆/熔断，未投车」的错误（message 含稳定标记，供 genErrorKind 识别与调用方分支）。
 * @param {string} message
 * @returns {Error & {code:string}}
 */
export function endpointStarvedError(message) {
  const err = new Error('endpoint-starved: ' + String(message ?? ''));
  err.name = 'EndpointStarvedError';
  err.code = 'endpoint-starved';
  return err;
}
