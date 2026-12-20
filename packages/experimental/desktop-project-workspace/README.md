---
description: "Octopus local Desktop Project Space: WorkspaceId-keyed SQLite Plan store, opt-in path-safe PROJECT_PLAN.md export, persistent @ composer, and four-view UI."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-project-workspace

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-desktop-project-workspace` implements `ctx.projectWorkspaces` for Desktop. It persists offline project bundles, transactional Plan cards, Activity entries, and Session metadata in per-`WorkspaceId` SQLite stores under `$DSH_HOME/project-workspaces/`, registers `project_plan_query` and `project_plan_mutate`, attaches ordered Ask Knowledge libraries via `ctx.askKnowledge`, and mounts the zero-modal four-view Project Space with joined cloud project discovery, persistent local/cloud `@` composer, on-demand cloud assets recording vault `sourceAudienceScope`, private assignments, digest-bound handoffs, and renewed disclosure requests routed to the single Project Review Inbox without exposing duplicate manager queues or SSH controls.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Model Experience

Indirectly, through the immutable `project-workspace:bundle` system prompt section, required `project-workspace:mentions` runtime context, and transactional `project_plan_query` / `project_plan_mutate` tools backed by the local SQLite Plan store.

#### KV Cache effect

Project instructions and resolved skill bodies are frozen into `project/session-bound` at session creation and rendered in the static system-prompt section, keeping the prefix stable across turns while resolved `@` mentions flow through the trailing runtime context section.

## Known Limitations and Deferred Work

- **Local and cloud schedule scope** — cloud project schedules remain disabled in this stage; local session reminders stay in the sidebar Schedules panel, and offline local workspaces continue operating without any cloud enrollment.
- **No automatic external write** — `PROJECT_PLAN.md` export is opt-in, rejects symlinks or path escapes, and halts for explicit reconcile or overwrite when external edits are detected.

### Dev Note

Every workspace identity is resolved through `ctx.workspaceRegistry`; removing a workspace leaves user files intact and re-adding the directory mints a fresh `WorkspaceId` with isolated project state. Per-workspace SQLite stores (`SCHEMA_VERSION` 3, tables `staged_project_sessions` and `session_credential_scopes`) together with `_meta/cloud-disclosure.sqlite` durably persist collaboration mode (`collaborative` or `cloud_project`), epoch counters, approved shared credential references, delegated child session links, and downloaded continuation asset metadata carrying authoritative `sourceAudienceScope` across cold restarts. Explicit **Enter Collaboration** and **Move to Cloud Collaboration** actions in local and bound-local Tasks initiate collaboration transitions without inferring them from view switches or folder picks, propagating abort signals into active `llm/stream`, `tools/execute`, and delegated subagent seats while keeping host model authentication (`runAsModelProviderAuth`) untainted. Joined cloud projects appear directly in the Desktop Home sidebar (`sidebar.panellist` with paired lazy `main` panels, keeping Home at `activePanelId === null` with zero startup modals or boot overlays and using a lazy `shell.overlay` toast that survives session-open unmount), refresh reactively on boot, reconnect, Settings enrollment or release changes (`CLOUD_ENROLLMENT_CHANGED_EVENT`), Settings return, window focus, post-switch revocation/disconnect failures, removal, and tenant or member changes, and isolate drafts, local folder bindings, retry IDs, and in-flight responses strictly by `(tenantId, memberId, projectCode)` while preventing late callbacks from resurrecting pruned scopes. Pending cloud assignments track immediate durable `running` receipts with bounded open-only polling, explicit Refresh/Cancel controls, and lost-first-response reconciliation, while Assets surfaces digest-bound handoffs and renewed disclosure review requests with single-inbox guidance and zero duplicate manager queues. Private cards, sessions, and links are filtered out of `'shared'` projections, exported snapshots, and `PROJECT_PLAN.md`. Ordinary sessions in a registered folder and adopted pre-workspace top-level sessions align active non-archived `WorkspaceId` membership with owner-only project session listings (`bundleRevision: null`, immutably private, refusing `isPrivate: false` without storage mutation until first composer bind), while unattached, detached, archived, delegated, or removed-workspace sessions stay excluded without reassignment. Live session titles fold synchronously through the host-only `projectAdoptedTitle` session projection (retaining explicit renames, automatic titles, and opening prompts in memory across resumed sessions and forks without re-reading disk), while cold post-attach registration and reconciliation distinguish unreadable history from genuinely blank sessions, deferring without writing unverified fallbacks or phantom activity, preserving membership for retry or reconciliation, and applying live renames observed during async reads or durable appends. Ordinary auto-binding omits deleted Ask Knowledge libraries, propagates persistence failures on `agent/created`, registers seeded user forks (including cold subagent forks) in `project_sessions` and activity only after `workspace.attachSession` commits (preserving committed titles/timestamps on live or cold reattach, recording symmetrical warm/cold fork metadata, and backfilling locked registrations across restarts), and synchronizes the parent's active ordered Ask Knowledge bindings into both unseeded and seeded delegated subagents (or clears libraries when `ctx.askKnowledge` is absent). Overlapping `submitComposer` follow-ups serialize per session; first-use binding on adopted conversations preserves persisted user titles or opening-prompt titles when no explicit `title` is supplied (falling back to the new prompt or workspace title only for genuinely untitled conversations); first-use and fresh registrations fail fast on SQLite writability, stage Ask Knowledge libraries via `prepareAppend`, hold `withSessionLock` around `ctx.sessions.appendDurable`, write a hidden `staged_project_sessions` row (recording explicit composer `title` intent) before attachment and commit, abort cleanly on pre-commit failure without leaking bindings/titles/mentions, and once `appendDurable` commits finalize libraries, dispatch after reauthorization, and reconcile deferred SQLite promotion exactly once after locks clear or restart (applying persisted pre-bind titles or user renames unless an explicit composer `title` was staged) while preserving staged rows and membership fail-closed across transient `EACCES` or unsupported log formats. Workspace `@asset` picks preserve exact POSIX filenames inside strict containment, encoding `kb:` files as `./kb:...` and reserving `@asset:kb:<libraryId>` for Ask Knowledge libraries. Browser controls call `DesktopProjectWorkspaceRemote` under `/api` (`desktopProjectWorkspace/*`) and never open startup modals on Home.
