# 网页操作与上游精选升级实施方案

[English](2026-11-15-browser-operation-and-selected-upstream-plan.md) | 中文

**架构：** browser-operation 提供共享 Host 服务／提供方／工具及服务器 bundle；desktop-browser 增加桌面组成和客户端入口／卡片，各平台独立验收。

**技术栈：** Cordis、TypeScript、React、现有 Tauri/Node 分发流程、原生 agent-browser、Vitest 和浏览器测试。

**状态：** 拟实施顺序。上游引用和源码已于 2026-11-15 核对；本文落盘不代表浏览器功能或上游补丁已实施。

> **实施者说明：** 遵循仓库 AGENTS.md、docs/testing.md 与 dsh-pre-push-checks 技能；外部执行技能可选。

**目标：** 在 macOS／Windows／Linux 交付信息收集与申报草稿填写，首版不执行最终提交或附件上传。

## 概要

默认提供网页操作入口，先用搜索／抓取收集信息，必要时启动隔离浏览器；桌面支持已验证的草稿填写，Linux 首版仅处理公开页面并使用临时会话配置。运行时按需准备，各平台独立验收。

本轮是在分支已接收的 RC1 工作上做精选升级，不整体合并 RC3。已有 [RC1 方案](2026-11-04-upstream-022-rc1-selected-intake.zh.md)继续作为该轮接收范围的参考。

## 目录

- [范围与架构决定](#decisions)
- [用户流程](#journey)
- [上游取舍](#upstream)
- [实施任务](#tasks)
- [验收与交付](#acceptance)
- [开发说明](#dev-note)

<a id="decisions"></a>
## 评审后的范围与实施决定

选择激活方案 A：从符合条件的标准会话开始就注册少量类型化浏览器工具。各轮工具结构保持稳定，打开入口不激活或解除工具遮罩。缺少依赖时通过普通已记录工具结果返回准备指引，浏览器按需启动。该决定不增加激活会话事件；其他新增模型可见数据仍遵循日志规则。已有会话通过正常组成路径恢复，并以真实 Host 验证。

默认分发 **网页操作** 入口和适配器。原生 agent-browser 程序首次使用时下载，其约 18—20 MB 程序和 Chrome 均不放入安装包。工具描述要求静态信息优先使用 web_search／web_fetch。未经明确组成，不把浏览器工具开放给受限的问数／知识或自定义预设。

任务一优先使用现有网页工具：`packages/bundle/web-app/presets/standard.patch.yml` 挂载 tool-web 并启用 fetch；`packages/web/tool-web/src/index.ts` 中 search 默认开启。桌面补丁叠加在 web-app 上。P0 仍须检查安装后的标准预设和实际搜索提供方：源码组成不能证明远程搜索凭据可用。信息收集模板独立于浏览器准备交付，仅在依赖 JS 或明确需要登录的页面使用浏览器。

检测并复用已验证的系统浏览器作为主路径：Windows 优先 Edge，其次 Chrome；macOS 使用 Chrome 或 Edge。不能保证每个 Windows 镜像都有 Edge。始终使用专用配置目录，不使用个人配置。没有合格浏览器时，提供固定版本私有浏览器下载，展示大小和进度。列明实测版本，系统浏览器更新后重新检查兼容性。

P0 必须为各平台固定原生程序和备用私有浏览器确定持续维护、国内可达的镜像地址，其 SHA-256 与已批准原始产物完全一致。检查再分发许可和可用性后选择 OSS／Gitee 或其他运营方控制的地址，不假设镜像已经部署。从国内网络测试下载、有界超时、回退、取消、校验失败及恢复／重试。不因境外域名就断言普遍阻断，也不用本地 Mac 测试宣称国内可用。默认交付首次准备功能前必须完成镜像验证。

U1／U2 是独立升级轨道，完成自己的检查点及局部验证后即可实施；以独立评审提交交付，不等待浏览器 B0／B1／B2。U3、U4 为分别验收的后续工作。Linux 浏览器支持纳入开发，按平台分别验收。缺少 Linux 运行证据不阻塞已独立通过验收的 Mac／Windows 交付。U3 保持独立补丁轨道；B0 必须确认 Linux 浏览器实现是否实际依赖它。

任务三暂缓。在独立设计提交能力前，实查 3—5 个目标门户，覆盖短信、CA 证书、验证码、上传语义和回执核实。填写草稿本身也可能自动保存或发起请求：识别并说明这种行为，采用明确允许的类型化动作，按钮／回车含义不明时停止。“不提交”需要行为测试，不能仅靠提示词。

P0 开始时解决现有 Windows Actions 触发障碍：检查工作流／账户可用性并实际启动运行。需要外部账户操作时，尽早记录确切阻塞；独立工作可以继续，但 Windows 发布验收保持未完成。

B1 必须将 `@deepseek-ai/dsh-browser-use` 与适配器纳入实际解析／运行时闭包，不能只增加 UI 分发条目。注册前检测已有提供方并展示可操作冲突：保留现有提供方，标记本适配器不可用，指引用户在插件／配置中禁用其中一个并重新加载。不自动关闭自定义配置，不允许两个拥有者。测试底层注册表的重复拒绝及默认插件的非致命诊断路径，普通聊天仍可使用。

B0 实施前新建 `.agents/notes/proposed/architecture/2026-11-15-browser-operation-backend.md` 及中文配对，以 proposed 架构 Agent Note 记录持久后端决定，验收后才转入 implemented。候选理由：原生 agent-browser 和带引用的紧凑快照适合小工具封装与跨平台网页任务，但节省 token 和生命周期可靠性尚未实测。B0 使用相同页面／任务，对比现有 Playwright 提供方，记录输出 token、启动、内存、依赖大小和清理结果。满足所有权和产品要求才保留 agent-browser；失败时评审已有提供方替代方案，不降低验收标准。

| 后端 | 体积／快照成本 | 平台与生命周期 | 国内下载／首版取舍 |
| --- | --- | --- | --- |
| agent-browser | 原生程序约 18—20 MB；紧凑引用；token 优势未测 | Mac／Windows／Linux 候选，必须证明脱离进程组的守护进程可清理 | 镜像原生程序，复用系统浏览器，首选候选 |
| Playwright MCP | Node／MCP 依赖，可能额外需要浏览器；测等效快照 token | 已有提供方，仍需验证安装后 Windows 与清理 | 必须检查浏览器程序复用／镜像，备用候选 |
| Chrome DevTools MCP | Node／MCP 依赖，没有已测 token 优势 | 已有 CDP 提供方，外部浏览器所有权待验证 | 需要可用浏览器，明确连接已有浏览器不在首版 |
| Stagehand native | SDK 与浏览器，语义动作需要额外模型配置 | 已有会话资源管理，仍需平台验收 | 不消除运行时下载／配置，首版避免额外模型设置 |
| desktop-operation／agent-desktop | 已有桌面工具目录，截图／辅助功能成本不同 | 当前分支支持 Mac Apple Silicon，共享桌面所有权 | 可作为原生应用补充，不能提供本次跨平台隔离浏览器路径 |

### 固定工具与包所有权

采用 Host 声明的类型化工具定义，转发到固定参数原生 CLI。符合条件的预设组成时工具定义已固定，只有后端进程延迟启动。不通过 agent/created 从 MCP 发现或注入工具。未来若改用 MCP 传输，也必须转发相同 Host 定义并单独决策，不运行时发现结构。每个标准请求最多增加六个工具、1,500 个工具结构／指令 token，使用配置模型的 tokenizer 测量，同时记录字节数。缺少 tokenizer 时明确 token 预算未验证。对比基线与新增录制请求，覆盖冷恢复，不通过测试归一化隐藏结构增量。

新建 `packages/experimental/browser-operation/` 承载共享 Host 服务定义、原生提供方和类型化工具消费者，并提供服务器 bundle 子路径。新建 `packages/experimental/desktop-browser/` 仅负责桌面组成和客户端入口／卡片。共享包不得依赖 React、桌面客户端或 desktop-im。服务器组成依赖共享包；桌面组成依赖共享包与客户端包。三个能力角色一并交付，browser-use 纳入实际解析闭包，测试两类安装闭包。已有提供方冲突仍明确呈现，不导致普通聊天失败。

### Linux 进程与租户所有权

已检查的 IM 示例按租户 socket 设置 Accept=yes 和 MaxConnections=1，不能称该示例允许无限连接。多个租户、配置实例及重启交叠仍需要宿主机总上限。DSH_IM_TENANT_ID 和已认证 DSH_IM_OPERATOR_IDS 由管理员配置，模型输入不能选择。入口连接断开会取消租户工作、关闭浏览器并使页面引用失效；冷恢复启动新浏览器，并告知页面状态已丢失。

B0 必须验证跨服务实例的宿主机计数租约，以 flock 支持的原子槽位获取和管理员配置的跨 UID 权限实现，或使用特权租约代理。每个隔离用户各自一个目录不能形成全机上限。默认宿主机最多两个浏览器、每租户一个；不设置无限等待队列，繁忙时返回重试指引。记录进程启动身份和系统启动身份以核对失效租约；自有后代退出前不释放槽位。验证竞争进程和不同租户 UID 不能超额、抢占租约或读取其他租户配置。

拟采用的可配置默认值：空闲 120 秒回收、动作超时 30 秒、任务期限 300 秒、每租户配置目录配额 256 MiB、浏览器内存预算 512 MiB。这些是初始预算，不是 Chrome 实测用量。B0 选择并证明跨租户全部实例的执行机制，包括共享租户 slice／cgroup 和兼容的服务 MemoryMax／TasksMax；单实例 MemoryMax 不等于租户总配额。部署预算须包含 DSH 本身开销。环境无法执行配置预算时，该平台保持未验证。崩溃后核对配额和租约，进程退出后才删除临时配置。

P0 记录部署的 socket／unit 设置、KillMode=control-group、TimeoutStopSec、cgroup 归属和真实服务用户。systemd 进程组终止仅为关停兜底，不能替代存活实例中的单会话清理。证明 unit 超时前有序关闭，以及强制关闭实例时脱离进程组的后代也退出。Docker／Podman 部署需等效的自有容器清理、足够且明确配置的 /dev/shm、init／僵尸进程回收及资源限制；实测运行行为，不假设 systemd 示例直接适用。

### Linux 登录、环境与 IM 体验

首版 Linux 按租户／操作员／会话创建临时配置，仅服务身份可访问，不复用保存的登录态、不导入 Cookie、不共享租户凭据。需要登录的站点首版不可用，不由操作者输入其他用户凭据。识别登录墙后返回限制，不自动尝试登录。后续认证浏览器需先设计操作员 ID 所有权；增加 VNC／Xvfb 或新端口前，优先评估经过认证的 DSH Web Host 视口／输入转发。桌面专用配置登录仍单独验证。

P0 检查可执行文件解析是否落到 snap 启动器，并在真实 systemd 用户下测试：发现 Chromium 启动器不等于有兼容浏览器。检查发行版相关 AppArmor／用户命名空间拒绝；适用时由管理员评审固定程序的 AppArmor 策略作为修复候选，不使用 --no-sandbox 或全局关闭保护。记录内核、libc、缺库、沙箱支持、架构、共享内存、init 及可用磁盘／内存。方案评审期间不修改宿主机策略。

使用现有已认证 IM 入口和发件箱。准入时回复，重要阶段变化时更新，运行期间最多每 30 秒一次；采用配置的 300 秒期限，支持取消，超时时报告清理状态。最终文字包含结果（已收集／草稿／受阻／失败／未核实）、来源链接、用户可访问的产物位置、限制和下一步。不把服务器私有路径当下载链接。通过现有投递机制限流／去重，区分已排队与已送达。

截图投递尚未验证：B2 必须查明现有桥接的附件路径，并执行已授权的真实飞书图片测试。不支持时，仅在已验证的情况下提供文字加认证 Web 产物链接，否则说明截图保留服务器端且未送达。不倾倒 base64、不使用公开文件链接、不声称用户已收到附件。纯文字完成路径仍可独立验证。

### 草稿动作与请求策略

B0.5 采用多层约束：表单内不允许 Enter；拒绝 type=submit／image 及标签匹配 提交／确认／申报／submit／confirm 的动作，包含祖先表单和无障碍标签；含义不明的动作拒绝。仅允许目标明确校验的类型化导航、观察和字段编辑。标签本身不能证明安全。

导航或编辑前安装请求拦截，覆盖非 GET／HEAD 文档请求及 fetch／XHR，并禁止不支持的请求通道，如 WebSocket／WebTransport 和无法观察的 service-worker 流量。发送前中止不允许请求，包含自动保存；验证重定向、弹窗、框架和 sendBeacon 路径。发送后监控只用于诊断，不能撤销外部写入。B0 必须证明选定 CLI／后端能执行该策略；不能执行时，浏览器填表不可用，任务二仅生成本地草稿。不静默开放原始 CDP／eval 绕过封装限制。

用对抗性本地服务器测试标签无害但通过 fetch 写入的按钮、Enter 提交、自动保存、beacon、iframe、弹窗和 service-worker 变体。断言服务端收到的不允许写入为零，不能只看界面报告已停止。GET 请求也可能有副作用，网站行为可能超出预期；用户文案必须说明这是尽力防护的草稿模式，不保证零外部变化。在线填表验收限定为已评估门户，未知门户仅生成本地草稿。首版助手不主动执行最终提交或上传的产品规则保持不变。

<a id="journey"></a>
## 用户流程

### 入口与任务适配

通过 `conversation.hero.capabilities.item` 在现有知识、数据、内容入口旁增加本地化能力项；在已有对话能力菜单中提供可达入口。保留主对话，可选侧栏展示浏览器进度、产物和需要用户处理的事项。

| 任务 | 用户提供 | 可见结果 | 确认节点 |
| --- | --- | --- | --- |
| 收集资助／项目信息 | 主题、地区和时间范围 | 含原始链接、采集日期和缺失字段的对比清单 | 澄清资格歧义，不编造适配评分 |
| 准备申报草稿 | 网站和本地项目资料 | 逐字段草稿与待补问题 | 首版始终不执行最终提交；确认页面自动保存行为 |

模板生成可读提示词，保留当前文件夹、模型和任务。打开菜单不会自动发送提示词或切换预设。普通浏览器操作不需要第二套模型 API Key。

首次使用状态为：未准备 → 检查中 → 准备中 → 可用，并明确展示失败／取消后的恢复方式。用户从能力入口发起准备，使用固定安装配方，失败后保留草稿。安装权限遵循当前会话模式；说明完全访问模式可能不再弹出安装确认。不提供任意软件包／安装参数工具。

桌面需要登录时由本人在专用浏览器中操作；保留登录须明确选择并完成存储验证。Linux 首版不支持登录页面。任何平台都不自动导入个人配置或 Cookie。

<a id="upstream"></a>
## 上游取舍

### 已核对版本

| 来源 | 候选版本 | 核对结果 |
| --- | --- | --- |
| DeepSeek Harness | `dsh-v0.2.2-rc.3`，11 月 13 日发布 | 最新预发布版；RC1 → RC3 有 1,574 个提交、4,721 个文件变化 |
| agent-browser | `v0.43.0`，11 月 12 日发布 | 本次接入的稳定发布候选；源码与各平台产物一起固定 |
| 分支登记表 | `UPSTREAM_PIN = dsh-v0.2.1-alpha.1` | 已采用 RC1 精选回移，保留该基础版本 |

来源：[Harness RC3 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.3)、[RC2 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.2)、[agent-browser 发布说明](https://github.com/vercel-labs/agent-browser/releases/tag/v0.43.0)。抓取身份和补丁候选记入 `.plans/browser-operation-2026-11-15/upstream-evidence.json`；实施基线变化时重新核对。

RC1 → RC3 未直接修改现有浏览器 MCP 提供方／运行时的主要实现，因此本次接入没有已确认的完整核心迁移前置条件。如果适配验证发现缺少当前 API，再单独评估。

### 精选升级

| 项目 | 决定 | 实施范围与验收 |
| --- | --- | --- |
| U1：原型键文件名导致图标查找异常 | 纳入 | 适配 `FileTypeIcon.tsx`、`code-file-types.ts`、`file-type-icon.client.spec.tsx` 的 Map 查找与测试；`constructor` 等文件名显示不崩溃 |
| U2：pi-ai 网关错误分类 | 纳入 | 在 `llm-pi-ai/src/stream.ts`、`tests/convert.spec.ts` 适配首部 HTTP 状态分类；正文包含 401 的 500 响应仍为服务端失败，保留分支现有错误类型 |
| Team／Subagent 重构和生命周期迁移 | 独立项目 | 保留常驻团队与已发布会话行为，不随插件做局部迁移 |
| 动态 MCP 管理器和 UI API 重写 | 暂缓 | 从现有 MCP／客户端接口接入，不自动改名管理器或迁移插槽 |
| Electron 更新器、上游 CUA、账户／策略默认项 | 不纳入 | 不符合本 Tauri 分支的所有权和分发方式 |
| 默认搜索／网络策略、Worktree 清理、Office 解析 | 分别决策 | 本轮不改变默认联网策略、不自动删除目录、不重复加入文档运行时 |

每个接收修复单独登记到 `scripts/upstream-intake-registry.ts` 的 BackportEntry：`sourceTag: 'dsh-v0.2.2-rc.3'`、不变的 alpha 基础版本、来源文件与导入／适配分类。不推进 `UPSTREAM_PIN`，不把产品标成 RC3，不批量复制包。当前 Node 下限 `>=24.9.0` 已与标签一致，不因版本对齐而强制升级 pnpm。

<a id="tasks"></a>
## 实施任务

以下标为新建的路径均为拟新增文件。每项任务先写会失败的行为测试，再运行局部检查、实现、验证，仅提交已评审的文件。前置验证通过后才进入依赖任务；缺少平台证据不能用跳过测试冒充通过。

### P0：保留基线并固定输入

**文件：** 新建 `.plans/browser-operation-2026-11-15/checkpoint.json`、`baseline.md`、`upstream-evidence.json`、`compatibility.md`；检查 `scripts/desktop-profile-plugins.json`、`scripts/desktop-bundled-skills.json` 和上游登记表。

1. 记录 HEAD、分支、文件状态、安装包身份和现有预设组成。保留无关的演示／对比文档改动及 `scripts/desktop-macos-preparation.ts`；先列明纳入清单，再建立可评审检查点和独立实施工作树。

2. 固定发布标签源码、产物链接、SHA-256、许可证和支持平台。按发布标签重新核对守护进程、MCP 目标覆盖和安装器行为：较新主干的观察只能作为待验证问题，不能当作发布版保证。

3. 运行并记录现有浏览器／运行时、分发和预设的局部基线测试。记录 GitHub Actions 是否能触发：最近一次 Windows 触发返回 “Actions has been disabled for this repository”；必须实际启动新运行后才能承诺 EXE 正在构建。

**完成条件：** 基线可复现、用户改动保留、依赖候选不可变、已有失败单独记录。P0 不覆盖安装包或迁移核心。

### U：接收范围明确的上游修复

**文件：** U1 位于 `packages/client/ui-primitives/`；U2 位于 `packages/llm/llm-pi-ai/`；同步各自 README 双语页、局部测试及 `scripts/upstream-intake-registry.ts`。确切来源提交见证据文件。

1. U1、U2 分别基于当前 API 实施。U1 测普通名称、原型键名称和未知类型；U2 测首部 500／502 但正文含误导性 400／401、真实 401、429 以及未分类状态。

2. 运行所属局部测试及 `pnpm run verify-upstream-intake`，只登记已接收的修复。U4 明确记为已有等效实现、满足前置后接收或暂缓。任何外部可感知的不兼容变化立即按升级指南流程记录。

**完成条件：** U1／U2 分别通过所属测试和上游登记检查，可独立交付。U3 另开 Linux 专项，限定 subprocess-local 的 linux-execve、linux-scope、process-inspector、runner-launch、runner-protocol、spawn-runner、spawn 及所属测试；来源补丁组见证据文件，按完整依赖闭包评审。U4 另做现有输入重试语义对比，不混入浏览器实现。

### B0：验证组成、权限与进程所有权

**文件：** 阅读 `packages/browser-use/browser-use/src/`、`packages/experimental/browser-use-runtime/src/`、两个浏览器 MCP 提供方和 `packages/experimental/desktop-operation/`；在 `packages/experimental/browser-operation/tests/` 新建资格验证测试，决策记入 `compatibility.md`。生命周期实现前阅读架构与防御规则。

1. 用真实 Host 验证方案 A：标准会话从创建起包含固定工具，缺依赖时返回已记录的准备指引，准备成功后的下一次调用启动浏览器。验证冷恢复已有会话、受限预设隔离及模型／草稿保留；不通过 agent/created 动态追加 MCP 工具。

2. 按上述固定工具决定实现 Host 定义到固定参数 CLI 的调用，模型覆盖 session、namespace、profile、executable 或任意附加参数时在启动前拒绝。

3. 用真实进程测试 CLI → 脱离子进程组的守护进程 → 浏览器的所有权。覆盖启动／动作中取消、超时、卸载插件、关闭会话和退出应用，记录后代进程身份并确认自有进程退出。单独确认无关的用户浏览器存活。仅 CLI promise 结束不算通过。

4. 验证按明确归属关闭及崩溃恢复，不按裸进程名终止或全局 close-all。内部前台／监督标记在验证前只能作为候选。没有受支持路径满足清理要求时，保持适配器不可用并记录上游缺口，不能默认交付泄漏的守护进程。

5. 执行上述草稿动作与请求策略，完成对抗页面和发送前拦截验证；不能完整执行时只交付本地草稿。

**完成条件：** 调用路径确定，有真实 Host 组成轨迹、隔离／权限测试和目标平台原生进程证据。发布版行为未知时记为未通过验证，不能靠假设补齐。

### B1：实现轻量浏览器插件与按需准备

**新建文件：** `packages/experimental/browser-operation/package.json`、`cordis.patch.yml`、`src/index.ts`、`config.ts`、`runtime.ts`、`runner.ts`、`installer.ts`、`tools.ts`、`presentation.ts`、`dependency-lock.json`、README 双语页及所属测试。这是仅 Host 的共享包，提供服务／提供方／工具及服务器 bundle 子路径；桌面客户端包单独负责 Host／Client 双侧桌面 bundle。

1. 明确提供方／服务／消费者的所有权，校验并发、时限、输出限制、运行时位置等配置。已验证时复用 `SessionResources`。一个 DSH 会话绑定一个带类型标识的浏览器身份；同会话动作串行，不同会话隔离。

2. 实现任务所需的最小类型化工具：导航、快照／定位、点击／填写／选择、截图及按归属关闭。相关页面变化后刷新元素引用。观察结果可由会话日志重建，限制大输出并溢写，截图使用附件；结果和诊断不包含秘密。

3. 优先使用插件自有运行时；管理员覆盖必须明确且验证合格。执行前核验固定平台产物，原子安装，失败时保留可用旧运行时。优先使用兼容的已有浏览器程序加专用配置目录；否则准备固定版本的私有浏览器。上游安装器的最新浏览器解析不能作为可复现安装配方。

4. 阅读 `agent-reach/src/installer.ts`、`setup.ts`、`runtime-lock.ts`、`installation-record.ts` 复用准备方式，不复制无关平台目录。并发安装加锁、清理失败暂存目录并允许重试。缺依赖时入口仍可见，普通启动不下载依赖。

5. 测试校验和不符时执行前拒绝、准备中断、离线启动、提供方占用、双会话隔离、释放再获取。运行时／配置版本在会话日志之外维护；新增持久类型或事件必须走规定评审迁移流程。不承诺冷恢复会话时恢复浏览器页面。

**完成条件：** 启动不拉起浏览器、依赖固定并核验、任务工具遵循现有权限、生命周期验证通过、准备与恢复方式有文档。

### B2：实现入口、任务模板与清晰反馈

**新建文件：** `desktop-browser/src/client/index.ts`、`BrowserOperationEntry.tsx`、`BrowserOperationCard.tsx`、`locales.ts`、CSS 与客户端测试；`apps/web/tests/browser-operation.snapshot.ts`、`browser-operation.e2e.ts`。**修改：** `scripts/desktop-profile-plugins.json`、实际依赖闭包需要的解析清单；只有新增精选任务技能时才修改现有技能清单。

1. 通过已有能力插槽组成入口，参考 `desktop-ask-data/src/client/AskDataChip.tsx` 与 `desktop-media/src/client/CreationShortcuts.tsx`。不改官方桌面壳和伴随进程的产品逻辑。验证新旧会话、窄窗口、键盘访问及字典拥有的中文文案。

2. 实现前述两个任务模板，拟执行动作可检查，所需输入明确。展示真实状态：准备中、操作中、等待登录／决策、完成、失败或结果不明。已填写表单只代表草稿，不代表已提交申请；展示检测到的自动保存副作用。

3. 经真实 Host 控制器新增无 Key 录制回放，覆盖请求 → 页面观察 → 用户决策 → 最终结果。导出／日志内容如实回放；仅存储在服务中的问题状态，卡片测试必须从实际远程服务获取。确需付费重录时，需适用且有预算边界的授权。

4. 对真实本地网站测试入口，提供搜索、表单草稿及表单自动保存页面。监听回环地址端口 0，每次测试后清理。使用真实原生浏览器，不手工挂载假回调；区分本地网站行为证据与已授权真实网站草稿检查。

**完成条件：** 普通用户无需配置后端即可发现并开始两个任务；缺依赖和人工决策原地解释，已有助手仍可用。

<a id="acceptance"></a>
## 验收与交付

### 必需证据

| 范围 | 必需证据 |
| --- | --- |
| 上游 | U1／U2 独立测试、逐项登记，无意外核心／Team 迁移 |
| 所有权 | 取消／超时／卸载／关停时真实后代进程退出，崩溃核对及无关用户浏览器存活 |
| 权限 | 目标覆盖在启动前拒绝，禁止附件上传、任意文件访问和最终提交，不导入个人会话 |
| 模型／用户输出 | 无 Key 的真实 Host 会话回放、正确工具卡片、真实信息收集／草稿状态 |
| 产品入口 | 新旧会话、首次失败／重试、两个任务、保留自定义模型、不泄漏工具 |
| 分发 | Mac／Windows 安装后的预设闭包与 Linux 服务预设闭包；缺依赖／恢复、不捆绑浏览器 |
| 资源 | 新旧安装包大小、首次下载／磁盘成本、启动影响、残留进程数 |

计划验证包括所属 Vitest 局部测试、指定会话回放和浏览器用例、`pnpm run typecheck`、`pnpm run verify-client-ui-i18n`、`pnpm run verify-upstream-intake`、`pnpm run test:docs`、相关构建／包检查及仓库推送前流程。实施时记录实际命令与结果；本清单不是测试通过报告。

计划执行命令（实施前不会被计为通过）：

```sh
pnpm exec vitest run packages/client/ui-primitives/tests/file-type-icon.client.spec.tsx
pnpm exec vitest run packages/llm/llm-pi-ai/tests/convert.spec.ts packages/llm/llm-pi-ai/tests/adapter.spec.ts
pnpm exec vitest run packages/experimental/browser-operation/tests packages/experimental/desktop-browser/tests
pnpm run test:snapshot -t browser-operation
pnpm run verify-client-ui-i18n
pnpm run verify-upstream-intake
```

缺少 agent-browser／浏览器程序或目标原生平台不可用时，明确记录验证不完整。单元测试可用类型化夹具；生命周期和安装后验收不能用模拟进程清理、放宽超时或跳过测试代替。

### 发布顺序与限制

顺序：独立 U1／U2 升级；P0 含下载／Actions 就绪 → 现有网页工具上的任务一及 B0 分平台验证 → B1 → B2 双任务入口 → 安装后验收。B0 决定调用／监督机制，激活方案 A 在这里已经确定。

区分平台程序大小与安装包增量：发布产物每个约 18—20 MB，接入后的安装包变化另测，浏览器下载是额外首次成本。明确保存平台产物、许可证和回滚记录，不把所有架构或 Chrome 打进每个 DMG／EXE。

源码评审及相关测试通过后，只提交推送本项目文件。使用现有 DMG 流程与真实 GitHub Windows 运行打包，验证哈希及安装行为，再替换标准 `dist/octopus_DSH.dmg`／`dist/octopus_DSH_Setup.exe`。有效替代产物存在后，才删除旧产物及本项目工作树。Actions 触发受阻时，Windows 交付仍未完成。

### 仍需证据才能确定的事项

仍需证明：固定 CLI 的发送前请求控制、跨 UID 全机租约与租户配额、各平台实际资源用量、国内镜像可用性、IM 图片投递。B0 未通过的能力保持禁用；Linux 环境不可用可记录已实现但运行未验证，不能豁免已发现的生命周期或隔离缺陷。

<a id="dev-note"></a>
## 开发说明

本文为跨包工作的阶段性实施方案，描述拟开展的工作。交付后由各包 README 负责现状，由上游登记表负责已接收差异。中英文配对登记，不增加翻译排除项。
