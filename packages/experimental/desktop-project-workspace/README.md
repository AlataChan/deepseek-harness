---
description: "Octopus local Desktop Project Space: WorkspaceId-keyed SQLite Plan store, opt-in path-safe PROJECT_PLAN.md export, persistent @ composer, and four-view UI."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-project-workspace

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-desktop-project-workspace` implements `ctx.projectWorkspaces` for the Desktop profile. It stores offline local project bundles, transactional Plan cards, Activity entries, and project Session metadata in per-`WorkspaceId` SQLite databases under `$DSH_HOME/project-workspaces/`, registers `project_plan_query` and `project_plan_mutate` on `ctx.tools`, attaches ordered Ask Knowledge libraries through `ctx.askKnowledge`, and mounts the zero-modal four-view Project Space (`sidebar.panellist` + lazy `main` slot) with right-rail Project Configuration, joined cloud project discovery, persistent local/cloud `@` composer, on-demand cloud assets, private assignments, digest-bound handoff confirmation, and designated-manager review without exposing SSH controls to ordinary members.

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

Every workspace identity is resolved through `ctx.workspaceRegistry`; removing a workspace leaves user files intact and re-adding the directory mints a fresh `WorkspaceId` with isolated project state. Private cards, sessions, and links are filtered out of `'shared'` projections, exported snapshots, and `PROJECT_PLAN.md`. Ordinary sessions created inside a registered folder and explicitly adopted pre-workspace top-level sessions align authoritative active non-archived `WorkspaceId` membership with owner-only project session listings (`bundleRevision: null` without storage mutation until first composer bind), while unattached, detached, archived, delegated, or removed-workspace sessions stay excluded and rejected without reassignment. Ordinary auto-binding omits deleted Ask Knowledge libraries, propagates storage persistence failures on `agent/created`, keeps active user forks eligible for composer and scoped-grant flows, and propagates the parent's active ordered Ask Knowledge bindings into unseeded spawned subagent sessions (or clears libraries when `ctx.askKnowledge` is absent). Overlapping `submitComposer` follow-ups serialize per session; fresh task registrations fail fast on SQLite writability before persisted session creation and record `project_sessions` synchronously right after `workspace.attachSession` and before `ctx.sessions.appendDurable` (never holding a SQLite write lock across awaited work, hiding uncommitted rows until durable commit settles, avoiding false pre-attachment activity on crash, and compensating on downstream failure) so SQLite contention or persistence failures never enter pending session history, `runtime-context`, or `dsh_session_log`, and concurrent ordinary prompts stay isolated from uncommitted mentions. Workspace `@asset` picks preserve exact POSIX filenames (outer spaces, literal backslashes, and punctuation including full-width Chinese sentence punctuation) inside strict workspace containment, disambiguating `kb:`-prefixed workspace files as explicit `./kb:...` paths while keeping `@asset:kb:<libraryId>` strictly for Ask Knowledge libraries. Browser controls call `DesktopProjectWorkspaceRemote` under `/api` (`desktopProjectWorkspace/*`) and never open startup modals on Home.
