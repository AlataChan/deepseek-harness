---
description: "通过原生桌面传输为固定版本的 Open Artifact 产品库提供应答。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-product-library

[English](README.md) | 中文

## 概述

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

桌面 WebView 的 CSP 只放行 IPC 传输，因此固定版本客户端无法请求它的同源路由。`scripts/desktop-plugin-adapters/open-artifact.mjs` 中的构建期适配器把每个路由作为一个具名操作，经 `__DSH_TRANSPORT__` 发送。经 Typert 线路编解码时，生成的 `z.object` 会在进入 `resolveProductLibraryRoute` 之前剥离未声明的对象键；随后 `resolveProductLibraryRoute` 校验操作名，拒绝跨操作字段、格式错误的键与超过解码字节上限的缩略图，在永不连接的进程内源上构造固定路由路径，并通过 `ctx.connection.createSharedFetchHandler('/api')` 分派；直接调用 `resolveProductLibraryRoute` 也会拒绝未知键。只有 `dsh-open-artifact` 注册过的路由能应答；路由缺失时报告 `productLibrary/unavailable`。当 `open` 请求 `viewer: 'browser'` 时，Host 先校验 Open Artifact 自身返回的 URL 严格指向无凭据的 `http://127.0.0.1:<port>/a/<id>`，再在不经过 shell 的情况下交由系统浏览器打开。客户端取消与 `timeoutMs` 截止时间既通过 `Request.signal` 向下传递，也在等待响应头、读取或释放响应体以及本地查看器移交阶段独立生效：即使固定路由忽略 `Request.signal`，调用仍会以 `productLibrary/timeout` 或客户端取消终止。超时或取消后迟到的路由应答会被丢弃，不会再打开查看器或返回成功。写操作永不自动重试，超时或取消也不代表上游守护进程回滚了截止前已接受的变更。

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
