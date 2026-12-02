# Octopus desktop-operation Cua Driver Stage 0 预研与资质验证报告

[English](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.md) | 中文

## 范围与宿主环境

本报告记录可重复执行的 Stage 0 基准对比与资质验证证据，通过真实独立进程 stdio MCP 对比当前 `desktop-operation` 后端（`agent-desktop v1.2.0`）与版本锁定的独立 `cua-driver`（`trycua/cua` 标签 `cua-driver-rs-v0.28.0`）。本项工作执行 [Cua Driver 集成计划](2026-12-01-octopus-desktop-operation-cua-driver.zh.md) 的 Stage 0 macOS `darwin-arm64` 子集以及 [本地与云端升级计划](2026-12-01-octopus-local-cloud-upgrade.zh.md) 第 5 节，未修改 `apps/desktop`、`packages/bundle/desktop-app`、默认 `standard` 助手或 `packages/experimental/desktop-operation/src/` 的产品默认行为。

**Stage 0 总体门禁状态：** `darwin-arm64` 良性夹具子集已通过，Windows `win32-x64` 实机执行及后续 Stage 0 与试点门禁仍处于待验收状态（详见文末未验证目标表）。全部实机执行均在 `darwin-arm64`（macOS Darwin 25.5.0、Apple Silicon、Node `v24.14.0`、Swift 6.3.3）上完成，使用隔离临时状态目录、禁用驱动遥测与更新检查，并仅操作专用良性 Swift 夹具应用（`OctopusStage0Controls`、`OctopusStage0Editor`、`OctopusStage0WebView` 与 `OctopusStage0FocusHolder`）。全程未触碰个人应用、用户配置、系统 TCC 权限、已安装用户端应用或真实即时通讯通道。

## Stage 0 决策与暂定状态

Stage 0 实测证据支持在 macOS 上基于方案 A 推进可逆的 Stage 1 适配器开发，同时保持发布默认行为不变（仅在 `darwin-arm64` 默认 `'agent-desktop'`、`win32-x64` 保持禁用、`standard` 不变），安装包交付模式保持暂定直至实测真实构建的 DMG/EXE 增量，Windows 放行以原生 `win32-x64` 原型与运行时遏制实证为前置门禁。

| 决策项 | 当前状态 | 依据、分平台依赖与回退触发条件 |
| --- | --- | --- |
| 运行时候选方案 | **`darwin-arm64` 选定方案 A（用于可逆 macOS 适配器开发）；`win32-x64` 暂定方案 A**（独立 `cua-driver` CLI：macOS 用 `mcp --direct`，Windows 用 `mcp`） | 在 `darwin-arm64` 上，仅提取独立 CLI 可避开 MPL-2.0 的 `cua_driver_node_runtime.node`，通过 `codesign --verify --deep --strict`（`Cua AI, Inc.`），仅链接 Apple 系统框架与 `/usr/lib/swift`，并已通过 `installed-driver.e2e.ts` 与 DSH 受监督 stdio MCP 验证；可逆的 Stage 1 macOS 适配器工作可先行推进，发布默认后端保持 `'agent-desktop'` 直至 Stage 2 与 Stage 3 全部通过（Stage 4 切换）。方案 B（`@trycua/cua-driver@0.28.0`）引入 MPL-2.0 的 `cua_driver_node_runtime.node`，其 macOS Mach-O 无法通过 `codesign --verify`，且压缩包达 `18.21 MB` 超出 15 MB 阈值。在 `win32-x64` 上方案 A 保持**暂定**，Windows 放行前须先完成原生 `win32-x64` 挂起拉起/作业对象原型与强杀遏制实证、`cua-driver.exe mcp` 实机与辅助进程检查及 `WinVerifyTrust` 校验。 |
| 交付模式（15 MB 压缩增量阈值） | **基于单文件压缩估算值暂定单架构离线内嵌 CLI；未达标时回退首次按需准备** | 上游原始复合归档（macOS `43.49 MB`、Windows `29.01 MB`）与未瘦身的 macOS 通用二进制（独立 UDZO 估算 `27.60 MB`）均超过 15 MB。仅提取单架构可执行文件后的独立压缩**估算值**均低于 15 MB：macOS 经 `lipo -thin arm64` 瘦身后的独立 UDZO DMG 估算为 `12.46 MB`（`11.88 MiB`），Windows 单独 `cua-driver.exe` 为 `11.24 MB`（`10.72 MiB`）gzip-9 / `7.29 MB`（`6.95 MiB`）LZMA-6 估算。安装包交付模式在 Stage 2 实产 DMG 与 Stage 3 实产 Windows NSIS EXE 真实增量实测前保持暂定；若实产安装包增量超过 15 MB、macOS 公证拒绝瘦身 `arm64`，或 Stage 3 证实 Windows 依赖 `cua-driver-uia.exe`（原始 `21.16 MB`），则立即切换为参照 [browser-operation](../../packages/experimental/browser-operation/README.zh.md) 的按需首次准备模式。 |

## 上游产物、强制摘要校验、签名与筛查边界

全部六个锁定的上游归档均与上游 SHA-256 清单逐字节一致。在执行任何传入的二进制文件之前，`stage0-harness.ts` 中的 `verifyStage0InputFiles` 会对每个解包后的可执行文件与辅助程序（含确定性 `lipo -thin arm64` / `x86_64` Mach-O 切片及可选 Windows `cua-driver.exe` / `cua-driver-uia.exe`）强制核对精确字节长度与 SHA-256 摘要，在派生任何进程前直接拒绝被篡改或不匹配的输入。

| 产物 / 解包二进制 | 平台 / 变体 | 未压缩字节数 | 压缩字节数（按说明含估算值） | 强制校验的解包 SHA-256 / 上游签名说明 | 筛查与合规状态 |
| --- | --- | --- | --- | --- | --- |
| `agent-desktop`（`v1.2.0`） | `darwin-arm64` | `3,824,448`（`3.65 MiB`） | 含 helper 归档：`2,230,641`（`.tar.gz`） | `dec75e0bba0d1f9b589bdb88188770ad1a199cde9e02cf0a5b94175491f738e9`；链接器 ad-hoc 签名 | 上游声明 Apache-2.0；与 `PIN.json` 一致 |
| `agent-desktop-macos-helper`（`v1.2.0`） | `darwin-arm64` | `529,616`（`0.51 MiB`） | 包含于 `2,230,641` 归档内 | `4a795a40ba7fc93b726b0834342f0225779c30d83e28f1f219db479860c38a78`；链接器 ad-hoc 签名 | 上游声明 Apache-2.0；与 `PIN.json` 一致 |
| `cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz`（复合归档，5 文件） | `darwin` 通用 | `124,082,338`（`118.33 MiB`） | `43,487,545`（`41.47 MiB`，`.tar.gz`） | 归档 `aaaa29538fe7b1f103afb4eddeefe2dc137690f91f8074e333cfe0e76b49918d`；混合签名 | 含 MPL-2.0 `cua_driver_node_runtime.node`；禁止整包解包入包 |
| 独立 `cua-driver` 通用二进制（`x86_64` + `arm64`） | `darwin-universal` | `65,520,416`（`62.49 MiB`） | `24,049,530` gz9 / 独立 UDZO 估算 `27,601,087` | `e0d802a126a8fc90af74ef9cccd7dde5ba82feea26c3a2ad8c492ad1f444bb1e`；`Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`、硬化运行时（`0x10000`） | 上游声明 MIT；超出 15 MB 阈值 |
| 独立 `cua-driver` 单架构瘦身（`lipo -thin arm64`） | `darwin-arm64-thin` | `31,621,920`（`30.16 MiB`） | `11,593,462` gz9 / 独立 UDZO 估算 `12,456,765`（`11.88 MiB`） | `a29bfdcda708a28bdb0f844d9d360f3de0f5d0171eac29f2d3e82b45df08808a`；瘦身后及 ad-hoc 硬化重签后 `codesign --verify --deep --strict` 均通过 | 上游声明 MIT；独立估算 ≤ 15 MB；公证未验证 |
| 独立 `cua-driver` 单架构瘦身（`lipo -thin x86_64`） | `darwin-x86_64-thin` | `33,867,856`（`32.30 MiB`） | `12,224,297`（`11.66 MiB`，gz9 估算） | `fbb88f2f703aca9c884b769e23416be303e90ebad7d3ab394234ed6a0e0b8363`；保留 Developer ID 切片 | 可选 Intel 目标；运行未验证 |
| `cua-driver-rs-0.28.0-windows-x86_64-binary.zip`（复合归档，6 文件） | `win32-x64` | `79,979,974`（`76.27 MiB`） | `29,006,005`（`27.66 MiB`，`.zip`） | 归档 `9db2096df8d80da4e73ffb797947dcdfab2a362faddd9d1b77682c77aace5aa9`；5 个 PE 均存在安全目录 | 含 MPL-2.0 `cua_driver_node_runtime.node` 与 `cua-driver-uia.exe` |
| 仅独立 `cua-driver.exe` | `win32-x64` | `30,883,144`（`29.45 MiB`） | `11,235,643` gz9 / `7,285,116`（`6.95 MiB`）LZMA-6 估算 | `b67f6bf2f6066000c8efb809a49df34f88e51ac3bdf77e454c4da5fcc431fc22`；PE32+ `WINDOWS_CUI`、`15,688 B` 安全目录（仅 `Cua AI, Inc.` 元数据） | 独立估算 ≤ 15 MB；仅导入 20 个系统 DLL；`WinVerifyTrust` 未验证 |
| 同目录 `cua-driver-uia.exe` | `win32-x64` | `21,161,296`（`20.18 MiB`） | 与 CLI 合计：`17,919,442` gz9 / `12,051,120` LZMA-6 估算 | `066c0ef4af907c183cb3a38d053b6648ea178b3a847e0e52557dca01ea529ee4`；PE32+ `WINDOWS_CUI`、`15,696 B` 安全目录元数据 | 上游 `EMBEDDING.md` 标记为保留且默认关闭；Windows 运行未验证 |
| 方案 B：`trycua-cua-driver-darwin-arm64-0.28.0.tgz` | `darwin-arm64` | `53,207,999`（`50.74 MiB`） | `18,211,746`（`17.37 MiB`，`.tgz`） | `cua_driver_node_runtime.node` 未通过 `codesign --verify`（`not signed at all`）且带 `/var/folders/...` 路径 | `MIT AND MPL-2.0`；超过 15 MB；macOS 淘汰 |
| 方案 B：`trycua-cua-driver-win32-x64-msvc-0.28.0.tgz` | `win32-x64` | `25,895,057`（`24.69 MiB`） | `9,203,498`（`8.78 MiB`，`.tgz`） | 存在 PE 安全目录元数据 | `MIT AND MPL-2.0`；需 Node 包装与 MPL 声明；淘汰 |

**静态许可证筛查与 PE 检查的局限：** 目录文件名与二进制字符串扫描仅用于筛查已知禁止组件（`cua-perception`、OmniParser、`cua_driver_node_runtime.node` 及显式 GPL/AGPL 标记），**不能**证明静态链接 Rust 或 C 依赖树中全部传递依赖的许可证合规性，也不能替代 Stage 2/3 正式分发前的完整 SBOM/许可证审计。同理，静态解析 PE 安全目录（`hasAuthenticodeTable`、`authenticodeTableBytes` 及 PKCS#7 证书主体元数据）仅能确认磁盘镜像包含非空嵌入证书结构，**不能**执行密码学 Authenticode 哈希验签、吊销检查或 Windows 操作系统信任链校验（`WinVerifyTrust` / `Get-AuthenticodeSignature`），这些检查在 Windows 实机运行前仍属未验证项。在 macOS 上，`otool -L` 证实 `cua-driver` 仅链接 Apple 系统框架、`/usr/lib/*` 以及以 `/usr/lib/swift` 为首条 `LC_RPATH` 的 `@rpath/libswift_Concurrency.dylib`。

## 真实独立进程 MCP 对比

两个驱动均通过 `@deepseek-ai/dsh-mcp-client` 完成直连以及经由 `packages/experimental/desktop-operation/src/supervisor.ts`（`flock` + fd 3 继承）的完整生命周期实测（`initialize` + `tools/list` + 关闭，各采样 5 次）。锁定的 `cua-driver`（通用二进制与 `lipo -thin arm64` 瘦身版）均在 `DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]'` 下通过既有 `packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts`，且两者均通过 `stage0-cua-qualification.qual.ts`。

| 指标 | `agent-desktop v1.2.0`（`mcp`） | `cua-driver v0.28.0`（`mcp --direct`） | Stage 1 工程影响 |
| --- | --- | --- | --- |
| 发现的 MCP 工具数 | `67` | `56`（原生 SDK 为 `55` + `check_for_update`） | 工具数略少，但暴露了非桌面工具（`9` 个浏览器工具、`install_ffmpeg`、`check_for_update`） |
| 工具 Schema JSON 体积（按字符/4 估算 Token） | `40,306 B`（约 `10,077` tokens） | `98,366 B`（约 `24,533` tokens，为基线 `2.44x`） | 选中 `desktop-operation` 时每轮上下文开销显著增加，必须继续保持严格按需启用 |
| `systemPrompt` 中的 MCP 服务器说明 | `909 B`（约 `228` tokens） | `1,639 B`（约 `410` tokens） | 相对 Schema 占比较小，且跨轮次稳定以保持 KV 缓存命中 |
| 最长公开工具名（`mcp__<server>__<tool>`） | `53` 字符（`mcp__agent-desktop__desktop_dismiss_all_notifications`） | `41` 字符（`mcp__cua-driver__set_agent_cursor_enabled`） | 均低于 DeepSeek 64 字符上限，无截断风险 |
| 直连冷启动（`initialize` + `tools/list`，5 次） | 最小 `42.5 ms`、中位 `46.9 ms`、最大 `123.6 ms` | 最小 `112.1 ms`、中位 `138.8 ms`、最大 `146.7 ms` | 双后端 stdio 启动均较快 |
| 受监督冷启动（Node + `tsx/esm` + `flock`，5 次） | 最小 `214.7 ms`、中位 `225.8 ms`、最大 `270.8 ms` | 最小 `243.3 ms`、中位 `261.7 ms`、最大 `281.3 ms` | 编译后的 `supervisor.js` 去除 `tsx/esm` 启动开销；远低于 `5,000 ms` 的 `statusTimeoutMs` |
| 受租约启动权限探测（仅 `prompt: false`） | `agent-desktop status` CLI 子命令 | 经监督器调用 `check_permissions({ prompt: false })`：`26.9 ms`、`ok: true`、`leasedThroughSupervisor: true`、`attribution: "host"`、`direct_runtime: true`、`driverChildPids: []`、`probeHoldsLease: true`、并发竞争退出码 `2` 且含 `SHARED_DESKTOP_LEASE_HELD`、`noSecondDriverDuringContention: true`、`frontmostPidUnchanged: true`、`leaseReleasedAfterProbe: true`、`tccGrantState: "both-granted"`、`ungrantedTccBehaviorVerified: false` | 在独占租约下满足 `statusTimeoutMs`；**TCC 局限：** 本机已具备双项授权，且仅靠前台 PID 轮询无法在已授权、部分拒绝或完全拒绝宿主上独立证明系统未弹出 TCC 提示（缺少直接系统弹窗证据时 `ungrantedTccBehaviorVerified` 恒为 `false`） |
| `run_steps` 批量执行稳定性（Stage 0 原定指标） | `desktop_batch`（实测可用） | **在锁定版本 `0.28.0` 上不支持且不可测量**：56 工具 MCP 目录与 55 工具原生 SDK 均缺失 `run_steps`（仅有录制目录回放 `replay_trajectory`） | Stage 1 技能禁止引导模型在 `0.28.0` 上调用 `run_steps`；顺序 `element_token` 步骤加 `verify_state` 已在良性夹具上单独实测，内联批处理保持未测量/不支持 |

Stage 0 发现四项必须在 Stage 1 监督器与 `cua-driver` 技能中显式处理的运行细节：

- **默认遥测与 GitHub 更新检查：** 未设置环境变量时，`cua-driver` 默认启用遥测（并可能派生遥测子进程），且启动时联网查询 GitHub Releases 检查更新（额外增加约 `800 ms` 延迟并输出 stderr 提示）。Stage 1 监督器必须注入 `CUA_DRIVER_RS_TELEMETRY_ENABLED=0`、`CUA_TELEMETRY_ENABLED=0`、`CUA_DRIVER_RS_UPDATE_CHECK=0`、`CUA_DRIVER_RS_HOME=<appData>/cua-driver` 与 `CUA_DRIVER_TELEMETRY_HOME=<appData>/cua-driver/telemetry`。
- **`0.28.0` 目录中的策略敏感工具：** MCP 目录默认暴露 `install_ffmpeg`（与 Octopus 不内嵌/不自动安装 GPL FFmpeg 的约束冲突）、`check_for_update` 以及 9 个 `browser_*` 工具。Stage 1 必须在 `cua-driver` 技能中明确禁止调用 `install_ffmpeg`、`check_for_update` 与个人浏览器配置挂载（并评估 `--capability-manifest` 在直连模式下的可行性）。
- **`--direct` 与 `--direct --embedded` 标志差异：** 仅传入 `["mcp", "--direct"]` 时 `source.attribution` 为 `"host"`、`source.direct_runtime` 为 `true` 且无子进程；同时叠加 `--embedded` 会使 `source.direct_runtime` 元数据变为 `false`。Stage 1 在 macOS 应固定使用 `["mcp", "--direct"]`。
- **窗口筛选与 `verify_state` 索引范围：** 在 macOS 上，`list_windows({ pid })` 会将离屏空标题 CGWindow 排在可见主窗口之前，必须结合 `on_screen_only: true` 与标题匹配；`verify_state` 仅匹配已建立索引的可交互控件（如 `AXTextField`），不匹配未编号的 `AXStaticText` 标签。

## 良性专用测试窗口、纯文本通路与租约隔离

为在不触碰任何个人应用的前提下验证真实后台窗口控制，Stage 0 夹具编译并运行四个隔离的 Swift/AppKit `.app` 良性应用（`packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift`）。每轮测试启动目标夹具后将 `OctopusStage0FocusHolder` 置前，在驱动操作前后核验前台 PID，并通过夹具写入的独立 JSON 真值文件与纯文本 AX 树回读进行双重验证。

| 良性夹具（置于 `OctopusStage0FocusHolder` 后台） | `agent-desktop v1.2.0`（`mcp`） | `cua-driver v0.28.0`（`mcp --direct`） |
| --- | --- | --- |
| `OctopusStage0Controls`（原生 `NSButton`、复选框、`NSTextField` 与状态标签） | 快照 `2,297.7 ms`；点击 + 切换 + `set_value` + 应用 + `desktop_batch` 全部成功（`counter=2`、`archiveOn=true`、`appliedNote=Stage0-AD`）；`noFocusSteal: true` | 快照 `134.6 ms`（快 `17.1x`）；点击 + 复选框 + `set_value` + 应用 + `verify_state`（`status=satisfied`）全部成功（`counter=1`、`archiveOn=true`、`appliedNote=Stage0-Cua`）；`noFocusSteal: true` |
| `OctopusStage0Editor`（原生 `NSTextView` 文档编辑器与字数统计按钮） | 快照 `2,245.5 ms`；`set_value` + 点击成功（`words=4`，正文更新）；`noFocusSteal: true` | 快照 `119.1 ms`（快 `18.9x`）；`set_value` + 点击成功（`words=4`，正文更新）；`noFocusSteal: true` |
| `OctopusStage0WebView`（非持久化隔离 `WKWebView` 本地 HTML 表单） | 快照 `2,326.9 ms`；复选框与提交按钮点击成功，但 `desktop_type` 失败（`typeOk: false`，`note=""`）；`noFocusSteal: true` | 快照 `101.1 ms`（在 `AXWebArea` 就绪后快 `23.0x`）；后台 `type_text` + 复选框 + 提交全部成功（`count=1`、`flag=true`、`note="WebCua"`）；`noFocusSteal: true` |

同时基于真实 `cua-driver mcp --direct` 在 `OctopusStage0Controls` 上验证了 DSH MCP 桥接层的纯文本与多模态模型路由及租约隔离：

- **纯文本模型路由（`DeepSeek-V4-Pro`，`inputModalities: ['text']`），`include_screenshot: false`：** 仅返回完整 AX 树文本（`hasAxText: true`、`hasImageBlock: false`、`hasUnavailableDiagnostic: false`、`leakedBase64Png: false`）。
- **纯文本模型路由（`DeepSeek-V4-Pro`，`inputModalities: ['text']`），`include_screenshot: true`：** DSH `dsh-mcp-client` 输出 `[image unavailable: image/png; model "DeepSeek-V4-Pro" does not declare image input; raw image data remains available to programmatic callers]`，保留完整 AX 树文本，且未向模型可见内容泄漏原始 PNG base64（`hasImageBlock: false`、`leakedBase64Png: false`）。
- **图像能力模型路由（`DeepSeek-V4.1-Flash`，`inputModalities: ['text', 'image']`），`include_screenshot: true`：** DSH `dsh-mcp-client` 将捕获的 PNG 准入为持久 `image` 附件引用并与 AX 树文本一同返回，无内联 base64 泄漏（`hasImageBlock: true`、`leakedBase64Png: false`）。
- **跨后端 POSIX 租约与崩溃隔离：** 共享 `<temp>/agent-desktop.lock` 时，运行中的 `agent-desktop` 监督器以退出码 `2` 与 `desktop-operation: shared desktop lease is held` 拒绝 `cua-driver`；运行中的 `cua-driver` 监督器同样以退出码 `2` 拒绝 `agent-desktop`；对 `supervisor.ts` 发送 `SIGKILL` 后，存活的 `cua-driver` 通过继承的 fd 3 继续持有 `flock`（`cuaRetainsFd3AfterSupervisorSigkill: true`）；对 `cua-driver` 发送 `SIGKILL` 后宿主进程不受影响且锁正常释放（`releasedAfterCuaSigkill: true`）。

## Windows 进程遏制可行性与产物核查

**状态：真实 Windows 挂起拉起/作业对象原型与强杀遏制在 Stage 0 中未执行（仅有静态可行性证据）。** 由于当前宿主为 macOS `darwin-arm64`，Windows 挂起拉起/作业对象启动器原型与 Windows 运行时均未编译运行；方案 A 在 `win32-x64` 上保持暂定，且 `win32-x64` 在发布默认配置中保持禁用。**下一门禁：** 在 Stage 1/3 放行 Windows 支持前，于原生 `win32-x64` 主机编译并运行挂起拉起/作业对象原型与强杀子孙进程回收测试，同时完成真实 `cua-driver.exe mcp` 运行时与 `WinVerifyTrust` 校验，随后在 Stage 3 于已安装 EXE 上复测强杀回收。本机采集的静态可行性证据如下：

- **产物可用性与 PE 元数据：** `cua-driver-rs-0.28.0-windows-x86_64-binary.zip`（`29.01 MB`）包含带非空 Authenticode 安全目录表的 PE32+ x86_64 可执行文件（含 `Cua AI, Inc.` 元数据；密码学 `WinVerifyTrust` 信任链校验待 Windows 实机验证）。`cua-driver.exe`（原始 `30.88 MB`、gz9 估算 `11.24 MB`、LZMA-6 估算 `7.29 MB`）为 `WINDOWS_CUI` 控制台子系统程序，仅导入 20 个 Windows 系统 DLL（无 `cua_driver_sdk.dll` 或 `.node` 导入）。同归档内的 `cua-driver-uia.exe`（原始 `21.16 MB`，`WINDOWS_CUI`）被上游 `EMBEDDING.md` 声明为默认关闭的守护进程内部保留组件，嵌入宿主不得拉起；Stage 3 仍需在真实 Windows 上确认单独 `cua-driver.exe mcp` 不触发或依赖该文件。
- **命名管道独占租约：** Node 24 的 `net.Server.listen('\\\\.\\pipe\\octopus-desktop-operation-<sha256(appDataDirectory)>')` 经由 libuv `uv_pipe_bind` 携带 `FILE_FLAG_FIRST_PIPE_INSTANCE` 创建首实例，并发监听会收到 `EADDRINUSE`（映射为 `DesktopLeaseBusyError` / `SHARED_DESKTOP_LEASE_HELD`）。
- **Win32 Job 进程树遏制（两种可行路径）：**
  - **复用现有 `packages/subprocess/win32-process`：** 已实现 `CreateJobObjectW`、仅配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`（`0x2000`，因未设置 `BREAKAWAY_OK` 或 `SILENT_BREAKAWAY_OK` 而默认禁止逃逸）、`CreateProcessW` 挂起创建（`CREATE_SUSPENDED`）、`AssignProcessToJobObject`、`ResumeThread`、`TerminateJobObject` 与 `isJobEmpty`（本机已通过 32 项跨平台单元测试）。但 `desktop-operation/lib/supervisor.js` 位于 `profile-plugins/`（不在 `resources/harness/node_modules` 下），`win32-process` 依赖 Koffi 原生预编译模块，出于 `sandbox-windows-acl` 受限令牌限制未传入 `CREATE_NO_WINDOW`（而 `desktop-operation` 使用普通用户令牌，必须防止 `WINDOWS_CUI` 的 `cua-driver.exe` 闪窗），且在 `AssignProcessToJobObject` 失败调用 `TerminateProcess` 后未做 `WaitForSingleObject` 回收。
  - **推荐的 Stage 1/3 方案——专用 Rust Win32 监督启动器：** `.github/workflows/desktop-windows.yml` 已在 `windows-2025` 上维护 Rust 编译环境构建 `octopus_DSH.exe`。随 Windows 安装包暂存一个极小的静态 Rust 启动器，由其创建匿名 `KILL_ON_JOB_CLOSE` 作业（禁止逃逸），以 `CREATE_SUSPENDED | CREATE_NO_WINDOW` 与继承管道 stdio 拉起 `cua-driver.exe`，挂接作业失败时立即终止并 `WaitForSingleObject` 回收挂起子进程，成功后再恢复线程——既避免向 `profile-plugins/` 打包 Koffi，又防止控制台闪窗。
- **强杀退出的管道与作业时序说明：** 正常停止时，Windows 监督器必须先调用 `TerminateJobObject` 并轮询 `QueryInformationJobObject` 直至 `ActiveProcesses === 0`，再关闭命名管道租约。若监督器被 `TerminateProcess` 强杀，Windows 内核会并发关闭作业句柄（向整个进程树发起终止）与命名管道句柄；Stage 3 必须在已安装的 Windows 上实测子进程与孙进程在下一个 Agent 执行输入前全部退出。

## 可重复验证夹具与命令

Stage 0 在 `packages/experimental/desktop-operation/` 下新增可复用、对默认测试无副作用的验证代码，未改动 `src/`、`package.json`、`pnpm-lock.yaml` 或任何产品默认配置：

- [artifact-inspector.ts](../../packages/experimental/desktop-operation/tests/stage0/artifact-inspector.ts)：固定归档与解包可执行文件/辅助程序/瘦身切片 SHA-256 校验器、PE32+ 解析器、已知禁止组件扫描器、15 MB 体积预算评估器、延迟统计、MCP 目录指标汇总，以及失察即失败的受租约权限探测校验器。
- [benign-fixture.swift](../../packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift)：四模式隔离 Swift/AppKit/WebKit 良性窗口夹具（`focus-holder`、`native-controls`、`native-editor`、`webview-form`）。
- [stage0-harness.ts](../../packages/experimental/desktop-operation/tests/stage0/stage0-harness.ts) 与 [stage0-benchmark.ts](../../packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts)：共享真实独立进程 MCP 对比夹具（执行前先运行 `verifyStage0InputFiles` 强校验摘要，仅经受租约监督器以 `prompt: false` 探测权限）与 JSON CLI 入口。
- [stage0-inspector.spec.ts](../../packages/experimental/desktop-operation/tests/stage0-inspector.spec.ts)：无密钥、跨平台的 Vitest 单元测试（8 项测试，覆盖执行前错误摘要拒绝与失察即失败的权限探测校验），纳入常规 `pnpm run test`。
- [stage0-cua-qualification.qual.ts](../../packages/experimental/desktop-operation/tests/stage0-cua-qualification.qual.ts) 与 [vitest.qual.config.ts](../../packages/experimental/desktop-operation/vitest.qual.config.ts)：按需执行的真实驱动 Vitest 资质套件（2 项测试：通用与 `darwin-arm64-thin` 端到端对比 + 篡改二进制执行前拒绝反例），通过环境变量显式指定二进制绝对路径。

```sh
pnpm exec vitest run packages/experimental/desktop-operation/tests/stage0-inspector.spec.ts

DSH_COMPUTER_USE_MCP_EXECUTABLE=<repo>/.cache/cua-stage0/extracted/cua-driver-0.28.0-darwin/cua-driver \
DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]' \
pnpm run test:e2e packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts

DSH_STAGE0_AGENT_DESKTOP_DIR=<repo>/.cache/cua-stage0/extracted/agent-desktop-v1.2.0 \
DSH_STAGE0_CUA_DRIVER_BIN=<repo>/.cache/cua-stage0/extracted/cua-driver-0.28.0-darwin/cua-driver \
DSH_STAGE0_CUA_WIN64_DIR=<repo>/.cache/cua-stage0/extracted/cua-driver-0.28.0-win64 \
pnpm exec vitest run --config packages/experimental/desktop-operation/vitest.qual.config.ts

node --import tsx/esm packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts \
  --agent-desktop-dir <repo>/.cache/cua-stage0/extracted/agent-desktop-v1.2.0 \
  --cua-driver-bin <repo>/.cache/cua-stage0/extracted/cua-driver-0.28.0-darwin/cua-driver \
  --cua-win64-dir <repo>/.cache/cua-stage0/extracted/cua-driver-0.28.0-win64 \
  --runs 5 --out <repo>/.cache/cua-stage0/stage0-benchmark-report.json
```

## 未验证目标与精确阻塞项

| 目标 / 门禁 | 状态 | 精确阻塞项与下一门禁 |
| --- | --- | --- |
| 真实 Windows 挂起拉起 / 作业对象遏制原型与强杀回收 | **未执行 / 未验证** | 执行宿主为 macOS `darwin-arm64`，Stage 0 仅取得静态可行性证据（`packages/subprocess/win32-process` 32 项无密钥单元测试、PE `WINDOWS_CUI` 解析、libuv 命名管道设计核查）。**下一门禁：** 在放行 Windows 前于原生 `win32-x64` 运行环境编译并实测挂起拉起/作业对象启动器原型及强杀子孙进程退出（Stage 1 Windows 测试），再于 Stage 3 已安装 EXE 上复测。 |
| Windows `win32-x64` 运行时（`cua-driver.exe mcp`、`installed-driver.e2e.ts`、辅助进程派生、命名管道租约竞争、Explorer/Edge/WPS/Notepad 与 UIPI 拒绝） | **未验证** | 执行宿主为 macOS `darwin-arm64`（Darwin 25.5.0），本地无 Windows `win32-x64` 运行环境。方案 A 在 Windows 保持暂定，且 `win32-x64` 在发布默认配置中保持禁用，直至原生 Windows 实证与 Stage 3 / `desktop-windows.yml` 通过。 |
| Windows Authenticode 密码学与信任链校验（`WinVerifyTrust` / `Get-AuthenticodeSignature`） | **未验证** | macOS 宿主仅能静态解析 PE 安全目录元数据；密码学验签、时间戳/吊销检查与 Windows 信任链校验须在 Stage 3 放行前于 Windows 主机执行。 |
| 完整第三方传递依赖 / SBOM 许可证审计 | **未验证** | Stage 0 仅对已知禁止组件（`cua-perception`、OmniParser、MPL-2.0 运行时、显式 GPL/AGPL 标记）执行文件名与字符串筛查并记录上游 MIT 声明；完整静态链接 Rust/C 依赖许可证核查须在 Stage 2/3 分发前结合上游 SBOM/声明完成。 |
| 未授权 / 拒绝态 macOS TCC 静默与无副作用表现（`check_permissions({ prompt: false })`） | **未验证** | Stage 0 的 macOS 宿主已持有辅助功能（`true`）与屏幕录制（`true`）双项授权（`tccGrantState: "both-granted"`），且本测试框架无法仅凭前台 PID 轮询在已授权、部分拒绝或完全拒绝宿主上独立证明系统未弹出 TCC 提示（`ungrantedTccBehaviorVerified` 恒为 `false`）。须在 Stage 2 于未授权 macOS 用户或虚拟机结合直接系统弹窗观测复测。 |
| 实产 Octopus DMG 与 Windows NSIS EXE 安装包真实体积增量 | **未验证** | Stage 0 压缩数值（独立 UDZO `12.46 MB`、gz9 `11.24 MB`、LZMA-6 `7.29 MB`）仅为单文件载荷估算；Stage 0 禁止构建发布安装包。交付模式保持暂定，待 Stage 2 实产 DMG 与 Stage 3 实产 NSIS EXE 增量实测定案。 |
| `run_steps` 批量执行稳定性（Stage 0 原定指标） | **不支持 / 不可测量** | 锁定的 `cua-driver-rs-v0.28.0` 暴露 56 个 MCP 工具（原生 SDK 为 55 个），不存在 `run_steps` 工具（仅有录制目录回放 `replay_trajectory`）。顺序 `element_token` 步骤与 `verify_state` 已在良性夹具上单独实测；Stage 2 验证这些可观测能力，并显式保持内联批处理为未验证。 |
| macOS `darwin-x64` 运行时 | **未验证** | 执行宿主为 Apple Silicon `darwin-arm64`，本地无 Intel Mac（`x86_64`）宿主。 |
| 生产/个人五类桌面应用矩阵（Finder、Chrome、Excel/WPS、飞书/微信、TextEdit） | **未验证** | Stage 0 安全约束禁止操作个人应用、用户配置或发送真实消息，需在独立干净实验虚拟机与测试账号下验证。 |
| `DeepSeek-V4.1-Flash`（图像）与 `DeepSeek-V4-Pro`（纯文本）真实 API 模型端到端任务成功率 | **未验证** | 当前环境未配置 `DEEPSEEK_API_KEY`。本地已完成无密钥 DSH MCP 桥接层模态准入（`text` vs `text+image`）与纯文本 AX 任务闭环验证。 |
| macOS Developer ID 重签、`xcrun notarytool` 公证、`spctl` 校验与 DMG 覆盖安装升级 | **未验证** | Stage 0 禁止构建发布安装包或覆盖安装用户端应用，归属 Stage 2。 |
