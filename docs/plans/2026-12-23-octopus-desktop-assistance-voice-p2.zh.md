# Octopus 语音与交互式桌面协作设计方案

[English](2026-12-23-octopus-desktop-assistance-voice-p2.md) | 中文

## 概述

**设计提案，待评审。** 将 [Octopus 桌面协作](2026-12-19-octopus-desktop-assistance.zh.md)从单轮文本字段填写扩展为 Apple Silicon Mac 上的免手动切换、多轮语音与交互式桌面协作工作流。用户可以直接在设置面板里语音录入任务，或在停留在目标应用内时按住悬浮条上的按住说话控件发出后续指令，离线收听简洁的语音引导或完成反馈，并连续完成多步常规界面操作，无需每说一句话都重新点击确认弹窗。

本方案在现有签名辅助进程与密封工作进程架构之上组合四项能力。本地按住说话语音识别采用按需下载的 [SenseVoice](../../packages/experimental/speech-to-text-sensevoice/README.zh.md)，确保原始音频永不离开本机且不向安装包塞入模型权重。持久配对应用会话在原生「开始」时一次授权选定应用实例，并在语音或文字追问轮次之间保持存活，直到用户停止任务、关闭悬浮条或空闲租约到期。离线语音播报通过 macOS `AVSpeechSynthesizer` 实现，悬浮条提供静音开关与 20 ms 内即时打断机制。受控界面导航新增无坐标辅助功能动作（`perform_ui_action`），并置于确定性高影响防火墙之后，绝不自动点击不可逆控件。

本次升级继续沿用经由 HTTPS 的 `deepseek-official` 与 `deepseek-flash`（`llm-deepseek` 与 `llm-deepseek-api-key`），保持官方 `apps/desktop`、`packages/bundle/desktop-app` 与 `desktop-companion` 产品逻辑不变，在通过 P2 阶段验收前使全部新能力在公开发行包中保持默认关闭，并严格守住 15,000,000 字节压缩安装包增量上限。

## 两种模式下的端到端语音工作流

两种模式均从绑定至选定运行中应用实例的一次显式原生确认启动，并共用同一套本地语音管线、悬浮控制条和只读会话 transcript（文本记录）历史。

| 场景 | 教我做 · Guide me | 帮我做 · Do it for me |
| --- | --- | --- |
| 设置与一键语音就绪 | 打开桌面协作，自动带入主输入框尚未发送的草稿，并点击内嵌麦克风按钮。若本地 SenseVoice 尚未就绪，在弹窗内直接提供一键下载准备（支持 `HF-Mirror` 或 `Hugging Face`）。 | 口述任务（例如「打开备忘录，写一份今天的会议清单」）。按住说话后识别结果填入可编辑任务框，按需自动准备受支持的快捷应用（`TextEdit` 或 `Notes`），再交由一次原生确认启动。 |
| 首轮执行与语音反馈 | 在目标控件上绘制点击穿透高亮框，并在未静音时通过 `AVSpeechSynthesizer` 朗读简短引导步骤。 | 在目标应用的授权窗口范围内依次执行常规界面导航与核验后的后台文本填写，完成后在不抢占前台焦点的情况下播报简洁摘要。 |
| 悬浮条免切窗语音追问 | 停留在目标应用内按住悬浮条上的「按住说话」按钮或已检查冲突的 `⌥Space` 快捷键发起追问。1,200 ms 预览气泡展示识别文本并提供取消（`Escape`），若预览期内再次开口则自动丢弃临时文本，确认后下发 `submit_followup_turn`。 | 按住说话直接给出下一步要求（例如「再加一条预算评审」或「切到第二个标签页」）。配对工作进程沿用当前应用授权继续执行，无需再次弹出原生启动确认框。 |
| 即时打断与用户接管 | 按下按住说话、点击下一步或点击停止均在 20 ms 内切断语音播报。用户正常打字不受阻拦，错位箭头先隐藏待重新观察后再显示。 | 按下按住说话或停止均在 20 ms 内静音。用户在目标应用内输入时立刻暂停后续改动、保留手填内容，并显示「已由你接管」。 |
| 高影响边界 | 指向「发送」「提交」「删除」等高影响控件，并语音提醒必须由用户本人点击。 | 拒绝自动点击任何高影响控件，通过 `point_to_control` 高亮该按钮并语音提示确认，等待用户亲自点击。 |

## 架构与能力归属

由于 `deepseek-flash` 仅接收文本和图片而不提供原生双向语音流，Octopus 围绕现有密封图文工作进程构建确定性的本地语音闭环，而不引入云端音频通道或捆绑媒体运行时。

```text
[Setup Modal Mic / Floating Bar PTT (⌥Space)]
        |  16 kHz mono PCM16 WAV (volatile RAM only, <= 60 s, 0 disk writes)
        v
[Companion Host ctx.speechToText -> sensevoice-local (~/.dsh/speech-to-text/sensevoice)]
        |  plain-text transcript -> 1200 ms cancelable bar preview -> SessionEvent (JSONL)
        v
[Sealed Multi-Turn Worker (assist-worker.js -> deepseek-flash HTTPS)]
        |---> observe_app / point_to_control
        |---> propose_edit (AXTextArea / AXTextField verified write + readback)
        |---> perform_ui_action (press / toggle / select + high-impact firewall)
        v
[Signed Native Helper Floating Bar + macOS AVSpeechSynthesizer (< 20 ms barge-in)]
```

每一层均在不可信界面、本地语音识别、原生 macOS 强约束与密封模型执行之间保持清晰边界。

| 层级 | 归属文件 | 职责 |
| --- | --- | --- |
| 分支桌面 profile 播种清单 | [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json)、[voice-input-bundle](../../packages/experimental/voice-input-bundle/README.zh.md)、[desktop-speech-transcribe](../../packages/experimental/desktop-speech-transcribe/README.zh.md) | 将 `@deepseek-ai/dsh-experimental-speech-to-text`、`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 与 `@deepseek-ai/dsh-experimental-api-speech-to-text` 播种进分支桌面 profile，使[语音输入子系统](../subsystems/voice-input.zh.md)上的 `ctx.speechToText` 与 `speechController` 开箱可用，同时不改动官方 `packages/bundle/desktop-app` 也不捆绑模型权重。 |
| 客户端设置弹窗与输入框桥接 | [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx)、[mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) | 打开弹窗时带入主输入框未发送草稿，通过 `speechController.follow` 与 `speechController.prepare` 内嵌展示 SenseVoice 就绪状态与下载进度，借助 Web Audio 录制 16 kHz 单声道 PCM16 WAV 并经 `speechController.transcribe` 填入可编辑任务草稿。 |
| Companion Host 语音中继与托管管道 | [assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts)、[assist-supervisor.ts](../../packages/experimental/desktop-operation/src/assist-supervisor.ts) | 通过经过认证的托管控制管道接收辅助进程发来的有界 `transcribe_bar_audio` 请求，在本机调用 `ctx.speechToText.transcribe` 并支持按 Escape 或停止立即通过 `AbortSignal` 取消，仅返回纯文本与耗时指标，绝不将音频落盘或转发给任何远端模型端点。 |
| 签名原生辅助进程 | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift)、[assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) | 在 `__TEXT,__info_plist` 中嵌入 `NSMicrophoneUsageDescription`，在 `--probe` 中无弹窗回报麦克风授权状态，仅在按住说话期间通过 `AVAudioEngine` 采集易失内存 PCM16 音频，展示 1,200 ms 可取消预览气泡，通过 `AVSpeechSynthesizer` 播报简短提示，并对 `perform_ui_action` 实施原生辅助功能校验与高影响防火墙拦截。 |
| 密封多轮工作进程 | [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts)、[assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts)、[desktop-operation README](../../packages/experimental/desktop-operation/README.zh.md) | 在不可变的初始启动授权（`targetPid`、进程启动时间、bundle 身份、`allowedDocuments`、模式、图片策略与路由摘要）下，使封闭 Cordis `agent loop（智能体循环）` 在 `awaiting_followup` 状态下跨多轮存活，每次调度前将已确认轮次文本刷盘写入 `_no-cwd` 会话 JSONL，并在停止或空闲租约到期时确定性释放退出。 |

## 多轮协议、语音管线与会话状态

### 有界本地音频采集与转写

1. 按住说话采集仅在用户物理按住悬浮条麦克风按钮或已检查冲突的 `⌥Space` 快捷键期间运行（由辅助进程核验硬件输入归属）。严禁后台常驻监听、唤醒词或持续麦克风采集流。
2. 音频采集固定使用 16 kHz、单声道、有符号 16 位小端 PCM 并封装标准 WAV 头，时长硬上限为 `maxPttDurationMs`（`60000` ms，即 `1,920,000` 字节 PCM 载荷）。触及上限时自动干净结束采集并提交转写。
3. 全部音频缓冲区仅驻留在易失内存中。辅助进程在发送 `transcribe_bar_audio` 帧或收到 `Escape`、停止、接管取消后立即清零并释放 PCM 缓冲区；Companion Host 绝不向磁盘、SQLite 或附件存储写入任何音频数据。
4. SenseVoice 返回非空识别文本后，`AssistBarView` 展示持续 `transcriptPreviewMs`（`1200` ms）的可取消预览气泡。在预览计时器结束前按下 `Escape`、点击取消或再次按住说话重新开口，均立刻丢弃临时文本，防止被替代的口语误发给模型。

### 辅助进程与工作进程的多轮帧协议

经过认证的 Unix 套接字对在保留既有握手、心跳与吊销保障的基础上，新增两类轮次级单调序号消息：

- `submit_followup_turn`：`{ op: 'submit_followup_turn', turnSeq, text, inputModality: 'voice' | 'bar-text', expectedRevocationSeq }`。辅助进程仅在工作进程处于 `awaiting_followup` 且取得硬件归属确认（悬浮条文本回车或按住说话预览期自然确认）后才发出该帧。若 `expectedRevocationSeq` 过时、已有轮次运行中或 `multiTurnEnabled` 为 `false`，工作进程直接拒绝。调用模型前，工作进程将该文本作为标准用户消息 `SessionEvent` 追加入 `_no-cwd` JSONL 日志并刷盘确认（模型可见即已记录），同时为新轮次授予一次初始 `observe_app` 许可。
- `turn_completed`：`{ op: 'turn_completed', sessionId, turnSeq, outcome, verifiedEdits, verifiedActions, summary, speakText }`。工作进程在多轮模式下完成单轮任务时发送该帧，随后转入 `awaiting_followup` 并启动 `idleFollowupTimeoutMs`（`300000` ms，每次有效追问或继续时续期）。只有显式停止、关闭悬浮条、归属丢失、致命错误或 `idleFollowupTimeoutMs` 到期时，才发出终态 `worker_result` 并终止整个进程组。

### 跨追问轮次的不可变配对会话范围

追问轮次绝不会放宽原生「开始」时授予的权限。目标应用 PID 与内核启动时间、bundle 身份、规范文档范围上限、模式（`guide` 不得升级为 `edit`）、图片共享策略（`text-only` 不得升级为 `masked`）、模型路由摘要与白名单在整个配对会话生命周期内保持不可变。若语音追问试图操控其他应用（例如「现在打开 Safari 搜索……」），工作进程不会对配对应用外执行任何动作，而是通过悬浮条提示与语音简洁告知用户为该应用开启新的配对会话。

### 语音播报与即时打断规则

当 `spokenFeedbackEnabled` 为 `true` 且悬浮条未静音时，`AssistUI.swift` 使用 macOS `AVSpeechSynthesizer` 按当前会话语言（`zh-CN` 或 `en-US`）朗读 `point_to_control` 引导步骤、`turn_completed` 摘要以及高影响拦截提示中的有界 `speakText` 字段（不超过 `160` 字符）。按下按住说话、点击**我来接管**、在目标应用中输入、切换静音或触发停止时，均在 20 ms 内调用 `stopSpeaking(at: .immediate)`，避免播报打断用户或回灌进麦克风。

### 配对会话状态机

| 状态 | 进入触发 | 允许的下一状态转移 |
| --- | --- | --- |
| `awaiting_confirm` | 辅助进程展示 `NativeConfirmView` | 经核验的「开始」→ `active_turn`；取消或超时 → `terminated` |
| `active_turn` | 首次启动或已接受 `submit_followup_turn` | 单轮完成（`multiTurnEnabled: true`）→ `awaiting_followup`；单轮完成（`multiTurnEnabled: false`）→ `terminated`；用户输入或接管 → `paused`；提交后写入未决 → `unresolved`；停止或归属丢失 → `terminated` |
| `awaiting_followup` | 工作进程发出 `turn_completed` | 按住说话 → `capturing_ptt`；提交悬浮条文本 → `active_turn`；空闲超时、停止或关闭悬浮条 → `terminated` |
| `capturing_ptt` | 经核验的按住说话按钮或 `⌥Space` 按下 | 松开按键 → `transcribing_ptt`；`Escape`、停止或关闭悬浮条 → `awaiting_followup` 或 `terminated` |
| `transcribing_ptt` | 有界 WAV 已发送至 Host SenseVoice | 识别完成 → `previewing_transcript`；空文本、失败或取消 → `awaiting_followup`；停止 → `terminated` |
| `previewing_transcript` | 悬浮条展示非空文本 `transcriptPreviewMs` | 计时结束 → `active_turn`（发送 `submit_followup_turn`）；再次按住说话 → 丢弃并进入 `capturing_ptt`；取消或 `Escape` → `awaiting_followup`；停止 → `terminated` |
| `paused` | 目标应用输入、我来接管或焦点保护拒写 | 经核验的「继续」→ `active_turn`；暂停租约到期或停止 → `terminated` |
| `unresolved` | 提交后在核验前发生崩溃或持久化失败 | 仅允许本机恢复核查（不再执行改动）→ `terminated` |
| `terminated` | 停止、关闭悬浮条、致命错误或租约到期 | 终态；释放 `lease.fd`、清零缓冲区、关闭会话并确认拆解完成 |

## 受控界面动作与高影响防火墙

### `perform_ui_action` 工具规格

为了在文本字段之外支持多步语音界面操作，同时不引入脆弱的屏幕坐标点击或合成 HID 注入，`edit` 模式仅在密封策略开启 `uiActionsEnabled` 时注册第四个模型工具 `perform_ui_action`。

- **参数**：`{ controlRef: string, action: 'press' | 'toggle' | 'select', expectedChecked?: boolean }`。模型只能引用本轮最近一次 `observe_app` 返回的不透明 `controlRef` 标识，禁止传入原始屏幕坐标或调用 `CGEventPost` 合成鼠键事件。
- **支持的辅助功能控件角色**：`press` 对 `AXButton`、`AXRadioButton`、`AXPopUpButton`、`AXMenuButton`、`AXDisclosureTriangle` 与 `AXTabGroup` 标签页按钮执行 `kAXPressAction`；`toggle` 对 `AXCheckBox` 执行 `kAXPressAction` 并核验 `kAXValueAttribute` 布尔值与 `expectedChecked` 一致；`select` 对 `AXRow`、`AXOutlineRow` 与 `AXMenuItem` 设置 `kAXSelectedAttribute = true`（或在选择由动作驱动时执行 `kAXPressAction`）。
- **执行前校验与持久记账**：在调用 `AXUIElementPerformAction` 之前，`assist_ax.m` 逐项复核实时 `targetPid` 与内核启动时间、最近观察中窗口与元素的精确 `CFEqual` 身份、`document_matches_scope`、非安全字段分类、白名单规则及前台 `inputQuietMs` 静默窗口。`assist-service.ts` 在授权辅助进程前先向 `desktop-assist-actions.sqlite` 写入持久 `prepared` 行（单调递增 SQLite `SCHEMA_VERSION` 新增 `action_kind: 'edit' | 'ui_action'`），核验成功后自动授予一次新的 `observe_app` 许可，供下一步观察界面变化。

### 确定性高影响动作防火墙

`assist-service.ts`（持久记账前）与 `assist_ax.m`（调用 `AXUIElementPerformAction` 前）各自独立执行同一套确定性高影响分类器，确保提示注入或模型误判都无法自动点击不可逆控件。

| 类别 | 确定性匹配条件（控件角色、子角色、标识或本地化标题/标签） | 强制行为 |
| --- | --- | --- |
| 对外发送与发布 | 匹配 `Send`、`Submit`、`Post`、`Publish`、`Share`、`Reply All`、`发送`、`提交`、`发布`、`分享`、`全部回复` 的控件 | 拒绝自动执行；返回 `requires-user-click` |
| 破坏性数据改动 | 匹配 `Delete`、`Remove`、`Trash`、`Erase`、`Format`、`Empty`、`Clear All`、`Overwrite`、`删除`、`移除`、`移到废纸篓`、`抹掉`、`清空`、`覆盖` 的控件 | 拒绝自动执行；返回 `requires-user-click` |
| 资金、授权与应用生命周期 | 匹配 `Pay`、`Buy`、`Purchase`、`Checkout`、`Confirm Order`、`Authorize`、`Grant`、`Install`、`Uninstall`、`Quit`、`支付`、`购买`、`结账`、`授权`、`安装`、`退出` 的控件 | 拒绝自动执行；返回 `requires-user-click` |
| 系统模态表单与跨应用目标 | 位于 `AXSheet`、`AXSystemDialog`、保存/覆盖弹窗、系统权限弹窗内，或不属于配对 `targetPid` 的任何控件 | 拒绝自动执行；返回 `requires-user-click` |

一旦命中高影响防火墙，辅助进程执行零点击，转而调用 `point_to_control` 在屏幕上框出目标按钮，并通过悬浮条与语音给出明确提示（「该高影响操作需由你亲自点击，已为你标出位置」），等待用户手动点击或继续发出其他指令。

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
| `uiActionsEnabled` | `false` | 在 `edit` 模式下于高影响防火墙之后注册 `perform_ui_action`。 |
| `uiActionAllowlist` | `[]` | 列出获准执行界面动作的应用 bundle ID、签名团队、版本区间及允许的 AX 动作角色（`press`、`toggle`、`select`）。 |
| `maxPttDurationMs` | `60000` | 单次按住说话采集缓冲区的最大时长（16 kHz 单声道 PCM16 下为 `1,920,000` 字节）。 |
| `transcriptPreviewMs` | `1200` | 语音追问轮次下发前在悬浮条上的可取消预览窗口时长。 |
| `idleFollowupTimeoutMs` | `300000` | 处于 `awaiting_followup` 时的最大空闲时长，超时自动关闭配对会话并释放租约。 |

## 分阶段交付与验收

每个子阶段均位于各自独立的密封策略开关之后，须先通过聚焦自动化测试、打包检查与真实应用验收，方可进入下一阶段。

| 阶段 | 交付内容 | 推进条件 |
| --- | --- | --- |
| P2a · 弹窗语音录入与一键就绪 | 在 [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) 中播种语音转写插件，在 [mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) 接入 `readComposerDraft`，并在 [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx) 增加内嵌 SenseVoice 就绪引导与按住说话麦克风录入。 | `src/client/**` 与 `src/assist-remote*.ts` 保持 100% V8 覆盖率；验证 `HF-Mirror` / `Hugging Face` 一键准备模型；口述任务准确填入草稿并触发快捷应用自动准备；压缩 DMG 增量为 `0 MB`。 |
| P2b · 悬浮条语音闭环、多轮工作进程与播报 | 为辅助进程 Info.plist 嵌入 `NSMicrophoneUsageDescription`，实现 `AVAudioEngine` 易失按住说话采集（`按住说话` 与 `⌥Space`）、托管管道 `transcribe_bar_audio` 中继、1,200 ms 可取消预览气泡、`submit_followup_turn` / `turn_completed` 多轮循环以及带静音与打断的 `AVSpeechSynthesizer` 播报。 | SQLite、会话 JSONL、附件存储与外发 HTTP 请求中音频字节严格为零；语音打断延迟小于 `20 ms`、接管延迟小于 `100 ms`；再次开口或按 `Escape` 正确丢弃临时文本；在真实 `TextEdit.app` 与 `Notes.app` 上通过 3 轮语音端到端实测。 |
| P2c · 受控界面动作与高影响防火墙 | 跨 `assist_ax.m`、`main.swift`、`assist-service.ts` 与 `assist-worker.ts` 实现 `perform_ui_action`，单调升级 SQLite `SCHEMA_VERSION` 记录 `action_kind`，并落实双层确定性高影响防火墙。 | 全部高影响用例（发送、提交、删除、支付、发布、退出、系统弹窗）100% 拦截并触发 `point_to_control` 高亮；30 次无干扰常规动作试验至少 29 次成功且零误点；在[无密钥录制会话快照](../testing.zh.md)中覆盖多轮语音追问与高影响拦截。 |

### 发布验收门禁

- **安装包体积与封装卫生**：运行 `verify-desktop-cua-hygiene.mjs` 对比排除基线，确认合并压缩安装包增量严格低于 `15,000,000` 字节，且不包含任何预捆绑语音模型或 FFmpeg/媒体运行时。
- **零音频落盘与隐私审计**：在多轮语音运行期间检查 SQLite 行、`_no-cwd` 会话 JSONL、附件存储、崩溃产物及发往 `api.deepseek.com` 的拦截 HTTP 请求，要求零原始音频字节落盘或外发，仅已确认的纯文本识别结果进入会话日志。
- **权限与双 DMG 验证**：确认标准默认关闭 DMG（`dist/octopus_DSH.dmg`）与内测解锁 DMG（`dist/pilot/octopus_DSH.dmg`）全部通过就绪检查与 14 项以上安装态烟雾测试，覆盖麦克风拒权时的文字优雅降级以及辅助进程 `NSMicrophoneUsageDescription` 封装核验。
- **真实 macOS 多轮端到端实测**：在真实 macOS `Notes.app` 与 `TextEdit.app` 上跑通真实语音 WAV → 本地 SenseVoice → `deepseek-flash` 多轮闭环，逐项验证新建与导航、文本核验回读、语音播报打断以及高影响按钮拦截后，再向内测用户开放 P2 能力。
