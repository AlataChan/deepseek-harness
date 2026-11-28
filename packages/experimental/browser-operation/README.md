---
description: "Constrained, lazy-prepared, session-isolated browser-operation Host service, provider, and typed tool consumer."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-browser-operation

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-browser-operation` provides a Host-only `browserOperation` service, an exclusive `browserUse` provider (`browser-operation`), six constrained read-only `browser_*` tools (`./tools`), a server-bundle entrypoint (`./server`), and an opt-in `browser-operation` agent preset (`preset.cordis.yml`). The plugin acquires the pinned `agent-browser 0.43.0` only during explicit preparation. The plugin activates lazily on macOS Apple Silicon (`darwin-arm64`), verifies the SHA-256 digest of the pinned `agent-browser 0.43.0` executable before every spawn, isolates each live Agent activation with dedicated temporary socket and profile directories, and preserves existing presets (`standard`, `minimal`, `ptc`, `cordis`) unchanged.

## Table of Contents

- [Use this package](#use-this-package)
- [Configuration](#configuration)
- [Runtime ownership](#runtime-ownership)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>

## Use this package

Install the opt-in bundle into a Web profile (`dsh-web-app` supplies the shared `browserUse` registry) or mount the package via a `--patch` overlay:

```text
dsh plugin --profile web add @deepseek-ai/dsh-experimental-browser-operation
dsh plugin --profile web remove @deepseek-ai/dsh-experimental-browser-operation
```

After adding the bundle, new conversations can select the **网页浏览 (只读)** (`browser-operation`) preset, which retains `tool-web` and standard tools alongside the six constrained `browser_*` tools. Existing `standard`, `minimal`, `ptc`, and specialized restricted presets receive no browser tools.

### Operator preparation and checksum verification

Plugin activation never downloads `agent-browser` or launches Chromium. Before the first browser tool call succeeds, an operator stages the pinned `agent-browser 0.43.0` binary in one of two ways:

1. Invoke `ctx.browserOperation.install()` from a Host operator script or setup flow to unpack a packaged CLI or download `agent-browser-darwin-arm64` from the pinned URL in `dependency-lock.json`, verify its exact byte length (`17755040`) and SHA-256 (`05338a8eeddf0b3f9ebf0c87a6c21aedc10685608c68618e1a8483c43eae9c3f`), check `agent-browser --version`, and atomically promote `<runtimeRoot>/releases/<lockId>/installation-record.json`.
2. Or configure an administrator-verified local `binaryPath` (matching `expectedBinarySha256` or the pinned `dependency-lock.json` digest) in the profile patch. Ambient `PATH` lookup is disabled so an unpinned global `agent-browser` cannot shadow the verified executable.

Missing binaries return `NEED_SETUP` and tampered or corrupt binaries return `CHECKSUM_MISMATCH` without ending the conversation; once staged, retrying in the same active Session succeeds without restarting the Host. On `darwin-arm64`, `executablePath` defaults to the first installed system Google Chrome or Microsoft Edge binary paired with a dedicated temporary `--profile` directory; personal Chrome user data is never read or modified.

<a id="configuration"></a>

## Configuration

The `browser-operation` Cordis row validates settings via `Config` and resolves defaults once at activation via `resolveConfig`:

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Enable or disable provider registration and service availability |
| `runtimeRoot` | `<DSH_HOME>/runtimes/browser-operation` | Private root (`0o700`) for staged releases, sockets, and isolated profiles |
| `binaryPath` | unset | Optional absolute administrator override for the pinned `agent-browser` binary |
| `expectedBinarySha256` | pinned lock digest | Required 64-hex SHA-256 verified before every execution |
| `downloadUrl` | pinned GitHub release URL | Optional `https://` (or loopback `http://`) download source override; still checked against `expectedBinarySha256` |
| `bundledArtifactPath` | unset | Absolute path to a local gzip copy of the pinned CLI |
| `executablePath` | system Chrome or Edge on `darwin-arm64` | Optional absolute path to a qualified Chromium executable |
| `headless` | `true` | Launch Chromium headless (`--headed` when `false`) |
| `actionTimeoutMs` | `25000` | Per-CLI action timeout in milliseconds (`500..120000`) |
| `shutdownGraceMs` | `2500` | `SIGTERM` wait before `SIGKILL` during cleanup (`200..15000`) |
| `maxOutputChars` | `24000` | UTF-8 character cap for text snapshots, tab listings, and page reads (`512..120000`) |
| `maxConcurrentSessions` | `4` | Maximum concurrent live browser sessions on this Host (`1..16`) |
| `blockActiveWrites` | `true` | Install best-effort route aborts for `xhr,fetch,ping,websocket` after page open |
| `installTimeoutMs` | `120000` | Installation download deadline in milliseconds (`1000..600000`) |

If another provider already holds `ctx.browserUse`, `browser-operation` keeps the existing provider intact, sets `available = false`, and returns `PROVIDER_CONFLICT` on tool calls without failing Host startup or ordinary chat.

<a id="runtime-ownership"></a>

## Runtime ownership

Each live `Agent` receives an isolated `BrowserOperationSessionKey`, a short private socket directory (`< 96` bytes to respect macOS `sun_path` limits), and a dedicated temporary Chromium `--user-data-dir` profile. Per-Session operations, abort/timeout teardown, explicit `browser_close`, and Host shutdown are serialized inside the Session queue so a queued operation never starts before a canceled or timed-out predecessor completes child exit, daemon/Chrome cleanup, and directory removal.

Every candidate daemon or Chromium PID is verified against live `LC_ALL=C ps -ww -axo pid=,ppid=,pgid=,stat=,lstart=,command=` rows using exact whitespace-delimited `--user-data-dir=<profileDir>` and `binaryPath` token matching and birth-time checks (`lstart`), treating matching-birth processes in kernel exit/teardown (`Z` / `<defunct>` / XNU `(<p_comm>)`) as already terminated. Stale or reused PIDs are refused without signaling. If verification or termination leaves survivors, `cleanupRetained` remains `true`, evidence directories are preserved, and subsequent operations on that Session fail closed with `OWNERSHIP_ERROR` rather than silently recreating a browser.

<a id="model-experience"></a>

## Model Experience

### Constrained read-only browser tools

#### What the model sees

Eligible preset sessions expose six fixed-parameter tools (`browser_navigate`, `browser_snapshot`, `browser_link_url`, `browser_tabs`, `browser_read`, and `browser_close`) and a compact guidance section (`BROWSER_OPERATION_GUIDANCE`). Static public pages use `web_search` and `web_fetch` first; `browser_*` tools handle JS-rendered public pages by extracting `http:`/`https:` link targets via `browser_link_url` and opening them with `browser_navigate` rather than clicking. `browser_read` supports `mode="text"` (default) and `mode="screenshot"` (which stores a validated PNG via `ctx.attachments` on image-capable routes and accepts no user-supplied filesystem path).

#### Token effect

The six tool schemas and guidance text are fixed at session creation and do not add dynamic per-turn MCP discovery schemas. Text snapshots and page reads are bounded by `maxOutputChars` and subject to session spill policies; durable UI metadata stays outside model text.

#### KV Cache effect

Tool definitions and guidance remain stable across turns within the `browser-operation` preset, including when dependencies transition from `NEED_SETUP` to staged within the same active Session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Platform qualification:** Only macOS Apple Silicon (`darwin-arm64`) with `agent-browser 0.43.0` and a local Google Chrome or Microsoft Edge installation is qualified in B1. Windows, Linux, China-reachable download mirrors, and a fallback private Chromium archive remain unverified.
- **OS identity precision on macOS:** `ps` `lstart` on macOS reports whole-second resolution, so process verification uses a 2-second birth-time slack and cannot distinguish a same-command PID recycled within the same second. macOS also lacks Linux `pidfd`/cgroup wait primitives for adopted daemon descendants, so cleanup polls `ps` until verified disappearance.
- **No general click, online form fill, or side-effect guarantee:** `browser_click`, form filling/submission, file upload, arbitrary `eval`, and personal browser profiles are excluded. HTTP(S) `GET` navigation can still trigger server-side effects, and `blockActiveWrites` route blocking is best-effort only (does not cover `POST` form submits or `target="_blank"` popups).
- **No cold-resume page restoration or Desktop UI:** Reopening a persisted Session after restart does not restore in-flight browser tabs or DOM state. Desktop capability chips, task templates, and result cards belong to B2.

<a id="dev-note"></a>

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`preset.cordis.yml` mirrors the `standard.patch.yml` child roster plus `browser-operation-tools` and is guarded by a synchronization test in `tests/provider-and-presets.spec.ts`. Owner macOS hardware/built-Host qualification lives in `tests/real-macos-lifecycle.qual.ts` and runs explicitly via `pnpm run build:lib:host && DSH_BROWSER_OP_BIN=/path/to/agent-browser-darwin-arm64 pnpm --filter @deepseek-ai/dsh-experimental-browser-operation run qualify:macos`.

</details>
