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

在运行中的 Tauri 启动内部就绪 `.app`（其密封 `manifest.json` 包含 `sealedDiagnosticProfile: "p0-two-window-fixture-v1"`）内，执行就绪专用宿主命令 `/assist-p0-qualify status` 或 `/assist-p0-qualify <scenario-id>`，通过正常已装入宿主调用 `DesktopAssistService.launchTask`，经由既有已签名监督器、已签名辅助进程、真实原生 SwiftUI 开始确认框、悬浮 `NativeControlBarView` 与密封工作进程完成实机验收。

## 各场景取证要求

每个场景的判定结果都严格绑定到已安装应用的精确 `appVersion`、`signingMode`、辅助进程 `CDHash`、`allowTestHarness: false`、`runId`、`sessionId`、已校验的一次性夹具身份、单调纳秒时间窗、已确认的宿主终止清理以及冷只读 SQLite 历史（`teardownConfirmed: true`）。前置条件不足时返回 `skipped`；伪造、未关联、泄漏或超界证据一律闭环失败并返回 `failed`。

| 场景 ID | 人工操作与夹具取证要求 |
| --- | --- |
| `line266-human-origin-native-start-and-two-window-edit` | 保持其他应用位于前台，使用真实物理输入点击原生开始。夹具 JSONL 在单调时间窗内记录针对 `department`（`Community Services`）和 `contact`（`Lin`）的条件 `field_write`（`ax-cas-set` 或 `ax-delayed-cas-set`），`overwroteManualEdit: false`，零次 `secure_field_read_violation`，零次焦点抢占，且 `verifiedEdits >= 2`。 |
| `line266-human-origin-guide-next-and-takeover-resume` | 在教我做模式下（界面以“下一步”替代“接管”），以真实物理输入点击原生开始与下一步，产生刷新后的多条 `step_guidance`、`point_to_control` 且自动化 `field_write` 为零。另在独立且具备不同 `runId`/`sessionId` 的合规帮我做诊断会话中验证物理接管与继续（或在教我做模式下验证真实 `observer_pause` 与继续），由单调 `native_start_confirmed`/`control_event` 宿主事件及中断后再完成的工作进程轮次共同取证。 |
| `line266-tcc-permission-permutations-and-revocation` | 针对同一已签名构建 `CDHash` 手工完成全部四种权限组合（`ax-denied`、`sr-denied-suppressed-titles`、`im-denied-guide-allowed-edit-blocked`、`im-revoked-mid-task`），全程零自动权限修改。组合不全时保持 `skipped`，出现矛盾结果时闭环返回 `failed`。 |
| `line266-dual-display-and-two-session-isolation` | 将两个夹具窗口分布于至少两块已探测物理显示器上，确认会话 1 完成 `handshakeReady`，并验证并发的第二个启动请求闭环拒绝（`TASK_ALREADY_ACTIVE` 或 `LAUNCH_FAILED`）且零个第二个辅助进程被拉起。 |
| `line266-tauri-shell-hang-and-crash-recovery` | 在任务运行期间令已签名 Tauri 外壳在管道保持打开状态下卡死，记录单调时钟证明撤销耗时不超过 3000 ms、强制终止耗时不超过 4500 ms、无残留辅助进程/工作进程/令牌持有者、`flock` 已释放且替换宿主 SQLite 对账确认。仅靠前台活性探针一律闭环失败。 |
| `line266-delayed-setter-and-user-interference` | 以受限 `--delayed-ax-ms`（150 ms）启动夹具并执行至少 100 轮与人工输入交错的试验。夹具 JSONL 必须包含时间窗内的 `manual_user_edit` 事件与 `conditional_refused` 或提交前拒绝事件，零次 `overwroteManualEdit: true`，零次 `secure_field_read_violation`，且人工最终值完整保留。 |
