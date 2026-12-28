# Octopus 升级计划 A：Skydive 式实时互动桌面协作与借鉴 Orca 的多模型 AI 员工体系

[English](2026-12-28-octopus-skydive-assist-and-orca-employees.md) | 中文

## 概述

**第一轮评审修订版。** 本方案在已落地的 [P2 阶段语音与交互式桌面协作](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md)与 [AI 员工配置基线](2026-12-23-octopus-ai-employee-settings-and-workbench.zh.md)之上定义五个有序阶段（A1 至 A5）：在补齐原生安全追加／插入写入的前提下，将桌面协作升级为 Skydive 式实时互动副驾驶；借鉴 [Orca Bots](https://orca.dev/docs/bots) 的核心能力，通过向后兼容的增量存储表在 Octopus 自有内置多模型运行时内演进个体 AI（人工智能）员工（不要求用户安装 Claude Code、Antigravity 等外部 CLI（命令行界面）harness）；将完整的 Git `worktree` 生命周期拆分为独立阶段；引入员工自主习惯；并在现有已落地的 [GroupRoundScheduler](../../packages/experimental/assistant-registry/src/rounds.ts) 与 [TeamDiscussion.tsx](../../packages/experimental/client-ui-assistants/src/client/TeamDiscussion.tsx) 之上扩展团队同侪自主讨论。

全部改动限定在 [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) 现有固定打包扩展内，保持官方 `apps/desktop`、`packages/bundle/desktop-app`、`desktop-companion` 与 `packages/core/agent-loop` 不变，不向 [upstream-intake-registry.ts](../../scripts/upstream-intake-registry.ts) 新增上游补丁，并守住 `15,000,000` 字节压缩 DMG 增量上限。飞书扫码接入与本计划按统一顺序协同推进（见[简单计划 B](2026-12-28-octopus-feishu-qr-onboarding.zh.md)：先落地 B1 单机器人仅拥有者私聊，再在 A2 之后推进 B2 多机器人按员工绑定）。

## 第一部分：Skydive 式丝滑实时互动桌面协作（A1 / P2.6 阶段）

当前桌面协作仍偏向在重表单弹窗里预写完整单轮任务、再点二次确认，进入悬浮条后缺少文字输入与回复气泡，且语音发送前强制等待 `1,200 ms`。更关键的是，[assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) 当前的 `propose_edit` 会整段覆盖 `kAXValueAttribute`，而 `observe_app` 出于隐私仅告知字段是否为空（`isEmpty: boolean`）而不向模型暴露原文——若直接配对已有内容的备忘录并口述「再加一条」，将直接抹掉用户原有文字。因此 A1 阶段先落地原生非破坏性追加／插入写入，再在 [P2](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md) 之上、并与 [P2.5 本地语音增强](2026-12-24-octopus-desktop-assistance-voice-p2-5.zh.md)及 [P3 指针控制](2026-12-24-octopus-desktop-assistance-p3-pointer-control.zh.md)互补完成实时副驾驶体验，全程确保所有第 1 级后台 AX 操作期间 `NSWorkspace.shared.frontmostApplication` 与物理指针坐标保持不变。

```text
[1-Click Pair Current App (pairOnly: true) -> Slim Native Confirm Pill]
        |
        v
[Floating Co-Pilot HUD (.nonactivatingPanel, focus-safe, collapsible)]
  |-- Live 2-3 line step & reply bubble (step / edit / ui_action / summary)
  |-- Inline bar text input (bar-text -> submit_followup_turn)
  |-- Fast PTT / optional P2.5 VAD toggle + Stop (barge_in_drain) & Revert last text edit
  |-- 1-click clarification choice chips (ask_assist_question -> resume turn)
        |
        v
[Sealed Multi-Turn Worker (assist-worker.js) <-> Safe Native AX (append / insert / CAS replace)]
```

1. **前置修复：原生安全 `append`／`insert_at_selection` 与非空字段拒覆盖护栏。** 在 [assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts)、[assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts) 与 [assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) 中为 `propose_edit` 增加显式参数 `editOperation: 'replace' | 'append' | 'insert_at_selection'`。在 `assist_ax.m` 内，凡目标控件实时 `kAXValueAttribute` 非空、且其 SHA-256 摘要不匹配**同一 `sessionId`** 此前已核验写入的值（`g_session_authored_digests`），一律在提交前拒绝 `editOperation: 'replace'`（`ASSIST_EDIT_REFUSED_NON_EMPTY_OVERWRITE` -> `not-submitted`）。执行 `'append'` 时，`assist_ax.m` 仅在原生内存本地读取当前 `kAXValueAttribute`（绝不向模型暴露原有用户文本），拼接 `existing + newlineIfNeeded + requestedText` 后写入并核验完整回读，随后记录新的写后摘要；执行 `'insert_at_selection'` 时读取 `kAXSelectedTextRangeAttribute`，若存在非空选区且非本会话所写则拒绝覆盖，仅在零长度光标处本地拼接写入并核验回读。
2. **四层协同的免预填任务一键配对（`pairOnly: true`）。** 跨全部四层放开空初始任务配对：[assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts) 与 [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx) 为当前前台或选中合规应用提供一键 `pairOnly: true` 配对；[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift) 在 `pairOnly` 为真时于 `NativeConfirmView` 展示实时副驾驶本地化说明文案；[assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts) 与 [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts) 仅在 `ticketPayload.pairOnly === true && policy.pairFirstEnabled && policy.multiTurnEnabled` 时放宽 `taskText` 非空校验（核验 `taskTextDigest === sha256('')`），并在 `notifyWorkerReady` 后直接进入 `awaiting_followup`，不发起空的首轮模型请求。
3. **双向悬浮副驾驶 HUD、零迟滞语音与明确的「停止」／「撤销上次填写」区分。** 将 [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift) 的 `NativeControlBarView` 升级为可折叠的 `.nonactivatingPanel` 悬浮胶囊，展示 2 到 3 行实时进展与回复气泡（`step_guidance`、`ui_action_outcome`、`edit_outcome`、`turn_completed.summary`）以及接通 `submit_followup_turn`（`inputModality: 'bar-text'`）的内嵌文字输入框；仅当用户主动点击输入框时接收键盘焦点，按下 `Return` 或 `Escape` 后在 `<= 50 ms` 内归还目标应用焦点，且 `assist_ax.m` 将悬浮条打字归类为辅助控制，绝不误触发观察器暂停。同步增加 `fastVoiceDispatchEnabled`（松手或 P2.5 语义断句完成即刻派发）。由于 `barge_in_drain` 会让已提交的在途 AX 写入完成回读核验，悬浮条显式区分两项操作：**停止／取消**在 `< 20 ms` 内触发 `barge_in_drain` 截断播报、模型流与未提交工具；当本会话的文本 `'append'`、`'insert_at_selection'` 或 `'replace'` 核验完成后，单独提供**撤销上次填写**，基于 `assist_ax.m` 内存中的写前快照，仅在控件实时摘要仍等于写后摘要时 CAS 回写原文本（绝不对 `perform_ui_action` 提供）。
4. **主动澄清工具（`ask_assist_question`）与指代观察标记。** 当 `multiTurnEnabled: true` 时在 [assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts) 与 [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts) 放行 `ask_assist_question({ question, options, speakText? })`。该工具零系统改动，限定 `question <= 200` 字符与 `options <= 4` 项，将问题与回答完整写入 `_no-cwd` JSONL，在悬浮条展示不抢焦点的快捷选项胶囊（同时接受语音或文字回答）并干净地转入 `awaiting_followup`。扩展 [assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) 的 `observe_app`，返回脱敏的 `focusedControlRef`、`lastMutatedControlRef`、`sessionAuthored: boolean` 与 `changedSinceLastTurn` 标记，使多轮口语追问准确选择 `'append'` 或 `'replace'`。

| 模块 | 归属文件 | 约定与策略边界 |
| --- | --- | --- |
| 原生安全文本写入模式 | [assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m)、[assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts)、[assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts) | `replace` 在提交前拒绝覆盖非空且非本会话所写字段；`append` 与 `insert_at_selection` 仅在原生内存内读取并拼接文本（绝不向模型泄露既有原文）并核验完整回读。 |
| 四层免脚本一键配对 | [assist-config.ts](../../packages/experimental/desktop-operation/src/assist-config.ts)、[assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift)、[assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts) | 新增 `pairFirstEnabled` 与 `fastVoiceDispatchEnabled`（公开发行默认 `false`，内部试点开启），均强制依赖 `multiTurnEnabled: true`；空 `taskText` 须在 Host、Helper、Service、Worker 四层同时命中 `pairOnly === true`。 |
| 悬浮 HUD、停止与文本撤销 | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift) | 内嵌输入提交、快捷选项点击与**撤销上次填写**均须通过硬件 CGEvent 归属核验；撤销基于实时摘要 CAS，且绝不适用于 `perform_ui_action`。 |
| 可量化焦点与指针不变量 | [verify-desktop-operation-macos-installed.mjs](../../scripts/verify-desktop-operation-macos-installed.mjs) | 断言全部第 1 级后台 `observe_app`、`propose_edit` 与 `perform_ui_action` 期间 `NSWorkspace.shared.frontmostApplication?.processIdentifier` 与 `CGEventGetLocation` 坐标不变，且悬浮条输入提交后 `<= 50 ms` 归还目标窗口焦点。 |

## 第二部分：借鉴 Orca Bots 的多模型个体 AI 员工体系（A2、A3 与 A4 阶段）

[Orca Bots](https://orca.dev/docs/bots) 把 AI 助手塑造成拥有独立主目录、记忆整理、隔离 worktree、主动只读巡检、定时任务与访问控制的数字同事。与 Orca 依赖外部开发者 CLI（Claude Code、Codex、Antigravity 等）不同，Octopus 面向普通桌面用户，要求配好模型 API Key 即可开箱使用，不强迫安装第三方编程 CLI。因此所有员工均运行在 Octopus 自有 Cordis agent（智能体）运行时内，并享有独立的**多模型提供商、模型与推理（reasoning）档位配置**（DeepSeek Chat、DeepSeek Reasoner、OpenAI 兼容接口、Anthropic、通义千问或本地模型）。

为确保回退到旧版 Octopus 时 100% 兼容，[schema.ts](../../packages/experimental/assistant-registry/src/schema.ts) 中使用 `.strict()` 且要求活跃记录 `responsibility` 非空的 `assistantProfileSchema`（`profiles` 表）必须保持原封不动。全部新增员工配置沿用 `schedule_bindings` 与 `org_handoffs` 既有模式，落盘在 `assistantsDomainSpec`（`version: 1`、`layout: 'single'`）下的增量并列表内，旧版本读取时会自动忽略未知增量表，绝不导致整个员工存储无法打开。

| 阶段 | 能力项 | 归属模块 | 运行时行为与代码级保障 |
| --- | --- | --- | --- |
| A2 | 增量 `employee_settings` 表与 `executionOrigin` 模型锁定 | [schema.ts](../../packages/experimental/assistant-registry/src/schema.ts)、[index.ts](../../packages/experimental/assistant-registry/src/index.ts) | 新增以 `AssistantProfileId` 为键的 `employee_settings` 表（含 `onboardingState: 'first_run' | 'ready'`、`workspaceIsolation`、`lookAroundPolicy`、`memoryUpkeepPolicy`、`folderId`、`pinnedOrder`、`whoCanAsk`）。更新 `index.ts` 的路由解析接口接受 `executionOrigin: 'interactive' | 'background'`：单聊交互继续尊重 `conv.modelOverride`，所有后台执行（定时任务、飞书轮次、讨论轮次、巡检、记忆整理）一律忽略 `conv.modelOverride` 并严格锁定 `profile.defaultModel`。 |
| A2 | `firstRun` 首单自引导与统一**等你处理**工作台 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)、[session-decisions](../../packages/experimental/session-decisions/README.zh.md) | 空白新建员工时即刻往 `profiles` 写入合法非空的本地化初始 `responsibility`（保证旧版与 `assistantProfileSchema` 校验直接通过），同时在 `employee_settings` 记入 `onboardingState: 'first_run'`；完成首件小任务后弹出可确认的 `updateProfile` 细化建议并将状态切换为 `'ready'`。在侧边栏与目录聚合展示待回答澄清问题与工具审批的**等你处理**计数。 |
| A3 | 完整 Git `worktree` 隔离任务生命周期 | [worktree](../../packages/experimental/worktree/README.zh.md)、[worktree-review](../../packages/experimental/worktree-review/README.zh.md)、[desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) | 现有 `worktree` 仅支持基于已提交 `HEAD` 的 `create`（不会带入未提交改动）与 `restore`，且 `worktree-review` 默认处于 `defaultEnabled: false`。A3 阶段补齐启动前脏工作区检测提醒（让用户明确选择原位执行或从干净 `HEAD` 创建 worktree）、新增 `applyOrMergeWorktree`（冲突时干净拒绝）与 `discardWorktree`（删除工作区目录与临时分支），并在员工工作台启用 worktree 变更审阅界面。 |
| A4 | 空闲 `MemoryUpkeepService` 加一键撤销 | [schema.ts](../../packages/experimental/assistant-registry/src/schema.ts)、[assistant-registry](../../packages/experimental/assistant-registry/README.zh.md) | 新增增量表 `memory_upkeep_snapshots` 按员工保存有界的整理前 `MemoryEntry[]` 回滚快照。员工在有新完成对话的次日空闲期以 `executionOrigin: 'background'` 运行无工具记忆整理，去重压缩记忆条目，用户可对比差异并一键**撤销**无损还原。 |
| A4 | 只读主动巡检（Look Around）、自然语言定时任务、分组与 `whoCanAsk` | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[schedule](../../packages/schedule/schedule/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md) | 新增可选只读 `Look Around` 巡检（严格零写文件／零命令变更／零外发 IM 的 `CapabilityPolicy`）向工作台推送**建议下一步**卡片，支持自然语言创建 `EmployeeScheduleBinding` 定时任务、侧边栏文件夹与置顶、脱敏模板导入，并维护供[简单计划 B 的 B2 阶段](2026-12-28-octopus-feishu-qr-onboarding.zh.md)消费的 `whoCanAsk` 访问白名单。 |

- **零上游 schema 漂移。** 全部增量表保留在 `assistantsDomainSpec`（`version: 1`）内并遵循[评审持久化类型变更](../cookbook/reviewing-persistence-type-changes.zh.md)，不改动上游 `schedule` schema 或 `packages/core/agent-loop`。
- **非 Git 与脏工作区诚实提示。** 非 Git 目录明确回退为 `'in-place'`；存在未提交改动的 Git 工作区在新建基于 `HEAD` 的 worktree 前给出清晰选择，避免用户误以为未提交改动会被自动带入。
- **外部提问者身份归属（`actsFor`）。** 经由[简单计划 B 的 B2 阶段](2026-12-28-octopus-feishu-qr-onboarding.zh.md)进入的飞书轮次均加盖 `actsFor`（拥有者或受邀主体）并受 B2 非拥有者受限 `CapabilityPolicy` 约束。

## 第三部分：基于既有 `GroupRoundScheduler` 扩展团队同侪讨论（A5 阶段）

Octopus 已在 [rounds.ts](../../packages/experimental/assistant-registry/src/rounds.ts) 落地了持久化多席位讨论调度器（`GroupRoundScheduler` 与 `DurableRoundJournal`，经由单次原子文件替换 `atomicStageCWrite` 持久化），并在 [TeamDiscussion.tsx](../../packages/experimental/client-ui-assistants/src/client/TeamDiscussion.tsx) 提供了提交、有界交接（`maxHandoffsPerRound`）、取消（`cancelRound`）与持久化公开 transcript（文本记录）界面。因此 A5 阶段不再另造重复的 `EmployeeGroupRoom` 存储，而是直接扩展 `GroupRoundScheduler` 与 `TeamDiscussion.tsx`，让不同模型的员工同室自由讨论。

```text
[TeamDiscussion.tsx: Human Prompt + ReplyMode (lead_first | all_seats | mentions_only)]
        |
        v  (scheduleRoundStored -> admits initial slots <= maxSeatsPerRound (<= 8))
[GroupRoundScheduler.executeRound (active slot executes under executionOrigin: 'background')]
  |-- Optional mid-turn: ask_peer(targetSeat, q) -> idle seat at peerConsultDepth=1 (no recursion)
  |-- Turn end: parse out-of-code-fence @SeatName -> handoffTargets (excluding consulted seats)
        |
        v  (ONE atomic saveRound(round) committing reply, consultedSeatIds, handedOffSeatIds, new slots)
[Unified budget check: executedSlots + consults < maxTotalSlotExecutionsPerRound (12) & tokens <= cap]
        |
        +--> Budget reached or no new mentions -> Convergence Summary to Human
        +--> Human clicks Stop -> cancelRound() aborts AbortController & freezes round immediately
```

1. **在 `ScheduleRoundOptions` 与 `TeamDiscussion.tsx` 扩展三种发言模式。** 为 `GroupDiscussion` 与 `ScheduleRoundOptions` 新增 `replyMode: 'lead_first' | 'all_seats' | 'mentions_only'`（讨论席位上限提升至 `8` 名）：`lead_first` 先排主控席位（保持现有默认行为）；`all_seats` 为全部活跃席位安排首轮并发独立发言，用于多模型交叉审校或头脑风暴；`mentions_only` 仅排入人类发言中显式 `@提及` 的席位。每个席位均以 `executionOrigin: 'background'` 运行在自身固定模型或员工 `defaultModel` 上。
2. **通过单次 `saveRound` 原子提交多目标 `@提及` 交接。** 将 `SlotExecutionResult.handoffTo?: TeamSeatId` 扩展为 `handoffTargets?: readonly TeamSeatId[]`，在剥离围栏代码块后从 `execResult.text` 解析匹配活跃未退休席位的 `@席位名`。针对 `DurableRoundJournal` 单记录原子落盘的实际存储语义，将 `handedOffSeatIds`、`consultedSeatIds` 与全部新追加的 `RoundSlotJournalEntry`（附带被点名摘录）**合并在同一条 `GroupRoundJournalEntry` 记录上，经由一次 `this.journal.saveRound(round)`（`atomicStageCWrite`）原子写入**，确保崩溃恢复后绝不重复唤醒。
3. **无死锁 `ask_peer` 与统一总执行次数上限。** 仅允许**当前正在执行的单个活跃席位**调用 `ask_peer({ targetSeatName, question })` 请教本轮内处于空闲态的活跃同事；被请教席位在 `peerConsultDepth = 1` 下执行有界单轮回答且工具集中剥离 `ask_peer`，从数学上杜绝甲乙互等死锁；发起席位同步记入 `consultedSeatIds`，避免正文再次提到该同事时触发重复交接。首轮席位、`@提及` 交接席位与 `ask_peer` 请教全部计入统一的 `maxTotalSlotExecutionsPerRound` 上限（默认 `12`，使 8 名成员的 `all_seats` 讨论在 8 次初评之外仍留有最多 4 次交接或请教额度）及 `maxTokensPerRound` 令牌上限。
4. **收敛摘要、即时取消、协作舱连线与飞书群映射。** 达到 `maxTotalSlotExecutionsPerRound` 或 `maxHandoffsPerRound` 而仍有未答点名时，调度器自动汇总共识、分歧与待人类拍板事项并交还控制权；点击**停止**直接调用既有 `cancelRound` 触发 `AbortController` 中止在途执行并冻结后续交接。实时交接与 `ask_peer` 通信边同步投射到 [client-ui-agent-team](../../packages/experimental/client-ui-agent-team/README.zh.md) 右侧协作舱（标明各席位实际模型徽章），并可按需关联[简单计划 B 的 B2 阶段](2026-12-28-octopus-feishu-qr-onboarding.zh.md)的飞书群聊。

## 跨计划统一交付顺序、验收与回退

按第一轮评审建议，计划 B 与计划 A 合并为一套无前置冲突的 7 步落地序列：

| 顺序 | 阶段 | 范围与归属包 | 推进验收条件 |
| --- | --- | --- | --- |
| 1 | B1（[简单计划 B](2026-12-28-octopus-feishu-qr-onboarding.zh.md)） | [desktop-im](../../packages/experimental/desktop-im/README.zh.md)、[im-feishu](../../packages/experimental/im-feishu/README.zh.md)：基于 `lark.registerApp` 的单机器人仅拥有者私聊、`feishu-pending.json` 失败重试与内联 SVG 二维码（`uqr`）。 | 真机扫码激活拥有者私聊且失败不遗留孤立应用、拒绝非拥有者与群聊，并通过 [verify-desktop-im-installed-flows.mjs](../../scripts/verify-desktop-im-installed-flows.mjs)。 |
| 2 | A1 · Skydive 副驾驶（P2.6） | [desktop-operation](../../packages/experimental/desktop-operation/README.zh.md)：原生安全 `append`／`insert_at_selection` 与非空 `replace` 拒覆盖、四层 `pairOnly` 启动、悬浮 HUD 内嵌 `bar-text` 与回复气泡、快速语音加停止／CAS 文本撤销及 `ask_assist_question`。 | 配对已有内容的 `Notes.app` 备忘录并说「再加一条」时不抹掉原有正文；第 1 级后台 AX 操作期间前台应用 PID 与指针坐标不变；撤销按摘要 CAS 准确还原；通过 [macOS 安装态检查](../../scripts/verify-desktop-operation-macos-installed.mjs)。 |
| 3 | A2 · 多模型员工核心 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)、[session-decisions](../../packages/experimental/session-decisions/README.zh.md)：增量 `employee_settings` 表、`executionOrigin: 'background'` 模型锁定、带合法初始职责的 `firstRun` 与**等你处理**工作台。 | 旧版回退读取测试打开新版 `assistants.json` 零 schema 报错；后台任务忽略 `conv.modelOverride` 严格锁定 `profile.defaultModel`；两名不同模型员工并行无漂移。 |
| 4 | A3 · Git `worktree` 生命周期 | [worktree](../../packages/experimental/worktree/README.zh.md)、[worktree-review](../../packages/experimental/worktree-review/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)：脏工作区预检、`applyOrMergeWorktree`、`discardWorktree` 与启用的员工 worktree 审阅界面。 | 脏工作区在从 `HEAD` 分支前给出明确提示；干净 worktree 任务支持看 diff、无冲突合并或干净拒冲突，以及丢弃时彻底清理目录与临时分支。 |
| 5 | B2（[简单计划 B](2026-12-28-octopus-feishu-qr-onboarding.zh.md)） | [desktop-im](../../packages/experimental/desktop-im/README.zh.md)、[im-feishu](../../packages/experimental/im-feishu/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)：多机器人 `feishu-<connectionId>.json` 与 `sqlite:desktop-im:feishu:<connectionId>`、一对一 `profileId` 绑定、富卡片及非拥有者受限策略／`lark-cli` 隔离。 | 两名员工机器人以各自模型与记忆并行在线；非拥有者提问无法调用终端或拥有者 `lark-cli` 会话。 |
| 6 | A4 · 员工自主习惯 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[schedule](../../packages/schedule/schedule/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)：`MemoryUpkeepService` 加 `memory_upkeep_snapshots` 撤销、只读 `Look Around`、自然语言定时任务与分组置顶。 | 记忆整理可压缩重复条目并经撤销精确还原；`Look Around` 零写文件／零命令变更／零外发 IM；定时任务跨崩溃对 `(scheduleId, occurrenceAt)` 严格去重。 |
| 7 | A5 · 团队同侪讨论扩展 | [assistant-registry](../../packages/experimental/assistant-registry/README.zh.md)、[client-ui-assistants](../../packages/experimental/client-ui-assistants/README.zh.md)、[client-ui-agent-team](../../packages/experimental/client-ui-agent-team/README.zh.md)：扩展 `GroupRoundScheduler` 与 `TeamDiscussion.tsx` 的三种发言模式、单记录 `saveRound` 多目标交接、深度为 1 的 `ask_peer`、统一 12 次执行上限与协作舱连线。 | 多模型团队跑通 `lead_first`、`all_seats` 与 `mentions_only` 模式，拦截递归 `ask_peer` 死锁，守住 12 次总执行上限，`cancelRound` 即刻停笔，并在协作舱渲染实时连线。 |

- **质量与测试门禁。** 每个阶段维持受影响包逐文件 100% `test:coverage`，为模型可见与产品用户可见变更补充[无密钥录制会话快照](../testing.zh.md)，为界面变更录制真实流程 GIF，并通过 `typecheck`、`lint`、`verify-client-ui-i18n`、`verify-client-css-tokens`、`doc-sync` 与 [verify-desktop-webview.ts](../../scripts/verify-desktop-webview.ts)。
- **打包与架构边界。** 全部能力仅通过 [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) 交付，不向 [upstream-intake-registry.ts](../../scripts/upstream-intake-registry.ts) 新增上游补丁，并通过 [verify-desktop-cua-hygiene.mjs](../../scripts/verify-desktop-cua-hygiene.mjs) 守住 `15,000,000` 字节压缩 DMG 总增量上限。
- **经核验的降级安全与分阶段回退。** 由于 `profiles` 保持严格 v1 schema 不变且新增员工状态落入增量表（`employee_settings`、`memory_upkeep_snapshots`），回退至旧版桌面端时既有员工、记忆与对话全部保持可读。A1 策略开关（`pairFirstEnabled`、`fastVoiceDispatchEnabled`）与 A3 至 A5 能力各自独立门控。
- **零外部 CLI harness 绑定。** 外部 CLI harness 适配器保持不在本计划范围内，确保每位桌面用户仅凭标准模型 API Key 即可完整获得多模型员工、隔离 worktree 与团队同侪讨论。
