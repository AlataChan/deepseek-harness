# octopus_DSH 升级：IM 可达的常驻智能体与多人使用

[English](2026-11-28-octopus-im-resident-agents-and-multi-person-use.md) | 中文

**状态**　已通过约定的双人飞书试点验收，运行环境为 Docker Desktop 的 Linux 容器，验收时关闭章鱼桌面端。双进程基线及可选的 M1–M4 改动已合入本地 `master`。独立的青禾三方基准评估已完成。 [渐进式实施方案](2026-11-29-octopus-gateway-flow-and-praisonai-reference.zh.md)

## 概述

用户可以在飞书上把工作交给具名智能体、核查工作流或常驻团队，关闭桌面端，再用手机查看状态或接收结果。任务由 Linux 运行时执行。首版在 Mac 开机和 Octopus 桌面端关闭的条件下，使用 Docker Desktop 验收并发布已安装的飞书常驻核查清单，随后按里程碑逐步改进上下文范围、共享卡片交互与单步持久恢复。

首个场景是生成项目申报缺项清单。操作人在飞书单聊发起请求，收到包含任务编号、接单智能体、项目名称与锁定快照版本的接单回执，遇到追问时直接在聊天中答复，并在手机上阅读引用锁定快照版本的缺项清单。记录手机端完成率、返回桌面和催查状态的次数，以及中断后的恢复情况。50 至 100 人仍是后续待验证的组织规模。

## 产品设计

- 首套部署使用一个飞书应用并统一背后的目标契约（`DispatchTarget`：`Agent | StandingTeam | Flow`）。先运行已交付的核查智能体与常驻小队路由，在接单回执中展示任务编号、目标、项目与锁定的快照版本。仅当高频切换确需独立管理凭据和流量时，再评估每智能体独立飞书应用。
- 将个人的连续 1:1 单聊会话（`按(目标, 已验证人员)`）与每次核查或团队运行身份（运行号、锁定快照版本、私有输出目录）严格分离：纯文本自动作答仅绑定该单聊中唯一未消费的活动追问（显式新建任务请求绕开自动作答），`/new` 轮换单聊对话上下文并取消未决对话追问而不破坏后台运行中的独立任务（明确回显在途运行号），引用已消费、已过期或已取消问题的回复一律失败关闭。 [席位模型路由](2026-11-24-octopus-standing-team-routing.zh.md) · [常驻团队新任务设计](2026-11-25-octopus-standing-team-new-work-design.zh.md)
- `M0` 在 Docker Desktop 的 Linux 容器中交付已合入的双进程常驻配置（`im-ingress` + `tenant-a-stage1` / `stage3`，启用 `systemdListenFd` 与 `releaseOnDisconnect: true`）；`M1` 在 `im-feishu` 与 `im-service-bundle` 内（通过 `dsh --profile` 启动）新增可选的单守护进程服务端候选供实测对比并保留 `M0` 回滚。通过受权限保护的 Unix 运维套接字提供脱敏正文和工具参数后的只读健康、账本与出站状态检查，用户成果统一经由飞书交付而不依赖无个人身份的浏览器 Cookie。 [应用启动架构](../architecture.zh.md) · [常驻 IPC 配置](../../packages/experimental/im-feishu/src/runtime-plugin.ts) · [浏览器认证](../../packages/client/connection/src/browser-auth.ts)
- 延续已合入试点的带版本只读规程、指定飞书群 `@` 派工、TLS 认证桌面端协作现场（Participant Room）及双人管理者审批发布能力。将群触发任务的完整成果改为回传发起人私聊属于显式可选策略（`M4`），启用前须先核验发起人的已绑定私聊（缺失绑定时失败关闭或仅返回私聊配对提示，绝不将私密细节发入群内）。私聊与个人记忆保持私密。

## 当前 master 现状与依赖

- 已合入主干的飞书常驻配置（`tenant-a-resident` 及 `tenant-a-stage1` 至 `stage3`）已采用 `systemdListenFd`（`Accept=no`）与 `releaseOnDisconnect: true`，`im-ingress` 重启或断连不会中断在途轮次，并已在 Docker Desktop Linux 环境中通过私聊核查清单、指定群 `@` 团队任务、固定 TLS 桌面端协作现场配对/撤权及管理者审批群发布验收；`M0` 使用已打包的候选版本在 Docker Desktop 中接通真实飞书并在关闭 Octopus 桌面端的条件下验收。 [常驻 IPC 配置](../../packages/experimental/im-feishu/src/runtime-plugin.ts) · [阶段 1 配置样例](../../packages/experimental/im-feishu/examples/profiles/tenant-a-stage1/cordis.patch.yml) · [IM 运行时与限制](../../packages/experimental/im-feishu/README.zh.md)
- 当前 `master` 上 `approval-broker.spec.ts` 全部 12 项测试（含全部 6 个 PTC 用例）均已通过；但 [session-decisions](../../packages/experimental/session-decisions/src/service.ts) 的飞书卡片桥接仍直接注入桌面专属 `desktopIm`，真机可读飞书审批卡片及重启后针对当前确切挂起工具调用的审批重验仍是 `M2` 待交付工作。 [PTC 审批测试](../../packages/experimental/im-feishu/tests/approval-broker.spec.ts) · [持久问题](../../packages/experimental/session-decisions/README.zh.md)
- `assistant-registry` 已支持通过 `enableMemoryInjection: false` 在共享常驻配置中关闭环境级 profile/team 记忆注入，但 `ScopedSessionQueryAdapter.resolvePermittedSessions` 在传入 `allowedSessionIds` 时仍会并入同一 `profileId` 的全部会话，共享智能体启用召回前必须改为按已验证人员权限收敛查询。 [能力策略](../../packages/experimental/assistant-registry/src/index.ts) · [范围检索适配器](../../packages/experimental/assistant-registry/src/cursors-usage.ts)
- `WorkflowEngine.start()` 运行由调用方持有的在线脚本且无持久化单步恢复接口，`maxActiveSubagents` 仅限制单个可续接父树而不限制共用模型账号速率。线性单步恢复（`agent-flow`）与模型账号级限流均在此边界之上构建。 [工作流接口](../../packages/workflow/workflow/src/index.ts) · [当前任务创建](../../packages/experimental/agent-team/src/index.ts) · [子智能体容量](../../packages/subagent/subagent/README.zh.md)

## 执行与授权

### 会话身份与运行身份分离及出站投递策略

保留单射投递键用于去重，并将每人的连续单聊会话（`按(目标, 已验证人员)`）与每次核查或团队运行记录（运行号、发起人 `(idType, id)`、目标、锁定的项目快照版本、私有输出目录、预定收件人及执行会话；团队运行还在创建 Lead 与席位前持久化预约解析后的席位路线）分离。群聊路由使用独立的 `按(目标, 群, 话题)` 会话，防止个人单聊历史混入群上下文。

受理状态与运行记录落盘后再发送接单回执。将获准项目解析为管理员发布的只读服务端快照目录，并为每次运行分配独立的持久输出目录。运行状态按排队中、进行中、等补充、完成、失败、取消、中断或结果未知记录，最终成果提交后再排入出站队列。

发送状态与执行状态独立记录，发送前再次核验发起人与受众当前权限，已撤权则停止发送并记录原因。自动重试**仅用于**明确传输/接口拒绝或提供方支持幂等重试的情形；当崩溃或断连导致平台送达结果未确认时，**包括 1:1 单聊在内一律保持 `uncertain` 挂起待对账或运维处理**（仅在经审计的对账或人工触发重发时附加 `[恢复补发]` 标记）。 [现有投递策略](../../packages/experimental/im-feishu/README.zh.md) · [出站队列](../../packages/experimental/im-feishu/src/owner-notice.ts)

### 身份、数据与发布

用 `(provider, app, tenant, idType, id)` 绑定内部人员并与单一 `chatId` 解耦，姓名仅作显示。受理与恢复时对发起人授权、部署策略、目标策略和锁定的项目快照取交集，在子运行、工具、审批、历史召回（`ScopedSessionQueryAdapter`）和重试中贯彻该权限，并在共享常驻配置上保持 `enableMemoryInjection: false`。 [飞书用户身份](https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/introduction)

采用管理员在 Linux 上发布的只读项目快照，按运行锁定快照版本，并通过规范化 `realpath` 读写白名单（及子进程所需的 Linux `bubblewrap`/Landlock 沙箱）将草稿限制在单次运行私有输出目录内。首批版本禁用通用 shell、个人连接器及飞书文件附件直传。

日常主机运维检查通过受权限保护的 Unix 套接字提供健康状态、生命周期账本和出站计数，并隐去消息正文与工具参数。管理者审批发布继续绑定确切已完成的源结果摘要与经核验的内部目标群受众（发送前复核群成员及单一机器人约束）；对群任务启用私聊交付完整结果前，明确实现发起人缺少已验证私聊绑定时的失败关闭或配对提示。

### 澄清与审批

在 `session-decisions` 与服务端 IM 之间共享 `CardChannel` 通道，严格区分追问作答与工具审批两类一次性动作。待决问题跨重启持久化并结束当前提问轮次；纯文本自动作答严格绑定当前单聊唯一未消费的活动问题，显式新任务请求绕开自动作答，`/new` 干净轮换对话上下文，引用已结案问题的过期回复一律拒绝。

每张持久工具审批卡片绑定已验证发起人、运行号、请求号与确切工具调用并展示脱敏可读摘要。守护进程重启后，中断的审批必须针对**当前确切挂起的工具调用**重新对账或重发卡片，绝不凭重启前的旧卡片点击直接恢复执行工具。 [审批记录](../../packages/experimental/im-feishu/src/approval-actions.ts)

## 交付阶段与里程碑映射

### 阶段 0 / `M0`：已合入试点的 Docker Linux 基线验收发布

将已打包的双进程常驻配置（`im-ingress` 和 `tenant-a-stage1`）部署到全新的 Docker Desktop Linux 容器中。保持 Mac 和 Docker 运行，关闭 Octopus 桌面端。另行部署到独立常开 Linux 主机属于后续可选的运行验证。真机验证手机到 Linux 的飞书核查清单往返、接单回执字段、管理员快照刷新、WebSocket 断连恢复、`im-ingress` 重启（`releaseOnDisconnect: true`）、等待追问期间的运行时重启及 `uncertain` 出站挂起；无宿主阻塞项则不改产品逻辑，直接发布常驻 Linux 基线版本。

### 阶段 1 / `M1–M3`：可选单守护进程、共享交互通道与线性单步恢复

- **`M1`（可选单守护进程候选）：** 在 `im-feishu` 与 `im-service-bundle` 中（通过 `dsh --profile`）加入可选单守护进程配置、`sd_notify` 就绪与看门狗、`RestartPreventExitStatus=78`、非正常退出哨兵及脱敏 Unix 运维套接字；与 `M0` 实测对比部署步骤、RSS 内存、故障恢复与凭据隔离，保留 `M0` 随时回滚。
- **`M2`（共享卡片通道与真机审批）：** 解耦 `session-decisions` 对 `desktopIm` 的依赖，落实单聊与运行身份分离、`/new`、过期引用拦截及按人收敛的 `ScopedSessionQueryAdapter`，完成真机可读飞书审批卡片与重启后挂起调用重验验收。
- **`M3`（线性可恢复核查清单）：** 在 `WorkflowEngine` 之上交付 `packages/experimental/agent-flow` 单条带版本线性核查清单，验证**单步已产出结果但检查点尚未提交前崩溃**的恢复行为（复用已提交步骤、重验锁定快照权限、挂起不明副作用），并在发布路径外运行与独立 `praisonaiagents 1.8.4` 的清河三方基准对比。 [渐进式实施方案](2026-11-29-octopus-gateway-flow-and-praisonai-reference.zh.md)

### 阶段 2–3 / `M4`：群转私聊可选策略、Linux 多人试点、定时投递与诊断

约定的双人 Linux 试点已验收常驻团队排队（`tenant-a-stage2`）、指定飞书群 `@` 派工、TLS 桌面端协作现场和阶段 3 管理者审批群发布。群任务完整结果回传私聊的可选策略已覆盖已绑定与未绑定的发起人，并通过首次私聊配对和项目授权审批实测。定时投递通过 Linux 安装态测试，五层诊断摘要通过内部 macOS arm64 安装包验收。3 至 5 人的实测留作后续规模验证。 [飞书消息事件与权限](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1)

## 后续决策

- 通用分支与循环语法待线性核查清单之外的第二个工作流确有需求时再加入 `agent-flow`；飞书文件附件直传待试点证明确有高频手机补件需求后再引入。个人连接器、跨人共享执行会话与宽泛私聊历史检索须另行设计凭据归属与撤权机制后再评估。
- 面向个人的浏览器成果链接、飞书/钉钉之外的 IM 渠道、Tauri 通用远端 Host 直连（已限定范围的 TLS 协作现场除外）、每智能体独立飞书应用及多组织 SaaS 能力（SSO、SCIM、计费）继续暂缓；隔离的外部执行器沿用 [Pi 执行器方案](2026-11-23-octopus-pi-runner.zh.md)。

## 仓库与验证要求

网关组合保持在 `im-feishu` 与 `im-service-bundle` 内且严格通过 `dsh --profile` 启动，带版本的线性单步恢复放在 `packages/experimental/agent-flow`，模型可见输入输出完整写入 Session 日志（满足“模型可见必留痕”），新增 SQLite 结构按[持久化变更流程](../cookbook/reviewing-persistence-type-changes.zh.md)单独评审。补齐按人收敛召回、`/new` 与过期引用拦截、单聊与群聊 `uncertain` 出站挂起、重启后审批重发、单步产出后检查点提交前崩溃及未配对群发起人降级的无密钥回归测试，并在 Linux 部署上完成各里程碑范围内的真实飞书往返验收。 [测试规范](../testing.zh.md)

## 市场参考

- PraisonAI（`v4.8.3`，MIT）为可选单守护进程监管（`sd_notify`、`EX_CONFIG`、生命周期哨兵）、`per_chat`/`per_user` 会话分离及单步检查点设计提供参考，并通过发布路径外的清河三方基准对比量化收益。 [渐进式实施方案](2026-11-29-octopus-gateway-flow-and-praisonai-reference.zh.md)
- WorkBuddy 文档列出共享 VPC、专享 VPC 与私有化部署版本，Octopus 定位为客户自托管单组织部署并独立验收访问控制；千问办公协作空间与 Grok Team Bots 分别为已发布成果复用及共用机器人下的个人单聊隔离提供参考。 [WorkBuddy 版本说明](https://cloud.tencent.com/document/product/1831/134332) · [协作空间](https://docs.qwenwork.cn/web/collaboration) · [Team Bots](https://docs.x.ai/grok-bot/team-bots)
