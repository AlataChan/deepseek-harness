# Octopus AI员工配置与工作台方案

[English](2026-12-23-octopus-ai-employee-settings-and-workbench.md) | 中文

## 概述

**草案，供产品与工程评审。** 用户在同一处就能查看 AI（人工智能）员工的职责、调整工作方式并发起对话。先交付本地员工配置（P0），再接入真实任务与待确认事项（P1），最后扩展组织协作（P2）。P0 支持离线或尚未配置模型提供商时使用，无需加入组织、绑定消息账号或配置服务器。

借鉴 [Orca 的创建流程](https://orca.dev/docs/bots)、[分组设置](https://github.com/stablyai/orca/blob/b190085c1612b83ddd8bc1aaab1307de7e3b231b/src/renderer/src/components/bots/settings-view/BotSettingsRoot.tsx)和[共用配置视图](https://github.com/stablyai/orca/blob/b190085c1612b83ddd8bc1aaab1307de7e3b231b/src/renderer/src/components/bots/settings-view/BotSettingsView.tsx)，用 Octopus 自有组件、头像和服务实现交互。保留现有首页，默认进入普通对话。单个员工、预先确定成员的常设团队和对话中组建的临时团队各有入口。

## P0 · 配置员工

项目负责人依次选择**AI员工 → 新建AI员工 → 文书助理**，为员工取名「林溪」，写下「整理项目记录，起草周报」。模型保持默认时标明「创建时使用应用当前选择的模型」（也可在保存前显式指定模型）。创建后，负责人点击**开始对话**，确认项目文件夹，发送消息前就能在输入区看到林溪。负责人可以从对话中单独切换本次使用的模型，再回到目录确认林溪的默认模型保持不变。

| 入口 | 用户看到的内容 | 操作结果 |
| --- | --- | --- |
| 员工目录 | 展示已保存的头像、姓名和职责。保留团队管理、组织员工和已归档记录的入口。 | 选择员工即可打开配置，无需创建会话或加载模型进行推理（inference）。 |
| 新建员工 | 可从空白开始，也可选择文书、数据或传播模板。展示必填的姓名与一句话职责、头像和模型，按需展开选填的工作指令。 | 模板只预填可编辑的文字；数据模板会将结构化表格查询引导至[问数据](../../packages/experimental/desktop-ask-data/README.zh.md)。用户明确确认后只创建一次；取消后不留记录，不授权、不排期、不发起对话。 |
| 员工配置 | 顶部展示头像、姓名、职责和**开始对话**。下方分组列出设置，每行显示当前值，点击后单独编辑。 | **职责与指令**编辑必填的姓名与职责及选填指令，**默认模型**选择模型提供商和模型，**员工记忆**打开记忆列表。**工作位置**说明从目录选择文件夹与在输入区原位绑定的区别。 |
| 对话详情 | 窄抽屉内复用同一套设置，单独列出**仅本次对话**，与员工默认设置分开。 | 设置或清除本次模型只影响绑定的对话。保存员工配置时抽屉保持打开，关闭后回到原对话并保留未发送的草稿。 |

目录配置页保留现有发布入口。工作台计数、定时任务控件、渠道状态和工具开关仅在所属服务能返回该员工的真实数据后展示。原型里的岗位与职责合并为[员工档案 schema](../../packages/experimental/assistant-registry/src/schema.ts) 中必填的单一职责字段。P0 不新增员工 schema、会话事件或独立的机器人存储。

### 实施顺序

1. **创建与更新。** 扩展[员工目录](../../packages/experimental/client-ui-assistants/src/client/AssistantDirectory.tsx)和[客户端接线](../../packages/experimental/client-ui-assistants/src/client/mount.ts)，校验去除首尾空白后非空的 `name` 与 `responsibility`，将显式所选的 `defaultModel` 传入 `createProfile`，并按返回的 ID 选中新员工。未显式选择模型时，按[员工注册表](../../packages/experimental/assistant-registry/src/index.ts)的行为说明「创建时使用应用当前选择的模型」：当前路由可用时捕获该选择，尚未配置可用提供商路由时保留 `defaultModel` 为空而不阻塞创建；展示实际返回值，不承诺后续自动同步。显式选择的无效路由立即拒绝；已保存的模型暂不可用时仍显示原选择，支持重试或显式更换。
2. **共用配置。** 从[详情抽屉](../../packages/experimental/client-ui-assistants/src/client/AssistantDetailDrawer.tsx)提取配置组件，供目录和[对话标题栏](../../packages/experimental/client-ui-assistants/src/client/AssistantConversationHeader.tsx)共用。复用字段编辑、校验和保存逻辑，由各入口分别控制宽度、Escape 与遮罩关闭、返回位置和可用操作（在目录侧保留 `assistants.detail.actions` slot 与 `data-testid="assistant-detail-actions-slot"`）。修复对话标题栏的副作用，使保存员工配置触发的目录刷新不会重置或关闭已打开的抽屉，仅在 `sessionId` 变化时重置抽屉状态。用共用 UI 基础组件、主题变量及平台标题栏安全间距（macOS 的 `--dsh-frame-top-clearance` 与 Windows 窗口边距）替换抽屉中的硬编码颜色。
3. **防止覆盖。** 通过 `AssistantClientOps` 及两个调用入口向 `updateProfile` 传入开始编辑时看到的版本号，在[持久化目录](../../packages/experimental/assistant-registry/src/catalog.ts)与内存服务分支中统一校验版本号、非空 `name`/`responsibility`，并将仅含空白的 `instructions` 归一化为 `undefined` 以清空字段。仅提交改动字段，使已保存的 `defaultModel` 暂不可用时仍能编辑档案文字。为 [`RevisionConflictError`](../../packages/experimental/assistant-registry/src/errors.ts) 透传结构化冲突码（若远程元数据变更则重新生成 Typert 产物）；冲突时保留草稿，重新读取 `getProfile` 以展示最新值或永久删除状态，并要求用户显式处理差异。切换员工后忽略前一位员工的迟到响应，按确认写入的结果刷新目录、选择器和标题栏，保留记忆独立版本、归档规则、团队引用和进行中的模型请求。
4. **发起对话与会话独占绑定。** 在宿主侧原子化保证 `rootSessionId` 的独占归属——同时覆盖 `AssistantCatalog.createConversation` 的串行写入事务与 `AssistantService` 的内存态预留，拒绝任何已绑定其他对话或团队主控／席位的会话，确保并发绑定绝不会持久化双重归属。复用[工作区选择与会话绑定](../../packages/experimental/client-ui-assistants/src/client/conversation-launch.ts)，统一员工目录与[输入区身份选择器](../../packages/experimental/client-ui-assistants/src/client/AssistantComposerSelector.tsx)的行为：从输入区切换时原位绑定当前空白会话（保留正在编写的草稿），切换至不同身份或已有历史时开启新会话；从目录发起时先确认工作区，绝不复用任何含有未发送草稿文字、引用、摘录或附件的会话（草稿或附件非空或无法核实时一律新建会话），绑定成功后再跳转。取消选择不创建会话，绑定失败时停留在原处并提供重试，保留团队席位固定模型和跟随协调者的路由行为。

## P1 · 工作台与定时任务

在**员工配置**旁增加**工作台**。优先展示**等你确认**，随后是进行中的任务、最近成果和定时工作。每项都能回到来源对话或有权查看的执行记录。查询失败时将上次确认的数据标为陈旧，并提供重试。关闭视图即停止刷新。打开页面只能读取目录绑定、待决表和有界会话摘要，不得实例化冷态 agent（智能体）、恢复休眠会话、无界扫描会话日志或启动任务。

| 交付顺序 | 负责模块与前提 | 验收依据 |
| --- | --- | --- |
| P1a · 工作动态 | 根据已核实的员工与会话绑定提供只读列表。分开呈现持久化的[澄清问题](../../packages/experimental/session-decisions/README.zh.md)（仅限启用 `persistent-questions` **自动执行**预设的会话）与运行中实时 agent 的内存态工具审批，并回到各自所属界面处理。 | 两名同名员工各自只展示自己的工作。已处理或过期的请求刷新后消失。重新打开陈旧条目无法重复答复。 |
| P1b · 定时任务 | 在 `assistant-registry` 中持久化 `ScheduleId ↔ AssistantProfileId` 绑定及分派前先落盘的 `(scheduleId, occurrenceAt)` 去重账本，通过[本地定时任务](../../packages/schedule/schedule/README.zh.md)现有的 `ScheduleOccurrenceDispatcher` 分派，不修改上游 `schedule` schema 或 `'schedule/change'` 会话事件。分派与结算之间发生崩溃恢复时，按持久化的会话与消息证据核对未决 `(scheduleId, occurrenceAt)` 记录（外部投递无法证实的记为 `'uncertain'`，不盲目重放）。[组织定时任务](../../packages/experimental/desktop-im/src/client/CloudSchedulesSection.tsx)受已授权项目和投递目标约束，未绑定的任务留在原管理页。 | 启用前预览时区、下次执行时间、执行位置和投递目标。验证暂停、恢复、分派与结算间崩溃重启、同一 `(scheduleId, occurrenceAt)` 重复触发、撤权及员工归档或永久删除，阻止归属不明的执行和重复投递，且不新增上游吸收补丁。 |
| P1c · 访问与渠道 | 发起会话前仅展示可核实的员工与部署级 `CapabilityPolicy` 限制（绑定工作区会话后再展示会话生效工具与 skill（技能），不在选定文件夹前虚报工作区本地 `.agents/skills`）。除非显式为本地连接新增 `profileId` 绑定，否则将单用户本地 [IM 设置](../../packages/experimental/desktop-im/README.zh.md)与云端员工路由分开呈现。 | 区分已连接、已路由和已授权。账号连接成功不会自动授予访问员工的权限。分别验证飞书与钉钉。微信待支持员工路由并通过测试后接入。 |

## P2 · 组织与团队协作

复用[组织发布](2026-12-02-octopus-cloud-onboarding-and-member-publishing.zh.md)现有的 `desktopIm/*` 发布状态，按员工汇总展示生效版本、使用范围和可用渠道，不引入第二套发布存储。区分本地草稿和已部署版本。按组织策略展示提交审批或直接发布操作。模板不得携带私人记忆、凭据或本机文件夹访问权限。

将通过[常设团队](../../packages/experimental/agent-team/README.zh.md)执行的本地委派（桌面用户工作区权限下的 `GroupRoundScheduler` 与 `DispatchOwnershipManager`）与跨成员组织交接（Linux 上的 `CloudProjectPublicationRecordClient` `handoff:*` 原生代理确认凭证）严格区分。记录发起人、接收人、任务、允许使用的输入和成果接收方。交接和投递时分别复核权限，分享成果前要求用户明确选择。验证交接后撤权、跨组织隔离和重试至多投递一次后，再扩大员工间直接委派的范围。

## 发布条件与恢复

- **P0 行为。** 验证项目负责人的完整操作流程，以及空白模板必填项校验（姓名与职责必填、指令选填）、未配置模型提供商时的创建、重复提交、两名员工并发绑定同一会话（验证重启后仅保留唯一持久化归属）、目录发起对话不侵占含未发送草稿或附件的空白会话、已保存模型不可用、两处同时编辑或编辑与永久删除并发冲突、对话抽屉内保存员工配置不关窗、记忆隔离、取消选择文件夹和绑定失败。重启后重新打开，核对保存的身份和实际使用的模型。回归测试覆盖普通对话、已归档员工和常设团队。
- **设计与集成。** 两个入口都要经过产品评审，覆盖中英文、浅色与深色主题、窄窗口、macOS（`--dsh-frame-top-clearance`）与 Windows 标题栏边距、键盘与 Escape 导航及中文输入法组字，并录制真实流程的界面 GIF。更新受影响的包 README 三件套和无需密钥的录制会话快照。运行客户端与注册表专项测试、逐文件 100% 覆盖率检查（`test:coverage`）、类型检查、`verify-client-ui-i18n`、`verify-client-css-tokens` 及[已安装 IM slot 检查](../../scripts/verify-desktop-im-installed-flows.mjs)。
- **分发。** 改动限定在现有[固定打包的扩展](../../scripts/desktop-profile-plugins.json)及其所属服务内，不向[上游吸收注册表](../../scripts/upstream-intake-registry.ts)新增上游补丁，并保留官方桌面外壳、桌面组合包和伴随进程的产品逻辑。验证打包插件依赖与[桌面 WebView 渲染](../../scripts/verify-desktop-webview.ts)，构建 arm64 DMG，分别测试全新安装和已有员工数据的升级安装。每个发布阶段记录构建版本、截图和实测结果。
- **恢复。** P0 独立发布。若对话启动、编辑或模型选择出现回归，恢复上一版客户端扩展，保留员工 ID 和数据。P1 或 P2 在 `assistant-registry` 中增加持久化绑定前，先记录兼容方案和暂停新任务分派的方法，确保保留定时任务与待确认事项，并避免重复发送。
