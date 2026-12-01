# Octopus 桌面 IM 入口与配对方案

[English](2026-11-30-octopus-desktop-im-entry-and-pairing.md) | 中文

## 设置入口

保留一个「设置 → IM 接入」页面。「用这台电脑接收消息」提供现有的飞书与钉钉私聊接入。渠道显示连接状态及「需保持 Octopus 打开」。部署已提供桌面协作现场时，增加「连接单位常驻服务」。常驻服务在 Linux 主机执行任务，桌面协作现场只显示参与者获准查看的任务。 [常驻运行时](../../packages/experimental/im-feishu/README.zh.md)

## 本机接入字段

客户端用应用 ID 和密钥连接平台。Octopus 另用组织、私聊和发送者 ID 校验接入权限。在配对流程能获取这些值之前，三个身份字段继续必填，并在各字段旁给出简短提示。本机执行还需要工作目录、模型服务商和模型。 [桌面接入](../../packages/experimental/desktop-im/README.zh.md) · [飞书长连接](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events) · [钉钉 Stream 协议](https://opensource.dingtalk.com/developerpedia/docs/learn/stream/protocol/)

| 字段 | 飞书来源 | 钉钉来源 |
| --- | --- | --- |
| 应用 ID 和密钥 | 开发者后台的应用凭证 | 应用信息中的 `Client ID` 和 `Client Secret` |
| 组织 ID | 收消息事件的 `header.tenant_key` 或 SDK 事件中的 `tenant_key`（可在「日志检索 → 事件日志检索」查看；与管理后台的「企业编号」不同） | 机器人回调中的 `senderCorpId` |
| 授权私聊 ID | 机器人私聊事件中的 `message.chat_id` | 机器人私聊回调中的 `conversationId` |
| 授权用户 ID | 同一飞书事件中的 `sender.sender_id.open_id` | 同一回调中的 `senderId` |
| 工作目录、服务商与模型 | 选择本地目录和已配置的模型路线 | 选择本地目录和已配置的模型路线 |

将现有按钮称为「测试平台连接」。分别提示平台认证连接与私聊往返验证。已保存的密钥显示保存状态，留空保留原值。 [飞书消息标识](https://open.feishu.cn/document/server-docs/im-v1/message/intro) · [飞书事件日志检索](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case) · [钉钉应用凭证](https://opensource.dingtalk.com/developerpedia/docs/explore/tutorials/stream/bot/nodejs/create-bot/)

## 本机引导配对（已在 S6 交付）

首次本机配置现已默认采用两步引导配对：先填写应用 ID 和密钥（及可选预期私聊 ID），点击「生成配对码」，把短时单次使用的 120 位配对码发给机器人私聊，核对识别到的精确平台 ID（组织、私聊和发送者，不猜测显示名也不申请额外通讯录权限），选择本机工作目录、服务商和模型后点击「确认并保存绑定」（保存后默认关闭，需手动点击「启用」）。原始三个授权 ID（含飞书「企业编号」区分提示）归入「手动配置 / 高级设置」，保留给受管或脚本部署使用。已批准的绑定展示精确授权 ID 并支持显式「重新配对」（运行中须先手动「停用」，且留空复用已保存密钥仅限同一 App ID），绝不对未请求的首条入站消息自动绑定。临时配对监听复用真实飞书和钉钉归一化器，不挂载入站数据库、Agent 循环、卡片通道或外发路由；过期验证码、群消息、机器人发送者、应用或会话不符、重放和普通消息均不授予访问权。确认阶段校验 `attemptId` 并严格从服务端状态推导绑定身份，验证码仅驻留内存，配对取消、过期或失败时完整保留既有配置。

## 常驻服务的配置归属

部署管理员通过受管桌面配置或安装器提供服务地址和 TLS 信任设置。桌面显示服务与配对状态。现有常驻机器人只通过授权私聊完成常驻服务配对：参与者在自己已验证的飞书私聊里确认一次性验证码，再到「协作现场」查看获准任务。由于飞书长连接会将每条事件随机投递给同一 App ID 下的某一个在线客户端，「设置 → IM 接入」已显式提醒不要为活跃常驻机器人再额外开启本机监听，且不宣称本机能检测所有外部监听。服务已配置时，现场提供配对入口；缺少部署配置时，提示联系管理员。服务凭据、项目授权、团队路由与发布策略由服务端管理。 [飞书事件订阅配置](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

部署管理员、参与者和项目发布审批人各有职责。试点已校验参与者及项目审批权限。管理员如何配置桌面和授予配置权限，仍保留给后续独立设计与验收决策。 [协作现场 Host](../../packages/experimental/desktop-im/README.zh.md#understand-the-implementation)

## 验收

无密钥单元测试、RPC、真实归一化器飞书/钉钉传输夹具及 WebKit 浏览器测试已覆盖默认引导配对、手动回退、本地化 `aria-describedby` 提示、可选与省略会话 ID、应用/会话不符、群消息与机器人消息、重放、过期、取消、启动失败、零密钥泄漏及启用后的精确授权校验。在宣称真实飞书或钉钉可用前，仍需完成重建包安装验收及授权测试账号的真实私聊往返验证。两位权限不同的参与者使用已配置的 TLS 服务验证桌面查看，并在撤权后重新核对。
