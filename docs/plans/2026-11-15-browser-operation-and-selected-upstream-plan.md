# Browser Operation and Selected Upstream Intake Implementation Plan

English | [中文](2026-11-15-browser-operation-and-selected-upstream-plan.zh.md)

**Architecture:** Shared browser-operation Host service/provider/tools with a server bundle; desktop-browser adds desktop composition and client entry/cards. Platform acceptance is independent.

**Tech Stack:** Cordis, TypeScript, React, the existing Tauri/Node distribution, native agent-browser, Vitest and browser tests.

**Status:** Proposed implementation sequence. Upstream refs and source were inspected on 2026-11-15; no browser feature or upstream patch is implemented by this document.

> **For implementers:** Follow repository AGENTS.md, docs/testing.md and the dsh-pre-push-checks skill. External execution skills are optional.

**Goal:** Deliver information collection and application drafting on macOS, Windows and Linux, with no final submission or attachment upload in v1.

## Summary

Ship a visible web-operation entry, use search/fetch first and start an isolated browser when needed. Desktop form drafting requires qualification; Linux v1 handles public pages with ephemeral Session profiles. Prepare runtimes on demand and accept each platform independently.

This is a selective upgrade from the fork's accepted RC1 work, not a full merge of RC3. The existing [RC1 plan](2026-11-04-upstream-022-rc1-selected-intake.md) remains the reference for that intake.

## Contents

- [Scope and architecture decisions](#decisions)
- [User journey](#journey)
- [Upstream decisions](#upstream)
- [Implementation tasks](#tasks)
- [Acceptance and delivery](#acceptance)
- [Dev Note](#dev-note)

<a id="decisions"></a>
## Reviewed scope and implementation decisions

Choose activation option A: register a small typed browser tool set from the start of eligible standard Sessions. Keep schemas stable across turns; opening the entry does not activate or unmask tools. Missing dependencies return setup guidance through ordinary logged tool results. Starting the browser is lazy. This decision adds no activation Session event; any other new model-visible data still requires the existing logging discipline. Restore existing Sessions through the normal composition path and test it with the real Host.

The entry **网页操作** and adapter ship by default. The native agent-browser executable is downloaded on first use; neither its approximately 18–20 MB binary nor Chrome is bundled in the installer. Tool descriptions prefer web_search/web_fetch for static information. They must not expose browser tools in restricted ask-data/knowledge or custom presets without explicit composition.

Task 1 first uses existing web tools: `packages/bundle/web-app/presets/standard.patch.yml` mounts tool-web with fetch enabled; search defaults on in `packages/web/tool-web/src/index.ts`. The desktop patch layers over web-app. P0 must still verify the installed standard profile and configured search provider: source composition does not prove remote search credentials work. Deliver the collection template independently of native browser setup; use the browser only for JS-dependent or explicitly authenticated pages.

Reuse a detected, qualified system browser as the main path: Windows Edge first, then Chrome; macOS Chrome or Edge. Edge presence is not guaranteed on every Windows image. Always use a dedicated profile, never a personal profile. If none qualifies, offer a pinned private-browser download with size and progress shown. Declare exact tested versions and recheck compatibility after system browser updates.

P0 must define maintained mainland-accessible mirror URLs for each pinned native binary and private-browser fallback, with identical SHA-256 to the approved original artifacts. Choose OSS/Gitee or another operator-controlled host after checking redistribution rights and availability; no mirror is presumed deployed. Test downloads from a mainland network, bounded timeouts, fallback, cancellation, checksum rejection and resume/retry. Do not infer universal blocking from a foreign hostname or claim mainland readiness from a local Mac test. Mirror qualification is required before default first-use delivery.

U1/U2 are an independent, immediately actionable intake track after their own checkpoint and focused verification; land separate reviewed commits without waiting for browser B0/B1/B2. U3 and U4 are separate follow-up work with their own acceptance. Linux browser support is included in development, with platform-specific acceptance. Missing Linux runtime evidence does not block independently qualified Mac/Windows delivery. U3 remains a separate patch track; B0 must establish whether the Linux browser implementation actually depends on it.

Task 3 is deferred. Inspect 3–5 actual target portals, including SMS, CA certificates, captchas, upload semantics and receipt verification, before a separate submission design. Draft filling itself can autosave or trigger requests: detect and explain that behavior, use allowlisted typed actions, and stop on ambiguous buttons/Enter actions. “Never submit” needs behavioral tests, not merely a prompt instruction.

Resolve the existing Windows Actions dispatch block at the beginning of P0: verify workflow/account availability and start a real run. If external account action is required, record the precise blocker early; proceed with independent work but keep Windows release acceptance incomplete.

B1 must include `@deepseek-ai/dsh-browser-use` and the chosen adapter in the actual resolver/runtime closure, not just add a UI pin. Before registering, detect an existing provider and expose an actionable conflict: keep that provider active, mark this adapter unavailable and instruct the user to disable one provider through Plugins/configuration and reload. Never auto-disable custom configuration or permit two owners. Test the raw registry's duplicate rejection and the default bundle's nonfatal diagnostic path; ordinary chat must remain usable.

Create `.agents/notes/proposed/architecture/2026-11-15-browser-operation-backend.md` and its Chinese pair to record the durable backend decision before B0 implementation, then move it to implemented only after acceptance. Candidate rationale: native agent-browser and compact referenced snapshots fit a small facade and cross-platform browser tasks, but token savings and lifecycle reliability are not yet measured. B0 compares equal pages/tasks and records output token counts, startup, memory, dependency size and cleanup against the existing Playwright provider. Retain agent-browser only if it meets ownership and product requirements; if it fails, review the existing provider alternative rather than weaken acceptance.

| Backend | Size / snapshot cost | Platforms and lifecycle | China download / v1 decision |
| --- | --- | --- | --- |
| agent-browser | Native binary approximately 18–20 MB; compact references; token advantage unmeasured | Mac/Windows/Linux candidate; detached daemon cleanup must be proven | Mirror native binary; reuse system browser; preferred candidate |
| Playwright MCP | Node/MCP dependencies plus browser if needed; measure equivalent snapshot tokens | Existing provider; still qualify installed Windows and cleanup | Browser executable reuse/mirror must be checked; fallback candidate |
| Chrome DevTools MCP | Node/MCP dependencies; no measured token advantage | Existing CDP provider; external browser ownership needs qualification | Requires browser availability; explicit attach is outside v1 |
| Stagehand native | SDK plus browser; extra model configuration for semantic operations | Existing Session resources; platform acceptance still required | Does not remove runtime download/setup; avoid extra model setup in v1 |
| desktop-operation / agent-desktop | Existing desktop tool catalog; screenshot/accessibility cost differs | Current fork supports Mac Apple Silicon; shared desktop ownership | Useful native-app fallback; cannot supply this cross-platform isolated browser path |

### Fixed tools and package ownership

Choose Host-declared typed schemas forwarding to a fixed-argument native CLI. Schemas are fixed when the eligible preset is composed; only the backend process starts lazily. Do not discover or inject tools from MCP on agent/created. A future MCP transport would forward these same Host schemas and requires a separate decision, not runtime schema discovery. Maximum six tools and 1,500 additional schema/instruction tokens per standard request, measured with the configured model tokenizer; record bytes as well. If a tokenizer is unavailable, leave the token budget unverified. Compare baseline and new recorded requests, including cold restore; do not hide schema growth through test normalization.

Create `packages/experimental/browser-operation/` for the shared Host service definition, native provider and typed tool consumer, with a server bundle subpath. Create `packages/experimental/desktop-browser/` for the desktop composition and client entry/cards only. The shared package must have no React, desktop-client or desktop-im dependency. Server composition depends on the shared package; desktop composition depends on it and the client package. Deliver all three capability roles together, add browser-use to the actual resolver closure, and test both installed closures. Existing provider conflicts remain explicit and nonfatal to ordinary chat.

### Linux process and tenant ownership

The inspected IM example uses Accept=yes and MaxConnections=1 per tenant socket; do not claim unlimited connections in that example. Multiple tenants, configured instances and restart overlap still require a host-wide cap. DSH_IM_TENANT_ID and authenticated DSH_IM_OPERATOR_IDS remain administrator-owned; model input cannot choose either. Ingress disconnection cancels tenant work, closes browsers and invalidates page references. Cold resume starts a fresh browser and must report lost page state.

B0 must qualify a host-level counted lease shared across service instances, with atomic flock-backed slot acquisition and administrator-provisioned cross-UID permissions (or a privileged lease broker). A directory per isolated service user is not a host-wide limit. Default host cap: two browsers; tenant cap: one; no unbounded wait queue, return busy with retry guidance. Record process start identity and boot identity for stale-lease reconciliation; retain the slot until owned descendants exit. Verify competing processes and distinct tenant UIDs cannot exceed caps, steal leases or inspect another tenant profile.

Proposed configurable defaults: idle eviction after 120 seconds, action timeout 30 seconds, task deadline 300 seconds, profile quota 256 MiB per tenant and browser-memory budget 512 MiB per tenant. These are starting budgets, not measured Chrome usage. B0 selects and proves enforcement across all tenant instances, including a shared tenant slice/cgroup and a compatible service MemoryMax/TasksMax; per-instance MemoryMax is not a tenant-wide quota. Include DSH overhead in provisioning. If the environment cannot enforce the configured budget, keep that platform unqualified. Reconcile quota and leases after crash; delete ephemeral profiles only after processes exit.

P0 records deployed socket/unit settings, KillMode=control-group, TimeoutStopSec, cgroup membership and the actual service user. Systemd group killing is a shutdown backstop, not a substitute for per-session cleanup within a live instance. Prove orderly close before the unit timeout and forced instance shutdown killing detached descendants. Docker/Podman deployments require equivalent owned-container cleanup, adequate configured /dev/shm, an init/reaper and resource limits; validate actual runtime behavior rather than assume the systemd example applies.

### Linux login, environment and IM experience

V1 Linux has an ephemeral profile per tenant/operator/session, private to the service identity, with no saved-login reuse, cookie import or shared tenant credentials. Login-required sites are unavailable in v1; no operator enters another user's credentials. Detect a login wall and return a limitation, not an automated login attempt. Later authenticated browsing needs an operator-ID ownership design; first evaluate viewport/input forwarding through the authenticated DSH Web host before adding VNC/Xvfb or another port. Desktop dedicated-profile login remains a separately qualified path.

P0 checks executable resolution for snap launchers and tests under the real systemd user: a discovered Chromium launcher is not necessarily a compatible browser. Inspect distribution-specific AppArmor/user-namespace denials; if applicable, an administrator-reviewed AppArmor policy for the pinned binary is the remediation candidate, never --no-sandbox or a global protection disable. Record kernel, libc, missing libraries, sandbox support, architecture, shared memory, init and available disk/RAM. Do not apply host policy changes during plan review.

Use the existing authenticated IM ingress and outbox. Reply on admission, on meaningful stage changes and at most once per 30 seconds while active; use the configured 300-second deadline, support cancellation and report timeout with cleanup status. Final text contains outcome (collected/draft/blocked/failed/unverified), source URLs, artifact locations accessible to that user, limitations and next action. Do not expose server-private paths as downloadable links. Rate-limit/deduplicate updates through existing delivery mechanisms and distinguish queued from delivered.

Screenshot delivery is unqualified: B2 must trace the existing bridge's attachment path and perform an authorized real Feishu image test. If unsupported, provide text plus an authenticated Web artifact link only if that path is qualified; otherwise state that the screenshot is retained server-side and not delivered. No base64 dump, public file URL or claim that the user received an attachment. Text-only completion remains independently testable.

### Draft action and request policy

B0.5 defines defense in depth: no Enter inside forms; deny type=submit/image and labels matching 提交/确认/申报/submit/confirm, including ancestor forms and accessible labels; deny ambiguous actions. Permit only typed navigation, inspection and field-edit actions with explicit target validation. Labels alone do not establish safety.

Before navigation or editing, install interception for non-GET/HEAD document requests and fetch/XHR (and deny unsupported request channels such as WebSocket/WebTransport and unobservable service-worker traffic). Abort disallowed requests before transmission, including autosave; validate redirects, popups, frames and sendBeacon paths. Monitoring after dispatch is diagnostic only and cannot undo an external write. B0 must prove the selected CLI/backend can enforce this policy; if it cannot, browser form filling is unavailable and Task 2 produces a local draft only. Do not silently enable raw CDP/eval to bypass the facade restriction.

Use an adversarial local server with an innocently labelled button that writes via fetch, Enter submission, autosave, beacon, iframe, popup and service-worker variants. Assert the server receives zero disallowed mutations, not merely that the UI reported a stop. GET requests can also have side effects, and websites may behave unexpectedly: user copy must call this a best-effort draft guard, never a guarantee of zero external changes. Restrict live form-fill qualification to reviewed portals; unknown portals remain local-draft-only. Preserve the absolute product rule that the assistant does not intentionally perform final submission or upload in v1.

<a id="journey"></a>
## User journey

### Entry and task adaptation

Add a localized capability item beside the existing knowledge, data and content entries through `conversation.hero.capabilities.item`, with an accessible route from the existing conversation capability menu. Keep the chat visible; an optional side panel shows browser progress, artifacts and required user actions.

| Task | User supplies | Visible result | Confirmation point |
| --- | --- | --- | --- |
| Collect funding/project opportunities | Topic, region and date range | Comparable list with original links, captured dates and missing fields | Resolve ambiguous eligibility; do not invent a fit score |
| Prepare an application draft | Website and local project materials | Field-by-field draft and unresolved questions | Never perform final submission in v1; check page autosave behavior |

Template actions stage a readable prompt and retain the current folder, model and task. They never send a prompt or perform a preset switch merely because the user opens the menu. Ordinary browsing needs no second model API key.

First-use states are: not prepared → checking → preparing → ready, with explicit failed/cancelled recovery. Preparation is user-initiated from the capability entry, uses fixed recipes and preserves the draft on failure. Installation permission follows the effective session mode; explain that full-access mode may allow preparation without another prompt. There is no arbitrary package/spec installation tool.

Desktop users log in themselves in the dedicated browser; persistence requires an explicit choice and qualified storage. Linux v1 does not support login-required pages. No platform automatically imports personal profiles or cookies.

<a id="upstream"></a>
## Upstream decisions

### Inspected versions

| Source | Candidate | Finding |
| --- | --- | --- |
| DeepSeek Harness | `dsh-v0.2.2-rc.3`, published November 13 | Latest prerelease; RC1 → RC3 contains 1,574 commits and 4,721 changed files |
| agent-browser | `v0.43.0`, published November 12 | Stable release candidate for integration; pin source and platform assets together |
| Fork registry | `UPSTREAM_PIN = dsh-v0.2.1-alpha.1` | Already uses selective RC1 backports; retain this base pin |

Sources: [Harness RC3 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.3), [RC2 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.2), [agent-browser release](https://github.com/vercel-labs/agent-browser/releases/tag/v0.43.0). Exact fetched identities and patch candidates belong in `.plans/browser-operation-2026-11-15/upstream-evidence.json`; refresh before implementing against a different checkpoint.

RC1 → RC3 does not directly change the main browser MCP provider/runtime implementation, so this integration has no established requirement for a full core migration. Requalify if the chosen adapter demonstrates a missing current API.

### Selected intake

| Item | Decision | Implementation scope and acceptance |
| --- | --- | --- |
| U1: file icon lookup on prototype-key filenames | Include | Adapt Map lookup and tests in `FileTypeIcon.tsx`, `code-file-types.ts` and `file-type-icon.client.spec.tsx`; filenames such as `constructor` must render without a crash |
| U2: pi-ai gateway error classification | Include | Adapt leading HTTP status classification in `llm-pi-ai/src/stream.ts` and `tests/convert.spec.ts`; a 500 response mentioning 401 remains a server failure, using current fork error types |
| Team/Subagent restructuring and lifecycle migration | Separate initiative | Preserve standing teams and released Session behavior; no partial migration in this plugin |
| Dynamic MCP manager and UI API rewrites | Defer | Existing MCP/client seams are the starting point; no automatic manager rename or slot migration |
| Electron updater, upstream CUA and account/policy defaults | Exclude | They do not match this Tauri fork's ownership and distribution |
| Default search/network policy, Worktree cleanup and Office ingestion | Separate decisions | No default network change, automatic directory deletion or duplicate document runtime in this batch |

Each accepted fix gets its own BackportEntry in `scripts/upstream-intake-registry.ts`, with `sourceTag: 'dsh-v0.2.2-rc.3'`, the unchanged alpha base pin, source files and imported/adapted disposition. Do not advance `UPSTREAM_PIN`, relabel the product RC3 or bulk-copy packages. Current Node floor `>=24.9.0` already matches the tag; a pnpm upgrade is not required solely for version parity.

<a id="tasks"></a>
## Implementation tasks

All paths named as new files below are proposed. For each task, add a failing behavior test before code, run the focused check, implement, verify and commit only the reviewed files. A qualified exit releases the next dependent task; do not replace missing platform evidence with a passing skip.

### P0: preserve the baseline and freeze inputs

**Files:** create `.plans/browser-operation-2026-11-15/checkpoint.json`, `baseline.md`, `upstream-evidence.json` and `compatibility.md`; inspect `scripts/desktop-profile-plugins.json`, `scripts/desktop-bundled-skills.json` and the intake registry.

1. Capture HEAD, branch, file status, installer identities and the existing profile composition. Preserve unrelated deck/comparison document edits and `scripts/desktop-macos-preparation.ts`; prepare an explicit inclusion list before creating a reviewable checkpoint and isolated implementation worktree.

2. Freeze release-tag source, asset URLs, SHA-256 digests, licenses and supported platforms. Recheck daemon, MCP target override and installer behavior against the release tag: observations from newer main source are qualification questions, not release guarantees.

3. Record existing focused browser/runtime, distribution and profile tests as a baseline. Record GitHub Actions dispatch availability: the last attempted Windows dispatch returned “Actions has been disabled for this repository”; a new run must actually start before promising an EXE build.

**Exit:** reproducible checkpoint, preserved user work, immutable dependency candidates and separate inherited failures. No installer overwrite or core migration in P0.

### U: accept bounded upstream fixes

**Files:** the U1 files under `packages/client/ui-primitives/`; U2 under `packages/llm/llm-pi-ai/`; each affected README pair, focused tests and `scripts/upstream-intake-registry.ts`. Exact source commits are in the evidence file.

1. Implement U1 and U2 independently against current APIs. U1 tests ordinary names, prototype keys and unknown types. U2 tests leading 500/502 with misleading 400/401 text, true 401 and 429, and unclassified statuses.

2. Run focused owner tests and `pnpm run verify-upstream-intake`; register only accepted fixes. Record U4 as equivalent, accepted with prerequisites or deferred. Document any externally visible break immediately through the upgrade-guide workflow.

**Exit:** U1/U2 pass owner tests and intake checks independently and can ship separately. U3 is a separate Linux task covering subprocess-local linux-execve, linux-scope, process-inspector, runner-launch, runner-protocol, spawn and spawn-runner with their tests; source patch family remains in the evidence file and requires coherent dependency review. U4 separately compares current retry semantics and is not part of browser implementation.

### B0: qualify composition, permissions and process ownership

**Files:** read `packages/browser-use/browser-use/src/`, `packages/experimental/browser-use-runtime/src/`, both browser MCP providers and `packages/experimental/desktop-operation/`; create qualification tests under `packages/experimental/browser-operation/tests/` and record decisions in `compatibility.md`. Read architecture and defensive-pattern rules before lifecycle code.

1. Prove option A through the real Host: fixed tools exist from standard Session creation, missing dependencies return logged setup guidance, and the next call after preparation starts the browser. Verify cold-restored Sessions, restricted-preset isolation and model/draft preservation; do not dynamically append MCP tools through agent/created.

2. Implement the fixed Host schemas forwarding to fixed-argument CLI calls as decided above; reject model overrides of session, namespace, profile, executable and extra arguments before spawn.

3. Test CLI → detached daemon → browser ownership with real processes. Cover cancellation during startup/action, timeout, plugin unload, Session close and application exit; record descendant identities and assert owned processes exit. Separately verify an unrelated user browser survives. A CLI promise settling is insufficient.

4. Qualify explicit scoped close and crash recovery; never kill by bare process name or use global close-all. Treat internal foreground/supervised flags only as candidates until verified. If no supported path meets cleanup requirements, keep the adapter unavailable and document the missing upstream capability; do not ship a default leaking daemon.

5. Qualify the draft action/request policy above with adversarial pages and pre-transmission interception; deliver local drafts only if enforcement is incomplete.

**Exit:** chosen invocation path, a real Host composition trace, isolation/permission tests and native process evidence on each intended platform. Unknown release behavior is a blocked qualification, not an assumption.

### B1: implement the lightweight browser bundle and lazy setup

**New files:** `packages/experimental/browser-operation/package.json`, `cordis.patch.yml`, `src/index.ts`, `config.ts`, `runtime.ts`, `runner.ts`, `installer.ts`, `tools.ts`, `presentation.ts`, `dependency-lock.json`, README pair and owner tests. This is a Host-only shared package; expose service/provider/tools and server-bundle subpaths. The desktop client package owns the separate dual-face desktop bundle.

1. Define provider/service/consumer ownership and validated config for concurrency, deadlines, output limits, runtime location. Reuse `SessionResources` where qualified. Bind one branded browser identity to one DSH Session; serialize actions within it and isolate parallel Sessions.

2. Implement the smallest typed tools needed for navigation, snapshot/locators, click/fill/select, screenshot and scoped close. Refresh element references after relevant page changes. Keep observations reconstructable from Session logs, spill bounded results and present screenshots as attachments; keep secrets out of results and diagnostics.

3. Use plugin-owned runtimes first; an administrator override must be explicit and qualified. Verify pinned platform artifacts before execution, install atomically and retain a usable previous runtime on failure. Prefer a compatible installed browser executable with a dedicated profile; otherwise prepare a pinned private browser. Upstream install's latest-browser resolution is not a reproducible recipe.

4. Read `agent-reach/src/installer.ts`, `setup.ts`, `runtime-lock.ts` and `installation-record.ts` for reusable preparation behavior without copying an unrelated platform catalog. Lock concurrent installs, clean failed stages and support retry. Missing dependencies leave the visible entry available; no dependency download on normal boot.

5. Test checksum mismatch before execution, interrupted preparation, offline startup, occupied provider, two-Session isolation and release/reacquire. Persist runtime/profile versions outside Session logs; any new persisted type or event follows the declared review and migration process. Do not promise browser-page restoration on cold Session restore.

**Exit:** no browser process at boot, fixed verified dependencies, real task tools within existing permissions, passing lifecycle qualification and a documented setup/recovery path.

### B2: implement the entry, task templates and readable feedback

**New files:** `desktop-browser/src/client/index.ts`, `BrowserOperationEntry.tsx`, `BrowserOperationCard.tsx`, `locales.ts`, CSS and client tests; `apps/web/tests/browser-operation.snapshot.ts` and `browser-operation.e2e.ts`. **Modify:** `scripts/desktop-profile-plugins.json`, resolver manifests required by the actual dependency closure, and the existing skill manifest only if a curated task skill is added.

1. Compose the entry through existing capability slots, using `desktop-ask-data/src/client/AskDataChip.tsx` and `desktop-media/src/client/CreationShortcuts.tsx` as integration references. Keep official desktop shell and companion product logic untouched. Verify new and existing conversations, narrow windows, keyboard access and locale-owned Chinese copy.

2. Implement the two task templates above with inspectable proposed actions and clear required inputs. Show real statuses: preparing, browsing, waiting for login/decision, completed, failed or outcome uncertain. A filled form is a draft, not a submitted application; show any detected autosave side effect.

3. Add a keyless recorded Session through the real Host controller for request → page observation → user decision → final result. Replay exported/logged content faithfully; storage-only question state must be obtained from the actual remote service in card tests. Paid re-recording, if necessary, requires a bounded applicable authorization.

4. Exercise the entry against a real local website with fixtures for search, form draft and page autosave. Bind loopback port 0 and clean listeners after each test. Use the real native browser, not hand-mounted callbacks; record which evidence is local-fixture behavior and which is an authorized real-site check.

**Exit:** ordinary users can discover and start both tasks without backend configuration; missing dependencies and human decisions are explained in place, and existing assistants remain usable.

<a id="acceptance"></a>
## Acceptance and delivery

### Required evidence

| Area | Required evidence |
| --- | --- |
| Upstream | Independent U1/U2 tests, per-item registry entries and no accidental core/Team migration |
| Ownership | Real descendant exit on cancellation/timeout/unload/shutdown, crash reconciliation and unrelated user-browser survival |
| Permissions | Target override rejected before spawn; attachment upload, arbitrary file access and final submission prohibited; personal sessions not imported |
| Model/user output | Keyless recorded Host Session, correct tool cards and honest collection/draft status |
| Product entry | New/open conversations, first-use failure/retry, two tasks, custom model retained and no tool leakage |
| Distribution | Mac/Windows installed-profile closure and Linux server-profile closure; dependency absence/recovery and no bundled browser |
| Resources | Baseline/new installer sizes, first-use download/disk cost, startup effect and residual-process count |

Planned checks include focused Vitest owner tests, the named recorded Session and browser cases, `pnpm run typecheck`, `pnpm run verify-client-ui-i18n`, `pnpm run verify-upstream-intake`, `pnpm run test:docs`, affected build/hygiene checks and the repository pre-push procedure. Record exact commands and results during execution; this list is not a passed-test report.

Planned commands (not counted as passed before execution):

```sh
pnpm exec vitest run packages/client/ui-primitives/tests/file-type-icon.client.spec.tsx
pnpm exec vitest run packages/llm/llm-pi-ai/tests/convert.spec.ts packages/llm/llm-pi-ai/tests/adapter.spec.ts
pnpm exec vitest run packages/experimental/browser-operation/tests packages/experimental/desktop-browser/tests
pnpm run test:snapshot -t browser-operation
pnpm run verify-client-ui-i18n
pnpm run verify-upstream-intake
```

Missing agent-browser/browser binaries or unavailable native platforms must produce an explicit incomplete qualification. Unit tests may use typed fixtures; lifecycle and installed-product acceptance cannot be replaced by mock process cleanup, widened timeouts or skipped tests.

### Release sequence and limits

Sequence: independent U1/U2 intake; P0 including download/Actions readiness → Task 1 on existing web tools and B0 qualification per platform → B1 → B2 two-task entry → installed acceptance. B0 chooses the invocation/supervision mechanism, not activation option A, which is settled here.

Keep platform executable size distinct from installer growth: release assets are roughly 18–20 MB each before integration, and browser downloads are additional first-use costs. Store platform assets, licenses and rollback records explicitly; do not bundle all architectures or Chrome into every DMG/EXE.

After source review and passing relevant tests, commit and push only this initiative's files. Build through the existing DMG pipeline and a real GitHub Windows run, verify hashes and installed behavior, then replace canonical `dist/octopus_DSH.dmg` / `dist/octopus_DSH_Setup.exe`. Delete superseded artifacts and this initiative's worktree only after validated replacements exist. A blocked Actions run leaves Windows delivery incomplete.

### Decisions that remain evidence-dependent

Remaining evidence: fixed-CLI pre-transmission control, cross-UID host leases and tenant quotas, measured platform resource use, domestic mirror availability and IM image delivery. Unqualified capabilities stay disabled; unavailable Linux environments allow an implemented/runtime-unverified status, never a waiver for observed lifecycle or isolation defects.

<a id="dev-note"></a>
## Dev Note

This expiring cross-package plan describes proposed work. Package READMEs will own shipped behavior; the intake registry will own accepted upstream deltas. The English/Chinese pair is recorded together; no translation exclusion is added.
