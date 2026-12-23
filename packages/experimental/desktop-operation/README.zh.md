---
description: "桌面操作预设：通过固定的 agent-desktop 或 cua-driver MCP 服务器独占一台本机桌面会话。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-operation

[English](README.md) | 中文

## 概述

`desktop-operation` 是独占一台本机桌面会话的专用 Agent 预设。选中它会为该 Agent 挂载专属 `mcp-client`，连接固定的 `agent-desktop` 1.2.0（Apple 芯片 macOS）或独立 `cua-driver` 0.28.0（Apple 芯片 macOS 与 Windows `x64`）及配套技能。共享预设树不启动服务器，`standard` 保持不变，也不在 profile 根插入 MCP client。

桌面聊天还可在校验安装和登录状态后，委派已安装的 Codex 或 CodeBuddy CLI 执行只读审查。

## 目录

- [使用此包](#use-this-package)
- [配置](#config)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用此包

桌面 profile 播种安装本包。注册器把预设复制到用户预设目录，在不覆盖用户手改文件的前提下刷新匹配当前后端的技能，并在现有 Agent 预设名册上登记 `desktop-operation`。在受支持的系统上，注册器会执行一次受时限约束的权限探测（`agent-desktop status`，或在共享租约下以 `prompt: false` 调用 `cua-driver` 的 `check_permissions`），并从 `desktopOperationCopy` 发布一句中文状态。不支持的宿主不拉起进程，并发布平台提示句。登记预设不会启动会话 MCP 服务器。`agent/created` 只给预设为 `desktop-operation` 的 Agent 启动一个客户端。卸载注册器会释放它仍然拥有的每个客户端，包括尚未完成启动的客户端。后来的注册器启动的客户端不会因为更早的 Agent 被释放而关掉。`AgentPresetSection` 按原文显示该说明，预设挂载审计失败时显示 `row.broken`。`presetDisplayText` 只本地化内置预设 id，因此这个具名预设不会在卡片上切换语言。

两个后端共用同一把以规范路径 `<OCTOPUS_APP_DATA>/agent-desktop.lock` 为根的排他桌面租约（POSIX 上为 `flock`，Windows 上为排他命名管道加 Win32 Job 启动器文件锁）；当 `appDataDirectory` 覆盖 `OCTOPUS_APP_DATA` 时，监督进程会同时获取并向子进程继承规范锁与旧覆盖锁描述符，以维持混合版本互斥。在 `agent-desktop` 后端下，监督进程从 stdio fd 3 起传递锁描述符，并把 `AGENT_DESKTOP_HOME` 设为 `<appDataDirectory>/agent-desktop`。在 `cua-driver` 后端下，监督进程在 macOS 上拉起 `cua-driver mcp --direct`，或在 Windows 上通过 `desktop-operation-win32-launcher.exe`（启用 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`、禁止脱离 Job 并携带 `CREATE_NO_WINDOW`）托管 `cua-driver.exe mcp`，同时关闭 Cua 遥测并把 `CUA_DRIVER_RS_HOME` 设为 `<appDataDirectory>/cua-driver`。第二个监督进程在拉起子进程前以退出码 2 结束，并写出 `desktop-operation: shared desktop lease is held`。适配器不修改 `HOME`。

在 Apple 芯片 macOS 上，本包还提供 Octopus 桌面协助组件：原生 `octopus-assist-helper`（`Contents/Helpers/`，含 `NSMicrophoneUsageDescription`、Hardened Runtime `com.apple.security.device.audio-input` 权限配置、穿透式控件高亮、`--highlight-window` 零像素窗口框选预览、15 Hz 窗口跟踪、60 fps 弹簧阻尼悬浮条贴边、暂停租约倒计时、观察器降级提示、教我做步骤完成确认、窗口消歧、基于 `AVAudioEngine` 内存易失采集的悬浮条按住说话、可选 Carbon `RegisterEventHotKey` 快捷键消费与 1,200 ms 可取消预览，以及离线 `AVSpeechSynthesizer` 语音播报）、诊断夹具（`octopus-assist-diagnostic-fixture`）、私有 `assist-supervisor.js` 与 `assist-worker.js` 入口、仅由工作进程独占写入的 `desktop_assist_actions` SQLite 存储（`v1 -> v2 -> v3 -> v4` 单调 JSON KV 迁移，保留未决 `edit` 行并回填 `actionKind: 'edit'`，同时隔离 `actionKind: 'ui_action'` 行并固定 `recoveryEligible: false`；其中 `AssistActionsWriter.markTaskTeardownConfirmed` 通过 `changes === 1` 比较并交换更新校验，在零行并发冲突时抛出异常以便调用方重试而非静默隐藏历史，同时对已确认行保持幂等）、不激活 Agent 即可查阅已完成 `desktop-assist` 任务的只读冷历史准入、严格内联 DeepSeek 分发路径（`deepseek-official/deepseek-flash`，禁用 Files API 与图像句柄文本）、多轮 `awaiting_followup` 与不撤销在途修改的语音打断收尾、`DesktopAssistVoiceController` 本地 SenseVoice 离线转写（原始音频不落盘、不上传）、`desktopAssist` Typert Remote（`DesktopAssistRemote`），以及 Web 客户端界面（`conversation.hero.capabilities.item`、`conversation.input.left`、带免权限双窗口练习、本地 SenseVoice 一键准备与语音录入、按需运行应用选择、可拖放 `.app` 权限引导与未决字段恢复的共享 `shell.overlay` 弹窗，以及 `observe_app`、`point_to_control`、`propose_edit` 与 `perform_ui_action` 的 `tool.call.toolview` 卡片）。封装策略默认保持关闭（`guideEnabled`、`editEnabled`、`imageAssistEnabled`、`voiceInputEnabled`、`globalPttHotkeyEnabled`、`spokenFeedbackEnabled`、`multiTurnEnabled` 与 `uiActionsEnabled` 均为 `false`，且 `editAllowlist` 与 `uiActionAllowlist` 均为空）。

固定的 `agent-desktop`（`PIN.json`）与独立 `cua-driver`（`CUA_PIN.json`）产物、许可证和技能均离线放入已播种插件的 `native/` 目录。`scripts/build-dmg.sh` 和 `scripts/build-exe.mjs` 核对归档 SHA-256 摘要，写入单架构二进制，在 codesign 之前运行 `verify-agent-desktop-digest.ts --unsigned` 与 `verify-cua-driver-digest.ts --unsigned`，并通过 `verify-desktop-cua-hygiene.mjs` 拒绝 `cua-perception` 及任何 AGPL 包。本包不会在运行时下载发行包，也不在进程内依赖 `@trycua/cua-driver`。 随包提供的[组件许可声明](native/CUA_COMPONENT_NOTICES)列出固定版本的 Rust 依赖和 MPL-2.0 组件对应版本的源码地址。

<a id="config"></a>
## 配置

```yaml
- id: desktop-operation
  name: '@deepseek-ai/dsh-experimental-desktop-operation'
  config:
    backend: agent-desktop
    appDataDirectory: ''
    assetDirectory: ''
    statusTimeoutMs: 5000
    assist:
      guideEnabled: false
      editEnabled: false
      imageAssistEnabled: false
      editAllowlist: []
```

`backend` 选择 `'agent-desktop'`（默认值，Apple 芯片 macOS）或 `'cua-driver'`（Apple 芯片 macOS 与 Windows `x64`）。`appDataDirectory` 是后端状态目录与共享锁文件的绝对父目录；留空时使用绝对路径 `OCTOPUS_APP_DATA`。在受支持的系统上，缺失或相对路径仍会登记预设，选中它的 Agent 会在拉起子进程前创建失败，而不会拖垮整个应用启动。`assetDirectory` 覆盖已安装的 `native/` 目录；留空时解析插件旁边的 `../native`。`assist` 携带可选策略覆盖，仅能相对封装策略上限进一步收窄；`guideEnabled`、`editEnabled`、`imageAssistEnabled`、`voiceInputEnabled`、`globalPttHotkeyEnabled`、`spokenFeedbackEnabled`、`multiTurnEnabled` 与 `uiActionsEnabled` 默认为 `false`，`editAllowlist` 与 `uiActionAllowlist` 默认为空。

<a id="model-experience"></a>
## 模型体验

### 共享桌面目录

#### 模型看到什么

选中 `desktop-operation` 的 Agent 会得到当前后端的 MCP 目录——`agent-desktop` 下为从 `desktop_snapshot` 到 `desktop_trace_export` 的 67 个工具，`cua-driver` 下在 macOS 上为 56 个工具、在 Windows 上为 57 个工具（额外包含 `debug_window_info`，共有 `check_permissions`、`list_windows`、`get_window_state`、`find_elements`、顺序执行的 `click` / `set_value` / `type_text`、`verify_state`、`screenshot` 及坐标兜底工具）——以及配套技能；独立于上述目录，默认关闭的封装桌面协助工作进程保留未入名册的预设 `desktop-assist`，在 `guide` 模式下仅暴露 `observe_app` 与 `point_to_control`，在 `edit` 模式下额外暴露 `propose_edit`，并在同时启用 `multiTurnEnabled` 与 `uiActionsEnabled` 时暴露受正向 `uiActionAllowlist` 准入与双层高影响黑名单保护的 `perform_ui_action`（高影响或未准入控件返回 `requires-user-click` 并在屏幕高亮）。另一个仍在运行的 Agent 拿不到这些工具。工具结果是服务器自己的信封。权限拒绝、Windows 提权窗口（`UIPI`）拦截以及失效句柄（`STALE_REF` 或失效 `element_token`）由本包分类，不自动重试。本包不新增会话事件，也不在核心循环上挂监听。

#### Token 影响

选中该预设期间，工具定义和当前后端的技能文本进入请求。结果留在工具调用路径上；除了 `mcp-client` 已经发布的 MCP 服务器说明，本包不把结果再复制进额外提示段。

#### KV Cache 影响

目录和技能在这次预设选择的生命周期内保持稳定。第二个桌面会话被拒绝时，工具列表不变。取消的调用和断开的连接只去掉该次结果，不去掉定义。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **一台桌面** — 共享租约在两个后端之间只允许一个存活的桌面 MCP 子进程。第二个 Agent 的客户端在拉起前以退出码 2 退出，该次创建失败。第一个 Agent 释放后，后来的 Agent 可以取得租约。
- **受支持平台** — `agent-desktop` 支持 Apple 芯片 macOS；`cua-driver` 支持 Apple 芯片 macOS 与 Windows `x64`。不受支持的宿主登记预设、不拉起进程，并从 `desktopOperationCopy` 发布中文平台提示句。
- **权限与 UIPI** — macOS 辅助功能与屏幕录制授权由用户在「系统设置」中自行管理，启动登记期间 `check_permissions` 始终以 `prompt: false` 运行。在 Windows 上，标准权限会话无法操作管理员提权或 UAC 窗口（`UIPI`）。
- **签名前核对一次** — `PIN.json` 与 `CUA_PIN.json` 里的二进制哈希记录的是 codesign 之前的字节。打包检查验证签名，而不对重签名后的二进制做哈希比对。
- **首次启动不下载** — 缺少归档时 `build-dmg.sh` 与 `build-exe.mjs` 直接失败。原生二进制在构建阶段写入，不提交进 git。
- **调用超时与不重连** — 每个 Agent 的客户端保留预设文件中的 `toolCallTimeoutMs`（由 `mcp-client` 校验），重连保持关闭，服务器崩溃后不会静默重拉起。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
