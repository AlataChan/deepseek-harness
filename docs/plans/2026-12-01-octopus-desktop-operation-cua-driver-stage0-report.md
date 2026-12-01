# Octopus desktop-operation Cua Driver Stage 0 qualification report

English | [中文](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.zh.md)

## Scope and host environment

This report records the repeatable Stage 0 benchmark and qualification evidence comparing the current `desktop-operation` backend (`agent-desktop v1.2.0`) against the pinned standalone `cua-driver` (`trycua/cua` tag `cua-driver-rs-v0.28.0`) over real out-of-process stdio MCP. It executes Stage 0 of the [Cua Driver integration plan](2026-12-01-octopus-desktop-operation-cua-driver.md) and section 5 of the [local-cloud upgrade plan](2026-12-01-octopus-local-cloud-upgrade.md) without changing `apps/desktop`, `packages/bundle/desktop-app`, the default `standard` assistant, or `packages/experimental/desktop-operation/src/` defaults.

All live executions ran on `darwin-arm64` (macOS Darwin 25.5.0, Apple Silicon, Node `v24.14.0`, Swift 6.3.3) with isolated temporary state directories, disabled driver telemetry and update checks, and dedicated benign Swift fixture apps (`OctopusStage0Controls`, `OctopusStage0Editor`, `OctopusStage0WebView`, and `OctopusStage0FocusHolder`). No personal applications, user profiles, OS TCC settings, installed user applications, or live IM channels were modified or accessed.

## Locked Stage 0 decisions

Before Stage 1 begins, the Stage 0 evidence locks two architecture choices and records the exact fallback condition for delivery mode.

| Decision | Locked selection | Evidence and condition |
| --- | --- | --- |
| Runtime candidate | **Candidate A: Pinned standalone `cua-driver` CLI (`mcp --direct` on macOS, `mcp` on Windows)** | MIT-only when staging the single CLI binary; signed upstream by `Cua AI, Inc.` on both macOS and Windows; zero external dylib/DLL imports; passes `computer-use-cua-driver-mcp` e2e and DSH supervised stdio MCP. Candidate B (`@trycua/cua-driver@0.28.0`) pulls MPL-2.0 `cua_driver_node_runtime.node` whose macOS Mach-O fails `codesign --verify` and exceeds 15 MB compressed (`18.21 MB`). |
| Delivery model (15 MB compressed delta threshold) | **Offline-bundled single-arch CLI binary (conditional on Stage 2/3 checks); lazy first-use preparation as fallback** | Raw upstream composite archives (`43.49 MB` macOS, `29.01 MB` Windows) and unthinned universal macOS `cua-driver` (`27.60 MB` UDZO DMG) exceed 15 MB. Staging only the single-arch MIT executable keeps compressed deltas under 15 MB on both platforms: `12.46 MB` (`11.88 MiB`) default UDZO DMG for `lipo -thin arm64` macOS `cua-driver`, and `11.24 MB` (`10.72 MiB`) gzip-9 / `7.29 MB` (`6.95 MiB`) LZMA-6 (NSIS-comparable) for Windows `cua-driver.exe` alone. If Stage 2 notarization rejects thinned `arm64` or Stage 3 shows Windows `cua-driver.exe` requires `cua-driver-uia.exe` (`21.16 MB` raw), switch immediately to lazy first-use preparation modeled on [browser-operation](../../packages/experimental/browser-operation/README.md). |

## Upstream artifacts, sizes, signing, and license hygiene

All six pinned upstream archives downloaded cleanly and matched the published SHA-256 digests byte-for-byte. Both `cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz` and `cua-driver-rs-0.28.0-windows-x86_64-binary.zip` are composite archives containing SDK libraries, the MPL-2.0 Node runtime addon (`cua_driver_node_runtime.node`), cursor theme tools, and headers alongside the standalone CLI; Stage 2 and Stage 3 staging scripts must extract only the standalone CLI binary and reject all non-MIT components.

| Artifact / payload | Platform | Uncompressed bytes | Compressed bytes | Upstream signature | License and hygiene |
| --- | --- | --- | --- | --- | --- |
| `agent-desktop-v1.2.0-aarch64-apple-darwin.tar.gz` (`agent-desktop` + helper) | `darwin-arm64` | `4,354,064` (`4.15 MiB`) | `2,230,641` (`2.13 MiB`, `.tar.gz`) | Ad-hoc linker-signed (`codesign --verify` ok; `spctl` rejected until Octopus signing) | Apache-2.0; current baseline |
| `cua-driver-rs-0.28.0-darwin-universal-binary.tar.gz` (composite archive, 5 files) | `darwin` universal | `124,082,338` (`118.33 MiB`) | `43,487,545` (`41.47 MiB`, `.tar.gz`) | Mixed: CLI/dylib Developer ID; `.node` ad-hoc unsigned | Contains MPL-2.0 `cua_driver_node_runtime.node`; do not unpack whole archive |
| Standalone `cua-driver` universal (`x86_64` + `arm64`) | `darwin` universal | `65,520,416` (`62.49 MiB`) | `24,049,530` gz9 / `27,601,087` (`26.32 MiB`) UDZO DMG | `Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`, hardened runtime (`0x10000`), `codesign --verify` ok | MIT; exceeds 15 MB compressed threshold |
| Standalone `cua-driver` thinned (`lipo -thin arm64`) | `darwin-arm64` | `31,621,920` (`30.16 MiB`) | `11,593,462` gz9 / `12,456,779` (`11.88 MiB`) default UDZO DMG (`11,372,932` zlib-9) | `codesign --verify --deep --strict` passes before and after ad-hoc `--options runtime` resign; `installed-driver.e2e.ts` passes | MIT; ≤ 15 MB threshold (`2.54 MB` decimal headroom); system frameworks + `/usr/lib/swift` only |
| Standalone `cua-driver` thinned (`lipo -thin x86_64`) | `darwin-x64` | `33,867,856` (`32.30 MiB`) | `12,224,297` (`11.66 MiB`, gz9) | Developer ID slice preserved | MIT; optional target, runtime unverified on `darwin-x64` |
| `cua-driver-rs-0.28.0-windows-x86_64-binary.zip` (composite archive, 6 files) | `win32-x64` | `79,979,974` (`76.27 MiB`) | `29,006,005` (`27.66 MiB`, `.zip`) | Authenticode (`Cua AI, Inc.`, Microsoft ID Verified CS AOC CA 04) on all 5 PE files | Contains MPL-2.0 `cua_driver_node_runtime.node` + `cua-driver-uia.exe` |
| Standalone `cua-driver.exe` only | `win32-x64` | `30,883,144` (`29.45 MiB`) | `11,235,643` (`10.72 MiB`, gz9) / `7,285,116` (`6.95 MiB`, LZMA-6) | Authenticode PE32+ (`15,688 B` PKCS#7, `Cua AI, Inc.`); `WINDOWS_CUI` subsystem | MIT; ≤ 15 MB threshold; 20 Windows OS DLL imports only (zero `cua_driver_sdk.dll` dep) |
| `cua-driver.exe` + `cua-driver-uia.exe` | `win32-x64` | `52,044,440` (`49.63 MiB`) | `17,919,442` (`17.09 MiB`, gz9) / `12,051,120` (`11.49 MiB`, LZMA-6) | Both Authenticode signed (`Cua AI, Inc.`); both `WINDOWS_CUI` | Upstream `EMBEDDING.md` marks `cua-driver-uia` reserved and default-off |
| Candidate B: `trycua-cua-driver-darwin-arm64-0.28.0.tgz` | `darwin-arm64` | `53,207,999` (`50.74 MiB`) | `18,211,746` (`17.37 MiB`, `.tgz`) | `cua_driver_node_runtime.node` fails `codesign --verify` (`not signed at all`) and carries a build-host `/var/folders/...` install name | `MIT AND MPL-2.0`; exceeds 15 MB; rejected |
| Candidate B: `trycua-cua-driver-win32-x64-msvc-0.28.0.tgz` | `win32-x64` | `25,895,057` (`24.69 MiB`) | `9,203,498` (`8.78 MiB`, `.tgz`) | Authenticode signed (`Cua AI, Inc.`) | `MIT AND MPL-2.0`; requires Node wrapper and MPL notice; rejected |

Binary string scans and directory scans across `agent-desktop`, `cua-driver`, `cua-driver.exe`, `cua-driver-uia.exe`, and the upstream release manifest found zero `cua-perception`, OmniParser, GPL, or AGPL-3.0 artifacts or references. On macOS, `otool -L` confirms `cua-driver` links only Apple system frameworks, `/usr/lib/*`, and `@rpath/libswift_Concurrency.dylib` with `/usr/lib/swift` as its first `LC_RPATH`, so `scripts/sign-desktop-macos.ts` can sign it as a single Mach-O leaf with hardened runtime.

## Real out-of-process MCP comparison

Both drivers were exercised through `@deepseek-ai/dsh-mcp-client` (`initialize` + `tools/list` + teardown) directly and through `packages/experimental/desktop-operation/src/supervisor.ts` (`flock` + fd 3 inheritance, 5 samples each). The pinned `cua-driver` binary (both universal and `lipo -thin arm64`) also passed the existing `packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts` check with `DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]'`.

| Metric | `agent-desktop v1.2.0` (`mcp`) | `cua-driver v0.28.0` (`mcp --direct`) | Stage 1 engineering impact |
| --- | --- | --- | --- |
| Discovered MCP tool count | `67` | `56` (`55` in native SDK + `check_for_update`) | Slightly fewer tools, but wider non-desktop surface (`9` browser tools, `install_ffmpeg`, `check_for_update`) |
| Tool schema JSON size (est. tokens at chars/4) | `40,306 B` (`~10,077` tokens) | `98,366 B` (`~24,533` tokens, `2.44x`) | Notable per-turn prompt overhead on `desktop-operation` preset; keep `desktop-operation` strictly opt-in |
| MCP server instructions in `systemPrompt` | `909 B` (`~228` tokens) | `1,639 B` (`~410` tokens) | Small relative to schemas; stable across turns for KV cache |
| Longest public tool name (`mcp__<server>__<tool>`) | `53` chars (`mcp__agent-desktop__desktop_dismiss_all_notifications`) | `41` chars (`mcp__cua-driver__set_agent_cursor_enabled`) | Both clear the 64-char DeepSeek limit with zero truncation |
| Direct cold start (`initialize` + `tools/list`, 5 runs) | min `26.1 ms`, median `27.4 ms`, max `42.9 ms` | min `95.7 ms`, median `96.6 ms`, max `98.4 ms` | Both sub-100 ms |
| Supervised cold start (Node + `tsx/esm` + `flock`, 5 runs) | min `163.6 ms`, median `165.3 ms`, max `174.5 ms` | min `235.0 ms`, median `237.3 ms`, max `238.4 ms` | Built `supervisor.js` removes `tsx/esm` overhead; well under `5,000 ms` `statusTimeoutMs` |
| Startup permission probe latency & side effects | `agent-desktop status` CLI subcommand | `check_permissions({ prompt: false })` MCP call: `23.8 ms`, `ok: true`, `attribution: "host"`, `direct_runtime: true`, `0` child PIDs | One-shot MCP probe (~`260 ms` total) fits `statusTimeoutMs`; `prompt: true` also stays read-only with zero TCC dialogs |
| Inline multi-step batching tool | `desktop_batch` (verified working) | **`run_steps` is absent in `0.28.0`**; only `replay_trajectory` (replays a recorded dir) exists | Stage 1 skill must NOT tell the model to call `run_steps` on `0.28.0`; use sequential AX calls + `verify_state` |

Stage 0 also uncovered four behavioral details that Stage 1 must encode in the supervisor and `cua-driver` skill:

- **Default telemetry and GitHub update checks:** Without environment overrides, `cua-driver` enables telemetry by default (and can spawn telemetry worker subprocesses) and queries GitHub Releases for newer versions on startup (adding ~`800 ms` and stderr banner noise). Stage 1's supervisor must set `CUA_DRIVER_RS_TELEMETRY_ENABLED=0`, `CUA_TELEMETRY_ENABLED=0`, `CUA_DRIVER_RS_UPDATE_CHECK=0`, `CUA_DRIVER_RS_HOME=<appData>/cua-driver`, and `CUA_DRIVER_TELEMETRY_HOME=<appData>/cua-driver/telemetry`.
- **Policy-sensitive tools in the `0.28.0` catalog:** The MCP server exposes `install_ffmpeg` (conflicting with Octopus's GPL/FFmpeg policy), `check_for_update`, and nine `browser_*` tools. Stage 1 should forbid calling `install_ffmpeg`, `check_for_update`, and personal-profile browser attachment in the `cua-driver` skill (or evaluate upstream `--capability-manifest` filtering if supported in direct mode).
- **`--direct` vs `--direct --embedded` flag quirk:** Passing `["mcp", "--direct"]` reports `source.attribution: "host"`, `source.direct_runtime: true`, and zero child processes, whereas combining `--direct` with `--embedded` flips `source.direct_runtime` metadata to `false`. Stage 1 should launch macOS with `["mcp", "--direct"]`.
- **Window selection and `verify_state` indexing:** On macOS, `list_windows({ pid })` returns off-screen empty-title CGWindows ahead of the visible app window unless `on_screen_only: true` and title matching are applied; `verify_state` matches indexed actionable controls (such as `AXTextField`), not unindexed `AXStaticText` labels.

## Benign dedicated test windows, text-only paths, and lease isolation

To measure real background targeting without touching personal apps, the Stage 0 harness compiles and runs four isolated Swift/AppKit `.app` fixtures (`packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift`). Each run launches the target fixture, brings `OctopusStage0FocusHolder` to the front, verifies frontmost PID before and after driver actions, and checks both an independent JSON state file written by the fixture and fresh text-only AX readback.

| Benign fixture (behind `OctopusStage0FocusHolder`) | `agent-desktop v1.2.0` (`mcp`) | `cua-driver v0.28.0` (`mcp --direct`) |
| --- | --- | --- |
| `OctopusStage0Controls` (native `NSButton`, `NSButton` checkbox, `NSTextField`, labels) | Snapshot `2,316.4 ms`; click + toggle + `set_value` + apply + `desktop_batch` all succeeded (`counter=2`, `archiveOn=true`, `appliedNote=Stage0-AD`); `noFocusSteal: true` | Snapshot `144.6 ms` (`16.0x` faster); click + checkbox + `set_value` + apply + `verify_state` (`status=satisfied`) all succeeded (`counter=1`, `archiveOn=true`, `appliedNote=Stage0-Cua`); `noFocusSteal: true` |
| `OctopusStage0Editor` (native `NSTextView` document editor + word-count button) | Snapshot `2,254.4 ms`; `set_value` + click succeeded (`words=4`, body updated); `noFocusSteal: true` | Snapshot `137.9 ms` (`16.3x` faster); `set_value` + click succeeded (`words=4`, body updated); `noFocusSteal: true` |
| `OctopusStage0WebView` (isolated non-persistent `WKWebView` HTML form) | Snapshot `2,335.6 ms`; checkbox + submit click succeeded, but both `desktop_set_value` and `desktop_type` failed (`ACTION_FAILED`, `note=""`); `noFocusSteal: true` | Snapshot `120.7 ms` (`19.3x` faster, after `AXWebArea` ready); background `type_text` + checkbox + submit all succeeded (`count=1`, `flag=true`, `note="WebCua"`); `noFocusSteal: true` |

DSH MCP bridge modality routing was exercised against real `cua-driver mcp --direct` calls on `OctopusStage0Controls`:

- **Text-only route (`DeepSeek-V4-Pro`, `inputModalities: ['text']`), `include_screenshot: false`:** Returned the full AX tree text (`hasAxText: true`, `hasImageBlock: false`, `hasUnavailableDiagnostic: false`, `leakedBase64Png: false`).
- **Text-only route (`DeepSeek-V4-Pro`, `inputModalities: ['text']`), `include_screenshot: true`:** DSH's `dsh-mcp-client` emitted `[image unavailable: image/png; model "DeepSeek-V4-Pro" does not declare image input; raw image data remains available to programmatic callers]`, preserved the full AX tree text, and kept raw base64 PNG bytes out of model-visible content (`hasImageBlock: false`, `leakedBase64Png: false`).
- **Image-capable route (`DeepSeek-V4.1-Flash`, `inputModalities: ['text', 'image']`), `include_screenshot: true`:** DSH's `dsh-mcp-client` admitted the captured PNG as a durable `image` attachment reference beside the AX tree text with zero inline base64 leakage (`hasImageBlock: true`, `leakedBase64Png: false`).
- **Cross-backend POSIX lease & crash durability:** On the same `<temp>/agent-desktop.lock`, a live `agent-desktop` supervisor blocked `cua-driver` with exit code `2` and `desktop-operation: shared desktop lease is held`; a live `cua-driver` supervisor blocked `agent-desktop` with exit code `2`; sending `SIGKILL` to `supervisor.ts` while `cua-driver` ran kept the `flock` held via inherited fd 3 (`cuaRetainsFd3AfterSupervisorSigkill: true`); sending `SIGKILL` to `cua-driver` left the host alive and released the lock (`releasedAfterCuaSigkill: true`).

## Windows containment feasibility and artifact audit

Because this host is macOS `darwin-arm64`, Windows runtime execution was not performed, but the pinned `win32-x64` artifacts and the repository's Win32 process/packaging infrastructure were audited statically:

- **Artifact availability and PE posture:** `cua-driver-rs-0.28.0-windows-x86_64-binary.zip` (`29.01 MB`) publishes signed PE32+ x86_64 binaries (`Cua AI, Inc.`, Microsoft Trusted Signing). `cua-driver.exe` (`30.88 MB` raw, `11.24 MB` gz9, `7.29 MB` LZMA-6) is a `WINDOWS_CUI` console executable that imports only 20 standard Windows OS DLLs (no `cua_driver_sdk.dll` or `.node` import). Sibling `cua-driver-uia.exe` (`21.16 MB` raw, `WINDOWS_CUI`) is documented by upstream `EMBEDDING.md` as a reserved, default-off daemon-internal worker that embedding hosts must not launch; Stage 3 must still confirm on real Windows that `cua-driver.exe mcp` never spawns or requires it.
- **Named-pipe exclusive lease:** Node 24's `net.Server.listen('\\\\.\\pipe\\octopus-desktop-operation-<sha256(appDataDirectory)>')` uses libuv `uv_pipe_bind` with `FILE_FLAG_FIRST_PIPE_INSTANCE`, failing concurrent listeners with `EADDRINUSE` (mapped to `DesktopLeaseBusyError` / `SHARED_DESKTOP_LEASE_HELD`).
- **Process-tree Job containment (two viable options):**
  - **Existing `packages/subprocess/win32-process`:** Already implements `CreateJobObjectW`, `SetInformationJobObject` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`0x2000`) alone (so breakaway is disallowed by default because neither `BREAKAWAY_OK` nor `SILENT_BREAKAWAY_OK` is set), `CreateProcessW` with `CREATE_SUSPENDED`, `AssignProcessToJobObject`, `ResumeThread`, `TerminateJobObject`, and `isJobEmpty` (verified by 32 keyless unit tests on this host). However, `desktop-operation/lib/supervisor.js` runs under `profile-plugins/` (outside `resources/harness/node_modules`), `win32-process` relies on Koffi native prebuilds, omits `CREATE_NO_WINDOW` (due to `sandbox-windows-acl`'s restricted-token constraint, whereas `desktop-operation` uses the ordinary user token and must prevent `WINDOWS_CUI` `cua-driver.exe` from flashing or allocating a console), and closes handles after `TerminateProcess` on assignment failure without `WaitForSingleObject` reaping.
  - **Recommended Stage 1/3 design — Dedicated Rust Win32 supervisor launcher binary:** `.github/workflows/desktop-windows.yml` already compiles Rust on `windows-2025` for `octopus_DSH.exe`. A small static Rust launcher staged alongside `desktop-operation` on Windows can create an unnamed `KILL_ON_JOB_CLOSE` Job (breakaway disallowed), spawn `cua-driver.exe` with `CREATE_SUSPENDED | CREATE_NO_WINDOW` and inherited stdio pipes, assign to the Job, terminate and `WaitForSingleObject`-reap the suspended child on any assignment failure, and resume only on success—avoiding Koffi packaging in `profile-plugins/` and guaranteeing zero console flash.
- **Forced-kill teardown ordering note:** On graceful stop, the Windows supervisor must call `TerminateJobObject` and wait until `ActiveProcesses === 0` (`QueryInformationJobObject`) before closing the named pipe lease. On abrupt supervisor `TerminateProcess`, the Windows kernel closes the Job handle (signaling termination to every process in the tree) and the named pipe handle concurrently; Stage 3 must empirically test child and grandchild termination on installed Windows before a second Agent performs input.

## Repeatable qualification harness and commands

Stage 0 adds reusable, keyless-safe qualification tooling under `packages/experimental/desktop-operation/` with no changes to `src/`, `package.json`, `pnpm-lock.yaml`, or product defaults:

- [artifact-inspector.ts](../../packages/experimental/desktop-operation/tests/stage0/artifact-inspector.ts): Pure PE32+ parser, AGPL/`cua-perception`/MPL-2.0 scanner, 15 MB size-budget evaluator, latency aggregator, and MCP catalog metrics.
- [benign-fixture.swift](../../packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift): Four-mode isolated Swift/AppKit/WebKit benign window fixture (`focus-holder`, `native-controls`, `native-editor`, `webview-form`).
- [stage0-harness.ts](../../packages/experimental/desktop-operation/tests/stage0/stage0-harness.ts) and [stage0-benchmark.ts](../../packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts): Shared real out-of-process MCP comparison harness and JSON CLI runner.
- [stage0-inspector.spec.ts](../../packages/experimental/desktop-operation/tests/stage0-inspector.spec.ts): Keyless cross-platform Vitest unit tests run by standard `pnpm run test`.
- [stage0-cua-qualification.qual.ts](../../packages/experimental/desktop-operation/tests/stage0-cua-qualification.qual.ts) and [vitest.qual.config.ts](../../packages/experimental/desktop-operation/vitest.qual.config.ts): Opt-in real-driver Vitest qualification suite requiring explicit absolute binary paths via environment variables.

```sh
pnpm exec vitest run packages/experimental/desktop-operation/tests/stage0-inspector.spec.ts

DSH_COMPUTER_USE_MCP_EXECUTABLE=/abs/path/to/cua-driver \
DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]' \
pnpm run test:e2e packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts

DSH_STAGE0_AGENT_DESKTOP_DIR=/abs/path/to/agent-desktop-dir \
DSH_STAGE0_CUA_DRIVER_BIN=/abs/path/to/cua-driver \
DSH_STAGE0_CUA_WIN64_DIR=/abs/path/to/cua-win64-dir \
pnpm exec vitest run --config packages/experimental/desktop-operation/vitest.qual.config.ts

node --import tsx/esm packages/experimental/desktop-operation/tests/stage0/stage0-benchmark.ts \
  --agent-desktop-dir /abs/path/to/agent-desktop-dir \
  --cua-driver-bin /abs/path/to/cua-driver \
  --cua-win64-dir /abs/path/to/cua-win64-dir \
  --runs 5 --out /tmp/stage0-report.json
```

## Unverified targets and exact blockers

| Target / gate | Status | Exact blocker |
| --- | --- | --- |
| Windows `win32-x64` runtime (`cua-driver.exe mcp`, `installed-driver.e2e.ts`, helper spawning, named-pipe lease contention, forced supervisor kill with child + grandchild, Explorer/Edge/WPS/Notepad, UIPI refusal) | **Unverified** | Execution host is macOS `darwin-arm64` (Darwin 25.5.0); no Windows `win32-x64` runner is available locally. Deferred to Stage 3 / `desktop-windows.yml`. |
| macOS `darwin-x64` runtime | **Unverified** | Execution host is Apple Silicon `darwin-arm64`; optional Intel Mac target has no local `x86_64` host. |
| Production / personal five-app desktop matrix (Finder, Chrome, Excel/WPS, Feishu/WeChat, TextEdit) | **Unverified** | Stage 0 safety constraint prohibits manipulating personal applications, user profiles, or sending live messages; requires dedicated clean lab VM and synthetic accounts. |
| Live LLM end-to-end task success on `DeepSeek-V4.1-Flash` (image) and `DeepSeek-V4-Pro` (text-only) | **Unverified** | `DEEPSEEK_API_KEY` is absent in this environment. Keyless DSH MCP bridge modality admission (`text` vs `text+image`) and text-only AX task loops are verified locally. |
| macOS Developer ID re-signing, `xcrun notarytool` notarization, `spctl` acceptance, and installed DMG over-install upgrade | **Unverified** | Stage 0 forbids building/publishing installers or installing over the user application; owned by Stage 2. |
