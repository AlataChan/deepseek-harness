---
description: "钉钉 Stream 私聊与可选群聊接入、持久接收确认、有界回复与独立认证主动投递。"
kind: "package-library"
---

# @deepseek-ai/dsh-experimental-im-dingtalk

[English](README.md) | 中文

## 概述

接收已认证的钉钉机器人私聊消息与可选 `@bot` 群消息，在持久接收后确认，通过该消息的会话 Webhook 即时回复，并支持独立认证的主动 OpenAPI 投递。传输层在准入前拒绝不受支持的身份、按要求未 `@bot` 的群消息以及不受支持的消息格式。本库由实验 IM 入口组合使用，本身不启动应用。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

### 使用时机

在显式配置的 IM 入口 profile 中使用本传输层。接收器必须在确认接收前持久写入消息；存储异常时不发送 SDK Socket 确认。SDK 忽略回调返回的确认值，因此传输层只在持久接收或明确拒绝后显式调用 `socketCallBackResponse`。

### 入口

管理员可在 Octopus 桌面端为已启用云端入口的 Linux 试点服务器配置钉钉 Stream。除既有单操作者绑定外，入口与飞书共用同一服务，支持组织口令挑战绑定的私聊成员与可选绑定群路由（`allowGroupChat` 和 `requireBotMentionInGroup`），入群不会隐式扩大权限。即时回复使用未过期的会话 Webhook，主动 OpenAPI 投递必须单独显式启用与验收（`proactiveDeliveryEnabled` 与 `robotCode`）。原生代理独立写入钉钉环境文件，确认 Stream 连通后返回成功。操作步骤见[桌面 IM](../desktop-im/README.zh.md#use-this-package)。

[模块导出](src/index.ts)提供 `DingTalkTransport`、`DingTalkProactiveClient`、配置 schema、规范化器和会话 Webhook 出站客户端。`start()` 检查 SDK 已连接标志；SDK 连接 Promise 成功本身不代表就绪。`close()` 停止准入，并在配置期限内等待自有操作完成。

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

[规范化器](src/dingtalk-normalizer.ts)将配置的应用和组织绑定到发送者与会话，并对群消息强制校验 `allowGroupChat`（默认 `false`）和 `requireBotMentionInGroup`（默认 `true`）。稳定消息 ID 用于投递去重，Socket 消息 ID 用于确认关联。私有入口数据库保存官方 HTTPS 回复能力及过期时间，两者均不转发到租户 Session。[会话 Webhook 出站客户端](src/dingtalk-outbound.ts)要求平台显式返回成功字段，拒绝重定向和外部来源，将不确定网络结果标记为 unknown，且被接受的 Webhook 回复没有平台消息 ID。独立的[主动 OpenAPI 客户端](src/dingtalk-outbound.ts)向 `api.dingtalk.com` 获取 OAuth2 令牌并发送 `oToMessages/batchSend` 或 `groupMessages/send`，返回 `platform_accepted`（`processQueryKey`），与接收人已读签收严格区分。

</details>

<a id="model-experience"></a>
## 模型体验

### 规范化私聊文本

#### 模型看到的内容

本库不构造模型请求。消费本库的入口决定是否将规范化 `text` 作为已认证人类提示准入。传输凭据和会话 Webhook URL 不进入模型上下文。

#### Token 影响

准入的消息文本贡献普通用户提示词 Token；传输元数据不贡献 Token。

#### KV 缓存影响

传输层不修改模型请求前缀；消费本库的运行时负责上下文组装。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

- **验收范围**——本地源码和可丢弃 Linux 安装产物检查已通过独立评审；真实平台投递、生产部署、物理两主机 SSH 和 CI 执行仍为单独未运行门禁。见[扩展验收记录](../../../.plans/feature-expansion-2026-10-24/expansion-completion.md)。

- 支持私聊与显式开启的绑定群文本消息（`allowGroupChat: true`）；附件保持 `pending_qualification` 并在验收前拒绝。
- 即时回复要求未过期的官方会话 Webhook 能力，主动投递需单独认证并仅上报 `platform_accepted` 而非接收人签收；不确定或已发出的发送绝不自动重放。
- 钉钉审批卡片保持 `desktop_fallback_only`；敏感审批通过桌面代理完成或失败关闭。
- 本地 SDK 和回环 HTTP 测试不代表真实应用授权或投递已验证；必须单独验证指定测试应用和操作者。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护工作背景——点击展开</summary>

无。

</details>
