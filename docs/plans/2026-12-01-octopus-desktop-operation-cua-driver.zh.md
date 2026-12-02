# Octopus 桌面操作接入 Cua Driver 方案

[English](2026-12-01-octopus-desktop-operation-cua-driver.md) | 中文

## 目标与范围

将 Cua Driver（`trycua/cua` 核心 `cua-driver`，上游标签 `cua-driver-rs-v0.28.0`）作为受托管、跨平台（`darwin-arm64`、`win32-x64` 以及可选 `darwin-x64`）后端导入 `octopus_DSH` 的可选 `desktop-operation` 预设，同时不修改 `apps/desktop`、`packages/bundle/desktop-app` 或默认的 `standard` 助手。

本方案复用现有 `desktop-operation` 的托管器、租约与单 Agent MCP 启动方式，以及两个实验性 Cua Driver 包，同时保留当前桌面覆盖层已建立的进程隔离、签名、体积控制与普通用户体验保障。[计算机操作](../subsystems/computer-use.zh.md) · [计算机操作提供方注册决策](../../.agents/notes/implemented/architecture/2026-09-12-computer-use-provider-registration.zh.md)

不在范围内：打包 `cua-perception`（OmniParser，AGPL-3.0-only）、在桌面伴随进程 Node 宿主内直接加载 `@trycua/cua-driver`、打包 `ego-lite` 或完整 Chromium 运行时、在本预设中挂载 `@deepseek-ai/dsh-computer-use`，或自动修改操作系统权限。

## 现状基线与差距

| 维度 | 当前 `desktop-operation`（`agent-desktop 1.2.0`） | 仓库已有 `computer-use-cua-driver-*` 包 | 目标 `octopus_DSH` 桌面集成 |
| --- | --- | --- | --- |
| 支持平台 | 仅 `darwin-arm64`（[platform.ts](../../packages/experimental/desktop-operation/src/platform.ts)） | macOS、Windows、Linux（上游 Cua Driver） | 优先 `darwin-arm64` + `win32-x64`；`darwin-x64` 可选 |
| 进程隔离 | 受托管的 stdio MCP 子进程（[supervisor.ts](../../packages/experimental/desktop-operation/src/supervisor.ts)） | `native` 在宿主进程内运行；`mcp` 连接外部可执行文件 | 始终以受托管的独立 stdio MCP 子进程运行 |
| 共享桌面租约 | 基于 `<appData>/agent-desktop.lock` 的 POSIX `flock`，经 fd 3 继承（[lease.ts](../../packages/experimental/desktop-operation/src/lease.ts)） | 无（由调用方在多会话间自行协调） | POSIX 上两个后端共用同一锁文件；Windows 上使用单实例命名管道并配合关闭即终止的作业对象 |
| 单 Agent 激活 | `agent/created` 时为每个 Agent 启动原始 `dsh-mcp-client` 实例（[index.ts](../../packages/experimental/desktop-operation/src/index.ts)）；`composePresetPlugins` 拒绝任何 `computer-use` 行 | `ctx.computerUse` 注册，每个组合仅一个提供方 | 保持原始单 Agent `dsh-mcp-client` 不变；由后端决定启动参数、`serverName` 与技能 |
| 已安装预设 | 仅复制一次到 `~/.dsh/.agent-presets/desktop-operation`；已存在的目录永不刷新，其中的 `skills/agent-desktop` 与描述「在这台 Mac 上…」会一直保留 | 不适用 | 后端技能与平台描述在注册时取自包内，而非仅复制一次的目录 |
| 桌面交互模型 | 共享桌面 MCP 工具目录（67 个工具） | 原生无障碍树（macOS AX / Windows UIA）、后台窗口定向、`verify_state` 与录制回放 `replay_trajectory`（`0.28.0` 不存在内联 `run_steps`） | 后台优先窗口定向 + 经 `verify_state` 核验的顺序 `element_token` 动作 + 持久化截图附件（`0.28.0` 内联批处理未验证） |
| 打包与体积 | 在 `build-dmg.sh` 中经 `AGENT_DESKTOP_ARCHIVE` 离线归档置入 | `native` 的 npm 可选依赖在 `darwin-arm64` 未压缩约 50.6 MB（`libcua_driver_sdk.dylib` 49 MB + `cua_driver_node_runtime.node` 1.6 MB） | 固定 SHA-256 的独立 `cua-driver` 二进制，按体积阈值决定离线内置或首次按需准备 |
| 许可证合规 | Apache-2.0（`PIN.json` + `LICENSE`） | 核心 `cua-driver` 为 MIT；`cua_driver_node_runtime.node` 为 MPL-2.0；可选 `cua-perception` 为 AGPL-3.0-only | 优先纯 MIT 独立 `cua-driver`；硬性打包检查禁止 `cua-perception` 及任何 AGPL 产物 |
| 权限引导体验 | 启动时探测 `agent-desktop status` 并输出中文拒绝文案 | 无桌面权限界面；仅暴露 `check_permissions` 工具 | 非弹窗启动探测 + macOS TCC 与 Windows UIPI 中文引导 |

参考文档：[desktop-operation](../../packages/experimental/desktop-operation/README.zh.md) · [Cua Driver MCP](../../packages/experimental/computer-use-cua-driver-mcp/README.zh.md) · [Cua Driver native](../../packages/experimental/computer-use-cua-driver-native/README.zh.md) · [desktop-browser](../../packages/experimental/desktop-browser/README.zh.md)

## 架构决策

### 1. 仅限进程外执行（禁止在伴随进程内加载原生插件）

不要在 Octopus 桌面伴随进程的 Node 宿主中直接挂载 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native`。伴随进程内发生原生崩溃、无障碍调用死锁或 macOS/Windows FFI 异常会直接终止所有活跃会话与 Tauri 传输通道。

始终通过 `packages/experimental/desktop-operation` 的托管器拉起独立 stdio MCP 子进程。在阶段 0 对比两个子进程候选运行时并定型唯一方案：

- **候选方案 A（推荐）：固定版本的独立 `cua-driver` 可执行文件，以 `cua-driver mcp` 启动，macOS 上追加 `--direct`。** 不加 `--direct` 时，macOS 运行时不在 MCP 进程内运行，桌面访问会发生在托管器租约之外，并使用其他进程的 TCC 授权。加 `--direct` 后，运行时在受托管的子进程内运行，使用启动它的 Octopus 应用的授权。只置入裸 CLI，不置入上游 `CuaDriver.app`。方案 A 彻底消除 Node N-API ABI 耦合，无需引入 MPL-2.0 的 `cua_driver_node_runtime.node` 包装层，与 [computer-use-cua-driver-mcp](../../packages/experimental/computer-use-cua-driver-mcp/README.zh.md) 直接对齐，且各平台二进制置入与代码签名流程与 `agent-desktop`、`agent-browser` 保持一致。
- **候选方案 B（兜底）：封装 `@trycua/cua-driver@0.28.0` 的独立 Node 子进程。** 通过极简 stdio MCP 包装进程复用已锁定的 npm 可选依赖（`@trycua/cua-driver-darwin-arm64`、`@trycua/cua-driver-win32-x64-msvc`）。仅当独立 `cua-driver` 发布产物无法通过签名、公证或离线复现检查时启用方案 B；该方案每平台增加约 50.6 MB 未压缩体积，且需在 `THIRD_PARTY_NOTICES.md` 中保留 MPL-2.0 声明（`node-runtime-NOTICE.md`）。

### 2. 预设隔离与单 Agent 激活

保持 `desktop-operation` 作为 `@deepseek-ai/dsh-experimental-desktop-operation` 注册的可选命名预设（`桌面操作`），不向配置根部或默认的 `standard` 助手插入任何 MCP 客户端或计算机操作提供方。保持 `packages/experimental/desktop-operation/cordis.patch.yml` 中现有的 `external-review` 插件行不变。

保持现有激活路径：当 Agent 的组合预设为 `desktop-operation` 时，`bindDesktopAgents` 在 `agent/created` 上启动一个原始 `dsh-mcp-client` 实例。后端只改变 `DesktopMcpLaunch` 中的取值：托管器的子进程命令与参数、子进程环境变量，以及 `serverName`（`agent-desktop` 或 `cua-driver`）。因此新后端下模型看到的是 `mcp__cua-driver__<tool>` 名称；`dsh-mcp-client` 已会将公开工具名清洗并截断到 DeepSeek 函数名 64 字符上限。

不要在本预设中挂载 `@deepseek-ai/dsh-computer-use` 或任何 `computer-use-cua-driver-*` 提供方。`composePresetPlugins` 会拒绝任何 `computer-use` 行，`preset-boundary.spec.ts` 也断言该拒绝；两者都保持不变。`ctx.computerUse` 只保证每个组合仅一个提供方，并不串行化会话；而共享桌面租约已经跨进程排除并发 Agent，再加一层互斥机制没有使用方。

### 3. 跨平台内核级独占桌面租约

`packages/experimental/desktop-operation/src/lease.ts` 当前静态导入 `@deepseek-ai/node-addon-system/flock`，该模块仅支持 POSIX（`darwin`/`linux`）而不支持 `win32`。共享桌面仍需在并发的 `desktop-operation` Agent、进程与后端之间强制互斥。

在 `src/lease.ts` 中将租约获取拆分为按平台选择的 `DesktopLease` 适配器，并且只在 POSIX 上加载 flock 绑定，使 Windows 托管器永远不会解析 POSIX 原生插件：

- **macOS（`darwin-arm64`、`darwin-x64`）：** 保留现有的非阻塞独占 `flock`，锁定 `<appDataDirectory>/agent-desktop.lock` 并经 stdio fd 3 继承给子进程，确保托管器被杀后只要子进程仍在运行就不会提前释放租约。两个后端共用这一路径；若按后端使用不同锁文件，`agent-desktop` 子进程与 `cua-driver` 子进程就能同时操作同一桌面。该文件永不重命名、永不删除。
- **Windows（`win32-x64`）：** 托管器用 `net.Server` 监听 `\\.\pipe\octopus-desktop-operation-<sha256(appDataDirectory)>`；libuv 以独占方式创建首个管道实例，第二个监听者会以 `EADDRINUSE` 失败，统一映射为 `DesktopLeaseBusyError` 与 `SHARED_DESKTOP_LEASE_HELD`。驱动开始执行前必须纳入关闭即终止、禁止脱离的专用 Windows 作业对象，辅助进程亦受约束。执行前若无法确认约束生效，终止启动。由 Windows 专用托管启动器创建挂起的驱动进程，将其纳入专用作业对象，成功后才恢复执行。加入失败时终止并回收挂起的子进程。启动器随 EXE 打包校验。阶段 0 验证原型，阶段 3 在 Windows 安装版验收子进程和孙进程同时退出（阶段 0 在 macOS 上未执行该真实原型，仅完成静态可行性核查；在 Windows 放行前仍须补齐原生 `win32-x64` 原型与强杀遏制实证）。

### 4. 分发模式与安装包体积预算

Octopus 安装包对体积高度敏感。根据阶段 0 实测的压缩体积增量选择运行时分发模式（阶段 0 单文件压缩数值为估算值，最终须在阶段 2 与阶段 3 对实产 DMG 与 Windows NSIS EXE 增量复核）：

- **阈值 ≤ 15 MB（单平台压缩后）：** 在 `build-dmg.sh` 与 `build-exe.mjs` 阶段将固定平台二进制离线置入 `profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/`，签名之前以 `PIN.json` 校验 SHA-256，普通用户开箱即用、零首次下载。
- **阈值 > 15 MB（单平台压缩后）：** 复用 [browser-operation](../../packages/experimental/browser-operation/README.zh.md) 与 [desktop-browser](../../packages/experimental/desktop-browser/README.zh.md) 已验证的首次按需准备模式：保持 DMG/EXE 精简，暴露显式 `getStatus` / `prepare` / `cancelPrepare` 远程方法，按仓库内 `dependency-lock.json` 校验精确字节数与 SHA-256 后原子切换至 `<appDataDirectory>/runtimes/desktop-operation/`，严禁启动时自动下载；同时为受管或离线环境保留本地归档覆盖项。

### 5. 许可证合规与供应链检查

在打包与 CI 校验脚本中机械化落实第三方许可证规则：

- 在 `PIN.json`（或 `dependency-lock.json`）中锁定上游发布标签、各平台产物文件名、字节长度与 SHA-256 摘要。
- 仅允许 MIT 协议的 `cua-driver` 核心产物（仅当启用方案 B 时，允许 MPL-2.0 的 `cua_driver_node_runtime.node` 并附带 `node-runtime-NOTICE.md`）。
- 在 `scripts/verify-desktop-bundle.sh` 与 `scripts/verify-desktop-exe.mjs` 中增加硬性校验：一旦 `profile-plugins/` 或伴随进程 `node_modules` 中出现任何 `cua-perception`、OmniParser、GPL 或 AGPL-3.0 产物与依赖，直接阻断构建。须对一个含 `cua-perception` 文件的夹具目录运行一次该校验，证明它确实会失败。
- 在置入产物中保留固定的 `LICENSE` 文件，并在随包发布该二进制的同一 PR 中更新 `THIRD_PARTY_NOTICES.md`。文件名与字符串筛查用于拦截已知禁止组件（`cua-perception`、OmniParser、MPL-2.0 运行时及显式 GPL/AGPL 标记），正式分发前仍须补齐完整传递依赖/SBOM 许可证核查与 Windows `WinVerifyTrust` 信任链校验。

### 6. 权限引导、安全边界与桌面中文体验

不能要求普通桌面用户通过原始 MCP JSON 报错自行排查系统权限问题：

- **启动权限探测：** `check_permissions` 是 MCP 工具而非 CLI 子命令。对 `cua-driver` 后端，注册器的探测会在现有 `statusTimeoutMs`（默认 5000 ms）限时内打开一次短 MCP 会话（initialize、以 `prompt: false` 调用 `tools/call check_permissions`、关闭），先非阻塞获取同一桌面租约并持有至子进程退出，并将结果映射为 `desktopOperationDescription` 已在使用的 `ready` / `denied` / `unavailable`。阶段 0 已在 `darwin-arm64` 验证该受租约托管探测可持有锁、在租约竞争时拒绝并发拉起且不产生第二个驱动进程、前台 PID 未变且无子进程；但仅靠前台 PID 轮询无法在已授权、部分拒绝或完全拒绝宿主上独立证明系统未弹出 TCC 提示（且本机此前已双项授权），因此未授权态 TCC 无副作用表现仍未验证，须在阶段 2 于未授权宿主结合直接系统弹窗观测复测。绝不静默修改 TCC。输出简明中文指引，说明需要开启的系统设置面板（辅助功能 `辅助功能`、屏幕录制 `屏幕录制`），并说明开启屏幕录制后需重启 Octopus。验证已有 Agent 占用租约时，显示忙碌，保留上次权限状态，不启动探测子进程。
- **Windows UIA / UIPI 提示：** 以中文明确说明 UIPI 限制（非管理员权限的 Octopus 无法操作管理员权限窗口或 UAC 安全桌面）。所有 Windows 子进程都隐藏控制台窗口，这是现有 Tauri 测试 `every_desktop_child_process_hides_its_console` 对桌面拉起进程的要求。
- **按平台给出预设文案：** 打包的描述写的是「在这台 Mac 上…」。将按平台区分的句子移入 `desktopOperationCopy`，使 Windows 主机永远不显示 Mac 措辞，包括预设目录早已复制过的用户。
- **后台优先模型指引：** 参照 [computer-use-cua-driver-native](../../packages/experimental/computer-use-cua-driver-native/README.zh.md#model-experience) 提供 `cua-driver` 技能：先定位目标应用与窗口，操作前获取最新状态，优先使用 `element_token` 而非原始坐标，优先后台投递并在被拒时禁止静默切前台重试，在锁定的 `0.28.0` 上使用顺序 `element_token` 动作配合 `verify_state`（内联 `run_steps` 批处理在 `0.28.0` 中不存在且保持未验证，直至后续锁定版本提供），禁止调用 `install_ffmpeg`、`check_for_update` 与个人浏览器配置挂载，并在取消后先检查当前状态再决定是否重试（已投递输入不可回滚）。托管器须通过环境变量禁用 `cua-driver` 遥测与更新检查。
- **纯文本模型路由：** 默认模型目录中 `DeepSeek-V4.1-Flash` 声明支持图片输入，`DeepSeek-V4-Pro` 仅支持文本。技能必须仅凭 AX/UIA 树即可完成任务，截图只作为补充。
- **截图附件准入：** 持久化截图继续走现有 `dsh-mcp-client` 图片准入通道，避免原始 base64 膨胀会话日志；当所选模型路由未声明图片输入能力时，透出该通道的诊断提示。

### 7. 已安装预设的刷新

`installDesktopOperationPreset` 仅在 `~/.dsh/.agent-presets/desktop-operation` 不存在时复制打包的预设，而组合配置从该目录加载技能。因此老用户切换后端后仍会保留 `skills/agent-desktop`，`cua-driver` Agent 会收到 `agent-desktop` 技能。

仅复制一次的目录继续承载用户可编辑的组合与用户自行添加的技能。每个后端的技能置入包内资产目录（`native/skills/<backend>/`，与 `agent-desktop` 现有做法一致），并由 `composePresetPlugins` 将 `skill-filesystem` 行的 `customSkillDirs` 指向用户目录加上所选后端的包内目录。注册时，仅当复制出的 `skills/agent-desktop` 与 `PIN.json` 中的 `skill.sha256` 字节一致才删除它，用户改过的副本保留。

## 分阶段实施计划

### 阶段 0：基线评估与后端选型验证（不改变用户可见行为）

1. 在 `darwin-arm64` 与 `win32-x64` 上，用现有 [computer-use-cua-driver-mcp](../../packages/experimental/computer-use-cua-driver-mcp/README.zh.md) 的 e2e 测试（`DSH_COMPUTER_USE_MCP_EXECUTABLE`）实测 `cua-driver-rs-v0.28.0` 独立 `cua-driver` 的 `mcp` 模式（macOS 上加 `--direct`），并记录上游是否为每个平台发布已签名的独立二进制。
2. 实测并记录基准数据：各平台未压缩与压缩后二进制体积、发现的工具数量与 Schema Token 开销（对比 `agent-desktop 1.2.0` 的 67 个工具）、冷启动耗时、五类常用软件（访达/资源管理器、Chrome/Edge、Excel/WPS、飞书/微信、文本编辑/记事本）的后台窗口命中率、`DeepSeek-V4.1-Flash`（图片输入）与 `DeepSeek-V4-Pro`（纯文本）上的任务成功率、`run_steps` 批量执行稳定性、Windows 上拉起的辅助进程、以 `prompt: false` 调用 `check_permissions` 是否无副作用，以及 macOS `codesign` 与公证表现。
3. 在进入阶段 1 前拍板两项决策：选用方案 A（独立 CLI）还是方案 B（独立 Node 子进程），以及按 15 MB 压缩体积阈值选用离线内置还是首次按需准备。
4. **阶段 0 实测状态与分平台依赖：** `darwin-arm64` 良性夹具子集已通过（[阶段 0 报告](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.zh.md)）；在锁定的 `cua-driver-rs-v0.28.0` 上，`run_steps` 批量执行稳定性**不支持且不可测量**（56 工具 MCP 目录缺失该接口；顺序 `element_token` 动作与 `verify_state` 已单独实测）；未授权态 `check_permissions({ prompt: false })` 的无弹窗表现仍未验证（本机已授权，且前台 PID 轮询无法在部分或完全拒绝态证明无系统弹窗）；真实 Windows 挂起拉起/作业对象原型与强杀遏制在阶段 0 **未执行**（macOS 宿主，仅有静态可行性证据）。分平台依赖与发布默认行为：macOS 上可基于方案 A 推进可逆的阶段 1 适配器开发，同时保持发布默认行为不变（默认后端维持 `'agent-desktop'` 且仅限 `darwin-arm64`，`win32-x64` 保持禁用，`standard` 不变）；安装包交付模式（离线内置或按需准备）基于单文件压缩估算值保持**暂定**，待阶段 2 实产 DMG 与阶段 3 实产 Windows NSIS EXE 体积增量（及 macOS 公证）实测定案；Windows 放行及 `win32-x64` 方案 A 确认须先完成原生 `win32-x64` 挂起拉起/作业对象原型、强杀遏制、`cua-driver.exe mcp` 运行时与 `WinVerifyTrust` 实证。

### 阶段 1：后端抽象、跨平台租约与托管器重构

1. 为 `packages/experimental/desktop-operation` 增加经过校验的 `backend` 配置字段（`'agent-desktop' | 'cua-driver'`，在阶段 2 macOS 与阶段 3 Windows 全部验收通过并进入阶段 4 切换前，发布默认保持仅在 `darwin-arm64` 上使用 `'agent-desktop'`、`win32-x64` 保持禁用且 `standard` 不变），确保 macOS 适配器迁移可逆。
2. 重构 `src/assets.ts`、`src/platform.ts`、`src/preset.ts`、`src/refusal.ts` 与 `src/supervisor.ts`，将后端专属二进制路径、启动权限探测、环境变量、启动参数、`serverName` 与技能目录收拢到强类型的 `resolveBackend(config, platform, arch): BackendSpec` 步骤中，消除对 `agent-desktop` 路径的硬编码。托管器不再向 `cua-driver` 子进程转发 `AGENT_DESKTOP_*` 变量。
3. 在 `src/lease.ts` 中实现按平台选择的 `DesktopLease` 适配器（仅在 POSIX 上加载 `flock` 绑定且两后端继续共用 `agent-desktop.lock`），并同步构建 Windows 命名管道租约与挂起拉起/作业对象遏制启动器原型（在 `win32` 隐藏子进程控制台窗口）。在原生 `win32-x64` 原型与运行时遏制实证通过前，`src/platform.ts` 发布默认配置继续禁用 `win32-x64`。
4. 实现决策 7 的已安装预设刷新，并将按平台区分的预设描述移入 `desktopOperationCopy`。
5. 新增 `cua-driver` 技能与中文文案（`src/copy.ts`，如需新增状态卡片或弹窗则补充客户端词典条目），覆盖 macOS TCC 缺权、Windows UIPI 拒绝、租约竞争（`SHARED_DESKTOP_LEASE_HELD`）与纯文本模型路由。
6. 补齐单元测试与 Mock MCP 生命周期测试：两种后端解析；同一锁文件上 `agent-desktop` 子进程与 `cua-driver` 子进程之间的 POSIX 互斥；启动超时；子进程崩溃不拖垮伴随进程；取消传播；陈旧的已安装预设不会泄漏 `agent-desktop` 技能；以及 `standard` 预设隔离。在原生 `win32-x64` 运行环境执行 Windows 命名管道互斥及强杀托管器后子孙进程退出测试（补齐阶段 0 未执行的 Windows 原型与遏制门禁，作为阶段 3 放行前置条件）。
7. 新增真实组合测试：经 Loader 启动仅供测试的 `cordis.yml` 并接入 Mock Cua Driver MCP 服务器，断言 `mcp__cua-driver__*` 工具目录；并在 `snapshots/session/` 下新增无密钥录制会话快照，固定 `cua-driver` 后端模型可见的工具目录与技能文本。

### 阶段 2：macOS DMG 置入、签名与验收

1. 新增固定版 Cua Driver macOS 产物的置入与未签名摘要校验脚本（若采用按需准备，则新增锁定清单与本地镜像覆盖校验），与 `scripts/stage-agent-desktop-assets.ts` 及 `scripts/verify-agent-desktop-digest.ts` 保持同等严格度。
2. 将产物置入、`codesign` 与包体验证接入 [scripts/build-dmg.sh](../../scripts/build-dmg.sh) 和 [scripts/verify-desktop-bundle.sh](../../scripts/verify-desktop-bundle.sh)，包含硬性 AGPL-3.0 / `cua-perception` 拦截检查与 DMG 体积回归检查。
3. 保持 `@deepseek-ai/dsh-experimental-desktop-operation` 在 [scripts/desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) 与 `lockedBundles` 中的固定注册，并通过 `scripts/verify-default-product-isolation.ts` 确认 `standard` 助手未受影响。
4. 构建可安装 DMG，实测最终压缩后 DMG 体积增量是否满足 15 MB 阈值，覆盖安装到已有预设复制目录的旧版 Octopus 上，实测 macOS 上 `desktop-operation` 工具发现（`mcp__cua-driver__*`）、在已授权与未授权 macOS TCC 状态下的受租约非弹窗 `check_permissions({ prompt: false })` 探测、后台窗口 `get_window_state` 与顺序 `element_token` 动作并经 `verify_state` 核验（内联 `run_steps` 批处理在 `0.28.0` 中不存在且保持未验证）、`agent-desktop` 技能已不存在，以及会话关闭后的租约清理。

### 阶段 3：Windows EXE（`win32-x64`）落地

1. 仅在原生 `win32-x64` 挂起拉起/作业对象原型与强杀遏制实证、`cua-driver.exe mcp` 实机与辅助进程核验及 `WinVerifyTrust` 校验全部通过后，在 `packages/experimental/desktop-operation/src/platform.ts` 中为 `cua-driver` 后端放开 `win32-x64` 支持，同时保持 `agent-desktop` 仅限 macOS。
2. 将 Windows 产物置入（或按需准备校验）接入 [scripts/build-exe.mjs](../../scripts/build-exe.mjs)、[scripts/verify-desktop-exe.mjs](../../scripts/verify-desktop-exe.mjs) 与 [.github/workflows/desktop-windows.yml](../../.github/workflows/desktop-windows.yml)，加入 AGPL-3.0 拦截与零控制台闪烁检查。`verify-desktop-exe.mjs` 在 Windows 上不得要求 POSIX flock 原生插件。
3. 在 `master`（或特性验证触发）运行 `desktop-windows.yml`，实测安装后的 Windows EXE 启动、以 Windows 措辞注册的 `desktop-operation` 预设、命名管道租约互斥、记事本/资源管理器/Edge 的后台 UIA 操作，以及面对管理员窗口时的 UIPI 如实拒绝提示。

### 阶段 4：默认切换与退场清理

1. 待阶段 2（macOS）与阶段 3（Windows）全部验收通过后，将 `desktop-operation` 的默认 `backend` 从 `'agent-desktop'` 切换为 `'cua-driver'`。同一变更中在 `docs/upgrade-guide/<version>/` 下新增升级指南：工具命名空间从 `mcp__agent-desktop__*` 变为 `mcp__cua-driver__*`，恢复的会话会看到新工具目录，在 macOS 上设置 `backend: agent-desktop` 可恢复旧行为。
2. 稳定运行一个完整发布周期且无回归后，移除 `agent-desktop` 后端、`agent-desktop 1.2.0` 离线归档置入（`AGENT_DESKTOP_ARCHIVE`）、`scripts/stage-agent-desktop-assets.ts` 与 `scripts/verify-agent-desktop-digest.ts`，并为被移除的配置值补充第二条升级指南。保留 `agent-desktop.lock` 路径，并保留 `packages/experimental/computer-use-cua-driver-mcp` 与 `packages/experimental/computer-use-cua-driver-native` 服务于非桌面 CLI/Web 用户。

## 验收门禁

| 门禁项 | 必须交付的证据 |
| --- | --- |
| 单元与生命周期可靠性 | `desktop-operation` 无密钥 vitest 套件通过，覆盖 `cua-driver` 后端解析、跨后端 POSIX 租约互斥、Windows 管道互斥与杀死托管器后的子进程终止、崩溃隔离（子进程崩溃不影响伴随进程）、取消处理、陈旧已安装预设与 `standard` 预设隔离 |
| 组合与快照 | 真实组合测试断言 `mcp__cua-driver__*` 工具目录；`pnpm run test:snapshot` 回放新增的 `cua-driver` 会话快照 |
| 许可证与供应链检查 | 签名前 `PIN.json` / `dependency-lock.json` SHA-256 校验通过；macOS 与 Windows 打包校验器在含 `cua-perception` 或 AGPL-3.0 产物的夹具上必然失败；`THIRD_PARTY_NOTICES.md` 已同步更新 |
| 安装包体积预算 | 压缩后的 DMG 与 Windows EXE 体积增量处于阶段 0 设定预算内（离线内置 ≤ 15 MB，或按需准备约 0 MB） |
| macOS 安装后实测 | 构建出的 DMG 覆盖安装旧版后在 `darwin-arm64` 运行 `desktop-operation`：受租约的 `check_permissions({ prompt: false })` 在已授权与未授权 macOS TCC 宿主上返回如实中文状态，后台 `get_window_state`、顺序 `element_token` 动作与 `verify_state` 在不抢焦点的前提下成功（内联 `run_steps` 批处理在 `0.28.0` 中缺失且保持未验证），`agent-desktop` 技能不存在，第二个并发 Agent 收到 `SHARED_DESKTOP_LEASE_HELD` 且未派生第二个驱动进程，关闭 Agent 后租约释放 |
| Windows 安装后实测 | `desktop-windows.yml` 构建的 EXE 在 `win32-x64` 通过 `verify-desktop-exe.mjs`：无控制台弹窗闪烁，预设使用 Windows 措辞，后台 UIA 操作成功，第二个并发 Agent 被明确拒绝，杀死托管器会终止 `cua-driver` 并释放租约 |
| 文档与国际化门禁 | 包 README（Config、Model Experience、Known Limitations）、`config-catalog`、升级指南、`doc-sync` 与 `test:docs` 全部通过，且无硬编码客户端文案（`verify-client-ui-i18n`） |

## 风险与应对

- **自绘界面应用（Electron、游戏、旧版画布）拒绝后台投递：** 保持技能中禁止静默抢占前台焦点的规则，向用户明确反馈原因，由用户自行决定是否手动切前台或改换方式。
- **上游 `cua-driver` 跨版本工具目录变更：** 锁定精确上游版本与产物摘要。`dsh-mcp-client` 会把过长工具名截断到 64 字符，因此升版前必须保持会话快照稳定并跑通 e2e 兼容性测试。
- **Windows 辅助进程约束：** 阶段 3 须在子进程和孙进程均运行时强制终止托管器，核验两者均已退出后下一个 Agent 才能操作桌面。
- **macOS 公证与强化运行时拒绝未签名的嵌套动态库：** 在 `build-dmg.sh` 与 `verify-desktop-bundle.sh` 中对所有置入原生二进制执行 `codesign --verify --deep --strict` 与 `spctl` 校验后再发布。
- **本机桌面的提示词注入影响面：** 保持 `desktop-operation` 为显式可选预设（绝不默认开启于 `standard`），维持单会话独占租约，且不将带个人登录态的浏览器自动化（如 `ego-lite`）混入默认桌面预设。
