---
description: "受约束、按需准备且会话隔离的浏览器操作 Host 服务、提供方与类型化工具消费者。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-browser-operation

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-browser-operation` 提供仅 Host 运行的 `browserOperation` 服务、独占的 `browserUse` 提供方（`browser-operation`）、六个受约束的只读 `browser_*` 工具（`./tools`）、服务器 bundle 子路径（`./server`）以及可选的 `browser-operation` 智能体预设（`preset.cordis.yml`）。插件只在用户主动准备时获取 `agent-browser 0.43.0`。该插件在 macOS Apple Silicon（`darwin-arm64`）上按需启用，每次执行前校验固定 `agent-browser 0.43.0` 可执行文件的 SHA-256 摘要，为每个活跃 Agent 会话分配独立的临时 socket 与配置目录，并保持既有预设（`standard`、`minimal`、`ptc`、`cordis`）不变。

## 目录

- [使用方式](#use-this-package)
- [配置](#configuration)
- [运行环境归属](#runtime-ownership)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>

## 使用

通过插件命令将此可选 bundle 加入 Web 配置（由 `dsh-web-app` 提供共享 `browserUse` 注册表），或在评估时通过 `--patch` 挂载：

```text
dsh plugin --profile web add @deepseek-ai/dsh-experimental-browser-operation
dsh plugin --profile web remove @deepseek-ai/dsh-experimental-browser-operation
```

启用该 bundle 后，新建对话可选择 **网页浏览 (只读)**（`browser-operation`）预设，在保留 `tool-web` 与标准工具的同时获得六个受约束的 `browser_*` 工具。既有 `standard`、`minimal`、`ptc` 及其他受限预设不会收到任何浏览器工具。

### 运维准备与执行前校验

插件加载不会下载 `agent-browser` 或启动 Chromium。在首次浏览器工具调用成功前，运维人员通过以下两种方式之一准备固定的 `agent-browser 0.43.0` 程序：

1. 在 Host 运维脚本或安装流程中调用 `ctx.browserOperation.install()`，从桌面安装包解压固定版本的组件，或从 `dependency-lock.json` 固定的地址下载 `agent-browser-darwin-arm64`，校验精确字节数（`17755040`）和 SHA-256（`05338a8eeddf0b3f9ebf0c87a6c21aedc10685608c68618e1a8483c43eae9c3f`），核对 `agent-browser --version`，并原子写入 `<runtimeRoot>/releases/<lockId>/installation-record.json`。
2. 或在 profile 补丁中配置经管理员核验的绝对路径 `binaryPath`（须与 `expectedBinarySha256` 或 `dependency-lock.json` 摘要一致）。插件禁止从环境 `PATH` 查找程序，避免未固定的全局 `agent-browser` 覆盖受检版本。

缺少程序时工具返回 `NEED_SETUP`，文件被篡改或校验失败时返回 `CHECKSUM_MISMATCH`，均不会中断普通对话；在同一活跃会话内完成准备后可直接重试生效，无需重启 Host。在 `darwin-arm64` 上，`executablePath` 默认按顺序查找系统安装的 Google Chrome 或 Microsoft Edge，并始终搭配独立临时 `--profile` 目录启动，绝不读取或改动个人 Chrome 用户目录。

<a id="configuration"></a>

## 配置

Cordis 的 `browser-operation` 行通过 `Config` 校验，并在启动时通过 `resolveConfig` 一次性解析默认值：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 开关提供方注册与服务可用性 |
| `runtimeRoot` | `<DSH_HOME>/runtimes/browser-operation` | 存放固定版本、socket 与隔离配置的私有根目录（`0o700`） |
| `binaryPath` | 未设置 | 可选的管理员绝对路径覆盖（指向固定 `agent-browser`） |
| `expectedBinarySha256` | 锁文件固定摘要 | 每次执行前必检的 64 位十六进制 SHA-256 摘要 |
| `downloadUrl` | 锁文件 GitHub 发布地址 | 可选 `https://`（或回环 `http://`）下载源覆盖，仍强制校验 `expectedBinarySha256` |
| `bundledArtifactPath` | 未设置 | 固定版本 CLI 的本地 gzip 文件绝对路径 |
| `executablePath` | `darwin-arm64` 系统 Chrome 或 Edge | 可选合格 Chromium 可执行文件的绝对路径 |
| `headless` | `true` | 无头模式运行 Chromium（为 `false` 时传 `--headed`） |
| `actionTimeoutMs` | `25000` | 单次 CLI 动作超时毫秒数（`500..120000`） |
| `shutdownGraceMs` | `2500` | 清理进程时 `SIGTERM` 后等待升级 `SIGKILL` 的毫秒数（`200..15000`） |
| `maxOutputChars` | `24000` | 快照、标签列表和读取正文的最大 UTF-8 字符数（`512..120000`） |
| `maxConcurrentSessions` | `4` | 当前 Host 允许并发运行的浏览器会话上限（`1..16`） |
| `blockActiveWrites` | `true` | 打开页面后尽力拦截 `xhr,fetch,ping,websocket` 请求 |
| `installTimeoutMs` | `120000` | 下载安装超时毫秒数（`1000..600000`） |

若已有其他提供方占用 `ctx.browserUse`，本插件保留现有提供方，将自身标记为 `available = false`，并在工具调用时返回 `PROVIDER_CONFLICT`，不阻断 Host 启动或普通对话。

<a id="runtime-ownership"></a>

## 运行环境归属

每个活跃 `Agent` 分配独立的 `BrowserOperationSessionKey`、短路径私有 socket 目录（小于 96 字节以满足 macOS `sun_path` 上限）及专用临时 `--user-data-dir` 目录。同一会话内的动作、取消或超时清理、显式 `browser_close` 与 Host 关闭全部在会话队列中严格串行，确保排队中的后续操作绝不会在前序操作完成子进程退出、守护进程及 Chrome 清理和目录回收之前提前启动。

所有候选守护进程和 Chromium PID 在发送信号前都必须通过 `LC_ALL=C ps -ww -axo pid=,ppid=,pgid=,stat=,lstart=,command=` 校验精确的空格分隔 `--user-data-dir=<profileDir>`、`binaryPath` 参数与启动时间戳（`lstart`）；启动时间与可执行文件名均匹配的内核退出期进程（`Z` / `<defunct>` / XNU `(<p_comm>)`）视作已终止。失效或复用的 PID 会被拒绝而不发送任何信号。若校验或终止后仍有残留进程，则保留 `cleanupRetained = true` 与现场目录，后续该会话的操作将直接以 `OWNERSHIP_ERROR` 失败，绝不静默重建浏览器。

<a id="model-experience"></a>

## 模型体验

### 受约束的只读浏览器工具

#### 模型可见内容

符合条件的预设会话暴露六个固定参数工具（`browser_navigate`、`browser_snapshot`、`browser_link_url`、`browser_tabs`、`browser_read`、`browser_close`）和紧凑提示词段落（`BROWSER_OPERATION_GUIDANCE`）。静态公开页面优先使用 `web_search` 与 `web_fetch`；仅在需要 JS 渲染的公开页面时使用 `browser_*`，通过 `browser_link_url` 提取 `http:`/`https:` 链接后再用 `browser_navigate` 打开，而不执行点击。`browser_read` 支持 `mode="text"`（默认）和 `mode="screenshot"`（在支持图像的模型路由上通过 `ctx.attachments` 保存已校验 PNG 附件，不接受模型传入的任意文件路径）。

#### Token 消耗

六个工具的结构与引导文本在会话创建时固定，不会按回合动态发现或注入 MCP 工具结构。文本快照与页面正文受 `maxOutputChars` 限制并遵循会话溢写策略；持久化 UI 元数据不占用模型文本。

#### KV Cache 影响

在 `browser-operation` 预设下，工具定义与引导文本在各轮之间保持稳定，包括同一活跃会话中依赖从 `NEED_SETUP` 完成安装并恢复可用的场景。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **平台验证范围：** B1 仅在 macOS Apple Silicon（`darwin-arm64`）配合 `agent-browser 0.43.0` 与本机 Google Chrome 或 Microsoft Edge 完成验证。Windows、Linux、国内镜像地址以及备用私有 Chromium 压缩包均尚未验证。
- **macOS 进程身份精度：** macOS 的 `ps` `lstart` 仅提供秒级分辨率，因此校验预留 2 秒截断容差，无法区分同一秒内被操作系统复用且命令完全相同的 PID。macOS 也缺少 Linux `pidfd`/cgroup 等待原语，因此清理阶段通过轮询 `ps` 确认脱离进程组的后代进程退出。
- **不包含通用点击、在线填表或零副作用保证：** 本阶段排除 `browser_click`、表单填写与提交、文件上传、任意 `eval` 及个人浏览器配置。HTTP(S) `GET` 导航仍可能触发服务端状态变化，`blockActiveWrites` 路由拦截仅作尽力防护（不能拦截 `POST` 表单提交或 `target="_blank"` 弹窗）。
- **不支持冷恢复还原页面与桌面 UI：** 重启后恢复会话不还原浏览器标签页或 DOM 状态。桌面端能力入口、任务模板与结果卡片属于 B2 范围。

<a id="dev-note"></a>

### 开发备注

<details>
<summary>维护者上下文 — 点击展开</summary>

`preset.cordis.yml` 镜像了 `standard.patch.yml` 的子插件列表并附加 `browser-operation-tools`，由 `tests/provider-and-presets.spec.ts` 中的同步测试守护。本机 macOS 与已构建 Host 的实测验证位于 `tests/real-macos-lifecycle.qual.ts`，需显式执行 `pnpm run build:lib:host && DSH_BROWSER_OP_BIN=/path/to/agent-browser-darwin-arm64 pnpm --filter @deepseek-ai/dsh-experimental-browser-operation run qualify:macos`。

</details>
