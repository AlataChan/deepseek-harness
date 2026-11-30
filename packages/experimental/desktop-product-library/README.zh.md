---
description: "通过原生桌面传输为固定版本的 Open Artifact 产品库提供应答。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-desktop-product-library

[English](README.md) | 中文

## 摘要

`productLibrary` Remote 让原生桌面 WebView 能使用固定版本 `dsh-open-artifact` 的产品库。它把具名操作映射到该 bundle 自己的 Host 路由，并在进程内应答。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

桌面 profile 播种器固定安装这个仅 Host 的 bundle。它只在桌面 companion 组合（`desktopStartup`）中激活，在用户启用 `dsh-open-artifact` 之前不起作用；启用后 `productLibrary/request` 应答 `list`、`updates`、`changelog`、`open`、`preview`、`update`、`delete`、`restore`、`thumbnail` 与 `saveThumbnail`。`maxResponseBytes`、`maxThumbnailBytes` 与 `timeoutMs` 限定每次调用。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>维护者细节 — 点击展开</summary>

桌面 WebView 的 CSP 只放行 IPC 传输，因此固定版本客户端无法请求它的同源路由。`scripts/desktop-plugin-adapters/open-artifact.mjs` 中的构建期适配器把每个路由作为一个具名操作，经 `__DSH_TRANSPORT__` 发送。本包在线路边界校验操作及其字段，在永不连接的进程内源上构造固定路由路径，并通过 `ctx.connection.createSharedFetchHandler('/api')` 分派。只有 `dsh-open-artifact` 注册过的路由能应答；路由缺失时报告 `productLibrary/unavailable`。当 `open` 请求 `viewer: 'browser'` 时，Host 先校验 Open Artifact 自身返回的 URL 严格指向无凭据的 `http://127.0.0.1:<port>/a/<id>`，再在不经过 shell 的情况下交由系统浏览器打开。未知操作、多余字段、非回环查看器 URL 与格式错误的键都会被拒绝，客户端取消与截止时间会中止路由请求。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

[桌面 profile 插件适配器](../../../scripts/desktop-plugin-adapters/open-artifact.mjs)

-----

<a id="model-experience"></a>
## 模型体验

无，产品库调用来自桌面界面，从不进入模型请求。

#### KV Cache 影响

无影响。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 库变更事件、智能体 `host.open` 请求与 shell 命令没有具名操作；在原生 WebView 中面板按需刷新，不跟随这些流。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节 — 点击展开</summary>

无。

</details>
