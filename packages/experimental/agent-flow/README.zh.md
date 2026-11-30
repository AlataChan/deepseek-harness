---
description: "版本化、可恢复的申报清单线性 Flow，具备单调 SQLite 状态与逐项确定性摘录核验。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-agent-flow

[English](README.md) | 中文

## 概述

在现有 `WorkflowEngine` 与 `Agent` 接缝之上运行单个版本化的线性三步申报材料核对 Flow（`snapshot_inventory`、`requirement_analysis`、`citation_check`），不修改 `agent-loop`，也不引入通用分支/循环 DSL。执行前固定工作流版本与快照版本，每一步执行与恢复前重新校验当前授权与规范 `realpath` 隔离边界，报告标题由固定的项目/清单元数据派生，步骤 2 逐项核验条目及待补充材料声明的原文摘录存在性（区别于事实蕴涵校验），并在提交 SQLite 检查点之前原子落盘步骤结果。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [SQLite 持久化审查](#sqlite-persistence-review)
- [模型体验](#model-experience)
- [已知限制与延后事项](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

### 适用场景

当 IM 租户运行时处理申报材料清单任务，并需要确定的重启恢复、只读快照隔离与逐项确定性摘录核验时，按配置显式启用 `checklistFlow.enabled`。未启用时保持原有单轮私有任务行为不变。

### 入口

[模块导出](src/index.ts)提供 `AgentFlowStore`、`agentFlowDomainSpec`、`QingheChecklistFlowRunner`、`verifyCitations`、路径隔离工具及 Zod 配置模式。[插件入口](src/plugin.ts)在已有 SQLite 存储后端上注册可选的 `agentFlow` Cordis 服务。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

[运行器](src/runner.ts)在执行步骤 0 之前，将 `workflowId`（`qinghe-application-checklist`）、`workflowVersion`（`1.0.0`）、`snapshotVersion`、规范 `snapshotPath`、`guidelinesFile` 与私有 `runOutDir` 固定写入 SQLite。每次首次执行或恢复步骤前，均重新调用 `FlowAuthorityHooks.checkGrant`、重新解析规范路径并校验快照清单。每一步先通过 `.tmp`、`fsync` 与原子 `rename` 写出结果封套文件（`01-snapshot-inventory.json`、`02-requirement-analysis.json`、`03-citation-check.json`），再提交 SQLite 步骤检查点。崩溃恢复时：若已提交的持久产物通过校验则直接复用而不重跑；若仅残留未提交的 `.tmp` 文件则清理后递增 `attempt` 安全重跑；若检测到 `external_side_effect` 步骤处于 `in_flight` 则转入 `uncertain` 挂起且不自动重放。

</details>

<a id="sqlite-persistence-review"></a>
## SQLite 持久化审查

`agent_flow` 存储域（`FLOW_SCHEMA_VERSION = 1`）在租户 SQLite 数据库中保存两张经严格 Zod 校验的表，不修改 `SessionEventMap`，也不提升 `SESSION_FORMAT_VERSION`：

- `runs`（`flowRunRecordSchema`，主键为品牌化的 `FlowRunId`）：固定记录 `schemaVersion`、`deliveryKey`、`taskId`、`sessionId`、`workflowId`、`workflowVersion`、`projectCode`、`snapshotVersion`、`snapshotPath`、`guidelinesFile`、`runOutDir`、`personKey`、`prompt`、`state`、`currentStepIndex`、`revision`、`finalArtifactPath`、`failureReason`、`createdAt` 与 `updatedAt`。
- `steps`（`flowStepRecordSchema`，主键为 `${runId}:${stepIndex}`）：记录 `schemaVersion`、`runId`、`stepIndex`、`stepId`、`state`、`attempt`、`sideEffectClass`、`sideEffectState`、`inputFingerprint`、`outputArtifactPath`、`outputSha256`、`reusedDurableResult`、`executorSessionId`、`revision`、`startedAt`、`completedAt`、`updatedAt` 与 `error`。
- 单调不变量：`schemaVersion` 永不回退，`revision` 每次写入严格递增，`currentStepIndex` 与 `attempt` 永不减小，终态（`completed`、`revoked`、`uncertain`）永不重新打开。

<a id="model-experience"></a>
## 模型体验

### 固定版本的清单分析提示词

#### 模型可见内容

步骤 1（`requirement_analysis`）将固定的工作流版本、快照版本、用户请求以及步骤 0 的完整 `snapshot_inventory` JSON 放入标准 `user/message` Session 记录中，发送给绑定的 `Agent` 或 `WorkflowEngine` 子会话。即使步骤 0 在重启后直接复用了磁盘上的持久产物，其 JSON 仍记录在步骤 1 的 `user/message` 内，标准 JSONL 回放可完整重建所有模型可见输入。

#### Token 影响

步骤 1 仅在单条用户消息中携带受配置项（`maxSnapshotFiles`、`maxSnapshotFileBytes`、`maxExcerptChars`）限制的 `snapshot_inventory` JSON。步骤 0 与步骤 2 在 Node 侧确定性执行，不消耗模型 Token。

#### KV Cache 影响

本 Flow 不改动系统提示词前缀与 `agent-loop`。步骤 1 仅在任务或子会话中追加一条标准用户消息与一条助手回复。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- 仅实现固定三步线性 `qinghe-application-checklist@1.0.0` Flow（保留持久化工作流 ID 以兼容既有记录）；通用分支、循环与多工作流编排 DSL 不在范围内。
- 步骤 2（`citation_check`）仅核验文件归属、SHA-256 完整性、逐项引用落地与原文摘录存在性（`excerpt_existence_only`），不校验模型结论的事实蕴涵关系。
- 恢复时遇到 `in_flight` 外部副作用将停留在 `uncertain` 等待人工检查，不会自动重放。
- 要求已固定的项目快照包含 `manifest.json` 及配置的 `guidelinesFile`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文 — 点击展开</summary>

无。

</details>
