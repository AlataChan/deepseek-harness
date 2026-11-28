---
description: "macOS arm64 桌面网页操作 overlay：按平台门控的 preset 注册、按需首次依赖准备 Remote、首页与输入框入口、任务模板与工具卡片。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-browser

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-desktop-browser` 将只读的 [`browser-operation`](../browser-operation/README.zh.md) 能力接入 Octopus_DSH 桌面集成层，而不修改 `dsh-desktop-app`、`apps/desktop` 或默认 `standard` 助手。仅当宿主为 `darwin-arm64` 时，Host 服务才暴露 `desktopBrowser` Typert Remote 命名空间、按需挂载无启动自动下载的 `browserOperation` 服务，并从 `preset.cordis.yml` 注册可选 preset `browser-operation`。在不支持的平台（`win32`、`linux`、`darwin-x64`）上，该 preset 与准备下载路径保持禁用，并诚实返回 `unsupported` 状态。

## 目录

- [架构与平台门控](#architecture-and-platform-gating)
- [客户端入口与任务模板](#client-entry-points-and-templates)
- [配置](#config)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

-----

<a id="architecture-and-platform-gating"></a>
## 架构与平台门控

此包通过 `dsh.bundle.patch`（`cordis.patch.yml`）和 `dsh.client` 分别组成 Host 和 Client。macOS arm64 DMG 随附固定版本的 `agent-browser` CLI 压缩文件，并使用本机已安装的 Chrome 或 Edge。用户首次主动准备时，系统从安装包解压并校验组件，无需联网下载。源码和 Web 安装可通过 HTTPS 获取固定版本。browser-operation 运行时负责 SHA-256 校验、原子安装、取消和重试。

<a id="client-entry-points-and-templates"></a>
## 客户端入口与任务模板

客户端同时向 `conversation.hero.capabilities.item` 和 `conversation.input.left` 贡献本地化 **网页操作** 入口，方便用户在空白首页与已开启的活动会话中直接打开面板。从可变的空白默认会话发起任务时会保留自定义模型选择并切换至 `browser-operation`；从已开始会话或受限 preset（`minimal`、`ptc`、`data-agent`）发起时会在同一工作区创建新的 `browser-operation` 会话，不改动受限 preset 的工具列表。内置「公开信息收集」（优先 `web_search` / `web_fetch`，仅在动态渲染时按需使用隔离浏览器）与「准备申报草稿 (本地)」（严格停留在工作区本地文件，禁止点击、登录、上传或在线填表提交）两套模板。键控 `tool.call.toolview` 卡片直接依据原始 `browser_*` 工具结果与鉴权截图附件渲染，并在 `NEED_SETUP` 时提供行内准备与重试操作。

<a id="config"></a>
## 配置

```yaml
- id: desktop-browser
  name: '@deepseek-ai/dsh-experimental-desktop-browser'
  config:
    enabled: true
    platformOverride: ''
    browserOperation: {}
```

`platformOverride` 默认空字符串（使用真实 `process.platform` 与 `process.arch`），或填写 `<platform>-<arch>` 用于平台门控测试；`browserOperation` 将经过校验的配置透传到底层 `@deepseek-ai/dsh-experimental-browser-operation` 运行器。

<a id="model-experience"></a>

## 模型体验

### 模板请求与浏览器工具

#### 模型看到什么

模板把用户填写的条件写入会话请求。`browser-operation` 预设提供浏览器工具与指引，桌面依赖准备状态显示在面板中。

#### Token 影响

模板把用户输入和任务规则加入首条请求。桌面面板不会增加工具结构。

#### KV Cache 影响

准备进度不会更新模型请求或改变同一预设中的工具定义。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 本阶段仅验证具备本机 Google Chrome 或 Microsoft Edge 的 macOS `arm64` 环境；Windows、Linux 与 `darwin-x64` 被查询时均诚实返回未开放状态。
- 镜像切换界面与独立浏览器压缩包下载延后至后续阶段提供。

<a id="dev-note"></a>

### 开发备注

<details>
<summary>维护者备注</summary>

macOS 安装包检查使用全新的运行目录，并在禁止网络下载的条件下验证组件安装。

</details>
