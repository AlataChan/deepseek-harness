---
description: "Desktop-operation preset that owns one shared local desktop session through pinned agent-desktop or cua-driver MCP servers."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-operation

English | [中文](README.zh.md)

## Summary

`desktop-operation` is a dedicated agent preset for one shared local desktop session. Selecting it mounts a per-Agent `mcp-client` against pinned `agent-desktop` 1.2.0 (macOS Apple Silicon) or standalone `cua-driver` 0.28.0 (macOS Apple Silicon and Windows `x64`), plus the matching skill. The shared preset tree starts no server, `standard` stays unchanged, and no MCP client mounts at the profile root.

Desktop chats can also request read-only reviews from installed Codex or CodeBuddy CLIs after checking installation and login.

## Table of Contents

- [Use this package](#use-this-package)
- [Config](#config)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

The desktop profile seed installs this package. The registrar copies the preset into the user preset directory, refreshes the backend-matched skill without overwriting user-edited files, and registers `desktop-operation` on the existing agent-preset roster. On supported hosts it runs one bounded permission probe (`agent-desktop status` or `cua-driver` `check_permissions` with `prompt: false` under the shared lease) and publishes a Chinese sentence from `desktopOperationCopy`. An unsupported host spawns nothing and publishes the platform sentence. Registering the preset does not start a session MCP server. `agent/created` starts one client for an Agent whose preset is `desktop-operation`. Unloading the registrar disposes every client it still owns, including one that has not finished starting. A later registrar's client stays when an older Agent is disposed. `AgentPresetSection` shows that description verbatim, and it shows `row.broken` when the preset mount audit fails. `presetDisplayText` localizes only the built-in preset ids, so this named preset does not switch locale on the card.

Both backends share one exclusive desktop lease rooted at canonical `<OCTOPUS_APP_DATA>/agent-desktop.lock` (`flock` on POSIX and an exclusive named pipe plus Win32 Job launcher file lock on Windows); when `appDataDirectory` overrides `OCTOPUS_APP_DATA`, supervisors acquire and inherit both canonical and legacy override lock descriptors simultaneously for mixed-version exclusion. Under `agent-desktop`, the supervisor passes the lock descriptors starting on stdio fd 3 and sets `AGENT_DESKTOP_HOME` to `<appDataDirectory>/agent-desktop`. Under `cua-driver`, the supervisor spawns `cua-driver mcp --direct` on macOS or `desktop-operation-win32-launcher.exe` (with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, breakaway disallowed, and `CREATE_NO_WINDOW`) around `cua-driver.exe mcp` on Windows, disables Cua telemetry, and sets `CUA_DRIVER_RS_HOME` to `<appDataDirectory>/cua-driver`. A second supervisor exits with code 2 before spawn and writes `desktop-operation: shared desktop lease is held`. The adapter does not change `HOME`.

On Apple Silicon macOS, this package also delivers the Octopus Desktop Assistance components: the native `octopus-assist-helper` (`Contents/Helpers/` with `NSMicrophoneUsageDescription`, Hardened Runtime `com.apple.security.device.audio-input` entitlement, click-through control highlights, `--highlight-window` zero-pixel preview, 15 Hz window tracking, 60 fps spring-damped control bar clamping, paused-lease countdown, observer-degradation notice, Guide me step confirmation, window disambiguation, volatile `AVAudioEngine` floating-bar Push-to-Talk with optional Carbon `RegisterEventHotKey` shortcut consumption and 1,200 ms cancelable preview, and offline `AVSpeechSynthesizer` spoken feedback), diagnostic fixture (`octopus-assist-diagnostic-fixture`), private `assist-supervisor.js` and `assist-worker.js` entrypoints, worker-exclusive `desktop_assist_actions` SQLite store (`v1 -> v2 -> v3 -> v4` monotonic JSON KV migrations preserving unresolved `edit` rows as `actionKind: 'edit'` while isolating `actionKind: 'ui_action'` rows with `recoveryEligible: false`, where `AssistActionsWriter.markTaskTeardownConfirmed` verifies `changes === 1` compare-and-swap updates and throws on zero-row concurrent conflicts so callers retry rather than leaving history hidden while repeated confirmations on already-confirmed rows stay idempotent), read-only cold history admission for completed `desktop-assist` tasks without activating an Agent, strict inline-only DeepSeek dispatch (`deepseek-official/deepseek-flash`, zero Files API, zero image handle text), multi-turn `awaiting_followup` and non-revoking barge-in drain settlement, `DesktopAssistVoiceController` local SenseVoice transcription (zero persisted or uploaded raw audio), the `desktopAssist` Typert Remote (`DesktopAssistRemote`), and the Web Client UI (`conversation.hero.capabilities.item`, `conversation.input.left`, shared `shell.overlay` modal with zero-permission two-window practice, local SenseVoice preparation and voice dictation, lazy running-app picker, permission guide with draggable `.app` chip, and orphaned field recovery, plus keyed `tool.call.toolview` cards for `observe_app`, `point_to_control`, `propose_edit`, and `perform_ui_action`). Sealed capabilities stay disabled by default (`guideEnabled`, `editEnabled`, `imageAssistEnabled`, `voiceInputEnabled`, `globalPttHotkeyEnabled`, `spokenFeedbackEnabled`, `multiTurnEnabled`, and `uiActionsEnabled` default to `false` with empty `editAllowlist` and `uiActionAllowlist`).

Pinned `agent-desktop` (`PIN.json`) and standalone `cua-driver` (`CUA_PIN.json`) assets, licenses, and skills are staged offline into the seeded plugin `native/` directory. `scripts/build-dmg.sh` and `scripts/build-exe.mjs` verify archive SHA-256 digests, stage thin platform binaries, run `verify-agent-desktop-digest.ts --unsigned` and `verify-cua-driver-digest.ts --unsigned` before codesign, and reject `cua-perception` or AGPL packages through `verify-desktop-cua-hygiene.mjs`. Nothing in this package downloads a release at runtime or depends on `@trycua/cua-driver` in-process. The offline [component notices](native/CUA_COMPONENT_NOTICES) identify the pinned Rust sources and include version-specific MPL-2.0 source locations.

<a id="config"></a>
## Config

```yaml
- id: desktop-operation
  name: '@deepseek-ai/dsh-experimental-desktop-operation'
  config:
    backend: agent-desktop
    appDataDirectory: ''
    assetDirectory: ''
    statusTimeoutMs: 5000
    assist:
      guideEnabled: false
      editEnabled: false
      imageAssistEnabled: false
      editAllowlist: []
```

`backend` selects `'agent-desktop'` (default, macOS Apple Silicon) or `'cua-driver'` (macOS Apple Silicon and Windows `x64`). `appDataDirectory` is the absolute parent of the backend state directory and the shared lock file; empty uses absolute `OCTOPUS_APP_DATA`. A missing or relative value still registers the preset on a supported host, and an Agent that selects it fails during creation before spawn instead of failing application boot. `assetDirectory` overrides the installed `native/` directory; empty resolves `../native` beside the plugin. `assist` carries optional policy overrides that can only narrow the sealed desktop assistance ceiling; `guideEnabled`, `editEnabled`, `imageAssistEnabled`, `voiceInputEnabled`, `globalPttHotkeyEnabled`, `spokenFeedbackEnabled`, `multiTurnEnabled`, and `uiActionsEnabled` default to `false`, and `editAllowlist` and `uiActionAllowlist` default to empty.

## Model Experience

### Shared desktop catalog

#### What the model sees

An Agent that selects `desktop-operation` receives the active backend's MCP catalog — 67 tools from `desktop_snapshot` through `desktop_trace_export` with `agent-desktop`, or 56 tools on macOS and 57 tools (including `debug_window_info`) on Windows (`check_permissions`, `list_windows`, `get_window_state`, `find_elements`, sequential `click` / `set_value` / `type_text`, `verify_state`, `screenshot`, and raw coordinate fallbacks) with `cua-driver` — plus the matching packaged skill; separately, the default-off sealed desktop-assist worker reserves unlisted preset `desktop-assist` and exposes only `observe_app` and `point_to_control` in `guide` mode, adding `propose_edit` in `edit` mode and `perform_ui_action` strictly when both `multiTurnEnabled` and `uiActionsEnabled` are enabled under positive `uiActionAllowlist` qualification and a dual-layer high-impact denylist returning `requires-user-click` with an on-screen highlight. Another live Agent does not receive those tools. Tool results are the server's own envelopes. Permission denials, Windows elevation (`UIPI`) blocks, and stale tokens (`STALE_REF` or invalid `element_token`) are classified by this package and are not retried automatically. This package does not add a session event or a core-loop listener.

#### Token effect

The tool definitions and the active backend's skill text enter the request while this preset is selected. Results stay on the tool-call path; this package does not copy them into an extra prompt section beyond the MCP server instructions `mcp-client` already publishes.

#### KV Cache effect

The catalog and skill are stable for the life of the preset selection. A refused second desktop session does not change the tool list. Cancelled calls and a disposed connection remove only that call's result, not the definitions.

## Known Limitations and Deferred Work

- **One desktop** — the shared lease admits one live desktop MCP child across both backends. A second Agent's client exits with code 2 before spawn and that creation fails. After the first Agent is disposed, a later Agent can acquire the lease.
- **Supported hosts** — `agent-desktop` supports macOS Apple Silicon; `cua-driver` supports macOS Apple Silicon and Windows `x64`. Unsupported hosts register the preset, spawn nothing, and publish the Chinese platform sentence from `desktopOperationCopy`.
- **Permissions and UIPI** — macOS Accessibility and Screen Recording grants remain user-owned in System Settings, and `check_permissions` always runs with `prompt: false` during startup registration. On Windows, a standard-integrity session cannot drive elevated Administrator or UAC windows (`UIPI`).
- **Unsigned once** — binary hashes in `PIN.json` and `CUA_PIN.json` record the bytes before codesign. Bundle checks verify signatures rather than hashing re-signed binaries.
- **No first-launch download** — missing archives fail `build-dmg.sh` and `build-exe.mjs`. Native binaries are staged at build time, not committed.
- **Call timeout and no reconnect** — the per-Agent client keeps `toolCallTimeoutMs` from the packaged preset row (`mcp-client` validates it), and reconnect stays off so a crashed server is not respawned silently.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
