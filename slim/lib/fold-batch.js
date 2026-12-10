/**
 * lib/fold-batch.js — 遮蔽批处理：把多个 op 分组的 Gst/Fct 摘要合并为一次 surface 替换（纯函数）。
 *
 * 与 op 分组的职责区分：
 *   - op 分组（op-grouping）：决定“按哪个阶段生成摘要”，是摘要生成单元。
 *   - 遮蔽批（fold-batch）：决定“一次 replace 覆盖多少个分组”，是 surface 替换单元。
 *
 * 纪律：
 *   - 只合并同一 turn、连续规划的 folds；不同 turn 不混批。
 *   - 批内跨分组做精确行去重，重复行写成 [≡ 批内 op N] 引用标记。
 *   - 批大小受 maxGroups / maxBatchTokens 约束；调用方仍需逐批做 surface 校验。
 */
import { lineKeyOf } from './tool-digest.js';
import { estimateTextTokens } from './token-estimate.js';
import { formatFoldProvenance } from './op-fold.js';

const NL = String.fromCharCode(10);

function tokensOfFold(fold) {
  if (Number.isFinite(fold?.framedTokens) && fold.framedTokens >= 0) return Math.round(fold.framedTokens);
  return estimateTextTokens(String(fold?.text ?? ''));
}

/**
 * 合并多个 fold 的摘要文本；跨分组精确重复行改为引用标记。
 * @param {Array<{key?:string, operationId?:number, text?:string, seqs?:number[]}>} folds
 * @returns {{text:string, stats:{folds:number, lines:number, keptLines:number, duplicateLines:number, keptTokens:number, duplicateTokens:number, pointersStripped:number, pointerChars:number}}}
 */
export function buildBatchText(folds) {
  const list = Array.isArray(folds) ? folds : [];
  const seen = new Map();
  const out = [];
  let lines = 0;
  let keptLines = 0;
  let duplicateLines = 0;
  let keptTokens = 0;
  let duplicateTokens = 0;
  let pointersStripped = 0;
  for (const fold of list) {
    const opId = fold && fold.operationId !== undefined ? fold.operationId : (fold && fold.key) ?? '?';
    const text = String(fold?.text ?? '');
    for (const raw of text.split(NL)) {
      const line = raw.trimEnd();
      if (line === '') continue;
      lines += 1;
      // 批级只留一条指针（见下方 batchPointer）：逐 op 指针整批剥掉，避免 8 个 op 8 行。
      if (line.startsWith('[源:')) {
        pointersStripped += 1;
        continue;
      }
      if (line.startsWith('[操作块摘要') || line.startsWith('(来源:')) {
        out.push(line);
        continue;
      }
      const key = lineKeyOf(line);
      const first = seen.get(key);
      if (first !== undefined && first !== opId) {
        duplicateLines += 1;
        duplicateTokens += estimateTextTokens(line);
        out.push('[≡ 批内 op ' + String(first) + ']');
        continue;
      }
      if (first === undefined) seen.set(key, opId);
      keptLines += 1;
      keptTokens += estimateTextTokens(line);
      out.push(line);
    }
  }
  const header = list.length > 0
    ? '[遮蔽批 op ' + String(list[0]?.operationId ?? '?') + '-' + String(list[list.length - 1]?.operationId ?? '?') + ']'
    : '[遮蔽批]';
  // 批级指针：一条覆盖整批 seq 并集；批校验失败回退逐 op 时，各 op 自己的指针仍在 fold.text 里。
  const seqSet = new Set();
  for (const fold of list) for (const seq of Array.isArray(fold?.seqs) ? fold.seqs : []) if (Number.isInteger(seq)) seqSet.add(seq);
  const seqs = [...seqSet].sort((a, b2) => a - b2);
  const batchPointer = seqs.length > 0
    ? formatFoldProvenance({ startSeq: seqs[0], endSeq: seqs[seqs.length - 1], seqs }, { maxFileRefs: 0 })
    : '';
  const body = [header, ...out];
  if (batchPointer !== '') body.push(batchPointer);
  return {
    text: body.join(NL),
    stats: { folds: list.length, lines, keptLines, duplicateLines, keptTokens, duplicateTokens, pointersStripped, pointerChars: batchPointer.length },
  };
}

/**
 * 把 planOperationFolds 的计划按“同 turn + 连续 + 大小预算”分组成批。
 *
 * **不得跨外来节点**（2026-10-12 用户裁定）：区间里若夹着会派生消息的非本块节点
 * （最常见=用户消息 / 旧折叠摘要），批会被 validateFoldRegion 拒为 `foreign-node` ⇒ 整批回退逐 op。
 * 线上实测近 400 步里 34 次拒绝、`batches` 恒为 0（批折叠从未生效）。
 * 现在改为**在切分阶段避开**：跨度含外来节点就不并入，另起一批。
 * 单块自身跨外来节点仍会被校验拒绝（无法通过分批解决），保持回退逐 op。
 *
 * ⚠ **避让必须按 surface 位置判，不能按 seq 数值判**（2026-10-17 red 告警
 * `fold-batch-validation` 的根因）：dsh 的 replace 把新摘要的 seq（日志尾部、编号最大）
 * splice 到被替换区间的**位置**上（`dsh-session/lib/index.js:461-463` applySurfacePlan）
 * ⇒ `surface.nodes` 不是 seq 升序。旧实现用 `s > lo && s < hi` 判跨度，会把「位置夹在两个
 * fold 之间、seq 却远大于 hi」的旧折叠摘要当成区间外漏掉；而 validateFoldRegion 是按**索引
 * 区间**校验的 ⇒ 撞上该摘要 ⇒ foreign-node ⇒ 红告警（实际已自动回退逐 op，无状态变化）。
 * 因此 foreignSeqs 应由 {@link collectForeignSeqs} 按位置采集，跨度判定用 `positionOf`。
 *
 * @param {Array<object>} folds planOperationFolds 输出（需含 startSeq/endSeq/seqs/turn/text）
 * @param {{maxGroups?:number, maxBatchTokens?:number, foreignSeqs?:Iterable<number>, positionOf?:Map<number,number>}} [opts]
 *   foreignSeqs：候选跨度内、会派生消息但不属于任何 fold 的 seq 集合（按 surface **位置**采集）
 *   positionOf：seq → surface 索引（缺省 = 退回旧数值口径，仅供老调用方/单测兼容）
 * @returns {Array<{turn:number, folds:Array<object>, keys:Array<string>, startSeq:number, endSeq:number, seqs:number[], framedTokens:number, savingTokens:number, text:string, stats:object}>}
 */
export function planFoldBatches(folds, opts = {}) {
  const maxGroups = Number.isInteger(opts.maxGroups) && opts.maxGroups > 0 ? opts.maxGroups : 8;
  const maxBatchTokens = Number.isInteger(opts.maxBatchTokens) && opts.maxBatchTokens > 0 ? opts.maxBatchTokens : 12000;
  const list = (Array.isArray(folds) ? folds : [])
    .filter((f) => f && Number.isInteger(f.startSeq) && Number.isInteger(f.endSeq) && Number.isInteger(f.turn))
    .slice()
    .sort((a, b) => (a.turn - b.turn) || (a.startSeq - b.startSeq));
  const foreign = new Set();
  for (const s of (opts.foreignSeqs ?? [])) if (Number.isInteger(s)) foreign.add(s);
  const positionOf = opts.positionOf instanceof Map ? opts.positionOf : null;
  // 合并后跨度是否会套住外来节点（用户消息 / 旧折叠摘要等）——会则不许合并。
  const spansForeign = (startSeq, endSeq) => {
    if (foreign.size === 0) return false;
    if (positionOf) {
      const a = positionOf.get(startSeq);
      const b = positionOf.get(endSeq);
      if (Number.isInteger(a) && Number.isInteger(b)) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (const s of foreign) {
          const p = positionOf.get(s);
          if (Number.isInteger(p) && p > lo && p < hi) return true;
        }
        return false;
      }
    }
    const lo = Math.min(startSeq, endSeq);
    const hi = Math.max(startSeq, endSeq);
    for (const s of foreign) if (s > lo && s < hi) return true;
    return false;
  };
  const raw = [];
  let current = null;
  for (const fold of list) {
    const framed = tokensOfFold(fold);
    if (current
      && current.turn === fold.turn
      && current.folds.length < maxGroups
      && current.framedTokens + framed <= maxBatchTokens
      && !spansForeign(current.startSeq, fold.endSeq)) {
      current.folds.push(fold);
      current.endSeq = Math.max(current.endSeq, fold.endSeq);
      current.startSeq = Math.min(current.startSeq, fold.startSeq);
      current.framedTokens += framed;
      current.savingTokens += Number.isFinite(fold.savingTokens) ? fold.savingTokens : 0;
      for (const seq of Array.isArray(fold.seqs) ? fold.seqs : []) if (!current.seqSet.has(seq)) { current.seqSet.add(seq); current.seqs.push(seq); }
    } else {
      current = {
        turn: fold.turn,
        folds: [fold],
        startSeq: fold.startSeq,
        endSeq: fold.endSeq,
        seqSet: new Set(Array.isArray(fold.seqs) ? fold.seqs : []),
        seqs: [...(Array.isArray(fold.seqs) ? fold.seqs : [])],
        framedTokens: framed,
        savingTokens: Number.isFinite(fold.savingTokens) ? fold.savingTokens : 0,
      };
      raw.push(current);
    }
  }
  return raw.map((b) => {
    const built = buildBatchText(b.folds);
    return {
      turn: b.turn,
      folds: b.folds,
      keys: b.folds.map((f) => f.key).filter((k) => k !== undefined),
      startSeq: b.startSeq,
      endSeq: b.endSeq,
      seqs: [...b.seqSet].sort((a, b2) => a - b2),
      framedTokens: estimateTextTokens(built.text),
      savingTokens: b.savingTokens,
      text: built.text,
      stats: built.stats,
    };
  });
}

/**
 * seq → surface 索引（与 validateFoldRegion 的 `nodes.slice(startIdx, endIdx+1)` 同口径）。
 * 注意 `surface.nodes` **不是 seq 升序**（replace 把大 seq 的摘要 splice 到旧位置），
 * 所以位置必须用索引表达，不能拿 seq 数值比大小。
 * @param {object} session dsh Session
 * @returns {Map<number,number>}
 */
export function surfacePositionOf(session) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const pos = new Map();
  for (let i = 0; i < nodes.length; i += 1) pos.set(nodes[i], i);
  return pos;
}

/**
 * 采集候选跨度内「会派生消息、且不属于任何 fold」的外来节点（**按 surface 索引区间**）。
 *
 * 与 validateFoldRegion 的外来节点判据完全同源：`eventAt(seq)` 存在且 `deriveEventMessage(evt)`
 * 非空、且 seq 不属于任何 fold 的 seqs。区别只在**扫描范围**：这里按 folds 的索引跨度
 * [min(pos), max(pos)] 扫，而不是按 seq 数值区间 [min(seq), max(seq)]——后者会漏掉被 replace
 * 插进中段的旧摘要（其 seq 在日志尾部）。
 *
 * @param {object} session dsh Session
 * @param {Array<object>} folds planOperationFolds 输出
 * @param {Map<number,number>} [positionOf] 复用已算好的位置表（缺省自行计算）
 * @returns {Set<number>|null} null = 信息不足（调用方保持旧行为，fail-open）
 */
export function collectForeignSeqs(session, folds, positionOf = null) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null;
  if (!nodes || typeof session?.eventAt !== 'function' || typeof session?.deriveEventMessage !== 'function') return null;
  const pos = positionOf instanceof Map ? positionOf : surfacePositionOf(session);
  const list = Array.isArray(folds) ? folds : [];
  const own = new Set();
  let lo = Infinity;
  let hi = -Infinity;
  for (const fold of list) {
    for (const seq of (Array.isArray(fold?.seqs) ? fold.seqs : [])) {
      own.add(seq);
      const idx = pos.get(seq);
      if (Number.isInteger(idx)) { if (idx < lo) lo = idx; if (idx > hi) hi = idx; }
    }
    for (const seq of [fold?.startSeq, fold?.endSeq]) {
      const idx = pos.get(seq);
      if (Number.isInteger(idx)) { if (idx < lo) lo = idx; if (idx > hi) hi = idx; }
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const set = new Set();
  for (let i = lo; i <= hi && i < nodes.length; i += 1) {
    const seq = nodes[i];
    if (own.has(seq)) continue;
    const evt = session.eventAt(seq);
    if (evt && session.deriveEventMessage(evt)) set.add(seq);
  }
  return set;
}
