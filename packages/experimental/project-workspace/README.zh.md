---
description: "Octopus 项目工作区能力接口（ctx.projectWorkspaces）：服务定义、规范化 @ 引用解析器与持久化会话投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-project-workspace

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-project-workspace` 定义了 `ctx.projectWorkspaces` 能力接口，涵盖按 `WorkspaceId` 索引的声明式项目配置、本地事务型计划看板、可选 `PROJECT_PLAN.md` 导出、规范化 `@asset`/`@todo`/`@expert`/`@skill` 引用解析（支持中英文别名）以及会话不可变继承。其 `/client` 与 `/types` 出口仅暴露浏览器安全的本地与云端项目工作区类型（`cloud-types.ts`）以及引用规范化逻辑，不引入 Node 或 Host 服务。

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

- **本地与云端范围分层** — 离线本地项目在无服务器连接时保持完全独立；组织云端项目的计划、资产、动态、知识库、私有派单与交接类型由 `./types` 提供并经由已注册桌面 HTTPS 客户端消费；云端项目定时任务仍延后。
- **不存储明文密钥** — 项目配置仅保存经用户明确确认的非明文 `CredentialRef` 或 `CredentialKey` 标识，并在导出快照中完全剔除。

<a id="dev-note"></a>
### 开发备注

`ProjectWorkspaceService` 注册在 `ctx.projectWorkspaces`；提供方负责注册 `projectSessionBindingProjectionDefinition`（首次绑定后不可变折叠）和 `projectMentionsProjectionDefinition`（按规范化令牌累积折叠，并在刷盘回滚时支持 `replace: true` 整表恢复）。`project/session-bound` 与 `project/mentions` 均为读取必需事件，携带完整渲染正文，以确保脱离可变本地文件或计划表记录后仍可确定性回放。该服务同时定义了显式本地协作模式切换（`transitionSessionToCollaboration`）、已下载云端资产披露记录（`recordDownloadedCloudAsset`、`inspectLocalDisclosureEvidence`）以及浏览器安全的云端桥接类型（`cloud-types.ts`），包括资产下载透传权威 `sourceAudienceScope`、异步即时派单回执，以及接入统一审批收件箱且移除重复 `decideHandoff` 接口的内容复审操作（`requestDisclosureReview`、`cancelDisclosureReview`、`listDisclosureApprovals`）。共享引用序列化完整保留确切 POSIX 文件名（含首尾空格、字面反斜杠及英文或全角中文标点 `、。！？：`），在正文标点处终止未加引号的标记，且 `formatWorkspaceFileAssetTarget` 会为 `kb:` 开头的工作区文件路径添加 `./` 前缀，使文件选择与 `@asset:kb:<libraryId>` 资料库引用保持无歧义隔离。
