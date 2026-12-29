---
description: "用于飞书 IM 消息来源生成、单射投递键编码与审批上下文解析的辅助函数库。"
kind: "package-library"
---

# @deepseek-ai/dsh-experimental-im-feishu

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-im-feishu` 提供人类提示词来源、持久化 IM 投递存储、入口准入和租户运行时服务。已认证操作者的消息使用新生成的 UUID 请求 ID，保留 `kind: user`；外部身份仅保存在业务数据库中。仅构造服务实例不会启动平台连接或执行进程。使用前必须完成显式 profile 组合和部署验收。

应用无权获取的消息发送者身份字段可以为 `null`。规范化器选择可用的 `open_id`、`user_id` 或 `union_id`；没有任何可用身份，或身份字段类型错误时，拒绝该消息。应用、租户、会话及操作者的授权检查仍然必须通过。

## 目录

- [使用此 package](#use-this-package)
- [理解实现原理](#understand-the-implementation)
- [延伸探索](#further-exploration)
- [模型体验](#model-experience)
- [已知局限与后续工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用此 package

### 适用场景

在飞书 IM 入口处理器或审批适配器中，将接收到的平台 WebSocket 消息转换为 Harness 的 user 提示词来源，或处理待决审批准入时，导入此辅助函数库。根入口是函数库。独立的 `./runtime` 和 `./ingress` 导出提供隔离进程插件；它们要求显式部署配置，禁止在同一租户进程中同时挂载。

桌面用户通过已内置的 [IM 设置扩展](../desktop-im/README.zh.md)进入“设置 → IM 接入”。`./desktop` 适配器在当前桌面用户的进程内复用投递服务并通过 SQLite 管理写入所有权，通过 `toFeishuApiOrigin` 将 `feishu`/`lark` 映射为官方 HTTPS 源站，在入站前仅放行本机飞书 `p2p` 私聊事件，并暴露 `hasVerifiedInbound()` 报告当前运行时是否已验证首条入站私聊；它不提供跨 UID 的租户隔离。

### 入口点

从显式入口点导入辅助函数或隔离进程插件：

```ts
// Library helpers: prompt source minting and key encoding
import { createImPromptSource, mintImSessionRequestId } from '@deepseek-ai/dsh-experimental-im-feishu'

// Ingress plugin entry: mounts WebSocket transport and durable admission queue
import * as ingressPlugin from '@deepseek-ai/dsh-experimental-im-feishu/ingress'

// Runtime plugin entry: mounts tenant session mapping and execution service
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
```

-----

<a id="understand-the-implementation"></a>
## 理解实现原理

随附的飞书入口配置将 `pingTimeoutSeconds` 设为 15。配置该值后，如果发送心跳后在该时限内未收到帧，SDK 会关闭连接。每次 WebSocket 握手的时限由 `startupTimeoutMs` 指定。心跳间隔和重连时序由飞书下发。

<details>
<summary>实现内部细节——点击展开</summary>

| 文件 | 角色 |
|---|---|
| [`src/card-channel.ts`](src/card-channel.ts) | 通用绑定卡片注册器，复用桌面现有连接，限制发送大小并在关闭时等待回调结束 |
| [`src/types.ts`](src/types.ts) | 飞书外部品牌化标识符与解析后的审批上下文类型 |
| [`src/source.ts`](src/source.ts) | 方案 (c) user 提示词来源构建与单射 JSON 元组键编码 |
| [`src/storage.ts`](src/storage.ts) | 单 writer inbox/outbox、receipt domain 与崩溃对账 |
| [`src/ingress.ts`](src/ingress.ts) | 持久准入后 ACK；单独驱动任务分发及回复投递 |
| [`src/feishu-transport.ts`](src/feishu-transport.ts) | 具有有界启动、可配置轮询与优雅排空的 WebSocket 传输通道 |
| [`src/feishu-normalizer.ts`](src/feishu-normalizer.ts) | 双向帧规范化、Bearer 令牌脱敏与卡片 2.0 解析 |
| [`src/feishu-outbound.ts`](src/feishu-outbound.ts) | 出站来源校验、超时、脱敏、返回消息/会话/租户 ID、`open_id` 欢迎发送、`bot/v3/info` 与 `application/v6/scopes` 查询，以及发送结果不确定分类 |
| [`src/runtime-service.ts`](src/runtime-service.ts) | 租户持有的会话映射、重复抑制与有界取消 |
| [`src/dispatch-target.ts`](src/dispatch-target.ts) | 类型化 `DispatchTarget` 联合类型（`agent`、`standing_team`、`flow`）、常设团队名册目录与可选 `groupToDm` 配置模式 |
| [`src/dm-binding-authority.ts`](src/dm-binding-authority.ts) | 独立于路由开关的 `im_private_dm_bindings` 私聊绑定权威持有者，负责带冲突预检的旧表迁移、单调修订与路由切换连续性 |
| [`src/ingress-bootstrap.ts`](src/ingress-bootstrap.ts) | 独立 ingress 与单进程 gateway 共用的 WAL 存储、平台传输、无头卡片通道与分发循环启动器 |
| [`src/scheduled-dispatch.ts`](src/scheduled-dispatch.ts) | 可选周期 `@deepseek-ai/dsh-schedule` 到类型化 `DispatchTarget` 控制器及已验证 1:1 私聊投递 |
| [`src/group-dm-routing.ts`](src/group-dm-routing.ts) | 持久化 `im_group_dm_routing` 分发记录与已观测群列表，按 `im_private_dm_bindings` 发送前重验、有界群状态通知与不确定暂停 |
| [`src/first-dm-pairing.ts`](src/first-dm-pairing.ts) | 经认证的首条私聊仅配对自助绑定与持久化项目管理员访问审批 |
| [`src/approval-context.ts`](src/approval-context.ts) | 轮次作用域的原生与 PTC 工具审批上下文解析，遇畸变或已结算调用时安全失败 |
| [`src/cloud-release.ts`](src/cloud-release.ts) | 版本化可移植发布清单推导、仅本机能力分类以及桌面端与 Linux 端独立校验。仅发布员工或团队指令时无需选择工作目录。v2 清单的文件列表为空。连接 v1 服务时，桌面端用已发布的席位指令生成一份私有规范文件。群内可读的版本需要用户批准资料，并允许群成员读取规范文件。 |
| [`src/cloud-deployment-store.ts`](src/cloud-deployment-store.ts) | 单写者 `im_cloud_deployment` v6 SQLite 存储，负责单调架构升级、首台设备与成员注册、SSH 验证 `AdminSession` 换取、持久化上线申请、指定项目审批人、协商式 v6 项目授权、单调授权序号、CAS 激活回滚、多项目活跃目标指针、投递版本固定与飞书群引导绑定挑战 |
| [`src/cloud-project-workspace.ts`](src/cloud-project-workspace.ts) | 单写者 `im_cloud_project_workspace` v1 Linux 项目中枢，提供事务型计划看板、按调用方与载荷绑定的幂等写入、可断点续传的分片资产库版本（透传权威 `sourceAudienceScope`）、带在途去重实时就绪探测的已核验知识库读取、统一披露与复审审批、带实时目标校验的单收件箱摘要绑定项目交接、带竞态安全取消的异步即时派单回执、启动期对提示前崩溃任务的自动拉起（`reconcilePendingAssignments`），以及拒绝变更卡片或撤销授权的幂等重放保护 |
| [`src/cloud-disclosure-handoff.ts`](src/cloud-disclosure-handoff.ts) | 覆盖五条路径的统一披露策略，以及面向跨项目交接预览与管理员审批的确定性凭据、本机路径与个人连接器片段脱敏 |
| [`src/project-kb-worker.ts`](src/project-kb-worker.ts) | 在 Linux Landlock 与 `prlimit` 内存上限约束下按项目隔离状态运行的一次性无头 `octopus-kb` 工作进程，提供并行实时就绪探测（`landlock-run --probe`、`self-test`、`runtime-check`）、保留同内容兄弟文档的事务化原文删除与版本取代、有界分页检索及严格原文引用核验 |
| [`src/admin-register.ts`](src/admin-register.ts) | 宿主独有的每租户管理员登记册（`/etc/dsh-im/tenants/<slug>/admin-register.json`），提供最后一名管理员保护、实时 SSH 授权判定与同步租户撤销围栏 |
| [`src/admin-tls.ts`](src/admin-tls.ts) | 独立 TLS 1.3 常驻管理服务，强制实时宿主机管理员授权、短效 `AdminSession`、独立的只读 `/v1/org/...` 轮询配额（含 `/v1/org/projects/disclosure/list`）与跨 UID 入口专职飞书私信派发，拒绝旧版持有者令牌、成员凭证与浏览器 Cookie |
| [`src/admin-client.ts`](src/admin-client.ts) | 支持证书指纹固定且在凭证交换前先协商协议的 TLS 1.3 桌面管理客户端 |
| [`src/ingress-route-state.ts`](src/ingress-route-state.ts) | 入口持有的 `im_ingress_deployment_routes` v3 SQLite 存储及 Unix 套接字 IPC 协调器，负责路由代次预备、确认、提交、飞书群绑定、独立 `im_ingress_project_scheduled_deliveries` v1 投递挂起与崩溃对账 |
| [`src/cloud-schedule-service.ts`](src/cloud-schedule-service.ts) | 单写者 `im_cloud_schedules` v2 SQLite 存储，负责租户调度上限、最小权限项目专用代理执行身份、租户唯一 `dispatchId` 项目定时任务、熔断器与跨重启执行记录对账 |
| [`src/im-project-coentry.ts`](src/im-project-coentry.ts) | 已核验飞书与钉钉群聊及私聊协同入口解析与执行器，按实时人类受众权限读写共享云端项目计划、资产（`/assets`、`/asset read`、`/asset push`）、受限知识库（`/kb`）与动态视图 |

runtime 持有正在执行的 delivery 时，即使提示词尚未能从持久日志读到，状态也保持 admitted。执行结束后，由 receipt 和关联的 Session 日志确定状态；恢复出的 receipt 若没有匹配提示词则保持 unknown，不自动重放。

</details>

### 非目录类型

该 package 定义了十二个在子系统 Cordis 目录之外独立维护的 IPC、准入及回执类型：

- [`src/types.ts`](src/types.ts)：
  - `IncomingImMessage`——规范化校验后的传入平台 IM 消息载荷。
  - `IngressAcceptResult`——记录生成的请求 ID 与重试状态的持久化准入结果。
- [`src/storage.ts`](src/storage.ts)：
  - `OperatorBindingRecord`——存储中管理授权状态的已认证操作员绑定记录。
  - `TenantReceiptRecord`——租户存储中记录执行结果与时间戳的持久化投递回执记录。
- [`src/ipc.ts`](src/ipc.ts)：
  - `SubmitDeliveryRequest`——将已准入投递提交至租户运行时的 IPC 请求。
  - `SubmitDeliveryResponse`——确认投递提交状态的 IPC 响应。
  - `GetDeliveryRequest`——按投递键（可附带会话 ID）查询运行时投递状态的 IPC 请求。
  - `GetDeliveryResponse`——返回投递状态与执行结果的 IPC 响应。
  - `CancelDeliveryRequest`——请求对活跃投递处理进行有界取消的 IPC 请求。
  - `CancelDeliveryResponse`——返回取消结果状态（`cancelled`、`not_found`、`completed`、`failed` 或 `unknown`）的 IPC 响应。
  - `GetApprovalContextRequest`——为待决工具决策查询审批上下文的 Phase-2 IPC 请求。
  - `GetApprovalContextResponse`——返回严格为 null 上下文的 Phase-2 IPC 响应（审批参数显式不对 IPC 暴露）。

-----

<a id="further-exploration"></a>
## 延伸探索

- [功能扩展架构计划](../../../.plans/feature-expansion-2026-10-24/dsh_feature_expansion_architecture_plan.md) — 多租户 IM 与隔离架构。
- [来源决策记录](../../../.plans/feature-expansion-2026-10-24/decision-source.md) — 来源格式方案 (a)、(b) 与 (c) 的实证对比。
- [扩展完成记录](../../../.plans/feature-expansion-2026-10-24/expansion-completion.md) — 已限定范围的测试证据与剩余部署验收。

-----

<a id="model-experience"></a>
## 模型体验

### 入口提示词来源

#### 模型所见

通过 `createImPromptSource` 格式化的消息带有 `kind: 'user'`，并在 `rpcId` 中携带新铸造的 `SessionRequestId`。模型将传入消息视为标准的人类用户提示词，不含平台特定的投递标识符或平台传输元数据。

#### Token 影响

将提示词消息文本添加到对话上下文中，不产生来自外部投递键或协议头的额外开销。

#### KV Cache 影响

在已建立的对话前缀之后追加标准用户提示词 token，在连续轮次之间保持缓存复用。

## 已知局限与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **验收范围**——本地源码和可丢弃 Linux 安装产物检查已通过独立评审；真实平台投递、生产部署、物理两主机 SSH 和 CI 执行仍为单独未运行门禁。见[扩展验收记录](../../../.plans/feature-expansion-2026-10-24/expansion-completion.md)。Stage 0 本地中断证据写在[部署示例](examples/README.zh.md#qualification)中。

- **部署独立完成** — 服务类不安装 systemd unit、不配置 OS 用户，也不启动 profile。Linux socket 权限和进程隔离需要目标环境验收。运行时在请求启动器退出前会等待持久化投递取消和存储排空。随附的 `Accept=yes` socket unit 会在入口断连后结束对应租户运行时并取消活动轮次；重连须等待该运行时排空。可选常驻运行时（`resident: true` 且配置 `socketPath`，或 `systemdListenFd: true`）在该连接关闭后保留已受理的工作；显式取消和运行时关闭仍会结束该轮次。运行时原生模块使用租户状态目录下私有且可执行的 `TMPDIR`。
- **明确标记投递不确定性** — 回执之前已预留的投递会用原来的任务和会话再次提交；已有回执但没有对应日志提示词时绝不重放。外部发送未获确认时进入 unknown，需对账或由操作者处理。
- **私人助理路由** — 可选的 `assistant` 与 `project` 成对出现，只声明期望的人员身份。飞书事件可以同时带上 `open_id`、`user_id` 和 `union_id`；准入和卡片回调按绑定记录的标识族核对，因此在同时带有 `open_id` 时仍可核对 `user_id` 或 `union_id`。没有记录标识族的绑定只匹配其发送者标识。缺少配置的标识族则拒绝。准入同时核对发送者、应用、租户和会话类型。未配置该对时，六字段键继续有效。`im-op:new` 和 `im-op:continue <taskId>` 在创建执行会话之前预留任务和会话，会话工作目录是该任务的私有草稿。`im-op:refresh` 不打开会话。快照已经落盘而所有者回复尚未发出时，重启从发布记录取回同一版本，并且只在发送者仍是所有者时发送；未完成的快照不会被报告。撤销是所有者的管理命令，不是聊天文本。被拒绝或不确定的结果不会发送。所有者发布不可变快照；新任务固定最新版本，恢复的任务保持原版本。任务可以读取该快照并写入自己的私有草稿。补丁、搜索、Shell、个人连接器和附件导入会被拒绝。workspace-write 不限制读取，本试点不启用子进程读取。普通的清单、状态、问候和后续文本由宿主路由。模型可以提出一条 `intent:` 动作，宿主在分派前核对授权、人员、助理、项目、任务和受众。含糊的后续只展示当前会话可见的任务标题，在一条已授权回复选定任务之前不新建也不恢复。正在执行的清单可以通过 `ask_user_question` 询问一个缺失事实。宿主校验该问题，在回复前保存问题和等待中的任务，并且只在当前代理仍拥有该会话、投递和未完成事实时结束该轮次且不再执行下一步。复用的工具调用标识或已消费的问题不会结束后来的轮次。任务保持等待，直到它自己的授权回答到达。平台消息标识从已确认的发件箱复制。运行时连接丢失或本地复制失败时，发送保持已确认，记录有限次重试，并在运行时恢复后完成。接受的回答及其请求标识在关联任务之前写入，重启后恢复的是同一个任务。引用一条普通结果时，只继续产出该结果的已授权任务。引用已消费或已过期的问题不会恢复该任务。没有对应结果的引用仍是普通会话。状态、任务选择和回忆是宿主文本，走正常的持久投递，不调用模型。回忆引用一段已接受的事实答复或历史模型回答，并附上任务标题。未获回答的请求、当前这句话和先前的回忆记录不参与检索。查询范围只包括该人员与该助理仍可读取的会话；其他人、其他助理、已撤销任务和群历史不进入这个范围。配置的 `team` 只声明一个允许的编制。入口的 `projectGroup` 只在提及元数据指向已绑定机器人时接纳那一个群。同一编制也可以从已绑定的私聊发起，该任务不会发到群里。同一时刻只执行一个小组任务，下一个任务排队且不占用模型名额。过期、不完整或有人没有授权的受众会抑制群发送。在线工具审批不在这一层。
- **群聊快照读取** — 项目快照声明群内可读文件时，写入日志的任务提示会向 Lead 列出获准访问的路径。文件工具继续使用同一份允许列表。群聊中的显式 `新建` 会开启独立任务，已有的事实补问继续等待答复。
- **可选群聊转私聊投递** — 启用 `groupToDm.enabled` 后，白名单群聊中的 `@机器人` 任务按类型化 `DispatchTarget`（`agent`、已配置的 `document`、`case` 或 `comms` `standing_team` 编制且省略 `team.teamId` 时保留旧默认 `document`，或 `flow`）执行，详细结果仅发送至独立于路由开关的 `im_private_dm_bindings` 权威存储中精确匹配发起人、租户/应用、目标及固定绑定版本的已验证 1:1（`p2p`）私聊。任何群聊 ID（源群或其他群）及未经平台 `p2p` 成员校验或持久入站 `p2p` 观测证实的裸配置行均会在发送前被拒绝。未绑定发起人会收到确定性拒绝或有界私聊配对指引，不调用模型。发送前若绑定过期、变更或撤销则安全失败；私聊发送确认时原子持久化运行时确认与有界群状态通知意图，重启可幂等补发且不重放私聊，而未确认的私聊或群通知发送保持 `unknown` 且不自动重放。未配置 `groupToDm` 时默认群聊路径保持不变。较早的群请求执行结果未知时会保持挂起，之后已受理的任务仍可投递其已确认的结果。
- **可选周期定时投递** — 启用 `scheduledDispatches.enabled` 后，`im-runtime` 通过 `registerOccurrenceDispatcher` 将配置的周期规则对账到 `@deepseek-ai/dsh-schedule`，触发时固定已提交项目快照版本，按规范触发键在重启间幂等执行一次类型化 `DispatchTarget`（`agent`、已配置的 `document`、`case` 或 `comms` `standing_team` 且保留旧默认 `document`，或 `flow`），发送前重新校验项目授权、`im_private_dm_bindings` 中未撤销的私聊绑定版本与平台实时 1:1 `p2p` 成员身份，并在发送结果不明时将记录保持在 `uncertain` 而不自动重放。`groupToDm` 与 `scheduledDispatches` 共用单一且独立于路由开关的 `im_private_dm_bindings` 权威存储（与 `IngressStorage` 中的入口操作员绑定相区分），在迁移或清理任何旧行前对全部 `im_group_dm_routing.bindings` 与 `im_scheduled_dispatches.dm_bindings` 旧记录执行冲突预检，并在路由开关切换间完整保留活跃绑定、修订号与撤销状态。未配置 `scheduledDispatches` 时既有定时任务与 IM 路由保持不变。
- **首条私聊自助配对与管理员访问审批** — 当 `groupToDm.enabled` 与 `groupToDm.selfServicePairing`（默认 `true`）均启用时，已持有活跃项目授权（`owner` 或 `reader`）的成员发来经认证的首条飞书 `p2p` 私聊仅完成配对且不触发模型执行，实时校验 1:1 `p2p` 成员后同时将运行时私聊绑定持久化到 `im_private_dm_bindings`（经由 `GroupDmRouter` 共享的 `PrivateDmBindingAuthority`），并将独立的入口操作员绑定持久化到 `IngressStorage`，以供后续私聊与白名单群任务跨重启复用，且普通消息绝不覆盖既有活跃配对会话。尚未获得项目授权的成员不会触发模型或看到任何项目内容，仅收到有界脱敏指引，并可回复 `申请访问`（`申请权限` / `/request-access`）创建受 `groupToDm.accessRequestTtlMs` 限制且可跨重启恢复的 `AccessRequestRecord`；仅当前在任项目管理员（`owner`）可通过飞书交互卡片（`kind: 'access_request'`）或管理员私聊指令（`审批通过 <requestId>` / `审批拒绝 <requestId>`）完成审批，复用 `TaskAuthority.enrollReader`。被显式撤销的配对绝不会在新私聊、重放、重启加载、路由开关切换或操作员变更时静默重新激活。
- **机构共享员工** — 管理员可为本机构开启直接发布。已加入的成员可以发布自己的员工，每个员工有独立的目录条目和不可变的 Linux 版本。机构内的有效成员均可开始私聊并查看自己的历史对话。下架员工会停止新消息，包括已有对话中的后续消息。关闭直接发布后，已上线的员工仍可使用。
- **可选常驻云端发布管理面** — 在 `im-runtime` 启用 `adminTls.enabled` 后，租户进程开放与成员房间凭证及 Cookie 完全隔离的独立 TLS 1.3 管理端点（`im_cloud_deployment` v3）。单调 v1→v2 迁移在全部特权路由禁用旧版持有者管理员令牌并保留历史令牌 ID。首次连接时，Linux 管理员可通过 `sudo -n /opt/octopus/bin/octopus-first-admin` 授权一台 Mac。租户写入进程核验首位管理员授权与设备签名，只允许一台设备完成首次登记。此后该设备通过签署新的挑战续期管理员会话。机构可在宿主机管理员登记表中设置 `firstAdminBootstrapPolicy` 为 `hardware_required`，要求受限 SSH 验证并停用通过默认引导获得的会话。组织邀请支持在配置飞书前使用。上线申请与提醒记录在 Linux 持久化落盘，无飞书时收件箱仍可见；已验证 1:1 管理员与作者飞书私信严格在持有飞书应用密钥的独立 `dsh-im-ingress` UID 内发送（租户进程零密钥）。签名校验的 Linux 发行包内置 Node 24 运行时、零 Node 私有托管引导器（`octopus-ssh-deploy-bootstrap.sh`）与运维初始化脚本（`octopus-server-init.sh`）。真实飞书投递、物理 FIDO2 安全密钥跨机确认与正式发布签名仍为独立验收门禁。
- **在绑定的飞书群中直接回复** — 管理员给已发布的员工或常设团队绑定飞书群时，可选择 `group_reply` 投递策略。入口在接收任务和发送正文前都会核对群成员清单的完整性、时效及当前授权。任务只能读取明确批准在群内使用的发布文件。重新绑定或停用群路由可阻止待发送的群回复。
- **已发布员工的飞书对话上下文** — 私聊延续同一发送者在同一私聊中已确认投递的近期问答。开启原群回复后，引用机器人已发的回复可延续该话题，只使用已发回原群的问答。如果飞书应用只接收群内 @ 消息，引用时同时 @ 机器人。发送「开启新话题」可从头开始。历史内容受当前路由代数及入口提示词字节上限约束。每条入站消息独立保留执行回执和去重键。
- **项目资料检索、有界附件解析、私有交付物与项目发布** — 启用 `enableProjectMaterialTools` 的发布版本会向模型开放 `project_material_search`（实时授权校验、固定可读快照白名单、文件 SHA-256 核验及行号引用）与 `save_task_deliverable`（将不可变版本化 `draft`、`report`、`checklist`、`table` 交付物写入独立的 `im_cloud_artifacts` v1 存储域，保持 `im_cloud_deployment` v5 不变）。按需开启的飞书有界附件接收通过 IPC 分片传输并在隔离一次性 `attachment-parser-worker.js` 子进程中校验真实文件头与容器结构后解析 PDF、DOCX、TXT/MD、XLSX、CSV/TSV 及具备图像能力模型路由的图片，并将解析产物严格绑定到当前任务、所有者与受众。已注册设备通过 TLS 1.3 HTTPS 查看授权任务并在每个分片实时校验归属与受众的前提下执行 SHA-256 校验下载，且私有结果需待私聊送达确认后才开放字节读取。私聊转项目群发布申请持久化在独立的 `im_cloud_project_publications` v1 存储域，要求已核验的群可读来源证据与实时群成员授权，仅接受发布版本和路由指定的非宿主机项目审批人通过桌面原生确认或飞书卡片审批（拒绝未指定宿主机管理员且不授予宿主机管理权限），发送前重新校验成员、授权与来源，并将不确定送达挂起等待显式对账。已注册设备 `dsh --profile octopus-cloud-cli` 支持 `tasks-list`、`task-get`、`artifacts-list`、`artifact-download`、`project-pub-request`、`project-pub-list` 与 `project-pub-get`，并在本地以 `CLI_ROLE_RESTRICTED` 拒绝项目发布审批与对账命令。
- **机构授权飞书多维表格业务连接器（清单 v5）** — 单员工清单 v5 支持按已登记资源与受众独立授权两项受控命名操作，底层经由强类型 `FeishuBaseProvider` 接口执行：`feishu_base_get_record` 按配置的字段投影读取单条已存在测试记录（剥离未授权列并落盘强类型 `CloudTaskConnectorRecordRef`，在同/跨版本延续与个人回忆、任务与交付物读取、私聊转群发布及定时执行与投递环节均实时核验授权与收件人可读性，吊销、缺失或状态不明时均安全拒绝或抑制投递），`feishu_base_prepare_record_update` 仅在独立的 `im_cloud_connectors` v1 存储域（不改动 `im_cloud_deployment` v5）生成持久化 `prepared` 单字段纯文本写入意图、变更预览与规范 `bindingDigest`。委托 `user_access_token` 或调用方作用域网关凭证仅保存在受保护存储（`ctx.credentials` 或 `0600` 宿主机文件）中，严禁使用通用应用或租户令牌。并发连接器变更在不跨提供方 I/O 持锁的前提下串行化 `connectorAuthSeq`、审计序号、CAS 停用、`prepareWrite` 去重及单次 PUT 派发。审批通过一次性 Ed25519 动作证明不可变地绑定执行人、操作、目标、字段、值摘要与受众，中断的 `submitted` 写入重启后自动转入持久 `uncertain` 并等待运维显式对账。通过 `octopus-store-recovery recover-rollback` 回滚时，连接器吊销、实时停用、单调序号下限与 `uncertain`/`submitted` 写入通过独立的 `connector-revocations-carryforward.json`（`0600`，保持 `revocations-carryforward.json` 旧版兼容）结转，存在在途或不确定写入时默认阻断未经确认的跨旧版降级（需 `--acknowledge-connector-reconciliation`）。发布差异仅在显式请求 `includeConnectorDetails` 时返回按受众拆分的 `connectorCapabilityDiffs`。`octopus-cloud-cli` 新增 `capabilities-phase-d`、`connectors-list`、`connector-preview`、`connector-write-prepare`、`connector-writes-list`、`connector-write-get` 与 `connector-write-execute`，并在本地以 `CLI_ROLE_RESTRICTED` 拒绝登记、凭证、停用、审批及对账命令。
- **云端项目工作区、受限无头知识库与多项目派单（清单 v6）** — 协商式清单 v6 在单调 `im_cloud_deployment` v6 与独立 `im_cloud_project_workspace` v1 之上引入按受众拆分的项目授权（`project_plan_query`、`project_plan_mutate`、`project_kb_retrieve`、`project_kb_read`、`project_asset_pull`、`project_asset_push`），同时保持严格的 v1–v5 互操作（未协商 `includeProjectDetails: true` 时对旧客户端隐藏不可表示的 v6 发布、跨项目交接与内容复审条目，并以 `UNSUPPORTED_MANIFEST_VERSION` 拒绝旧客户端读取、审批、激活或回滚）。单一持久化服务端授权解析器在成员移除、重新加入、实时能力停用、下载与重启全链路执行单调授权与成员序号校验，并将指定项目审批人与未指定宿主机管理员严格分离。事务型计划看板、按调用方与载荷绑定的幂等变更、可断点续传且带 SHA-256 校验、落盘前实时复核与权威 `sourceAudienceScope` 透传的分片资产上传下载，以及受 Linux `landlock-run` 与 `prlimit` 隔离的无头 `octopus-kb` 索引与检索（并行实时就绪探测与在途单飞去重且保持默认 15 秒 `RemoteResidentAdminClient` 超时语义、显式 `raw`/`all` 检索、已核验 `path` 与 `passageId` 引用、保留同内容兄弟文档的事务化删除与版本取代、有界分页检索，以及拒绝未经核验的 `wiki/` 文本与已移除来源）在签名 Linux 发行包中按项目隔离状态。统一披露规则在全部五条分享路径（含版本暂存、发布申请提交与直发机构员工）强制执行权威资产库来源受众上限，将内容复审与摘要绑定跨项目交接统一汇入 `CloudProjectPublicationService` 单一项目审批收件箱并通过一次性 Ed25519 `actionProof` 确认及实时目标项目、申请人与来源路径重验完成交付，同时剥离凭据、私有本机路径及声明的个人连接器片段。多项目活跃目标指针 `(tenantId, projectCode, publishedTargetId)` 在版本替换、撤回与回滚间保持项目隔离且不复活已停用能力。私有单员工与已合格常设团队（`document`、`case`、`comms`）派单在受理后立即返回持久化 `running` 或 `admitted` 回执而不阻塞 HTTP 请求等待模型执行，支持竞态安全的所有者取消与独立只读轮询配额，启动时通过 `reconcilePendingAssignments()` 自动拉起提示前崩溃（`pending_admission`/`admitted`/`not_started`）任务同时将轮次中途崩溃安全收敛为 `INTERRUPTED_IN_FLIGHT`，并在关联计划卡片定义发生变更（标题、描述、可见性、改派或删除，允许工作流 `status` 更新）时以 `409 ASSIGNMENT_PAYLOAD_CONFLICT`、在目标撤回、能力停用、设备吊销或成员移除前 `pinnedMembershipAuthSeq` 失效时以 `403` 拒绝幂等重放。`snapshots/im/project-assignment/` 下的无密钥录制会话回放经由 `dsh --profile headless`、`im-runtime` 与 `im-model-replay` 覆盖全部六项 v6 项目工具、即时回执、私密任务隔离与变更后转录重建。通过 `octopus-store-recovery recover-rollback --target-schema-version 5` 执行运维回滚时，会从已校验升级前 v5 备份恢复，并在重新升级（`v5 -> v6 -> v5 -> v6`）期间结转吊销记录、移除的项目围栏与项目能力停用状态，同时 Linux 发行包导入自检与回滚验收观测器均保留全部拒绝检查并使用有界超时。
- **云端项目定时调度、项目专用执行身份与 IM 多端协同** — `im_cloud_schedules` v2 复用单一已挂载 `@deepseek-ai/dsh-schedule` 调度器，提供宿主机管理员可配置的租户调度上限（`projectWorkspace.projectSchedulerEnabled` 及单项目/租户/步数/重试/Token 上限）、非宿主管理员最小权限项目专用代理执行身份及其公开 ACL 与生命周期（`active`、`renewal_required`、`disabled`、`revoked`）、指定项目负责人凭一次性 Ed25519 `actionProof` 进行项目定时任务全量增改（创建、编辑、接收人重绑、目标/周期/预算配置、暂停/恢复、触发、停用与核销，以 `NOT_DESIGNATED_MANAGER` 拒绝普通成员并以 `HOST_ADMIN_NOT_MANAGER` 拒绝未指定宿主管理员）、独立项目定时投递入口（基于 `im_ingress_deployment_routes` v3 的 `im_ingress_project_scheduled_deliveries` v1 与 `dispatch_project_scheduled_delivery`）、执行期步数/Token 上限实时拦截与失败尝试 Token 计费、定时恢复前的启动期目标与版本对账、单次执行与投递实时重验（含钉钉成员授权吊销、空 `memberId` 成员校验及接收人漂移拦截与重批）、重试与 Token 熔断、创建人移除后项目定时延续、跨重启不确定投递挂起不自动重发，以及经由 `octopus-store-recovery` 与 `octopus-linux-install` 同时覆盖 `im_cloud_schedules` v2 与 `im_ingress_deployment_routes` v3 的回滚结转。已核验的飞书群与钉钉群（钉钉群绑定前强制完成 1:1 私聊身份核验）按独立于员工固定快照的实时人类受众权限共用同一项目计划、资产、受限知识库与动态视图并在动态中标注来源通道；真实外部平台投递与授权真实接收人签收仍为独立未运行门禁。
- **限额与轮询来自部署配置** — 就绪轮询间隔（`connectionStatusPollIntervalMs`）、启动、发送与关闭超时均为经验证的配置字段。入口限制保留记录数、提示词和回复字节数、消息时效及发送次数。
- **Phase 2 默认安全失败与 SDK 终态失败** — 未配置的卡片接收器、过期操作或畸变载荷安全失败并提示警告。SDK 连接耗尽或永久失败使传输通道进入终态，需要重新创建实例。
- **审批权限显式配置** — 默认运行时不通过 IPC 暴露审批参数。可选交互回答器要求精确的实时请求身份、当前已认证绑定和单次持久决定；带时限的结构化问题交由其他回答器处理或失败关闭。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

位于 `@deepseek-ai/dsh-experimental-*` 下的实验性函数库。

</details>
