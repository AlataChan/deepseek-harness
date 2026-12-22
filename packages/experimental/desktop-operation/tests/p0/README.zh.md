# Octopus 桌面协助 P0 验收夹具与人工操作说明

[English](README.md) | 中文

## 适用范围

本目录保存用于人工监督 Octopus 桌面协助 P0 验收的隔离一次性双窗口 macOS 测试夹具（`two-window-fixture.swift`）。验收仅针对该已签名的一次性夹具应用（`dev.octopus.assist.two-window-fixture`，版本 `1.0`）及其固定规范草稿文档（`/tmp/octopus-fixture/form.draft`、`/tmp/octopus-fixture/contact.draft` 与 `/tmp/octopus-fixture/notes.draft`）。普通生产构建默认关闭教我做、帮我做与图像协助能力。

## 前置条件

操作者在执行实机验收前必须手工准备并管理全部前置条件；自动化脚本绝不修改 macOS TCC 系统权限、绝不使用生产凭据签名，也绝不伪造人工输入：

1. Apple Silicon macOS 主机上安装内部就绪诊断 `.app` 包，其 `Contents/Resources/resources/assist/manifest.json` 必须通过 `node scripts/build-assist-helper.mjs --readiness-diagnostic-sealed-policy`（禁止附带 `--allow-test-harness`）密封预编译 arm64 `fixture/OctopusTwoWindowFixture.app`（含 `Info.plist` 与已编译并 ad-hoc 签名的 `Contents/MacOS/OctopusTwoWindowFixture` 可执行文件 SHA-256）及 `fixture/two-window-fixture.swift` 源码摘要，并完成外层签名，使 `octopus-assist-helper --verify-seal` 返回 `ok: true`、`manifestOk: true` 且 `allowTestHarness: false`。即便在就绪构建中，公开的 `ctx.desktopAssist` 仍保持默认关闭，仅私有 `/assist-p0-qualify` 入口可针对密封夹具运行。
2. 在 `$DSH_HOME/.credentials.yaml` 中以文件来源配置受管 `DEEPSEEK_API_KEY`，并在 `$DSH_HOME/.anonymous-user-id` 中保留有效 UUID。
3. 由操作者在 macOS 系统设置中按场景手工授予已签名 `.app` 所需权限：观察与编辑需要辅助功能，帮我做与观察器接管检测需要输入监控，验证非隐藏窗口标题或截图裁剪时才需要屏幕录制。
4. 执行 `line266-dual-display-and-two-session-isolation` 时，主机必须连接至少两块由 `system_profiler SPDisplaysDataType -json` 探测到的物理显示器。
5. 执行 `line266-tcc-permission-permutations-and-revocation` 时，必须使用隔离的 macOS 虚拟机或专用测试机，由操作者在四个权限组合间手工切换与撤销权限，不得改动开发者工作站权限。
6. 执行 `line266-tauri-shell-hang-and-crash-recovery` 时，必须在隔离环境中运行已签名的 Tauri 应用（`Contents/MacOS/dsh-desktop`），以触发真实父进程血统与 AX 活性卡死后的看门狗回收与重启对账。

## 执行命令

运行无人值守非交互冒烟校验（固定 14 项，无副作用）：

```sh
node scripts/verify-desktop-operation-macos-installed.mjs --assist-smoke /path/to/octopus_DSH.app
```

运行无人值守全量已安装校验（固定 20 项；6 项交互 line-266 用例未满足前置条件时跳过并返回非零退出码）：

```sh
node scripts/verify-desktop-operation-macos-installed.mjs --assist-only /path/to/octopus_DSH.app
```

显式启用人工监督验收入口（需要交互式 TTY 与密封就绪 manifest；全量 20 项运行输出 `macos-installed-assist:` JSON，单场景 `--scenario <id>` 输出 `macos-installed-assist-scenario:` 且标记 `fullQualificationEligible: false`；独立终端因缺少已签名 Tauri 父进程血统会诚实报告 `CARRIER_ANCESTRY_UNVERIFIED` 而绝不绕过血统校验）：

```sh
node scripts/verify-desktop-operation-macos-installed.mjs --assist-qualify /path/to/octopus_DSH.app
```

在运行中的 Tauri 启动内部就绪 `.app`（其密封 `manifest.json` 包含 `sealedDiagnosticProfile: "p0-two-window-fixture-v1"`）内，执行就绪专用宿主命令 `/assist-p0-qualify status`、`/assist-p0-qualify summary` 或 `/assist-p0-qualify <scenario-id>`，通过正常已装入宿主调用 `DesktopAssistService.launchTask`，经由既有已签名监督器、已签名辅助进程、真实原生 SwiftUI 开始确认框、悬浮 `NativeControlBarView` 与密封工作进程完成实机验收。内存态 `summary` 汇总同一构建下全部六项场景的 `attempted`、`executed`（`passed + failed`）、`passed`、`failed`、`skipped`、`notRun` 与 `requiredSkipped` 计数，若已挂载构建身份发生漂移则立即清空并闭环失败，且始终保持 `releaseQualificationEligible: false`。

## 各场景取证要求

每个场景的判定结果都严格绑定到已安装应用的精确 `appVersion`、`signingMode`、辅助进程 `CDHash`、`allowTestHarness: false`、`runId`、`sessionId`、已校验的一次性夹具身份、单调纳秒时间窗、已确认的宿主终止清理以及冷只读 SQLite 历史（`teardownConfirmed: true`）。前置条件不足时返回 `skipped`；伪造、未关联、泄漏或超界证据一律闭环失败并返回 `failed`。

| 场景 ID | 人工操作与夹具取证要求 |
| --- | --- |
| `line266-human-origin-native-start-and-two-window-edit` | 保持其他应用位于前台，使用真实物理输入点击原生开始。夹具 JSONL 在单调时间窗内记录针对 `department`（`Community Services`）和 `contact`（`Lin`）的条件 `field_write`（`ax-cas-set` 或 `ax-delayed-cas-set`），`overwroteManualEdit: false`，零次 `secure_field_read_violation`，零次焦点抢占，且 `verifiedEdits >= 2`。 |
| `line266-human-origin-guide-next-and-takeover-resume` | 在教我做模式下（界面以“下一步”替代“接管”），以真实物理输入点击原生开始与下一步，产生刷新后的多条 `step_guidance`、已完成的 `observe_app` 与 `point_to_control` v4 工具结果，且自动化 `field_write` 为零。另在独立且具备不同 `runId`/`sessionId` 的合规帮我做诊断会话中验证物理接管与继续，由单调 `native_start_confirmed`/`control_event` 宿主事件及中断后再完成的工作进程轮次共同取证。 |
| `line266-tcc-permission-permutations-and-revocation` | 在同一已签名构建 `CDHash` 下手工切换 macOS 系统设置并重复执行 `/assist-p0-qualify line266-tcc-permission-permutations-and-revocation`，覆盖全部四种权限组合（`ax-denied`、`sr-denied-suppressed-titles`、`im-denied-guide-allowed-edit-blocked`、`im-revoked-mid-task`），全程零自动权限修改。每种组合都必须具备成功的权限探测、明确的权限拒绝（绝不将无关租约或并发冲突误判为权限拒绝）、已确认的清理/历史/会话日志、绑定的 Primary `observation_sanitized` 或 `observer_status` 遥测、确认夹具回收后再提交累加器，以及独立的 `runId` 与单调探测时间戳（`im-revoked-mid-task` 要求运行前已授权且运行后已撤销输入监控）；缺少遥测或组合不全时保持 `skipped`，出现矛盾结果时闭环返回 `failed`。 |
| `line266-dual-display-and-two-session-isolation` | 启动前先将两个夹具窗口分别放置到至少两块已探测物理显示器上（若两窗口仍在同一显示器，运行器会返回带摆放指引的 `skipped`），确认会话 1 完成 `handshakeReady` 且正常完成（`workerOutcome: "completed"`），校验实时 `state.json` 窗口身份（`windowNumber`、标题、`displayId`）与规范文档在启动、拒绝前、拒绝后及终态全程稳定一致，并验证并发的第二个启动请求闭环拒绝（`TASK_ALREADY_ACTIVE` 或 `SHARED_DESKTOP_LEASE_HELD`）、零个第二个辅助进程被拉起且拒绝前后定向存活辅助进程数均为 `1`。 |
| `line266-tauri-shell-hang-and-crash-recovery` | 在任务运行期间由人工令隔离的已签名 Tauri 测试宿主在管道保持打开状态下卡死（绝不从自动化脚本发送信号），记录严格递增且绑定本次运行的 `shell_liveness_telemetry` 时间戳（`stallDetected < revoked < terminated`）与已核验的 `workerPid`，证明撤销耗时不超过 3000 ms、强制终止耗时不超过 4500 ms、无残留辅助进程/工作进程/令牌持有者、`flock` 已释放且由独立替换宿主完成同一 `sessionId` 的 SQLite 对账（绝不以同实例冷历史代替）。仅靠前台活性探针一律闭环失败；缺少绑定遥测、`workerPid` 或独立替换证据时诚实返回 `skipped`。 |
| `line266-delayed-setter-and-user-interference` | 以受限 `--delayed-ax-ms`（150 ms）启动夹具，由操作者显式多次执行 `/assist-p0-qualify line266-delayed-setter-and-user-interference` 并穿插真实人工输入（运行器绝不自动循环模型调用）。仅在确认宿主清理与夹具回收后提交的唯一 `(runId, fixturePid, field, incarnation, manualEditVersion)` 试验必须达到至少 100 组真实延迟 CAS 拒绝（源自 `ax-delayed-cas-set` 的 `conditional_refused`，绝不计入前置拒绝或模型失败），且夹具最终值与人工输入完全一致，零次 `overwroteManualEdit: true`，零次 `secure_field_read_violation`。 |
