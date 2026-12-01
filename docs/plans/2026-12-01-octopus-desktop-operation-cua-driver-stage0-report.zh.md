# Octopus desktop-operation Cua Driver Stage 0 预研与资质验证报告

[English](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.md) | 中文

## 范围与宿主环境

本报告记录可重复执行的 Stage 0 基准对比与资质验证证据，通过真实独立进程 stdio MCP 对比当前 `desktop-operation` 后端（`agent-desktop v1.2.0`）与版本锁定的独立 `cua-driver`（`trycua/cua` 标签 `cua-driver-rs-v0.28.0`）。本项工作执行 [Cua Driver 集成计划](2026-12-01-octopus-desktop-operation-cua-driver.zh.md) 的 Stage 0 以及 [本地与云端升级计划](2026-12-01-octopus-local-cloud-upgrade.zh.md) 第 5 节，未修改 `apps/desktop`、`packages/bundle/desktop-app`、默认 `standard` 助手或 `packages/experimental/desktop-operation/src/` 的产品默认行为。

全部实机执行均在 `darwin-arm64`（macOS Darwin 25.5.0、Apple Silicon、Node `v24.14.0`、Swift 6.3.3）上完成，使用隔离临时状态目录、禁用驱动遥测与更新检查，并仅操作专用良性 Swift 夹具应用（`OctopusStage0Controls`、`OctopusStage0Editor`、`OctopusStage0WebView` 与 `OctopusStage0FocusHolder`）。全程未触碰个人应用、用户配置、系统 TCC 权限、已安装用户端应用或真实即时通讯通道。

## 锁定的 Stage 0 决策

在进入 Stage 1 之前，Stage 0 实测数据锁定两项架构选型，并明确交付模式的回退触发条件。

| 决策项 | 锁定方案 | 依据与约束条件 |
| --- | --- | --- |
| 运行时候选方案 | **方案 A：版本锁定的独立 `cua-driver` 可执行文件（macOS 使用 `mcp --direct`，Windows 使用 `mcp`）** | 仅提取独立 CLI 时为纯 MIT 许可；上游已由 `Cua AI, Inc.` 在 macOS 与 Windows 上签名；无任何外部 dylib/DLL 依赖；已通过 `computer-use-cua-driver-mcp` 端到端测试与 DSH 受监督 stdio MCP 验证。方案 B（`@trycua/cua-driver@0.28.0`）引入 MPL-2.0 的 `cua_driver_node_runtime.node`，其 macOS Mach-O 无法通过 `codesign --verify`，且压缩包达 `18.21 MB` 超出 15 MB 阈值。 |
| 交付模式（15 MB 压缩增量阈值） | **单架构离线内嵌独立 CLI（以 Stage 2/3 验证为前提）；未满足条件时回退按需首次准备** | 上游原始复合归档（macOS `43.49 MB`、Windows `29.01 MB`）与未瘦身的 macOS 通用二进制（`27.60 MB` UDZO DMG）均超过 15 MB。仅提取目标架构纯 MIT 可执行文件后，双平台压缩增量均低于 15 MB：macOS 经 `lipo -thin arm64` 瘦身后的默认 UDZO DMG 增量为 `12.46 MB`（`11.88 MiB`），Windows 单独 `cua-driver.exe` 为 `11.24 MB`（`10.72 MiB`）gzip-9 / `7.29 MB`（`6.95 MiB`）LZMA-6（贴近 NSIS）。若 Stage 2 公证拒绝瘦身后的 `arm64` 二进制，或 Stage 3 实测表明 Windows `cua-driver.exe` 依赖 `cua-driver-uia.exe`（原始 `21.16 MB`），则立即切换为参照 [browser-operation](../../packages/experimental/browser-operation/README.zh.md) 的按需首次准备模式。 |

## 上游产物、体积、签名与许可证核查

全部六个锁定的上游归档均成功下载，且 SHA-256 摘要与上游清单逐字节一致。`cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz` 与 `cua-driver-rs-0.28.0-windows-x86_64-binary.zip` 均为复合归档，除独立 CLI 外还包含 SDK 动态库、MPL-2.0 的 Node 运行时插件（`cua_driver_node_runtime.node`）、光标主题工具与头文件；Stage 2 与 Stage 3 暂存脚本必须仅提取独立 CLI 并拒绝所有非 MIT 文件。

| 产物 / 载荷 | 平台 | 未压缩字节数 | 压缩后字节数 | 上游签名状态 | 许可证与合规状态 |
| --- | --- | --- | --- | --- | --- |
| `agent-desktop-v1.2.0-aarch64-apple-darwin.tar.gz`（`agent-desktop` + helper） | `darwin-arm64` | `4,354,064`（`4.15 MiB`） | `2,230,641`（`2.13 MiB`，`.tar.gz`） | 链接器 ad-hoc 签名（`codesign --verify` 通过；经 Octopus 重签前 `spctl` 拒绝） | Apache-2.0；当前基线 |
| `cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz`（复合归档，5 个文件） | `darwin` 通用 | `124,082,338`（`118.33 MiB`） | `43,487,545`（`41.47 MiB`，`.tar.gz`） | 混合：CLI 与 dylib 具备 Developer ID；`.node` 为未签名 ad-hoc | 含 MPL-2.0 `cua_driver_node_runtime.node`；禁止整包解包入包 |
| 独立 `cua-driver` 通用二进制（`x86_64` + `arm64`） | `darwin` 通用 | `65,520,416`（`62.49 MiB`） | `24,049,530` gz9 / `27,601,087`（`26.32 MiB`）UDZO DMG | `Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`、硬化运行时（`0x10000`），`codesign --verify` 通过 | MIT；超过 15 MB 压缩阈值 |
| 独立 `cua-driver` 单架构瘦身（`lipo -thin arm64`） | `darwin-arm64` | `31,621,920`（`30.16 MiB`） | `11,593,462` gz9 / `12,456,779`（`11.88 MiB`）默认 UDZO DMG（zlib-9 为 `11,372,932`） | 瘦身后及 ad-hoc `--options runtime` 重签后 `codesign --verify --deep --strict` 均通过；`installed-driver.e2e.ts` 通过 | MIT；≤ 15 MB 阈值（十进制余量 `2.54 MB`）；仅链接系统框架与 `/usr/lib/swift` |
| 独立 `cua-driver` 单架构瘦身（`lipo -thin x86_64`） | `darwin-x64` | `33,867,856`（`32.30 MiB`） | `12,224,297`（`11.66 MiB`，gz9） | 保留 Developer ID 切片签名 | MIT；可选目标，未在 `darwin-x64` 宿主实机运行 |
| `cua-driver-rs-0.28.0-windows-x86_64-binary.zip`（复合归档，6 个文件） | `win32-x64` | `79,979,974`（`76.27 MiB`） | `29,006,005`（`27.66 MiB`，`.zip`） | 全部 5 个 PE 均带 Authenticode 签名（`Cua AI, Inc.`，Microsoft ID Verified CS AOC CA 04） | 含 MPL-2.0 `cua_driver_node_runtime.node` 与 `cua-driver-uia.exe` |
| 仅独立 `cua-driver.exe` | `win32-x64` | `30,883,144`（`29.45 MiB`） | `11,235,643`（`10.72 MiB`，gz9）/ `7,285,116`（`6.95 MiB`，LZMA-6） | Authenticode PE32+（`15,688 B` PKCS#7，`Cua AI, Inc.`）；`WINDOWS_CUI` 子系统 | MIT；≤ 15 MB 阈值；仅导入 20 个 Windows 系统 DLL（不依赖 `cua_driver_sdk.dll`） |
| `cua-driver.exe` + `cua-driver-uia.exe` | `win32-x64` | `52,044,440`（`49.63 MiB`） | `17,919,442`（`17.09 MiB`，gz9）/ `12,051,120`（`11.49 MiB`，LZMA-6） | 均带 Authenticode 签名（`Cua AI, Inc.`）；均为 `WINDOWS_CUI` | 上游 `EMBEDDING.md` 将 `cua-driver-uia` 标记为保留、默认关闭组件 |
| 方案 B：`trycua-cua-driver-darwin-arm64-0.28.0.tgz` | `darwin-arm64` | `53,207,999`（`50.74 MiB`） | `18,211,746`（`17.37 MiB`，`.tgz`） | `cua_driver_node_runtime.node` 未通过 `codesign --verify`（`not signed at all`）且带构建机 `/var/folders/...` 路径 | `MIT AND MPL-2.0`；超过 15 MB；淘汰 |
| 方案 B：`trycua-cua-driver-win32-x64-msvc-0.28.0.tgz` | `win32-x64` | `25,895,057`（`24.69 MiB`） | `9,203,498`（`8.78 MiB`，`.tgz`） | 带 Authenticode 签名（`Cua AI, Inc.`） | `MIT AND MPL-2.0`；需额外 Node 包装与 MPL 声明；淘汰 |

对 `agent-desktop`、`cua-driver`、`cua-driver.exe`、`cua-driver-uia.exe` 及上游发布清单进行文件名与二进制字符串扫描后，均未发现任何 `cua-perception`、OmniParser、GPL 或 AGPL-3.0 产物与引用。在 macOS 上，`otool -L` 证实 `cua-driver` 仅链接 Apple 系统框架、`/usr/lib/*` 以及以 `/usr/lib/swift` 为首条 `LC_RPATH` 的 `@rpath/libswift_Concurrency.dylib`，`scripts/sign-desktop-macos.ts` 可直接将其作为单个 Mach-O 叶子节点启用硬化运行时重签。

## 真实独立进程 MCP 对比

两个驱动均通过 `@deepseek-ai/dsh-mcp-client` 完成直连以及经由 `packages/experimental/desktop-operation/src/supervisor.ts`（`flock` + fd 3 继承）的完整生命周期实测（`initialize` + `tools/list` + 关闭，各采样 5 次）。锁定的 `cua-driver`（通用二进制与 `lipo -thin arm64` 瘦身版）均在 `DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]'` 下通过既有 `packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts`。

| 指标 | `agent-desktop v1.2.0`（`mcp`） | `cua-driver v0.28.0`（`mcp --direct`） | Stage 1 工程影响 |
| --- | --- | --- | --- |
| 发现的 MCP 工具数 | `67` | `56`（原生 SDK 为 `55` + `check_for_update`） | 工具数略少，但暴露了非桌面边界工具（`9` 个浏览器工具、`install_ffmpeg`、`check_for_update`） |
| 工具 Schema JSON 体积（按字符/4 估算 Token） | `40,306 B`（约 `10,077` tokens） | `98,366 B`（约 `24,533` tokens，为基线 `2.44x`） | 选中 `desktop-operation` 时每轮上下文开销显著增加，必须继续保持严格按需启用 |
| `systemPrompt` 中的 MCP 服务器说明 | `909 B`（约 `228` tokens） | `1,639 B`（约 `410` tokens） | 相对 Schema 占比较小，且跨轮次稳定以保持 KV 缓存命中 |
| 最长公开工具名（`mcp__<server>__<tool>`） | `53` 字符（`mcp__agent-desktop__desktop_dismiss_all_notifications`） | `41` 字符（`mcp__cua-driver__set_agent_cursor_enabled`） | 均低于 DeepSeek 64 字符上限，无截断风险 |
| 直连冷启动（`initialize` + `tools/list`，5 次） | 最小 `26.1 ms`、中位 `27.4 ms`、最大 `42.9 ms` | 最小 `95.7 ms`、中位 `96.6 ms`、最大 `98.4 ms` | 均在 100 ms 以内 |
| 受监督冷启动（Node + `tsx/esm` + `flock`，5 次） | 最小 `163.6 ms`、中位 `165.3 ms`、最大 `174.5 ms` | 最小 `235.0 ms`、中位 `237.3 ms`、最大 `238.4 ms` | 编译后的 `supervisor.js` 去除 `tsx/esm` 启动开销；远低于 `5,000 ms` 的 `statusTimeoutMs` |
| 启动权限探测延迟与副作用 | `agent-desktop status` CLI 子命令 | `check_permissions({ prompt: false })` MCP 调用：`23.8 ms`、`ok: true`、`attribution: "host"`、`direct_runtime: true`、`0` 个子进程 | 单次短会话 MCP 探测总耗时约 `260 ms`，完全满足 `statusTimeoutMs`；`prompt: true` 同样保持只读且不弹 TCC 窗口 |
| 内联多步批处理工具 | `desktop_batch`（实测可用） | **`0.28.0` 不存在 `run_steps`**；仅提供按录制目录回放的 `replay_trajectory` | Stage 1 技能禁止引导模型在 `0.28.0` 上调用 `run_steps`，改为顺序 AX 调用加 `verify_state` |

Stage 0 同时发现四项必须在 Stage 1 监督器与 `cua-driver` 技能中显式处理的运行细节：

- **默认遥测与 GitHub 更新检查：** 未设置环境变量时，`cua-driver` 默认启用遥测（并可能派生遥测子进程），且启动时联网查询 GitHub Releases 检查更新（额外增加约 `800 ms` 延迟并输出 stderr 提示）。Stage 1 监督器必须注入 `CUA_DRIVER_RS_TELEMETRY_ENABLED=0`、`CUA_TELEMETRY_ENABLED=0`、`CUA_DRIVER_RS_UPDATE_CHECK=0`、`CUA_DRIVER_RS_HOME=<appData>/cua-driver` 与 `CUA_DRIVER_TELEMETRY_HOME=<appData>/cua-driver/telemetry`。
- **`0.28.0` 目录中的策略敏感工具：** MCP 目录默认暴露 `install_ffmpeg`（与 Octopus 不内嵌/不自动安装 GPL FFmpeg 的约束冲突）、`check_for_update` 以及 9 个 `browser_*` 工具。Stage 1 应在 `cua-driver` 技能中明确禁止调用 `install_ffmpeg`、`check_for_update` 与个人浏览器配置挂载（并在后续评估 `--capability-manifest` 在直连模式下的可行性）。
- **`--direct` 与 `--direct --embedded` 标志差异：** 仅传入 `["mcp", "--direct"]` 时 `source.attribution` 为 `"host"`、`source.direct_runtime` 为 `true` 且无子进程；同时叠加 `--embedded` 会使 `source.direct_runtime` 元数据变为 `false`。Stage 1 在 macOS 应固定使用 `["mcp", "--direct"]`。
- **窗口筛选与 `verify_state` 索引范围：** 在 macOS 上，`list_windows({ pid })` 会将离屏空标题 CGWindow 排在可见主窗口之前，必须结合 `on_screen_only: true` 与标题匹配；`verify_state` 仅匹配已建立索引的可交互控件（如 `AXTextField`），不匹配未编号的 `AXStaticText` 标签。

## 良性专用测试窗口、纯文本通路与租约隔离

为在不触碰任何个人应用的前提下验证真实后台窗口控制，Stage 0 夹具编译并运行四个隔离的 Swift/AppKit `.app` 良性应用（`packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift`）。每轮测试启动目标夹具后将 `OctopusStage0FocusHolder` 置前，在驱动操作前后核验前台 PID，并通过夹具写入的独立 JSON 真值文件与纯文本 AX 树回读进行双重验证。

| 良性夹具（置于 `OctopusStage0FocusHolder` 后台） | `agent-desktop v1.2.0`（`mcp`） | `cua-driver v0.28.0`（`mcp --direct`） |
| --- | --- | --- |
| `OctopusStage0Controls`（原生 `NSButton`、复选框、`NSTextField` 与状态标签） | 快照 `2,316.4 ms`；点击 + 切换 + `set_value` + 应用 + `desktop_batch` 全部成功（`counter=2`、`archiveOn=true`、`appliedNote=Stage0-AD`）；`noFocusSteal: true` | 快照 `144.6 ms`（快 `16.0x`）；点击 + 复选框 + `set_value` + 应用 + `verify_state`（`status=satisfied`）全部成功（`counter=1`、`archiveOn=true`、`appliedNote=Stage0-Cua`）；`noFocusSteal: true` |
| `OctopusStage0Editor`（原生 `NSTextView` 文档编辑器与字数统计按钮） | 快照 `2,254.4 ms`；`set_value` + 点击成功（`words=4`，正文更新）；`noFocusSteal: true` | 快照 `137.9 ms`（快 `16.3x`）；`set_value` + 点击成功（`words=4`，正文更新）；`noFocusSteal: true` |
| `OctopusStage0WebView`（非持久化隔离 `WKWebView` 本地 HTML 表单） | 快照 `2,335.6 ms`；复选框与提交按钮点击成功，但 `desktop_set_value` 与 `desktop_type` 均失败（`ACTION_FAILED`，`note=""`）；`noFocusSteal: true` | 快照 `120.7 ms`（在 `AXWebArea` 就绪后快 `19.3x`）；后台 `type_text` + 复选框 + 提交全部成功（`count=1`、`flag=true`、`note="WebCua"`）；`noFocusSteal: true` |

同时基于真实 `cua-driver mcp --direct` 在 `OctopusStage0Controls` 上验证了 DSH MCP 桥接层的纯文本与多模态模型路由：

- **纯文本模型路由（`DeepSeek-V4-Pro`，`inputModalities: ['text']`），`include_screenshot: false`：** 仅返回完整 AX 树文本（`hasAxText: true`、`hasImageBlock: false`、`hasUnavailableDiagnostic: false`、`leakedBase64Png: false`）。
- **纯文本模型路由（`DeepSeek-V4-Pro`，`inputModalities: ['text']`），`include_screenshot: true`：** DSH `dsh-mcp-client` 输出 `[image unavailable: image/png; model "DeepSeek-V4-Pro" does not declare image input; raw image data remains available to programmatic callers]`，保留完整 AX 树文本，且未向模型可见内容泄漏原始 PNG base64（`hasImageBlock: false`、`leakedBase64Png: false`）。
- **图像能力模型路由（`DeepSeek-V4.1-Flash`，`inputModalities: ['text', 'image']`），`include_screenshot: true`：** DSH `dsh-mcp-client` 将捕获的 PNG 准入为持久 `image` 附件引用并与 AX 树文本一同返回，无内联 base64 泄漏（`hasImageBlock: true`、`leakedBase64Png: false`）。
- **跨后端 POSIX 租约与崩溃隔离：** 共享 `<temp>/agent-desktop.lock` 时，运行中的 `agent-desktop` 监督器以退出码 `2` 与 `desktop-operation: shared desktop lease is held` 拒绝 `cua-driver`；运行中的 `cua-driver` 监督器同样以退出码 `2` 拒绝 `agent-desktop`；对 `supervisor.ts` 发送 `SIGKILL` 后，存活的 `cua-driver` 通过继承的 fd 3 继续持有 `flock`（`cuaRetainsFd3AfterSupervisorSigkill: true`）；对 `cua-driver` 发送 `SIGKILL` 后宿主进程不受影响且锁正常释放（`releasedAfterCuaSigkill: true`）。

## Windows 进程遏制可行性与产物核查

由于当前宿主为 macOS `darwin-arm64`，未执行 Windows 实机运行验证，但已对锁定的 `win32-x64` 产物以及仓库既有 Win32 进程与打包机制完成静态审计：

- **产物可用性与 PE 结构：** `cua-driver-rs-0.28.0-windows-x86_64-binary.zip`（`29.01 MB`）包含由 `Cua AI, Inc.`（Microsoft Trusted Signing）Authenticode 签名的 PE32+ x86_64 可执行文件。`cua-driver.exe`（原始 `30.88 MB`、gz9 `11.24 MB`、LZMA-6 `7.29 MB`）为 `WINDOWS_CUI` 控制台子系统程序，仅导入 20 个 Windows 系统 DLL（无 `cua_driver_sdk.dll` 或 `.node` 导入）。同归档内的 `cua-driver-uia.exe`（原始 `21.16 MB`，`WINDOWS_CUI`）被上游 `EMBEDDING.md` 声明为默认关闭的守护进程内部保留边界，嵌入宿主不得拉起；Stage 3 仍需在真实 Windows 上确认单独 `cua-driver.exe mcp` 不触发或依赖该文件。
- **命名管道独占租约：** Node 24 的 `net.Server.listen('\\\\.\\pipe\\octopus-desktop-operation-<sha256(appDataDirectory)>')` 经由 libuv `uv_pipe_bind` 携带 `FILE_FLAG_FIRST_PIPE_INSTANCE` 创建首实例，并发监听会收到 `EADDRINUSE`（映射为 `DesktopLeaseBusyError` / `SHARED_DESKTOP_LEASE_HELD`）。
- **Win32 Job 进程树遏制（两种可行路径）：**
  - **复用现有 `packages/subprocess/win32-process`：** 已实现 `CreateJobObjectW`、仅配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`（`0x2000`，因未设置 `BREAKAWAY_OK` 或 `SILENT_BREAKAWAY_OK` 而默认禁止逃逸）、`CreateProcessW` 挂起创建（`CREATE_SUSPENDED`）、`AssignProcessToJobObject`、`ResumeThread`、`TerminateJobObject` 与 `isJobEmpty`（本机已通过 32 项跨平台单元测试）。但 `desktop-operation/lib/supervisor.js` 位于 `profile-plugins/`（不在 `resources/harness/node_modules` 下），`win32-process` 依赖 Koffi 原生预编译模块，出于 `sandbox-windows-acl` 受限令牌限制未传入 `CREATE_NO_WINDOW`（而 `desktop-operation` 使用普通用户令牌，必须防止 `WINDOWS_CUI` 的 `cua-driver.exe` 闪窗或分配控制台），且在 `AssignProcessToJobObject` 失败调用 `TerminateProcess` 后未做 `WaitForSingleObject` 回收。
  - **推荐的 Stage 1/3 方案——专用 Rust Win32 监督启动器：** `.github/workflows/desktop-windows.yml` 已在 `windows-2025` 上维护 Rust 编译环境构建 `octopus_DSH.exe`。随 Windows 安装包暂存一个极小的静态 Rust 启动器，由其创建匿名 `KILL_ON_JOB_CLOSE` 作业（禁止逃逸），以 `CREATE_SUSPENDED | CREATE_NO_WINDOW` 与继承管道 stdio 拉起 `cua-driver.exe`，挂接作业失败时立即终止并 `WaitForSingleObject` 回收挂起子进程，成功后再恢复线程——既避免向 `profile-plugins/` 打包 Koffi，又确保零控制台闪窗。
- **强杀退出的管道与作业时序说明：** 正常停止时，Windows 监督器必须先调用 `TerminateJobObject` 并轮询 `QueryInformationJobObject` 直至 `ActiveProcesses === 0`，再关闭命名管道租约。若监督器被 `TerminateProcess` 强杀，Windows 内核会并发关闭作业句柄（向整个进程树发起终止）与命名管道句柄；Stage 3 必须在已安装的 Windows 上实测子进程与孙进程在下一个 Agent 执行输入前全部退出。

## 可重复验证夹具与命令

Stage 0 在 `packages/experimental/desktop-operation/` 下新增可复用、对默认测试无副作用的验证代码，未改动 `src/`、`package.json`、`pnpm-lock.yaml` 或任何产品默认配置：

- [artifact-inspector.ts](../../packages/experimental/desktop-operation/tests/stage0/artifact-inspector.ts)：纯 TypeScript PE32+ 解析器、AGPL/`cua-perception`/MPL-2.0 扫描器、15 MB 体积预算评估器、延迟统计与 MCP 目录指标汇总。
- [benign-fixture.swift](../../packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift)：四模式隔离 Swift/AppKit/WebKit 良性窗口夹具（`focus-holder`、`native-controls`、`native-editor`、`webview-form`）。
- [stage0-harness.ts](../../packages/experimental/desktop-operation/tests/stage0/stage0-harness.ts) 与 [stage0-benchmark.ts](../../packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts)：共享真实独立进程 MCP 对比夹具与 JSON CLI 入口。
- [stage0-inspector.spec.ts](../../packages/experimental/desktop-operation/tests/stage0-inspector.spec.ts)：无密钥、跨平台的 Vitest 单元测试，纳入常规 `pnpm run test`。
- [stage0-cua-qualification.qual.ts](../../packages/experimental/desktop-operation/tests/stage0-cua-qualification.qual.ts) 与 [vitest.qual.config.ts](../../packages/experimental/desktop-operation/vitest.qual.config.ts)：按需执行的真实驱动 Vitest 资质套件，通过环境变量显式指定二进制绝对路径。

```sh
pnpm exec vitest run packages/experimental/desktop-operation/tests/stage0-inspector.spec.ts

DSH_COMPUTER_USE_MCP_EXECUTABLE=/abs/path/to/cua-driver \
DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]' \
pnpm run test:e2e packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts

DSH_STAGE0_AGENT_DESKTOP_DIR=/abs/path/to/agent-desktop-dir \
DSH_STAGE0_CUA_DRIVER_BIN=/abs/path/to/cua-driver \
DSH_STAGE0_CUA_WIN64_DIR=/abs/path/to/cua-win64-dir \
pnpm exec vitest run --config packages/experimental/desktop-operation/vitest.qual.config.ts

node --import tsx/esm packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts \
  --agent-desktop-dir /abs/path/to/agent-desktop-dir \
  --cua-driver-bin /abs/path/to/cua-driver \
  --cua-win64-dir /abs/path/to/cua-win64-dir \
  --runs 5 --out /tmp/stage0-report.json
```

## 未验证目标与精确阻塞项

| 目标 / 门禁 | 状态 | 精确阻塞项 |
| --- | --- | --- |
| Windows `win32-x64` 运行时（`cua-driver.exe mcp`、`installed-driver.e2e.ts`、辅助进程派生、命名管道租约竞争、强杀监督器回收子孙进程、Explorer/Edge/WPS/Notepad 与 UIPI 拒绝） | **未验证** | 执行宿主为 macOS `darwin-arm64`（Darwin 25.5.0），本地无 Windows `win32-x64` 运行环境。归属 Stage 3 与 `desktop-windows.yml`。 |
| macOS `darwin-x64` 运行时 | **未验证** | 执行宿主为 Apple Silicon `darwin-arm64`，本地无 Intel Mac（`x86_64`）宿主。 |
| 生产/个人五类桌面应用矩阵（Finder、Chrome、Excel/WPS、飞书/微信、TextEdit） | **未验证** | Stage 0 安全约束禁止操作个人应用、用户配置或发送真实消息，需在独立干净实验虚拟机与测试账号下验证。 |
| `DeepSeek-V4.1-Flash`（图像）与 `DeepSeek-V4-Pro`（纯文本）真实 API 模型端到端任务成功率 | **未验证** | 当前环境未配置 `DEEPSEEK_API_KEY`。本地已完成无密钥 DSH MCP 桥接层模态准入（`text` vs `text+image`）与纯文本 AX 任务闭环验证。 |
| macOS Developer ID 重签、`xcrun notarytool` 公证、`spctl` 校验与 DMG 覆盖安装升级 | **未验证** | Stage 0 禁止构建发布安装包或覆盖安装用户端应用，归属 Stage 2。 |
