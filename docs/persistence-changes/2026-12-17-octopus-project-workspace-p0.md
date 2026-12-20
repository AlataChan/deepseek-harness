---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-octopus-project-workspace-p0

English | [中文](2026-12-17-octopus-project-workspace-p0.zh.md)

## Summary

Adds six required Session events for Octopus P0 Project Workspaces: ordered multi-library Ask Knowledge binding events (`ask-knowledge/binding-appended`, `ask-knowledge/binding-removed`, `ask-knowledge/bindings-reordered`), expiring scoped permission grants (`permission/scoped-grants`), immutable resolved project session bindings (`project/session-bound`), and resolved canonical `@` mentions (`project/mentions`, with optional `replace` for rollback restoration).

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing Session logs remain valid without migration. Legacy `ask-knowledge/bound` and `ask-knowledge/unbound` replay as whole-list replacement and clear, while `askKnowledgeBinding` deterministically projects the first remaining library. In `project/mentions`, omitting `replace` preserves incremental merge-by-canonical-token behavior and `replace: true` replaces the projected mention list in full so rollback events restore prior mentions deterministically. The six new event types are required-on-read (not `ignorable`) because they govern model-visible prompt/mention context, knowledge search order, and sandbox confinement enforcement; older readers that do not know these events fail closed on logs containing them.

<a id="verification"></a>
## Verification

Verified with focused Vitest suites covering mixed legacy/ordered Ask Knowledge replay (`packages/host/ask-knowledge/tests/seam.spec.ts`, `packages/experimental/desktop-ask-knowledge/tests/multi-library.spec.ts`, `packages/api/session-controller/tests/session-ask-knowledge.host.spec.ts`), scoped expiring grants and OS confinement (`packages/sandbox/sandbox-policy/tests/scoped-grants.spec.ts`, `packages/interaction/permission-presets/tests/scoped-grants.spec.ts`, `packages/experimental/desktop-project-workspace/tests/scoped-permissions-runtime.spec.ts`), and immutable project session bindings and deterministic mention replay including `replace: true` rollback (`packages/experimental/project-workspace/tests/seam.spec.ts`, `packages/experimental/desktop-project-workspace/tests/project-workspace.host.spec.ts`).

<a id="dev-note"></a>
## Dev Note

None.
