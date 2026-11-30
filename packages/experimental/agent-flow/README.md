---
description: "Versioned, resumable linear checklist Flow with monotonic SQLite state and deterministic per-item excerpt verification."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-agent-flow

English | [中文](README.zh.md)

## Summary

Run one versioned, linear three-step application checklist Flow (`snapshot_inventory`, `requirement_analysis`, `citation_check`) on top of existing `WorkflowEngine` and `Agent` seams without modifying `agent-loop` or introducing a branching DSL. Workflow and snapshot versions are pinned before execution, grants and canonical `realpath` fences are re-checked before every step, report titles come from pinned project/manifest metadata, and Step 2 grounds each item and missing-material claim for verbatim excerpt existence (distinct from factual entailment) before committing durable artifacts and SQLite checkpoints.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [SQLite Persistence Review](#sqlite-persistence-review)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

### When to use it

Enable the checklist Flow when an IM tenant runtime handles application checklist tasks and requires deterministic restart recovery, read-only snapshot confinement, and deterministic per-item excerpt verification. Keep `checklistFlow.enabled` set to `false` by default for profiles that use plain single-turn private tasks.

### Entry point

The [module exports](src/index.ts) provide `AgentFlowStore`, `agentFlowDomainSpec`, `QingheChecklistFlowRunner`, `verifyCitations`, path confinement helpers, and validated Zod configuration schemas. The [plugin entry](src/plugin.ts) registers the optional `agentFlow` Cordis service over an existing SQLite storage backend.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [runner](src/runner.ts) pins `workflowId` (`qinghe-application-checklist`), `workflowVersion` (`1.0.0`), `snapshotVersion`, canonical `snapshotPath`, `guidelinesFile`, and private `runOutDir` in SQLite before Step 0 runs. Before every initial or resumed step, the runner invokes `FlowAuthorityHooks.checkGrant`, re-resolves canonical paths, and re-verifies the snapshot manifest. Each step writes an envelope file (`01-snapshot-inventory.json`, `02-requirement-analysis.json`, `03-citation-check.json`) via `.tmp`, `fsync`, and atomic `rename` before committing the SQLite step checkpoint. On recovery, a verified committed artifact is reused without rerunning the step, an uncommitted `.tmp` file is removed before incrementing `attempt` and rerunning safely, and any `external_side_effect` step observed `in_flight` transitions to `uncertain` and holds without auto-replay.

</details>

<a id="sqlite-persistence-review"></a>
## SQLite Persistence Review

The `agent_flow` storage domain (`FLOW_SCHEMA_VERSION = 1`) stores two strict Zod-validated tables in the tenant SQLite database without modifying `SessionEventMap` or bumping `SESSION_FORMAT_VERSION`:

- `runs` (`flowRunRecordSchema`, keyed by branded `FlowRunId`): pins `schemaVersion`, `deliveryKey`, `taskId`, `sessionId`, `workflowId`, `workflowVersion`, `projectCode`, `snapshotVersion`, `snapshotPath`, `guidelinesFile`, `runOutDir`, `personKey`, `prompt`, `state`, `currentStepIndex`, `revision`, `finalArtifactPath`, `failureReason`, `createdAt`, and `updatedAt`.
- `steps` (`flowStepRecordSchema`, keyed by `${runId}:${stepIndex}`): stores `schemaVersion`, `runId`, `stepIndex`, `stepId`, `state`, `attempt`, `sideEffectClass`, `sideEffectState`, `inputFingerprint`, `outputArtifactPath`, `outputSha256`, `reusedDurableResult`, `executorSessionId`, `revision`, `startedAt`, `completedAt`, `updatedAt`, and `error`.
- Monotonicity invariants: `schemaVersion` never decreases, `revision` strictly increases on every write, `currentStepIndex` and `attempt` never decrease, and terminal run/step states (`completed`, `revoked`, `uncertain`) never reopen.

<a id="model-experience"></a>
## Model Experience

### Pinned checklist analysis prompt

#### What the model sees

Step 1 (`requirement_analysis`) delivers the pinned workflow version, pinned snapshot version, user request, and exact Step 0 `snapshot_inventory` JSON inside a standard `user/message` Session record on the bound `Agent` or `WorkflowEngine` child session. Even when Step 0 is reused from disk after a restart, its JSON payload is logged in the Step 1 `user/message` so standard JSONL replay reconstructs every model-visible input.

#### Token effect

Step 1 adds the bounded `snapshot_inventory` JSON (capped by configured `maxSnapshotFiles`, `maxSnapshotFileBytes`, and `maxExcerptChars`) to one user prompt. Step 0 and Step 2 run deterministically in Node and consume zero model tokens.

#### KV Cache effect

The Flow does not alter the system prompt prefix or `agent-loop`. Step 1 appends one standard user turn and one assistant turn on the task or child session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Implements only the fixed three-step linear `qinghe-application-checklist@1.0.0` Flow (persisted workflow ID retained for durable record compatibility); general branching, loops, and multi-workflow authoring DSLs are out of scope.
- Step 2 (`citation_check`) verifies file membership, SHA-256 integrity, per-item grounding, and verbatim excerpt existence (`excerpt_existence_only`); it does not verify factual entailment of model conclusions.
- External side effects observed `in_flight` on recovery stop in `uncertain` for manual operator inspection rather than automatic replay.
- Requires an already-pinned project snapshot containing `manifest.json` and the configured `guidelinesFile`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
