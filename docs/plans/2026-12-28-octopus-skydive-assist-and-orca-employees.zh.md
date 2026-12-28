# Octopus 升级计划 A：Skydive 式实时互动桌面协作与借鉴 Orca 的多模型 AI 员工体系

[English](2026-12-28-octopus-skydive-assist-and-orca-employees.md) | 中文

## 概述

**设计提案，供产品与工程共同评审。** 本方案在已落地的 [P2 阶段语音与交互式桌面协作](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md)与 [AI 员工配置基线](2026-12-23-octopus-ai-employee-settings-and-workbench.zh.md)之上，整合三项协同升级：在严格保留后台执行不抢鼠标的前提下，将桌面协作升级为 Skydive 式丝滑实时互动副驾驶；借鉴 [Orca Bots](https://orca.dev/docs/bots) 的核心能力体系，基于 Octopus 自有内置多模型运行时打造个体 AI（人工智能）员工（不依赖 Claude Code、Antigravity 等外部 CLI（命令行界面）harness，确保普通用户配好 API Key 即可开箱使用）；以及引入支持团队成员自由交流、互相 `@提及` 与同侪请教的「员工讨论室」。

全部改动严格限定在 [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) 现有固定打包扩展内，保持官方 `apps/desktop`、`packages/bundle/desktop-app`、`desktop-companion` 与 `packages/core/agent-loop` 不变，不向 [upstream-intake-registry.ts](../../scripts/upstream-intake-registry.ts) 新增上游补丁，并守住 `15,000,000` 字节压缩 DMG 增量上限。飞书纯扫码一键建机器人并直连拆分为独立且轻量的[简单计划 B](2026-12-28-octopus-feishu-qr-onboarding.zh.md)，既可率先直接落地，又可直接作为本方案中员工专属飞书连接器与讨论室群聊映射的底座。

## 第一部分：Skydive 式丝滑实时互动桌面协作（P2.6 阶段）

当前桌面协作仍偏向「先填表单录好一条完整任务 → 弹窗确认 → 执行一轮后静态等待」，主要卡点在于启动前强制预填任务、悬浮条缺少文字输入框与助手回复气泡，以及语音发送前强制等待 `1,200 ms`。P2.6 阶段在 [P2](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md) 之上、并与 [P2.5 本地语音增强](2026-12-24-octopus-desktop-assistance-voice-p2-5.zh.md)及 [P3 指针控制](2026-12-24-octopus-desktop-assistance-p3-pointer-control.zh.md)互补，把体验升级为连续、低摩擦的实时互动副驾驶，同时所有第 1 级 AX 读取、填写与界面动作继续严格保持后台执行（`noFocusSteal: true`，绝不抢占物理鼠标与焦点）。

```text
[1-Click Pair Current App (pairOnly: true) -> Slim Native Confirm Pill]
        |
        v
[Floating Co-Pilot HUD (.nonactivatingPanel, focus-safe, collapsible)]
  |-- Live 2-3 line step & reply bubble (step / edit / ui_action / summary)
  |-- Inline bar text input (bar-text -> submit_followup_turn)
  |-- Fast PTT / optional P2.5 VAD toggle (instant send + < 20 ms undo/barge-in)
  |-- 1-click clarification choice chips (ask_assist_question -> resume turn)
        |
        v
[Sealed Multi-Turn Worker (assist-worker.js) <-> Background AX (assist_ax.m)]
```

1. **免预填任务一键配对启动（`pairOnly: true`）。** 允许 `DesktopAssistLaunchRequest` 与 [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx) 在不预先编写 `taskText` 的情况下，一键配对当前前台或选中的合规本地应用（`Notes`、`TextEdit` 或白名单窗口）。点击快捷配对后弹出精简原生确认条完成单次实例授权，工作进程随即直接进入 `awaiting_followup` 并拉起悬浮副驾驶条，让用户停留在目标应用内边看边说、边聊边做，而不是先回大弹窗写任务脚本。
2. **悬浮条升级为双向对话副驾驶胶囊（`AssistUI.swift` 与 `main.swift`）。** 将 [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift) 中的 `NativeControlBarView` 升级为可折叠的轻量双向对话 HUD。窗口默认保持 `.nonactivatingPanel`，后台操作绝不抢占目标应用焦点；仅当用户主动点击悬浮条内嵌输入框时临时接收键盘输入，按下 `Return` 发送或按 `Escape` 取消后立即归还焦点给目标窗口。胶囊内实时展示 2 到 3 行步骤进展与助手回复气泡（`step_guidance`、`ui_action_outcome`、`edit_outcome` 与 `turn_completed.summary`），并将内嵌文字输入框正式接通 [main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift) 的 `submit_followup_turn`（`inputModality: 'bar-text'`）。
3. **零迟滞语音发送与即时撤回打断。** 新增 `fastVoiceDispatch` 策略与悬浮条开关，与 [P2.5](2026-12-24-octopus-desktop-assistance-voice-p2-5.zh.md) 的 Silero VAD 免长按追问开关协同工作。开启后，松开按住说话或本地语义断句完成时不再干等 `1,200 ms`，非空 SenseVoice 转写立即派发；同时在悬浮条展示紧凑的已发文本胶囊与一键「撤回 / 重说」按钮，在任何 AX 改动提交前 `< 20 ms` 内触发 `barge_in_drain` 打断。
4. **主动澄清反问工具（`ask_assist_question`）与指代上下文延续。** 当 `multiTurnEnabled: true` 时，在 [assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts) 与 [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts) 放行第 5 个密封工作进程工具 `ask_assist_question({ question, options, speakText? })`。遇到模糊指令时，模型不再盲猜或直接结束，而是向悬浮条发送 `{ event: 'assist_question', turnSeq, question, options }`，在胶囊上展示不抢焦点的快捷选项胶囊（同时支持语音或文字直接回答），未静音时离线朗读简短问题，并停在 `awaiting_followup` 等待回应后无缝续跑。同步扩展 [assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) 的 `observe_app`，返回脱敏的 `focusedControlRef`、`lastMutatedControlRef` 与 `changedSinceLastTurn` 标记，让「把刚才那行改成周二」「再加一条」这类口语指代能够自然跨轮衔接。

| 模块 | 归属文件 | 约定与策略边界 |
| --- | --- | --- |
| 免脚本配对策略与启动请求 | [assist-config.ts](../../packages/experimental/desktop-operation/src/assist-config.ts)、[assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts) | 新增 `pairFirstEnabled` 与 `fastVoiceDispatchEnabled`（公开发行默认 `false`，内部试点开启），均强制要求 `multiTurnEnabled: true`；仅当 `pairFirstEnabled && multiTurnEnabled` 时允许空 `taskText` 启动。 |
| 悬浮副驾驶 HUD 与内嵌打字 | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift) | 悬浮条内嵌输入提交与快捷选项点击均经硬件 CGEvent 归属核验后再派发 `submit_followup_turn`；在 `assist_ax.m` 中将悬浮条内打字归类为辅助控制，绝不误触发观察器干扰暂停。 |
| 主动反问工具与指代观察 | [assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts)、[assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts)、[assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) | `ask_assist_question` 不执行任何系统改动，限定 `question <= 200` 字符且 `options <= 4` 项，提问与用户选择一律落盘 `_no-cwd` JSONL（严格遵守模型可见即已记录），且不放宽 `uiActionAllowlist` 或 `uncertainUiActionLatch`。 |
| 快捷配对入口体验 | [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx) | 为识别到的前台应用提供一键「配对并打开悬浮副驾驶」主入口，同时保留可选的初始任务输入框，兼顾习惯先写首句指令的用户。 |

## 第二部分：借鉴 Orca Bots 的多模型个体 AI 员工体系

[Orca Bots](https://orca.dev/docs/bots) 展示了个体 AI 员工如何从「静态提示词预设」进化为持久数字同事：每位员工都拥有独立主目录、持续沉淀的记忆、互不干扰的任务 worktree、主动巡检习惯、定时工作与访问白名单。与 Orca 调用外部开发者 CLI（Claude Code、Codex、Antigravity 等）不同，Octopus 面向普通桌面用户，要求配好模型 API Key 即可开箱使用，不强迫用户安装第三方编程 CLI。因此，Octopus 全部员工均运行在自有 Cordis agent（智能体）运行时内，但为每位员工开放独立的**多模型提供商、模型与推理（reasoning）档位配置**（DeepSeek Chat、DeepSeek Reasoner、OpenAI 兼容接口、Anthropic、通义千问或本地模型）。

在 [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md) 与 [client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) 之上，按以下 6 项核心能力系统吸收 Orca Bots 的设计精华。

| 借鉴的 Orca 能力 | Octopus 归属模块 | 运行时行为与保障 |
| --- | --- | --- |
| 员工级多模型绑定与后台锁定 | [schema.ts](../../packages/experimental/assistant-registry/src/schema.ts)、[assistant-registry](../../packages/experimental/assistant-registry/README.zh.md) | 每位员工独立持久化 `defaultModel: { provider, model, reasoningEffort }`。单聊窗口允许临时覆盖本次模型；所有后台执行（定时任务、飞书消息、讨论室发言、主动巡检、记忆整理）严格锁定员工自身 `defaultModel`，绝不因用户在普通对话中切模型而漂移。 |
| 员工独立主目录与 `firstRun` 首单自引导 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) | 为每位员工分配 `$DSH_HOME/assistants/<profileId>/` 目录存放 `MEMORY.md` 快照与 skill（技能）绑定。空白新建员工默认 `firstRun: true`：首次打开对话会主动问候，先帮你完成一件具体小任务，再自动生成可确认编辑的职责与工作指令，免去上手写长提示词的门槛。 |
| 独立 Git `worktree` 隔离任务执行 | [worktree](../../packages/experimental/worktree/README.zh.md)、[worktree-review](../../packages/experimental/worktree-review/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) | 为员工档案新增可选的 `workspaceIsolation: 'worktree' | 'in-place'`（Git 仓库下的后台或并行代码／文件任务默认使用 `'worktree'`）。每个 worktree 子任务展示在员工工作台下，支持一键看 diff、进入工作区接手、合并应用或丢弃，绝不弄脏用户主工作区。 |
| 空闲自动记忆沉淀与一键撤销 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md) | 员工在产生新已完成对话的次日空闲期，自动运行无工具的后台记忆整理任务，对 `MemoryEntry` 去重、合并并裁剪过期事实，同时保存上一版本快照（`memoryUpkeepSnapshot`）。用户可审阅变更并随时点击**撤销**无损恢复。 |
| 只读主动巡检建议（Look Around） | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[schedule](../../packages/schedule/schedule/README.zh.md) | 可选的员工级只读巡检排期（`lookAroundPolicy`，默认关闭），在严格只读 `CapabilityPolicy` 下运行（禁止写文件、禁止改状态的命令执行、禁止外发 IM 消息），将可执行的**建议下一步**卡片汇总到员工工作台。 |
| 统一「等你处理」收件箱、定时任务、分组与「谁可提问」 | [session-decisions](../../packages/experimental/session-decisions/README.zh.md)、[schedule](../../packages/schedule/schedule/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) | 在侧边栏与目录聚合展示待回答澄清问题、工具审批与 worktree 审查计数；支持在对话中通过自然语言创建绑定至 `EmployeeScheduleBinding` 的定时任务；新增侧边栏文件夹分组、置顶与脱敏模板／人设导入；通过员工级 `whoCanAsk` 白名单（默认仅本机拥有者）管控外部飞书提问权限。 |

- **持久化演进不引入上游漂移。** 新增员工档案字段（`firstRun`、`workspaceIsolation`、`lookAroundPolicy`、`memoryUpkeepPolicy`、`folderId`、`pinnedOrder`、`whoCanAsk`）与回滚快照全部留在 `assistant-registry` 自身版本化存储域内，按[评审持久化类型变更](../cookbook/reviewing-persistence-type-changes.zh.md)推进，不改动上游 `schedule` schema、会话事件格式或 `agent loop（智能体循环）`。
- **worktree 安全与可见性。** 非 Git 目录明确回退为 `'in-place'` 并给出清晰界面提示；绝不在未授权项目目录外静默建 worktree，用户显式丢弃时彻底清理遗留 worktree。
- **外部提问者身份归属（`actsFor`）。** 凡经由[简单计划 B](2026-12-28-octopus-feishu-qr-onboarding.zh.md) 一对一飞书机器人进入的轮次，均在轮次元数据上加盖 `actsFor`（拥有者或受邀飞书 `open_id`／群组）；未受邀同事提问时每小时最多礼貌拒绝一次，不启动工作轮次。

## 第三部分：团队成员自主讨论与互动机制（员工讨论室）

现有的 [agent-team](../../packages/experimental/agent-team/README.zh.md) 采用严格的 Lead 单向派工模式，只有主控可以向队友分派任务，成员之间无法像真人开会一样自由交流与辩论。借鉴 Orca 的 `BotGroupRuntime` 机制，Octopus 在保留现有常设团队与临时团队的基础上，新增持久化的**员工讨论室（`EmployeeGroupRoom`）**，让配置不同模型与专长的个体员工直接同室协作。

```text
[Human Post (rootRequestId, rootSequence)]
        |
        +--> ReplyMode: moderator | all | mentions
        v
[Member Turn: Employee A (Model X, Memory A)]
  |-- Mid-turn: ask_peer(Employee B, question) -> Peer Answer -> marks mailed:[B]
  |-- Turn end: prose mentions @Employee C (outside code fences)
        |
        v (atomic tx: record handedOff:[C], hop < maxAutonomousHops, not stopped)
[Woken Turn: Employee C (Model Y, Memory C) with naming excerpt]
        |
        +--> Consensus OR hop budget reached -> Decision Summary to Human
        +--> Human clicks Stop -> stoppedThroughSequence = rootSequence (instant halt)
```

1. **持久讨论室、成员独立会话与三种发言模式。** 用户可将 2 到 8 名互异的 AI 员工拉入同一个讨论室（例如 DeepSeek Reasoner 担任产品策划、通义千问或 GPT 担任数据分析、Claude 或 DeepSeek Chat 担任风险审校），按需绑定共享工作区。每位成员保持独立持久化会话 `(roomId, threadId, profileId) -> sessionId`、独立 `defaultModel`、独立 `MEMORY.md` 及可选 `worktree` 隔离。讨论室支持三种可切换发言模式（`RoomReplyMode`）：`moderator`（指定主持员工先回应并按需邀请专家）、`all`（全体成员并发给出各自独立初评，适合多模型头脑风暴与交叉审校），以及 `mentions`（仅被 `@提及` 的员工发言）。
2. **事务级 `@员工` 自动接力唤醒（`handOffRoomMentions`）。** 当某位成员完成本轮发言时，讨论室运行时先剥离围栏代码块，再从正文中解析匹配当前活跃、未暂停室友的 `@员工名`。随后在单次存储事务中，为发言轮次落盘 `handedOff` 并为每个新点名的同侪预约接力轮次（自动排除本轮已通过 `mailed` 请教过的成员），同时附带被点名段落摘录（`serves: { rootRequestId, from }`），保证崩溃回放绝不重复唤醒。
3. **思考中途同侪点对点请教（`ask_peer`）。** 讨论室内的成员获得房间作用域工具 `ask_peer({ targetEmployee, question })`，可在推理中途沿着同一 `rootRequestId` 向同室专家发问并直接拿回结论，无需用户跨窗口复制粘贴。发送方轮次同步记入 `mailed: [targetProfileId]`，确保即使它在最终公开回复中再次提到该同事，也不会触发冗余的第二次唤醒。
4. **收敛预算防死循环、一键全员急停、协作舱与飞书群映射。** 每条人类发言均绑定显式的自主接力上限（`maxAutonomousHops`，默认 `4` 轮，单次人类发言下全体成员总轮次硬上限 `12` 轮）。到达上限仍存在分歧时，由主持员工（或最后一位发言者）输出结构化的**共识、分歧与待拍板事项**摘要并交还人类决策。点击**停止**会原子推进全员 `stoppedThroughSequence = rootSequence` 并立刻取消所有进行中轮次。实时 `@提及` 与 `ask_peer` 通信流同步接入 [client-ui-agent-team](../../packages/experimental/client-ui-agent-team/README.zh.md) 的右侧协作舱，展示每位成员实际运行的模型徽章与有向互动光点，并支持按需经由[简单计划 B](2026-12-28-octopus-feishu-qr-onboarding.zh.md) 映射到指定飞书群聊。

## 分阶段交付、验收与回退

| 阶段 | 交付范围与归属包 | 推进验收条件 |
| --- | --- | --- |
| A1 · Skydive 互动副驾驶（P2.6） | [desktop-operation](../../packages/experimental/desktop-operation/README.zh.md)：免预填一键配对、悬浮 HUD 内嵌输入与实时回复气泡、`fastVoiceDispatch`、`ask_assist_question` 快捷选项胶囊及指代观察标记。 | 在实机 `Notes.app` 与 `TextEdit.app` 上一键配对免脚本启动，连续完成语音、悬浮条打字与选项胶囊澄清闭环且零抢鼠标（`noFocusSteal: true`），通过 [macOS 安装态检查](../../scripts/verify-desktop-operation-macos-installed.mjs)。 |
| A2 · 多模型个体员工核心 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)、[worktree](../../packages/experimental/worktree/README.zh.md)、[worktree-review](../../packages/experimental/worktree-review/README.zh.md)：P0 员工目录与配置、后台严格锁定 `defaultModel`、`firstRun` 自引导、独立 Git `worktree` 子任务及统一**等你处理**工作台。 | 两名不同模型提供商的员工并行运行且模型不漂移、记忆不串扰，代码／文件改动在 Git worktree 内隔离并支持审阅／合并／丢弃，冷重启后全部绑定与待处理项完整恢复。 |
| A3 · 员工自主习惯与治理 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[schedule](../../packages/schedule/schedule/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)：空闲 `MemoryUpkeepService` 加一键撤销、只读 `Look Around` 建议、自然语言定时任务、侧边栏分组置顶、脱敏导入与 `whoCanAsk` 访问控制。 | 记忆整理可压缩重复条目并经撤销精确还原；`Look Around` 零写文件／零命令变更／零外发消息；定时任务在崩溃恢复下对 `(scheduleId, occurrenceAt)` 严格去重；未受邀飞书提问者被准确拦截。 |
| A4 · 员工讨论室 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[agent-team](../../packages/experimental/agent-team/README.zh.md)、[client-ui-agent-team](../../packages/experimental/client-ui-agent-team/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)：`EmployeeGroupRoom` 存储／运行时／界面、三种发言模式、`@提及` 接力、`ask_peer`、跳数收敛、全员急停、协作舱连线及可选飞书群映射。 | 3 名不同模型员工在讨论室跑通 `all`、`moderator` 与 `mentions` 模式，`@提及` 与 `ask_peer` 在回放场景下零重复唤醒，达到 `maxAutonomousHops` 自动收敛汇报，点击停止即刻刹停全员并在协作舱正确渲染实时互动边。 |

- **质量与测试门禁。** 每个阶段维持受影响包逐文件 100% `test:coverage`，为模型可见与产品用户可见变更补充[无密钥录制会话快照](../testing.zh.md)，为界面变更录制真实流程 GIF，并通过 `typecheck`、`lint`、`verify-client-ui-i18n`、`verify-client-css-tokens`、`doc-sync` 与 [verify-desktop-webview.ts](../../scripts/verify-desktop-webview.ts)。
- **打包与架构边界。** 全部能力仅通过 [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) 交付，不向 [upstream-intake-registry.ts](../../scripts/upstream-intake-registry.ts) 新增上游补丁，并通过 [verify-desktop-cua-hygiene.mjs](../../scripts/verify-desktop-cua-hygiene.mjs) 守住 `15,000,000` 字节压缩 DMG 总增量上限。
- **按阶段独立回退。** A1 阶段策略开关（`pairFirstEnabled`、`fastVoiceDispatchEnabled`）可在密封 manifest（元数据清单）中独立关闭并无损退回 P2 行为；A2 至 A4 的 `worktree`、`MemoryUpkeepService`、`Look Around` 与 `EmployeeGroupRoom` 各自独立门控，升级或回退期间既有员工档案、记忆与普通对话均保持可读。
- **零外部 CLI harness 绑定。** 外部 CLI harness 适配器刻意不纳入本计划范围，确保每位桌面用户只需标准模型 API Key 即可完整使用多模型员工、独立 worktree 与团队自主讨论。
