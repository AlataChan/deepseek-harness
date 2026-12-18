# Octopus 本地与自有云双栖项目工作台计划

[English](2026-12-14-octopus-cloud-project-workspace.md) | 中文

## 目标与运行方式

Octopus 提供四视图协同项目空间（动态、计划、任务与资产）、右侧项目配置栏（指令、连接器、常设团队、skill（技能）与定时任务）及跨视图常驻 `@` 输入框，底层依托机构自有 Linux 常驻服务器运行，而非第三方公有云网盘服务。首次启动直接进入主页且不弹出强制选目录或连服务器弹窗，在[工作区](../../packages/workspace/README.zh.md)登记的独立文件夹可立即离线使用。机构按[桌面端云管理](2026-12-09-octopus-desktop-cloud-administration.zh.md)和[云端 AI（人工智能）员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md)接入 Linux 主机后，发布或加入的云项目直接呈现在桌面侧边栏，普通 AI 用户无需接触 SSH 或 Linux 主机运维菜单即可协同。

在同一项目空间内，底部输入框可按任务切换本机执行（由桌面 Companion 访问本地工作区文件与仅存本机的个人凭据）或云端 agent（智能体）执行（由机构 Linux 常驻运行时使用组织模型密钥，合盖休眠后仍继续运行，并打通飞书与钉钉群）。下表前置依赖约束各能力独立推进且避免循环依赖。

| 能力 | 最低前置依赖 |
| --- | --- |
| P0 本地项目工作台 | 独立桌面构建 |
| P1 核心云项目控制中心与单员工执行 | [本地与云端升级](2026-12-01-octopus-local-cloud-upgrade.zh.md)、[桌面端云管理](2026-12-09-octopus-desktop-cloud-administration.zh.md)及[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md)的 B 阶段 |
| 常设团队计划卡片执行 | P1 核心加[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md)已验收的 C 阶段团队启动器（或经显式提前的等效安装态验收） |
| P2 项目常驻定时任务与 IM 群共入口 | P1 核心加[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md)的 C 阶段 |
| 可选飞书多维表格具名记录操作 | [云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md)的 D 阶段及获批测试资源（绝不阻塞 P1 或 P2） |

在独立实现分支上以已审阅的云端员工代码和桌面载体验收修复为基础，记录源码基线及已审阅的计划版本。关闭全部云服务后 P0 仍须可用。P1 扩展 B 阶段的产物存储与项目发布服务，保留负责人审批与实时访问校验。P2 扩展 C 阶段调度器，保留触发历史、重试计数与投递不明挂起。不得另建一套审批收件箱，也不得由两个调度器重复派发同一次触发。

## 能力清单与阶段划分

| 阶段 | 能力 | 验收 |
| --- | --- | --- |
| P0 | 1. 声明式工作区项目配置包 | 按 `WorkspaceId` 索引的项目绑定指令、有序[问知识](../../packages/experimental/desktop-ask-knowledge/README.zh.md)资料库、默认[常设团队](../../packages/experimental/agent-team/README.zh.md)、项目 skill 及所需[凭据引用](../../packages/credentials/README.zh.md)。新会话自动继承不可变的解析引用，且共享项目配置不得选择任意未经确认的本地 `CredentialRef` 或 `CredentialKey` 条目。 |
| P0 | 2. 事务化项目计划看板 | 本地项目 SQLite 存储位于 `$DSH_HOME` 下并按 `WorkspaceId` 索引，具备单调递增 `SCHEMA_VERSION` 与乐观 `expectedRevision` 校验，提供表格与看板视图以及可选开启且带路径安全校验的 `PROJECT_PLAN.md` 导出。自然语言计划工具与界面编辑共同修改同一真源，项目卡片与会话级团队任务板隔离，私密任务标题与链接永不泄露至共享视图。 |
| P0 | 3. 跨视图常驻 `@` 输入框与作用域权限隔离 | 单一输入框在动态、计划、任务和资产间常驻，将引用统一序列化为规范的 `@asset`、`@todo`、`@expert` 与 `@skill` 事件，并提供映射到同一规范事件的中英文本地化输入别名。提升后的文件系统与命令授权按[权限预设](../../packages/interaction/permission-presets/README.zh.md)限定于单任务或单工作区且带过期时间，由操作系统与运行时沙箱强制执行并在跨工作区及过期恢复时拒绝。 |
| P1 | 4. Linux 项目控制中心与受限按需资产库 | 每个云项目拥有隔离的单项目状态、草稿、索引与临时根目录、受限项目工作进程，以及依托 Linux 存储或受限对象存储的无头 `octopus-kb`（`wiki/INDEX.md` 与全文检索）。已登记设备远程查询计划与知识库，按需拉取或回传带摘要校验的单文件并执行原子 `expectedBaseDigest` 校验，不做全目录同步。 |
| P1 | 5. 默认私密任务、统一披露策略与双轨连接器 | 本地与云端会话均默认私密且原始对话历史保留在源主机；流转导出、资产上传、直接发布、员工附件与衍生内容适用同一披露策略，受限源资料未经符合条件的显式发布审批始终保持受众限制。个人[凭据](../../packages/credentials/README.zh.md)仅存本机，进入多人协作时在 `ctx.credentials.resolve()`、`ctx.credentials.readRecord()`、`ctx.credentials.modifyRecord()`、令牌刷新、继承 `env` 及 dotenv 来源前阻断，Linux 公共连接器记录脱敏管理员审计日志。 |
| P1 | 6. 可指派 agent 的计划卡片与门控 D 阶段记录操作 | 计划卡片通过经过认证的项目任务受理路径指派给成员或已发布云端员工（且在 C 阶段启动器验收后支持常设团队 `document`、`case`、`comms`），执行绑定不可变卡片载荷的幂等 `(projectCode, assignmentId)` 任务。可选飞书多维表格集成仅在[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md) D 阶段验收后挂载，严格限于单条授权记录读取与单字段审批更新，暂缓通用或双向表格同步。 |
| P2 | 7. 归属项目的 7x24 云端定时任务与 IM 群共入口 | 持久化的单项目定时任务注册在 Linux [定时投递](../../packages/experimental/im-feishu/src/scheduled-dispatch.ts)，以独立最小权限的项目 agent 身份运行，向获授权项目成员同时公开该定时任务项目 agent 身份与执行历史，并具备触发去重、持久重试与 token 熔断及跨重启的投递结果不明挂起。经验证的飞书与钉钉群指令在配置的新鲜度窗口内（`projectSyncFreshnessMs`，默认经推送或仅打开时有界轮询 `<= 5000 ms`）并配合显式刷新对账更新同一计划看板、资产库与动态流。 |

## 角色权限分离、manifest（元数据清单）版本与单调撤权

| 角色 | 获授权操作 |
| --- | --- |
| 已登记成员 | 通过[管理 TLS](../../packages/experimental/im-feishu/src/admin-tls.ts) 使用 Ed25519 设备证明与可撤销设备凭据，经固定证书 HTTPS 执行项目只读查询、计划变更、按需资产拉取回传、私密云端任务与导出提交；只读参与者任务室凭据保持独立且不可写。 |
| 指定项目负责人 | 独立的项目发布与流转审批收件箱，以及在租户上限内创建、修改、停止单项目定时任务、调整收件人与步数／重试／token 预算，通过绑定确切任务、版本、内容摘要与目标的原生确认执行；不授予任何主机管理权限，并拒绝未获指定的主机管理员批准项目内容。 |
| SSH 验证主机管理员 | 通过[桌面发布审核](../../packages/experimental/desktop-im/src/client/ResidentPublishPanel.tsx) 执行主机登记、部署审批、激活、回滚、特权连接器与模型配置、租户级定时任务上限、Linux 定时派发器启用、独立项目 agent 执行身份的签发／轮换与续期、项目定时任务或身份紧急停用以及实时能力停用。 |

在[部署存储](../../packages/experimental/im-feishu/src/cloud-deployment-store.ts)、[常驻执行服务](../../packages/experimental/im-feishu/src/runtime-service.ts)、[运行时插件](../../packages/experimental/im-feishu/src/runtime-plugin.ts)与[工具门控](../../packages/experimental/im-feishu/src/task-tool-gate.ts)实现唯一共享的服务端权限解析器，在受理、模型工具列表、工具执行、发往提供方前的派发、重试、分片下载、结果投递、后续上下文复用及缓存视图刷新全链路对锁定 `audienceScope`、当前项目成员资格、当锁定 `audienceScope` 为 `narrow` 时的显式白名单成员资格（白名单为空时失败关闭，除私密任务所有者对其本人私密任务单独获授权的访问外不存在任何隐式豁免）、已验证身份绑定（渠道私聊绑定与 Ed25519 设备证明）、实时参与者与未撤销设备授权、席位权限、路由绑定及资源可见性取交集。私密任务所有权仅从经认证调用方身份与服务端持有的持久任务记录推导；明确禁止调用方传入的 `requesterMemberId` 声明、显示名称或仅凭版本授权建立私密任务访问，在持久受理固定记录携带 `audienceScope`，且即便缺少静态 `TaskAuthority` 仍拒绝越权访问，覆盖私密任务标题、链接与元数据。

为项目成员资格及员工能力或受众授权维护持久的单调授权序号，并将派发预留、审批与已受理任务绑定至对应授权序号。将撤权与派发预留串行化，在发往提供方前、重试、上传发布及后续上下文复用前立即复核授权，移除成员时清除或隔离既有 `authorizedProjects` 以防重邀进其他项目时复活已移除项目权限，立即失效陈旧邀请与审批，并抑制在途结果投递与复用。恢复权限须经新提交且显式申请恢复同一能力与受众的版本，在停用序号之后获批并激活，且仅适用于锁定到该新获批版本的新任务，绝不重新批准旧版本或复活陈旧预留、已失效的审批或已抑制结果。

在[发布 manifest](../../packages/experimental/im-feishu/src/cloud-release.ts) 中使用协商式 `v6` 表达项目授权。保留[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md)中的 `v1` 与 `v2` 发布、`v3` 网页授权、`v4` 工作流及 `v5` 连接器授权，以及各版本中空 `requiredTools` 对应的原有角色权限上限。提交请求和巡检、状态、能力、版本列表响应均须协商。旧版严格解析客户端须能读取混合存储中的兼容条目，且不得批准或激活无法表达的授权。拒绝在 `v1` 至 `v5` 中使用项目字段，并在发送前拒绝不受支持的提交。`v6` 中缺失或为空的项目授权默认不增加任何工具。组合功能时分别核验网页、工作流、连接器与项目支持。服务器可在未启用可选 C 或 D 阶段能力时声明支持 `v6`。须测试该配置，并拒绝未经验证的组合，禁止静默丢弃字段。每个发布版本均冻结指令、技能版本、工具、快照摘要与代次。

激活与回滚均须复核实时撤权，且不得解除现行撤权。各 SQLite 域独立于 manifest 管理版本。执行后继迁移或持久化任何后继格式记录或撤权时，原子推进 `units.version` 或写入旧二进制拒绝的等效持久标记。在新建和原地升级两类含数据存储上验收降级，覆盖 [Linux 安装器](../../scripts/linux-release/octopus-linux-install.mjs)的自动回滚路径。旧二进制必须无条件拒绝运行。仅经操作员确认的升级前备份恢复才可恢复服务，同时保留所有已确认撤权并报告须对账的新记录。

## 桌面端与 Linux 常驻端架构分工

### 工作区能力 seam、状态中心与受限 Linux 资产库

将项目工作台建模为完整的 Cordis 能力 seam（`Service Definition`、本地与云端 `Service Providers` 以及界面与工具消费方 `Consumers`），所有注册均绑定 `ctx.effect()` 的 dispose（资源释放）。遵循[工作区细则](../../packages/workspace/workspace/README.zh.md)：目录登记不建立目录所有权，本地项目 SQLite 存储位于 `$DSH_HOME` 下并按持久 `WorkspaceId` 索引而非落在用户目录旁，移除工作区不触碰用户文件，重新添加同一目录生成全新项目身份且不继承旧状态，可选 `PROJECT_PLAN.md` 导出须经用户显式开启并做符号链接、路径校验、确定性重建与外部编辑对账。项目计划卡片与会话级[常设团队](../../packages/experimental/agent-team/README.zh.md)任务板严格分离；云项目以 Linux 项目控制中心作为动态与计划的唯一事务写入端并通过 `expectedRevision` 校验，桌面端仅缓存只读投影。

除单项目 SQLite 外，在[常驻 IM 服务组合](../../packages/experimental/im-service-bundle/README.zh.md)下使用独立的租户及单项目受限工作进程身份、分离的单项目状态、草稿、索引与临时根目录、受限对象存储前缀与凭据、资源配额以及认证 IPC 隔离 Linux 云项目，并保留独立入口归属与唯一租户部署写锁。在签名 Linux 发布包中打包[问知识](../../packages/experimental/desktop-ask-knowledge/README.zh.md)的无头 Linux 提供方与经过审核的转换器依赖闭包，文档解析在受限单项目工作进程内完成严格类型与大小校验、有界分片上传、按摘要寻址的不可变版本与原子 `expectedBaseDigest` 发布。

区分已登记成员直接访问资产库与已发布员工执行：员工检索在查询与投递时将不可变的已发布文件或版本授权与调用方及受众的实时源权限取交集，覆盖检索、读取、导航、邻域链接、引用与合成 Wiki 页面，确保新上传的资产文档绝不越出员工获批快照，并拒绝源自未获授权、已撤权或 `source-removed` 源资料的保留 Wiki 正文、引用、导航与邻域链接，而不仅依赖 `source-removed` 标记。在最终 `expectedBaseDigest` 提交时重新鉴权上传以拒绝陈旧或已撤权提交，保留付费 Wiki 增强的 token 上限审批与 `source-removed` 失效标记，并经[本地与云端升级](2026-12-01-octopus-local-cloud-upgrade.zh.md)的已登记设备 HTTPS 暴露 `project_plan_query`、`project_plan_mutate`、`project_kb_retrieve`、`project_kb_read`、`project_asset_pull` 与 `project_asset_push`。

### 双栖任务受理、统一披露策略与凭据门控

在[常驻执行服务](../../packages/experimental/im-feishu/src/runtime-service.ts)定义独立于 IM 入口投递键与无工具共享员工聊天的认证项目任务受理路径，按 `(tenantId, projectCode, publishedTargetId)` 建立独立于既有单一 IM `current` 部署指针的权威活动目标解析。激活将后续新指派路由至已激活版本；取代将新指派路由至后继版本，同时已受理任务在遵守实时撤权检查的前提下继续按锁定版本执行，对已受理 `(projectCode, assignmentId)` 的幂等重试对账并返回既有已授权任务引用与状态而不按新版本重复派发；撤回立即阻断新指派，并抑制锁定至该目标的已受理任务的工具派发、结果投递与上下文复用；回滚在将新指派路由至经验证的旧版本前按实时撤权状态复核，绝不解除现行撤权且已受理任务仍受其锁定记录与实时撤权约束；崩溃恢复按 `(projectCode, assignmentId)` 确定性对账待处理的计划写入与运行时受理记录。解析已发布员工与[常设团队派发目标](../../packages/experimental/im-feishu/src/dispatch-target.ts)（`document`、`case`、`comms`）并锁定不可变席位与模型绑定，拒绝载荷变更时复用同一 `assignmentId`，验证安装态团队启动器就绪后才宣告团队支持，同时保留直接发布入口拒绝可选工具授权与共享员工聊天保持无工具两项约束。

按[本地与云端升级](2026-12-01-octopus-local-cloud-upgrade.zh.md)将原始对话历史保留在源主机，并对流转导出、`project_asset_push` 上传、直接发布、员工附件与衍生内容执行同一披露策略。任何受限源资料未经符合条件的显式发布审批始终维持其受众限制，经本地修改的接续产物通过 `project_asset_push` 或任意分享路径回传时即使目标受众未变也须重新经过发布审批，且在上传前直接拒绝无法核验或未获授权的分享，而不依赖警告提示或密钥扫描兜底。流转以显式审批、绑定摘要的不可变导出包执行，限定可导出字段（获批摘要、选定版本化产物与获准引用），剔除凭据、个人连接器原始输出与本地私密路径，确认前展示绑定摘要的脱敏预览，支持取消与脱敏审计日志，并在投递前及后续每次读取重新核验收件人与实时源资料可读性。

在[凭据](../../packages/credentials/README.zh.md)的 `ctx.credentials.resolve()`、`ctx.credentials.readRecord()`、`ctx.credentials.modifyRecord()`、授权许可、令牌刷新与提供方派发前强制执行任务级凭据门控，在授权单人本地任务之外阻断来自本地文件、已存授权记录、继承 `env` 及 dotenv 回退的个人连接器票据。任务转入多人协作时立即失效在途个人授权、取消排队与在途个人连接器调用及派生的 subagent 或队友席位，并隔离迟到响应使延迟返回的个人结果绝不进入共享上下文、缓存或产物；共享项目配置未经本机用户显式确认不得选择任意本地 `CredentialRef` 或 `CredentialKey` 条目，且依据[权限预设](../../packages/interaction/permission-presets/README.zh.md)将提升后的文件系统与命令授权限定为带过期时间的单任务或单工作区授权并由操作系统与运行时沙箱强制执行。

将 `P2` 门控在[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md) C 阶段之后，扩展 C 阶段的持久调度器，引入由指定项目负责人在主机管理员租户上限内管理的持久单项目定时任务记录、认证桌面 CRUD、经独立入口投递且采用租户唯一 `dispatchId` 与项目级触发键 `(tenantId, projectCode, dispatchId, occurrenceAt, manual)` 的已注册项目派发器、持久步数／重试／token 上限及跨重启持久保存且禁止自动重放未决发送的投递不明挂起。SSH 验证主机管理员负责签发、轮换与续期独立项目 agent 身份：移除定时任务的人类创建者后，归属项目的活动定时任务继续在该身份下保留运行，同时立即撤销被移除创建者的管理与收件权限；项目撤权或目标撤回立即暂停定时任务并阻断受理、执行与投递；独立停用或撤销专用项目 agent 执行身份即使在项目、目标与收件人仍获授权时也立即阻断受理、执行与投递（含在途触发与重启恢复）；委托过期则暂停新触发受理并显示需续期状态直至续期；收件人变更对已受理触发保留收件人漂移拒绝直至重新审批，并在每次触发受理、执行与投递时复核实时授权；先完成[钉钉](../../packages/experimental/im-dingtalk/README.zh.md)私聊挑战身份验收再开放群成员核验、群路由与主动或延迟适配器，并将可选飞书多维表格集成限定为 D 阶段经审核的单条记录读取与单字段更新（含预览、不可变审批、幂等键与写入结果不明对账）。

### 回放重建、持久化迁移与桌面分发约束

凡既有事件无法完整重建的模型请求，均须写入必需且不可忽略的 `SessionEventMap` 事件以保留确切渲染后的模型可见输入（渲染后的项目指令、渲染后的 skill 正文与解析后的 `@` 实体内容，而非仅存摘要），将 `ignorable: true` 严格保留给可安全丢弃的诊断或界面元数据。维护有序 `askKnowledgeBindings` 列表（跨实时与持久化会话支持去重追加、显式重排与单库 `unbind(libraryId)`），同时保留既有单资料库日志（`ask-knowledge/bound` 与 `ask-knowledge/unbound`）回放；既有 `askKnowledgeBinding` 确定性投影 `askKnowledgeBindings` 顺序中首个剩余绑定资料库（为空时投影 `null`），知识工具接受可选的已绑定 `libraryId`（省略时按顺序检索全部已绑定资料库并返回带库标识命中结果，强制按 `(libraryId, sessionId, turnId)` 回执隔离校验 `read` 与 `lookup`，拒绝跨库或未绑定调用，且保障源文件修改或删除后的确定性回放）。

回放既有 `ask-knowledge/bound` 时替换当前绑定，遇到 `ask-knowledge/unbound` 时清空，包括连续绑定不同资料库的历史。使用独立的必读事件记录有序变更，新增绑定以当前投影为起点。重启后测试新旧事件混合历史。每次执行提权操作前及恢复会话时重新核验当前工作区身份与授权有效期，覆盖委派任务。无法提供隔离时拒绝提权。项目快照不得包含凭据或权限授权。

凡各阶段涉及非平凡的人类可见、模型可见或协议可见变更，均须提供无密钥回放快照、同步更新适用的 TypeScript 与 Python SDK 预期输出、按[持久化类型变更审查](../cookbook/reviewing-persistence-type-changes.zh.md)补齐双语持久化确认记录及单调 SQLite `SCHEMA_VERSION` 迁移。保持无弹窗首屏启动、项目视图懒加载、经 `verify-client-ui-i18n` 与挂载本地化测试验证的类型化中英文界面词典、[团队协同界面](../../packages/experimental/client-ui-agent-team/README.zh.md)仅打开时 1.5s 软刷新、`desktop-profile-plugins` 锁定与 harness 依赖闭包校验，以及实测压缩安装包增量预算（桌面 DMG/EXE 遵循 `<= 15 MB` 阈值，Linux 包相对基线发布构建控制在 `<= 25 MB` 增量内并对照 [Linux 发布包构建器](../../scripts/linux-release/build-linux-release-bundle.mjs) 报告的 `bundleBytes`，超出须由发布负责人在交付记录中显式批准）。

## 分阶段实施与反例验收

1. **P0 — 本地项目工作台**：实现本地项目能力 seam、按 `WorkspaceId` 索引的 SQLite 计划存储、可选 `PROJECT_PLAN.md` 导出、规范 `@asset`、`@todo`、`@expert` 与 `@skill` 输入框及中英文本地化输入别名、有序多资料库问知识绑定，以及单任务或单工作区带过期时间的权限。通过聚焦单元测试、`test:coverage`、`verify-client-ui-i18n` 与挂载本地化检查、无密钥快照与 TypeScript 及 Python SDK 投影检查、确定性既有 `askKnowledgeBinding` 投影与多资料库检索顺序及源文件修改或删除后的回放、跨资料库回执拒绝、会话恢复时拒绝过期权限、跨工作区权限拒绝、工作区移除与重加隔离，以及打包版桌面启动、闭包与安装包增量验证。
2. **P1 — Linux 项目控制中心与双栖执行**：实现 `v6` 请求与响应协商项目授权、唯一服务端权限解析器、单调成员与能力撤权序号、三条分离角色授权路径、Linux 单项目工作进程与文件系统隔离、无头 Linux `octopus-kb` 资产库及 `expectedBaseDigest` 回传、多项目权威活动目标受理、统一披露策略与审批式不可变流转导出，以及解析前个人凭据阻断，在可丢弃 macOS 桌面与签名 Linux 环境使用两位独立授权成员身份按四组验收：
   - **授权与撤权**：验收伪造 `requesterMemberId` 所有权与复制任务标识、跨身份体系不匹配、有效绑定但缺少活动项目参与者授权、活动成员名下已撤销设备、在参与者授权有效且缺少静态 `TaskAuthority` 时对空窄受众白名单及不匹配白名单均予以拒绝、被移除成员重邀进项目 B 时仍被项目 A 拒绝、预留与发往提供方之间撤权、陈旧审批激活与回滚拒绝、仅经新提交并获批版本实现的重启恢复、缓存历史复用拒绝，以及未获指定的主机管理员审批项目发布被拒绝。
   - **隔离、兼容与降级**：验收跨租户与同租户跨项目文件系统拒绝、混版本桌面在含数据存储上巡检并拒绝不支持的 `v6` 授权，以及在新建与原地升级两类含数据存储上的无条件失败关闭二进制降级与操作员备份恢复，覆盖 [Linux 安装器](../../scripts/linux-release/octopus-linux-install.mjs) 自动回滚路径与 `bundleBytes` 闭包增量核验。
   - **披露、资产传输与凭据**：验收经本地修改的接续产物即使目标受众未变也须重新经过发布审批、协作前已获取的个人连接器输出在 `project_asset_push`、直接发布、员工附件、流转导出与衍生内容全路径均被阻断披露、变更流转摘要或目标被拒绝、新上传资产文档被排除在已锁定员工快照之外、未获授权或 `source-removed` 保留 Wiki 正文拒绝、分片上传中断恢复、分片上传完成后但在最终 `expectedBaseDigest` 提交前撤权使新资产版本不可见且旧版本保持不变、下载中途撤权丢弃未完成本地导入、并发 `project_asset_push` 冲突拒绝、转协作时跨 `CredentialKey` 记录与继承 `env` 及派生席位取消调用并隔离迟到完成，以及共享计划与动态投影隐藏私密任务元数据。
   - **目标生命周期与可选挂载**：验收 `(tenantId, projectCode, publishedTargetId)` 激活、取代（保留锁定任务及幂等 `(projectCode, assignmentId)` 重试）、撤回抑制、回滚复核及崩溃恢复；常设团队卡片执行在 C 阶段启动器或经显式提前的等效验收完成后挂载，可选 D 阶段飞书多维表格读取与单字段更新仅在 D 阶段验收后独立挂载（绝不阻塞 P1 或 P2，启用时一并验收 D 阶段无权访问、篡改载荷、过期审批与写入不明检查）。
3. **P2 — 项目常驻定时任务与 IM 群共入口**：在 P1 核心与[云端 AI 员工能力扩展](2026-12-13-octopus-cloud-employee-capabilities.zh.md) C 阶段均通过验收后，通过 Linux [定时投递](../../packages/experimental/im-feishu/src/scheduled-dispatch.ts)与[调度器](../../packages/schedule/README.zh.md)（运行于[常驻 IM 服务组合](../../packages/experimental/im-service-bundle/README.zh.md)）挂载持久单项目定时任务，并将经过验证的[桌面 IM](../../packages/experimental/desktop-im/README.zh.md)飞书与[钉钉](../../packages/experimental/im-dingtalk/README.zh.md)流程接入同一项目计划看板、资产库与动态流。验收所有桌面客户端退出后的定时任务执行、项目级 `(tenantId, projectCode, dispatchId, occurrenceAt, manual)` 触发去重、未获授权的定时任务管理拒绝、创建者移除后保留项目定时任务同时撤销创建者管理与收件权限、项目撤权与目标撤回暂停定时任务、项目／目标与收件人仍获授权时独立停用项目 agent 执行身份阻断受理／执行／投递／在途触发及重启恢复、委托过期中止新受理、已受理触发的收件人漂移拒绝、并发撤权期间重启、重试与 token 熔断中止及跨重启不自动重放的持久投递结果不明挂起、钉钉先私聊后群聊分步验收，以及脚本化与获授权真实群聊往返对照真实收件回执与配置的 `projectSyncFreshnessMs` 新鲜度对账。

## 评审、实现与交付

Gemini Carbon High 审阅本计划并给出 `ACCEPT` 或附章节引用的修改意见，Codex 独立审阅同一修订版；仅在两方均对同一修订版明确给出 `ACCEPT` 后方可开始实现。Gemini Neon XHigh 在独立 `worktree` 按已接受阶段实现，提交不可变代码版本标识、测试及待验收项。Gemini Carbon High 独立验证各候选版本，随后由 Codex 对同一候选版本独立复核关键路径并给出 `ACCEPT`。

各阶段交付已实现能力、执行命令及结果、跳过或受阻检查、候选产物身份，并分别报告源码、安装版 macOS DMG 与签名 Linux 包，以及真实试点证据；缺少环境的强制安装态或真实试点检查明确保持 `pending`。生产变更、对外发送、分支合并和线上部署均为独立授权的发布操作。
