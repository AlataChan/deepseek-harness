# Octopus 简单计划 B：飞书纯扫码一键建机器人并直连与 lark-cli 协同

[English](2026-12-28-octopus-feishu-qr-onboarding.md) | 中文

## 概述

**可直接落地的轻量计划。** 目前 [desktop-im](../../packages/experimental/desktop-im/README.zh.md) 的本地飞书接入需要用户自行打开飞书开发者后台、创建自建应用、配置权限与长连接订阅、发布版本、复制 `App ID` 与 `App Secret`，再在私聊发送 120 位配对码。本计划采用 Orca 本地飞书连接器与 `lark-cli config init --new` 共同使用的飞书官方 RFC 8628 扫码创应用协议，将默认飞书接入流程简化为**手机飞书扫一次码**：自动创建专属机器人应用、免配对码直接绑定扫码本人，并立即拉起本地 `@larksuiteoapi/node-sdk` 长连接。

扫码注册与 WebSocket 长连接全部以纯 TypeScript 实现（`fetch` + `node:zlib` `gzip` + 现有 `@larksuiteoapi/node-sdk`），桌面 DMG 安装包增量为 `0` 字节，且不需要任何云端中转服务器。既有的手动配置（`App ID` / `App Secret` 加配对码）与 Linux 机构服务器部署完整保留在收起的高级折叠区内，确保 [verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 与已有绑定完全向后兼容；同时支持按需检测本机 `lark-cli`，通过应用内扫码授权解锁飞书云文档、多维表格 Base、知识库、日历、任务与妙记等办公 skill（技能）。

## 扫码一键建应用与免配对自动直连

```text
[Octopus Desktop: Click "Connect Feishu" (Global or Employee)]
        |  1. POST https://accounts.feishu.cn/oauth/v1/app/registration (action=begin)
        |     + gzip+base64url addons (scopes, im.message.receive_v1, card.action.trigger)
        v
[Render QR Code in UI]  <--- User scans with Feishu mobile app & taps Confirm --->
        |  2. Poll action=poll&device_code=... (handles pending / slow_down / domain_switched)
        |     Returns { client_id, client_secret, user_info: { open_id, name, tenant_name } }
        v
[Seal Secret in credentials -> Probe /open-apis/bot/v3/info -> Send Welcome Card to open_id]
        |  3. Welcome card resolves chat_id (oc_xxx) automatically (zero 120-bit pairing code)
        v
[Start Local @larksuiteoapi/node-sdk WSClient -> Connected & Ready for DM / Group @mention]
```

1. **发起扫码注册（在 [im-feishu](../../packages/experimental/im-feishu/README.zh.md) 新增 `feishu-qr-register.ts`）。** 向 `https://accounts.feishu.cn/oauth/v1/app/registration` 先发起尽力而为的 `action=init`，再发起 `action=begin`（`archetype=PersonalAgent`、`auth_method=client_secret`、`request_user_info=open_id`）。在返回的 `verification_uri_complete` 上附加机器人名称与简介（取自所选 AI（人工智能）员工或默认 Octopus 助手）、`createOnly=true`，以及按 `JSON -> gzip -> base64url`（无填充）编码的 `addons` 参数，一次性声明租户权限（`im:message:send_as_bot`、`im:message:update`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message.group_at_msg.include_bot:readonly`、`im:message.group_msg`、`im:message:readonly`、`im:message.reactions:write_only`、`im:resource`、`im:chat:read`、`im:chat.members:read`、`im:chat.members:bot_access`）、长连接事件（`im.message.receive_v1`、`im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1`）与交互卡片回调（`card.action.trigger`）。前端在本地将该链接直接渲染为 SVG 二维码，并提供**在浏览器打开**备用链接。
2. **轮询状态并封装密钥（[controller.ts](../../packages/experimental/desktop-im/src/controller.ts)）。** 按返回的 `intervalSec` 轮询 `action=poll&device_code=...`，完整处理 `pending`、`slow_down`、`domain_switched`（飞书国内版与国际版 Lark 自动识别切换）、`expired_token` 与 `access_denied`。当 `completed` 返回 `{ client_id, client_secret, user_info: { open_id, name, tenant_name } }` 时，立即将 `client_secret` 写入 [credentials](../../packages/credentials/credentials/README.zh.md) 并生成 `secretRef`，客户端快照与诊断导出绝不暴露明文密钥或 token。
3. **免 120 位配对码欢迎卡片引导与企业审批处理。** 拿到凭证后立即探测 `/open-apis/bot/v3/info`（获取 `botOpenId`、`botName` 与 `groupMsgStatus`），并通过 `POST /open-apis/im/v1/messages?receive_id_type=open_id` 主动向 `ownerOpenId` 发送一条欢迎交互卡片。该响应会自动返回 `chat_id`（`oc_xxx`），用户扫码确认后几秒内手机飞书就能收到机器人打招呼，全程无需复制或发送 120 位配对码。同步放宽 [schema.ts](../../packages/experimental/desktop-im/src/schema.ts)，允许扫码创建的连接保存 `ownerOpenId`、`region`、`botName`、`tenantName` 与可选 `profileId`，由欢迎卡片响应或首条入站事件自动补齐 `tenantId`／`chatId`，并立即启动本地 `@larksuiteoapi/node-sdk` `WSClient`。若企业开启了应用审核（`pending_admin` 或缺少 `im:message.group_msg`），界面直接提供**复制管理员审批链接**与**重新检查**按钮。
4. **飞书富交互体验与「谁可提问」控制。** 复用现有 `im-feishu` 运行时与卡片通道对齐 Orca 交互细节：收信立刻回应 `👀` 表情、推送带**停止**按钮的实时更新进度卡片、通过 `card.action.trigger` 在飞书端完成审批与提问选择、支持群聊 `@提及` 建话题及话题内免 `@` 续聊、超过 24 KB 的长回复自动发摘要卡片加 `reply.md` 附件，并默认将 `whoCanAsk` 限制为扫码拥有者 `ownerOpenId`，后续可按需添加受信任同事或群组 ID。

## 入口简化、向后兼容与 lark-cli 办公技能

| 入口与能力 | 归属文件 | 用户体验与兼容性边界 |
| --- | --- | --- |
| 员工一对一专属飞书机器人 | [client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)、[desktop-im](../../packages/experimental/desktop-im/README.zh.md) | 在任意 AI 员工的配置页（见[升级计划 A](2026-12-28-octopus-skydive-assist-and-orca-employees.zh.md)）点击**连接飞书**，即弹出以该员工姓名命名的扫码注册码，扫码后自动将新建飞书机器人一对一绑定到该 `profileId`，严格使用该员工锁定的 `defaultModel` 与记忆。 |
| 简化后的「设置 → IM 接入」 | [ImSettings.tsx](../../packages/experimental/desktop-im/src/client/ImSettings.tsx)、[controller.ts](../../packages/experimental/desktop-im/src/controller.ts) | 将**飞书扫码一键接入**（选工作目录与模型 → 点**显示二维码** → 扫码即上线）提升为默认主卡片；将手动填写 `App ID`／`App Secret` 与 120 位配对码（含国际版 Lark 与一键**复制权限 JSON**）以及 Linux SSH 机构服务器配置收起至高级折叠区，完整保留 [verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 检查的全部 slot 与 RPC。 |
| 可选 `lark-cli` 办公技能桥接 | [im-feishu](../../packages/experimental/im-feishu/README.zh.md)、[desktop-im](../../packages/experimental/desktop-im/README.zh.md) | 飞书机器人收发消息保持 100% 自包含、零外部二进制依赖。当用户希望 AI 员工以用户身份操作飞书云文档、多维表格 Base、知识库、日历、任务或妙记时，自动检测本机 `lark-cli`（未装时提供一行安装指引），并通过 split-flow 运行 `lark-cli auth login --domain <domain> --no-wait --json`，在应用内渲染 `verification_url` 二维码并在扫码后完成 `--device-code` 登录。 |

## 实施步骤与验收门禁

- **实施顺序。** 第一步在 [im-feishu](../../packages/experimental/im-feishu/README.zh.md) 新增 `feishu-qr-register.ts`（RFC 8628 `begin`／`poll`、`addons` 编码器与欢迎卡片 `chat_id` 解析）；第二步扩展 [schema.ts](../../packages/experimental/desktop-im/src/schema.ts)、[controller.ts](../../packages/experimental/desktop-im/src/controller.ts) 与 Typert 远程接口，增加 `beginFeishuQr`、`pollFeishuQr`、`cancelFeishuQr`、`recheckFeishuApproval` 与可选 `profileId` 绑定；第三步更新 [ImSettings.tsx](../../packages/experimental/desktop-im/src/client/ImSettings.tsx)，实现本地 SVG 二维码展示、高级折叠区收拢与可选 `lark-cli` 扫码授权辅助；第四步在 [client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) 接入员工一对一飞书绑定入口。
- **自动化单测与模拟飞书服务验证。** 补齐确定性模拟飞书 HTTP／WS 测试，覆盖 `begin` 与 `gzip/base64url` `addons` 载荷核验、`pending`／`slow_down`／`domain_switched`／`expired`／`denied` 状态迁移、密钥脱敏、欢迎卡片自动解析 `chat_id`、`pending_admin` 恢复、长连接重连去重及 `whoCanAsk` 拦截，并维持逐文件 100% `test:coverage`。
- **安装态与界面门禁。** 运行 `typecheck`、`lint`、`verify-client-ui-i18n`、`verify-client-css-tokens`、`doc-sync`、[verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs) 与 [verify-desktop-cua-hygiene.mjs](../../scripts/verify-desktop-cua-hygiene.mjs)，确认零新增外部二进制体积。
- **真机扫码端到端与回退。** 在 macOS 上用真实手机飞书扫 `open.feishu.cn` 二维码跑通全链路，验证秒收欢迎卡片、私聊 `👀` 回应与带**停止**按钮的进度卡片，以及群聊 `@提及` 续聊；保持既有手动连接记录 schema 向后可读，关闭扫码入口即可无损退回既有手动配对流程。
