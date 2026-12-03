---
description: "在桌面设置中配置飞书和钉钉私聊接入。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-im

[English](README.md) | 中文

## 概述

此分支桌面扩展新增“设置 → IM 接入”。飞书和钉钉分别保存配置和启用状态。Host 在当前桌面用户的权限下复用实验性持久接入及 Agent 消息处理服务。桌面载荷清单包含此扩展，渠道在配置并启用前保持关闭。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用此包

打开“设置 → IM 接入”，在这台电脑接收私聊并运行任务（连接期间需保持 Octopus 打开）。首次本机配置默认为飞书（`App ID` / `App Secret`）与钉钉（`Client ID（AppKey）` / `Client Secret（AppSecret）`）展示两步引导配对：填写应用凭证及可选预期私聊 ID，点击「生成配对码」，在机器人一对一私聊发送该 120 位一次性配对码，核对识别出的精确平台 ID（`appId`、`tenantId`、`chatId`、`senderId`），选择本机工作目录、模型服务商和模型后点击「确认并保存绑定」（保存后默认关闭，需手动点击「启用」）。已有授权绑定会展示精确身份 ID 与显式「重新配对」按钮（运行中需先手动「停用」，留空复用已保存密钥仅限同一 App ID）。「手动配置 / 高级设置」保留完整的 `aria-describedby` 字段提示（飞书取 `header.tenant_key` 或扁平 SDK 事件的 `tenant_key` 并区分管理后台「企业编号」、`message.chat_id`、`sender.sender_id.open_id`；钉钉取 `senderCorpId`、`conversationId`、`senderId`，不要填 `chatbotCorpId` 或 `senderStaffId`）。已由机构常驻服务监听的机器人应走常驻成员房间配对；飞书会将同一 App ID 的每条长连接事件随机发给其中一个在线客户端。

保存或确认设置、可选点击「测试平台连接」，再手动启用渠道。保存手动修改会停用该渠道，需手动重新启用。首次配置必须填写密钥；已保存后留空可在手动保存及同 App 重新配对时保留原值。「测试平台连接」只验证应用凭证与平台认证连接，不接收消息也不调用模型；启用后仍需在授权私聊里给机器人发消息完成往返验证。

连接期间保持桌面应用运行。停用会关闭新消息接入、取消所属 Agent 任务并等待资源释放。已启用状态会在重启后恢复，启动失败会显示错误。配对验证码仅保存在内存中并受可配置的 `pairingTimeoutMs` 期限约束，在匹配、过期、取消、替换或 Host 关闭时释放临时连接；放弃或失败会保留既有已保存设置。现有凭据服务保存密钥，读取配置仅返回密钥是否存在，连接 JSON 不含密钥、配对码、消息正文或钉钉 webhook URL。

“设置 → IM 接入”同时提供 v2 组织云端接入与成员发布面板，面向本地创建的 AI 员工与受支持的常设团队（`document`、`case`、`comms`），并通过解耦槽位在员工详情（`assistants.detail.actions`）与常设团队视图（`assistants.team.header.actions`）展示云端发布入口及离线草稿保存。成员无需飞书即可凭邀请码与核对码加入组织（或由首位管理员完成首台设备 SSH 注册），通过操作系统隔离的原生桌面管理员代理（macOS `LOCAL_PEERPID` 签名代理、`LocalAuthentication.framework` 本机身份确认、硬件 `sk-*` 密钥与会话绑定 TLS 指纹；不具备隔离条件时安全关闭并指引运维手动流程）向运维已用 `octopus-server-init.sh` 预置的服务器发行包执行受限安装，在提交前完成带 SHA-256 预览与提交前重扫的文件勾选，并在 Linux 持久化审批收件箱中对精确修订执行批准、激活、驳回或回滚。

<a id="understand-the-implementation"></a>
## 理解实现

补丁插入 `desktop-im` Host 服务，Client 侧贡献本地化设置页和由应用外层持有的通知。`src/controller.ts` 串行执行配置操作、临时引导配对和连接生命周期，确保单渠道不会并发打开多个本机监听连接。引导配对通过 `createDesktopImPairingTransport` 建立经过真实归一化器的临时 `FeishuTransport` / `DingTalkTransport`，不挂载入站数据库、Agent 循环、卡片通道或外发回复；确认阶段校验 `attemptId` 并严格从服务端匹配态推导绑定身份。`im-feishu/desktop` 提供单用户直接组合，复用 SQLite 收发记录、回执、精确操作者绑定及现有 Session 对账，不开放租户 TCP 服务，也不声明跨 UID 隔离。

配置文件位于 `$DSH_HOME/profiles/desktop/im/`，设置目录由一个桌面 Host 独占，各平台分别持有消息数据库；修改授权身份或工作目录会选择独立的消息状态。可在 Host 配置行中设置部署限额、派发间隔、配对超时（`pairingTimeoutMs`）及停机期限。损坏配置会保留并在对应渠道报告。扩展打包其 IM 适配器和存储库，稳定应用默认依赖不引入实验包。

### 远程数据

团队运行时与 Host 同进程时，参与者房间使用可选的 `ctx.imParticipantRoom` 接口。运行时单独部署时，Host 使用配置的 TLS 端点，并在读取任务结果前验证参与者配对。

| 类型 | 含义 |
|---|---|
| `ImChannel` | 飞书或钉钉渠道选择 |
| `ConnectionConfig` | 不含密钥的应用、操作者、工作目录和模型配置 |
| `ImPairingIdentity` | 引导配对期间由服务端推导的应用、组织、私聊与发送者 ID |
| `ImPairingState` | 内存中的配对状态、监听中的一次性配对码、过期时间及已识别身份 |
| `BeginPairingInput` | 发起本机引导配对监听的应用凭证与可选预期私聊 ID |
| `ConfirmPairingInput` | 用于提交服务端已识别绑定的匹配 `attemptId` 与本机工作目录、服务商及模型 |
| `ImSnapshot` | 已保存配置、启用状态、密钥是否存在、连接阶段、脱敏错误类别及可选配对状态 |
| `ParticipantRoomEndpointInput` | TLS 端点，以及可选的证书、指纹和超时 |
| `ParticipantRoomStatus` | 端点配置、已绑定连接和所选任务 |
| `DesktopParticipantRoomRead` | 已授权的任务视图、绑定提示或访问状态 |
| `ResidentAdminStatus` | 不含密钥的 Linux 常驻管理端点、注册状态、能力清单与本机飞书监听所有权状态 |
| `PublishCandidate` | 附带编制支持状态与仅本机依赖摘要的本地 AI 员工或常设团队候选 |
| `CloudPreflightResult` | 推导出的可移植发布清单、桌面预检报告、已应用清理项与能力清单来源 |
| `CloudStageResult` | Linux 端已暂存版本记录、Linux 独立校验报告及幂等重放标记 |
| `CloudActivateResult` | 经 CAS 激活或回滚的 Linux 版本与当前活跃代次状态 |
| `CloudInspectResult` | 脱敏的 Linux 常驻服务快照，含版本列表、已绑定路由、活动挑战与审计日志 |
| `CloudGroupBindingBeginResult` | 限时一次性飞书群引导绑定挑战及可复制验证码 |
| `CloudGroupBindingConfirmResult` | 已确认的飞书群路由记录与已结算的挑战状态 |

<a id="model-experience"></a>
## 模型体验

通过 [IM 消息服务](../im-feishu/README.zh.md) 间接影响模型，人类提示准入和模型请求由该服务负责。

#### KV 缓存影响

设置操作本身不影响缓存，请求 token 与缓存复用由 IM 消息服务及所选 Agent preset 负责。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 这是单用户桌面连接，不是 Linux systemd 多租户部署。引导配对在本机直接采集精确平台 ID，不猜测显示名也不申请额外通讯录权限，同时保留手动配置用于受管或脚本部署。首版每个渠道支持一个授权私聊及用户组合；本机桌面设置无法检测同一 App ID 下的所有外部常驻监听。通用卡片注册器复用同一个飞书连接；可选的问题功能自行注册回调，不改变普通文字的会话路由。现有工具审批策略继续生效。真实飞书和钉钉应用权限、订阅及端到端私聊往返需通过获授权的线上测试应用验证，无密钥归一化器、传输夹具、RPC 及 WebKit 夹具测试不能证明真实平台往返结果。
- “设置 → IM 接入”与助手/团队解耦槽位中的组织接入及云端发布路径已通过单元测试、RPC 集成测试、WebView 验收及洁净 Linux Docker systemd 验收，覆盖无飞书成员注册、macOS 原生代理受限 SSH 安装与验证、带提交前重扫的文件预览、Linux 持久化审批收件箱（`pending → approved → activated` 与回滚）及跨 UID 入口专职飞书私信派发。macOS 生产构建中，特权 SSH 操作要求硬件 `sk-*` 安全密钥与 `LocalAuthentication` 确认（非 macOS 或无隔离环境安全失败并回退至手动运维流程）。真实飞书平台投递、物理 FIDO2 密钥跨机确认、正式签名发行包以及签名 macOS DMG / Windows EXE 安装包仍为独立验收门禁。

<a id="dev-note"></a>
### 开发备注

现有 [IM 服务](../im-feishu/README.zh.md) 负责消息语义。安装验收拒绝引用绝对文件路径的模块导入，包括 Windows 构建路径。[桌面设置设计](../../../.plans/feature-expansion-2026-10-24/desktop-im-settings-design.md) 记录本地执行模型。
