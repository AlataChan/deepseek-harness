# octopus_DSH 渐进式网关、可恢复清单工作流与 PraisonAI 实施方案

[English](2026-11-29-octopus-gateway-flow-and-praisonai-reference.md) | 中文

**状态**　M0–M4 已合入本地 `master`，并通过约定的 Docker Desktop Linux 双人飞书试点验收。单守护进程网关可选启用，双进程配置可用于回滚。独立的青禾三方基准评估已完成。 [IM 常驻智能体方案](2026-11-28-octopus-im-resident-agents-and-multi-person-use.zh.md) · [常驻团队新工作](2026-11-25-octopus-standing-team-new-work-design.zh.md)

## 当前 master 基线与 PraisonAI v4.8.3 核查基线

- **`master` 已交付的 DSH 基线。** 现有双进程常驻 Linux 配置（`tenant-a-resident` 及 `tenant-a-stage1` 至 `stage3`）已启用 `systemdListenFd`（`Accept=no`）与 `releaseOnDisconnect: true`，`im-ingress` 断连不会中断在途 Agent 任务；Docker Linux 试点已完成私聊核查清单、群 `@` 团队任务、TLS 桌面端协作现场（Participant Room）及双人管理者审批发布验收，且当前 `master` 上 `approval-broker.spec.ts` 全部 12 项测试（含 6 个 PTC 用例）均已通过。基线发布要求使用已打包的配置在 Docker Desktop 中接通真实飞书，并在关闭 Octopus 桌面端的条件下验收。 [常驻 IPC 配置](../../packages/experimental/im-feishu/src/runtime-plugin.ts) · [阶段 1 配置样例](../../packages/experimental/im-feishu/examples/profiles/tenant-a-stage1/cordis.patch.yml) · [PTC 审批测试](../../packages/experimental/im-feishu/tests/approval-broker.spec.ts)
- **`PraisonAI v4.8.3` 核查结论（`praisonai 4.8.3`、`praisonaiagents 1.8.4`、`praisonai-bot 0.2.3`，MIT）。** PraisonAI 提供四项值得借鉴的具体机制：（1）将渠道地址留在 `Agent` 之外的声明式渠道目标与定时路由（`gateway.yaml`）；（2）`sd_notify` 就绪与看门狗（`READY=1`、`WATCHDOG=1`、`STOPPING=1`）、`KillMode=mixed`、阻止配置错误死循环重启的 `RestartPreventExitStatus=78`（`EX_CONFIG`），以及识别 `SIGKILL`/OOM 强杀和 cgroup 内存/磁盘压力的启动心跳哨兵（`lifecycle_ledger.py`）；（3）区分私密单聊 `per_user` 与群聊 `per_chat` 的会话键规则（`_session.py`）、结束当前轮次的澄清提问与 SQLite 持久审批；以及（4）`AgentFlow` 的跨进程输入指纹缓存（`FileStepCache`）与单步状态检查点（`_save_checkpoint` / `_load_checkpoint`）。独立核心包 `praisonaiagents 1.8.4`（`Python >=3.10`）惰性加载 PostHog 且默认关闭遥测（`PRAISONAI_TELEMETRY_DISABLED=true` 与 `DO_NOT_TRACK=1` 强制阻断），不包含飞书或钉钉连接器。 [v4.8.3 发布](https://github.com/MervinPraison/PraisonAI/releases/tag/v4.8.3) · [固定版本核心 SDK](https://pypi.org/project/praisonaiagents/1.8.4/) · [适配器注册表](https://github.com/MervinPraison/PraisonAI/blob/v4.8.3/src/praisonai-bot/praisonai_bot/bots/_registry.py#L20-L96) · [步骤缓存源码](https://github.com/MervinPraison/PraisonAI/blob/v4.8.3/src/praisonai-agents/praisonaiagents/workflows/step_cache.py) · [生命周期账本](https://github.com/MervinPraison/PraisonAI/blob/v4.8.3/src/praisonai-bot/praisonai_bot/gateway/lifecycle_ledger.py)
- **统一诊断分层。** 无论采用双进程还是单守护进程部署，Octopus 统一按五层同心 Harness（**1 · Prompt** → **2 · Context** → **3 · Harness** → **4 · Loop** → **5 · Graph**）加外层**运行宿主**环组织，每轮执行 **组装提示词 → 调用模型 → 审批 → 执行工具 → 守卫检查 → 输出答复**。

## 实施前锁定的三项架构决议

| 决策项 | 编码前锁定的契约 |
| --- | --- |
| 1 · 单守护进程作为可选候选并保留回滚基线 | `M0` 先在 Docker Desktop 的 Linux 容器中验收并发布双进程 `Accept=no` 常驻配置，验收时关闭 Octopus 桌面端。`M1` 在 `im-feishu` 与 `im-service-bundle` 内（严格通过 `dsh --profile` 启动）构建单守护进程网关作为**可选部署候选**，实测对比其与双进程基线在部署工作量、RSS 内存、故障恢复及凭据隔离上的表现，并始终保留已验收的双进程配置供随时回滚。 [常驻 IPC 配置](../../packages/experimental/im-feishu/src/runtime-plugin.ts) · [应用启动规范](../architecture.zh.md) |
| 2 · 分离单聊与任务身份、收敛召回范围并保持 `uncertain` 挂起 | 将个人的连续单聊会话（`按(目标, 已验证人员)`）与每次核查/任务运行身份（运行号、锁定的快照版本、私有输出目录）严格分离：纯文本自动作答仅绑定当前单聊中唯一未消费的活动追问（显式新建任务请求绕开自动作答）；`/new` 轮换当前单聊对话会话并取消未决对话追问，但不破坏已在后台运行的独立任务（明确回显在途运行号）；引用已消费、已过期或已取消问题的回复一律失败关闭，绝不重开已结案任务。在共享智能体启用召回前修复 `ScopedSessionQueryAdapter.resolvePermittedSessions`，由已验证人员权限约束结果集（禁止 `profileId` 跨人扩大 `allowedSessionIds`，共享常驻配置保持 `enableMemoryInjection: false`）。出站自动重试**仅限**明确拒绝或提供方支持幂等重试的情形；崩溃恢复后投递结果未确认的消息**一律保持 `uncertain` 挂起待对账（含单聊 DM）**，仅在经审计的对账或运维人工触发补发时附加 `[恢复补发]` 提示。将群任务的完整结果改为私聊交付属于相对已验收群试点的显式策略调整，必须明确规定发起人缺少已验证私聊绑定时的降级行为（派工前失败关闭，或群内不发私密细节仅提示先完成私聊绑定）。 [会话查询范围](../../packages/experimental/assistant-registry/src/cursors-usage.ts) · [现有投递策略](../../packages/experimental/im-feishu/README.zh.md) |
| 3 · 先做单条线性清单的单步恢复再评估通用 `Flow` | `WorkflowEngine.start()` 返回由父 Agent 持有的在线脚本运行句柄，不含持久化恢复接口。`M3` 新建 `packages/experimental/agent-flow`，首期**仅针对单条带版本的线性核查清单工作流**：由 `agent-flow` 在 SQLite 中持有运行记录、锁定的工作流定义与快照版本及已提交步骤结果，单步执行复用 `WorkflowEngine` / `Agent`；通用分支与循环语法待第二个真实工作流需要时再引入。重点测试**单步已产出结果但检查点尚未提交前崩溃**的窗口：恢复时直接复用已提交步骤结果、重新核验对锁定快照的当前访问权，并将副作用不明的步骤挂起待对账。模型可见内容完整记入 Session 日志，新增 SQLite 表结构单独履行持久化评审。 [工作流接口](../../packages/workflow/workflow/src/index.ts) · [持久化评审规范](../cookbook/reviewing-persistence-type-changes.zh.md) |

## 分阶段实施里程碑（`M0 → M4`）

| 里程碑 | 实施范围与涉及包 | 验收与发布标准 |
| --- | --- | --- |
| `M0` · Docker Linux 基线发布 | 将已打包的双进程常驻配置（`im-ingress` 和 `tenant-a-stage1`）部署到全新的 Docker Desktop Linux 容器中；除非发现宿主环境阻塞项，否则不改产品逻辑。 | 保持 Mac 和 Docker 运行并关闭 Octopus 桌面端，用手机完成真实飞书核查清单、WebSocket 断网恢复、`im-ingress` 重启（`releaseOnDisconnect: true`）与运行时重启验收。验收后发布首个常驻 Linux 基线版本。 |
| `M1` · 可选单守护进程候选与运维套接字 | 在 `im-feishu` 与 `im-service-bundle` 中（通过 `dsh --profile` 启动）新增可选单守护进程服务端配置，接入 `sd_notify` 就绪与看门狗（`READY=1`、`WATCHDOG=1`、`STOPPING=1`）、`KillMode=mixed`、`RestartPreventExitStatus=78`、记录 `SIGKILL`/OOM 与 cgroup/磁盘余量的启动心跳哨兵，以及**受权限保护的 Unix 运维套接字**：先提供脱敏正文与工具参数后的只读健康、账本和出站状态查询，待投递状态机定稿后再开放带审计的对账与人工重发。 | 在同一 Linux 主机上完成单守护进程与 `M0` 双进程配置的对照验收（安装步骤、峰值/空闲 RSS、`SIGTERM`/`SIGKILL` 恢复与凭据隔离边界），核验运维套接字权限与敏感字段脱敏，保留 `M0` 配置可一键回滚。 |
| `M2` · 共享卡片通道、追问与真机可读审批 | 重构 [session-decisions](../../packages/experimental/session-decisions/src/service.ts) 注入共享 `CardChannel` 通道以解耦 `desktopIm`；严格区分追问作答与工具审批两类一次性动作；落地单聊会话与任务运行身份分离、`/new` 与过期引用拦截及按人收敛的 `ScopedSessionQueryAdapter`；补齐真机飞书可读审批卡片验收，确保**进程重启后中断的审批必须重新对账或针对当前确切挂起调用重发卡片**，绝不凭重启前的旧点击直接放行工具执行。 | 通过按人隔离召回、含在途任务时的 `/new`、拒绝过期引用、单聊/群聊 `uncertain` 挂起及重启后审批重发的无密钥回归测试，并在真实飞书中跑通跨重启追问续答与可读工具审批卡片。 |
| `M3` · 线性可恢复核查清单（`agent-flow`） | 新建 `packages/experimental/agent-flow`，在 `WorkflowEngine` 之上管理带版本的线性步骤定义与 SQLite 单步检查点；将申报缺项核查迁移为线性步骤（快照盘点 → 要件核查 → 确定性引用校验），配合 `realpath` 围栏（`只读: [快照, 规程, 运行输出]`，`可写: [运行输出]`）并完成 SQLite [持久化变更评审](../cookbook/reviewing-persistence-type-changes.zh.md)。 | 验证**单步产出后、检查点提交前崩溃**的精确窗口（复用已提交步骤、重验锁定快照权限、挂起不明副作用并保持 Session“模型可见必留痕”），通过独立 Linux 安装态清单验收。 |
| `M4` · 群转私聊策略验收、定时投递与五层诊断 | 先完成可选“群任务详细结果私聊回传”与 `DispatchTarget`（`Agent \| StandingTeam \| Flow`）路由验收（含发起人无已验证私聊绑定时的失败关闭或绑定引导）；通过后再接入 [schedule](../../packages/schedule/README.zh.md) 定时投递，并在 [session-inspector](../../packages/experimental/session-inspector/README.zh.md) 中加入五层诊断摘要（同步固定进 `desktop-profile-plugins`）。 | 通过真实双人飞书群 `@` 测试（覆盖已配对私聊与未配对发起人两条路径）、群出站 `uncertain` 挂起、定时触发投递，以及桌面端构建与闭包检查（`test:docs` 与 `hygiene`）。 |

## 发布路径外的清河清单三方基准对比

在发布关键路径之外，使用同一份清河只读项目快照与同一 DeepSeek 模型，对**（1）当前已交付的 DSH 核查清单**、**（2）`M3` 可恢复 `agent-flow` DSH 核查清单**与**（3）独立 `praisonaiagents 1.8.4` `AgentFlow`**（设置 `PRAISONAI_TELEMETRY_DISABLED=true`、`DO_NOT_TRACK=1` 及只读快照挂载）开展三方对照：

- **优先对比结果完整性与来源引用准确率**，其次对比端到端耗时、模型调用次数与 Token、中途崩溃恢复表现及依赖包体积。
- 仅当 `agent-flow` 在保持或超越现有 DSH 核查清单准确率的同时提供确定性单步恢复时，才将其切换为默认清单执行路径；除非 `praisonaiagents` 展现出原生 DSH 线性步骤无法复现的准确率优势，否则生产环境保持 100% 原生 DSH TypeScript。 [测试规范](../testing.zh.md)

青禾合成资料基准已完成。未提示源文件名时，M3 和 PraisonAI 1.8.4 都给出四项正确事实，各校验五处引用。M3 在分析产物已落盘、检查点尚未提交时被强制终止，重启后复用分析结果。PraisonAI 从已提交的清单盘点检查点继续，重新调用模型完成分析。给出源文件名后，双进程基线也给出四项正确事实。M3 保持可选启用。
