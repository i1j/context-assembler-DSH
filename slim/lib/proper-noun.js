/**
 * lib/proper-noun.js — 专名级幻觉检测（2026-10-13，用户提示 heretic 幻觉率偏高后补）。
 *
 * 背景：线上幻觉门 `l2MaxNewFacts` 用的是 gstFactCoverage 的 NEW_FACT_RES，
 * 只认**可核对标识**——hash / 文件名 / 比值(3/3) / 错误码。它**看不见**专名与事实编造
 * （人名、机构、项目、库名）。这里补这一层。
 *
 * 口径：产出里出现、**材料里找不到**的「疑似专名」候选。判据是确定性包含检查
 * （归一化去空白后 substring 匹配），零 LLM。
 * 四类候选：
 *   quoted  引号内（「」“”『』《》）
 *   latin   拉丁标识（须含大写/下划线/数字，纯小写单词不算专名；通用词在 GENERIC_LATIN 白名单）
 *   cjk-org CJK 机构/项目/系统名（2–6 汉字 + 后缀词）
 *   named   「由/来自/叫做/名为 X」引出的名字
 *
 * 注意：**不是幻觉率本身**。候选里混有合法改写（如把材料里的两个词拼成新词）。
 * 用法是拿它**排序 + 抽样人工核对**，或作为门禁的上界。
 */

const GENERIC_LATIN = new Set([
  'JSON', 'LLM', 'API', 'HTTP', 'HTTPS', 'CPU', 'GPU', 'CLI', 'DB', 'SQL', 'UI', 'URL',
  'HTML', 'CSS', 'TS', 'JS', 'OK', 'TODO', 'OODA', 'DSH', 'UTF', 'ID',
]);

const ORG_SUFFIX = '公司|团队|项目|仓库|系统|模型|服务|框架|插件|模块|接口|协议|论文|作者|组织|机构|平台|引擎|工具|数据库|脚本|目录|进程|端口|层|库';

/**
 * 通用后缀（不是专名标记）：长材料实测（§28）里 cjk-org 的假阳性**全部**是
 * 「动词/形容词 + 通用后缀」的常用短语（重启系统、下载进程、临时目录、验证模型、决策引擎……）。
 * 处理：通用后缀的候选，从前缀中最后一个常见动词/虚词字（或双字停用词）之后取名字；
 * 剩余 <2 字则丢弃（如「决策引擎」「下载进程」），剩余是真名则保留（如「引擎与玄武系统」→「玄武系统」）。
 */
const GENERIC_CJK_HEADS = ['进程', '目录', '系统', '模型', '服务', '框架', '插件', '模块', '接口', '协议', '平台', '引擎', '工具', '数据库', '脚本', '端口', '列表', '节点', '任务', '字段', '文件', '数据', '模式', '状态', '消息', '事件', '参数', '配置', '仓库', '层', '库'];
/** 前缀里出现这些字 ⇒ 从它之后重新取名字（宁可漏报，不可把门禁变成噪声源）。 */
const CJK_STOP_CHARS = new Set('这一那的了与和后时但在并需要可将把被从对为等中下上或及以而则就都还又也很更最不没无有是能会应该让使进执行完成实现发现确认支持必须通过基显示包括导致造成出现存在使用采用增加减少删除修改更新修复分析验证测试监控重启启动下载保留存活运行构建依赖升级适配记录触发生成读写检查处理调整优化重构定位排查对比评估计算统计编译部署安装卸载加载保存提交回滚恢复备份同步迁移转换解析渲染跨待问'.split(''));
/** 双字停用词：单字表会误伤真名（如「长策模型」），所以常用动词/名词用双字词表。 */
const CJK_STOP_WORDS = ['决策', '重启', '下载', '临时', '验证', '监控', '配置', '启动', '禁用', '保留', '存活', '测试', '显示', '依赖', '升级', '重构', '构建', '路径', '计算', '大小', '端口', '进程', '目录', '模型', '系统', '插件', '列表', '服务', '服务器', '节点', '字段', '文件', '数据', '参数', '控制', '样式', '执行', '完成', '实现', '使用', '采用', '增加', '减少', '删除', '修改', '更新', '修复', '分析', '对比', '评估', '统计', '编译', '安装', '卸载', '加载', '保存', '提交', '转换', '解析', '渲染', '部署', '迁移', '回滚', '恢复', '备份', '同步', '主题', '包含', '世界', '确认', '入库', '用户'];

/** 通用后缀候选：从前缀最后一个停用字/词之后取名字；剩余 <2 字 ⇒ 判为通用短语（返回 ''）。 */
function cleanCjkOrg(v) {
  for (const head of GENERIC_CJK_HEADS) {
    if (!v.endsWith(head) || v.length <= head.length) continue;
    const prefix = v.slice(0, -head.length);
    let cut = -1;
    for (let i = 0; i < prefix.length; i += 1) if (CJK_STOP_CHARS.has(prefix[i])) cut = i;
    for (const w of CJK_STOP_WORDS) {
      const idx = prefix.lastIndexOf(w);
      if (idx >= 0) cut = Math.max(cut, idx + w.length - 1);
    }
    const name = prefix.slice(cut + 1);
    return name.length < 2 ? '' : name + head;
  }
  return v;
}

/** 归一化：去所有空白（含全角空格）—— 中文排版差异不应算差异 */
function normText(t) {
  return String(t == null ? '' : t).replace(/[\s\u3000]+/g, '');
}

/**
 * 去掉专名前的常见虚词/量词（中文无分词，'这件事由拓元团队' 这类嵌入式专名会被多带 1–4 个字）。
 * 只从头部剥，最多 4 个字符，且剥完须剩 ≥2 字，避免伤到真名。
 */
const PARTICLES = new Set('这那的了是由在和与及或对把被为从到等件个些事该本此其将已就也还当每个'.split(''));
function trimParticles(v) {
  let i = 0;
  while (i < 4 && v.length - i > 2 && PARTICLES.has(v[i])) i += 1;
  return v.slice(i);
}

/** 抽疑似专名候选（去重，保序） */
function properNounCandidates(text) {
  const s = String(text == null ? '' : text);
  const out = [];
  const push = (raw, kind) => {
    const v = String(raw).trim();
    if (v.length >= 2 && v.length <= 40) out.push({ s: v, kind });
  };
  for (const m of s.matchAll(/[「“『《]([^」”』》\n]{2,30})[」”』》]/g)) push(m[1], 'quoted');
  for (const m of s.matchAll(/\b[A-Za-z][A-Za-z0-9_.\-]{2,39}\b/g)) {
    const w = m[0];
    if (GENERIC_LATIN.has(w)) continue;
    if (!/[A-Z_]/.test(w) && !/[0-9.\-]/.test(w)) continue;   // 纯小写单词不当专名
    push(w, 'latin');
  }
  // 非贪婪：中文无空格，贪婪会把相邻名字吞进前一个候选（'承平引擎与玄武系统' 只出一个）。
  const cjk = new RegExp('([\\u4e00-\\u9fa5]{2,6}?(?:' + ORG_SUFFIX + '))', 'g');
  for (const m of s.matchAll(cjk)) {
    const v = trimParticles(cleanCjkOrg(m[1]));
    if (v !== '') push(v, 'cjk-org');
  }
  for (const m of s.matchAll(/(?:由|来自|叫做|名为|命名为)\s*([\u4e00-\u9fa5A-Za-z0-9_.\-]{2,20})/g)) push(m[1], 'named');
  // 去重：同一字符串只留一条，kind 取**优先级最高**的（quoted > named > cjk-org > latin）；
  // 返回顺序按首次出现，便于人工按产出顺序核对。
  const PRIO = { quoted: 0, named: 1, 'cjk-org': 2, latin: 3 };
  const best = new Map();
  for (const c of out) {
    const cur = best.get(c.s);
    if (!cur || PRIO[c.kind] < PRIO[cur.kind]) best.set(c.s, c);
  }
  return [...best.values()];
}

/**
 * @param {string} text 产出（affair 成文）
 * @param {string} material 输入材料
 * @returns {{count:number, byKind:Object<string,number>, items:Array<{s:string,kind:string}>}}
 */
function properNounReport(text, material) {
  const M = normText(material);
  const Ml = M.toLowerCase();
  const items = [];
  for (const c of properNounCandidates(text)) {
    const n = normText(c.s);
    if (M.includes(n) || Ml.includes(n.toLowerCase())) continue;
    items.push(c);
  }
  const byKind = {};
  for (const it of items) byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  return { count: items.length, byKind, items };
}

export { properNounCandidates, properNounReport, normText, GENERIC_LATIN, GENERIC_CJK_HEADS, CJK_STOP_CHARS, CJK_STOP_WORDS };
