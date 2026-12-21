---
description: "Octopus 本地桌面项目空间：按 WorkspaceId 隔离的 SQLite 计划库、可选安全 PROJECT_PLAN.md 导出、常驻 @ 输入框与四视图界面。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-project-workspace

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-desktop-project-workspace` 为桌面配置实现了 `ctx.projectWorkspaces`。它在 `$DSH_HOME/project-workspaces/` 下按 `WorkspaceId` 维护独立的 SQLite 数据库以持久化离线本地项目配置、事务型计划卡片、动态记录和项目会话索引，向 `ctx.tools` 注册 `project_plan_query` 与 `project_plan_mutate`，通过真实 `ctx.askKnowledge` 挂载有序多知识库，并在保持首页零弹窗的前提下向 `sidebar.panellist` 与按需加载的 `main` 槽位挂载四视图项目空间、右侧项目配置栏、已加入云端项目发现、本地/云端常驻 `@` 输入框、按需云端资产（显式记录权威资产库 `sourceAudienceScope`）、私有派单、摘要绑定交接确认与内容复审申请，所有负责人审批均统一汇入单一项目审批收件箱且不对普通成员暴露任何重复审批队列或 SSH 入口。

## 目录

- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

间接通过不可变的 `project-workspace:bundle` 系统提示分段、必需的 `project-workspace:mentions` 运行时上下文，以及与本地 SQLite 计划库共享存储的事务型 `project_plan_query` 与 `project_plan_mutate` 工具影响模型体验。

#### KV Cache 影响

项目指令与已解析技能正文在会话创建时冻结进 `project/session-bound` 并渲染于静态系统提示分段，确保多轮前缀稳定；已解析 `@` 引用正文通过尾部运行时上下文分段传入。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **本地与云端日程范围** — 云端项目定时任务、执行与投递历史、租户调度上限及最小权限项目专用代理执行身份状态展示在云端项目右侧配置栏的「定时与身份」标签页中：指定项目负责人凭一次性 Ed25519 `actionProof` 与系统原生确认完成创建、编辑、接收人重绑（含因接收人漂移挂起的任务）、目标选择、租户上限内的周期与步数/重试/Token 预算配置、暂停/恢复、触发、停用与核销且无需宿主机 SSH 管理权限，普通成员仅见只读视图；本地会话提醒继续由侧边栏“日程”面板管理；已打开的云端项目面板通过单飞同步循环在配置的 `projectSyncFreshnessMs`（默认 `5000`）时限内有界自动同步并支持手动「立即同步」以对账计划、资产、动态与定时状态且不覆盖本地草稿；离线本地工作区在未加入云端组织时保持完整独立运行。定时投递的真实外部接收人签收仍为独立未运行平台门禁。
- **不自动覆写外部编辑** — `PROJECT_PLAN.md` 导出默认关闭，拒绝符号链接与路径逃逸，检测到外部修改时暂停并等待用户明确选择合并或覆盖。

<a id="dev-note"></a>
### 开发备注

所有工作区身份均通过 `ctx.workspaceRegistry` 解析；移除工作区不会删除用户本地文件，重新添加同一目录会分配全新的 `WorkspaceId` 并隔离项目状态。按工作区隔离的 SQLite 存储（`PROJECT_WORKSPACE_SCHEMA_VERSION = 4`，统一包含 `staged_project_sessions`、`session_credential_scopes`、`session_delegated_children` 与 `workspace_disclosure_state` 表；原地单事务原子升级在写锁内重新核验 `PRAGMA user_version` 后同时支持 `v1`、两种互不兼容的 `v2` 布局——暂存标题 `v2` 与披露作用域 `v2`——以及带标题意图的 `v3`，对暂存标题 `v2` 的既有暂存行保守标记 `has_explicit_title = 1` 并保持与新建一致的 `DEFAULT 0` 列定义，原样保留 `v3` 的显式／隐式标题区分与披露作用域 `v2` 的协作作用域／委派子会话／代次／污点记录，已初始化的 `v4` 库只读打开时不取写锁，并原样拒绝更高未支持版本）与 `_meta/cloud-disclosure.sqlite`（`CLOUD_DISCLOSURE_SCHEMA_VERSION = 1`）跨冷启动持久化协作模式（`collaborative` 或 `cloud_project`）、代次计数、已批准共享凭据引用、委派子会话关联，以及携带权威 `sourceAudienceScope` 的已下载云端续作资产记录。本地与已绑定本地任务视图中的显式「进入协作」与「转入云端协作」操作负责发起协作切换（绝不通过视图切换或目录选择隐式推断），在切换时向在途 `llm/stream`、`tools/execute` 与委派子代理席位传播中止信号，同时保持宿主模型鉴权（`runAsModelProviderAuth`）不受污染。已加入云端项目直接展示于桌面首页侧边栏（向 `sidebar.panellist` 注册并配对按需加载的 `main` 面板，保持首页 `activePanelId === null` 且启动零弹窗、零首屏浮层，并通过按需 `shell.overlay` 轻提示在跳转会话卸载后完整保留反馈），在启动、重连、设置页接入或发布变更（`CLOUD_ENROLLMENT_CHANGED_EVENT`）、离开设置页、窗口聚焦、切换后延迟写撤销／断连、项目移除与切换租户或成员时响应式刷新，并严格按 `(tenantId, memberId, projectCode)` 隔离草稿、本地目录绑定、重试 ID 与在途响应，同时防止迟到回调重建已清理作用域的草稿。云端进行中派单围绕即时持久化 `running` 回执提供仅在打开时生效的有界自动轮询、显式刷新/取消控件及首包丢失重试对账；资产视图通过多行 `<textarea>` 原样保留多行 Markdown（含空行与末尾换行符），并提供受限单文件本地选择与原始字节上传（`.md`、`.txt`、`.csv`、`.json`、`.pdf`、`.xlsx`，最大 25 MiB，无目录同步）以及无歧义已下载续作选择器（`listDownloadedCloudContinuations`，仅核验已记录于 `_meta/cloud-disclosure.sqlite` 的直接非符号链接路径并做 TOCTOU 摘要绑定），在文件未修改时同样保留各来源项目与已记录披露范围（`narrow` 或 `project_members`，含私密任务交付物），对跨项目共享或扩大范围强制要求来源项目在任负责人绑定摘要、目标项目与范围的显式放行并独立要求本地编辑的负责人复审，在传输前确认中清晰说明资产库成员可见范围与后续披露范围控制、在范围变更时刷新审批匹配，在传输前安全闭合拒绝间接符号链接路径与无法核验来源的浏览器同名文件冲突且绝不将目标资产路径误作本地来源，在切换项目或身份时清理待传选择，并展示摘要绑定交接与内容复审申请并引导至统一项目审批收件箱，不渲染任何重复负责人队列。私密卡片、私密会话与私密链接均会从 `'shared'` 投影、导出快照与 `PROJECT_PLAN.md` 中严格剔除。已注册目录内的普通会话与纳入工作区的既有顶层会话均按活跃未归档 `WorkspaceId` 成员关系出现在本地拥有者会话列表中（首次绑定前为 `bundleRevision: null`、不可变私密、拒绝 `isPrivate: false` 且不改写存储），而未挂载、已解绑、已归档、委派子代理或已移除工作区的会话保持严格剔除，绝不重新归属。在线会话标题通过仅限宿主的 `projectAdoptedTitle` 会话投影在内存中同步折叠（跨已恢复会话与分叉保留显式重命名、自动标题与首条提问且无需重读磁盘）；冷态挂载后登记与对账区分不可读历史与真正空白会话，在日志不可读时延迟登记而不写入未经核验的回退标题或幽灵活动，保留工作区成员关系以便重试或对账，并在异步读取或持久追加期间同步采纳实时重命名。普通自动绑定会忽略已删除的问知识资料库并在 `agent/created` 抛出持久化失败，仅在 `workspace.attachSession` 提交后将已播种的用户分叉（含冷子代理分叉）写入 `project_sessions` 与活动记录（热／冷重新挂载时保留既有提交标题与时间戳，热／冷分叉记录对称元数据，锁争用导致延迟的索引会在解锁或重启后补齐），并将父会话当前生效的有序问知识资料库同步至未播种与已播种的委派子代理（未挂载 `ctx.askKnowledge` 时清空资料库列表）。重叠的 `submitComposer` 追问按会话串行化；对已纳入会话首次绑定且未显式传入 `title` 时保留既有持久化标题或首条提问标题（仅对真正无标题的会话回退到新提问或工作区标题）；首次绑定与新建任务先快速校验 SQLite 可写性，经 `prepareAppend` 预检资料库并在 `ctx.sessions.appendDurable` 外层持有 `withSessionLock`，在挂载与提交前写入隐藏的 `staged_project_sessions`（记录是否显式传入了输入框 `title`；原地 `v1`／`v2` 升级在写事务内重新核验 `PRAGMA user_version` 后，将建表／加列、既有 `v2` 暂存行保守保留标记 `has_explicit_title = 1` 且保持与新建一致的 `DEFAULT 0` 列定义以及双版本戳作为一个事务原子提交，已初始化库在只读打开时不争用写锁），提交前失败干净回滚且不泄露绑定／标题／引用；一旦 `appendDurable` 落盘，便完成资料库收尾、重检授权后派发，并在锁释放或重启后严格一次性完成延迟的 SQLite 索引提升（仅在未暂存显式输入框 `title` 且非迁移自 `v2` 的暂存行时采纳已持久化的绑定前标题或用户重命名），同时在遇到临时 `EACCES` 或不支持日志格式时按安全闭合保留暂存记录与成员关系。工作区 `@asset` 在严格目录隔离内完整保留确切 POSIX 文件名，将 `kb:` 文件编码为 `./kb:...`，并将 `@asset:kb:<libraryId>` 专用于问知识资料库。浏览器界面通过 `/api`（`desktopProjectWorkspace/*`）调用 `DesktopProjectWorkspaceRemote`，不在首页弹出启动模态框。
