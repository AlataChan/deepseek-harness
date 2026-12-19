---
description: "Octopus local Desktop Project Space: WorkspaceId-keyed SQLite Plan store, opt-in path-safe PROJECT_PLAN.md export, persistent @ composer, and four-view UI."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-project-workspace

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-desktop-project-workspace` implements `ctx.projectWorkspaces` for the offline Desktop profile. It stores project bundles, transactional Plan cards, Activity entries, and project Session metadata in per-`WorkspaceId` SQLite databases under `$DSH_HOME/project-workspaces/`, registers `project_plan_query` and `project_plan_mutate` on `ctx.tools`, attaches ordered Ask Knowledge libraries through `ctx.askKnowledge`, and mounts the zero-modal four-view Project Space (`sidebar.panellist` + lazy `main` slot) with right-rail Project Configuration and a persistent cross-view `@` composer.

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

- **Offline P0 schedules** — cloud project schedules remain disabled in offline Desktop P0; local session reminders stay in the sidebar Schedules panel.
- **No automatic external write** — `PROJECT_PLAN.md` export is opt-in, rejects symlinks or path escapes, and halts for explicit reconcile or overwrite when external edits are detected.

### Dev Note

Every workspace identity is resolved through `ctx.workspaceRegistry`; removing a workspace leaves user files intact and re-adding the directory mints a fresh `WorkspaceId` with isolated project state. Private cards, sessions, and links are filtered out of `'shared'` projections, exported snapshots, and `PROJECT_PLAN.md`. `submitComposer` and ordinary session auto-binding durably flush `project/session-bound` and `project/mentions` through `ctx.sessions.flush` before recording SQLite `project_sessions` rows or dispatching model turns so abrupt process exits or flush failures never leave orphaned sessions or trigger model calls on failed persistence. Workspace `@asset` picks preserve exact POSIX filenames (outer spaces, literal backslashes, and punctuation including full-width Chinese sentence punctuation) inside strict workspace containment, disambiguating `kb:`-prefixed workspace files as explicit `./kb:...` paths while keeping `@asset:kb:<libraryId>` strictly for Ask Knowledge libraries. Browser controls call `DesktopProjectWorkspaceRemote` under `/api` (`desktopProjectWorkspace/*`) and never open startup modals on Home.
