---
description: "Service Definition, canonical @-mention parser, and durable Session projections for Octopus Project Workspaces (ctx.projectWorkspaces)."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-project-workspace

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-project-workspace` defines the `ctx.projectWorkspaces` capability seam for workspace-keyed declarative project bundles, transactional local Plan boards, opt-in `PROJECT_PLAN.md` export, canonical `@asset`/`@todo`/`@expert`/`@skill` mention parsing (with Chinese and English aliases), and immutable Session inheritance. Its `/client` and `/types` outlets expose browser-safe local and cloud project workspace types (`cloud-types.ts`) plus mention canonicalization without pulling in Node or Host services.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Model Experience

Indirectly, through `project/session-bound` and `project/mentions` Session events and formatting helpers that providers inject into model requests.

#### KV Cache effect

Session-level immutable project bindings remain stable across turns within one Session for prefix cache reuse, while per-turn `@` mentions are formatted in the runtime context block so earlier prefix segments are not invalidated.

## Known Limitations and Deferred Work

- **Local and cloud scope split** — offline local projects remain fully independent without server connectivity, while organization cloud project Plan, Asset, Activity, KB, assignment, and handoff types are carried by `./types` and served through enrolled Desktop HTTPS consumers; cloud project schedules remain deferred.
- **No secret material** — project bundles hold only confirmed non-secret `CredentialRef` or `CredentialKey` identifiers and omit them from exported snapshots.

### Dev Note

`ProjectWorkspaceService` registers on `ctx.projectWorkspaces`; providers register `projectSessionBindingProjectionDefinition` (immutable first-bind fold) and `projectMentionsProjectionDefinition` (cumulative canonical token fold, with `replace: true` restoring prior mentions on flush rollback). Both `project/session-bound` and `project/mentions` are required-on-read Session events carrying exact rendered content so deterministic replay never depends on mutable external files or Plan rows. The service also defines explicit local collaboration transitions (`transitionSessionToCollaboration`), downloaded-asset disclosure tracking (`recordDownloadedCloudAsset`, `inspectLocalDisclosureEvidence`), and browser-safe cloud bridge contracts (`cloud-types.ts`) carrying authoritative `sourceAudienceScope` on asset downloads, immediate asynchronous assignment receipts, and renewed disclosure review operations (`requestDisclosureReview`, `cancelDisclosureReview`, `listDisclosureApprovals`) routed through the single manager inbox without a duplicate `decideHandoff` verb. Shared mention serialization preserves exact POSIX filenames (including outer spaces, literal backslashes, and ASCII or full-width Chinese punctuation `、。！？：`), stops unquoted tokens at prose punctuation, and `formatWorkspaceFileAssetTarget` prefixes `kb:`-prefixed file paths with `./` so file picks stay unambiguous beside `@asset:kb:<libraryId>` library references.
