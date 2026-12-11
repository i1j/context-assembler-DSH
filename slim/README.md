# context-assembler-dsh-slim 0.4.1（SLIM）

`context-assembler-dsh-slim`（简称 SLIM；插件 id 仍为 `ca-op-slim`）是 Context Assembler 的**精简端侧包**：只保留「按操作（op）块对工具输入/输出做确定性摘要，并在操作块闭合后折叠冗余工具往返」这一层（L1）。

- **零本地 4B**：默认 `summaryMode: 'deterministic'`，摘要由纯代码生成，不调用 Ollama / embedding / 任何 HTTP 端点。
- **零外部依赖**：运行期只依赖 `@deepseek-ai/schemastery`、`zod` 和宿主提供的 DSH 会话投影服务；无原生模块。
- **bundle 化**：`package.json` 的 `dsh.bundle.patch` 指向本目录的 `cordis.patch.yml`，安装后按该 patch 插入插件行。

本包位于 [context-assembler-DSH](https://github.com/i1j/context-assembler-DSH) 仓库的 `slim/` 子目录，版本线独立于仓库根的 `context-assembler-dsh`（0.99.x）。`0.4.1` 已在 npm 公开发布（2026-12-11），并同时推到仓库 `main` 与 `slim-v0.4.1`，附注 tag 为 `context-assembler-dsh-slim-0.4.1`。

> **0.4.0 已废弃（deprecated）**：该版本漏发了 `lib/reality-gates.js` 与 `lib/reality-metrics.js`，且 `object-axis.js` / `reality-refine.js` / `reality-refine-run.js` 里写着越界的 `../../lib/*.js` 相对导入，装进 profile 后插件加载即 `ERR_MODULE_NOT_FOUND`。请直接用 `0.4.1`。

## 安装

### npm

```sh
npm install context-assembler-dsh-slim
```

然后在 DSH 的插件安装入口安装 `context-assembler-dsh-slim`。安装器读取包内的 `dsh.bundle.patch`，把 `cordis.patch.yml` 里的插件行（`id: ca-op-slim`）插入 profile。

> 已发布：`context-assembler-dsh-slim@0.4.1`（2026-12-11，public）。npm 页面 https://www.npmjs.com/package/context-assembler-dsh-slim

### GitHub 子目录（已验证，2026-12-10）

仓库是 `https://github.com/i1j/context-assembler-DSH.git`，`slim/` 是子目录，用 pnpm 的 `path:` 片段安装：

```sh
pnpm add "git+https://github.com/i1j/context-assembler-DSH.git#path:/slim"
```

实测（pnpm 11.28.5，Windows）：解析到仓库提交 + `path=/slim`，落地 `node_modules/context-assembler-dsh-slim`，含 64 个 `lib/*.js`、`cordis.patch.yml`、`dsh.bundle.patch`，版本 0.4.1。

锁到已发布 tag：

```sh
pnpm add "git+https://github.com/i1j/context-assembler-DSH.git#context-assembler-dsh-slim-0.4.1&path:/slim"
```

实测同样解析到该 tag 指向的提交（`path: /slim`，版本 0.4.1）。

> 直接 `pnpm add github:i1j/context-assembler-DSH` 只会装仓库根包 `context-assembler-dsh`，不会装 `slim/`。
> 在该方式下 peerDependencies 由宿主提供；在空目录里试装时 pnpm 会自动补 peer（实测补了 18 个包），
> DSH profile 默认 `autoInstallPeers: false`，不受影响。

### 本地开发挂载

把本目录放入 profile 能解析的 `node_modules/context-assembler-dsh-slim`，或在开发 profile 的 patch 中直接写 `lib/index.js` 的路径。该方式只用于开发调试，不是发布安装路径。

## 配置

`cordis.patch.yml` 只启用确定性 L1，显式写入以下 7 个键：

| 键 | 值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关 |
| `summaryEnabled` | `true` | 生成操作块摘要 |
| `summaryMode` | `'deterministic'` | 纯代码摘要；`'llm'` 才会走本地 4B |
| `foldEnabled` | `true` | 允许用摘要折叠已闭合操作块 |
| `foldDryRun` | `false` | 真实写入 surface replace（`true` 只演练） |
| `foldWatermarkTokens` | `8192` | 未折叠原文超过该水位才折叠；端侧取低值以便触发 |
| `foldOnlyPastTurns` | `true` | 默认只折叠当前轮之前的块 |

**未写入**任何 L2 / OV / reality / 网络键。这些功能在包内的默认值均为关闭：

- `l2Enabled` / `l2DryRun` 默认 `false` / `true`；
- `realityStartupEnabled`、`realityTopicSwitchEnabled` 默认 `false`；
- `ovTurnSyncEnabled`、`knowledgeInjectEnabled`、`knowledgeShadowEnabled` 默认 `false`；
- 不设置 `summaryUrl`、`summaryApi`、`realityEmbedUrl`、`ovEndpoint` 等端点。

因此默认配置下不会产生任何网络请求，也不会调用本地 4B。

## 端侧限制

- **无本地 4B**：端侧没有 11435/11450 端点，必须保持 `summaryMode: 'deterministic'`。改成 `'llm'` 会尝试本地 HTTP，失败后虽有确定性兜底，但会引入无意义的超时与日志。
- **`node:sqlite` 可选，且 fail-open**：`lib/sqlite-runtime.js` 惰性探测 `node:sqlite`；宿主没有该模块时返回 `null`，落库/账本/数据库相关功能自动停用（warn 一次），**L1 摘要与折叠继续工作**，不会因模块加载失败导致插件 fiber 起不来。
- **有损折叠**：折叠后用摘要消息替换被遮蔽的工具往返；surface 记录保留来源事件序号。需要原文时按会话日志回取。
- **无原生模块**：适用于 `jitless` 宿主；运行期只依赖纯 JS 包。

## 回退

1. 从 profile 的 patch 中删除 `id: ca-op-slim` 的 insert 行（或卸载 `context-assembler-dsh-slim` 包）。
2. 重启 DSH；插件不再加载，后续会话不再产生新的折叠。
3. 若曾显式开启 `operationSummaryPersistEnabled` / `turnDbPath` / reality 等落库键，另行删除对应 `ca_topics.db`；默认配置不写外部数据库。
4. 仓库级回退：删除 `slim/`，撤销根 `README.md` 与 `CHANGELOG.md` 的对应条目；或 `git reset --hard origin/main`（远端未受影响）。

## 来源

- 由 `ca-op-slim` 0.3.x（62 个 `lib/*.js`）迁移而来；版本线（0.4.x）独立于仓库根包 `context-assembler-dsh`（0.99.x）。
- 上游需求与决策记录在维护者内部工作区，不在本仓库内。
