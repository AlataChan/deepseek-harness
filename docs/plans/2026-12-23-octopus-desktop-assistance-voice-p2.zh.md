# Octopus 语音与交互式桌面协作设计方案

[English](2026-12-23-octopus-desktop-assistance-voice-p2.md) | 中文

## 概述

**设计提案，待评审。** 将 [Octopus 桌面协作](2026-12-19-octopus-desktop-assistance.zh.md)从单轮文本字段填写扩展为 Apple Silicon Mac 上的免手动切换、多轮语音与交互式桌面协作工作流。用户可以直接在设置面板里语音录入任务，或在停留在目标应用内时按住悬浮条上的按住说话控件发出后续指令，离线收听简洁的语音引导或完成反馈，并连续完成多步常规界面操作，无需每说一句话都重新点击确认弹窗。

本方案在现有签名辅助进程与密封工作进程架构之上组合四项能力。本地按住说话语音识别通过已播种的 `@deepseek-ai/dsh-experimental-desktop-operation` 覆盖层复用按需下载的 [SenseVoice](../../packages/experimental/speech-to-text-sensevoice/README.zh.md)，确保原始音频永不离开本机、安装包不塞入模型权重，且与可选的 `voice-input-bundle` 无冲突共存。持久配对应用会话在原生「开始」时一次授权选定应用实例，并在语音或文字追问轮次、按住说话即时打断以及暂停态语音恢复之间保持存活，直到用户停止任务、关闭悬浮条或空闲租约到期。离线语音播报通过 macOS `AVSpeechSynthesizer` 实现，悬浮条提供静音开关与 20 ms 内即时打断机制。受控界面导航新增无坐标辅助功能动作（`perform_ui_action`），由默认拒绝的正向单控件白名单准入、不可自动重放的可观测后置条件核验以及第二道确定性黑名单防火墙共同守门。

本次升级继续沿用经由 HTTPS 的 `deepseek-official` 与 `deepseek-flash`（`llm-deepseek` 与 `llm-deepseek-api-key`），保持官方 `apps/desktop`、`packages/bundle/desktop-app` 与 `desktop-companion` 产品逻辑不变，在通过 P2 阶段验收前使全部新能力在公开发行包中保持默认关闭，并严格守住 15,000,000 字节压缩安装包增量上限。

## 两种模式下的端到端语音工作流

两种模式均从绑定至选定运行中应用实例的一次显式原生确认启动，并共用同一套本地语音管线、悬浮控制条和只读会话 transcript（文本记录）历史。

| 场景 | 教我做 · Guide me | 帮我做 · Do it for me |
| --- | --- | --- |
| 设置与一键语音就绪 | 打开桌面协作，自动带入主输入框尚未发送的草稿，并点击内嵌麦克风按钮。若本地 SenseVoice 尚未就绪，在弹窗内通过 `DesktopAssistRemote` 直接提供一键下载准备（支持 `HF-Mirror` 或 `Hugging Face`）。 | 口述任务（例如「打开备忘录，写一份今天的会议清单」）。按住说话后识别结果填入可编辑任务框，按需自动准备受支持的快捷应用（`TextEdit` 或 `Notes`），再交由一次原生确认启动。 |
| 首轮执行与语音反馈 | 在目标控件上绘制点击穿透高亮框，并在未静音时通过 `AVSpeechSynthesizer` 朗读简短引导步骤。 | 在目标应用的授权窗口范围内依次执行通过正向准入的界面导航与核验后的后台文本填写，完成后在不抢占前台焦点的情况下播报简洁摘要。 |
| 悬浮条免切窗语音追问 | 停留在目标应用内按住悬浮条上的「按住说话」按钮或已检查冲突的 `⌥Space` 快捷键发起追问。1,200 ms 预览气泡展示识别文本并提供取消（`Escape`），若预览期内再次开口则自动丢弃临时文本，确认后下发 `submit_followup_turn`。 | 按住说话直接给出下一步要求（例如「再加一条预算评审」或「切到第二个标签页」）。配对工作进程沿用当前应用授权继续执行，无需再次弹出原生启动确认框。 |
| 即时打断与暂停态语音恢复 | 在 `active_turn` 期间按下按住说话会在 20 ms 内切断语音播报，通过 `barge_in_pause` 打断当前引导轮次并立即录入替换问题。在 `paused` 状态下按下按住说话可直接口述新问题恢复执行，按 `Escape` 取消则保持暂停。 | 在 `active_turn` 期间按下按住说话会在 20 ms 内静音，立刻吊销并暂停尚未提交的工作，同时等待已发起的 AX 改动在核验时限内落定，并将替换指令排队等待 `turn_settled`。在 `paused` 状态下按住说话可在预览结束后干净恢复，先重新观察用户手动改动再继续执行。 |
| 高影响与未准入控件 | 指向「发送」「提交」「删除」或无标签图标按钮等高影响或未准入控件，并语音提醒必须由用户本人点击。 | 拒绝自动点击任何未准入、陌生本地化、发生变动或高影响控件，返回 `requires-user-click`，通过 `point_to_control` 高亮目标并语音提示确认，等待用户亲自点击。 |

## 架构与能力归属

由于 `deepseek-flash` 仅接收文本和图片而不提供原生双向语音流，Octopus 围绕现有密封图文工作进程构建确定性的本地语音闭环，而不引入云端音频通道或捆绑媒体运行时。

```text
[Setup Modal Mic / Floating Bar PTT (⌥Space)]
        |  16 kHz mono PCM16 WAV (volatile RAM only, <= 60 s, 0 disk writes)
        v
[Companion Host DesktopAssistService -> ctx.speechToText | scoped SenseVoiceWorker]
        |  plain-text transcript -> 1200 ms cancelable bar preview -> SessionEvent (JSONL)
        v
[Sealed Multi-Turn Worker (assist-worker.js -> deepseek-flash HTTPS)]
        |---> observe_app / point_to_control
        |---> propose_edit (AXTextArea / AXTextField verified write + readback)
        |---> perform_ui_action (positive control allowlist + postcondition + firewall)
        v
[Signed Native Helper Floating Bar + macOS AVSpeechSynthesizer (< 20 ms barge-in)]
```

每一层均在不可信界面、本地语音识别、原生 macOS 强约束与密封模型执行之间保持清晰边界。

| 层级 | 归属文件 | 职责 |
| --- | --- | --- |
| 兼容播种校验的语音覆盖层与运行时闭包 | [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json)、[seed-desktop-profile-plugin.mjs](../../scripts/seed-desktop-profile-plugin.mjs)、[desktop-operation package.json](../../packages/experimental/desktop-operation/package.json)、[cli package.json](../../apps/cli/package.json)、[voice-input-bundle](../../packages/experimental/voice-input-bundle/README.zh.md) | 保持 `desktop-profile-plugins.json` 仅收录通过 `validatePluginDir`（声明 `dsh.bundle.patch` 与 web `dsh.client`）的覆盖层；绝不将原始 `speech-to-text`、`speech-to-text-sensevoice`、`api-speech-to-text` 或无前端的 `voice-input-bundle` 列入其中。由 `@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 导出 `SenseVoiceWorker`，在 `desktop-operation/package.json` 的 `dependencies` 中加入 `@deepseek-ai/dsh-experimental-speech-to-text`、`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 与 `@deepseek-ai/dsh-subprocess`（`workspace:*`），并在 `apps/cli/package.json` 的 `dependencies` 中显式声明 `speech-to-text` 与 `speech-to-text-sensevoice`，确保 `collect-runtime-deps.mjs` 将其与 `sherpa-onnx-node` 打入 `Contents/Resources/resources/harness/node_modules/`，且零嵌套重复 `@deepseek-ai/*` 副本、零预捆绑模型权重。 |
| 客户端设置弹窗与输入框桥接 | [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx)、[mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) | 打开弹窗时带入主输入框未发送草稿，通过 `DesktopAssistRemote`（`getVoiceStatus`、`followVoiceStatus`、`prepareVoiceModel`、`cancelVoicePreparation`）内嵌展示 SenseVoice 就绪状态与下载进度（`HF-Mirror` 或 `Hugging Face`），借助 Web Audio 录制 16 kHz 单声道 PCM16 WAV 并经 `transcribeSetupAudio` 填入可编辑任务草稿。 |
| Companion Host 语音归属与托管管道 | [assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts)、[assist-remote.ts](../../packages/experimental/desktop-operation/src/assist-remote.ts)、[assist-supervisor.ts](../../packages/experimental/desktop-operation/src/assist-supervisor.ts) | 当用户启用了可选的 `voice-input-bundle` 时动态复用[语音输入子系统](../subsystems/voice-input.zh.md)上的 `ctx.get('speechToText')`（`sensevoice-local`），否则由插件内部持有共享 `dshHomePath('speech-to-text', 'sensevoice')` 与 `ctx.subprocess` 的独立 `SenseVoiceWorker` 实例（随 `ctx.effect()` 释放），绝不重复注册全局 `ctx.speechToText` 或全局 `speechController`（`'speech'`）。经由认证托管管道中继有界 `transcribe_bar_audio` 请求，支持按 Escape 或停止通过 `AbortSignal` 取消，且绝不落盘或外发原始音频。 |
| 签名原生辅助进程 | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift)、[assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) | 在 `__TEXT,__info_plist` 中嵌入 `NSMicrophoneUsageDescription`，在 `--probe` 中无弹窗回报麦克风授权状态，仅在按住说话期间通过 `AVAudioEngine` 采集易失内存 PCM16 音频，落实打断控制与 `settling_interrupted_turn` 落定栅栏，展示 1,200 ms 可取消预览气泡，通过 `AVSpeechSynthesizer` 播报简短提示，并对 `perform_ui_action` 实施正向控件准入、可观测后置条件核验与黑名单覆写拦截。 |
| 密封多轮工作进程与持久动作存储 | [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts)、[assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts)、[assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts)、[desktop-operation README](../../packages/experimental/desktop-operation/README.zh.md) | 在不可变的初始启动授权（`targetPid`、进程启动时间、bundle 身份、`allowedDocuments`、模式、图片策略与路由摘要）下，使封闭 Cordis `agent loop（智能体循环）` 跨追问轮次存活，每次调度前将已确认轮次文本刷盘写入 `_no-cwd` 会话 JSONL，执行单调 `turnSeq` 落定栅栏与不确定界面动作禁止重放规则，在 `DESKTOP_ASSIST_ACTIONS_VERSION = 4` 下持久化 `action_kind`，并在停止或空闲租约到期时确定性释放退出。 |

## 多轮协议、语音管线与会话状态

### 有界本地音频采集与转写

1. 按住说话采集仅在用户物理按住悬浮条麦克风按钮或已检查冲突的 `⌥Space` 快捷键期间运行（由辅助进程核验硬件输入归属）。严禁后台常驻监听、唤醒词或持续麦克风采集流。
2. 音频采集固定使用 16 kHz、单声道、有符号 16 位小端 PCM 并封装标准 WAV 头，时长硬上限为 `maxPttDurationMs`（`60000` ms，即 `1,920,000` 字节 PCM 载荷）。触及上限时自动干净结束采集并提交转写。
3. 全部音频缓冲区仅驻留在易失内存中。辅助进程在发送 `transcribe_bar_audio` 帧或收到 `Escape`、停止、接管取消后立即清零并释放 PCM 缓冲区；Companion Host 绝不向磁盘、SQLite 或附件存储写入任何音频数据。
4. SenseVoice 返回非空识别文本后，`AssistBarView` 展示持续 `transcriptPreviewMs`（`1200` ms）的可取消预览气泡。在预览计时器结束前按下 `Escape`、点击取消或再次按住说话重新开口，均立刻丢弃临时文本，防止被替代的口语误发给模型。

### 辅助进程与工作进程的多轮帧协议与打断落定

经过认证的 Unix 套接字对在保留既有握手、心跳与吊销保障的基础上，新增四类轮次级单调序号消息：

- `barge_in_pause`：`{ op: 'barge_in_pause', revocationSeq, interruptedTurnSeq }`。在 `active_turn` 期间触发经硬件归属核验的按住说话时立刻发出（同步在 20 ms 内切断语音播报）。工作进程通过 `activeRuntime.revokeAndPause(revocationSeq)` 抬升吊销序号，立即中止在途模型流与尚未提交的工具调用，仅允许已发起的 AX 写入或界面动作在有界时限（不超过 `max(readbackTimeoutMs, uiActionVerifyTimeoutMs)`）内完成核验，随后回复 `turn_settled`。
- `turn_settled`：`{ op: 'turn_settled', sessionId, turnSeq, settledState: 'paused' | 'awaiting_followup' | 'unresolved' }`。在被打断的轮次进入稳定状态后发出，明确告知辅助进程目标应用当前是否可安全承接替换语音轮次（`paused` 或 `awaiting_followup`），抑或需要用户手动核查（`unresolved`）。
- `submit_followup_turn`：`{ op: 'submit_followup_turn', turnSeq, supersedesTurnSeq?, text, inputModality: 'voice' | 'bar-text', expectedRevocationSeq, resumeFromPaused: boolean }`。仅在取得硬件归属确认（悬浮条文本回车或按住说话预览期自然确认）且不存在未落定前序轮次后才发出。当 `resumeFromPaused` 为 `true`（源自 `paused` 或已落定的 `barge_in_pause` 语音恢复）时，工作进程核验 `pausedLeaseTimeoutMs` 未过期、按 `expectedRevocationSeq` 续期租约、将该文本作为标准用户消息 `SessionEvent` 追加入 `_no-cwd` JSONL 日志并刷盘确认（模型可见即已记录），同时授予一次新的 `observe_app` 许可，确保模型先观察用户的手动改动再采取动作。辅助进程与工作进程均直接丢弃所有 `turnSeq < activeTurnSeq` 的迟到事件或完成帧，防止旧轮次迟到完成误发或覆盖已被替代的语音文本。
- `turn_completed`：`{ op: 'turn_completed', sessionId, turnSeq, outcome, verifiedEdits, verifiedActions, summary, speakText }`。工作进程在多轮模式下正常完成未被打断的单轮任务时发送该帧，随后转入 `awaiting_followup` 并启动 `idleFollowupTimeoutMs`（`300000` ms，每次有效追问或继续时续期）。只有显式停止、关闭悬浮条、归属丢失、致命错误或 `idleFollowupTimeoutMs` 到期时，才发出终态 `worker_result` 并终止整个进程组。

### 跨追问轮次的不可变配对会话范围

追问轮次绝不会放宽原生「开始」时授予的权限。目标应用 PID 与内核启动时间、bundle 身份、规范文档范围上限、模式（`guide` 不得升级为 `edit`）、图片共享策略（`text-only` 不得升级为 `masked`）、模型路由摘要与白名单在整个配对会话生命周期内保持不可变。若语音追问试图操控其他应用（例如「现在打开 Safari 搜索……」），工作进程不会对配对应用外执行任何动作，而是通过悬浮条提示与语音简洁告知用户为该应用开启新的配对会话。

### 语音播报与即时打断规则

当 `spokenFeedbackEnabled` 为 `true` 且悬浮条未静音时，`AssistUI.swift` 使用 macOS `AVSpeechSynthesizer` 按当前会话语言（`zh-CN` 或 `en-US`）朗读 `point_to_control` 引导步骤、`turn_completed` 摘要以及高影响拦截提示中的有界 `speakText` 字段（不超过 `160` 字符）。按下按住说话、点击**我来接管**、在目标应用中输入、切换静音或触发停止时，均在 20 ms 内调用 `stopSpeaking(at: .immediate)`，避免播报打断用户或回灌进麦克风；其中在 `active_turn` 期间按下按住说话会同步发送 `barge_in_pause` 并进入 `capturing_ptt`，而在 `paused` 期间按下按住说话会开启语音采集并在取消时干净回到 `paused`。

### 配对会话状态机

| 状态 | 进入触发 | 允许的下一状态转移 |
| --- | --- | --- |
| `awaiting_confirm` | 辅助进程展示 `NativeConfirmView` | 经核验的「开始」→ `active_turn`；取消或超时 → `terminated` |
| `active_turn` | 首次启动或已接受 `submit_followup_turn` | 单轮完成（`multiTurnEnabled: true`）→ `awaiting_followup`；单轮完成（`multiTurnEnabled: false`）→ `terminated`；按住说话（`barge_in_pause` 且 20 ms 内静音）→ `capturing_ptt`（`returnState: 'paused'`）；用户输入、接管或界面动作结果未知 → `paused`；提交后崩溃未决 → `unresolved`；停止或归属丢失 → `terminated` |
| `awaiting_followup` | 工作进程发出 `turn_completed` | 按住说话 → `capturing_ptt`（`returnState: 'awaiting_followup'`）；提交悬浮条文本 → `active_turn`；空闲超时、停止或关闭悬浮条 → `terminated` |
| `paused` | 目标应用输入、我来接管、焦点保护拒写、界面动作结果未知或 `barge_in_pause` 落定 | 经核验的「继续」按钮 → `active_turn`；在 `pausedLeaseTimeoutMs` 内按住说话 → `capturing_ptt`（`returnState: 'paused'`）；暂停租约到期或停止 → `terminated` |
| `capturing_ptt` | 在 `awaiting_followup`、`active_turn` 或 `paused` 下经核验按下按住说话 | 松开按键 → `transcribing_ptt`；`Escape` 或取消 → `returnState`（`awaiting_followup` 或 `paused`）；停止或关闭悬浮条 → `terminated` |
| `transcribing_ptt` | 有界 WAV 已发送至 Host 本地 SenseVoice | 非空识别完成 → `previewing_transcript`；空文本、失败或取消 → `returnState`；停止 → `terminated` |
| `previewing_transcript` | 悬浮条展示非空文本 `transcriptPreviewMs` | 计时结束且前序轮次已落定 → `active_turn`（发送 `submit_followup_turn`）；计时结束但被打断轮次尚未落定 → `settling_interrupted_turn`；再次按住说话 → 丢弃并进入 `capturing_ptt`；取消或 `Escape` → `returnState`；停止 → `terminated` |
| `settling_interrupted_turn` | 替换语音预览期结束时，被打断的 `turnSeq` 尚未收到 `turn_settled` | 在有界核验时限内收到 `turn_settled`（`paused` 或 `awaiting_followup`）→ `active_turn`（携带 `supersedesTurnSeq` 发送 `submit_followup_turn`）；收到 `turn_settled`（`unresolved`）或超时 → 丢弃待发文本并提示后进入 `unresolved`；取消或 `Escape` → `paused`；停止 → `terminated` |
| `unresolved` | 提交后发生崩溃、写入失败或核验落定超时 | `edit` 记录仅允许本机恢复核查、`ui_action` 记录交由用户手动查看应用窗口（不再执行改动）→ `terminated` |
| `terminated` | 停止、关闭悬浮条、致命错误或租约到期 | 终态；释放 `lease.fd`、清零缓冲区、关闭会话并确认拆解完成 |

## 受控界面动作、核验与持久化

### `perform_ui_action` 工具参数与核验规则

为了在文本字段之外支持多步语音界面操作，同时不引入脆弱的屏幕坐标点击或合成 HID 注入，`edit` 模式仅在密封策略开启 `uiActionsEnabled` 时注册第四个模型工具 `perform_ui_action`。

- **参数**：`{ controlRef: string, action: 'press' | 'toggle' | 'select', desiredChecked?: boolean }`。模型只能引用本轮最近一次 `observe_app` 返回的不透明 `controlRef` 标识，禁止传入原始屏幕坐标或调用 `CGEventPost` 合成鼠键事件。`desiredChecked` 仅在 `action === 'toggle'` 时必填、在 `'press'` 与 `'select'` 上必须拒绝，且固定表示动作执行后的期望布尔状态（`true` 表示勾选 `kAXValueAttribute == 1`，`false` 表示取消勾选 `kAXValueAttribute == 0`），而非动作前的状态。
- **执行前校验**：在调用 `AXUIElementPerformAction` 之前，`assist_ax.m` 逐项复核实时 `targetPid` 与内核启动时间、最近观察中窗口与元素的精确 `CFEqual` 身份、`document_matches_scope`、非安全字段分类、正向 `uiActionAllowlist` 规则匹配、黑名单放行、各动作专属前置条件（包括复选框已等于 `desiredChecked` 或处于混合态 `2` 时直接拒发）以及前台 `inputQuietMs` 静默窗口。任一执行前校验不通过均记录 `not-submitted`，绝不调用 `AXUIElementPerformAction`。
- **核验时限与可观测后置条件**：`assist-service.ts` 在授权辅助进程前先向 `desktop-assist-actions.sqlite` 写入持久 `prepared` 行。调用 `AXUIElementPerformAction` 之后，`assist_ax.m` 在 `uiActionVerifyTimeoutMs`（`1500` ms，且受剩余归属时限钳制）内轮询该动作对应的可观测后置条件。仅返回 `kAXErrorSuccess` 而在时限内未观察到后置条件时，绝不判定为 `verified`。只有 `verified` 完成后才自动授予一次新的 `observe_app` 许可，供下一步观察界面变化。
- **不确定结果处置与严格禁止重放**：一旦调用了 `AXUIElementPerformAction`，若 `uiActionVerifyTimeoutMs` 到期仍未观察到约定后置条件、AX 回读出错、核验途中遭遇吊销或辅助进程与工作进程 IPC 中断，持久行立即转入 `unknown`（若崩溃残留 `prepared`，拆解后对账为 `possibly-submitted`），不授予新的 `observe_app` 续行许可，会话转入 `paused`（崩溃场景转入 `unresolved`）等待用户手动核查，且辅助进程、工作进程与模型提示均严格禁止对已提交但未核验的界面动作进行任何自动重放或重试。

| 动作 | 支持的 AX 控件角色 | 必需前置条件 | `uiActionVerifyTimeoutMs` 内的可观测后置条件 |
| --- | --- | --- | --- |
| `toggle` | `AXCheckBox` | 精确 `CFEqual` 身份、`kAXEnabledAttribute == true`、可读布尔 `kAXValueAttribute == !desiredChecked`（混合态 `2` 或已满足目标状态时直接返回 `not-submitted`） | `kAXValueAttribute` 变为 `desiredChecked`（`true` 对应 `1`，`false` 对应 `0`） |
| `select` | `AXRow`、`AXOutlineRow`、`AXTabGroup` 标签按钮/单选、`AXMenuItem` | 精确 `CFEqual` 身份、`kAXEnabledAttribute == true`，且有状态行/标签页动作前处于未选中（`kAXSelectedAttribute == false` 或标签页 `kAXValueAttribute == 0`） | `kAXSelectedAttribute == true`（或标签页 `kAXValueAttribute == 1`），若为瞬态 `AXMenuItem` 则须观测到白名单规则声明的结构变化（`in-scope-window-opened` 或 `menu-closed-focus-updated`） |
| `press` | `AXButton`、`AXPopUpButton`、`AXMenuButton`、`AXDisclosureTriangle` | 精确 `CFEqual` 身份、`kAXEnabledAttribute == true`，且命中的正向 `uiActionAllowlist` 规则已显式声明一项具体 `expectedEffect` | 观测到与声明 `expectedEffect` 一致的状态迁移（`disclosure-expanded-flip`、`popup-or-menu-opened`、`in-scope-window-opened` 或未弹出 `AXSheet` 对话框的 `window-layout-changed`） |

### 默认拒绝的正向控件准入与纵深防火墙

`perform_ui_action` 的自动执行基于默认拒绝的正向单控件准入，而不依赖危险词黑名单兜底。`uiActionAllowlist` 中的每条 `UiActionAllowlistEntry` 必须完整声明 `{ bundleId, signingTeam, minVersion, maxVersion, action, controlRole, expectedEffect, match: { controlIdentifier?: string, exactStaticLabels?: readonly string[] } }`，且 `controlIdentifier` 与 `exactStaticLabels` 至少提供一项非空值；包含通配符（`'*'`）或仅按控件角色放行的条目在配置加载校验阶段即直接拒绝。任何未命中正向准入规则的控件——包括无标签图标按钮、未收录的陌生本地化文案、未建模的第三方控件，以及在观察后标识或标签发生变化的控件——均绝不自动点击，确定性返回 `requires-user-click` 并通过 `point_to_control` 高亮提示。

作为防止未来白名单误配的强制纵深限制，`assist-service.ts`（持久记账前）与 `assist_ax.m`（调用 `AXUIElementPerformAction` 前）仍各自独立执行确定性高影响黑名单，命中时直接覆写正向准入并强制返回 `requires-user-click`：

| 类别 | 确定性黑名单覆写条件（控件角色、子角色、标识或本地化标题/标签） | 强制行为 |
| --- | --- | --- |
| 对外发送与发布 | 匹配 `Send`、`Submit`、`Post`、`Publish`、`Share`、`Reply All`、`发送`、`提交`、`发布`、`分享`、`全部回复` 的控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |
| 破坏性数据改动 | 匹配 `Delete`、`Remove`、`Trash`、`Erase`、`Format`、`Empty`、`Clear All`、`Overwrite`、`删除`、`移除`、`移到废纸篓`、`抹掉`、`清空`、`覆盖` 的控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |
| 资金、授权与应用生命周期 | 匹配 `Pay`、`Buy`、`Purchase`、`Checkout`、`Confirm Order`、`Authorize`、`Grant`、`Install`、`Uninstall`、`Quit`、`支付`、`购买`、`结账`、`授权`、`安装`、`退出` 的控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |
| 系统模态表单与跨应用目标 | 位于 `AXSheet`、`AXSystemDialog`、保存/覆盖弹窗、系统权限弹窗内，或不属于配对 `targetPid` 的任何控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |

无论是正向准入未命中还是触发黑名单覆写，辅助进程均执行零点击，转而调用 `point_to_control` 在屏幕上框出目标按钮，并通过悬浮条与语音给出明确提示（「该操作需由你亲自点击，已为你标出位置」），等待用户手动点击或继续发出其他指令。

### 领域持久化迁移与界面动作对账

保持 `@deepseek-ai/dsh-storage-sqlite` 共享的 `STORAGE_SQLITE_SCHEMA_VERSION` 不变，改为在 [assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts) 中将桌面协作专属领域 `DESKTOP_ASSIST_ACTIONS_DOMAIN = 'desktop_assist_actions'` 的 `DESKTOP_ASSIST_ACTIONS_VERSION` 从 `3` 单调递增至 `4`，遵循[评审持久化类型变更](../cookbook/reviewing-persistence-type-changes.zh.md)。

- **`v3 -> v4` 领域迁移**：在 `u_desktop_assist_actions_actions` 表新增 `action_kind TEXT NOT NULL DEFAULT 'edit'`（`'edit' | 'ui_action'`）、`ui_action_type TEXT`（`'press' | 'toggle' | 'select' | NULL`）与 `desired_checked INTEGER`（`0 | 1 | NULL`）。保留所有既有 `v1`、`v2` 与 `v3` 历史记录（包含未决的 `prepared`、`possibly-submitted` 与 `unknown` 行）为 `action_kind = 'edit'`，并在 `migrationTrail` 中追加 `4`。
- **快照读取器与独立恢复语义**：同步更新 `AssistActionsWriter`、`readAssistActionsSnapshot`、`readAssistActionsSnapshotNonBlocking`、`readAssistActionsSnapshotSync`、`reconcileAssistActionOutcome` 以及客户端卡片与恢复视图，按 `actionKind` 显式分支。`edit` 记录保持既有文本字段标签与 `--recovery-check` 空值核查资格（未决且具备有效目标身份时 `recoveryEligible: true`）；`ui_action` 记录映射为界面动作专属标签（`Action verified`、`Action declined`、`Action not submitted`、`Action requires your click`、`Action result unknown. Check the app window`），并始终置 `recoveryEligible: false`，杜绝界面动作误继承文本字段恢复逻辑。
- **迁移测试夹具**：补充确定性 `v1 -> v4`、`v2 -> v4` 与 `v3 -> v4` 迁移单元夹具，内置未决的旧版 `prepared` 与 `unknown` 文本编辑记录以及新的 `ui_action` 记录，验证旧记录迁移后保持 `actionKind: 'edit'` 且 `recoveryEligible: true`，而 `ui_action` 记录对账后固定为 `recoveryEligible: false`。

## 隐私、权限与配置

### 四项权限降级矩阵

| macOS 权限 | 要求级别 | 缺失或被撤销时的行为 |
| --- | --- | --- |
| 辅助功能（Accessibility） | 所有真实应用模式必需 | 设置面板阻止启动，并引导拖拽授权（`Privacy_Accessibility`）。 |
| 输入监控（Input Monitoring） | 「帮我做」、全局紧急停止与全局 `⌥Space` 按住说话必需 | 「教我做」仍可通过悬浮条按钮使用；「帮我做」与全局快捷键保持关闭（`Privacy_ListenEvent`）。 |
| 麦克风（Microphone） | 可选；仅语音输入需要 | 设置弹窗与悬浮条的文字功能完全可用；语音按钮展示直达 `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` 的引导链接，不阻塞任务。 |
| 屏幕录制（Screen Recording） | 可选；用于窗口标题与授权脱敏画面 | 窗口标题退化为序号/尺寸配合零像素框选预览；任务以 `text-only` 纯文字模式运行（`Privacy_ScreenCapture`）。 |

### 新增密封策略配置项

全部 P2 新配置项在 `DEFAULT_ASSIST_POLICY_CONFIG` 中均默认关闭，由不可变密封策略上限持有（与可写偏好取交集，profile 补丁只能关闭或收紧限制），仅在内测试点 manifest（元数据清单）`p2-internal-pilot-v1` 中按阶段启用。

| 字段 | 公开默认值 | 用途 |
| --- | --- | --- |
| `voiceInputEnabled` | `false` | 启用弹窗与悬浮条的本地 SenseVoice 按住说话语音转写。 |
| `spokenFeedbackEnabled` | `false` | 启用悬浮条的离线 `AVSpeechSynthesizer` 语音引导与结果播报。 |
| `multiTurnEnabled` | `false` | 在一次原生确认下使配对工作进程在 `awaiting_followup` 状态保持跨轮存活。 |
| `uiActionsEnabled` | `false` | 在 `edit` 模式下于正向控件准入与黑名单覆写之后注册 `perform_ui_action`。 |
| `uiActionAllowlist` | `[]` | 正向单控件准入规则列表（`bundleId`、`signingTeam`、版本区间、`action`、`controlRole`、`expectedEffect` 及非空 `controlIdentifier` 或 `exactStaticLabels`）；通配符与仅限角色条目在配置校验时直接拒绝。 |
| `uiActionVerifyTimeoutMs` | `1500` | 调用 `AXUIElementPerformAction` 后的最长后置条件轮询窗口（受归属时限钳制），超时即标记为 `unknown` 且禁止重放。 |
| `maxPttDurationMs` | `60000` | 单次按住说话采集缓冲区的最大时长（16 kHz 单声道 PCM16 下为 `1,920,000` 字节）。 |
| `transcriptPreviewMs` | `1200` | 语音追问轮次下发前在悬浮条上的可取消预览窗口时长。 |
| `idleFollowupTimeoutMs` | `300000` | 处于 `awaiting_followup` 时的最大空闲时长，超时自动关闭配对会话并释放租约。 |

## 分阶段交付与验收

每个子阶段均位于各自独立的密封策略开关之后，须先通过聚焦自动化测试、打包检查与真实应用验收，方可进入下一阶段。

| 阶段 | 交付内容 | 推进条件 |
| --- | --- | --- |
| P2a · 弹窗语音录入与一键就绪 | 导出 `SenseVoiceWorker`，在 [desktop-operation package.json](../../packages/experimental/desktop-operation/package.json) 中声明 `@deepseek-ai/dsh-experimental-speech-to-text`、`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 与 `@deepseek-ai/dsh-subprocess`，并在 [cli package.json](../../apps/cli/package.json) 显式声明直连运行时依赖，在 `DesktopAssistRemote` 暴露无冲突语音方法，在 [mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) 接入 `readComposerDraft`，并在 [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx) 增加内嵌 SenseVoice 就绪引导与按住说话麦克风录入。 | `node scripts/seed-desktop-profile-plugin.mjs fetch` 原样通过 `validatePluginDir` 校验；在 [verify-desktop-operation-macos-installed.mjs](../../scripts/verify-desktop-operation-macos-installed.mjs) 新增安装态烟雾用例 `seeded-speech-sensevoice-resolution-and-coexistence`，证明离线解析 `speech-to-text`、`speech-to-text-sensevoice` 与 `sherpa-onnx-node` 且与 `voice-input-bundle` 无冲突共存；`src/client/**` 与 `src/assist-remote*.ts` 保持 100% V8 覆盖率；验证 `HF-Mirror` / `Hugging Face` 一键准备模型；压缩 DMG 增量为 `0 MB`。 |
| P2b · 悬浮条语音闭环、即时打断、多轮工作进程与播报 | 为辅助进程 Info.plist 嵌入 `NSMicrophoneUsageDescription`，实现覆盖 `awaiting_followup`、`active_turn`（经 `barge_in_pause` 与 `turn_settled`）与 `paused`（语音恢复）的 `AVAudioEngine` 易失按住说话采集（`按住说话` 与 `⌥Space`）、托管管道 `transcribe_bar_audio` 中继、1,200 ms 可取消预览气泡、单调 `turnSeq` 追问帧协议以及带静音与 20 ms 打断的 `AVSpeechSynthesizer` 播报。 | SQLite、会话 JSONL、附件存储与外发 HTTP 请求中音频字节严格为零；语音打断延迟小于 `20 ms`、接管延迟小于 `100 ms`；旧轮次迟到完成绝不误发已被替代的语音文本；暂停态取消语音干净回到 `paused`；在真实 `TextEdit.app` 与 `Notes.app` 上通过含即时打断与暂停语音恢复的 3 轮语音端到端实测。 |
| P2c · 受控界面动作、后置核验与 v4 迁移 | 跨 `assist_ax.m`、`main.swift`、`assist-service.ts` 与 `assist-worker.ts` 实现带 `desiredChecked`、可观测后置条件核验（`uiActionVerifyTimeoutMs`）、不确定提交严禁重放以及正向 `uiActionAllowlist` 准入加双层黑名单覆写的 `perform_ui_action`，并将 `DESKTOP_ASSIST_ACTIONS_VERSION` 从 `3` 升级至 `4` 以支持界面动作对账（`recoveryEligible: false`）。 | 对无标签图标按钮、陌生非中英文局部本地化控件、观察后发生变动的控件、通配符白名单配置以及全部黑名单危险词与系统弹窗 100% 返回 `requires-user-click` 并触发 `point_to_control` 高亮；不确定提交动作绝不自动重放；含未决旧记录的 `v1 -> v4`、`v2 -> v4` 与 `v3 -> v4` 迁移夹具全部通过；30 次无干扰准入常规动作试验至少 29 次成功且零误点；在[无密钥录制会话快照](../testing.zh.md)中覆盖多轮语音追问、即时打断与未准入/高影响拦截。 |

### 发布验收门禁

- **安装包体积、播种校验与安装态语音烟雾**：运行 `node scripts/seed-desktop-profile-plugin.mjs fetch`、`verify-desktop-cua-hygiene.mjs` 与 `verify-desktop-operation-macos-installed.mjs`（含 `seeded-speech-sensevoice-resolution-and-coexistence`），确认合并压缩安装包增量严格低于 `15,000,000` 字节，无预捆绑语音模型或 FFmpeg/媒体运行时，覆盖层播种校验通过，且离线模块解析与 `voice-input-bundle` 无冲突共存。
- **零音频落盘与隐私审计**：在多轮语音运行期间检查 SQLite 行、`_no-cwd` 会话 JSONL、附件存储、崩溃产物及发往 `api.deepseek.com` 的拦截 HTTP 请求，要求零原始音频字节落盘或外发，仅已确认的纯文本识别结果进入会话日志。
- **权限与双 DMG 验证**：确认标准默认关闭 DMG（`dist/octopus_DSH.dmg`）与内测解锁 DMG（`dist/pilot/octopus_DSH.dmg`）全部通过就绪检查与 15 项以上安装态烟雾测试，覆盖麦克风拒权时的文字优雅降级以及辅助进程 `NSMicrophoneUsageDescription` 封装核验。
- **真实 macOS 多轮端到端实测**：在真实 macOS `Notes.app` 与 `TextEdit.app` 上跑通真实语音 WAV → 本地 SenseVoice → `deepseek-flash` 多轮闭环，逐项验证准入界面动作及后置条件核验、文本核验回读、`active_turn` 即时打断、`paused` 语音恢复以及未准入/高影响按钮拦截后，再向内测用户开放 P2 能力。
