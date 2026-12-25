# Octopus 桌面协作 P2.5 阶段：本地语音状态机增强方案

[English](2026-12-24-octopus-desktop-assistance-voice-p2-5.md) | 中文

## 概述

**设计提案，供产品与工程评审。** 在 Apple Silicon Mac 的 [P2 阶段语音与交互式桌面协作](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md)之上，借鉴全双工语音 agent（智能体）的状态机设计，补齐三项纯本地增强能力：打断时的已播报进度级上下文截断、限定在配对会话内的本地人声检测与语义完句追问，以及五段式单调时钟延迟统计。

本阶段不引入任何 LiveKit、WebRTC SFU 或 Python 运行时依赖，基础 DMG 安装包增量为 `0` 字节，并继续沿用经 HTTPS 的 `deepseek-official`（`deepseek-flash`）。它直接复用[本地 SenseVoice 提供方](../../packages/experimental/speech-to-text-sensevoice/README.zh.md)在[桌面操作扩展](../../packages/experimental/desktop-operation/README.zh.md)中已按需下载并校验的 Silero VAD 与 SenseVoiceSmall ONNX 资源，确保全部原始 PCM 音频仅驻留于易失内存，且所有新能力在通过验收前于公开发行包中保持默认关闭。

## 三项状态机升级

| 升级项 | 归属模块 | 运行时行为 |
| --- | --- | --- |
| 已播报进度级上下文截断 | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift)、[assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts) | 按 `(turnSeq, utteranceId)` 追踪 `AVSpeechSynthesizerDelegate` 的 `willSpeakRangeOfSpeechString` 字符区间。当 `barge_in_drain` 在 `< 20 ms` 内触发 `stopSpeaking(at: .immediate)` 时回传 `{ turnSeq, spokenPrefix, spokenComplete: false }`，使下一轮追问提示词结合已核验动作准确记录用户实际听到的前缀，不将未播完的引导假定为已传达。 |
| 会话内免长按语义断句 | [assist-voice-host.ts](../../packages/experimental/desktop-operation/src/assist-voice-host.ts)、[main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift) | 保留物理「按住说话」为默认主入口。当用户在 `awaiting_followup` 期间于悬浮条开启连续追问时运行两级断句：先由 Silero VAD 检测人声起止，短停顿达 `vadShortSilenceMs`（`380 ms`）时跑一次快速本地 SenseVoice 转写；句尾未完时自动延长等待至 `semanticHoldMaxMs`（`1500 ms`）合并续讲音频，语句完整时立即进入 `1200 ms` 可取消预览气泡。 |
| 五段式单调时钟延迟统计 | [assist-protocol.ts](../../packages/experimental/desktop-operation/src/assist-protocol.ts)、[verify-desktop-operation-macos-installed.mjs](../../scripts/verify-desktop-operation-macos-installed.mjs) | 跨辅助进程、宿主与密封工作进程记录每轮单调时钟分段耗时（`eouMs`、`sttMs`、`ttftMs`、`verifyMs`、`ttsStartMs`），严禁携带音频、transcript（文本记录）、窗口标题或字段原值，并向验收基准输出 P50/P95 汇总指标。 |

## 协议、隐私与密封策略规则

1. **UTF-8 安全播报截断与会话事件对齐。** 先将 `AVSpeechSynthesizerDelegate` 上报的 `NSRange` UTF-16 偏移换算为合法的 UTF-8 字符边界再输出 `spokenPrefix`。正常播完记 `spokenComplete: true`；被按住说话、接管、目标窗口输入或静音打断时，在下一条用户 `SessionEvent` 追加进 `_no-cwd` JSONL 前先在工作进程落定元数据中记录截断前缀，严格遵守「模型可见即已记录」。
2. **有界免长按麦克风生命周期与防自激护栏。** 严禁在活动配对会话之外运行唤醒词或后台常驻监听。免长按采集仅允许在 `awaiting_followup` 且 `AVSpeechSynthesizer` 处于静默时布防（无需引入重型 WebRTC 回声消除即可杜绝外放语音自激，播报中途插话仍走显式按住说话或点击按钮），一旦转入 `paused`、`takeover`、`terminated` 或触及 `pausedLeaseTimeoutMs` 到期即立刻清零并释放易失 PCM 缓冲区，单句时长硬上限继续保持 `maxPttDurationMs`（`60000 ms`）。
3. **确定性中英双语语义续等判定。** 仅在内存内对本地 SenseVoice 临时转写串做规则判定：去除首尾空白后若以犹豫词、悬空连词／介词或缺少宾语的动作词结尾（中文如「把」「将」「改成」「填成」「然后」「以及」「呃」「那个」，英文如 `to`、`into`、`with`、`and`、`then`、`uh`、`um`），自动将断句等待延长至 `semanticHoldMaxMs`；若句式闭合或已达 `semanticHoldMaxMs` 则在 `vadShortSilenceMs` 立即提交。在 `1200 ms` 预览气泡期间再次开口会丢弃待发草稿并回到采集态。
4. **密封策略默认值与配置校验。** 在 [assist-config.ts](../../packages/experimental/desktop-operation/src/assist-config.ts) 的 `DesktopAssistPolicyConfig` 中新增 `spokenProgressTruncationEnabled`（默认 `false`）、`handsFreeFollowupEnabled`（默认 `false`）、`vadShortSilenceMs`（`380`）与 `semanticHoldMaxMs`（`1500`）。未同时开启 `multiTurnEnabled && voiceInputEnabled` 时拒绝启用 `handsFreeFollowupEnabled: true`，强制校验 `0 < vadShortSilenceMs < semanticHoldMaxMs <= 5000`，并保持 `idleFollowupTimeoutMs` 暂停总上限不超过 `maxPttDurationMs + barTranscribeTimeoutMs + transcriptPreviewMs`。

## 分阶段交付与验收

| 子阶段 | 交付内容 | 推进条件 |
| --- | --- | --- |
| P2.5a · 播报进度级打断截断 | `AVSpeechSynthesizerDelegate` 偏移追踪、UTF-16 至 UTF-8 边界换算、`barge_in_drain`/`turn_settled` 携带截断 `spokenPrefix` 以及落盘追问上下文标注。 | 在中英混排多步引导播报中途打断时精确记录已听前缀且零 UTF-8 乱码截断；下一轮追问从被打断步骤衔接，不重复执行已核验修改。 |
| P2.5b · 五段式延迟埋点 | 单调时钟五段计时采集器（`eouMs`、`sttMs`、`ttftMs`、`verifyMs`、`ttsStartMs`）、零隐私字段断言与 P50/P95 基准报告器。 | 遥测载荷仅含数值耗时与轮次序号；在 `Notes.app` 与 `TextEdit.app` 上执行 `30` 轮均衡语音测试，完整输出各段 P50/P95 分布且零阶段漏记。 |
| P2.5c · 会话内免长按语义断句 | `awaiting_followup` 下的悬浮条可选连续追问开关、Silero VAD 加双语语义续等状态机、播报期禁采护栏以及暂停／接管／终止时的即时缓冲区清零。 | 句中停顿 `700 ms` 的犹豫口语（如「把部门改成……社区服务部」）合并为单轮提交（`30` 条脚本语料未早切率 `>= 90%`），完整指令端到端断句 P50 `<= 550 ms`，且 `AVSpeechSynthesizer` 外放期间自触发次数为零。 |

## 发布门禁与回退

- **安装包体积与离线缓存复用。** 通过[桌面安装包体积与卫生检查](../../scripts/verify-desktop-cua-hygiene.mjs)，合并压缩 DMG 增量严格低于 `15,000,000` 字节，直接复用按需准备的 SenseVoice/Silero 缓存，零预捆绑权重或媒体运行时。
- **隐私、生命周期与快照门禁。** 核验磁盘与网络上原始音频字节为零，在 `awaiting_followup`/按住说话之外活动麦克风采集为零，通过逐文件 100% `test:coverage`，并补充覆盖播报中途打断截断与语义续等的[无密钥录制会话快照](../testing.zh.md)。
- **边界隔离。** 保持官方 `apps/desktop`、`packages/bundle/desktop-app`、`desktop-companion` 与 `packages/core/agent-loop` 不变，不向[上游吸收注册表](../../scripts/upstream-intake-registry.ts)新增任何上游补丁。
- **独立回退。** 在密封策略 manifest（元数据清单）中保持 `spokenProgressTruncationEnabled` 与 `handsFreeFollowupEnabled` 可独立开关；关闭任一开关即无损退回 P2 阶段物理按住说话行为，无需任何 SQLite 或会话格式迁移。
