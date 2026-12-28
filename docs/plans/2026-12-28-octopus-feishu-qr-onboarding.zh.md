# Octopus 简单计划 B：飞书纯扫码一键建机器人并直连（B1 与 B2 分阶段方案）

[English](2026-12-28-octopus-feishu-qr-onboarding.md) | 中文

## 概述

**第一轮评审修订版：B1 阶段已可直接开发；B2 阶段在计划 A 的 A2 阶段后接入。** 目前 [desktop-im](../../packages/experimental/desktop-im/README.zh.md) 的本地飞书接入要求用户自行前往飞书开发者后台建应用、配权限与长连接、发版、填 `App ID` 与 `App Secret`，并在私聊发送 120 位配对码。本方案不手写 RFC 8628 HTTP 客户端，而是直接调用已安装的 `@larksuiteoapi/node-sdk`（`1.76.0`）内置导出的 `registerApp` 接口，将默认飞书接入简化为**手机飞书扫一次码**。

鉴于 [controller.ts](../../packages/experimental/desktop-im/src/controller.ts) 目前按渠道仅保存单个 `feishu.json`，且 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 注册了固定的 `sqlite:desktop-im:feishu` 存储后端并以当前本机桌面用户权限服务单个私聊，本计划拆分为**B1 阶段**（单机器人、仅限扫码拥有者私聊、立即可开发）与**B2 阶段**（多机器人按 AI（人工智能）员工一对一绑定、富交互卡片增强与受限同事／群聊访问，在[升级计划 A 的 A2 阶段](2026-12-28-octopus-skydive-assist-and-orca-employees.zh.md)完成后推进）。前端引入极轻量的纯 ESM 内联 SVG 二维码编码库（`uqr`，解压 `< 15 KB`，总 JS 增量 `< 50 KB`），保持外部二进制增量为 `0` 字节且无需云端中转服务器。

## B1 阶段：基于 `lark.registerApp` 的单机器人、仅拥有者私聊直连

```text
[Settings -> IM Access: Pick workspace & model -> Click "Show Feishu QR"]
        |  1. lark.registerApp({ appPreset, addons (p2p only), createOnly: true, signal })
        |     -> onQRCodeReady({ url, expireIn }) rendered via inline SVG (uqr)
        v
[Scan in Feishu Mobile App]  --->  RegisterAppResult { client_id, client_secret, user_info }
        |  2. Persist feishu-pending.json + pendingSecretRef BEFORE probe/welcome
        |     (existing active feishu.json stays untouched until activation succeeds)
        v
[Probe /open-apis/bot/v3/info & Check Granted Scopes -> Send Welcome Message to open_id]
        |  3. Welcome resolves chat_id (or owner-only p2p first DM / retry if pending_admin)
        v
[Atomically promote feishu-pending.json -> feishu.json & Start Local WSClient]
```

1. **直接复用已安装 `@larksuiteoapi/node-sdk`（`1.76.0`）的 `lark.registerApp`。** 不再自研 `feishu-qr-register.ts` 注册客户端，而是在 [desktop-im](../../packages/experimental/desktop-im/README.zh.md)／[im-feishu](../../packages/experimental/im-feishu/README.zh.md) 中直接封装 `lark.registerApp({ appPreset, addons, createOnly: true, signal, onQRCodeReady, onStatusChange })`，复用 SDK 内置的二维码链接构造、`polling`／`slow_down`／`domain_switched` 轮询、`AbortSignal` 取消及 `addons` 编码能力。B1 阶段仅申请拥有者私聊所需的最小权限与事件（`im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:message:update`、`im:resource`、`im.message.receive_v1` 与 `card.action.trigger`），不申请 `im:message.group_msg` 或群聊事件。
2. **扫码返回后立刻持久化待激活凭证，绝不覆盖现有可用连接。** 由于每次扫码确认都会在飞书创建一个真实应用，在 `registerApp` 返回 `{ client_id, client_secret, user_info }` 的瞬间——早于接口探测或发送欢迎消息之前——立即落盘 `feishu-pending.json` 并在 [credentials](../../packages/credentials/credentials/README.zh.md) 中写入独立的 `pendingSecretRef`。在待激活连接验证通过前，既有正在运行的 `feishu.json` 及其密钥保持原样不受影响。同时不依赖 `RegisterAppResult` 上不存在的 `user_info.name` 或 `tenant_name` 字段（SDK 实际只返回 `user_info?.open_id` 与 `user_info?.tenant_brand`），改由 `/open-apis/bot/v3/info` 读取 `botName` 与机器人启用状态。
3. **核验实际授予权限、解析 `chat_id` 并支持免重扫重试。** 由于飞书平台在未开通对应能力时会静默忽略 `addons` 中申请的权限，扫码完成后立即核验机器人状态与实际授予权限。若欢迎消息（`POST /open-apis/im/v1/messages?receive_id_type=open_id`）因管理员审批中（`pending_admin`）、机器人未启用、权限缺失或网络波动失败，保留 `feishu-pending.json` 并在界面提供**重试激活**、**补充授权**（调用不带 `createOnly` 的 `lark.registerApp({ appId: client_id, addons })`）与后台审批链接，避免每次失败都遗留重复的孤立应用。若租户策略未返回 `user_info.open_id` 或需通过首条入站消息解析 `chat_id`，仅受理来自 `ownerOpenId` 的一对一私聊（`chatType === 'p2p'`；未返回 `ownerOpenId` 时对该 `client_id` 回退至单次私聊配对码）。仅在激活成功后才将 `feishu-pending.json` 原子切换为 `feishu.json` 并清理旧 `secretRef`。
4. **严格守住仅拥有者私聊边界与既有 B1 交互范围。** B1 阶段复用 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 现有的单通道 `feishu.json`、`sqlite:desktop-im:feishu` 后端、本地 `WSClient`、文本回复与既有 `OwnedCardChannel` 交互审批卡片，在进入 `IngressService` 前拒绝一切群消息与非拥有者 `senderId`。在 [ImSettings.tsx](../../packages/experimental/desktop-im/src/client/ImSettings.tsx) 中通过 `uqr` 本地渲染内联 SVG 二维码（附**在浏览器打开**备用链接），同时将手动填写 `App ID`／`App Secret` 加 120 位配对码（含国际版 Lark）与 Linux 机构服务器配置完整收起至高级折叠区，确保 [verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 原样通过。

## B2 阶段：多机器人按员工绑定、富卡片增强与受限同事访问

B2 阶段仅在[升级计划 A 的 A2 阶段](2026-12-28-octopus-skydive-assist-and-orca-employees.zh.md)完成增量员工设置表与后台模型锁定之后启动。

| B2 阶段能力 | 归属文件 | 约定与安全边界 |
| --- | --- | --- |
| 多机器人存储与运行时分片 | [controller.ts](../../packages/experimental/desktop-im/src/controller.ts)、[schema.ts](../../packages/experimental/desktop-im/src/schema.ts)、[desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) | 将单一 `feishu.json` 扩展为按连接 ID 隔离的记录（`feishu-<connectionId>.json`，自动兼容迁移既有 `feishu.json`），并为每个连接分配独立的 SQLite 投递文件与 Cordis 存储后端名（`sqlite:desktop-im:feishu:<connectionId>`），支持多名员工机器人并行在线且互不冲突。 |
| AI 员工一对一绑定 | [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) | 将 `profileId` 注入 `createTenantAgentSessionProvider`，使每个飞书机器人自动加载对应员工的 `responsibility`、`instructions`、`memory` 与后台锁定的 `defaultModel`（`executionOrigin: 'background'`）；在员工详情页增加预填员工姓名的**连接飞书**扫码入口。 |
| 受限同事与群聊访问（`whoCanAsk`） | [desktop-im](../../packages/experimental/desktop-im/README.zh.md)、[assistant-registry](../../packages/experimental/assistant-registry/README.zh.md) | 同事与群聊提问默认关闭且需显式开启。任何非本机拥有者主体（`actsFor.kind !== 'owner'`）必须运行在独立的受限 `CapabilityPolicy` 下（`allowTerminal: false`、显式工作区路径白名单、高影响动作仅限拥有者本人审批，且严禁触碰拥有者的 `--as user` `lark-cli` 会话）。 |
| 富飞书交互与可选 `lark-cli` 办公技能 | [im-feishu](../../packages/experimental/im-feishu/README.zh.md)、[desktop-im](../../packages/experimental/desktop-im/README.zh.md) | 补齐 `👀` 收信回应、带**停止**按钮的实时更新进度卡片、超 24 KB 长回复的 `reply.md` 文件上传，以及群聊 `@提及` 话题续聊（`im:message.group_msg`）。提供可选本机 `lark-cli` 检测与 split-flow 扫码用户授权（`lark-cli auth login --domain <domain> --no-wait --json`），严格限定仅拥有者本人轮次（`actsFor.kind === 'owner'`）可调用，DMG 内不捆绑外部二进制。 |

## 实施步骤与验收门禁

- **B1 阶段实施顺序（可立即开工）。** 第一步为 `desktop-im` 引入 `uqr` 并在 [controller.ts](../../packages/experimental/desktop-im/src/controller.ts) 与 [schema.ts](../../packages/experimental/desktop-im/src/schema.ts) 接入 `lark.registerApp`、`/open-apis/bot/v3/info` 校验、权限核对与 `feishu-pending.json` 状态机；第二步通过 Typert 远程接口暴露 `beginFeishuQr`、`getFeishuPending`、`retryFeishuPendingActivation`、`cancelFeishuQr` 与 `discardFeishuPending`；第三步在 [ImSettings.tsx](../../packages/experimental/desktop-im/src/client/ImSettings.tsx) 将**飞书扫码一键接入**提升为默认主入口并收起手动／Lark／Linux 高级折叠区。
- **B1 与 B2 自动化测试。** 通过 mock `lark.registerApp` 与飞书 HTTP／WS 测试桩，覆盖二维码链接回调、`slow_down`／`domain_switched`／`expired_token`／`access_denied`／`abort`、缺失 `user_info.open_id` 回退、缺失权限检测与补充授权、`feishu-pending.json` 失败重试且不破坏既有在线 `feishu.json`、严格仅拥有者私聊过滤，以及 B2 的多机器人 `sqlite:desktop-im:feishu:<connectionId>` 隔离与非拥有者受限策略／`lark-cli` 拒绝，保持逐文件 100% `test:coverage`。
- **安装态与界面门禁。** 运行 `typecheck`、`lint`、`verify-client-ui-i18n`、`verify-client-css-tokens`、`doc-sync`、[verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 与 [verify-desktop-cua-hygiene.mjs](../../scripts/verify-desktop-cua-hygiene.mjs)，确认 JS 增量 `< 50 KB` 且捆绑外部二进制为 `0`。
- **真机扫码端到端与回退。** 在 macOS 上用真实手机飞书完成 B1 扫码测试（`open.feishu.cn`），验证失败重试恢复、秒收欢迎消息、拥有者私聊往返与非拥有者消息拦截。既有手动 `feishu.json` 记录保持完全向后可读，关闭扫码入口即可无损退回原手动配对流程。
