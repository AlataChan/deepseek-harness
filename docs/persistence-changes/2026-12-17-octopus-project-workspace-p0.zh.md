---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-octopus-project-workspace-p0

[English](2026-12-17-octopus-project-workspace-p0.md) | 中文

## 概述

为 Octopus P0 项目工作区新增六个必需的 Session 事件：有序多知识库绑定事件（`ask-knowledge/binding-appended`、`ask-knowledge/binding-removed`、`ask-knowledge/bindings-reordered`）、定时权限授权事件（`permission/scoped-grants`）、不可变的已解析项目会话绑定（`project/session-bound`）以及规范化的 `@` 引用解析事件（`project/mentions`，支持用于回滚恢复的可选 `replace` 字段）。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-octopus-project-workspace-p0
baseline: false
changes:
  - root: "event:ask-knowledge/binding-appended"
    previous: null
    after: "ee6c2ec86ca167280c6894c02c7b5a0c42e3f2fde55c532ac1d813a8ce521c51"
    decision: same-version
  - root: "event:ask-knowledge/binding-removed"
    previous: null
    after: "556ac24225344ef2d21bbfc0a9c590876c77017401ff3abea2df396aa0fd1939"
    decision: same-version
  - root: "event:ask-knowledge/bindings-reordered"
    previous: null
    after: "30f6b1e9aeb0bcdb58b39d5119c77f7ce1843242b22e32173fc702a7bdf5e760"
    decision: same-version
  - root: "event:permission/scoped-grants"
    previous: null
    after: "93ff0252a1baea93a1f8c7f40aa63e29c6cb1e1dc6e7cda9e6a3211547a3f2e2"
    decision: same-version
  - root: "event:project/mentions"
    previous: null
    after: "00485b791d290b40aabf952508cfdcd1aff8dd836065169495a3d1809b9d9d88"
    decision: same-version
  - root: "event:project/session-bound"
    previous: null
    after: "d493da6876c77b602320f53daf55b7059e49fe14e66019c1f1d8ff33972eda1b"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

既有 Session 日志无需迁移即可继续读取。旧事件 `ask-knowledge/bound` 与 `ask-knowledge/unbound` 分别按整表替换与清空语义回放，旧投影 `askKnowledgeBinding` 确定性地投影首个剩余知识库。在 `project/mentions` 中，省略 `replace` 时保持按规范标记增量合并的语义，设置 `replace: true` 时整表替换投影中的引用列表，从而让回滚事件确定性地恢复既有引用。新增的六类事件均影响模型可见输入、知识检索顺序或沙箱隔离执行，因此默认为读取必需事件（不设 `ignorable`），不认识这些事件的旧版读取器会按安全闭合原则拒绝包含新事件的日志。

<a id="verification"></a>
## 验证

已通过针对性 Vitest 测试验证：旧版与多库混合历史回放（`packages/host/ask-knowledge/tests/seam.spec.ts`、`packages/experimental/desktop-ask-knowledge/tests/multi-library.spec.ts`、`packages/api/session-controller/tests/session-ask-knowledge.host.spec.ts`）、定时作用域授权与真实操作系统沙箱执行（`packages/sandbox/sandbox-policy/tests/scoped-grants.spec.ts`、`packages/interaction/permission-presets/tests/scoped-grants.spec.ts`、`packages/experimental/desktop-project-workspace/tests/scoped-permissions-runtime.spec.ts`），以及不可变项目绑定与确定性 `@` 引用回放含 `replace: true` 回滚（`packages/experimental/project-workspace/tests/seam.spec.ts`、`packages/experimental/desktop-project-workspace/tests/project-workspace.host.spec.ts`）。

<a id="dev-note"></a>
## 开发备注

无。
