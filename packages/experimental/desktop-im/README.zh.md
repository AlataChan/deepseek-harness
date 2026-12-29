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

打开“设置 → IM 接入”，在这台电脑接收私聊并运行任务（连接期间需保持 Octopus 打开）。首次本机飞书接入默认展示零前置配置扫码一键建机器人流程（「飞书扫码一键创建并连接」，支持飞书国内版与 Lark 国际版，通过 `registerApp` 以 `preset: false` 申请 12 项对齐租户权限；未预先填写工作目录或模型时自动创建 `$DSH_HOME/profiles/desktop/im/workspaces/feishu` `0700` 独立专属工作空间并自动读取当前默认服务商/模型，若用户自定义工作目录则在建应用前先检查 `0700` 权限；完成后探测 `bot/v3/info`、`application/v6/scopes` 与 `open_id` 欢迎消息，未激活应用落盘至 `feishu-pending.json` 供原地重试且避免重复建应用，切换期间保留旧机器人直至新连接成功，连上后可通过「保存并应用工作目录与模型」直接修改目录和模型）；原有 120 位引导配对码收纳在折叠区域中，钉钉默认保持两步引导配对（`Client ID（AppKey）` / `Client Secret（AppSecret）`）。填写应用凭证及可选预期私聊 ID，点击「生成配对码」，在机器人一对一私聊发送该 120 位一次性配对码，核对识别出的精确平台 ID（`appId`、`tenantId`、`chatId`、`senderId`），选择本机工作目录、模型服务商和模型后点击「确认并保存绑定」（保存后默认关闭，需手动点击「启用」）。已有授权绑定会展示精确身份 ID、区分「已连接（待首条私聊验证）」与「已连接（已收到首条私聊）」，并提供显式「重新配对」按钮（运行中需先手动「停用」，留空复用已保存密钥仅限同一 App ID）。「手动配置 / 高级设置」保留飞书/Lark 域名选择与完整的 `aria-describedby` 字段提示（飞书取 `header.tenant_key` 或扁平 SDK 事件的 `tenant_key` 并区分管理后台「企业编号」、`message.chat_id`、`sender.sender_id.open_id`；钉钉取 `senderCorpId`、`conversationId`、`senderId`，不要填 `chatbotCorpId` 或 `senderStaffId`）。已由机构常驻服务监听的机器人应走常驻成员房间配对；飞书会将同一 App ID 的每条长连接事件随机发给其中一个在线客户端。 本机安全检查期间可以填写硬件 OpenSSH 签名密钥的本地文件路径，检查通过后才能执行 SSH 操作。

保存或确认设置、可选点击「测试平台连接」，再手动启用渠道。保存手动修改会停用该渠道，需手动重新启用。首次配置必须填写密钥；已保存后留空可在手动保存及同 App 重新配对时保留原值。「测试平台连接」只验证应用凭证与平台认证连接，不接收消息也不调用模型；启用后仍需在授权私聊里给机器人发消息完成往返验证。

连接期间保持桌面应用运行。停用会关闭新消息接入、取消所属 Agent 任务并等待资源释放。已启用状态会在重启后恢复，启动失败会显示错误。配对验证码仅保存在内存中并受可配置的 `pairingTimeoutMs` 期限约束，在匹配、过期、取消、替换或 Host 关闭时释放临时连接；放弃或失败会保留既有已保存设置。现有凭据服务保存密钥，读取配置仅返回密钥是否存在，连接 JSON 不含密钥、配对码、消息正文或钉钉 webhook URL。

“设置 → IM 接入”提供组织接入、本地 AI 员工与常设团队（`document`、`case`、`comms`）的云端发布入口。在“连接我的 Linux 服务器”填写 SSH 登录地址、选择已有密钥文件并核对主机。桌面检查账号权限和现有服务，安装或更新时读取管理员离线提供的服务包，通过签名校验后请本人确认，再提供 Mac 设备登记或续期。原生代理请求 macOS 本人确认并保管短时管理员会话。成员凭邀请接入。勾选文件后即可设置飞书群资料权限。审批通过后若激活失败，可重新打开已批准的申请并重试激活。在员工或团队详情页选择使用范围后即可提交审批。需要随版本附带资料时，展开附件，选择文件夹并勾选具体文件。桌面依次完成本地检查、Linux 校验，再提交至审批收件箱。管理员激活后可继续接入飞书。 同一设备重复提交同一版本、同一可见范围时，会复用待审批申请，可在「待审批」按申请单号查询。

管理员在「设置 → IM 接入」选择签名离线包更新 Linux 服务后，可在「AI 员工 → 机构共享」开启「允许成员直接发布」。成员在自己创建的单个员工的发布页点击「发布给全员」。同事用同一桌面版加入机构，即可在「机构共享」选择员工开始私聊，Linux 使用机构配置的模型回答。每个员工独立上线。管理员可下架某个员工，也可关闭后续直接发布。邀请新成员时，请使用对方设备可访问的机构 HTTPS 地址。已登记的管理员 Mac 会以单飞与有界退避自动恢复已保存的 Linux SSH 隧道，仅在机构实际可达时显示已连接，重启后保持手动断开状态，对设备吊销、主机或证书信任变化及密钥不可用给出定向恢复操作，并在管理员会话过期时于当前操作页现场验证本机后继续执行。在「飞书与高级设置」中，管理员可通过 macOS 原生安全输入框配置、修复或测试云端飞书接入，引导试点成员完成一对一私聊验证码核验并按人授权或吊销访问权限（群成员身份不隐式授予权限），随后直接绑定飞书群。连接测试分别显示凭证、长连接和路由的就绪状态。首次配置前，测试会提示飞书尚未配置，并保留表单中已输入的 App ID。

在「飞书接入与高级」的群结果投递策略里选择「在原群回复正文」，然后确认群绑定。修改已有群的策略时，在原群重新完成绑定验证并确认新策略。测试前，请先为群内每位成员开通飞书访问权限。群内所有成员均可看到完整回复。

在「设置 → IM 接入 → 钉钉接入」，已登记的 Mac 管理员可将已发布并开启 Stream 模式的企业内部机器人接入已保存的 Linux 服务器，授权一个文字私聊。Linux 常驻服务需要已上线且允许该绑定进行已验证私聊的版本。可使用本机配对填写 Client ID、组织、发送人和私聊，也可从同一条机器人私聊事件获取 `senderCorpId`、`senderId` 和 `conversationId`。在 Linux 上启用同一个 Client ID 之前，请先停用本机监听。「配置并启用云端钉钉」通过 macOS 原生安全窗口收取 AppSecret。「测试云端钉钉」检查云端连接，再从授权私聊发消息验证模型回复。

<a id="understand-the-implementation"></a>
## 理解实现

补丁插入 `desktop-im` Host 服务，Client 侧贡献本地化设置页和由应用外层持有的通知。`src/controller.ts` 串行执行配置操作、临时引导配对和连接生命周期，确保单渠道不会并发打开多个本机监听连接。引导配对通过 `createDesktopImPairingTransport` 建立经过真实归一化器的临时 `FeishuTransport` / `DingTalkTransport`，不挂载入站数据库、Agent 循环、卡片通道或外发回复；确认阶段校验 `attemptId` 并严格从服务端匹配态推导绑定身份。`im-feishu/desktop` 提供单用户直接组合，复用 SQLite 收发记录、回执、精确操作者绑定及现有 Session 对账，不开放租户 TCP 服务，也不声明跨 UID 隔离。

配置文件位于 `$DSH_HOME/profiles/desktop/im/`，设置目录由一个桌面 Host 独占，各平台分别持有消息数据库。`src/feishu-qr.ts` 负责 `feishu-pending.json` 持久化暂存、崩溃安全切换回滚及 `0700` 权限预检；飞书默认在 `feishu.json` 中省略 `domain` 字段以保持旧版可读，仅在 Lark 时写入 `domain: 'lark'`。修改授权身份或工作目录会选择独立的消息状态。可在 Host 配置行中设置部署限额、派发间隔、配对超时（`pairingTimeoutMs`）及停机期限。损坏配置会保留并在对应渠道报告。扩展打包其 IM 适配器和存储库，稳定应用默认依赖不引入实验包。

### 远程数据

团队运行时与 Host 同进程时，参与者房间使用可选的 `ctx.imParticipantRoom` 接口。运行时单独部署时，Host 使用配置的 TLS 端点，并在读取任务结果前验证参与者配对。

| 类型 | 含义 |
|---|---|
| `ImChannel` | 飞书或钉钉渠道选择 |
| `FeishuDomain` | 飞书（`feishu`）或 Lark（`lark`）平台域名选择 |
| `ConnectionConfig` | 不含密钥的应用、操作者、工作目录和模型配置 |
| `ImPairingIdentity` | 引导配对期间由服务端推导的应用、组织、私聊与发送者 ID |
| `ImPairingState` | 内存中的配对状态、监听中的一次性配对码、过期时间及已识别身份 |
| `FeishuQrState` | 飞书/Lark 扫码一键注册状态、二维码地址、权限诊断与待激活应用元数据 |
| `BeginFeishuQrInput` | 发起飞书扫码注册所需的工作目录、服务商、模型、可选域名及 `0700` 确认标记 |
| `RetryFeishuPendingInput` | 重试或完成已暂存飞书应用所需的可选工作目录、服务商、模型及 `0700` 确认标记 |
| `BeginPairingInput` | 发起本机引导配对监听的应用凭证与可选预期私聊 ID |
| `ConfirmPairingInput` | 用于提交服务端已识别绑定的匹配 `attemptId` 与本机工作目录、服务商及模型 |
| `ImSnapshot` | 已保存配置、启用状态、密钥是否存在、连接阶段、入站验证状态、脱敏错误类别及可选配对/扫码状态 |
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
| `CloudAuthorizedTaskClient` | 已授权云端任务进度、附件解析状态、来源引用及可访问的不可变交付物列表 |
| `CloudContinuationReferenceClient` | 经 SHA-256 校验的本地拉取元信息，将已导入的云端交付物版本关联回源任务与发布版本 |
| `CloudProjectPublicationRecordClient` | 统一项目审批收件箱的持久化记录，涵盖私聊转群发布、跨项目交接（`handoff:*`）与内容复审（`disclosure:*`），包含载荷绑定摘要、指定审批人清单与送达对账状态 |
| `ProjectPublicationBrokerContextClient` | 为非宿主机原生确认准备的已注册成员端点信任与绑定挑战的一次性 Ed25519 `actionProof` 上下文（不向渲染层暴露原始持有者令牌或设备私钥） |
| `CloudPhaseDReadinessClient` | 版本化 Phase D 业务连接器就绪快照，报告工具挂载状态、提供方无幂等声明、已登记资源、写入计数与实时停用记录 |
| `CloudConnectorWriteClient` | 持久化单字段业务写入记录，含受控投影预览、不可变 `bindingDigest`、审批证明元数据、结算状态与对账审计 |
| `CloudConnectorWriteBrokerContext` | 由 Host 为原生 `admin_broker_confirm_connector_write` 确认准备的固定 TLS 信任锚与一次性 Ed25519 动作证明（不含原始持有者令牌） |
| `CloudProjectAgentIdentityClient` | 不含密钥的项目专用最小权限代理执行身份公开 ACL 与生命周期视图（`active`、`renewal_required`、`disabled`、`revoked`） |
| `CloudTenantScheduleCeilingsClient` | 宿主机管理员配置的租户级定时上限与 Linux 项目调度器开关设置 |

<a id="model-experience"></a>
## 模型体验

通过 [IM 消息服务](../im-feishu/README.zh.md) 间接影响模型，人类提示准入和模型请求由该服务负责。

#### KV 缓存影响

设置操作本身不影响缓存，请求 token 与缓存复用由 IM 消息服务及所选 Agent preset 负责。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 这是单用户桌面连接，不是 Linux systemd 多租户部署。引导配对在本机直接采集精确平台 ID，不猜测显示名也不申请额外通讯录权限，同时保留手动配置用于受管或脚本部署。首版每个渠道支持一个授权私聊及用户组合；本机桌面设置无法检测同一 App ID 下的所有外部常驻监听。通用卡片注册器复用同一个飞书连接；可选的问题功能自行注册回调，不改变普通文字的会话路由。现有工具审批策略继续生效。真实飞书和钉钉应用权限、订阅及端到端私聊往返需通过获授权的线上测试应用验证，无密钥归一化器、传输夹具、RPC 及 WebKit 夹具测试不能证明真实平台往返结果。
- 机构可要求使用高级设置中的硬件 SSH 认证。管理员操作依赖 macOS 原生隔离代理。普通成员设备可加入机构、提交申请并查看已授权结果。
- 云端发布审核支持按文件勾选 `groupReadablePaths` 及按需开启 `enableProjectMaterialTools`。普通已注册成员设备无需静态成员房间配置即可查看已授权任务进度、通过 SHA-256 校验将交付物原子拉取到本地文件夹继续处理（挂载 `ctx.projectWorkspaces` 时同步记录本地续作披露元数据），在 `CloudProjectHubBridge.downloadAssetToLocal`、`CloudPublishStore.stageRelease`、`submitPublicationRequest` 与 `publishSharedEmployee` 间透传权威资产库 `sourceAudienceScope` 与披露审批信息，并提交私聊转群发布、跨项目交接与内容复审申请。被指定的非宿主机项目审批人在统一的 `CloudProjectPublicationInboxSection` 收件箱内通过独立的 Tauri `admin_broker_confirm_project_publication` 原生确认通道凭绑定挑战的一次性 Ed25519 `actionProof` 完成上述三类事项的审批、拒绝或对账（不向渲染层传递原始持有者令牌、不设立第二套审批队列、全程不打开宿主机管理员 SSH 会话），同时在未协商 `includeProjectDetails: true` 时保持旧版 v5 读取方隔离。
- 在「设置 → IM 接入 → 定时任务」中，经 SSH 验证的宿主机管理员通过原生 `admin_broker_privileged_request` 确认配置租户级定时上限与 Linux 项目调度器开关，签发、轮换、续期、停用、重新启用或永久吊销项目专用最小权限代理执行身份，并可紧急停用任意项目定时任务；「设置 → IM 接入 → 钉钉」在允许发起项目群绑定前强制要求该项目已存在生效的 1:1 私聊成员核验授权。指定项目负责人在项目空间内通过 `admin_broker_confirm_project_schedule` 凭一次性 Ed25519 `actionProof` 管理项目定时任务，不持有也不授予宿主机管理权限。
- 在「设置 → IM 接入 → 业务连接器」中，管理员通过隔离的原生 `admin_broker_privileged_request` 确认通道登记或撤销机构批准的飞书多维表格测试资源，绑定、轮换或撤销委托用户或调用方作用域网关凭证（提交后立即清空输入且不回显原始密钥），并按受众实时停用单项连接器能力；审批收件箱在保持 v1–v4 服务端协议兼容的同时展示当前生效连接器授权及 v5 按受众拆分的新增、移除、屏蔽与恢复 `connectorCapabilityDiffs`。已注册成员预览受控投影字段并准备单字段纯文本标记更新，指定审批人通过专用 `admin_broker_confirm_connector_write` 通道凭一次性 Ed25519 动作证明（不传递原始持有者令牌，也不允许成员直接发布）完成审批、驳回或不确定写入对账。真实飞书多维表格平台访问与正式打包发行版验收仍为独立门禁。

<a id="dev-note"></a>
### 开发备注

现有 [IM 服务](../im-feishu/README.zh.md) 负责消息语义。安装验收拒绝引用绝对文件路径的模块导入，包括 Windows 构建路径。[桌面设置设计](../../../.plans/feature-expansion-2026-10-24/desktop-im-settings-design.md) 记录本地执行模型。
