# Octopus desktop-operation Cua Driver integration plan

English | [中文](2026-12-01-octopus-desktop-operation-cua-driver.zh.md)

## Goal and scope

Bring Cua Driver (`trycua/cua` core `cua-driver`, upstream tag `cua-driver-rs-v0.28.0`) into `octopus_DSH` as a supervised, cross-platform (`darwin-arm64`, `win32-x64`, and optional `darwin-x64`) backend for the opt-in `desktop-operation` preset, without changing `apps/desktop`, `packages/bundle/desktop-app`, or the default `standard` assistant.

This plan builds on the existing `desktop-operation` supervisor, lease, and per-Agent MCP launch, and on the two experimental Cua Driver packages, while preserving the isolation, signing, size, and ordinary-user UX guarantees established by the current desktop overlays. [Computer use](../subsystems/computer-use.md) · [Computer-use registration decision](../../.agents/notes/implemented/architecture/2026-09-12-computer-use-provider-registration.md)

Out of scope: bundling `cua-perception` (OmniParser, AGPL-3.0-only), embedding `@trycua/cua-driver` inside the desktop companion Node process, bundling `ego-lite` or a full Chromium runtime, mounting `@deepseek-ai/dsh-computer-use` in this preset, or granting automatic OS permissions.

## Current baseline and gaps

| Dimension | Current `desktop-operation` (`agent-desktop 1.2.0`) | Existing `computer-use-cua-driver-*` packages | Target `octopus_DSH` desktop integration |
| --- | --- | --- | --- |
| Supported hosts | `darwin-arm64` only ([platform.ts](../../packages/experimental/desktop-operation/src/platform.ts)) | macOS, Windows, Linux (upstream Cua Driver) | `darwin-arm64` + `win32-x64` first; `darwin-x64` optional |
| Process isolation | Supervised stdio MCP child ([supervisor.ts](../../packages/experimental/desktop-operation/src/supervisor.ts)) | `native` runs in-process; `mcp` runs external executable | Always out-of-process supervised stdio MCP child |
| Shared-desktop lease | POSIX `flock` on `<appData>/agent-desktop.lock` passed via fd 3 ([lease.ts](../../packages/experimental/desktop-operation/src/lease.ts)) | None (caller-coordinated across Sessions) | Same lock file for both backends on POSIX; single-instance named pipe plus kill-on-close job on Windows |
| Per-Agent activation | Raw `dsh-mcp-client` fiber per Agent on `agent/created` ([index.ts](../../packages/experimental/desktop-operation/src/index.ts)); `composePresetPlugins` refuses any `computer-use` row | `ctx.computerUse` registration, one provider per composition | Unchanged raw per-Agent `dsh-mcp-client`; backend selects launch, `serverName`, and skill |
| Installed preset | Copied once to `~/.dsh/.agent-presets/desktop-operation`; an existing directory is never refreshed, so its `skills/agent-desktop` and the description "在这台 Mac 上…" persist | Not applicable | Backend skill and platform description come from the package at registration, not from the copy-once directory |
| Desktop interaction model | Shared desktop MCP catalog (67 tools) | Native accessibility tree (macOS AX / Windows UIA), background window targeting, `verify_state`, recorded `replay_trajectory` (inline `run_steps` absent in `0.28.0`) | Background-first window targeting + sequential `element_token` actions verified via `verify_state` + durable screenshot attachments (inline batching unverified in `0.28.0`) |
| Packaging and size | Offline-staged archive via `AGENT_DESKTOP_ARCHIVE` in `build-dmg.sh` | `native` npm optionalDependency is ~50.6 MB uncompressed on `darwin-arm64` (`libcua_driver_sdk.dylib` 49 MB + `cua_driver_node_runtime.node` 1.6 MB) | Pinned SHA-256 standalone `cua-driver` binary with explicit DMG/EXE size budget or lazy first-use preparation |
| License posture | Apache-2.0 (`PIN.json` + `LICENSE`) | Core `cua-driver` is MIT; `cua_driver_node_runtime.node` is MPL-2.0; optional `cua-perception` is AGPL-3.0-only | MIT standalone `cua-driver` preferred; hard packaging check banning `cua-perception` and any AGPL artifact |
| User permission UX | Startup `agent-desktop status` probe with Chinese refusal copy | No desktop permission UI; `check_permissions` tool only | Non-prompting startup probe + Chinese guidance for macOS TCC and Windows UIPI |

References: [desktop-operation](../../packages/experimental/desktop-operation/README.md) · [Cua Driver MCP](../../packages/experimental/computer-use-cua-driver-mcp/README.md) · [Cua Driver native](../../packages/experimental/computer-use-cua-driver-native/README.md) · [desktop-browser](../../packages/experimental/desktop-browser/README.md)

## Architecture decisions

### 1. Out-of-process execution only (no in-process native addon in the companion)

Do not mount `@deepseek-ai/dsh-experimental-computer-use-cua-driver-native` directly inside the Octopus desktop companion Node host. Native crashes, accessibility deadlocks, or macOS/Windows FFI faults inside the companion process would terminate every active Session and Tauri transport stream.

Use an out-of-process stdio MCP child owned by `packages/experimental/desktop-operation`’s supervisor. Compare two candidate child runtimes during Stage 0 and standardize on one:

- **Candidate A (Recommended): Pinned standalone `cua-driver` executable launched as `cua-driver mcp`, plus `--direct` on macOS.** Without `--direct`, the macOS runtime does not run in the MCP process, so desktop access would happen outside the supervisor's lease and under another process's TCC grants. With `--direct`, the runtime runs inside the supervised child and uses the grants of the launching Octopus app. Stage the bare CLI, not the upstream `CuaDriver.app`. Candidate A eliminates Node N-API ABI coupling, avoids shipping the MPL-2.0 `cua_driver_node_runtime.node` wrapper, aligns directly with [computer-use-cua-driver-mcp](../../packages/experimental/computer-use-cua-driver-mcp/README.md), and keeps per-platform binary staging and codesigning uniform with `agent-desktop` and `agent-browser`.
- **Candidate B (Fallback): Isolated child Node worker wrapping `@trycua/cua-driver@0.28.0`.** Reuses the already-pinned npm optionalDependencies (`@trycua/cua-driver-darwin-arm64`, `@trycua/cua-driver-win32-x64-msvc`) via a minimal stdio MCP wrapper process. Only choose Candidate B if standalone `cua-driver` release binaries cannot meet signing, notarization, or offline-reproducibility checks; Candidate B adds ~50.6 MB uncompressed per platform and requires carrying the MPL-2.0 notice (`node-runtime-NOTICE.md`) in `THIRD_PARTY_NOTICES.md`.

### 2. Preset isolation and per-Agent activation

Keep `desktop-operation` as an opt-in named preset (`桌面操作`) registered by `@deepseek-ai/dsh-experimental-desktop-operation` without inserting any MCP client or computer-use provider into the profile root or the default `standard` assistant. Keep the existing `external-review` plugin row in `packages/experimental/desktop-operation/cordis.patch.yml` untouched.

Keep the current activation path: `bindDesktopAgents` starts one raw `dsh-mcp-client` fiber on `agent/created` for an Agent whose composed preset is `desktop-operation`. The backend changes only the values in `DesktopMcpLaunch`: the supervisor's child command and arguments, the child environment, and `serverName` (`agent-desktop` or `cua-driver`). The model therefore sees `mcp__cua-driver__<tool>` names for the new backend; `dsh-mcp-client` already sanitizes and truncates public tool names to the 64-character DeepSeek function-name limit.

Do not mount `@deepseek-ai/dsh-computer-use` or a `computer-use-cua-driver-*` provider in this preset. `composePresetPlugins` refuses any `computer-use` row, and `preset-boundary.spec.ts` asserts that refusal; both stay unchanged. `ctx.computerUse` enforces one provider per composition and does not serialize Sessions, while the shared-desktop lease already excludes concurrent Agents across processes, so a second exclusion mechanism has no consumer.

### 3. Cross-platform exclusive desktop lease

`packages/experimental/desktop-operation/src/lease.ts` statically imports `@deepseek-ai/node-addon-system/flock`, which supports POSIX (`darwin`/`linux`) and does not support `win32`. A single shared desktop still requires mutual exclusion across concurrent `desktop-operation` Agents, processes, and backends.

Split lease acquisition behind a platform-selected `DesktopLease` adapter in `src/lease.ts`, and load the flock binding only on POSIX so the Windows supervisor never resolves the POSIX addon:

- **macOS (`darwin-arm64`, `darwin-x64`):** Keep the existing nonblocking exclusive `flock` on `<appDataDirectory>/agent-desktop.lock`, inherited on stdio fd 3, so killing the supervisor cannot drop the lease while the child still runs. Both backends use this same path; a backend-specific lock file would let an `agent-desktop` child and a `cua-driver` child drive one desktop at the same time. The file is never renamed or unlinked.
- **Windows (`win32-x64`):** The supervisor listens on `\\.\pipe\octopus-desktop-operation-<sha256(appDataDirectory)>` with `net.Server`; libuv creates the first pipe instance exclusively, so a second listener fails with `EADDRINUSE`, which maps to `DesktopLeaseBusyError` and `SHARED_DESKTOP_LEASE_HELD`. Before starting the driver, contain it in a dedicated kill-on-close Windows job that disallows breakaway, including helper processes. If containment cannot be established before execution, abort the launch. Use a Windows-specific supervisor launcher that creates the driver suspended, assigns it to the dedicated job and resumes it only on success. On assignment failure terminate and reap the suspended child. Stage and verify the launcher with the EXE. Stage 0 prototypes this path and Stage 3 exercises child and grandchild termination on installed Windows.

### 4. Delivery model and installer size budget

Octopus installers are size-sensitive. Match the runtime delivery mode to the measured compressed artifact delta in Stage 0 (treating Stage 0 single-file compression figures as estimates until real built DMG and Windows NSIS EXE deltas are verified in Stages 2 and 3):

- **Threshold ≤ 15 MB compressed per installer:** Stage the pinned platform binary offline into `profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/` during `build-dmg.sh` and `build-exe.mjs`, verified by SHA-256 `PIN.json` before signing, giving ordinary users zero-download first use.
- **Threshold > 15 MB compressed per installer:** Adopt the lazy first-use preparation pattern already proven by [browser-operation](../../packages/experimental/browser-operation/README.md) and [desktop-browser](../../packages/experimental/desktop-browser/README.md): keep the DMG/EXE slim, expose explicit `getStatus` / `prepare` / `cancelPrepare` remotes, verify exact byte length and SHA-256 against a checked-in `dependency-lock.json` before atomic promotion into `<appDataDirectory>/runtimes/desktop-operation/`, and never auto-download at startup. Support an offline archive override for managed/air-gapped deployments.

### 5. License hygiene and supply-chain checks

Enforce third-party license rules mechanically in packaging and CI verification scripts:

- Pin exact upstream release tag, platform artifact filenames, byte lengths, and SHA-256 digests in `PIN.json` (or `dependency-lock.json`).
- Allow only MIT `cua-driver` core artifacts (and MPL-2.0 `cua_driver_node_runtime.node` + `node-runtime-NOTICE.md` only if Candidate B is selected).
- Add a hard check in `scripts/verify-desktop-bundle.sh` and `scripts/verify-desktop-exe.mjs` that fails the build if any `cua-perception`, OmniParser, GPL, or AGPL-3.0 artifact or dependency enters `profile-plugins/` or companion `node_modules`. Prove the check by running it once against a fixture tree that contains a `cua-perception` file.
- Include the pinned `LICENSE` file in staged assets and update `THIRD_PARTY_NOTICES.md` in the same PR that ships the binary. Component/string screening catches known disallowed files (`cua-perception`, OmniParser, MPL-2.0 runtime, explicit GPL/AGPL markers), while full transitive dependency/SBOM license verification and Windows `WinVerifyTrust` trust-chain validation remain required before release distribution.

### 6. Permissions, safety boundaries, and Chinese desktop UX

Ordinary desktop users cannot be expected to debug OS security prompts from raw MCP JSON errors:

- **Startup permission probe:** `check_permissions` is an MCP tool, not a CLI subcommand. For the `cua-driver` backend, the registrar's probe opens one short MCP session (initialize, `tools/call check_permissions` with `prompt: false`, close) under the existing `statusTimeoutMs` (default 5000 ms), only after acquiring the same nonblocking desktop lease and holding it through subprocess exit, and maps the result to the same `ready` / `denied` / `unavailable` values `desktopOperationDescription` already consumes. Stage 0 confirmed on `darwin-arm64` that this leased supervised probe holds the lock, rejects concurrent launches without spawning a second driver, leaves frontmost focus unchanged, and spawns zero child processes; because the Stage 0 macOS host already held Accessibility and Screen Recording grants, ungranted TCC prompt-suppression and denied-state reporting remain unverified until Stage 2 tests an ungranted host. Never mutate TCC silently. Publish concise Chinese guidance naming the System Settings pane (Accessibility `辅助功能`, Screen Recording `屏幕录制`) and stating that Octopus must restart after granting Screen Recording. Test with an active Agent holding the lease: report busy, retain the last known permission state and spawn no probe child.
- **Windows UIA / UIPI notice:** Document UIPI limits clearly in Chinese (non-elevated Octopus cannot operate Administrator-elevated windows or UAC secure prompts). Every Windows child process hides its console window, as the existing `every_desktop_child_process_hides_its_console` Tauri test requires of desktop spawns.
- **Platform-correct preset text:** The packaged description says "在这台 Mac 上…". Move the per-platform sentence into `desktopOperationCopy` so a Windows host never shows Mac wording, including for users whose preset directory was copied earlier.
- **Background-first model guidance:** Ship a `cua-driver` skill modeled on [computer-use-cua-driver-native](../../packages/experimental/computer-use-cua-driver-native/README.md#model-experience): discover exact app and window first, capture fresh state before acting, prefer `element_token` over raw coordinates, prefer background delivery without silent foreground retry on refusal, use sequential `element_token` actions and `verify_state` on pinned `0.28.0` (inline `run_steps` batching is absent in `0.28.0` and remains unverified until a pinned release provides it), forbid `install_ffmpeg`, `check_for_update`, and personal-profile browser attachment, and inspect state after cancellation because delivered input is not rolled back. The supervisor must disable `cua-driver` telemetry and update checks via environment variables.
- **Text-only model routes:** The default catalog declares image input for `DeepSeek-V4.1-Flash` and text-only input for `DeepSeek-V4-Pro`. The skill must complete tasks from the AX/UIA tree alone, and screenshots stay supplementary.
- **Image attachment admission:** Keep durable screenshot attachments routed through the existing `dsh-mcp-client` image admission pipeline so raw base64 payloads never bloat Session logs, and surface the bridge's diagnostic when the selected model route does not declare image input.

### 7. Installed preset refresh

`installDesktopOperationPreset` copies the packaged preset only when `~/.dsh/.agent-presets/desktop-operation` is absent, and the composition loads skills from that directory. Existing users would therefore keep `skills/agent-desktop` after a backend switch, and a `cua-driver` Agent would receive the `agent-desktop` skill.

Keep the copy-once directory for user-editable composition and user-added skills. Stage each backend's skill under the package asset directory (`native/skills/<backend>/`, as `agent-desktop` already does), and have `composePresetPlugins` point the `skill-filesystem` row's `customSkillDirs` at the user directory plus the selected backend's package directory. On registration, delete the copied `skills/agent-desktop` only when its bytes match the `skill.sha256` in `PIN.json`, so a user-edited copy stays.

## Staged implementation plan

### Stage 0: Benchmark and backend selection spike (no user-facing change)

1. Verify standalone `cua-driver` at `cua-driver-rs-v0.28.0` in `mcp` mode (`--direct` on macOS) on both `darwin-arm64` and `win32-x64` against the existing [computer-use-cua-driver-mcp](../../packages/experimental/computer-use-cua-driver-mcp/README.md) e2e test (`DSH_COMPUTER_USE_MCP_EXECUTABLE`). Record whether upstream publishes a signed standalone binary for each platform.
2. Measure and record in a spike report: uncompressed and compressed binary size per platform, discovered tool count and schema token overhead vs `agent-desktop 1.2.0` (67 tools), cold-start latency, background-window hit rate across five target apps (Finder/Explorer, Chrome/Edge, Excel/WPS, Feishu/WeChat, TextEdit/Notepad), task success on both `DeepSeek-V4.1-Flash` (image input) and `DeepSeek-V4-Pro` (text only), whether inline batching (`run_steps`) is present or absent, helper processes spawned on Windows, whether leased `check_permissions` with `prompt: false` runs cleanly without contention leaks, and macOS `codesign` + notarization behavior.
3. Lock two decisions before Stage 1 begins: Candidate A (standalone CLI) vs Candidate B (isolated Node worker), and offline-bundled vs lazy-prepared delivery based on the 15 MB compressed size threshold.
4. **Stage 0 recorded status:** The `darwin-arm64` benign-fixture subset passes ([Stage 0 report](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.md)), selecting Candidate A on `darwin-arm64` while keeping Candidate A provisional for `win32-x64` and treating standalone compression figures as estimates pending actual built DMG (Stage 2) and Windows EXE (Stage 3) deltas. Windows `win32-x64` execution, `darwin-x64` execution, ungranted macOS TCC behavior, the five-app personal/lab matrix, live DeepSeek API runs, Windows `WinVerifyTrust` trust-chain validation, full transitive SBOM license verification, inline `run_steps` batching (absent in `0.28.0`), and macOS Developer ID notarization remain open.

### Stage 1: Backend adapter, cross-platform lease, and supervisor refactor

1. Extend `packages/experimental/desktop-operation` with an explicit validated `backend` config field (`'agent-desktop' | 'cua-driver'`, initially defaulting to `'agent-desktop'` until Stage 2 acceptance passes) so migration stays reversible.
2. Refactor `src/assets.ts`, `src/platform.ts`, `src/preset.ts`, `src/refusal.ts`, and `src/supervisor.ts` so backend-specific binary paths, startup permission probes, environment variables, launch arguments, `serverName`, and skill directory live behind a typed `resolveBackend(config, platform, arch): BackendSpec` step rather than hardcoded `agent-desktop` paths. The supervisor stops forwarding `AGENT_DESKTOP_*` variables to a `cua-driver` child.
3. Implement the Windows named-pipe lease in `src/lease.ts` beside the existing POSIX `flock`, load the flock binding only on POSIX, keep the single `agent-desktop.lock` path for both backends, and hide child consoles on `win32`.
4. Implement the installed-preset refresh from decision 7 and move the per-platform preset description into `desktopOperationCopy`.
5. Add the `cua-driver` skill and Chinese copy (`src/copy.ts`, plus client locale entries if a status card or modal is added), covering macOS TCC missing grants, Windows UIPI refusal, lease contention (`SHARED_DESKTOP_LEASE_HELD`), and text-only model routes.
6. Add unit and mock-MCP lifecycle tests: both backend resolutions; POSIX contention between an `agent-desktop` child and a `cua-driver` child on the same lock file; Windows contention; on Windows, killing the supervisor terminates the child and frees the pipe, and killing the child makes the supervisor exit and free the pipe; startup timeout; child crash without companion crash; cancellation propagation; stale installed preset without `agent-desktop` skill leakage; and `standard` preset isolation.
7. Add a REAL-composition test that boots a test-only `cordis.yml` through the Loader with a mock Cua Driver MCP server and asserts the `mcp__cua-driver__*` catalog, and a keyless recorded-session snapshot under `snapshots/session/` that pins the model-visible tool catalog and skill text for the `cua-driver` backend.

### Stage 2: macOS DMG staging, signing, and verification

1. Add staging and unsigned digest verification scripts for pinned Cua Driver macOS assets (or lazy preparation lockfile + local mirror override if lazy mode is chosen), paralleling `scripts/stage-agent-desktop-assets.ts` and `scripts/verify-agent-desktop-digest.ts`.
2. Wire staging, `codesign`, and bundle verification into [scripts/build-dmg.sh](../../scripts/build-dmg.sh) and [scripts/verify-desktop-bundle.sh](../../scripts/verify-desktop-bundle.sh), including the hard AGPL-3.0 / `cua-perception` exclusion check and DMG size regression check.
3. Keep `@deepseek-ai/dsh-experimental-desktop-operation` pinned in [scripts/desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json) and `lockedBundles`, with `scripts/verify-default-product-isolation.ts` confirming `standard` remains unaffected.
4. Build an installable DMG, measure the real compressed DMG size delta against the 15 MB threshold, install it over a previous Octopus install that already has a copied preset directory, and verify real macOS `desktop-operation` tool discovery (`mcp__cua-driver__*`), leased non-prompting `check_permissions({ prompt: false })` on both granted and ungranted macOS TCC states, background window `get_window_state` and sequential `element_token` actions verified via `verify_state` (inline `run_steps` batching is absent in `0.28.0` and remains unverified), absence of the `agent-desktop` skill, and clean teardown on session close.

### Stage 3: Windows EXE (`win32-x64`) rollout

1. Enable `win32-x64` in `packages/experimental/desktop-operation/src/platform.ts` for the `cua-driver` backend while keeping `agent-desktop` macOS-only.
2. Wire Windows asset staging (or lazy preparation verification) into [scripts/build-exe.mjs](../../scripts/build-exe.mjs), [scripts/verify-desktop-exe.mjs](../../scripts/verify-desktop-exe.mjs), and [.github/workflows/desktop-windows.yml](../../.github/workflows/desktop-windows.yml), including the AGPL-3.0 exclusion check and zero-console-flash verification. `verify-desktop-exe.mjs` must not require the POSIX flock addon on Windows.
3. Trigger `desktop-windows.yml` on `master` (or feature test dispatch) and verify installed Windows EXE startup, `desktop-operation` preset registration with Windows wording, named-pipe lease contention, background UIA window control on Notepad/Explorer/Edge, and honest UIPI error messaging on an elevated window.

### Stage 4: Default cutover and `agent-desktop` retirement

1. Flip `desktop-operation` default `backend` from `'agent-desktop'` to `'cua-driver'` once Stage 2 (macOS) and Stage 3 (Windows) acceptance pass. In the same change, add an upgrade guide under `docs/upgrade-guide/<version>/`: the tool namespace changes from `mcp__agent-desktop__*` to `mcp__cua-driver__*`, resumed Sessions see the new catalog, and `backend: agent-desktop` restores the previous behavior on macOS.
2. After one full release cycle with zero regressions, remove the `agent-desktop` backend, `agent-desktop 1.2.0` archive staging (`AGENT_DESKTOP_ARCHIVE`), `scripts/stage-agent-desktop-assets.ts`, and `scripts/verify-agent-desktop-digest.ts`, with a second upgrade guide entry for the removed config value. Keep the `agent-desktop.lock` path, and keep `packages/experimental/computer-use-cua-driver-mcp` and `packages/experimental/computer-use-cua-driver-native` intact for non-desktop CLI/Web consumers.

## Acceptance gates

| Gate | Required evidence |
| --- | --- |
| Unit & lifecycle reliability | Keyless vitest suites for `desktop-operation` covering `cua-driver` backend resolution, cross-backend POSIX lease exclusion, Windows pipe exclusion and supervisor-kill termination, crash isolation (child crash leaves companion alive), cancellation, stale installed preset, and `standard` preset isolation |
| Composition & snapshot | REAL-composition test asserts the `mcp__cua-driver__*` catalog; `pnpm run test:snapshot` replays the new `cua-driver` session snapshot |
| License & supply-chain check | `PIN.json` / `dependency-lock.json` SHA-256 verification passes before signing; bundle verifiers on macOS and Windows fail on a fixture containing `cua-perception` or AGPL-3.0 artifacts; `THIRD_PARTY_NOTICES.md` updated |
| Package size budget | Compressed DMG and Windows EXE size delta stays within the Stage 0 budget (≤ 15 MB if bundled offline, or ~0 MB if lazy-prepared) |
| Installed macOS verification | Built DMG installed over a previous install runs `desktop-operation` on `darwin-arm64`: leased `check_permissions({ prompt: false })` returns truthful Chinese state on both granted and ungranted macOS TCC hosts, background `get_window_state`, sequential `element_token` actions, and `verify_state` succeed without stealing focus (inline `run_steps` batching is absent in `0.28.0` and remains unverified), the `agent-desktop` skill is absent, second concurrent Agent receives `SHARED_DESKTOP_LEASE_HELD` with no second driver spawned, and closing the Agent releases the lease |
| Installed Windows verification | Built EXE from `desktop-windows.yml` passes `verify-desktop-exe.mjs` on `win32-x64`: zero console flash, Windows preset wording, background UIA action succeeds, second concurrent Agent is rejected cleanly, and killing the supervisor terminates `cua-driver` and frees the lease |
| Documentation & i18n | Package READMEs (Config, Model Experience, Known Limitations), `config-catalog`, upgrade guide, `doc-sync`, and `test:docs` pass with zero hardcoded client copy (`verify-client-ui-i18n`) |

## Risks and mitigations

- **Background delivery refusal on custom-drawn apps (Electron, games, legacy canvases):** Keep the skill rule forbidding silent foreground focus-stealing; report the refusal clearly so the user can choose to bring the window forward manually or switch tasks.
- **Upstream `cua-driver` tool-catalog churn across versions:** Pin exact upstream version and artifact digests. `dsh-mcp-client` truncates long tool names to 64 characters, so a version bump must keep the session snapshot stable and pass the e2e compatibility check before landing.
- **Windows helper containment:** Stage 3 requires a forced supervisor termination with a child and grandchild present. Verify both exit before a subsequent Agent performs any input.
- **macOS notarization / hardened runtime rejection of unsigned nested dylibs:** Verify `codesign --verify --deep --strict` and `spctl` in `build-dmg.sh` and `verify-desktop-bundle.sh` on every staged native binary before publishing.
- **Prompt-injection blast radius on local desktop:** Keep `desktop-operation` opt-in (never enabled on `standard`), keep one-session exclusive lease active, and never combine personal logged-in browser automation (`ego-lite`) with default desktop presets.
