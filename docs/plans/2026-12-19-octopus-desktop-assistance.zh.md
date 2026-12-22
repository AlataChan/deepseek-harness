# Octopus 桌面协作设计方案

[English](2026-12-19-octopus-desktop-assistance.md) | 中文

## 概述

**设计提案，待评审。** 选定应用，一次启动任务。**帮我做**可以在后台跨窗口连续处理常规修改，逐项核验，无需逐项批准。**教我做**标出下一步，由用户自己操作。用户随时可以接管或停止。图片协助可用时，任务用到的脱敏图片自动存为会话附件，无需逐张确认。

从搭载 Apple 芯片的 Mac 和文字输入起步。先验收引导，再对通过验证的应用和控件开放后台修改。实时语音和视频留作可选研究。交互设计参考 [Skydive 技术分析](https://gaocegege.com/Blog/genai/codex-skydive)和[使用说明](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac)。任务范围采用 [Freefall 的 Private 模式](https://github.com/walidboulanouar/freefall#what-leaves-your-computer)，常规操作参考其[后台模式](https://github.com/walidboulanouar/freefall#safety)。图片留存沿用 Octopus 的会话历史和导出机制。

桌面协作由 Octopus 自有的签名辅助进程负责观察选定应用、绘制标记、检测接管并在任务授权下依次执行修改。它不使用锁定版本的 `cua-driver` 及其 MCP 工具列表，高级桌面操作预设保留现有后端。Octopus 拒绝内核虚拟 HID 伪造（`DriverKit` 或 root `LaunchDaemon`）、私有 `SkyLight` 截屏绕过（`sharingType = .none`）和 UUID 路径混淆。启动或推进任务要核验输入来源，任何人都能通过原生悬浮条停止任务。P0 为可行性研究。P1a 和 P1b 各自须先取得下文规定的验收证据，才能面向普通用户。参与验收的用户使用预发布版本。

## 同一个任务，两种做法

培训应用有两个窗口，一个是报名表，另一个是联系人资料，两份都是本地草稿。以下示例使用不会对外提交的模拟应用。发布前还须在真实应用中验证。

| 场景 | 教我做 · Guide me | 帮我做 · Do it for me |
| --- | --- | --- |
| 开始 | 用户问「部门填在哪里？」框出报名表中唯一的「所在部门」，由用户填写。 | 用户说「把报名表的部门填成社区服务部，再把另一个窗口的联系人填成小林」。开始时一次说明应用、任务和后台模式。 |
| 继续 | 用户点「下一步」后核对字段是否已填写，标出下一个相关控件，可以跨到同一应用的另一窗口。 | 填好并核验部门后，自动在第二个窗口定位、填写并核验联系人。用户可以在其他应用里工作，两次修改都不弹确认框。 |
| 用户动手 | 用户可正常输入。标记错位就先隐藏，重新定位后再显示。 | 用户自己开始改联系人时，暂停并保留手填内容，提示「已由你接管」。点「继续」后只核对剩余工作，不重做第一项。 |
| 收尾 | 指出在哪里检查表单。 | 两项都核实后显示「已填写部门和联系人，尚未提交」。部分完成或结果待核对时分别说明，由用户亲自提交。 |

遇到「教我在 Excel 里建数据透视表」，只有能在选定应用的目标工作簿窗口内唯一定位**插入**时才标记。无法可靠定位功能区或画布时，改用文字说明，让用户操作。Excel 代操作另行验收。

## 入口与控制条

1. 从首页「专业能力」或会话输入栏打开**桌面协作**。两个入口共用一张设置卡，保留原会话、草稿和模型选择。提供模拟双窗口、接管与停止的示例表单。练习无需系统权限，不启动辅助进程，不调用模型。首次启动不弹窗，真实任务开始前不常驻监听或自动采集。

2. 在本机选择正在运行的应用。将它的窗口归在同一个选项下，必要时标出起始窗口。范围包括该应用实例中已有和新打开的任务相关窗口。代操作可用时，操作类任务默认选后台执行的**帮我做**。教学类请求或仅引导可用时选**教我做**。开始前展示模式并允许切换。任务中途不得从引导自动升级为代操作。

   短时运行的辅助进程探针按应用名称、bundle 标识、进程实例、窗口标识与几何位置归类可见窗口。macOS 提供标题时展示标题。标题有歧义或因未授予屏幕录制而被隐藏时，用应用名称、次序、边界及不采集像素的本机框选来区分。探针从打包路径启动，签名检查与任务辅助进程相同，不读取窗口内容，不持有租约，检查权限时不弹窗。

   缺少权限时，打开对应的系统设置页面，在旁边显示可拖拽的 `.app` 图标（`public.file-url`）和动态指向箭头。按实测通过的签名和启动方式指明应授权的应用。选择**重新检查**后，由实际需要权限的进程重新检查一次，不触发权限弹窗。仍被拒绝时，说明所缺权限及是否需要重启，避免无限轮询或仅凭开关位置判断。若当前宿主持有活动会话的租约，提供返回该会话的入口。

3. 在设置卡准备任务时，通过 Companion Host 的独占租约持有方取得规范路径 `<OCTOPUS_APP_DATA>/agent-desktop.lock` 的租约（并同步持有适用的旧版覆盖锁）并启动密封托管器，由它核验辅助进程、依据密封及管理员策略解析获批的候选路由，再在下属进程组中拉起任务辅助进程并弹出原生确认框，列出确切的任务文字、应用及跨窗口范围、模式、后台修改规则、图片共享与留存方式、经核验的 `providerId`、`modelId` 和规范实际端点 URL，并提供可展开查看的确认详情以展示适配器身份、非机密已核批 `credentialRef` 标识（绝不显示密钥值）与规范路由摘要（若适用显式回环允许，另附本地未加密传输提示）。

   只有辅助进程确认框内通过核验的「开始」操作才会启动任务。确认框在展示起 `confirmationTimeoutMs` 内无人响应即失效并退出，终止确认流程并释放租约。即使其他应用位于前台，也保持悬浮条可用，显示模式、应用、当前窗口、进度、图片共享状态和**我来接管**、**停止**。「教我做」把接管按钮换成**下一步**。点「停止」即结束任务。已授予输入监控权限时，已检查冲突的紧急快捷键也可结束任务。关闭悬浮条即停止任务。关闭菜单只收起菜单。

4. 在同一应用的合格窗口间切换，无需重新点「开始」。用户使用其他应用不会改变任务对象。更换选定应用实例、任务、模式、图片策略或模型路由时结束原任务。包括追问在内的新任务须重新经上述原生「开始」确认，仅带入核对过的任务文字和模型选择。聊天内容、页面指令或等待时间都不能授予操作权。

设置和结果复用[现有入口 slot](../../packages/experimental/desktop-browser/src/client/mount.ts) 和[共享界面组件](../../packages/client/ui-primitives/README.zh.md)。客户端文案经过带类型的语言字典，并由 `verify-client-ui-i18n` 检查。原生同意标签、按钮含义、警告与回退文案严格来自密封在 `.app` 内的带类型多语言字典（绝不接收来自不可信 Companion Host 或可变 profile 配置的文案），仅按经过校验的语言标识（`en` 或 `zh`）选取，并在构建时拒绝原生源码中的用户可见字面量和任一语言缺失的键。原生辅助进程采用 ARM64 SwiftUI 与 `-O3` C 及 Objective-C 混合架构（SwiftUI 负责确认框、拖拽授权坞站与紧凑悬浮条，`-O3` C 与 Objective-C 负责 EventTap、AX 与 IPC），在单个 `macos-compat` 模块内集中处理 macOS 13 至 26 及以上版本差异并输出启动策略摘要，同时复用一套 15 Hz 节流的 `CGWindowListCopyWindowInfo` 窗口追踪器与 60 fps 弹簧阻尼 `NSScreen.visibleFrame` 边界钳位以同时服务拖拽授权坞站和贴靠目标窗口的悬浮条。标记允许点击穿透，避开所描述的控件，遇到遮挡、显示器或缩放变化、目标丢失时立即隐藏。

控件唯一匹配后，按当前窗口边界绘制。空间不足时逐步缩短箭头，确保整条路径、箭头尖和标签都放得下且不遮住目标，仍放不下就改用文字。P0 对比本机布局和 [Freefall 的几何函数](https://github.com/walidboulanouar/freefall/blob/main/app/Sources/FreefallCore/DrawGeometry.swift)。若复用源码，固定来源版本并保留[版权和许可](https://github.com/walidboulanouar/freefall/blob/main/LICENSE)。采集、执行和权限管理由 Octopus 负责。

## 如何落实用户的选择

在随安装包分发的[桌面操作插件](../../packages/experimental/desktop-operation/README.zh.md)内扩展。[现有注册逻辑](../../packages/experimental/desktop-operation/src/index.ts)通过 [MCP 桥接层](../../packages/mcp/mcp-client/src/tools.ts)为每个匹配的 agent（智能体）启动驱动客户端，桥接层会注册服务器列出的全部工具。[预设](../../packages/experimental/desktop-operation/preset/desktop-operation/agent.cordis.yml)还带有命令行、文件、定时任务、skill（技能）、规划和委派能力。保留这个高级预设及其默认后端 `agent-desktop`，保持 `standard`、agent loop（智能体循环）以及官方桌面外壳与 Companion 产品逻辑不变。桌面协作是同一插件自有的独立能力 seam：Companion 仅负责不可信的设置、状态展示、基于新鲜 SQLite 读取的只读历史与启动托管器，协作实际运行在由签名原生辅助进程直接从 `.app` 包资源启动的专用单任务密封 Node 工作进程中，显式绕过可写 `$DSH_HOME` profile 副本、主目录配置层和本机解析器覆盖。

| 角色 | 拟承担的职责 |
| --- | --- |
| Service Definition | `DesktopAssist` 服务声明任务启动、应用观察、标记、修改请求、接管、继续和停止操作。所有注册都经 `ctx.effect()` 完成，插件卸载时 dispose（资源释放）。 |
| 宿主 Service Provider | 在 Companion Host（不可信设置界面、基于新鲜 SQLite 的只读历史与托管器启动）与辅助进程拉起的密封工作进程（`DesktopAssist` 策略与提供方校验、实时任务状态、实时授权、持久 `desktop_assist_actions` 写入和受限会话）之间清晰划分职责。探测、原生确认、由辅助进程核验的工作进程启动与终止后本机恢复核查是在没有活动 Agent 时即可运行的有界操作；模型驱动的观察、标记、提议和修改严格要求密封工作进程内的所属 Agent 与有效授权。 |
| 原生 Service Provider | Octopus 签名辅助进程使用 `SwiftUI` 界面和以 `-O3` 编译的 C 及 Objective-C 核心，通过 `macos-compat` 集中处理平台调用。展示确认框或启动工作进程前，先核验 `.app` 封装、Tauri 父进程链及 `manifest` 中的 SHA-256 摘要。它负责授权坞站、确认框、悬浮条、标记、采集器、输入观察器和串行修改执行器。 |
| 消费方 | 客户端通过带类型的 Typert Remote 使用现有 `conversation.hero.capabilities.item` 和 `conversation.input.left` 两个 slot，仅用于设置和状态展示。「教我做」时受限会话只注册 `observe_app` 和 `point_to_control`；「帮我做」再注册 `propose_edit`。辅助进程根据当前任务判定每个修改请求。模型不能授权或恢复控制、直接输入、指定坐标或自行核验。 |
| 托管器与租约 | Companion Host 的[独占租约](../../packages/experimental/desktop-operation/src/lease.ts)持有方取得规范路径 `<OCTOPUS_APP_DATA>/agent-desktop.lock`（`lease.fd`）及非阻塞旧版覆盖锁（`<appDataDirectory>/agent-desktop.lock`，无法核验并锁定先前归属时失败关闭），打开不带 cloexec 标记的管道（`sentinelReadFd`、`sentinelWriteFd`）与唯一令牌文件（`<OCTOPUS_APP_DATA>/assist-runs/<launchId>.token`、`tokenFd`），执行同一套持久三阶段发布协议（`write temp`、`fsync temp`、原子 `rename` 与父目录 `fsync`）以写入 `<OCTOPUS_APP_DATA>/assist-runs/active-teardown.json` 的三个阶段（`pending-spawn`、`supervisor-spawned`、`helper-published`），并先后 spawn 密封[托管器](../../packages/experimental/desktop-operation/src/supervisor.ts)（`supervisorPgid` 等于 `supervisor.pid`）与辅助进程（`helperPgid` 等于 `helper.pid`），向其继承 `lease.fd`、已持有旧版锁、`sentinelWriteFd` 与 `tokenFd`（各方父进程在子进程 spawn 后立即关闭自身 `sentinelWriteFd` 与 `tokenFd` 副本并阻断无关 `close-on-exec` 泄漏；`rename` 前失败保留前序记录，而 `rename` 后父目录 `fsync` 失败仍扣留确认并对盘上留存的完整 `runId` 记录对账）。`appDataDirectory` 覆盖仅作用于各后端自身状态目录，同时三类后端均锁定规范 `agent-desktop.lock`。继承锁在任意后代存活期间跨强杀 Companion 退出保留 `flock`，且 `active-teardown.json` 阻止新启动直至替代对账完成清理。 |

### 经过认证的通道

实际进程链为：保持不变的 Tauri 桌面外壳、经标准输入输出管道运行的打包 `Contents/Resources/resources/node` 上的通用 Companion Host、运行在自身独立 POSIX 进程组内并持有独占租约的打包 Node 密封托管器，以及在下属 `helperPgid` 内运行的 Octopus 签名原生辅助进程和打包 Node 上的专用单任务密封协作工作进程。Companion Host 启动时检查父进程是否为同包已签名 Tauri 可执行文件：以已连接的非 Tauri 载体运行时（如直接冒烟测试），通用 Companion 保持运行，同时不授予协作归属并拒绝发起协作；载体缺失或断开时，保持原有的启动拒绝与退出行为不变。

启动时使用 `POSIX_SPAWN_SETPGROUP` 或已验证的等效 `setpgid` 路径建立各新进程组。工作进程留在辅助进程组内，保持父子关系。禁用 `setsid`、守护化与 Node 分离启动。按 [Apple 关于权限责任归属的说明](https://developer.apple.com/forums/thread/678819)，在实际安装后的进程链上验证权限归属。

正式版本要求 Tauri 应用、打包 `Contents/Resources/resources/node` 与打包辅助进程均具备预期的 Developer ID 团队身份、强化运行时和时间戳。内部就绪版本要求 Tauri 应用与辅助进程具备封装在 `.app` 内的严格临时签名，同时 `Contents/Resources/resources/node` 在 `.app` 内保留其经过严格核验的上游 Node 签名。未签名的构建永不开放代操作。

将私有 ESM 入口 `assist-supervisor.js` 和 `assist-worker.js` 输出到 `Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/`，按核验过的绝对路径分别启动。声明各自的导入，从 [CLI 清单](../../apps/cli/package.json)出发，核对[运行时收集脚本](../../scripts/collect-runtime-deps.mjs)生成的生产依赖树。所有非内置模块都须在密封目录内解析。在桌面操作包中声明工作进程所需的宿主依赖，并将它们列入 CLI 的生产依赖。尤其要保证去掉飞书即时消息插件和所有 `devDependencies` 后，`@deepseek-ai/dsh-storage-sqlite` 仍可解析。同级 `profile-plugins` 无法沿父目录找到这棵依赖树，[Node ESM](https://nodejs.org/api/esm.html#no-node_path) 也忽略 `NODE_PATH`。

新原生辅助程序在 `Contents/Helpers/` 只放一份，两个包目录都不复制。将包身份嵌入 `__TEXT,__info_plist`，原生悬浮条使用附属应用激活策略。以已核验的应用为基准定位签名副本，诊断夹具单独标识。

每次启动辅助进程前，密封托管器都先按当前模式核验打包辅助进程的严格 macOS 代码签名。签名原生辅助进程随后在显示「开始」确认或信任任何启动请求前充当本机信任根：它借助 macOS 代码签名与包封装机制（`codesign`、`SecCode`）及 `proc_pidpath`（不依赖 `KERN_PROCARGS2` 环境读取），核验启动它的托管器运行在同包 `Contents/Resources/resources/node` 上、上游 Companion Host 为同包已签名 Tauri 可执行文件拉起的同包 `Contents/Resources/resources/node`，且协作闭包中的每一项模块及本地化资源字典均匹配密封在 `.app` 内的签名前 SHA-256 `manifest` 摘要。通过双方私有套接字，密封工作进程再独立核验直接套接字对端（`LOCAL_PEERPID`、`LOCAL_PEERTOKEN`、`proc_pidpath`、`SecCode`）是否为当前签名模式下打包的同包已签名辅助进程。

为隔离执行环境，辅助进程以同包 `Contents/Resources/resources/node` 拉起专用单任务工作进程，显式构造干净参数和最小洁净环境，清除 `NODE_OPTIONS`、`NODE_PATH`、`DYLD_*` 及预加载标志。该工作进程不加载任何 `profile-context` 用户或主目录配置层，不解析可写 `$DSH_HOME/profiles/desktop` 副本，不启用本机解析器覆盖，并冻结适配器与扩展注册表。

在密封工作进程内部，`desktop-operation` 保留其经过校验的 `Config` 字段，且仅从 `.app` 密封默认值及可选的只读管理员部署策略加载（包含 `guideEnabled`、`editEnabled`、`imageAssistEnabled`、`editAllowlist`、计时、上限和获批提供方目录），绝不使用可变 profile 补丁、主目录 `cordis.patch.yml` 配置层或环境变量，保持官方桌面外壳与 Companion 产品逻辑不变。不可信的桌面界面或 profile 设置只能传入候选 `providerId` 与 `modelId` 选择（且仅可禁用可选偏好，绝不可开启已禁用模式、扩大 `editAllowlist`、削弱不变量或提供 `baseURL`、请求头或适配器）。

P0 和 P1 只允许 `deepseek-official` 的 `deepseek-flash`，由 `llm-deepseek-api-key` 提供 [API 密钥认证](../../packages/llm/llm-deepseek-api-key/README.zh.md)，使用 `llm-deepseek` 适配器。密封目录只能收窄选择。不挂载账号路由、`llm-pi-ai` 或自定义提供商。辅助进程在开始前核验选择。工作进程根据 `providerId`、`modelId`、规范实际端点 URL、适配器身份和获批 `credentialRef` 独立计算相同的不可变路由及其规范摘要。拒绝 profile 的 `baseURL`、`DEEPSEEK_BASE_URL` 与 `.env` 覆盖。远端须使用经过认证的 `https://`。只有密封配置和管理员均明确批准的回环测试端点（`127.0.0.1`、`localhost`、`::1`）允许 `http://`，禁止转发外部凭据。

挂载提供商前，工作进程在独立的[启动环境](../../packages/util/launch-environment/README.zh.md)内将 `DSH_LAUNCH_ENVIRONMENT_KEY` 设为 `createLaunchEnvironmentSnapshot([])`，跳过 `loadLayeredEnv`，不继承 Companion 的快照。以 `watch: false` 挂载[本机凭据](../../packages/credentials/credentials-local/README.zh.md)，仅从 `$DSH_HOME/.credentials.yaml` 读取获批引用，要求 `source: 'file'`，拒绝缺失或空密钥，不开放写操作。原生确认文案仅取自密封 `.app` 字典。缺少系统身份、封装、锁路径、策略或 `manifest` 证据时拒绝授权。

辅助进程创建专用 Unix 套接字对和独立的一次性密钥管道。工作进程仅通过继承取得自己一端的描述符，启动后辅助进程立即关闭相应副本。密钥不得进入参数、环境变量、日志或持久化存储。从启动工作进程起，整次握手共用一个 `helperHandshakeTimeoutMs` 时限。

1. 工作进程先核验作为父进程的辅助进程，再通过套接字发送定长 `READY` 帧。该帧仅含协议与序号信息，不授权、不请求任务数据。
2. 辅助进程先读到这条消息，再按实际启动的工作进程核对 `LOCAL_PEERPID` 和 `LOCAL_PEERTOKEN`。工作进程首次写入前，[Darwin 的对端查询](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/uipc_usrreq.c#L810-L885)仍可能指向创建套接字的进程。独立核验工作进程的 PID、内核启动时间、进程组、可执行文件路径和签名。读到自身、身份不符或证据不足时终止启动。
3. 核验通过后，辅助进程才将一次性密钥写入管道并关闭写端。工作进程只读一次。通道认证和原生「开始」均通过后，工作进程才能收到票据或任务文字、解析凭据或请求模型。成功、取消或失败都须清零密钥缓冲区并关闭密钥描述符。每个方向分别检查协商的协议和单调递增的消息序号，超时、重复、缺号或收到意外消息即关闭通道。

辅助进程和工作进程保留 `lease.fd`、已持有的旧版锁描述符、`sentinelWriteFd` 和 `tokenFd` 直到退出。双方接受授权前分别核验规范路径 `<OCTOPUS_APP_DATA>/agent-desktop.lock`、设备号、inode 和独占锁状态。Companion 启动托管器后关闭 `sentinelWriteFd` 与 `tokenFd`，保留外层锁直至确认清理完成。

### 进程生命周期与遏制

每次终止与延迟升级回调均先核验新鲜内核启动时间与已签名可执行身份（`proc_pidpath`、`SecCode`，以及找回进程时的 `lease.fd` 与 `(tokenDev, tokenInode)` 所有权），再于每次执行 `SIGSTOP`、`SIGTERM` 或 `SIGKILL` 前立即完成复核，绝不向存在歧义的同 UID `tokenFd` 读取者或已复用标识发信号。仅在向目标发出 `SIGTERM` 时才为其启用可取消的 `helperShutdownGraceMs` `SIGKILL` 定时器，剩余总时限不足时缩短宽限时间。在确认其 `-pgid` `ESRCH` 或工作进程退出后永久取消升级且另行等待其余检查。

| 边界 | 触发条件 | 升级与身份核验 | 完成与失败关闭规则 |
| --- | --- | --- | --- |
| 辅助进程与密封工作进程 | 错过套接字心跳（`helperHeartbeatMissLimit`）或套接字断开 | 工作进程立即撤权并在 `helperShutdownGraceMs` 内干净退出；辅助进程立即撤权，在发出 `SIGTERM` 前核验新鲜工作进程启动时间并在延迟 `SIGKILL` 回调内复核 | 已确认工作进程退出，或辅助进程层面已确认未曾 spawn |
| 托管器与辅助进程 | 错过控制管道探测、管道关闭或辅助进程无响应 | 辅助进程撤权并停止工作进程（或确认辅助进程层面未曾 spawn）；存活托管器先核验新鲜辅助进程身份再发出 `SIGTERM` 与延迟 `SIGKILL` 以终止 `-helperPgid` | `-helperPgid` 返回 `ESRCH` 且直接子进程退出（或托管器层面已确认未曾 spawn），同时 Companion 等待 `sentinelReadFd` 到达 `EOF` |
| Companion Host 与托管器（活动期） | 插件销毁、`control/shutdown`、载体或管道丢失或错过心跳（`helperHeartbeatMissLimit`） | 销毁或丢失时立即触发；同时探测 `supervisor.pid`（`waitpid`）与 `kill(-supervisorPgid, 0)` 及 `kill(-helperPgid, 0)`；处于 `helper-published` 时发送 `SIGTERM` 与可取消 `SIGKILL`；处于 `pending-spawn` 或 `supervisor-spawned` 时先核验 `supervisorStartTime` 再执行 `SIGSTOP` 与 `WIFSTOPPED`，强杀（`SIGKILL`）已冻结的 `-supervisorPgid`，并终止全部已捕获的 `-helperPgid`（若托管器已退出则终止已核验 `tokenFd` 持有者） | 全部 `-pgid` 返回 `ESRCH`（或未曾 spawn 与 `unpublished-quiescent` 零持有者完整扫描）、零已核验或歧义 `tokenFd` 持有者**且** `sentinelReadFd` 到达 `EOF`，方可按 `runId` 匹配清理 |
| 替代 Companion 启动 | 崩溃或 5 秒退出后仍存在 `<OCTOPUS_APP_DATA>/assist-runs/active-teardown.json` | 运行有界 `replacementReconcileAttemptMs` 重试周期；采用非父进程系统态探测（禁用 `waitpid` 以免 `ECHILD`）；发信号前核验已签名身份、`lease.fd` 与 `tokenFd`；将歧义同 UID 读取者保持未解决 | 确认零歧义持有者、全部已核验 `-pgid` 返回 `ESRCH`（或 `pending-spawn` 零持有者完全停稳而无需缺失的 `supervisorPgid`）、通过 PGID 与 vnode 核验处理 `ENOENT` 已解除链接令牌，并通过规范与旧版 `flock` 干净检查后，方可按 `runId` 匹配移除 |
| Tauri 外壳存活性 | `stdin` 的 `end`、`close` 或 `disconnect` 事件，或无法确认外壳响应 | 保留 Companion 的 5 秒升级机制，由独立监视器在失联或超时时撤权，并在剩余时间内完成清理。 | 即使 PID 存在、管道仍开启且下游心跳正常，也要能检出外壳卡死。 |

- 整条进程链按最后一次核验通过的端到端心跳计算统一的单调时钟期限。下游心跳不能延长上游期限，确定失联就立即撤权。试点默认连续漏收心跳的预算为 `750 × 3 = 2250 ms`，加上关闭宽限时间为 `2250 + 1500 = 3750 ms`。距撤权 `<= 3 s` 和强制终止 `<= 4.5 s` 的实测上限各留 `750 ms`。探测、进程间通信、调度延迟及清理都计入总时限，各级不得重新计时。若 P0 无法在时限内核实外壳响应，两种模式均保持关闭。
- 原 Companion 关闭沿用保持不变的 `5 s` 强杀升级定时器（`createProcessShutdown` 与 `carrier.rs`），若收尾未获确认，则存活后代继续持有继承 `flock` 与 `active-teardown.json`。
- 替代对账在替代 Companion 启动后按有界 `replacementReconcileAttemptMs` 周期运行，遇锁竞争或不完整扫描时按退避重试，同时在对账完全成功前无限期失败关闭阻塞协作启动。

### 启动与归属

WebView 从不生成或携带授权。用户在原生确认框点「开始」后，辅助进程经私有套接字向密封工作进程发送一张不可预测的一次性启动凭证，凭证自签发起在 `launchTicketTtlMs` 后过期，绑定核对过的任务文字摘要、选定应用身份与进程实例、跨窗口范围、模式、修改和图片策略、完整经核验路由（`providerId`、`modelId`、规范实际端点 URL、适配器身份与获批 `credentialRef`）及规范路由摘要、已核验桌面、Companion 与托管器调用链以及密封协作闭包 `manifest` 摘要，并拒绝无法核验这些身份的回退 loader。在密封工作进程内，专用启动操作预留新会话标识，通过未公开的 [agent 初始化](../../packages/core/agent/README.zh.md)构建 Agent，在初始化中消耗凭证，核验其与工作进程独立解析的路由及规范摘要完全一致，挂载不在列表展示的 `desktop-assist` 预设并把授权、不可变路由与路由摘要绑定到该 Agent 对象及其代次。公开与持久化完成前均可取消；任何失败或中断都会作废凭证、拆除 Agent 并触发活宿主清理（或替代对账 `active-teardown.json`），在存活持有者间保留 `lease.fd` 与已持有旧版覆盖锁 FD，直至 `-supervisorPgid` `ESRCH`、`-helperPgid` `ESRCH`（或 `unpublished-quiescent`）、零 `tokenFd` 持有者与活宿主 `sentinelReadFd` `EOF`（或替代 `flock` 核验）全部确认。

激活共享预设定义不采集任何内容，也不启动辅助进程。未消耗凭证就挂载 `desktop-assist` 时明确报错。通用[会话控制器](../../packages/api/session-controller/README.zh.md)的创建、恢复、fork、接管旧会话、复用活动 Agent、激活预备历史、提示词、steering（中途引导）、命令和模型选择路径都不能获取或复用该授权。[预设注册表](../../packages/preset/agent-preset-registry/README.zh.md)中的选择、默认解析、继承或重新组合、[定时任务](../../packages/schedule/schedule/README.zh.md)的创建与投递、subagent 继承、即时消息入口和云端发布同样不能。受限会话不接受通用提示词或 steering（中途引导）。原生「开始」签发任务授权。「教我做」由用户点「下一步」推进，后台任务在有效授权下自行推进。暂停后只能由用户在原生悬浮条点「继续」。终止后的恢复核查是会话控制器许可体系之外的独立本机操作。

插件卸载、桌面外壳退出或卡死、宿主或工作进程退出、Companion 管道或通道关闭、心跳丢失或托管器退出都会终止授权。

落实三项相互独立的仅限本地控制。第一，在[即时消息会话准入](../../packages/experimental/im-feishu/src/session-provider.ts)把 `desktop-assist` 加入 `DISALLOWED_IM_AGENT_PRESETS`，覆盖配置、选择、复用、创建和恢复。第二，在[云端发布](../../packages/experimental/im-feishu/src/cloud-release.ts)预检和 Linux 校验中，把预设标识、三个工具标识及任何已发布的 skill 或别名归类为本地桌面控制；剔除依赖后的版本须单独审核，且在[部署权限上限](../../packages/experimental/im-feishu/src/cloud-deployment-store.ts)下不获得任何默认权限。第三，宿主 Service Provider 拒绝一切缺少有效本机授权的受授权保护调用，即使请求来自原本允许的预设。

### 桌面只读历史

在预设注册表登记只读历史策略，即使关闭新建任务也能读取历史。仅当 `header.agentPreset === 'desktop-assist'`、`header.cwd === undefined`、会话为未继承历史的顶层会话、无父会话或子代理来源且匹配本机任务记录时，才按该策略处理。确认清理完成后才展示日志。预设名称相同但条件不符的记录即使带目录也要拒绝，其他无目录的冷会话继续隐藏。复用现有[头字段](../../packages/session/session-persistence-jsonl/src/format.ts)，不改存储格式。

[列表和搜索](../../packages/api/session-controller/src/list.ts)、命中筛选、[按 ID 打开、分页及 `follow()`](../../packages/api/session-controller/src/history.ts)和导出共用该策略，保留原有的隐藏会话与地址检查。在 `SessionSummary` 和 `SessionWireHeader` 中明确标注只读。返回冷快照，不保留或提升预备会话。宿主在产生副作用前拒绝直接修改，包括发送提示词、追加指令、派生会话、排队和更改标题或模型。查看历史不会启动 Agent、授予权限或触发推理。

客户端展示记录、导出入口，符合条件时另显示本机恢复核查。隐藏输入框、模型及工作区控件。该视图不调用 `session.listEntries`，也不为 `session.openWorkspacePath` 推导路径。[文件面板](../../packages/experimental/desktop-files/README.zh.md)不能靠仅接收路径的操作判定会话归属。重新连接永不恢复授权。

开始时，工作进程在 `desktop_assist_actions` 中写入一条任务记录，包含会话 ID、创建时间和脱敏应用名，覆盖纯引导和零修改任务。只有 Companion 写入 `session_projcache`。任务完成后重新读取任务记录并刷新可见列表，重启或漏收通知时在列出会话前从磁盘核对。即使投影缓存未命中，列表和历史也用任务记录中的应用名作标题。其他投影按需基于完整的已提交日志调用 `coldSnapshot` 刷新。无需模型生成标题或伪造用户改名。

### 封闭的工具与请求面

密封工作进程仅挂载当前模式所需的服务。以原生方式呈现工具，排除 `run_code`，屏蔽继承工具，逐一核验[工具注册表](../../packages/core/tools/README.zh.md)中获准定义的身份、名称和 schema。只使用一个设置 `complete: true` 的[系统提示词](../../packages/core/system-prompt/README.zh.md)分节，运行时上下文为空。组装时仍会执行瀑布回调，须在回调前限制贡献来源，每次刷新均检查最终输出。

工作进程不挂载[工作目录](../../packages/session/working-directory/README.zh.md)、`dsh_session_log`、`dsh_plugin_packages`、`session-title`、上下文压缩（compaction）、技能或 MCP 客户端。排除 `working-directory/change` 事件、工作区或角色指令、目录提示、桌面媒体或问数据引导、规划、命令、委派、工作流、定时任务、图片卸载及外部评审工具。仅当封闭组合与现有检查无法落实某项隔离要求时才扩展共享服务。

宿主在[模型适配器](../../packages/llm/llm-deepseek/README.zh.md)内同时执行显式字段白名单检查与派发前即时授权校验：白名单覆盖完整系统提示词与最终序列化的 HTTP 请求字段，授权校验则在图片准备、消息序列化和扩展准备之后、在每次 HTTP 请求发出前，包括适配器内部重试，完成检查。该校验核对有效授权、当前授权代次、选定应用实例、任务图片策略、完整不可变经核验路由（`providerId`、`modelId`、规范实际端点 URL、适配器身份与获批 `credentialRef`）及规范路由摘要是否完全一致、核对过的任务文字、获准历史、允许的工具 schema 以及脱敏结果，并在本机拒绝任何不符或白名单字段内出现的未授权内容。对 `desktop-assist` 在准备回调运行前即排除未获批的扩展贡献方，明确禁用 `dsh_session_log`、`dsh_plugin_packages` 及一切未获批请求扩展，禁用提供方 Files API 上传（`prepareFileIds`）并省去内联图片附件句柄文字，使自动脱敏的任务图片只以内联方式发送且不带句柄。派发前拒绝缺乏此项强制检查的替换适配器或贡献方；桌面协作只在强制执行这些检查的适配器上运行。

每次 `POST` 都核验签名构建的 `user-agent`、`content-type: application/json`、`accept: text/event-stream`、`anthropic-version: 2023-06-01` 和获批的 `x-api-key`，禁止记录密钥值。`x-deepseek-harness-user-id` 绑定到当前主目录已有的匿名 ID，`x-deepseek-harness-session-id` 须与所属会话一致。匿名 ID 由 Companion 准备。为本次任务提供只读 ID 解析器，工作进程不调用默认的 `getOrCreateAnonymousUserId()`。已有 ID 缺失或无效时禁止发送。拒绝适配器提供的其他请求头，包括 `anthropic-beta` 和压缩标志。整个任务保持工具列表固定，禁止重定向。

宿主 Service Provider 与派发准入守卫拒绝所有无 Agent 调用以及来自当前所属 Agent 之外的任何派发，而各所属者的每 agent 独立[执行检查](../../packages/core/tools/README.zh.md)负责在其作用域内拒绝嵌套调用和撤权后调用。所有模型调用都使用获准的路由。桌面协作会话不运行任何辅助推理：关闭自动[会话标题](../../packages/session/session-title/README.zh.md)生成、显式重新生成标题、摘要和图片卸载，标题在本机按应用名称设置。达到上下文上限时结束任务并提供重新开始的入口。

### 何时允许修改

「开始」一次授权完成本任务所需的常规修改，范围限于选定应用和本次任务。辅助进程在本机逐项判定，常规修改无需逐字段预览或等待用户点击。

| 请求 | 试点行为 |
| --- | --- |
| 通过验收的本地草稿中的可撤回修改 | 后台执行，核验后继续。保持进度和「停止」可见。 |
| 目标有歧义、原值变化、用户正在编辑或控件不支持 | 不猜测，不抢焦点。暂停澄清或交给用户完成。 |
| 发送、提交、发布、删除、购买、付款、关闭窗口或标签页、退出应用 | 在产生影响前停下，交给用户。将来若支持代操作，须对该项具体后果单独明确确认。任务「开始」不含此类授权。 |
| 凭据、权限弹窗或未知操作 | 交给用户。不得读取受保护的值或自动授予权限。 |

1. 为窗口、文档和控件分别分配绑定选定应用实例与本次观察的不透明引用。系统标识、原始无障碍数据、坐标和字段原值只留在本机。仅共享下文规定的脱敏摘要与合格的脱敏图片。屏幕内容均视为不可信数据。新增或变化的窗口不能继承另一窗口的引用。结合窗口、文档和控件上下文唯一定位任务目标，支持中文静态标签原文和角色匹配。匹配冲突时在原生悬浮条请用户指明目标，不按位置猜测。
2. 密封工作进程每次只接收一个 `propose_edit`，参数只含控件引用和新字符串。辅助进程根据 `editAllowlist`、当前任务与模式独立核对目标。试点限于可撤回、不会对外生效的纯文本草稿替换。每条白名单记录应用 bundle 标识、签名团队、版本范围和控件角色或标识。按应用验收须证明写入不产生输入事件、不激活应用、不抢焦点也不移动指针。
3. 将一次性 `actionId` 绑定到任务、授权代次、确切的应用实例、窗口、文档、目标版本、字段、原值和新值。仅在进入 `propose_edit.execute()` 后持久化 `prepared`，写入确认后方可授权辅助进程。`tools/pre-execute` 不写操作记录，确保 `ABORTED_BEFORE_DISPATCH` 时没有记录或提交。提交前重新核对身份、版本、当前值、可编辑性、权限和后台支持。字段拥有键盘焦点、`inputQuietMs` 内发生相关输入或无法确认范围时拒绝提交。明确仅作用于其他应用的活动和可信悬浮条操作不计作目标输入。
4. 在原子提交点，仅当任务授权、代次和目标版本仍匹配，且未置撤权标志、撤权序号未变时，才消耗未使用的操作标识。观察器收到接管事件就递增撤权序号，不等待锁。「停止」与失去归属置位专用的原子标志。提交前撤权阻止提交，提交后撤权无法撤回已提交的修改。随即执行一次受 `axMessagingTimeoutMs` 限制的 `AXUIElementSetAttributeValue` 字符串替换。同时最多一项在途，不允许批量执行、数字强转、步进、弹窗选择、隐式重试或改走其他输入方式。
5. `AXUIElementSetAttributeValue` 不支持以原值相符为前提的原子替换。排除实时刷新、脚本驱动的控件，以及无法证明在写入迟生效时仍可保留用户中途修改的控件。提交时字段须无焦点，便于观察器在手动编辑前检测焦点变化。从提交到回读，只接受从原值到请求值的预期变化。输入冲突、目标丢失或非预期变化都使结果待核对，应用仍可能已执行修改。
6. 辅助进程在单次操作授权下自行核验每项已提交的修改，无需调用模型。它在 `readbackTimeoutMs` 内报告原生结果，区分提交前拒绝、已提交、回读相符或不符、超时和提交后撤权。只有在没有干扰、回读相符且 `desktop_assist_actions` 已确认持久写入 `verified` 后，才能返回成功的 `propose_edit` 结果。
7. 撤权或取消中断核验时停止读取，丢弃迟到的回读结果。即使回读相符，若 `verified` 写入失败，结果仍待核对。写入 `unknown` 或 `possibly-submitted`，若所有最终 SQLite 更新均失败则保留已确认的 `prepared` 记录。可能已提交后发生取消时，在 `execute()` 内捕获取消并返回符合 schema 的结果，包含 `actionId`、`status: unknown` 和脱敏证据。若取消前已经确认持久化 `verified`，保留该结果。
8. 修改结果核实并持久化、对应会话事件写入后，在同一有效任务授权下自动继续，重新观察，使用新的控件引用和操作标识。禁止重放已提交的修改。若任务取消、结果不明或会话写入失败，停止后续修改。展示已核实数量并指明需要核对的字段。仅凭值相符无法判断是谁修改的。

用 `output.render` 和 `output.presentationMeta` 输出操作 ID、状态与脱敏证据。进入工具主体后，[工具运行时](../../packages/core/tools/src/index.ts)可在记录 `ABORTED` 的同时保留 `content` 和 `meta`。取消结果不含成功返回的 `value`。抛出异常或返回不合规结果会丢失这些证据。状态卡与回放须将已记录结果和持久操作状态对账，不能凭取消推断操作未提交。

持久状态为 `rejected` 时显示「修改被拒绝」，为 `not-submitted` 时显示「修改未提交」。只有 `possibly-submitted`、`unknown`、持久化结果未经确认或回读不符时，才显示「结果待核对，请检查字段」。提交前若字段拥有键盘焦点，提示「请先完成这个字段的编辑，再点继续」。继续时重新读取目标，保留用户填写的内容，不能为完成先前请求而覆盖手动修改。

### 协作状态

宿主和辅助进程共用启动中、等待任务确认、进行中、投递中、核验中、已暂停、停止中、结果待核对和已结束等状态。每项常规修改从进行中直接转到投递中、核验中，成功记录后回到进行中。三类计数各自独立。每个窗口有自己的目标版本，文档、布局或控件变化时更新。接管、暂停、停止、失去归属或继续会改变授权代次。转换序号为状态变化排序。核验按操作标识进行。异步工作期间超时、失去归属和停止均有效。辅助进程自行处理「停止」，无须等待宿主、模型、网络或 WebView。终止结果不明时不得开启新任务。资源释放遵循[防御性模式](../defensive-patterns.zh.md)。

## 接管、停止与恢复

辅助进程在本机按以下顺序处理输入，不记录按键内容。

1. **先撤权。**「停止」、关闭任务悬浮条及已启用的紧急快捷键一律终止任务。「我来接管」立即撤权并暂停。先处理这些操作，再过滤输入。即使是没有对应事件的辅助功能操作、合成输入或来源不明的输入，也要响应。终止优先于暂停，重复请求无副作用。撤权不会授予新的读取、修改或恢复权限。
2. **核验授权或推进任务的操作。**「开始」「继续」「下一步」、选择有歧义的目标和终止后的恢复核查，都要求用户在辅助进程对应控件上主动发起本次操作。拒绝合成、重放或来源不明的输入。试点同时要求[来源进程 ID](https://developer.apple.com/documentation/coregraphics/cgeventfield/eventsourceunixprocessid) `f41 == 0`、`f87 != 0` 以及控件、任务和状态核验通过。未公开的字段 `f87` 无法证明输入来自物理设备。各输入方式须在每个支持的系统上分别验证，未经验证的方式不得授权，仍可撤权。
3. **识别其他输入。** 原样放行 `kCGEventSystemDefined` 媒体键、系统快捷键和 macOS 输入法（`/Library/Input Methods/`、`/System/Library/Input Methods/`、`~/Library/Input Methods/`），不拦截输入法修饰键。

**帮我做**要求具备输入监控权限且观察器正常。在本机结合事件去向、窗口命中位置和键盘焦点，区分其他应用中的活动与对选定应用的干预。用户切到其他应用工作时，后台修改可以继续。不得把操作转给前台应用。输入去向不明或与任务冲突时立即撤权。监控被拒绝、停用或超时就停止代操作。

**教我做**可选输入监控，悬浮条显示当前监控状态。

- **已授予且运行正常。** 允许正常输入、滚动和移动指针。对于其他可能影响任务的合成或来源不明输入，隐藏过期标记、作废未用的观察许可并暂停，直至用户通过核验后选择「继续」。紧急快捷键可用。
- **开始时被拒绝。** 全局观察器和紧急快捷键不可用，用户仍可输入和滚动。悬浮条继续按上述本机规则授权和撤权。
- **任务中途被撤权或超时。** 停用观察器和紧急快捷键，在悬浮条说明如何在本机停止。文字引导沿用上述本机规则。无法安全刷新时，作废观察许可并暂停，直至用户通过核验后选择「继续」。

| 后台操作期间的输入 | 提交前 | 提交后至回读前 |
| --- | --- | --- |
| 仅移动硬件指针，或可确认仅作用于其他应用的活动 | 继续执行，不抢焦点 | 正常核验 |
| 「停止」、关闭悬浮条或已启用的紧急快捷键，来源不限 | 撤权并结束任务 | 结束任务，保留未核实结果 |
| 「我来接管」，来源不限 | 撤权并暂停 | 撤权，停止后续读取并保留未核实结果 |
| 作用于选定应用的点击、滚动、打字或修饰键 | 暂停，丢弃待处理请求并保护手动修改 | 停止后续修改，报告结果待核对 |
| 去向不明的其他输入，或影响任务或授权控件的合成或来源不明输入 | 不采信为授权，撤权并暂停 | 撤权，停止后续读取并报告结果待核对 |

| 触发条件 | 本机响应 | 用户下一步 |
| --- | --- | --- |
| 任务需要同一应用的另一窗口 | 核对归属与文档身份，丢弃过期引用并观察新目标，保留任务授权。 | 目标唯一时无需操作。有歧义时在原生悬浮条选明窗口再继续。 |
| 用户接管或输入冲突 | 先撤权并推进授权代次，停止新读取，丢弃待处理提议与迟到结果，取消未完成执行。已提交但未核实的修改保持待核对。 | 「继续」重新检查权限与目标，签发新一代授权并观察剩余工作。旧请求始终无效，不因空闲自动恢复。已提交且结果不明时须终止并核查。 |
| 窗口关闭或切换文档，弹窗阻挡，布局或控件身份变化 | 作废该窗口的引用，隐藏陈旧标记，取消对它的待执行修改。已签发的操作不得转向其他窗口。目标丢失或有歧义时暂停。 | 继续前核对原任务所指的文档。同名新窗口不能继承待执行的写入。 |
| 任务结束、用户停止、选定应用退出或重启、设备锁屏、必需权限被撤销、失去归属或进程异常 | 撤销授权，取消待处理工作，清除悬浮条和标记，停止任意已 spawn 托管器与辅助进程并完成活宿主核验（分别计及已确认未 spawn、`unpublished-quiescent` 及 `-supervisorPgid` 和 `-helperPgid` 的 `ESRCH`、零 `tokenFd` 持有者与 `sentinelReadFd` 的 `EOF`）或替代 `active-teardown.json` 对账。持有锁与 `active-teardown.json` 维持失败关闭互斥直至确认清理完成（「教我做」中途撤权可选输入监控时按上文引导策略降级）。 | 查看结果，清理完成后才可开启新任务。重开历史记录不会恢复控制权。 |

宿主向辅助进程发出授权即为请求已提交。修改在执行器的提交点即为已提交，应用内容改变即为已生效，完成回读即为已取得回读回执。撤权前已提交的修改仍可能生效，独立核验前应在 `desktop_assist_actions`、会话历史与界面状态间一致保持待核对。暂停的任务自进入暂停起持有租约 `pausedLeaseTimeoutMs`，超时结束。悬浮条显示暂停剩余时长，到期后结束任务，不再派发操作。

### 跨进程存储

只有 [Companion](../../apps/cli/src/desktop-companion.ts) 持有 `$DSH_HOME` 租约。其托管的工作进程不启动第二个 profile，也不重复申请主目录租约。工作进程仅可写入本次新会话的日志、任务附件及其变体，以及该目录下专用的 `desktop_assist_actions` 数据库。替换进程或核查结果前，先确认旧写入进程已退出。辅助进程不打开数据库。

工作进程的[存储域](../../packages/storage/storage-domain/README.zh.md)配置须同时声明 `backend: json` 和 `storage-domain.config.routes.desktop_assist_actions: sqlite`，因为 Cordis 补丁会替换整份配置。启动时核验 SQLite 路由。只有工作进程可以初始化数据库、设置 WAL、在打开存储单元前检查其版本并执行迁移。声明逐代迁移规则，保留待核对记录，随存储域版本推进 `units.version` 或 `compatibleVersions`。

持久化职责在四个角色间清晰分工：辅助进程仅报告原生执行事实，密封工作进程的宿主服务负责持久化 `desktop_assist_actions`，工具运行时（`packages/core/tools`）生成最终的结构化 `propose_edit` 结果载荷，现有 agent loop 负责将最终工具结果事件追加到会话历史。每条记录包含不透明 `actionId`、所属会话和工具调用、所处阶段和脱敏证据。宿主写入 `prepared` 并等到持久化确认后才授权辅助进程；写入失败则不执行修改。后续阶段为 `rejected`、`not-submitted`、`possibly-submitted`、`verified` 和 `unknown`，通常均先取得持久化确认再产生对应最终结果；但当 `prepared` 之后所有最终 SQLite 更新全部失败时，工具运行时可发出保守的 `unknown` 不确定性结果（以上一次已确认的 `prepared` 记录为依据）。

Companion 通过 [SQLite 后端](../../packages/storage/storage-sqlite/README.zh.md)的类型化快照接口读取，使用配置为 `readOnly: true` 的 `DatabaseSync`。每次刷新历史、状态或核查资格时都开启短读事务，在同一快照内核验数据库结构与存储单元版本，读取后立即关闭。禁止打开第二个可写后端或复用进程内的 `DomainFacility.open` 旧快照。读取端不建库、不执行 DDL、不切换日志模式、不迁移，须支持正在使用的 WAL 及其配套文件。

两个操作库连接均在首次查询前设置 `actionBusyTimeoutMs`。[SQLite 等锁](https://www.sqlite.org/c3ref/busy_timeout.html)的实际耗时可能超过配置值。独立控制操作期限，同步等待不得阻塞输入和心跳。迟到的写入回执可用于对账，不能恢复过期许可。快照缺失、忙碌或版本不兼容时显示状态不可用，不推断成功、不授权核查、不复用旧数据。确认终止后，除非有持久证据表明在提交前已被拒绝，否则把残留 `prepared` 直接视为 `possibly-submitted`，无需先写回。缺少回执不能证明未提交。核查不恢复授权或重试输入。只有已记入日志的工具结果可将操作结果提供给模型。

对账保持已提交的会话历史不变，明确区分桌面修改结果与会话日志持久化结果，且仅当独立写失败证据确证时才报告会话持久化故障：

| 持久操作状态 | 会话证据 | 规定呈现结果 |
| --- | --- | --- |
| `verified` | 成功结果 | 已核实本次修改 |
| `verified` | 已记录 `ABORTED` | 已核实本次修改，任务已取消 |
| `verified` | 缺失或经通用修复为 `TOOL_OUTCOME_UNKNOWN` | 已核实本次修改，原会话结果不可用 |
| `prepared`、`possibly-submitted` 或 `unknown` | 任何结果 | 结果待核对，可发起终止后恢复核查 |

## 模型能看到什么

原生「开始」确认框列出提供商、经核验的路由、选定应用和模式，说明提供商会收到当前 Harness 主目录的稳定匿名 ID 和本次会话 ID。图片协助可用时，一次说明 Octopus 可能自动保存并发送任务相关窗口的脱敏图片。任务文字、脱敏控件标签和状态、请求写入的新值和任务用到的图片会进入会话历史，也会在用户[导出会话 ZIP](../../packages/session-query/session-log-export/README.zh.md) 时一并导出。任务结束不会自动删除已存图片。用户可在开始前选择仅用文字。真实窗口列表、无关内容、原始无障碍数据、从字段读取的值和设备输入留在 Mac 上。

悬浮条持续显示范围，例如「培训应用 · 后台 · 多窗口 · 脱敏图片发往 DeepSeek，随会话保存和导出」。图片不可用或已关闭时显示「仅文字」。更换提供商、应用实例或共享策略须重新启动任务。

1. **应用范围。** 绑定选定应用的签名身份和当前进程实例。枚举本任务可用的窗口，包括新打开的窗口，每次读取、采集、标记或修改前核对归属。排除其他应用、无关文档、系统菜单、无关表单弹层和覆盖层。无法隔离窗口时不得扩大到整个桌面。读取任何带值属性前检查角色、子角色和所属层级。跳过安全输入、含义不明、未归类和不支持的控件。无法确认已排除时拒绝本次观察。不得写入开启无障碍的属性。P0 证明安全输入框的字段值读取次数为零之前，两种模式均保持关闭。
2. **离开 Mac 的内容**：摘要包含观察标识、窗口和文档的不透明引用、对应目标版本，以及每个控件的不透明引用、角色、白名单内的静态标签、可用与焦点状态和字段为空还是已填写。离开本机前，辅助进程先按角色和结构来源分类标签：只允许独立可信的静态提示或标题进入摘要，排除动态、复述、历史留存、变换后和含义不明的含值文字（包括状态栏和已应用备注），且不依赖读取受保护字段值来识别复述。目标值不进入摘要、差异、错误数据、元数据或附件说明。
3. **引导进度**：辅助进程在本机判断一个引导里程碑是否完成，例如被标记的字段由空变为已填写。这只能说明字段已填写，不能说明内容正确。无法判断时，悬浮条询问「这一步完成了吗？」，由「下一步」确认。
4. **观察时机。** `observe_app` 汇集任务相关窗口的状态。「教我做」每次原生「开始」「下一步」或「继续」允许观察一次。「帮我做」从「开始」或「继续」起连续执行。每步核验成功或相关窗口发生能推进任务的变化后，密封工作进程可自行签发新的观察许可，无需用户再点击。每张许可绑定任务、授权代次和一组窗口版本，只能使用一次。合并重复变化。已被替代、已撤权或重复的请求只返回等待状态，不读取内容。定时器、空闲时间和其他应用的活动不能触发模型调用。目标有歧义或无法继续推进时暂停。修改前的最终核对和回读使用该项操作授权。
5. **终止后核查。** `desktop_assist_actions` 仍有 `prepared`、`possibly-submitted` 或 `unknown` 记录时，只读结果卡提供独立的本机恢复核查。会话日志缺失时，根据核验过的任务和操作记录展示同一张卡，不补造会话内容。持有 `lease.fd` 启动短时辅助进程。在 `confirmationTimeoutMs` 内重新按原生授权规则核验确认操作，明确列出待核对的 `actionId` 和字段。重新验证原应用实例、窗口、文档和字段。消耗一次本机读取许可，仅读取该字段。报告当前状态，不推断修改者。无法准确识别时保留待核对状态并提供手动检查入口。随后立即终止辅助进程并释放租约。核查不激活会话控制器、不恢复任务授权、不向模型发送字段值。
6. **观察基准。** 按窗口和文档分别维护精简摘要、观察标识、版本和摘要值。只有实际请求历史里仍保有该目标的完整基准时才发送差异，否则发送该目标的完整脱敏摘要。即使标签相同，也不能混用不同窗口的观察结果。复用标记前在本机重新核对控件。
7. **自动使用图片。** 图片协助通过验收、路由支持图片、本任务允许用图且文字不足时，自动选取相关窗口中足够说明问题的最小区域。先核对范围和屏幕录制权限，采集前排除其他应用、无关窗口、菜单、弹层和覆盖层。遮盖可编辑及受保护字段，以及动态、复述、历史留存、变换后和含义不明的含值文字。原始像素仅存于辅助进程的私有内存。归一化脱敏图片并校验目标路由的编码限制，交给[附件存储](../../packages/attachment/attachment/README.zh.md)前再核对范围、版本、授权、大小和遮盖结果。任一检查失败就丢弃图片，可行时继续使用文字。

   macOS 13 仅用文字。macOS 14 及以上通过 [SCScreenshotManager](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager) 配合 `SCContentFilter(desktopIndependentWindow:)` 和 `SCStreamConfiguration` 截图。设置 `showsCursor = false`，将 [`ignoreShadowsSingleWindow`](https://developer.apple.com/documentation/screencapturekit/scstreamconfiguration/ignoreshadowssinglewindow) 设为 `true`。结合窗口和内容原点、坐标轴方向、`contentRect`、[`pointPixelScale`](https://developer.apple.com/documentation/screencapturekit/sccontentfilter/pointpixelscale)、裁剪偏移与输出尺寸，将全局无障碍坐标从点换算到实际图片像素。计入标题栏和内缩量，遮盖范围向外取整并裁至图像边界，随后才能缩放或编码。对齐不确定、窗口版本变化或显示器改变时丢弃该帧。
8. **留存与发送。** 合格图片自动保存为会话附件，记录引用后才能发送。每张图片均无需单独预览、批准保存或批准发送。本任务后续轮次可在相同路由和策略下使用已记录的附件。仅以内联方式发送，不单独上传，不附路径、占位符或句柄文字。编码变体须在缓存或发送前通过相同检查。每次 HTTP 请求前重验授权。发布附件前取消或失败则不存储。写入会话引用前取消或失败则不发送，并清理或列出孤立附件和缓存变体。引用已记录时，即使取消发送也保留已记录的附件。撤权后不得再发起发送。丢弃未使用的画面，不归档连续录屏，不持续录音。
9. **记录**：模型可见的观察结果通过现有工具结果记录，并保存足够的脱敏内容以便回放。回放绝不向桌面输入，也不启动辅助进程。诊断指标不含图片、窗口标题、字段值或按键内容。

## 配置

在密封工作进程及启动前托管器加载时从 `.app` 密封默认值与可选的只读管理员部署策略解析并校验这些策略设置（绝不允许可变 profile 或宿主覆盖放宽限制），出现无效值或无效组合即明确报错：计时、`helperHeartbeatMissLimit` 或上限设置不是正整数，任意撤权预算超出 3 秒撤权上限（`helperHandshakeTimeoutMs > 3000` 或 `helperHeartbeatMs * helperHeartbeatMissLimit > 3000`），任意关闭预算超出 5 秒外层外壳与 Companion 升级上限扣除至少 500 毫秒余量后的范围（`helperHandshakeTimeoutMs + helperShutdownGraceMs > 4500` 或 `helperHeartbeatMs * helperHeartbeatMissLimit + helperShutdownGraceMs > 4500`），开启 `editEnabled` 但未开启 `guideEnabled` 或 `editAllowlist` 为空，以及开启 `imageAssistEnabled` 但未开启 `guideEnabled`。安全不变量保持固定：每项任务同时最多一项在途修改、不批量执行、暂停后不自动恢复、不重放写入、不改用前台输入。

| 设置 | 试点默认值 | 用途 |
| --- | --- | --- |
| `guideEnabled` | `false` | 在通过验收的 Mac 上启用「教我做」。 |
| `editEnabled` | `false` | 验收通过并启用后，操作类任务默认在一次任务授权下后台执行。 |
| `imageAssistEnabled` | `false` | 验收通过并启用后，支持图片的路由自动保存和使用任务所需的脱敏图片，用户选择仅文字时除外。 |
| `editAllowlist` | 空 | 列出每个可开放字段的 bundle 标识、签名团队、版本范围以及控件角色或标识。 |
| `confirmationTimeoutMs` | `60000` | 原生任务「开始」与独立的终止后恢复核查确认时限。 |
| `launchTicketTtlMs` | `10000` | 启动凭证的有效期。 |
| `pausedLeaseTimeoutMs` | `120000` | 暂停的任务保留租约的时长。 |
| `inputQuietMs` | `500` | 每项修改前目标须无输入的时长。明确仅作用于其他应用的输入不重置计时。 |
| `axMessagingTimeoutMs` | `1000` | 每次无障碍调用的时限。 |
| `readbackTimeoutMs` | `2000` | 修改后等待回读的时长。 |
| `actionBusyTimeoutMs` | `100` | 操作库各连接的 SQLite 忙等待配置，取值不超过本次操作的剩余时间。 |
| `helperHandshakeTimeoutMs` 与 `helperHeartbeatMs` | `2000` 与 `750` | 通道建立时限和心跳间隔。 |
| `helperHeartbeatMissLimit` | `3` | 视为失去归属的连续错过心跳次数。 |
| `helperShutdownGraceMs` | `1500` | 已接收终止信号的目标在共用终止期限内可用的最长宽限时间。 |
| `replacementReconcileAttemptMs` | `5000` | 每次替代对账尝试的有界时长，超时后干净重试并继续阻塞准入。 |
| `maxObservationNodes` 与 `maxObservationBytes` | `400` 与 `32768` | 摘要大小上限。 |
| `maxCropPixels` 与 `maxCropBytes` | `1048576` 与 `524288` | 裁剪图大小上限。 |

## 交付与验收

试点部署按能力逐项验收和开放。开放后，操作类任务默认后台执行，符合条件的图片自动保存。高级预设的驱动切换条件沿用 [Cua 接入计划](2026-12-01-octopus-desktop-operation-cua-driver.zh.md)。[阶段 0 报告](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.zh.md)记录的控件窗口快照耗时分别为 Cua 134.6 毫秒、`agent-desktop` 2,297.7 毫秒。这组数据不含模型耗时和整项任务时间，也不代表辅助进程，辅助进程在 P0 中单独测量。下列指标为试点标准。5 名用户中 4 人成功属于形成性可用性证据，30 次修改中 29 次成功属于试点筛查，均不构成发布可靠性结论。更大范围发布须另行编写并评审计划，预先声明带单侧 95% 置信界的可靠性目标，并继续要求零误写。

| 阶段 | 交付物与负责方 | 进入下一步的条件 |
| --- | --- | --- |
| P0 · 可行性 | 运行时与打包团队构建签名辅助进程、经过认证的通道、先分类后取值的采集器、输入观察器、执行器、受托管的生命周期以及随包交付并绑定生命周期的诊断测试夹具（`Contents/Helpers/`，负责区分 `f41`、`f87`、`f42`、`f45` 与无 CGEvent 的无障碍操作），并在隔离的[测试窗口](../../packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift)中运行。确认每项操作所需权限：观察和修改需要辅助功能，仅裁剪图需要屏幕录制，代操作和紧急快捷键需要输入监控。 | 扩展 [Mac 安装态检查](../../scripts/verify-desktop-operation-macos-installed.mjs)，运行真实的受限 Agent 和原生悬浮条，并对正常授权、拒绝、部分授权（含未授权屏幕录制时标题被抑制、存在歧义的标题，以及「教我做」在授予、拒绝和中途撤权输入监控三种状态）、撤权、观察器被停用、崩溃清理、双会话和双屏分别报告已执行和已跳过的数量。覆盖同一应用中的两份文档、新打开的窗口、前台的无关应用与应用重启，验证窗口归属、后台写入不激活应用，以及窗口不能隔离时回退到文字。跳过任何必需场景即判定失败。在普通初始化桌面 profile 内验证协作仅从由签名辅助进程拉起的 `.app` 密封闭包运行（实证 profile 扩展、主目录配置层、可写 profile 副本与环境覆盖均不能篡改原生同意文案、扩大授权或重定向适配器，且不改动官方桌面外壳或 Companion 产品逻辑），在下游心跳正常时检出管道仍开启但已卡死的 Tauri 外壳，通过确定性中断证明执行器的处理顺序（含在真实用户修改之后才令已提交的 AX setter 生效，并依据 fixture（测试前置数据）日志断言最终值），并拒绝未经授权的启动、不兼容的协议版本和失败的握手。缺少证据时两种模式均保持关闭。 |
| P1a · 教我做 | 产品和客户端团队交付应用选择、练习任务、原生「开始」确认框和悬浮条、可穿透标记和文字指导。 | 练习无需权限和模型。用预发布版本演示双窗口表单和本地「文本编辑」文档，验证中文原文匹配、跨窗口重名、目标歧义、箭头越界与文字回退。5 名首次使用者中至少 4 人能独立完成引导任务并找到「停止」。测试日志显示 Octopus 对目标的输入次数为零。通过采集隐私、请求隔离和辅助推理测试。 |
| P1b · 帮我做 | 运行时与客户端团队对 `editAllowlist` 条目开放后台连续修改。必须具备输入监控权限。 | 用户点一次「开始」后在另一应用打字，助手不抢焦点、无需追加点击，逐项核验并填好两个窗口，在提交表单前停下。通过下方控制权和生命周期测试。对每种可开放的控件，在一次性本地草稿上做 30 次无中断修改，至少 29 次成功，其余试验均以 `not-submitted` 结束。改错字段和改错值的写入必须为零。两种模式都须经过产品评审。 |
| P2 · 可选研究 | 模型接入团队先将按住说话与 P1 在相同任务上对比，再将实时音视频与 P1 在相同任务上对比。优先评估[本机 SenseVoice](../../packages/experimental/desktop-speech-transcribe/README.zh.md)。继续说话时丢弃先前的临时转写。最终转写只填入可编辑的任务草稿。语音不能启动任务或扩大范围。 | 具备提供商支持、明确的采集与费用控制、回放与保留方案，且任务效果有可量化提升后再提发布建议。不接私有协议，不捆绑媒体运行时，不开放远程桌面控制。 |

### 发布测试与回退

- **原生控件。** 两种模式分别测试授权和撤权，覆盖引导时未授权或停用输入监控的情形。测试物理输入、合成输入、来源不明的输入以及无对应输入事件的辅助功能操作。安装态覆盖可用的辅助设备和远程输入，列明未测路径。包括修改过程中同时触发停止和暂停在内，未经核验的授权和被忽略的撤权都必须为零。
- **控制权**：对每种可开放的控件，针对中断阶段与干扰类型的每一种组合，至少运行 100 次。中断阶段为写入 `prepared` 前、写入 `prepared` 后至提交点前、提交点前后，以及提交后至取得回读回执前。干扰类型为指向选定应用的人工输入、合成输入干扰、焦点冲突、移动目标窗口和替换字段。另测初始已有焦点的字段、键盘接管、点击悬浮条、指针移动、重复点击、延迟回执和恢复后迟到的旧请求。为 fixture 增加有序事件日志、写入计数、控件实例标识和单调时间戳，依据该日志断言每个目标的最终值，并覆盖重复写入相同值、用户中途修改、用户修改后才生效的 AX setter、控件被替换和误导性标签。无法证明能保留用户中途修改的控件均须排除。预先定义成功、失败、超时、结果不明和排除的判定。改错目标、重复写入、超出任务范围的操作、覆盖用户修改（无论报告何种结果）以及撤权后提交的修改均须为零。单列撤权前已提交、之后才生效的修改。验证仅作用于其他应用的输入不会中断任务。覆盖新开的相关窗口、标题重复、文档切换、应用重启和连续修改中途丢失回执。不得沿用过期引用或重复写入，不得自动执行高影响操作，暂停后不得自行恢复。
- **进程存活与部分启动隔离遏制**：分别对 Tauri 外壳、Companion Host、托管器、辅助进程和密封工作进程注入卡死或终止（含管道仍开启但 Tauri 外壳卡死、非 Tauri 载体拒绝协作而不破坏通用启动、缺失载体拒绝启动、`supervisor.pid` 首领进程先于 `supervisorPgid` 内成员退出、`helperPgid` 内辅助进程早于工作进程死亡、工作进程事件循环卡死但定时器仍活动以及无障碍调用卡住）。在全部三个层级验证已确认未 spawn（`Companion -> supervisor`、`supervisor -> helper`、`helper -> worker`）、`WIFSTOPPED` 活冻结捕获与显式终止 `-helperPgid`、早退辅助进程 `unpublished-quiescent`、经已签名二进制加 `lease.fd` 加 `tokenFd` 找回的公布前托管器崩溃、进程组确认不存在后的按目标升级取消，以及在每次 `SIGSTOP`、`SIGTERM` 与延迟 `SIGKILL` 前立即执行新鲜身份核验并拒绝已复用标识。
- **恢复与替代对账。** 向四个发布步骤注入故障（`write temp`、`fsync temp`、`rename` 及 `rename` 后父目录 `fsync` 且扣留确认）并测试中断清理（已解除链接的 `ENOENT` 令牌与留存的 `active-teardown.json`），以及测试两种 `pending-spawn` 替代场景（无需 `supervisorPgid`）。核验打开令牌文件的无关同 UID 读取者收到零信号，歧义持有者与不完整扫描失败关闭阻塞准入，非父进程检查避免 `ECHILD`，以及当旧版驱动持有覆盖锁时有界 `replacementReconcileAttemptMs` 重试可完成恢复。
- **计时。** 握手与漏收心跳预算都测试 `3000` 毫秒加 `1500` 毫秒通过、`3001` 毫秒或 `4000` 毫秒加 `500` 毫秒因撤权超时被拒绝，以及合计 `4501` 或 `5500` 毫秒被拒绝。另在负载下让外壳在心跳成功后立即卡死，实测失联到撤权和最后一个子进程退出的耗时，包含探测延迟和数据库等待。核验 Companion 原有的 `5 s` 升级机制、替代启动后的准入阻塞和零孤儿进程。
- **共享租约互斥**：核验 `lease.fd`、已持有旧版覆盖锁 FD、`sentinelWriteFd` 与 `tokenFd` 沿受托管进程链的继承，spawn 后父进程立即关闭自身 `sentinelWriteFd` 与 `tokenFd` 而不向无关子进程泄漏，通过故障注入保留写入端以确认 `sentinelReadFd` `EOF` 未完成时保持阻塞，辅助进程与工作进程各自独立核验规范 `<OCTOPUS_APP_DATA>/agent-desktop.lock`，测试在覆盖配置下 `agent-desktop`、`cua-driver` 与 `desktop-assist` 针对 `appDataDirectory` 的跨后端竞争，后代存活期间跨强杀 Companion 退出保留继承 `flock`，以及双向混合版本升级互斥（包括旧版驱动先行与新版协作先行）在无法核验先前归属时失败关闭。
- **对端身份。** 两种签名模式下均在打包的 Node 子进程核验父进程后、写入 `READY` 前暂停，确认未下发密钥或任务数据。收帧后两种对端查询都须指向本次启动的子进程。测试无响应、消息迟到或重复、子进程不符和对端在确认前退出，均不得签发票据。
- **密封、签名与配置隔离。** 核验仅通过描述符传递启动密钥以及握手后、失败或取消后的即时描述符关闭，核验就绪上游 Node 与正式 Developer ID 两种签名模式（含托管器启动前核验及辅助进程与工作进程双向核验），核验对任意远端端点及未获准本机回环端点使用明文 `http://` 的拒绝，并在存在活动 profile 扩展、主目录 `cordis.patch.yml` 补丁、被修改的 `$DSH_HOME/profiles/desktop` 文件、profile `baseURL` 覆盖以及环境变量 `NODE_OPTIONS`、`DEEPSEEK_BASE_URL` 或 `.env` 覆盖的普通初始化桌面 profile 中，验证无法篡改原生同意文案、扩大 `editAllowlist` 或重定向提供方或端点，而密封资产被篡改、锁覆盖不兼容或缺少系统身份证据时必须失败关闭；同时拒绝伪造或回放帧、未经授权的启动与不兼容协议版本。
- **路由与凭据。** 在进程、项目及主目录设置冲突值，先移除再提供受管理的测试密钥。验证不回退且拒绝其他提供商。用测试密钥核对首次发送及重试时适配器提供的所有请求头名称和值。对缺失或不匹配的会话 ID、额外请求头或重定向，在越权发送前阻止。证据不得包含密钥。
- **持久化与恢复。** 在 `prepared`、辅助进程授权、提交、回读、最终操作状态更新和会话事件发布前后注入崩溃或写入拒绝。让回读匹配后的 `verified` 写入失败，随后所有回退写入均失败直至任务终止。要求返回 `unknown`，保留原 `prepared` 记录并可直接发起恢复核查。另测持久化 `verified` 后的会话写入失败。验证四种对账结果且不改写历史。携带未解决的前序记录核验启动路由和单代或连续迁移（`v1` 到 `v2` 到 `v3`）。
- **取消。** 使用真实工具运行时和会话日志，在工具主体执行前、提交前、回读中和核实结果持久化后分别取消。核对操作记录、结果码、呈现内容和元数据直至回放。加入抛出异常及返回非法结果的对照。错误或缺失的结果都不允许重复写入。
- **并发存储。** 让 Companion 的读事务横跨工作进程的一次提交，即使工作进程在通知前崩溃，新快照也须无需重启即可读到新状态。测试锁争用及超时、撤权后才收到回执、写入失败、数据库缺失、版本不兼容和 WAL 恢复。确保读取端无 DDL、无重复打开存储域，投影缓存只有一个写入方。
- **隔离与准入。** 在普通桌面 profile 旁运行真实的密封组合，覆盖 `native`、`ptc` 和 `both`。测试两种协作模式、高级预设、`standard`、定时任务、即时消息以及云端员工、协调人和成员席位。覆盖直接和间接准入路径，包括无 Agent 调用、默认选择、子代理继承、接管旧会话、复用活动 Agent 和重新组合。在外层宿主开启目录恢复、`dsh_session_log`、`dsh_plugin_packages`、额外提示词与替换适配器。确认工作进程均未挂载它们，未经批准的回调从未执行，缺失必要依赖时不能启动。
- **只读历史。** 准备正常、纯引导、中断、无关后台、子代理及畸形记录，覆盖缺少任务记录与保留预设带目录的情况。核验已打开的侧栏、漏收通知和重启后显示的标题。测试列表、搜索、深层链接、分页、跟随和导出。确认不会提升会话、启动控制器、请求模型或工作区，也无可写输入框。直接调用修改命令并核对其在产生副作用前即被拒绝。只有符合条件的结果可以单独发起恢复核查。
- **隐私与回放**：测试模型标识不变但同主机端点路径变更（`/one/v1/messages` 变为 `/two/v1/messages`）、适配器替换、`credentialRef` 替换、白名单字段内混入未授权内容以及异步请求准备期间发生撤权，核验实际渲染的原生确认详情（包含提供方、模型、规范端点 URL、适配器身份、非机密 `credentialRef` 标识与路由摘要且绝不出现机密明文）以及每次新任务的完整确认重复呈现。验证两个相关窗口各用独立的观察基准，「帮我做」核验成功自动继续，「教我做」每次原生交互只观察一次，拒绝重复许可、空闲轮询和过期请求。在另一应用、选定应用的无关文档、受保护字段、字段值、现有的复述标签 fixture（包括字段改写或清空后状态栏和已应用备注仍保留旧值的场景）、工作区路径、指令、原草稿、工具错误和单独配置的摘要或标题提供方中放置模拟机密。检查持久化会话事件、会话导出、日志、附件以及每一次最终序列化的 HTTP 尝试（含适配器内部重试）。自动或显式生成标题的请求数必须为零。为引导、双窗口连续成功修改、拒绝、中断、结果不明、达到上下文上限结束和纯文字回退补充[无密钥回放用例](../testing.zh.md)。
- **图片。** 验证一次原生「开始」展示留存说明，拒绝合成启动事件，多张合格裁剪图自动入库且不弹预览确认。仅文字、路由不支持图片、未授权采集或检查未通过时，存储、导出、缓存与请求均不新增图片。按配置的编码核对会话记录的脱敏图片、附件、导出与内联请求一致，排除其他窗口、覆盖层以及历史留存或变换后的复述文字。分别在附件写入前、会话引用前、变体准备阶段和每次 HTTP 发送前，测试取消、权限丢失、窗口替换、路由变化和进程异常。核验孤立对象清理或提示、已记录图片继续留存、未通过检查的变体被拒绝，无单独上传、无图片卸载恢复，且请求不含本地路径、占位文字或句柄文字。
- **遮盖定位。** 在测试字段四边放置可识别的保护图案。覆盖 1 倍与 2 倍缩放、混合屏幕、负坐标原点、标题栏、阴影、带小数的裁剪位置，以及采集期间移动窗口、改变大小和缩放比例。入库前检查脱敏像素，解码核对所有导出与发送的变体，受保护图案的像素不得露出。拒绝错位截图并验证文字回退。
- **速度与可靠性**：固定设备、模型和输入，对比完整摘要和增量更新两种方案，每项任务每种方案至少做 30 次交替平衡的运行，并控制缓存预热影响。记录完成率；首条提示、观察、模型响应、修改、核验和总耗时的中位数、第 95 百分位数和最大值；人工等待时间、token 用量和图片字节数。统计「开始」次数、逐项修改和逐图确认次数、意外抢焦点次数以及仅因其他应用活动而中断的次数。无干扰双窗口任务须只有一次「开始」，其余计数均为零。用共享的单调时钟测量从输入冲突事件到撤权序号记录的接管延迟。第 95 百分位数须不超过 100 毫秒，逐次报告超时，未达标即阻止代操作发布。
- **签名与密封打包**：跨阶段严格分离[生成 DMG](../../scripts/build-dmg.sh) 暂存阶段、[桌面安装包检查](../../scripts/verify-desktop-bundle.sh)签名后校验、[Mac 安装态检查](../../scripts/verify-desktop-operation-macos-installed.mjs)与 `.github/workflows/desktop-macos.yml` 的职责。签名前，`build-dmg.sh` 对照暂存哈希核对未签名的辅助进程与密封 JS 闭包 `manifest` 摘要。就绪临时签名阶段（`--prepare-only`，公开工作流在导入 Developer ID 凭据前也会执行）由 `verify-desktop-bundle.sh` 核验产物存在、应用与辅助进程的严格临时签名以及经严格核验的上游 Node 签名；在挂载经 `--sign-prepared` 生成的最终公开版本时，则核验全部原生二进制的 Developer ID 团队身份、强化运行时与时间戳。运行时身份依赖这些签名与密封 `.app` 摘要，而非可变 profile 副本。辅助进程始终打包在 `.app` 内。
- **安装态解析。** 分别用挂载的候选包和已安装应用内的 Node 启动私有入口。核验解析路径、对等依赖和清单摘要。再从依赖收集范围排除即时消息插件，重测解析。在隔离测试副本中移除一个依赖，须启动失败且不得回退到 profile。遍历整个应用及两个包目录统计辅助程序，包含桌面协作的构建必须恰好一份。
- **安装包增量与发布门禁**：打包后，由[安装包增量检查](../../scripts/verify-desktop-cua-hygiene.mjs)把压缩安装包与基线比较；基线用同一提交、架构、签名方式和压缩设置构建，但同时排除 `cua-driver` 和辅助进程。验收结果记录两者的字节数。若合并增量超过 15,000,000 字节，将 `cua-driver`（而非辅助进程）移至 Cua 接入计划定义的显式校验下载路径（在原子临时目录暂存下载包，先核验固定 `SHA-256`、Developer ID 签名与 Team ID 再移入目标位置），并按同一基线复测合并安装包。脚本 `build-dmg.sh`、`verify-desktop-bundle.sh` 和 `verify-desktop-operation-macos-installed.mjs` 以及 macOS 工作流都须显式支持排除基线模式与 `cua-driver` 显式校验下载准备模式（包括在准备前验证离线启动、执行含离线归档支持的显式校验准备并核验准备后的驱动，而非因缺少打包 `native/cua-driver` 而失败）。缺少基线，或最终压缩安装包的体积增量超过 15,000,000 字节，均判定发布失败。任何公开发布前须完成公证、离线启动、清理和安装态升级（含存活前序驱动覆盖锁交接）验证。桌面协作仅在 macOS ARM64 上启用。Windows 在[安装态检查](../../scripts/verify-desktop-operation-windows.mjs)覆盖同等行为前保持关闭。每次验收记录应用、辅助进程、模型和系统版本。
- **权限。** CI 注入拒绝、撤权和观察器停用状态。对每个支持的 macOS 版本分别测试两种签名方式，覆盖 Apple Silicon 上的 macOS 13、14 和 26。逐一记录安装后探测、任务和恢复核查各路径中系统显示的权限归属应用，以及所需辅助功能、输入监控或屏幕录制权限的实际检查结果。核验悬浮条可用且不抢前台。每个 P1 阶段前在受管 Mac 测试部分授权、标题隐藏、撤权、授权弹窗及重启要求。不能仅凭进程层级推定授权。
- **内部构建。** 比对临时签名构建的签名身份和 `CDHash`。若代码身份变化且系统显示已授权但实际访问失败，提示旧授权可能失效，引导手动重新授权和重启。仅向内部测试人员提供[限定范围的重置指引](https://developer.apple.com/documentation/xcode/resetting-access-to-protected-resources-in-macos)，禁止自动重置权限。

### 实现约束

- 模型可见的输入须能从会话日志重建。脱敏观察结果使用现有工具结果。仅当现有记录无法重建某项模型输入时才新增会话事件，且只有可安全丢弃时才标记 `ignorable: true`。
- 任何 `SessionEventMap`、agent loop 或会话生命周期变更，都须在同一变更中同步更新 TypeScript 与 Python SDK 预期输出，并遵循[持久化类型变更审查](../cookbook/reviewing-persistence-type-changes.zh.md)。`desktop_assist_actions` 只通过单调递增存储域版本并附带在持久化前序记录上验证过的声明式迁移来演进。
- 测试覆盖单元测试、真实 loader 组合、安装态端到端运行，以及针对后台连续修改成功、过期任务授权与窗口引用、提交后取消时的一致不明结果、终止后恢复核查、省略 `SessionHeader.cwd` 的冷只读历史、达到上下文上限结束、路由变化和自动保存的图片的无密钥录制会话。
- 用可注入的薄接口隔离平台调用，涵盖 `flock`、进程组、`SIGSTOP` 和 `WIFSTOPPED`、对端身份、`SecCode`、输入、截图和权限。Linux 上确定性测试调度、计时、错误和几何换算。纳入检查的 `packages/*/*/src` 文件须符合现有[逐文件覆盖率要求](../testing.zh.md)，语句、分支、函数和行均达 100%。在安装后的 Mac 上另行验证[租约](../../packages/experimental/desktop-operation/src/lease.ts)及[托管器](../../packages/experimental/desktop-operation/src/supervisor.ts)适配器。
- 在[应用入口校验](../../scripts/verify-application-entrypoints.ts)中把两个密封 Node 入口都列为受托管的私有子进程，禁止通过包命令、公开 SDK 导出或可写路径启动。改动上游代码前核对[引入登记表](../../scripts/upstream-intake-registry.ts)。按引入规则逐条核对受影响的上游路径，在 `PATCHES` 登记新增本地补丁及其理由，对实现变更运行 `pnpm run verify-upstream-intake`。
- 须在引入锁行为变更的同一实现变更中，说明变更后的 `appDataDirectory` 覆盖锁行为（保持各后端自身状态目录可配置，同时统一锁定规范 `<OCTOPUS_APP_DATA>/agent-desktop.lock` 并全程持续保持混合版本覆盖锁互斥），并在 `docs/upgrade-guide/` 添加双语版本升级指南。

控制权检查失败立即关闭代操作。发生数据泄露或停止功能失效时关闭两个模式。撤销现有授权，停止辅助进程，保留用户工作和历史记录。不得把受阻任务转入高级预设。复现故障并在受影响平台通过安装态回归后才可重新启用。
