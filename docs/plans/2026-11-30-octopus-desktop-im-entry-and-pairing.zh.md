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

## 本机配对提案

首次本机配置默认采用两步引导配对：先填写应用 ID 和密钥（如已从客户端复制目标「会话 ID」，可一并粘贴），再点击「生成配对码」，把一次性短时配对码发给机器人私聊，并确认识别到的组织、私聊和发送者后启用绑定。将原始三个授权 ID 移至「手动配置 / 高级设置」，保留给受管部署使用。已批准的绑定展示对应人员与组织，并支持显式重新配对，绝不对首条入站消息自动绑定。仅接受目标应用下、由真人在已认证机器人私聊发送的配对码；已填写目标私聊时，会话必须一致。配对期间只处理配对事件。过期验证码、群聊、身份不符和无效首条消息均不给予访问权。应用或授权范围变更须重新确认。

## 常驻服务的配置归属

部署管理员通过受管桌面配置或安装器提供服务地址和 TLS 信任设置。桌面显示服务与配对状态。现有常驻机器人只通过授权私聊完成常驻服务配对：参与者在自己已验证的飞书私聊里确认一次性验证码，再到「协作现场」查看获准任务。由于飞书长连接会将每条事件随机投递给同一 App ID 下的某一个在线客户端，因此不得建议为正在运行的常驻机器人再额外开启同 App ID 的本机桌面连接。服务已配置时，现场提供配对入口；缺少部署配置时，提示联系管理员。服务凭据、项目授权、团队路由与发布策略由服务端管理。 [飞书事件订阅配置](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

部署管理员、参与者和项目发布审批人各有职责。试点已校验参与者及项目审批权限。管理员如何配置桌面和授予配置权限，需另行设计并验收。 [协作现场 Host](../../packages/experimental/desktop-im/README.zh.md#understand-the-implementation)

## 验收

在已安装的桌面中分别核对飞书和钉钉的字段提示、必填反馈和已保存密钥行为。声明真实平台接入通过前，用授权测试账号完成私聊往返。后续发布配对功能时，覆盖有效验证码、私聊不符、群消息、重放、过期与撤权。两位权限不同的参与者使用已配置的 TLS 服务验证桌面查看，并在撤权后重新核对。
