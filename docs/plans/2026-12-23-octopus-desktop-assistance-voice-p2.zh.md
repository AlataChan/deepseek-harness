# Octopus 语音与交互式桌面协作设计方案

[English](2026-12-23-octopus-desktop-assistance-voice-p2.md) | 中文

## 概述

**设计提案，待评审。** 将 [Octopus 桌面协作](2026-12-19-octopus-desktop-assistance.zh.md)从单轮文本字段填写扩展为 Apple Silicon Mac 上的免手动切换、多轮语音与交互式桌面协作工作流。用户可以直接在设置面板里语音录入任务，或在停留在目标应用内时按住悬浮条上的按住说话控件发出后续指令，离线收听简洁的语音引导或完成反馈，并连续完成多步常规界面操作，无需每说一句话都重新点击确认弹窗。

本方案在现有签名辅助进程与密封工作进程架构之上组合四项能力。本地按住说话语音识别通过已播种的 `@deepseek-ai/dsh-experimental-desktop-operation` 覆盖层复用按需下载的 [SenseVoice](../../packages/experimental/speech-to-text-sensevoice/README.zh.md)，确保原始音频永不离开本机、安装包不塞入模型权重，且与可选的 `voice-input-bundle` 无冲突共存。持久配对应用会话在原生「开始」时一次授权选定应用实例，并在语音或文字追问轮次、非吊销按住说话排空打断与五层同步暂停/恢复以及暂停态语音恢复之间保持存活，直到用户停止任务、关闭悬浮条或空闲/暂停租约到期。离线语音播报通过 macOS `AVSpeechSynthesizer` 实现，悬浮条提供静音开关与 20 ms 内即时打断机制。受控界面导航新增无坐标窗口内辅助功能动作（`perform_ui_action`，与 `multiTurnEnabled` 联合门控），由默认拒绝的正向单控件白名单准入、锚定具体目标的后置条件核验与代码强制防重放闩锁，以及第二道确定性黑名单防火墙共同守门。

本次升级继续沿用经由 HTTPS 的 `deepseek-official` 与 `deepseek-flash`（`llm-deepseek` 与 `llm-deepseek-api-key`），保持官方 `apps/desktop`、`packages/bundle/desktop-app` 与 `desktop-companion` 产品逻辑不变，在通过 P2 阶段验收前使全部新能力在公开发行包中保持默认关闭，并严格守住 15,000,000 字节压缩安装包增量上限。

## 两种模式下的端到端语音工作流

两种模式均从绑定至选定运行中应用实例的一次显式原生确认启动，并共用同一套本地语音管线、悬浮控制条和只读会话 transcript（文本记录）历史。

| 场景 | 教我做 · Guide me | 帮我做 · Do it for me |
| --- | --- | --- |
| 设置与一键语音就绪 | 打开桌面协作，自动带入主输入框尚未发送的草稿，并点击内嵌麦克风按钮。若本地 SenseVoice 尚未就绪，在弹窗内通过 `DesktopAssistRemote` 直接提供一键下载准备（支持 `HF-Mirror` 或 `Hugging Face`）。 | 口述任务（例如「打开备忘录，写一份今天的会议清单」）。按住说话后识别结果填入可编辑任务框，按需自动准备受支持的快捷应用（`TextEdit` 或 `Notes`），再交由一次原生确认启动。 |
| 首轮执行与语音反馈 | 在目标控件上绘制点击穿透高亮框，并在未静音时通过 `AVSpeechSynthesizer` 朗读简短引导步骤。 | 在目标应用的授权窗口范围内依次执行通过正向准入的窗口内界面导航与核验后的后台文本填写，完成后在不抢占前台焦点的情况下播报简洁摘要。 |
| 悬浮条免切窗语音追问 | 开启 `multiTurnEnabled` 时，按住不抢焦点的悬浮条「按住说话」按钮或可选用户配置的 Carbon 快捷键（`pttShortcut`）发起追问，不向目标应用输入任何字符。1,200 ms 预览气泡展示识别文本并提供被消费的 `Escape` 取消键，若预览期内再次开口则自动丢弃临时文本，确认后下发 `submit_followup_turn`。 | 开启 `multiTurnEnabled` 时，按住说话直接给出下一步要求（例如「再加一条预算评审」或「勾选清单选项」）。配对工作进程更新 `activeInstructionText` 并沿用当前应用授权继续执行，无需再次弹出原生启动确认框。 |
| 排空打断、继续与暂停态语音恢复 | 在 `active_turn` 期间按下按住说话会在 20 ms 内切断语音播报、发送非吊销 `barge_in_drain`，在 `turn_settled` 后落盘五层同步的 `barge_in_pause`，随后经完整原生恢复执行替换问题，或在按 `Escape` 取消时干净停留在 `paused`。 | 在 `active_turn` 期间按下按住说话会在 20 ms 内静音并发送非吊销 `barge_in_drain`，阻止新的提交前工具调用，同时推迟轮次取消直至在途 AX 改动完成回读后再发 `turn_settled`。暂停态发起的语音追问先在五层执行真实原生恢复（`assist_observer_resume()` 与 `control_event: 'resume'`）再派发；若 `turn_settled` 报告 `uncertain_ui_action`，排队中的打断语音直接丢弃，普通「继续」保持拦截，直至收到告警后的全新追问。 |
| 高影响、菜单与未准入控件 | 指向「发送」「提交」「删除」、下拉/菜单按钮或无标签图标按钮等高影响、菜单或未准入控件，并语音提醒必须由用户本人点击。 | 拒绝自动点击任何未准入、陌生本地化、下拉/菜单、发生变动、已闩锁或高影响控件，返回 `requires-user-click`，通过 `point_to_control` 高亮目标并语音提示确认，等待用户亲自点击。 |

## 架构与能力归属

由于 `deepseek-flash` 仅接收文本和图片而不提供原生双向语音流，Octopus 围绕现有密封图文工作进程构建确定性的本地语音闭环，而不引入云端音频通道或捆绑媒体运行时。

```text
[Setup Modal Mic / Floating Bar PTT (bar button or optional Carbon hotkey)]
        |  16 kHz mono PCM16 WAV (volatile RAM only, <= 60 s, 0 disk writes)
        v
[Companion Host DesktopAssistService -> ctx.speechToText | scoped SenseVoiceWorker]
        |  plain-text transcript -> 1200 ms cancelable bar preview -> SessionEvent (JSONL)
        v
[Sealed Multi-Turn Worker (assist-worker.js -> deepseek-flash HTTPS)]
        |---> observe_app / point_to_control (CFEqual g_obs_registry + sanitized states)
        |---> propose_edit (AXTextArea / AXTextField verified write + readback)
        |---> perform_ui_action (positive allowlist + target postcondition + latch + firewall)
        v
[Signed Native Helper Floating Bar + macOS AVSpeechSynthesizer (< 20 ms barge-in)]
```

每一层均在不可信界面、本地语音识别、原生 macOS 强约束与密封模型执行之间保持清晰边界。

| 层级 | 归属文件 | 职责 |
| --- | --- | --- |
| 兼容播种校验的语音覆盖层与运行时闭包 | [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json)、[seed-desktop-profile-plugin.mjs](../../scripts/seed-desktop-profile-plugin.mjs)、[desktop-operation package.json](../../packages/experimental/desktop-operation/package.json)、[cli package.json](../../apps/cli/package.json)、[voice-input-bundle](../../packages/experimental/voice-input-bundle/README.zh.md) | 保持 `desktop-profile-plugins.json` 仅收录通过 `validatePluginDir`（声明 `dsh.bundle.patch` 与 web `dsh.client`）的覆盖层；绝不将原始 `speech-to-text`、`speech-to-text-sensevoice`、`api-speech-to-text` 或无前端的 `voice-input-bundle` 列入其中。由 `@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 导出 `SenseVoiceWorker`，在 `desktop-operation/package.json` 的 `dependencies` 中加入 `@deepseek-ai/dsh-experimental-speech-to-text`、`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 与 `@deepseek-ai/dsh-subprocess`（`workspace:*`），并在 `apps/cli/package.json` 的 `dependencies` 中显式声明 `speech-to-text` 与 `speech-to-text-sensevoice`，确保 `collect-runtime-deps.mjs` 将其与 `sherpa-onnx-node` 打入 `Contents/Resources/resources/harness/node_modules/`，且零嵌套重复 `@deepseek-ai/*` 副本、零预捆绑模型权重。 |
| 客户端设置弹窗与输入框桥接 | [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx)、[mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) | 打开弹窗时带入主输入框未发送草稿，通过 `DesktopAssistRemote`（`getVoiceStatus`、`followVoiceStatus`、`prepareVoiceModel`、`cancelVoicePreparation`）内嵌展示 SenseVoice 就绪状态与下载进度（`HF-Mirror` 或 `Hugging Face`），提供带启动器冲突提示的可选 `pttShortcut` 快捷键预设选择，借助 Web Audio 录制 16 kHz 单声道 PCM16 WAV 并经 `transcribeSetupAudio` 填入可编辑任务草稿。 |
| Companion Host 语音归属与托管管道 | [assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts)、[assist-remote.ts](../../packages/experimental/desktop-operation/src/assist-remote.ts)、[assist-supervisor.ts](../../packages/experimental/desktop-operation/src/assist-supervisor.ts) | 当用户启用了可选的 `voice-input-bundle` 时动态复用[语音输入子系统](../subsystems/voice-input.zh.md)上的 `ctx.get('speechToText')`（`sensevoice-local`），否则由插件内部持有共享 `dshHomePath('speech-to-text', 'sensevoice')` 与 `ctx.subprocess` 的独立 `SenseVoiceWorker` 实例（随 `ctx.effect()` 释放），绝不重复注册全局 `ctx.speechToText` 或全局 `speechController`（`'speech'`）。在专属 `barTranscribeTimeoutMs`（`15000` ms）与 `AbortSignal` 约束下经托管管道中继有界 `transcribe_bar_audio` 请求且绝不落盘或外发音频，同时在 `takeover`、`observer_pause`、`barge_in_pause`（同时覆盖 `guide` 与 `edit`）与 `resume` 间保持监督进程 `paused` 状态严格同步。 |
| 签名原生辅助进程与 macOS 权限声明 | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift)、[assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m)、[sign-desktop-macos.ts](../../scripts/sign-desktop-macos.ts)、[desktop-app-entitlements.plist](../../scripts/desktop-app-entitlements.plist) | 在 `__TEXT,__info_plist` 中嵌入 `NSMicrophoneUsageDescription`，在公开版 Hardened Runtime 签名中为 `Contents/Helpers/octopus-assist-helper` 附加仅含 `com.apple.security.device.audio-input` 的精简 `scripts/desktop-assist-helper-entitlements.plist`（由 `verifyAssistHelperAfterSeal` 核验），保持 `CGEventTapCreate` 严格使用 `kCGEventTapOptionListenOnly` 并经 Carbon `RegisterEventHotKey` 消费可选配置的 `pttShortcut` 与语音激活态 `Escape` 同时在分类器中豁免，落实五层同步的 `barge_in_pause` 与 `assist_observer_resume()`，通过 `AVAudioEngine` 采集易失 PCM16 音频，将非编辑交互控件注册进 `g_obs_registry` 并隐去行/标签页用户内容标签，对 `perform_ui_action` 实施正向准入、目标锚定后置条件与黑名单覆写。 |
| 密封多轮工作进程与持久动作存储 | [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts)、[assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts)、[assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts)、[desktop-operation README](../../packages/experimental/desktop-operation/README.zh.md) | 在 `createAsyncSocketHelperBridge` 内清晰多路复用 `rpc_reply`、`control_event` 与 `turn_event`，在 `barge_in_drain` 到达且 `DesktopAssistRuntime` 中 `inFlightMutationCount > 0` 时推迟调用 `handle.agent.cancel({ kind: 'user' })`（无需改动 `agent-loop`），随 `turn_settled` 附带 `settledReason`，跨追问轮次与继续操作跟踪 `activeInstructionText`，在代码中强制执行 `uncertainUiActionLatch` 防重放，按 `uiActionsEnabled` 分支 `systemPrompt` 与 `createPreDispatchGuard`（`expectedToolSpecs`），在 `DESKTOP_ASSIST_ACTIONS_VERSION = 4` 下持久化 JSON 记录字段，并在停止或租约到期时确定性拆解退出。 |

## 多轮协议、语音管线与会话状态

### 有界本地音频采集、可选按键消费快捷键与单轮模式行为

1. 按住说话采集仅在用户物理按住不抢焦点的 `.nonactivatingPanel` 悬浮条麦克风按钮（`按住说话`，始终作为无冲突主入口）或由辅助进程核验硬件输入归属的可选用户配置全局快捷键期间运行。严禁后台常驻监听、唤醒词或持续麦克风采集流。
2. 由于 macOS `RegisterEventHotKey` 仅检查系统符号快捷键，在 Raycast 或 Alfred 等第三方启动器已占用 `⌥Space` 时仍可能同时触发，因此全局快捷键默认关闭（公开策略 `globalPttHotkeyEnabled: false`，用户偏好 `pttShortcut` 默认 `'none'`，提供经校验的预设 `'Alt+Space'`、`'Ctrl+Alt+Space'`、`'Shift+Alt+Space'`，并在设置弹窗中明确提示启动器冲突）。`CGEventTapCreate` 保持严格只读（`kCGEventTapOptionListenOnly`，绝不因辅助进程卡顿阻塞全局键鼠输入）。仅当 `multiTurnEnabled && voiceInputEnabled && globalPttHotkeyEnabled`、输入监控健康、`pttShortcut !== 'none'` 且通过系统符号快捷键检查时，Carbon `RegisterEventHotKey` 在 WindowServer 层消费所选快捷键（`kEventHotKeyPressed` / `kEventHotKeyReleased`），防止向 `TextEdit` 或 `Notes` 插入 `U+00A0` 不换行空格。`Escape`（`kVK_Escape`，无修饰键）仅在处于 `capturing_ptt`、`transcribing_ptt`、`previewing_transcript` 或 `settling_interrupted_turn` 时动态注册并在离开后立即注销，确保其他时刻目标应用内的普通 `Escape` 不受影响。`assist_ax.m` 的 `event_tap_callback` 与 `assist_classify_input_event` 将已布防的 `pttShortcut` 组合键、匹配该组合键的纯修饰键 `kCGEventFlagsChanged`（其他不匹配的修饰键+字符 `kCGEventKeyDown` 仍立即判为 `ASSIST_INPUT_TARGET_INTERFERENCE`）以及动态布防的 `Escape` 归类为 `ASSIST_INPUT_HELPER_CONTROL`，不触发 `ASSIST_PAUSE_ORIGIN_OBSERVER`。
3. 音频采集固定使用 16 kHz、单声道、有符号 16 位小端 PCM 并封装标准 WAV 头，时长硬上限为 `maxPttDurationMs`（`60000` ms，即 `1,920,000` 字节 PCM 载荷）。触及上限时自动干净结束采集，并在专属 `barTranscribeTimeoutMs`（`15000` ms）`AbortSignal` 时限下提交给 Companion Host，绝不沿用 `voice-input-bundle` 的 2 小时 `inferenceTimeoutMs`。全部音频缓冲区仅驻留在易失内存中：辅助进程在发送 `transcribe_bar_audio` 帧或收到 `Escape`、停止、超时、租约到期、接管取消后立即清零并释放 PCM 缓冲区，Companion Host 绝不向磁盘、SQLite 或附件存储写入任何音频数据。
4. SenseVoice 返回非空识别文本后，`AssistBarView` 展示持续 `transcriptPreviewMs`（`1200` ms）的可取消预览气泡。在预览计时器结束前按下已被消费的 `Escape`、点击取消或再次按住说话重新开口，均立刻丢弃临时文本，防止被替代的口语误发给模型。当 `multiTurnEnabled` 为 `false` 时，设置弹窗语音录入（P2a）与单轮语音播报仍可独立启用，但悬浮条按住说话按钮与可选全局快捷键保持隐藏且不注册，`uiActionsEnabled` 被拒绝/钳制为 `false`（杜绝单轮不确定动作死胡同），工作进程默认拒绝 `submit_followup_turn`，且首轮完成后直接由 `active_turn` 转为 `terminated`。

### 多路复用帧协议、推迟取消排空打断与五层暂停/恢复同步

为防止辅助进程主动推送的控制或轮次消息与 `createAsyncSocketHelperBridge` 中挂起的 RPC 应答冲突，认证 Unix 套接字对上的每条 JSON 帧均携带显式路由判别字段（`type: 'rpc_reply' | 'control_event' | 'turn_event'`）。工作进程发起的 RPC（`observe_app`、`point_to_control`、`propose_edit`、`perform_ui_action`）携带单调 `requestId` 且仅匹配 `{ type: 'rpc_reply', requestId, ... }`；异步 `{ type: 'control_event', ... }` 与 `{ type: 'turn_event', ... }` 帧专路投递给独立处理器，绝不占用挂起的 RPC 应答槽。

- `barge_in_drain`：`{ type: 'control_event', action: 'barge_in_drain', turnSeq }`。在 `active_turn` 期间触发经硬件归属核验的按住说话时立刻发出（同步在 20 ms 内切断语音播报），此时**尚不**置位 `g_paused_flag` 或递增 `g_revocation_seq` / `grantGeneration`。`DesktopAssistRuntime` 记录 `drainingTurnSeq = turnSeq` 以拦截任何尚未启动的新工具调用（在持久 `prepared` 落盘前返回 `not-submitted`）。由于 `agent loop（智能体循环）` 在单轮内让模型流与运行中工具共用同一个 `AbortSignal`，`assist-worker.ts` 围绕 `executeProposeEdit` 与 `executePerformUiAction` 维护 `inFlightMutationCount`：当 `inFlightMutationCount === 0` 时立即调用 `handle.agent.cancel({ kind: 'user' })`；当 `inFlightMutationCount > 0` 时**等待运行中的改动工具在 `exec.signal.aborted === false` 的前提下完成有界回读（不超过 `max(readbackTimeoutMs, uiActionVerifyTimeoutMs)`）并落盘最终持久状态**，随后在工具返回瞬间同步调用 `handle.agent.cancel({ kind: 'user' })`，阻止 `agent loop` 发起下一次模型请求。整个过程无需改动 `packages/core/agent-loop`。
- `turn_settled` 与五层同步 `barge_in_pause`：`{ type: 'turn_event', op: 'turn_settled', sessionId, turnSeq, settledState: 'paused' | 'unresolved', settledReason: 'clean' | 'uncertain_ui_action' | 'unresolved' }`。在排空中的轮次退出 `agent loop` 后发出。收到任何非 `unresolved` 的 `turn_settled` 时，`main.swift` 立即在**`guide` 与 `edit` 两种模式下**跨全部五层记录真实同步暂停（在 `assist_ax.m` 置位 `g_paused_flag = true` 并递增 `g_revocation_seq`，在 `main.swift` 置位 `_paused = true`，并向监督进程、Host 与工作进程发出 `pausedSnapshot: true` 的 `control_event: 'barge_in_pause'`，`assist-supervisor.ts` 在两种模式下均受理并将 `paused` 置为 `true`）。若用户在 `turn_settled` 到达前按 `Escape` 取消了打断语音，悬浮条先进入禁用主按钮的 `draining_to_pause` 等待 `turn_settled` 完成 `barge_in_pause`，确保此后点击「继续」必然走 `handlePrimaryBarClick` 的 `_paused == true` 分支，而不会误触发「我来接管」或「下一步」。若 `settledReason === 'uncertain_ui_action'`，辅助进程丢弃任何排队中的打断语音，在 `paused`（`pauseReason: 'uncertain_ui_action'`）下保持 `uncertainUiActionLatch` 生效并展示与播报不确定告警，必须等待用户在看到告警后给出新的追问确认方可清除闩锁。
- `submit_followup_turn` 与暂停态五层同步恢复：`{ type: 'turn_event', op: 'submit_followup_turn', turnSeq, supersedesTurnSeq?, text, inputModality: 'voice' | 'bar-text', expectedRevocationSeq, resumeFromPaused: boolean }`。仅在 `multiTurnEnabled` 为 `true`、取得硬件归属确认（悬浮条文本回车或按住说话预览期自然确认）、无排空轮次在途且（打断场景下）`settledReason === 'clean'` 时发出。凡是从 `paused` 状态派发（包括用户接管、输入干扰暂停或已落定的 `barge_in_pause`），`main.swift` 必先在 `lock` 内执行**真实原生恢复**：核验 `pausedLeaseTimeoutMs` 未过期，调用 `assist_observer_resume()`（清零 `g_paused_flag = false` 并推进 `g_revocation_seq` 至新值 `afterSnap.revocation_seq`），置位 `_paused = false`，向**监督进程/Host 标准输出流**（同步清零监督进程 `paused = false`，确保后续再次接管或输入暂停绝不会触发重复暂停报错）与工作进程桥接同时发送 `control_event: 'resume'`（`pausedSnapshot: false`），随即紧跟发送 `expectedRevocationSeq = afterSnap.revocation_seq` 的 `submit_followup_turn`。工作进程受理后更新 `activeInstructionText = text` 与 `activeTurnSeq = turnSeq`，清除早先的 `uncertainUiActionLatch`（`turnSeq > latch.turnSeq`），刷新 `authorizedUserTexts` 与 `createPreDispatchGuard`，将用户消息 `SessionEvent` 刷盘写入 `_no-cwd` JSONL（模型可见即已记录），并授予一次新的 `observe_app` 许可。辅助进程与工作进程均丢弃 `turnSeq < activeTurnSeq` 的迟到事件。
- `turn_completed`：`{ type: 'turn_event', op: 'turn_completed', sessionId, turnSeq, outcome, verifiedEdits, verifiedActions, summary, speakText }`。在 `multiTurnEnabled` 为 `true` 且单轮未被排空打断时发出，随后转入 `awaiting_followup` 并启动 `idleFollowupTimeoutMs`（`300000` ms）。普通手动「继续」（`{ type: 'control_event', action: 'resume', revocationSeq }`，仅在 `pauseReason !== 'uncertain_ui_action'` 时放行）会重新观察应用并用 `activeInstructionText` 重建提示词，绝不倒回首轮的 `ticket.taskText`。

### 不可变配对会话范围与语音期间的计时器规则

追问轮次绝不会放宽原生「开始」时授予的权限：目标应用 PID 与内核启动时间、bundle 身份、规范文档范围上限、模式（`guide` 不得升级为 `edit`）、图片共享策略（`text-only` 不得升级为 `masked`）、模型路由摘要与白名单在整个配对会话生命周期内保持不可变。若语音追问试图操控其他应用（例如「现在打开 Safari 搜索……」），工作进程不会对配对应用外执行任何动作，而是通过悬浮条提示与语音简洁告知用户为该应用开启新的配对会话。

在处于 `capturing_ptt`、`transcribing_ptt`、`previewing_transcript` 或 `settling_interrupted_turn` 期间，源自 `awaiting_followup` 的 `idleFollowupTimeoutMs`（`300000` ms）在活跃采集/转写/预览期间暂停计时——总时长严格受限于 `maxPttDurationMs + barTranscribeTimeoutMs + transcriptPreviewMs`（`76,200` ms）——并在取消、超时或识别为空时重新开启完整的 300 s 空闲窗口。相反，暂停态或排空入暂停时的 `pausedLeaseTimeoutMs`（`120000` ms）在所有语音状态中均为不可顺延的硬安全上限：一旦在采集、转写、预览或落定期间到期，辅助进程立刻中止采集与转写、清零 PCM 缓冲区、丢弃临时文本并转入 `terminated`。

### 语音播报与即时打断规则

当 `spokenFeedbackEnabled` 为 `true` 且悬浮条未静音时，`AssistUI.swift` 使用 macOS `AVSpeechSynthesizer` 按当前会话语言（`zh-CN` 或 `en-US`）朗读 `point_to_control` 引导步骤、`turn_completed` 摘要以及高影响拦截提示中的有界 `speakText` 字段（不超过 `160` 字符）。按下按住说话、点击**我来接管**、在目标应用中输入、切换静音或触发停止时，均在 20 ms 内调用 `stopSpeaking(at: .immediate)`，避免播报打断用户或回灌进麦克风；当 `multiTurnEnabled` 为 `true` 时，在 `active_turn` 期间按下按住说话会同步发送非吊销 `barge_in_drain` 并进入 `capturing_ptt`，而在 `paused` 期间按下按住说话仅开启语音采集、直到预览确认前不调用 `assist_observer_resume()`，确保取消时干净留在五层 `paused`。

### 配对会话状态机

| 状态 | 进入触发 | 允许的下一状态转移 |
| --- | --- | --- |
| `awaiting_confirm` | 辅助进程展示 `NativeConfirmView` | 经核验的「开始」→ `active_turn`；`confirmationTimeoutMs` 超时或取消 → `terminated` |
| `active_turn` | 首次启动或已接受 `submit_followup_turn` | 单轮完成（`multiTurnEnabled: true`）→ `awaiting_followup`；单轮完成（`multiTurnEnabled: false`）→ `terminated`；按住说话（`multiTurnEnabled: true`，20 ms 内静音并发送非吊销 `barge_in_drain`）→ `capturing_ptt`（`returnState: 'draining_to_pause'`）；用户输入、接管或焦点保护拒写 → `paused`；界面动作结果未知（设置 `uncertainUiActionLatch`）→ `paused`（`pauseReason: 'uncertain_ui_action'`）；提交后崩溃或致命写失败 → `unresolved`；停止或归属丢失 → `terminated` |
| `awaiting_followup` | 工作进程发出 `turn_completed`（`multiTurnEnabled: true`） | 按住说话（暂停 `idleFollowupTimeoutMs`）→ `capturing_ptt`（`returnState: 'awaiting_followup'`）；提交悬浮条文本 → `active_turn`；`idleFollowupTimeoutMs` 超时、停止或关闭悬浮条 → `terminated` |
| `paused` | 五层同步暂停（`observer_pause`、`takeover`、焦点拒写、不确定界面动作或已落定 `barge_in_pause`） | 经核验的「继续」按钮（仅 `pauseReason !== 'uncertain_ui_action'` 时允许，执行 `assist_observer_resume()` 与 `control_event: 'resume'` 并沿用 `activeInstructionText`）→ `active_turn`；在 `pausedLeaseTimeoutMs` 内按住说话（`multiTurnEnabled: true`）→ `capturing_ptt`（`returnState: 'paused'`）；在 `pausedLeaseTimeoutMs` 内提交悬浮条文本（`multiTurnEnabled: true`，执行五层恢复与 `submit_followup_turn`）→ `active_turn`；`pausedLeaseTimeoutMs` 到期或停止 → `terminated` |
| `draining_to_pause` | 打断语音在 `turn_settled` 到达前取消或为空（等待期间主按钮禁用） | `turn_settled`（`clean` 或 `uncertain_ui_action`）→ 记录五层 `barge_in_pause` 并进入 `paused`；`turn_settled`（`unresolved`）或核验超时 → `unresolved`；停止或归属丢失 → `terminated` |
| `capturing_ptt` | 在 `awaiting_followup`、`active_turn` 或 `paused` 下经核验按下按住说话（动态注册 `Escape` 快捷键） | 松开按键或达到 `maxPttDurationMs` → `transcribing_ptt`；被消费的 `Escape` 或取消 → `returnState`（回到 `awaiting_followup` 时重置空闲计时，`paused`，或排空未完时进 `draining_to_pause`）；`pausedLeaseTimeoutMs` 到期、停止或关闭悬浮条 → 清零 PCM 并转入 `terminated` |
| `transcribing_ptt` | 有界 WAV 已在 `barTranscribeTimeoutMs`（`15000` ms）约束下发送至 Host 本地 SenseVoice | 非空识别完成 → `previewing_transcript`；空文本、超时、失败或取消 → `returnState`；`pausedLeaseTimeoutMs` 到期或停止 → 中止并转入 `terminated` |
| `previewing_transcript` | 悬浮条展示非空文本 `transcriptPreviewMs` | 计时结束且无排空轮次（来自 `awaiting_followup` 或 `paused`）→ 若处于 `paused` 则执行五层恢复并转入 `active_turn`（发送 `submit_followup_turn`）；打断排空期间计时结束 → `settling_interrupted_turn`；再次按住说话 → 丢弃并进入 `capturing_ptt`；被消费的 `Escape` 或取消 → `returnState`；`pausedLeaseTimeoutMs` 到期或停止 → 丢弃并转入 `terminated` |
| `settling_interrupted_turn` | 打断替换语音预览期结束（或已收到 `turn_settled`） | `turn_settled`（`settledReason: 'clean'`）→ 记录 `barge_in_pause`、执行五层恢复并进入 `active_turn`（携带 `supersedesTurnSeq` 发送 `submit_followup_turn`）；`turn_settled`（`settledReason: 'uncertain_ui_action'`）→ 丢弃排队文本、记录 `barge_in_pause`、展示并播报警告且停留在 `paused`（`pauseReason: 'uncertain_ui_action'`，保持闩锁）；`turn_settled`（`unresolved`）或超时 → 丢弃并进入 `unresolved`；被消费的 `Escape` 或取消 → `draining_to_pause` / `paused`；`pausedLeaseTimeoutMs` 到期或停止 → `terminated` |
| `unresolved` | 提交后发生崩溃、写入失败或核验落定超时 | `edit` 记录仅允许本机恢复核查、`ui_action` 记录交由用户手动查看应用窗口（不再执行改动）→ `terminated` |
| `terminated` | 停止、关闭悬浮条、致命错误或租约到期 | 终态；注销 Carbon 快捷键、释放 `lease.fd`、清零缓冲区、关闭会话并确认拆解完成 |

## 受控界面动作、核验与持久化

### `perform_ui_action` 可达性、参数与核验规则

为了在文本字段之外支持多步语音界面操作，同时不引入脆弱的屏幕坐标点击、合成 HID 注入或悬空的下拉菜单，`edit` 模式仅在密封策略开启 `uiActionsEnabled` 时注册第四个模型工具 `perform_ui_action`（且 `assist-config.ts` 策略校验强制要求同时开启 `multiTurnEnabled: true`，避免不确定动作把单轮会话困入死胡同）。`AXMenu`、`AXMenuBar` 与 `AXMenuItem` 继续保留在 `is_excluded_overlay_role` 中，而 `AXPopUpButton` 与 `AXMenuButton` 仅保留用于 `point_to_control` 引导，因为在不允许选择菜单项的前提下自动点开下拉按钮会留下无法收尾的菜单。

- **观察可达性、`g_obs_registry`、标签隐去与工作进程准入**：在 `assist_ax.m` 中扩展 `is_supported_interactive_role` 与容器遍历（`AXTable`、`AXOutline`、`AXTabGroup`、`AXToolbar`）以覆盖窗口内交互控件（`AXButton`、`AXDisclosureTriangle`、`AXCheckBox`、`AXRadioButton`、`AXTabGroup` 标签页、`AXRow`、`AXOutlineRow`，以及仅用于引导的 `AXPopUpButton` 与 `AXMenuButton`）。当 `mode === 'edit' && uiActionsEnabled` 时，将每个已启用的非安全合规交互控件以 `supports_cas = false` 注册进 `g_obs_registry`（确保 `propose_edit` 仍拒绝非文本控件）以支持 `CFEqual` 窗口/元素身份校验，并暴露脱敏状态字段（`checked?: boolean | 'mixed'`、`selected?: boolean`、`expanded?: boolean`、`uiActionQualified: boolean`）。为防止笔记标题或文档名等用户内容通过 `observe_app` 泄露给模型，`assist_ax.m` 对 `AXRow`、`AXOutlineRow` 与 `AXTabGroup` 标签页一律隐去 `AXTitle` 与 `AXDescription`（`staticLabel: ""`），除非命中密封静态界面 `controlIdentifier`，仅暴露 `index`、`identifier`、`selected` 与 `bounds`。在 `assist-worker.ts` 中按 `uiActionsEnabled` 分支 `systemPrompt` 第 4 条规则（关闭时原样保留 `"Never click buttons..."`），并在 `assist-service.ts` 的 `DESKTOP_ASSIST_TOOL_NAMES`、`admittedToolNames()` 与 `createPreDispatchGuard`（`expectedToolSpecs`）中仅当 `mode === 'edit' && policy.uiActionsEnabled === true` 时放行 `perform_ui_action`。
- **参数**：`{ controlRef: string, action: 'press' | 'toggle' | 'select', desiredChecked?: boolean }`。模型只能引用本轮最近一次 `observe_app` 返回的不透明 `controlRef` 标识，禁止传入原始屏幕坐标或调用 `CGEventPost`。`desiredChecked` 仅在 `action === 'toggle'` 时必填、在 `'press'` 与 `'select'` 上必须拒绝，且固定表示动作执行后的期望布尔状态（`true` 表示勾选 `kAXValueAttribute == 1`，`false` 表示取消勾选 `kAXValueAttribute == 0`），而非动作前的状态。
- **执行前校验与选中机制**：在发起任何 AX 改动之前，`assist_ax.m` 逐项复核实时 `targetPid` 与内核启动时间、`g_obs_registry` 中的精确 `CFEqual` 窗口与元素身份、`document_matches_scope`、非安全字段分类、正向 `uiActionAllowlist` 规则匹配、黑名单放行、代码级 `uncertainUiActionLatch` 未命中、各动作专属前置条件（包括复选框已等于 `desiredChecked` 或处于混合态 `2` 时拒发）以及前台 `inputQuietMs` 静默窗口。对 `AXRow` 与 `AXOutlineRow` 执行 `select` 时，`assist_ax.m` 校验 `AXUIElementIsAttributeSettable(control, kAXSelectedAttribute)` 并写入 `AXUIElementSetAttributeValue(control, kAXSelectedAttribute, kCFBooleanTrue)`（对 `AXRadioButton` 与动作驱动的 `AXTabGroup` 标签页使用 `kAXPressAction`）。任一执行前校验不通过均记录 `not-submitted`，绝不触发 AX 改动。
- **核验时限、目标锚定后置条件与代码强制防重放闩锁**：`assist-service.ts` 在授权辅助进程前先落盘一条 `prepared` JSON 记录，`assist_ax.m` 在调用后于 `uiActionVerifyTimeoutMs`（`1500` ms，且受剩余归属时限钳制）内轮询锚定目标的后置条件。仅返回 `kAXErrorSuccess` 而在时限内未观测到后置条件时绝不判定为 `verified`；只有 `verified` 完成后才授予一次新的 `observe_app` 许可。若调用后出现超时、AX 回读出错、硬吊销打断或 IPC 中断，持久记录转入 `unknown`（崩溃残留 `prepared` 拆解后对账为 `possibly-submitted`），不授予续行许可，`DesktopAssistRuntime` 写入 `{ turnSeq, controlFingerprint }` 闩锁并转入 `pauseReason = 'uncertain_ui_action'` 的 `paused`（崩溃转入 `unresolved`），代码直接拒绝普通 `control_event: 'resume'`，收到 `settledReason: 'uncertain_ui_action'` 时自动丢弃排队中的打断语音，且 `executePerformUiAction` 硬拦截所有匹配 `controlFingerprint` 的重放请求，直至用户在看到告警后确认的新一轮 `submit_followup_turn`（`turnSeq > latch.turnSeq`）显式取代当前轮次并重新观察。

| 动作 | 支持的窗口内 AX 控件角色 | 必需前置条件 | `uiActionVerifyTimeoutMs` 内的目标锚定后置条件 |
| --- | --- | --- | --- |
| `toggle` | `AXCheckBox` | `g_obs_registry` 精确 `CFEqual` 身份、`kAXEnabledAttribute == true`、可读布尔 `kAXValueAttribute == !desiredChecked`（混合态 `2` 或已满足目标状态时直接返回 `not-submitted`） | `kAXValueAttribute` 变为 `desiredChecked`（`true` 对应 `1`，`false` 对应 `0`） |
| `select` | `AXRadioButton`、`AXTabGroup` 标签按钮/单选、`AXRow`、`AXOutlineRow` | `g_obs_registry` 精确 `CFEqual` 身份、`kAXEnabledAttribute == true`、未选中前置态（`kAXSelectedAttribute == false` 或标签/单选 `kAXValueAttribute == 0`），行与标签页须匹配稳定 `controlIdentifier`，且行控件具备可写 `kAXSelectedAttribute` | 同一精确观察控件满足 `kAXSelectedAttribute == true`（或标签/单选 `kAXValueAttribute == 1`） |
| `press` | `AXButton`、`AXDisclosureTriangle` | `g_obs_registry` 精确 `CFEqual` 身份、`kAXEnabledAttribute == true`，且命中的正向 `uiActionAllowlist` 规则已显式声明一项锚定具体目标的 `expectedEffect`（`AXPopUpButton` 与 `AXMenuButton` 一律返回 `requires-user-click`） | 观测到与声明 `expectedEffect` 一致的迁移：`disclosure-expanded-flip`（被点控件 `kAXExpandedAttribute` 翻转）、`in-scope-window-opened`（`targetPid` 出现新的范围内窗口）、`target-control-appeared`（`expectedTargetIdentifier` 动作前不存在、动作后在同一 `windowRef` 出现且可用），或 `target-control-disappeared`（`expectedTargetIdentifier` 或被点控件消失且未弹出 `AXSheet`） |

### 默认拒绝的正向控件准入与纵深防火墙

`perform_ui_action` 的自动执行基于默认拒绝的正向单控件准入，而不依赖危险词黑名单兜底。`uiActionAllowlist` 中的每条 `UiActionAllowlistEntry` 必须完整声明 `{ bundleId, signingTeam, minVersion, maxVersion, action, controlRole, expectedEffect, expectedTargetIdentifier?, match: { controlIdentifier?: string, exactStaticLabels?: readonly string[] } }`，且 `controlIdentifier` 与 `exactStaticLabels` 至少提供一项非空值（针对 `AXRow`、`AXOutlineRow` 与 `AXTabGroup` 标签页强制要求非空 `controlIdentifier` 且在配置校验时拒绝 `exactStaticLabels`；当 `expectedEffect` 为 `target-control-appeared` 或 `target-control-disappeared` 时还须提供非空 `expectedTargetIdentifier`）；包含通配符（`'*'`）或仅按控件角色放行的条目在配置加载校验阶段即直接拒绝。任何未命中正向准入规则的控件——包括 `AXPopUpButton`、`AXMenuButton`、无标签图标按钮、未收录的陌生本地化文案、未建模的第三方控件，以及在观察后标识或标签发生变化的控件——均绝不自动点击，确定性返回 `requires-user-click` 并通过 `point_to_control` 高亮提示。

作为防止未来白名单误配的强制纵深限制，`assist-service.ts`（持久记账前）与 `assist_ax.m`（任何 AX 改动前）仍各自独立执行确定性高影响黑名单，命中时直接覆写正向准入并强制返回 `requires-user-click`：

| 类别 | 确定性黑名单覆写条件（控件角色、子角色、标识或本地化标题/标签） | 强制行为 |
| --- | --- | --- |
| 对外发送与发布 | 匹配 `Send`、`Submit`、`Post`、`Publish`、`Share`、`Reply All`、`发送`、`提交`、`发布`、`分享`、`全部回复` 的控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |
| 破坏性数据改动 | 匹配 `Delete`、`Remove`、`Trash`、`Erase`、`Format`、`Empty`、`Clear All`、`Overwrite`、`删除`、`移除`、`移到废纸篓`、`抹掉`、`清空`、`覆盖` 的控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |
| 资金、授权与应用生命周期 | 匹配 `Pay`、`Buy`、`Purchase`、`Checkout`、`Confirm Order`、`Authorize`、`Grant`、`Install`、`Uninstall`、`Quit`、`支付`、`购买`、`结账`、`授权`、`安装`、`退出` 的控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |
| 系统模态表单、下拉菜单与跨应用目标 | 位于 `AXSheet`、`AXSystemDialog`、保存/覆盖弹窗、系统权限弹窗内，或属于 `AXPopUpButton`/`AXMenuButton`、或不属于配对 `targetPid` 的任何控件 | 覆写白名单；拒绝自动执行并返回 `requires-user-click` |

无论是正向准入未命中还是触发黑名单覆写，辅助进程均执行零点击，转而调用 `point_to_control` 在屏幕上框出目标按钮，并通过悬浮条与语音给出明确提示（「该操作需由你亲自点击，已为你标出位置」），等待用户手动点击或继续发出其他指令。

### 领域持久化迁移与界面动作对账

保持 `@deepseek-ai/dsh-storage-sqlite` 共享的 `STORAGE_SQLITE_SCHEMA_VERSION` 及 `(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT` 物理 KV 表结构不变，改为在 [assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts) 中将桌面协作专属领域 `DESKTOP_ASSIST_ACTIONS_DOMAIN = 'desktop_assist_actions'` 的 `DESKTOP_ASSIST_ACTIONS_VERSION` 从 `3` 单调递增至 `4`，遵循[评审持久化类型变更](../cookbook/reviewing-persistence-type-changes.zh.md)。

- **`v3 -> v4` JSON 记录迁移**：在 `migrateActionsDomainInTransaction` 与 `isValidAssistActionRecord` 中，为存放在 `u_desktop_assist_actions_actions.value` 内的序列化 `AssistActionRecord` JSON 对象新增 `actionKind: 'edit' | 'ui_action'`、可选 `uiActionType?: 'press' | 'toggle' | 'select'`（当且仅当 `actionKind === 'ui_action'` 时必填）、可选 `desiredChecked?: boolean`（当且仅当 `uiActionType === 'toggle'` 时必填），并在 `phase` 中纳入 `'requires-user-click'`。在 `nextVersion === 4` 迁移阶段逐条重写所有既有 `v1`、`v2` 与 `v3` JSON 记录（包括未决的 `prepared`、`possibly-submitted` 与 `unknown` 行），补填 `actionKind: 'edit'` 并在 `migrationTrail` 中追加 `4`，同时更新 `u_desktop_assist_actions_tasks` 的 `schemaRevision = 4` 与 `units.version = 4`。
- **快照读取器与独立恢复语义**：同步更新 `AssistActionsWriter`、`isValidAssistActionRecord`、`readAssistActionsSnapshot`、`readAssistActionsSnapshotNonBlocking`、`readAssistActionsSnapshotSync`、`reconcileAssistActionOutcome` 以及客户端卡片与恢复视图，按 `actionKind` 严格校验并显式分支。`edit` 记录保持既有文本字段标签与 `--recovery-check` 空值核查资格（未决且具备有效目标身份时 `recoveryEligible: true`）；`ui_action` 记录映射为界面动作专属标签（`Action verified`、`Action declined`、`Action not submitted`、`Action requires your click`、`Action result unknown. Check the app window`），并始终置 `recoveryEligible: false`，杜绝界面动作误继承文本字段恢复逻辑。
- **迁移测试夹具**：补充确定性 `v1 -> v4`、`v2 -> v4` 与 `v3 -> v4` 迁移单元夹具，内置未决的旧版 `prepared` 与 `unknown` 文本编辑 JSON 记录以及新的 `ui_action` 记录，验证旧记录迁移后保持 `actionKind: 'edit'` 且 `recoveryEligible: true`，而 `ui_action` 记录对账后固定为 `recoveryEligible: false`。

## 隐私、权限与配置

### 四项权限降级矩阵

| macOS 权限 | 要求级别 | 缺失或被撤销时的行为 |
| --- | --- | --- |
| 辅助功能（Accessibility） | 所有真实应用模式必需 | 设置面板阻止启动，并引导拖拽授权（`Privacy_Accessibility`）。 |
| 输入监控（Input Monitoring） | 「帮我做」、全局紧急停止与可选全局 `pttShortcut` 按住说话必需 | 「教我做」与悬浮条「按住说话」按钮仍可用；「帮我做」与全局快捷键保持关闭（`Privacy_ListenEvent`）。 |
| 麦克风（Microphone） | 可选；仅语音输入需要（且公开 Hardened Runtime 构建须为辅助进程签入 `com.apple.security.device.audio-input`） | 设置弹窗与悬浮条的文字功能完全可用；语音按钮展示直达 `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` 的引导链接，不阻塞任务。 |
| 屏幕录制（Screen Recording） | 可选；用于窗口标题与授权脱敏画面 | 窗口标题退化为序号/尺寸配合零像素框选预览；任务以 `text-only` 纯文字模式运行（`Privacy_ScreenCapture`）。 |

### 新增密封策略配置项

全部 P2 新配置项在 `DEFAULT_ASSIST_POLICY_CONFIG` 中均默认关闭，由不可变密封策略上限持有（与可写偏好取交集，profile 补丁只能关闭或收紧限制），仅在内测试点 manifest（元数据清单）`p2-internal-pilot-v1` 中按阶段启用。只要 `multiTurnEnabled` 为 `false`，策略校验一律拒绝或钳制 `uiActionsEnabled: true`。

| 字段 | 公开默认值 | 用途 |
| --- | --- | --- |
| `voiceInputEnabled` | `false` | 启用弹窗与悬浮条的本地 SenseVoice 按住说话语音转写。 |
| `globalPttHotkeyEnabled` | `false` | 允许用户选择可选的 Carbon 全局按住说话快捷键（`pttShortcut`，默认 `'none'`，悬浮条按钮始终作为无冲突主兜底）。 |
| `spokenFeedbackEnabled` | `false` | 启用悬浮条的离线 `AVSpeechSynthesizer` 语音引导与结果播报。 |
| `multiTurnEnabled` | `false` | 在一次原生确认下使配对工作进程在 `awaiting_followup` 状态保持跨轮存活；为 `false` 时隐藏并注销悬浮条按住说话、禁用 `uiActionsEnabled`，且首轮完成后直接转入 `terminated`。 |
| `uiActionsEnabled` | `false` | 要求同时开启 `multiTurnEnabled: true`；在 `edit` 模式下于正向控件准入、`createPreDispatchGuard` 准入与黑名单覆写之后注册 `perform_ui_action`。 |
| `uiActionAllowlist` | `[]` | 正向单控件准入规则列表（`bundleId`、`signingTeam`、版本区间、`action`、`controlRole`、目标锚定 `expectedEffect`、可选 `expectedTargetIdentifier` 及非空 `controlIdentifier` 或 `exactStaticLabels`，行与标签页强制要求 `controlIdentifier`）；通配符与仅限角色条目在配置校验时直接拒绝。 |
| `uiActionVerifyTimeoutMs` | `1500` | 发起 AX 界面动作后的最长后置条件轮询窗口（受归属时限钳制），超时即记录 `unknown`、写入 `uncertainUiActionLatch` 并暂停且禁止重放。 |
| `maxPttDurationMs` | `60000` | 单次按住说话采集缓冲区的最大时长（16 kHz 单声道 PCM16 下为 `1,920,000` 字节）。 |
| `barTranscribeTimeoutMs` | `15000` | 悬浮条语音转写的专属本地 SenseVoice 超时上限，确保 `idleFollowupTimeoutMs` 暂停时长严格有界（总计不超过 `76.2 s`），绝不继承 `voice-input-bundle` 的 2 小时 `inferenceTimeoutMs`。 |
| `transcriptPreviewMs` | `1200` | 语音追问轮次下发前在悬浮条上的可取消预览窗口时长。 |
| `idleFollowupTimeoutMs` | `300000` | 处于 `awaiting_followup` 时的最大空闲时长，超时自动关闭配对会话并释放租约（源自 `awaiting_followup` 的活跃按住说话期间最多暂停 `maxPttDurationMs + barTranscribeTimeoutMs + transcriptPreviewMs`，绝不顺延 `pausedLeaseTimeoutMs`）。 |

## 分阶段交付与验收

每个子阶段均位于各自独立的密封策略开关之后，须先通过聚焦自动化测试、打包检查与真实应用验收，方可进入下一阶段。

| 阶段 | 交付内容 | 推进条件 |
| --- | --- | --- |
| P2a · 弹窗语音录入与一键就绪 | 导出 `SenseVoiceWorker`，在 [desktop-operation package.json](../../packages/experimental/desktop-operation/package.json) 中声明 `@deepseek-ai/dsh-experimental-speech-to-text`、`@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` 与 `@deepseek-ai/dsh-subprocess`，并在 [cli package.json](../../apps/cli/package.json) 显式声明直连运行时依赖，在 `DesktopAssistRemote` 暴露无冲突语音方法，在 [mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) 接入 `readComposerDraft`，并在 [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx) 增加内嵌 SenseVoice 就绪引导与按住说话麦克风录入。 | `node scripts/seed-desktop-profile-plugin.mjs fetch` 原样通过 `validatePluginDir` 校验；在 [verify-desktop-operation-macos-installed.mjs](../../scripts/verify-desktop-operation-macos-installed.mjs) 新增安装态烟雾用例 `seeded-speech-sensevoice-resolution-and-coexistence`，证明离线解析 `speech-to-text`、`speech-to-text-sensevoice` 与 `sherpa-onnx-node` 且与 `voice-input-bundle` 无冲突共存；`src/client/**` 与 `src/assist-remote*.ts` 保持 100% V8 覆盖率；验证 `HF-Mirror` / `Hugging Face` 一键准备模型；压缩 DMG 增量为 `0 MB`。 |
| P2b · 悬浮条语音闭环、排空打断、多轮工作进程与播报 | 为辅助进程 Info.plist 嵌入 `NSMicrophoneUsageDescription`，新增 `scripts/desktop-assist-helper-entitlements.plist`（`com.apple.security.device.audio-input`）并接入 [sign-desktop-macos.ts](../../scripts/sign-desktop-macos.ts)（`signDesktopMachO` 与 `verifyAssistHelperAfterSeal`），实现以悬浮条按钮为主入口、结合可选可配置 Carbon `RegisterEventHotKey` 消费（`pttShortcut` 与瞬态 `Escape`）及 `assist_ax.m` 分类豁免的 `AVAudioEngine` 易失按住说话采集，在 `createAsyncSocketHelperBridge` 实现多路复用 `rpc_reply` / `control_event` / `turn_event` 帧协议，落实推迟取消 `barge_in_drain` + `turn_settled`（`settledReason`）+ 五层同步 `barge_in_pause` / `assist_observer_resume()`、继续态 `activeInstructionText` 跟踪、受 `barTranscribeTimeoutMs` 约束的 `transcribe_bar_audio` 中继、1,200 ms 预览气泡与 `AVSpeechSynthesizer` 语音播报。 | SQLite、会话 JSONL、附件存储与外发 HTTP 请求中音频字节严格为零；语音打断延迟小于 `20 ms`、接管延迟小于 `100 ms`；可选快捷键向 `TextEdit`/`Notes` 注入零个 `U+00A0` 字符，而 `Option+字符` 输入仍在 `100 ms` 内触发接管暂停；显式通过三项自动化验收用例：**（1）接管 → 语音追问 → 再次接管**（监督进程零重复暂停报错）、**（2）打断 → 取消（`Escape`）→ 点击继续**（覆盖 `guide` 与 `edit` 两种模式）以及**（3）编辑写入在途打断并核验通过**（直到持久 `verified` 提交前 `exec.signal.aborted` 始终为 `false`）；第 2 轮后继续恢复第 2 轮；语音期间 `pausedLeaseTimeoutMs` 到期中止采集并终止；`barTranscribeTimeoutMs` 兜底挂起转写；单轮模式隐藏悬浮条按住说话并拒绝追问；真实 `TextEdit.app` 与 `Notes.app` 3 轮语音端到端实测通过，并在公开启用前于 Developer ID + Hardened Runtime 构建上验证 `AVAudioEngine` 实采。 |
| P2c · 受控界面动作、后置核验与 v4 JSON 迁移 | 在 `assist_ax.m` 扩展窗口内控件观察（`AXButton`、`AXDisclosureTriangle`、`AXCheckBox`、`AXRadioButton`、`AXTabGroup` 标签页、`AXRow`、`AXOutlineRow`）、`g_obs_registry` 注册（`supports_cas = false`）、脱敏 `checked`/`selected`/`expanded` 状态、行与标签页用户内容标签隐去及 `kAXSelectedAttribute` 行选中；将 `uiActionsEnabled` 与 `multiTurnEnabled` 联合门控，分支 `systemPrompt` 并扩展 `createPreDispatchGuard`（`expectedToolSpecs`）；实现带 `desiredChecked`、目标锚定后置条件（`uiActionVerifyTimeoutMs`）、代码级 `uncertainUiActionLatch`（收到 `settledReason: 'uncertain_ui_action'` 时保持闩锁）与正向 `uiActionAllowlist` 准入加双层黑名单覆写的 `perform_ui_action`；并通过 JSON 记录迁移将 `DESKTOP_ASSIST_ACTIONS_VERSION` 从 `3` 升级至 `4`（`ui_action` 固定 `recoveryEligible: false`）。 | 对 `AXPopUpButton`/`AXMenuButton`、无标签图标按钮、陌生非中英文局部本地化控件、观察后发生变动的控件、通配符或仅按标签匹配行/标签页的白名单配置以及全部黑名单危险词与系统弹窗 100% 返回 `requires-user-click` 并触发 `point_to_control` 高亮；行与标签页 `staticLabel` 零泄露用户笔记/文档标题；不确定提交动作由代码写入闩锁、拒绝普通继续、在 `settledReason: 'uncertain_ui_action'` 时丢弃排队打断语音且绝不自动重放，直至告警后的全新用户追问取代该轮次；含未决旧记录的 `v1 -> v4`、`v2 -> v4` 与 `v3 -> v4` JSON KV 迁移夹具全部通过；30 次无干扰准入常规动作试验至少 29 次成功且零误点；在[无密钥录制会话快照](../testing.zh.md)中覆盖多轮语音追问、排空打断与未准入/高影响拦截。 |

### 发布验收门禁

- **安装包体积、播种校验与安装态语音烟雾**：运行 `node scripts/seed-desktop-profile-plugin.mjs fetch`、`verify-desktop-cua-hygiene.mjs` 与 `verify-desktop-operation-macos-installed.mjs`（含 `seeded-speech-sensevoice-resolution-and-coexistence`），确认合并压缩安装包增量严格低于 `15,000,000` 字节，无预捆绑语音模型或 FFmpeg/媒体运行时，覆盖层播种校验通过，且离线模块解析与 `voice-input-bundle` 无冲突共存。
- **零音频落盘与隐私审计**：在多轮语音运行期间检查 SQLite 行、`_no-cwd` 会话 JSONL、附件存储、崩溃产物及发往 `api.deepseek.com` 的拦截 HTTP 请求，要求零原始音频字节落盘或外发，仅已确认的纯文本识别结果进入会话日志。
- **权限、Hardened Runtime 签名与双 DMG 验证**：确认标准默认关闭 DMG（`dist/octopus_DSH.dmg`）与内测解锁 DMG（`dist/pilot/octopus_DSH.dmg`）全部通过就绪检查与 15 项以上安装态烟雾测试，覆盖麦克风拒权时的文字优雅降级以及辅助进程 `NSMicrophoneUsageDescription` 封装核验，并在公开版本启用语音采集前于 Developer ID + Hardened Runtime 签名构建上通过 `verifyAssistHelperAfterSeal`（`public` 模式）`com.apple.security.device.audio-input` 核验与真实 `AVAudioEngine` 采集测试。
- **真实 macOS 多轮端到端实测**：在真实 macOS `Notes.app` 与 `TextEdit.app` 上跑通真实语音 WAV → 本地 SenseVoice → `deepseek-flash` 多轮闭环，逐项验证准入窗口内界面动作及目标锚定后置条件核验、文本核验回读、写入在途的推迟取消 `active_turn` 排空打断、接管 → 语音追问 → 再次接管、打断 → 取消 → 继续、零 `U+00A0` 快捷键泄漏以及未准入/菜单/高影响/已闩锁按钮拦截后，再向内测用户开放 P2 能力。
