# Octopus Desktop Assistance P0 Qualification Fixture and Operator Guide

English | [中文](README.zh.md)

## Scope

This directory holds the isolated, disposable two-window macOS test fixture (`two-window-fixture.swift`) used for operator-supervised Octopus Desktop Assistance P0 qualification. Qualification runs exclusively against this signed disposable application (`dev.octopus.assist.two-window-fixture`, version `1.0`) and its fixed canonical draft documents (`/tmp/octopus-fixture/form.draft`, `/tmp/octopus-fixture/contact.draft`, and `/tmp/octopus-fixture/notes.draft`). Ordinary production builds keep Guide me, Do it for me, and image assistance disabled by default.

## Prerequisites

Operators must satisfy and manage every prerequisite manually before attempting live qualification; automation never mutates macOS TCC permissions, signs with production credentials, or simulates human input:

1. Apple Silicon macOS host running an internal-readiness `.app` bundle whose `Contents/Resources/resources/assist/manifest.json` seals the pre-built arm64 `fixture/OctopusTwoWindowFixture.app` (`Info.plist` and compiled ad-hoc signed `Contents/MacOS/OctopusTwoWindowFixture` executable SHA-256) plus `fixture/two-window-fixture.swift` via `node scripts/build-assist-helper.mjs --readiness-diagnostic-sealed-policy` (without `--allow-test-harness`) and is outer-signed cleanly so `octopus-assist-helper --verify-seal` reports `ok: true`, `manifestOk: true`, and `allowTestHarness: false`. Public `ctx.desktopAssist` remains default-off even in readiness builds; only the private `/assist-p0-qualify` path targets the sealed fixture.
2. Managed `DEEPSEEK_API_KEY` stored in `$DSH_HOME/.credentials.yaml` (`source: 'file'`) and an existing valid UUID in `$DSH_HOME/.anonymous-user-id`.
3. Manual macOS System Settings grants for the signed `.app` according to the scenario under test: Accessibility for observation and edits, Input Monitoring for Do it for me and observer takeover detection, and Screen Recording only when verifying non-suppressed window titles or crop checks.
4. For `line266-dual-display-and-two-session-isolation`, at least two connected physical displays reported by `system_profiler SPDisplaysDataType -json`.
5. For `line266-tcc-permission-permutations-and-revocation`, an isolated macOS test VM or dedicated test machine where the operator can toggle and revoke TCC permissions manually across all four required permutations without altering a developer workstation.
6. For `line266-tauri-shell-hang-and-crash-recovery`, an isolated launch of the signed Tauri application (`Contents/MacOS/dsh-desktop`) so genuine carrier ancestry and AX liveness can be stalled and reconciled cleanly.

## Commands

Run unattended noninteractive smoke checks (exact 14 IDs, side-effect-free):

```sh
node scripts/verify-desktop-operation-macos-installed.mjs --assist-smoke /path/to/octopus_DSH.app
```

Run full installed verification unattended (exact 20 IDs; exits nonzero while the 6 interactive line-266 cases skip):

```sh
node scripts/verify-desktop-operation-macos-installed.mjs --assist-only /path/to/octopus_DSH.app
```

Run explicit operator qualification preflight and runner entry (requires interactive TTY and sealed readiness manifest; full 20-case runs emit `macos-installed-assist:` JSON while single-scenario `--scenario <id>` runs emit `macos-installed-assist-scenario:` with `fullQualificationEligible: false`; standalone terminals without signed Tauri parent ancestry report `CARRIER_ANCESTRY_UNVERIFIED` rather than bypassing ancestry):

```sh
node scripts/verify-desktop-operation-macos-installed.mjs --assist-qualify /path/to/octopus_DSH.app
```

Inside a running Tauri-parented internal-readiness `.app` build (where sealed `manifest.json` carries `sealedDiagnosticProfile: "p0-two-window-fixture-v1"`), run the readiness-only host command `/assist-p0-qualify status`, `/assist-p0-qualify summary`, or `/assist-p0-qualify <scenario-id>` to invoke `DesktopAssistService.launchTask` through the normal seeded Host, signed supervisor, signed helper, real native SwiftUI Start dialog, floating `NativeControlBarView`, and sealed worker. The in-memory `summary` view reports build-bound `attempted`, `executed` (`passed + failed`), `passed`, `failed`, `skipped`, `notRun`, and `requiredSkipped` counts across all six scenarios, clears and fails closed if mounted build identity drifts, and always keeps `releaseQualificationEligible: false`.

## Proof expectations by scenario

Every scenario binds its verdict to exact installed `appVersion`, `signingMode`, helper `CDHash`, `allowTestHarness: false`, `runId`, `sessionId`, verified disposable fixture identity, monotonic nanosecond bounds, confirmed Host teardown, and cold read-only SQLite history (`teardownConfirmed: true`). Missing preconditions produce `skipped`; tampered, uncorrelated, leaked, or out-of-bounds evidence fails closed as `failed`.

| Scenario ID | Required operator action and fixture proof |
| --- | --- |
| `line266-human-origin-native-start-and-two-window-edit` | Click native Start with physical input while another app remains focused. Fixture JSONL records in-window conditional `field_write` events (`ax-cas-set` or `ax-delayed-cas-set`) for `department` (`Community Services`) and `contact` (`Lin`), `overwroteManualEdit: false`, zero `secure_field_read_violation`, zero focus steal, and `verifiedEdits >= 2`. |
| `line266-human-origin-guide-next-and-takeover-resume` | In Guide me (which displays Next in place of Take over), click physical native Start and Next to emit refreshed `step_guidance`, completed `observe_app` and `point_to_control` v4 tool results, and zero automated `field_write` events. Separately verify physical Take over then Resume in an eligible Edit diagnostic session with distinct `runId`/`sessionId`, backed by monotonic `native_start_confirmed`/`control_event` Host events and an aborted turn followed by a completed resumed turn. |
| `line266-tcc-permission-permutations-and-revocation` | Run `/assist-p0-qualify line266-tcc-permission-permutations-and-revocation` repeatedly after manually toggling macOS System Settings across all four required permutations (`ax-denied`, `sr-denied-suppressed-titles`, `im-denied-guide-allowed-edit-blocked`, and `im-revoked-mid-task`) against the same signed build `CDHash` with zero automated TCC changes. Each permutation requires a successful permission probe, permission-specific refusals (never unrelated lease/active contention), confirmed teardown/history/session, bound Primary `observation_sanitized` or `observer_status` telemetry, confirmed fixture reap before accumulator commit, and a distinct `runId` and monotonic probe timestamp (`im-revoked-mid-task` requires Input Monitoring granted before the run and revoked after); missing telemetry or incomplete sets remain `skipped` and contradictory behavior fails closed. |
| `line266-dual-display-and-two-session-isolation` | Place the two fixture windows across at least two probed physical displays before launching (the runner skips with placement guidance if both windows sit on one display), confirm active session 1 reaches `handshakeReady` and completes (`workerOutcome: "completed"`), verify live `state.json` window identity (`windowNumber`, title, displayId) and canonical documents remain stable across startup, pre-refusal, post-refusal, and final reads, and verify a concurrent second launch fails closed (`TASK_ALREADY_ACTIVE` or `SHARED_DESKTOP_LEASE_HELD`) with zero second helper spawned and targeted alive helper count equal to `1` both before and after refusal. |
| `line266-tauri-shell-hang-and-crash-recovery` | Manually stall the isolated signed Tauri test host over an open pipe during an active run (never send signals from automation) and record strictly monotonic run-bound `shell_liveness_telemetry` timestamps (`stallDetected < revoked < terminated`) with verified `workerPid`, proving revocation within 3000 ms, forced termination within 4500 ms, zero surviving helper/worker/token holders, free `flock`, and independent replacement Host SQLite reconciliation for the same `sessionId` (never same-service cold history). A foreground liveness ping alone fails closed; missing bound telemetry, `workerPid`, or independent replacement evidence skips cleanly. |
| `line266-delayed-setter-and-user-interference` | Launch the fixture with bounded `--delayed-ax-ms` (150 ms) and run `/assist-p0-qualify line266-delayed-setter-and-user-interference` explicitly across repeated operator trials interleaved with real manual typing (the runner never loops model calls automatically). Accumulated unique `(runId, fixturePid, field, incarnation, manualEditVersion)` trials committed after confirmed teardown and fixture reap must reach at least 100 genuine delayed CAS refusals (`conditional_refused` from `ax-delayed-cas-set` — never pre-submission or model failures) with matching preserved final fixture values, zero `overwroteManualEdit: true`, and zero `secure_field_read_violation`. |
