---
description: "Octopus 项目工作区能力接口（ctx.projectWorkspaces）：服务定义、规范化 @ 引用解析器与持久化会话投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-project-workspace

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-project-workspace` 定义了 `ctx.projectWorkspaces` 能力接口，涵盖按 `WorkspaceId` 索引的声明式项目配置、本地事务型计划看板、可选 `PROJECT_PLAN.md` 导出、规范化 `@asset`/`@todo`/`@expert`/`@skill` 引用解析（支持中英文别名）以及会话不可变继承。其 `/client` 出口仅暴露浏览器安全类型与引用规范化逻辑，不引入 Node 或 Host 服务。

## 目录

- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

间接通过 `project/session-bound` 与 `project/mentions` 会话事件及格式化辅助函数影响模型体验，由提供方将不可变项目指令、技能正文与已解析 `@` 引用块注入模型请求。

#### KV Cache 影响

会话级的不可变项目绑定在同一会话的多轮对话中保持稳定以复用前缀缓存，而按轮次提交的 `@` 引用格式化在运行时上下文块中，避免破坏前置系统提示缓存。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **仅覆盖离线本地 P0 范围** — 云端同步、共享组织工作区与云端日程留待 P0 之后阶段实现。
- **不存储明文密钥** — 项目配置仅保存经用户明确确认的非明文 `CredentialRef` 或 `CredentialKey` 标识，并在导出快照中完全剔除。

<a id="dev-note"></a>
### 开发备注

`ProjectWorkspaceService` 注册在 `ctx.projectWorkspaces`；提供方负责注册 `projectSessionBindingProjectionDefinition`（首次绑定后不可变折叠）和 `projectMentionsProjectionDefinition`（按规范化令牌累积折叠，并在刷盘回滚时支持 `replace: true` 整表恢复）。`project/session-bound` 与 `project/mentions` 均为读取必需事件，携带完整渲染正文，以确保脱离可变本地文件或计划表记录后仍可确定性回放。共享引用序列化完整保留确切 POSIX 文件名（含首尾空格、字面反斜杠及英文或全角中文标点 `、。！？：`），在正文标点处终止未加引号的标记，且 `formatWorkspaceFileAssetTarget` 会为 `kb:` 开头的工作区文件路径添加 `./` 前缀，使文件选择与 `@asset:kb:<libraryId>` 资料库引用保持无歧义隔离。
