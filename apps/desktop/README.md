# Octopus DSH desktop (`@deepseek-ai/dsh-desktop`)

Octopus DSH (Little Green Whale) provides a Tauri 2 desktop window for conversations, files, document libraries, data questions, saved assistants, and standing teams. It is this fork's desktop application, maintained independently of the official DeepSeek Harness distribution. See the [user guide](../../docs/user/guide/index.md) for first use.

The shell runs the existing browser Client against one Node companion. The Rust process discovers a real Node executable, runs the bundled installed-runtime CLI, spawns `dsh.companions.desktop`, and relays bounded carrier records. The WebView bootstrap owns `control/hello`, caches announced Client bundles, then mounts the Client tree. The companion boots `desktop = dsh-base + dsh-web-app + dsh-desktop-app`. The Host keeps a loopback webserver (`127.0.0.1`, port `0`); stdio carries handshake, bundle cache, and the `__DSH_TRANSPORT__` tunnel.

The local main window can query administrator isolation and call the native broker for enrollment, SSH verification, and organization management. The broker enforces credential and user-confirmation requirements.

In Settings → IM → Connect my Linux server, the macOS file picker selects the existing server login key. Desktop checks the SSH host key and discovers the organization. A server administrator can approve installing the signed Linux runtime on an empty host or updating a legacy service in place. The first device signs its enrollment challenge using a Mac Secure Enclave key after local user confirmation. Organizations can require the existing hardware SSH workflow. Desktop automatically restores a saved server’s pinned SSH tunnel and verifies organization reachability across relaunch, sleep, network changes, and Linux restarts using single-flight bounded backoff, displays transport health independently from administrator session expiry, verifies the saved device in context before resuming protected actions, and offers targeted recovery when the SSH key, host/TLS trust, or device grant changes. Disconnecting the organization persists across relaunch until the user explicitly reconnects.

The registered macOS administrator can configure a shared DeepSeek API key under Settings → IM → Connect organization → Cloud model, and configure, rotate, or test cloud Feishu ingress under Settings → IM → Feishu & advanced. Native macOS secure fields stream the DeepSeek key or Feishu App Secret only over the saved, pinned SSH connection; Linux verifies Feishu credentials and long-connection permissions before writing `/etc/dsh-im/ingress.env` (`0600`), reconciles standalone resident drop-ins with automatic rollback on failure, and preserves existing organization state, devices, active revisions, and routes. Administrators can also verify pilot users via 1:1 Feishu DM codes (`OCTOPUS-DM-...`) and grant or revoke per-user Feishu access before binding a Feishu group. Custom provider endpoints and credential files require Linux-side configuration.

The standard DMG contains the desktop app. To distribute a Linux server release offline, run `node scripts/linux-release/build-offline-kit.mjs SIGNED_RELEASE_DIR OUTPUT_DIR` and give the matching `*-offline.tar` to the administrator. Desktop verifies the selected package against the built-in publisher key and the discovered architecture before prompting to upload. Existing compatible services and member invitations require no server package.

## Desktop additions

The packaged profile includes the plugins pinned in [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json): file workspace, ask data, ask knowledge, commerce and public-service entries, assistants and team UI, home atmosphere, media, and speech transcription. [desktop-bundled-skills.json](../../scripts/desktop-bundled-skills.json) owns the bundled skills. Each entry's `name` must be one lower-kebab segment (a-z, 0-9, single `-`) and unique within the pin, because it becomes the seeded directory name; entries declare payload requirements as `requiredFiles` (paths that must be files), `requiredDirectories` (paths that must be directories), and `requiredText` (`{ file, text }` literals a file must contain), all validated as skill-relative paths before any join. The seeder and both assembled-bundle verifiers share these rules through `scripts/bundled-skill-files.mjs`. These additions are seeded into the desktop profile; they are not automatically part of the Web profile. Video composition uses a separately installed media runtime; FFmpeg is not bundled.

## Local data and coexistence

The packaged `dsh-context@0.74.0` dependency starts disabled. Plugin switches update the Host and send Client graphs through the existing carrier; Rust verifies each new bundle's digest before the WebView may load it. Profile refresh preserves a verified installation's ON/OFF selection, and a failed revision-stamp write reports an incomplete seed. `node scripts/verify-dsh-context-installed-flows.mjs <app>` checks the packaged Host, the production installer through the test-only `carrier-harness` binary, and the matching `apps/desktop/dist` page with real packaged Client modules. Build the harness with `cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml --features harness --bin carrier-harness` before running that release check.

The Harness home defaults to `~/.dsh` unless the launching process supplies `DSH_HOME`. Sessions live under `$DSH_HOME/sessions`; profiles, settings, and other Harness-managed data also use that home. Another DSH installation using the same home can expose the same conversations and configuration. App installation paths and Tauri app identifiers do not isolate this directory. A second desktop companion using the same home is rejected with `home-busy`.

Tauri app data is separate: on macOS, `~/Library/Application Support/studio.octopus.dsh/` holds `companion.log` and the default knowledge-library directory. Changing `DSH_HOME` does not relocate that app-data directory. Stop running companions and back up both locations before deliberately changing data placement; a new Harness home does not migrate existing data.

## Toolchain

The desktop build uses the following toolchain; installer qualification is documented in [release preparation](../../docs/cookbook/desktop-releases.md):

- Rust stable `1.97.0` through rustup
- `cargo` `1.97.0`
- `tauri-cli` `2.11.4` (`cargo install tauri-cli --version '^2'`)
- Node.js `>=24.9.0`

## Requirements

- A matching installed or source-built `@deepseek-ai/dsh` runtime on the same machine.
- Development uses Node.js 24.9.0 or newer. Distributable DMG and Windows EXE installers bundle Node.js 24.14.0 and the matching Harness runtime.
- macOS builds `.app` and `.dmg` through `scripts/build-dmg.sh`; `.github/workflows/desktop-windows.yml` builds the Windows NSIS `.exe` through `scripts/build-exe.mjs`. Both formats use the same desktop plugins. Windows readiness includes installed-runtime resolution and companion handshake through the Rust shell with canonical Windows paths, then waits for companion shutdown before deleting the test workspace. The Windows packaging job allows 90 minutes for cold builds, full NSIS upgrade/recovery controls, and installed-app qualification. Installed startup, IM settings and knowledge flows are checked before the installer upgrade stress suite. All qualification checks must pass before artifact upload. Failed Rust startup/shutdown smokes retain the shell and companion diagnostics in job output before deleting their private workspace.

## Build and run

From the repository root:

```sh
pnpm install
pnpm run build:desktop:frontend
pnpm run verify:desktop
pnpm run build:desktop
```

`build:desktop:frontend` runs the complete root build, records its Host/Client release identity and artifact digests, then builds the WebView assets. Internal builds allow modified source and record it; public builds require clean source at build and packaging time. Every mode requires the completed build’s HEAD and Client artifact digests to match. `verify:desktop` rejects `eval(`, `new Function(`, and remaining `process` access in those assets. `build:desktop` then runs `cargo tauri build`. The first window is the product home. An empty workspace root becomes the user home directory. A binary that still lives in this checkout uses `apps/cli` instead of a `PATH` `dsh` that may lack the desktop companion. Settings stores those values in `$configDir/runtime-config.json`. Changing a live workspace root reloads the WebView so the next page load performs exactly one `carrier_open`.

Assembled tests that drive the Rust relay need `pnpm run build:desktop:test-deps` (or the spec `beforeAll`) so `apps/cli/lib/desktop-companion.js` and `carrier-harness` exist. The harness-only `carrier_close` command runs the production shutdown flow, including closing the companion's input pipe; harness EOF also stops its owned companion.

Release window binaries require Tauri's production asset protocol. Use `cargo tauri build`; a plain `cargo build --release` is rejected because it selects the development URL instead of the packaged frontend.

Cached Client script URLs encode the entire absolute path and use the platform's asset protocol, so loading is independent of the application's working directory.

## Launch behavior

The window paints a shell-owned status line from the static `index.html` markup before any bundle runs, un-hides a first-start hint after 20 seconds, and replaces both with the failure reason when the boot rejects. The WebView waits up to 120 s for `control/ready` (`DEFAULT_HANDSHAKE_TIMEOUT_MS`); a timeout reports a failed connection, it does not bound a healthy boot.

On launch the shell copies `resources/profile-plugins/` into `$DSH_HOME/profiles/desktop/node_modules/` and `resources/bundled-skills/` into `$DSH_HOME/skills/`. The packaging scripts hash both trees into `resources/seed-rev.txt` (`scripts/write-seed-rev.mjs`); a completed copy stamps the installed tree with `.dsh-seed-rev`, and the next launch skips that copy while the revision matches and the installed tree stays complete — a parseable profile manifest listing every bundled package, each of those packages installed under `node_modules/`, both profile template files, and every skill's `SKILL.md`. Any payload change, including a same-version rebuild, changes the revision and forces a copy. Each launch appends its seed decision to `companion.log` under the app-data directory.

On Windows every child process is spawned with `CREATE_NO_WINDOW` because the desktop window is a GUI process with no console of its own, so Windows would otherwise open a console window whose closure terminates the child mid-session.

## Known Limitations and Deferred Work

- **Public distribution** — internal builds remain unsigned or unnotarized; public builds require separate signing credentials and native qualification. [Release preparation](../../docs/cookbook/desktop-releases.md) covers recovery, manifests and explicit fork publication. No automatic updater is enabled.
- **Source development requires a runtime** — distributable installers carry Node and Harness; source builds use the checkout runtime.
- **Launch-time workspace only** — Client directory-picker rows do not change `--workspace-root`.
- **One window** — no multi-window, tray, deep links, native dialogs, or editor context.
- **Shared home lease** — a second companion against the same `$DSH_HOME` fails with `home-busy`.

The pre-boot runtime-version check detects inconsistent installations. The boot graph additionally carries the Host runtime release, preserved when script URLs move into the local cache. The packaged WebView embeds the completed build’s runtime version and full commit; a missing or different companion graph identity is refused before caching or executing any bundle. Desktop reconciles subsequent companion graph snapshots through the verified local cache, mounting and disposing plugin Clients as bundles are toggled. Changing the runtime release requires restarting the application. In Web compositions with Client HMR, the shared module system refuses updates from another release and offers a localized reload prompt; deferring preserves the running page and sessions. The shell version remains independent.

macOS preparation verifies the downloaded Node signature and signs every embedded Mach-O helper and addon before readiness checks. It promotes a fresh application copy only after its payload digest matches, then checks that copy. Internal packaging preserves those tested bytes; public signing replaces their signatures with the selected Developer ID after preparation succeeds.
