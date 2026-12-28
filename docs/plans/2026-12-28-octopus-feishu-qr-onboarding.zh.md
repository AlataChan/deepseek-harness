# Octopus 简单计划 B：飞书纯扫码一键建机器人并直连（B1 与 B2 分阶段方案）

[English](2026-12-28-octopus-feishu-qr-onboarding.md) | 中文

## 概述

**第二轮评审修订版：确认稿通过即可启动 B1 开发；B2 阶段在计划 A 的 A2 阶段后接入。** 目前 [desktop-im](../../packages/experimental/desktop-im/README.zh.md) 的本地飞书接入要求用户自行打开飞书开发者后台建应用、配权限与长连接、发版、填 `App ID` 与 `App Secret`，再在私聊发送 120 位配对码。本方案不手写 RFC 8628 HTTP 客户端，直接调用已安装 `@larksuiteoapi/node-sdk`（`1.76.0`）导出的 `registerApp` 接口，将默认接入路径简化为**手机飞书扫一次码**。

鉴于 [controller.ts](../../packages/experimental/desktop-im/src/controller.ts) 按渠道保存单个 `feishu.json`，且 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 注册单一 `sqlite:desktop-im:feishu` 存储后端并以当前桌面用户权限服务单个私聊，本计划拆分为**B1 阶段**（单个飞书／Lark 机器人、仅拥有者私聊、确认后可开工）与**B2 阶段**（扩展多员工机器人、富交互卡片与受限同事／群聊访问，在[升级计划 A 的 A2 阶段](2026-12-28-octopus-skydive-assist-and-orca-employees.zh.md)之后落地）。前端采用纯 ESM 内联 SVG 二维码编码库 `uqr`（NPM 解压约 `79 KB`，ESM 模块约 `27 KB`，总 JS 打包增量 `< 50 KB`，外部二进制增量 `0` 字节），无需任何云端中转服务器。

## B1 阶段：基于 `lark.registerApp` 的单机器人、仅拥有者私聊直连

```text
[Settings -> IM Access: Select workspace (0700 preflight) & model -> Click "Show Feishu QR"]
        |  1. Validate 0700 workspace BEFORE QR; poll lark.registerApp OUTSIDE locks
        |     addons: { preset: false, scopes.tenant (p2p), events (im.message.receive_v1), callbacks (card.action.trigger) }
        v
[Scan in Feishu/Lark Mobile App]  --->  RegisterAppResult { client_id, client_secret, user_info }
        |  2. Commit feishu-pending.json + pendingSecretRef inside lock (by attemptId)
        |     (existing active feishu.json stays untouched until activation succeeds)
        v
[1. Probe /bot/v3/info & /application/v6/scopes + Welcome (open_id) -> chat_id + tenant_key]
        |  (fallback: temporary owner-filtered p2p WS listener if chat_id or tenant_key omitted)
        v
[2. Stop old runtime -> 3. Write feishu.json -> 4. Start new (rollback old on error) -> 5. Cleanup pending & old secret]
```

1. **扫码前执行 `0700` 工作区预检，并在锁外运行 `lark.registerApp` 轮询。** 由于 [session-provider.ts](../../packages/experimental/im-feishu/src/session-provider.ts) 强制要求工作目录权限为 `0700`，而 [index.ts](../../packages/experimental/desktop-im/src/index.ts) 仅校验属主且 macOS 默认 `umask 022` 新建目录为 `0755`，必须在调用 `lark.registerApp` **之前**完成完整的 `0700` 权限校验（不满足时给出明确报错或经用户确认执行 `chmod 0700` 修复，避免先建出飞书应用再激活失败）。调用 `lark.registerApp({ appPreset, addons, createOnly: true, signal, onQRCodeReady, onStatusChange })` 时显式传入最小 `addons`：`{ preset: false, scopes: { tenant: ['im:message:send_as_bot', 'im:message.p2p_msg:readonly', 'im:message:update', 'im:resource'] }, events: { items: { tenant: ['im.message.receive_v1'] } }, callbacks: { items: ['card.action.trigger'] } }`（`preset: false` 防止平台默认模板夹带多余权限，`card.action.trigger` 归入 `callbacks.items`）。最长约 10 分钟的轮询必须在 [controller.ts](../../packages/experimental/desktop-im/src/controller.ts) 串行队列与云端所有权锁（`cloud-publish-store.ts`）**之外**执行，确保**保存**与**停用**绝不卡死，仅在完成后携 `attemptId` 进锁提交。已有待激活记录时禁止并发发起第二次新应用扫码，且轮询中途遇网络报错或用户取消时明确提示「若已在手机点击确认，飞书端可能已生成应用」。
2. **待激活记录持久化、飞书／Lark 全链路 `domain` 透传与 `tenantId` 解析。** 鉴于本地 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 目前硬编码 `open.feishu.cn`（本地手动配 Lark 当前并未打通），在 [schema.ts](../../packages/experimental/desktop-im/src/schema.ts) 中为 `feishu-pending.json` 与 `feishu.json` 增加 `domain: 'feishu' | 'lark'`（旧记录默认 `'feishu'`），并将 `lark.Domain.Feishu` 或 `lark.Domain.Lark` 透传至全部探测、出站客户端、配对监听与 `FeishuTransport`／`WSClient`。在 `registerApp` 返回 `{ client_id, client_secret, user_info }` 瞬间，立刻落盘 `feishu-pending.json`（含 `{ attemptId, appId, secretRef, domain, cwd, provider, model, ownerOpenId?, chatId?, tenantId?, welcomeUuid }`）并将密钥写入 [credentials](../../packages/credentials/credentials/README.zh.md) 的独立 `pendingSecretRef`，不触碰既有在线 `feishu.json`。扩展 [feishu-outbound.ts](../../packages/experimental/im-feishu/src/feishu-outbound.ts) 支持 `receiveIdType: 'open_id' | 'chat_id'`，并从 `POST /open-apis/im/v1/messages` 响应解析 `{ messageId, chatId?, tenantKey? }`（`data.chat_id` 与 `data.sender?.tenant_key`）。由 `/open-apis/bot/v3/info` 读取 `botName` 与启用状态（不依赖 `RegisterAppResult` 上不存在的 `user_info.name`／`tenant_name`），并调用 `GET /open-apis/application/v6/scopes` 核验实际授予权限。因欢迎消息响应中 `chat_id` 与 `sender.tenant_key` 为可选字段，任一缺失（或 `ownerOpenId` 缺失）时保持 `feishu-pending.json` 并启动临时拥有者过滤 `WSClient`，**仅受理** `ownerOpenId` 的一对一私聊（`chatType === 'p2p'`；缺 `ownerOpenId` 时对该 `appId` 回退单次配对码）以补齐精确 `chatId` 与 `header.tenant_key`（`tenantId`）。通过 `lark.registerApp({ appId, addons })` 补充授权时，强制校验返回 `result.client_id === appId` 并保存可能轮换的新密钥。
3. **确定性 5 步切换顺序与防误删密钥崩溃恢复。** 由于新旧运行时共用 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 中的 `sqlite:desktop-im:feishu` 后端名，在控制器串行队列内严格按 5 步推进：① 探测 `/open-apis/bot/v3/info`、调用 `GET /open-apis/application/v6/scopes` 并补齐 `chatId` + `tenantId`；② 停止既有在线运行时以释放 `sqlite:desktop-im:feishu` 与 `DesktopImLease`；③ 内存中快照旧 `feishu.json` 并写入指向 `pending.secretRef` 的新 `feishu.json`；④ 启动新运行时，若启动失败则立刻恢复旧 `feishu.json` 并重启旧运行时（保留 `feishu-pending.json` 供重试）；⑤ 删除 `feishu-pending.json`，随后**仅当 `priorSecretRef !== newSecretRef` 时**删除旧密钥。启动加载及 `discardFeishuPending` 时，若发现 `feishu.json` 与 `feishu-pending.json` 共用同一 `secretRef`（说明曾崩溃于第 3 步至第 5 步之间），只删除 `feishu-pending.json`，绝不删除正在使用的密钥。
4. **诚实的连接状态、严格仅拥有者私聊与向后兼容界面。** 由于权限接口无法证明事件订阅已送达，`WSClient` 建立后显示 `socket_connected`，收到首条合法拥有者入站事件后才升级为 `verified_inbound`。在进入 `IngressService` 前拒绝全部群事件与非拥有者 `senderId`，B1 复用 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 既有的文本回复与 `OwnedCardChannel` 审批卡片。在 [ImSettings.tsx](../../packages/experimental/desktop-im/src/client/ImSettings.tsx) 中使用 `uqr` 渲染内联 SVG 二维码（附**在浏览器打开**链接），将手动 `App ID`／`App Secret` + 120 位配对码（同步补齐 Lark 域名选择）与 Linux 机构服务器配置收起至高级折叠区，确保 [verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 原样通过。

## B2 阶段：多机器人按员工绑定、富卡片增强与受限同事访问

B2 阶段仅在[升级计划 A 的 A2 阶段](2026-12-28-octopus-skydive-assist-and-orca-employees.zh.md)完成增量员工设置表与按轮次后台模型锁定之后启动。

| B2 阶段能力 | 归属文件 | 约定与安全边界 |
| --- | --- | --- |
| 保留 `feishu.json` 的多机器人分片 | [controller.ts](../../packages/experimental/desktop-im/src/controller.ts)、[schema.ts](../../packages/experimental/desktop-im/src/schema.ts)、[desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) | 保持 `feishu.json` 作为默认主连接文件，确保旧版回退与 [verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 原样可读；额外员工机器人存入 `feishu-<connectionId>.json`，使用独立的 SQLite 文件与 Cordis 后端名（`sqlite:desktop-im:feishu:<connectionId>`）。 |
| AI（人工智能）员工一对一绑定 | [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) | 将 `profileId` 与按轮次 `executionOrigin: 'background'` 传入 `createTenantAgentSessionProvider`，使每个员工机器人加载该员工的 `responsibility`、`instructions`、`memory` 与锁定的 `defaultModel`；在员工配置页新增预填员工姓名的**连接飞书**扫码入口。 |
| 受限同事与群聊访问（`whoCanAsk`） | [desktop-im](../../packages/experimental/desktop-im/README.zh.md)、[scope-enforcement.ts](../../packages/experimental/assistant-registry/src/scope-enforcement.ts) | 同事与群聊访问默认关闭。由于 `scope-enforcement.ts` 的 `allowTerminal: false` 与路径规则仅校验已知路径参数，必须为所有非拥有者主体（`actsFor.kind !== 'owner'`）强制配置**闭合的 `allowedTools` 工具白名单**，高危审批仅限拥有者本人，并严禁访问拥有者的 `--as user` `lark-cli` 会话。 |
| 富飞书交互与可选 `lark-cli` 办公技能 | [im-feishu](../../packages/experimental/im-feishu/README.zh.md)、[desktop-im](../../packages/experimental/desktop-im/README.zh.md) | 补齐 `👀` 收信回应、带**停止**按钮的实时进度卡片、超 24 KB 长回复的 `reply.md` 文件上传，以及群聊 `@提及` 话题续聊（`im:message.group_msg`）。提供可选 `lark-cli` 检测与 split-flow 扫码用户授权（`lark-cli auth login --domain <domain> --no-wait --json`），严格限定仅拥有者轮次（`actsFor.kind === 'owner'`）可用，DMG 内不捆绑外部二进制。 |

## 实施步骤与验收门禁

- **B1 阶段实施顺序（修订稿确认后即可开工）。** 第一步为 `desktop-im` 引入 `uqr`，在 [desktop.ts](../../packages/experimental/im-feishu/src/desktop.ts) 与 [feishu-outbound.ts](../../packages/experimental/im-feishu/src/feishu-outbound.ts) 补齐 `domain` 透传与 `open_id` 发送及 `chat_id`／`sender.tenant_key` 解析，并在 [controller.ts](../../packages/experimental/desktop-im/src/controller.ts) 与 [schema.ts](../../packages/experimental/desktop-im/src/schema.ts) 实现 `0700` 预检、锁外 `lark.registerApp`、`GET /open-apis/application/v6/scopes`、`feishu-pending.json` 与 5 步切换；第二步经 Typert 远程接口暴露 `beginFeishuQr`、`getFeishuPending`、`retryFeishuPendingActivation`、`cancelFeishuQr` 与 `discardFeishuPending`；第三步更新 [ImSettings.tsx](../../packages/experimental/desktop-im/src/client/ImSettings.tsx) 渲染内联 SVG 二维码并收拢手动／服务器折叠区。
- **自动化单测与故障注入。** Mock `lark.registerApp` 与飞书／Lark HTTP／WS 桩，必测项覆盖：`tenant_brand: 'lark'` 域名路由、`0755` 目录预检拒绝与确认修复 `0700`、锁外轮询期间 `Save`／`Disable` 不阻塞、缺失 `chat_id`／`tenant_key` 回退至拥有者 `p2p` 首聊、`GET /open-apis/application/v6/scopes` 缺失与 `registerApp({ appId })` 密钥轮换、5 步切换中每一步崩溃恢复（含共用密钥时 `discardFeishuPending` 防误删）、新运行时启动失败自动回滚至旧运行时、轮询中途取消／断网提示，以及 B2 的多机器人隔离与闭合访客 `allowedTools`，维持逐文件 100% `test:coverage`。
- **安装态与界面门禁。** 运行 `typecheck`、`lint`、`verify-client-ui-i18n`、`verify-client-css-tokens`、`doc-sync`、[verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 与 [verify-desktop-cua-hygiene.mjs](../../scripts/verify-desktop-cua-hygiene.mjs)，确认 JS 打包增量 `< 50 KB` 且捆绑外部二进制为 `0`。
- **真机扫码端到端与回退。** 在 macOS 上用真实手机飞书完成 B1 扫码验收（`open.feishu.cn`），核验 `0700` 预检、欢迎消息送达、拥有者私聊触发 `socket_connected -> verified_inbound` 迁移、非拥有者拒绝与失败重试。既有 `feishu.json` 手动记录完全向后兼容，关闭扫码入口即可无损退回原手动配对流程。
