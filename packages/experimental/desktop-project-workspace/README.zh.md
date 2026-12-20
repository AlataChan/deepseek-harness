---
description: "Octopus 本地桌面项目空间：按 WorkspaceId 隔离的 SQLite 计划库、可选安全 PROJECT_PLAN.md 导出、常驻 @ 输入框与四视图界面。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-project-workspace

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-desktop-project-workspace` 为离线桌面配置实现了 `ctx.projectWorkspaces`。它在 `$DSH_HOME/project-workspaces/` 下按 `WorkspaceId` 维护独立的 SQLite 数据库以持久化项目配置、事务型计划卡片、动态记录和项目会话索引，向 `ctx.tools` 注册 `project_plan_query` 与 `project_plan_mutate`，通过真实 `ctx.askKnowledge` 挂载有序多知识库，并在保持首页零弹窗的前提下向 `sidebar.panellist` 与按需加载的 `main` 槽位挂载四视图项目空间、右侧项目配置栏和跨视图常驻 `@` 输入框。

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

- **离线 P0 日程状态** — 离线桌面 P0 关闭云端项目日程，本地会话提醒继续由侧边栏“日程”面板管理。
- **不自动覆写外部编辑** — `PROJECT_PLAN.md` 导出默认关闭，拒绝符号链接与路径逃逸，检测到外部修改时暂停并等待用户明确选择合并或覆盖。

<a id="dev-note"></a>
### 开发备注

所有工作区身份均通过 `ctx.workspaceRegistry` 解析；移除工作区不会删除用户本地文件，重新添加同一目录会分配全新的 `WorkspaceId` 并隔离项目状态。私密卡片、私密会话与私密链接均会从 `'shared'` 投影、导出快照与 `PROJECT_PLAN.md` 中严格剔除。在已注册目录内创建的普通会话与显式纳入工作区的既有顶层会话都会按权威且未归档的 `WorkspaceId` 成员关系出现在本地拥有者会话列表中（首次通过项目输入框绑定前为 `bundleRevision: null`、不可变私密且拒绝 `isPrivate: false` 并不改写存储），而未挂载、已解绑、已归档、委派子代理或已移除工作区的会话均保持严格剔除与拒绝，绝不重新归属。普通会话自动绑定会忽略已删除的问知识资料库并在 `agent/created` 时向上抛出持久化失败，仅在 `workspace.attachSession` 通过 `domain/changed` 提交后将已播种的用户分叉（含冷子代理分叉）写入 `project_sessions` 与活动记录，保持活跃用户分叉在列表、概览、输入框与范围授权上的对齐，同时将父会话当前生效的有序问知识资料库继承到未播种的派生子代理会话（当未挂载 `ctx.askKnowledge` 时清空资料库列表）。重叠的 `submitComposer` 追问按会话串行化；首次绑定与新建任务先快速校验 SQLite 可写性，通过 `prepareAppend` 在不提前写入事件的前提下校验问知识资料库，在工作区挂载与 `ctx.sessions.appendDurable` 前先写入隐藏的预写暂存表 `staged_project_sessions`（`PROJECT_WORKSPACE_SCHEMA_VERSION = 2`），仅在持久会话提交成功后提升到 `project_sessions` 与 `project_activity`（并在重启恢复时清理未提交草稿、补提交已持久绑定），确保 SQLite 争用、持久化失败或进程中断绝不泄露被拒绑定、补偿解绑、草稿标题、引用或虚假 `session_created` 活动。工作区 `@asset` 选择在严格目录隔离内完整保留确切 POSIX 文件名（含首尾空格、字面反斜杠及中文全角标点），并将 `kb:` 开头的文件显式编码为 `./kb:...` 路径，而 `@asset:kb:<libraryId>` 严格保留给问知识资料库引用。浏览器界面通过 `/api`（`desktopProjectWorkspace/*`）调用 `DesktopProjectWorkspaceRemote`，不在首页弹出任何启动模态框。
