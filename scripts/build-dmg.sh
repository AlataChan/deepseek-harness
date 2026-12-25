#!/usr/bin/env bash
# Build a self-contained DMG for macOS distribution.
#
# The resulting .app contains:
#   Resources/resources/node          — Node.js binary (arm64 or x64)
#   Resources/resources/harness/      — @deepseek-ai/dsh package (with desktop-companion)
#   Resources/resources/presets/      — bundled presets (copied to ~/.dsh on first run)
#   Resources/resources/profile-plugins/ — fork-owned profile bundles (npm + workspace pins)
#   Resources/resources/bundled-skills/   — fork-owned skills seeded to ~/.dsh/skills on launch
#   Resources/resources/kb-runtime/     — relocatable octopus-kb PyInstaller onedir
#
# After opening the app, users only need to enter their API Key.
#
# Internal builds may use modified source and record it; public builds require clean source.
# Every mode requires a completed root build at the same HEAD with matching Client artifacts.
#
# Prerequisites: built Tauri app, pnpm, node, create-dmg (brew install create-dmg)
# Public mode requires preparation/readiness before credential import; signing never runs bundled code.
# Usage: bash scripts/build-dmg.sh [--arch arm64|x64] [--cua-mode bundled|download-prep|excluded-baseline] [--prepare-only|--sign-prepared] [--assist-operator-readiness] [--local-cert] [--app-bundle <path>] [--artifact-dir <path>] [--delta-meta-out <path>]

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH=arm64
ARCH_SET=0
PHASE=complete
PHASE_SET=0
CUA_MODE="${DSH_DESKTOP_CUA_MODE:-bundled}"
CUA_MODE_SET=0
ASSIST_OPERATOR_READINESS=0
USE_LOCAL_CERT=0
ASSIST_PILOT_POLICY_EXPLICIT=0
if [[ -n "${OCTOPUS_ASSIST_PILOT_POLICY+x}" && -n "${OCTOPUS_ASSIST_PILOT_POLICY}" ]]; then
  ASSIST_PILOT_POLICY="$OCTOPUS_ASSIST_PILOT_POLICY"
  ASSIST_PILOT_POLICY_EXPLICIT=1
else
  ASSIST_PILOT_POLICY=0
fi
APP_BUNDLE_ARG=""
APP_BUNDLE_SET=0
ARTIFACT_DIR_ARG=""
ARTIFACT_DIR_SET=0
DELTA_META_OUT=""
DELTA_META_SET=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      [[ "$ARCH_SET" == 0 ]] || { printf 'Duplicate or conflicting --arch argument\n' >&2; exit 1; }
      ARCH="${2:?Missing architecture}"; ARCH_SET=1; shift 2 ;;
    --cua-mode)
      [[ "$CUA_MODE_SET" == 0 ]] || { printf 'Duplicate or conflicting --cua-mode argument\n' >&2; exit 1; }
      CUA_MODE="${2:?Missing --cua-mode value}"; CUA_MODE_SET=1; shift 2 ;;
    --prepare-only)
      [[ "$PHASE_SET" == 0 ]] || { printf 'Conflicting or duplicate phase flags (--prepare-only / --sign-prepared)\n' >&2; exit 1; }
      PHASE=prepare; PHASE_SET=1; shift ;;
    --sign-prepared)
      [[ "$PHASE_SET" == 0 ]] || { printf 'Conflicting or duplicate phase flags (--prepare-only / --sign-prepared)\n' >&2; exit 1; }
      PHASE=sign; PHASE_SET=1; shift ;;
    --assist-operator-readiness)
      [[ "$ASSIST_OPERATOR_READINESS" == 0 ]] || { printf 'Duplicate --assist-operator-readiness flag\n' >&2; exit 1; }
      ASSIST_OPERATOR_READINESS=1; shift ;;
    --local-cert)
      [[ "$USE_LOCAL_CERT" == 0 ]] || { printf 'Duplicate --local-cert flag\n' >&2; exit 1; }
      USE_LOCAL_CERT=1; shift ;;
    --app-bundle)
      [[ "$APP_BUNDLE_SET" == 0 ]] || { printf 'Duplicate --app-bundle argument\n' >&2; exit 1; }
      APP_BUNDLE_ARG="${2:?Missing --app-bundle value}"; APP_BUNDLE_SET=1; shift 2 ;;
    --artifact-dir)
      [[ "$ARTIFACT_DIR_SET" == 0 ]] || { printf 'Duplicate --artifact-dir argument\n' >&2; exit 1; }
      ARTIFACT_DIR_ARG="${2:?Missing --artifact-dir value}"; ARTIFACT_DIR_SET=1; shift 2 ;;
    --delta-meta-out)
      [[ "$DELTA_META_SET" == 0 ]] || { printf 'Duplicate --delta-meta-out argument\n' >&2; exit 1; }
      DELTA_META_OUT="${2:?Missing --delta-meta-out value}"; DELTA_META_SET=1; shift 2 ;;
    arm64|x64)
      [[ "$ARCH_SET" == 0 ]] || { printf 'Duplicate or conflicting architecture argument\n' >&2; exit 1; }
      ARCH="$1"; ARCH_SET=1; shift ;;
    *) printf 'Unknown argument: %s\n' "$1" >&2; exit 1 ;;
  esac
done
[[ "$ARCH" == arm64 || "$ARCH" == x64 ]] || exit 1
[[ "$CUA_MODE" == bundled || "$CUA_MODE" == download-prep || "$CUA_MODE" == excluded-baseline ]] || {
  printf 'Invalid --cua-mode: %s (expected bundled|download-prep|excluded-baseline)\n' "$CUA_MODE" >&2
  exit 1
}

NODE_VERSION="24.14.0"
APP_NAME="octopus_DSH"
APP_BUNDLE="${APP_BUNDLE_ARG:-$REPO_ROOT/apps/desktop/src-tauri/target/release/bundle/macos/${APP_NAME}.app}"
BUILD_MODE="${DSH_DESKTOP_BUILD_MODE:-internal}"
if [[ "$BUILD_MODE" == public && "$PHASE" == complete ]]; then
  printf 'Public builds require --prepare-only before importing credentials, then --sign-prepared.\n' >&2
  exit 1
fi
if [[ "$USE_LOCAL_CERT" == 1 ]]; then
  if [[ "$BUILD_MODE" != internal || "$PHASE" != complete || "${CI:-}" == true || "${CI:-}" == 1 || "${GITHUB_ACTIONS:-}" == true || "${GITHUB_ACTIONS:-}" == 1 || -n "${DSH_RELEASE_OPERATION:-}" ]]; then
    printf -- '--local-cert is strictly for local machine-only internal complete builds and cannot be used in public, CI, or release builds.\n' >&2
    exit 1
  fi
fi
if [[ "$ASSIST_OPERATOR_READINESS" == 1 ]]; then
  if [[ "$BUILD_MODE" != internal || "$ARCH" != arm64 || "$PHASE_SET" != 1 || "$PHASE" != prepare || "$CUA_MODE" == excluded-baseline ]]; then
    printf -- '--assist-operator-readiness is permitted only for local internal arm64 --prepare-only builds with an assistance-bearing payload (bundled or download-prep); got mode=%s arch=%s phase=%s cua_mode=%s.\n' \
      "$BUILD_MODE" "$ARCH" "$PHASE" "$CUA_MODE" >&2
    exit 1
  fi
  if [[ -n "${DSH_RELEASE_OPERATION:-}" ]] \
    || [[ -n "${DSH_DESKTOP_VERIFY_PHASE:-}" && "${DSH_DESKTOP_VERIFY_PHASE}" != prepare ]] \
    || [[ -n "${DSH_DESKTOP_VERIFY_MODE:-}" && "${DSH_DESKTOP_VERIFY_MODE}" != internal ]] \
    || [[ -n "${DSH_BUILD_ARCH:-}" && "${DSH_BUILD_ARCH}" != arm64 ]] \
    || [[ "${CI:-}" == true || "${CI:-}" == 1 || "${GITHUB_ACTIONS:-}" == true || "${GITHUB_ACTIONS:-}" == 1 ]]; then
    printf -- '--assist-operator-readiness is strictly local internal arm64 prepare-only and refuses conflicting CI or release environment settings.\n' >&2
    exit 1
  fi
fi
if [[ "$ASSIST_PILOT_POLICY_EXPLICIT" == 0 \
  && "$BUILD_MODE" == internal \
  && "$PHASE" == complete \
  && "$ARCH" == arm64 \
  && "$CUA_MODE" != excluded-baseline \
  && "$ASSIST_OPERATOR_READINESS" == 0 \
  && "${CI:-}" != true && "${CI:-}" != 1 \
  && "${GITHUB_ACTIONS:-}" != true && "${GITHUB_ACTIONS:-}" != 1 \
  && -z "${DSH_RELEASE_OPERATION:-}" ]]; then
  ASSIST_PILOT_POLICY=1
fi
if [[ "$ASSIST_PILOT_POLICY" != 0 && "$ASSIST_PILOT_POLICY" != 1 ]]; then
  printf 'Invalid OCTOPUS_ASSIST_PILOT_POLICY: %s (expected 0|1)\n' "$ASSIST_PILOT_POLICY" >&2
  exit 1
fi
if [[ "$ASSIST_PILOT_POLICY" == 1 ]]; then
  if [[ "$ASSIST_OPERATOR_READINESS" == 1 ]]; then
    printf 'OCTOPUS_ASSIST_PILOT_POLICY=1 cannot be combined with --assist-operator-readiness.\n' >&2
    exit 1
  fi
  if [[ "$BUILD_MODE" != internal || "$ARCH" != arm64 || "$CUA_MODE" == excluded-baseline ]]; then
    printf 'OCTOPUS_ASSIST_PILOT_POLICY=1 is permitted only for local internal arm64 builds with an assistance-bearing payload.\n' >&2
    exit 1
  fi
fi
if [[ "$CUA_MODE" == excluded-baseline ]]; then
  ARTIFACT_DIR="${ARTIFACT_DIR_ARG:-${DSH_DESKTOP_BASELINE_ARTIFACT_DIR:-$REPO_ROOT/dist-baseline}}"
  node -e '
    const { resolve, relative, isAbsolute } = require("node:path");
    const dist = resolve(process.argv[1]);
    const out = resolve(process.argv[2]);
    const rel = relative(dist, out);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      console.error("Refusing to write excluded-baseline DMG inside product dist directory: " + out);
      process.exit(1);
    }
  ' "$REPO_ROOT/dist" "$ARTIFACT_DIR"
else
  ARTIFACT_DIR="${ARTIFACT_DIR_ARG:-${DSH_DESKTOP_ARTIFACT_DIR:-$REPO_ROOT/dist}}"
fi
RELEASE_VERSION="$(node -p "require('$REPO_ROOT/apps/cli/package.json').version")"
if [[ "$CUA_MODE" == excluded-baseline ]]; then
  DMG_OUTPUT="$ARTIFACT_DIR/${APP_NAME}-excluded-baseline-${BUILD_MODE}-macos-${ARCH}.dmg"
elif [[ "$BUILD_MODE" == public ]]; then
  DMG_OUTPUT="$ARTIFACT_DIR/${APP_NAME}-${RELEASE_VERSION}-macos-${ARCH}.dmg"
elif [[ "$USE_LOCAL_CERT" == 1 ]]; then
  DMG_OUTPUT="$ARTIFACT_DIR/${APP_NAME}-local-dev.dmg"
else
  DMG_OUTPUT="$ARTIFACT_DIR/${APP_NAME}.dmg"
fi
node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-release.ts" config-preflight "$BUILD_MODE" "macos-$ARCH"
if [[ "$PHASE" == sign ]] && [[ -d "$APP_BUNDLE" || -e "${APP_BUNDLE}.operator-readiness.json" || -L "${APP_BUNDLE}.operator-readiness.json" ]]; then
  node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-macos-gates.ts" verify-no-operator-readiness-residue "$APP_BUNDLE" \
    || { printf 'Refusing to sign or promote an operator-readiness bundle or bundle with diagnostic residue\n' >&2; exit 1; }
fi
if [[ "$PHASE" != prepare ]]; then
  node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-release.ts" preflight "$BUILD_MODE" "macos-$ARCH"
fi
SIGN_ARGS=(--sign - --timestamp=none)
if [[ "$BUILD_MODE" == public ]]; then SIGN_ARGS=(--sign "$DSH_MAC_SIGNING_IDENTITY" --options runtime --timestamp); fi

info()  { printf '\033[1;34m▶ %s\033[0m\n' "$1"; }
ok()    { printf '\033[1;32m✓ %s\033[0m\n' "$1"; }
fail()  { printf '\033[1;31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

# ── Preflight ───────────────────────────────────────────────────────────────

if [[ ! -d "$APP_BUNDLE" ]]; then
  fail "Tauri app bundle not found at $APP_BUNDLE — run 'pnpm tauri build' first"
fi

RESOURCES="$APP_BUNDLE/Contents/Resources/resources"
if [[ "$PHASE" != sign ]]; then
# Failed preparation must not leave an earlier successful seal reusable.
rm -f "${APP_BUNDLE}.prepared.json"
rm -f "${APP_BUNDLE}.operator-readiness.json"
# Tauri can leave a Contents tree that has Resources and Info.plist but no
# MacOS executable. Embedding then spends minutes only to fail the readiness
# gate. Restore from the cargo release binary when that skeleton is hollow.
CARGO_BIN="$REPO_ROOT/apps/desktop/src-tauri/target/release/dsh-desktop"
MACOS_DIR="$APP_BUNDLE/Contents/MacOS"
MACOS_BIN="$MACOS_DIR/dsh-desktop"
if [[ ! -x "$MACOS_BIN" ]]; then
  [[ -x "$CARGO_BIN" ]] \
    || fail "Tauri binary missing at $MACOS_BIN and $CARGO_BIN — run 'cd apps/desktop && cargo tauri build'"
  info "Restoring Contents/MacOS/dsh-desktop from cargo release binary"
  mkdir -p "$MACOS_DIR"
  cp "$CARGO_BIN" "$MACOS_BIN"
  chmod +x "$MACOS_BIN"
fi
[[ -x "$MACOS_BIN" ]] || fail "Contents/MacOS/dsh-desktop is not executable after restore"

mkdir -p "$RESOURCES"
# Remove previous builds' embedded Linux payload before packaging the desktop app.
rm -rf -- "$RESOURCES/linux-bootstrap"

# Runtime accepts nested or flat CLI; the readiness gate requires nested.
CLI_NESTED="$RESOURCES/installed-runtime-cli.js"
if [[ ! -f "$CLI_NESTED" ]]; then
  CLI_FLAT="$APP_BUNDLE/Contents/Resources/installed-runtime-cli.js"
  CLI_GENERATED="$REPO_ROOT/apps/desktop/src-tauri/resources/installed-runtime-cli.js"
  CLI_SOURCE="$REPO_ROOT/packages/boot/installed-runtime/lib/cli.js"
  if [[ -f "$CLI_FLAT" ]]; then
    cp "$CLI_FLAT" "$CLI_NESTED"
  elif [[ -f "$CLI_GENERATED" ]]; then
    cp "$CLI_GENERATED" "$CLI_NESTED"
  elif [[ -f "$CLI_SOURCE" ]]; then
    cp "$CLI_SOURCE" "$CLI_NESTED"
  else
    fail "installed-runtime-cli.js missing — build packages/boot/installed-runtime"
  fi
fi
[[ -f "$CLI_NESTED" ]] || fail "installed-runtime-cli.js missing at $CLI_NESTED"

ICON_SRC="$REPO_ROOT/apps/desktop/src-tauri/icons/icon.icns"
ICON_DST="$APP_BUNDLE/Contents/Resources/icon.icns"
[[ -f "$ICON_SRC" ]] || fail "icon.icns missing at $ICON_SRC"
info "Refreshing Contents/Resources/icon.icns"
cp "$ICON_SRC" "$ICON_DST"
[[ -f "$ICON_DST" ]] || fail "Contents/Resources/icon.icns missing after restore"

# ── 1. Download Node.js ─────────────────────────────────────────────────────

NODE_PLATFORM="darwin"
NODE_ARCH="$ARCH"
NODE_TARBALL="node-v${NODE_VERSION}-${NODE_PLATFORM}-${NODE_ARCH}.tar.gz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}"
NODE_CACHE="$REPO_ROOT/dist/.cache/${NODE_TARBALL}"

if [[ ! -f "$NODE_CACHE" ]]; then
  info "Downloading Node.js v${NODE_VERSION} (${NODE_ARCH})..."
  mkdir -p "$(dirname "$NODE_CACHE")"
  curl -fSL "$NODE_URL" -o "$NODE_CACHE"
fi

info "Extracting Node binary..."
NODE_EXTRACTED="$REPO_ROOT/dist/.cache/node-v${NODE_VERSION}-${NODE_PLATFORM}-${NODE_ARCH}"
if [[ ! -d "$NODE_EXTRACTED" ]]; then
  tar -xzf "$NODE_CACHE" -C "$REPO_ROOT/dist/.cache/"
fi
cp "$NODE_EXTRACTED/bin/node" "$RESOURCES/node"
chmod +x "$RESOURCES/node"
ok "Node binary embedded"

# ── 2. Build and pack harness ───────────────────────────────────────────────

# NOTE: 'pnpm run build' must have been run before this script.
# Fail pre-seed if any workspace plugin or harness package has source or Client
# type-emit files newer than its bundled lib/ output (or missing outputs).
info "Checking workspace Host and Client build freshness before seeding..."
node "$REPO_ROOT/scripts/verify-desktop-workspace-freshness.mjs" --root "$REPO_ROOT" \
  || fail "Stale or missing built workspace output detected — run 'pnpm run build' before packaging"
ok "Workspace Host and Client outputs are fresh"

# The script uses the cached deploy from dist/.cache/harness-deploy/ if available.

info "Assembling harness package for embedding..."

# `pnpm deploy` cannot be used here: it drops transitive dependencies of the
# vendored `file:vendor/*` packages, which fails at boot with
# ERR_MODULE_NOT_FOUND. collect-runtime-deps.mjs walks the graph with Node's own
# resolver plus the workspace and pnpm-store indexes instead.
CLI_DIR="$REPO_ROOT/apps/cli"
if [[ ! -f "$CLI_DIR/lib/desktop-companion.js" ]]; then
  fail "desktop-companion.js missing — run 'pnpm run build' first"
fi

DEPS_CACHE="$REPO_ROOT/dist/.cache/harness-nm"
if [[ "${REUSE_DEPS:-0}" != "1" || ! -f "$DEPS_CACHE/.collect-manifest.json" ]]; then
  info "Collecting runtime dependencies..."
  rm -rf "$DEPS_CACHE"
  node "$REPO_ROOT/scripts/collect-runtime-deps.mjs" "$CLI_DIR/package.json" "$DEPS_CACHE"
else
  info "Reusing third-party dep cache; refreshing workspace packages..."
  node "$REPO_ROOT/scripts/collect-runtime-deps.mjs" --refresh-workspace \
    "$CLI_DIR/package.json" "$DEPS_CACHE" \
    || fail "Failed to refresh workspace packages in $DEPS_CACHE"
fi

rm -rf "$RESOURCES/harness"
mkdir -p "$RESOURCES/harness"
cp -R "$CLI_DIR/lib" "$RESOURCES/harness/lib"
cp -R "$CLI_DIR/config" "$RESOURCES/harness/config"
cp "$CLI_DIR/package.json" "$RESOURCES/harness/package.json"
cp -R "$DEPS_CACHE" "$RESOURCES/harness/node_modules"
# Presets ship as composition rows (the agent-preset/agent-preset-registry
# packages); the pre-split standalone preset directory no longer exists.
ok "Harness package + dependencies embedded (self-contained)"

# ── 3. Bundle presets ───────────────────────────────────────────────────────

info "Bundling presets..."
PRESET_RESOURCES="$RESOURCES/presets"
rm -rf "$PRESET_RESOURCES"
mkdir -p "$PRESET_RESOURCES"

# Copy the env-ngo preset if available
ENV_NGO_SRC="${DSH_DESKTOP_NGO_PRESET_DIR:-$REPO_ROOT/packages/experimental/desktop-ngo/preset/env-ngo-project-assistant}"
[[ -f "$ENV_NGO_SRC/preset.yml" ]] || fail "Missing NGO preset at $ENV_NGO_SRC"
cp -R "$ENV_NGO_SRC" "$PRESET_RESOURCES/env-ngo-project-assistant"
ok "公益项目助手 preset bundled"

info "Fetching desktop profile plugins..."
PLUGIN_RESOURCES="$RESOURCES/profile-plugins"
rm -rf "$PLUGIN_RESOURCES"
node "$REPO_ROOT/scripts/seed-desktop-profile-plugin.mjs" fetch --out "$PLUGIN_RESOURCES" \
  || fail "Failed to fetch desktop profile plugins"
ok "Desktop profile plugins embedded"

DESKTOP_OPERATION_PLUGIN="$PLUGIN_RESOURCES/@deepseek-ai/dsh-experimental-desktop-operation"
if [[ -z "${AGENT_DESKTOP_ARCHIVE:-}" ]]; then
  fail "AGENT_DESKTOP_ARCHIVE is required to stage pinned agent-desktop assets"
fi
info "Staging pinned agent-desktop assets..."
node --import tsx/esm "$REPO_ROOT/scripts/stage-agent-desktop-assets.ts" \
  --archive "$AGENT_DESKTOP_ARCHIVE" \
  --dest "$DESKTOP_OPERATION_PLUGIN" \
  || fail "Failed to stage agent-desktop assets"
node --import tsx/esm "$REPO_ROOT/scripts/verify-agent-desktop-digest.ts" \
  --unsigned \
  --root "$DESKTOP_OPERATION_PLUGIN" \
  || fail "Unsigned agent-desktop digest check failed"
ok "Pinned agent-desktop assets staged and verified unsigned"

if [[ "$CUA_MODE" == bundled ]]; then
  CUA_PIN_JSON="$REPO_ROOT/packages/experimental/desktop-operation/native/CUA_PIN.json"
  CUA_ARCHIVE_FILE="${CUA_DRIVER_ARCHIVE:-}"
  if [[ -z "$CUA_ARCHIVE_FILE" ]]; then
    CUA_CACHE_DIR="$REPO_ROOT/dist/.cache/cua-driver"
    mkdir -p "$CUA_CACHE_DIR"
    CUA_ARCHIVE_NAME="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).archives["darwin-universal"].name' "$CUA_PIN_JSON")"
    CUA_ARCHIVE_URL="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).archives["darwin-universal"].url' "$CUA_PIN_JSON")"
    CUA_ARCHIVE_SHA="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).archives["darwin-universal"].sha256' "$CUA_PIN_JSON")"
    CUA_ARCHIVE_FILE="$CUA_CACHE_DIR/$CUA_ARCHIVE_NAME"
    if [[ ! -f "$CUA_ARCHIVE_FILE" ]] || [[ "$(shasum -a 256 "$CUA_ARCHIVE_FILE" | awk '{print $1}')" != "$CUA_ARCHIVE_SHA" ]]; then
      info "Downloading pinned Cua Driver macOS archive..."
      curl --fail --silent --show-error --location --retry 2 --max-time 300 "$CUA_ARCHIVE_URL" -o "$CUA_ARCHIVE_FILE" \
        || fail "Failed to download Cua Driver archive from $CUA_ARCHIVE_URL"
    fi
  fi
  info "Staging pinned standalone cua-driver ($ARCH)..."
  node --import tsx/esm "$REPO_ROOT/scripts/stage-cua-driver-assets.ts" \
    --archive "$CUA_ARCHIVE_FILE" \
    --dest "$DESKTOP_OPERATION_PLUGIN" \
    --target "darwin-$ARCH" \
    || fail "Failed to stage standalone cua-driver assets"
  node --import tsx/esm "$REPO_ROOT/scripts/verify-cua-driver-digest.ts" \
    --unsigned \
    --target "darwin-$ARCH" \
    --root "$DESKTOP_OPERATION_PLUGIN" \
    || fail "Unsigned cua-driver digest check failed"
  ok "Pinned standalone cua-driver staged and verified unsigned"
else
  info "Skipping bundled cua-driver staging (--cua-mode $CUA_MODE); removing any stale bundled cua-driver"
  rm -rf \
    "$DESKTOP_OPERATION_PLUGIN/native/cua-driver" \
    "$DESKTOP_OPERATION_PLUGIN/native/cua-driver.exe"
fi

if [[ "$ARCH" == arm64 && "$CUA_MODE" != excluded-baseline ]]; then
  info "Building and staging Octopus native assistance helper, diagnostic fixture, and sealed resources..."
  ASSIST_HELPERS_DIR="$APP_BUNDLE/Contents/Helpers"
  ASSIST_RES_DIR="$RESOURCES/assist"
  HARNESS_ASSIST_LIB="$RESOURCES/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib"
  rm -rf "$ASSIST_RES_DIR"
  mkdir -p "$ASSIST_HELPERS_DIR" "$ASSIST_RES_DIR" "$HARNESS_ASSIST_LIB"
  ASSIST_SUP_JS="$DESKTOP_OPERATION_PLUGIN/lib/assist-supervisor.js"
  ASSIST_WRK_JS="$DESKTOP_OPERATION_PLUGIN/lib/assist-worker.js"
  [[ -f "$ASSIST_SUP_JS" && -f "$ASSIST_WRK_JS" ]] \
    || fail "Missing built assist-supervisor.js or assist-worker.js in $DESKTOP_OPERATION_PLUGIN/lib"
  cp "$ASSIST_SUP_JS" "$HARNESS_ASSIST_LIB/assist-supervisor.js"
  cp "$ASSIST_WRK_JS" "$HARNESS_ASSIST_LIB/assist-worker.js"
  ASSIST_HELPER_EXTRA_ARGS=()
  if [[ "$ASSIST_OPERATOR_READINESS" == 1 ]]; then
    ASSIST_HELPER_EXTRA_ARGS=(--readiness-diagnostic-sealed-policy --fixture-signing-team adhoc)
  elif [[ "$ASSIST_PILOT_POLICY" == 1 ]]; then
    ASSIST_HELPER_EXTRA_ARGS=(--pilot-sealed-policy --fixture-signing-team adhoc)
  fi
  node "$REPO_ROOT/scripts/build-assist-helper.mjs" \
    --out "$ASSIST_HELPERS_DIR" \
    --resources-out "$ASSIST_RES_DIR" \
    --include-js "../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js:$HARNESS_ASSIST_LIB/assist-supervisor.js" \
    --include-js "../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js:$HARNESS_ASSIST_LIB/assist-worker.js" \
    ${ASSIST_HELPER_EXTRA_ARGS[@]+"${ASSIST_HELPER_EXTRA_ARGS[@]}"} \
    || fail "Failed to build and seal Octopus native assistance helper"
  if [[ "$ASSIST_OPERATOR_READINESS" == 1 ]]; then
    ok "Octopus native assistance helper, operator-readiness sealed policy, and fixture staged (internal-only)"
  else
    ok "Octopus native assistance helper and sealed harness-lib manifest staged"
  fi
elif [[ "$CUA_MODE" == excluded-baseline || "$ARCH" == x64 ]]; then
  info "Removing generated Octopus assistance payloads for $CUA_MODE ($ARCH)..."
  rm -rf \
    "$APP_BUNDLE/Contents/Helpers/octopus-assist-helper" \
    "$APP_BUNDLE/Contents/Helpers/octopus-assist-diagnostic-fixture" \
    "$RESOURCES/assist"
  if [[ "$CUA_MODE" == excluded-baseline ]]; then
    rm -rf \
      "$DESKTOP_OPERATION_PLUGIN/native/cua-driver" \
      "$DESKTOP_OPERATION_PLUGIN/native/cua-driver.exe"
  fi
  ok "Removed generated Octopus assistance payloads ($CUA_MODE/$ARCH)"
fi

if [[ "$ARCH" == arm64 ]]; then
  info "Staging pinned agent-browser for first use without a network download..."
  BROWSER_LOCK="$REPO_ROOT/packages/experimental/browser-operation/dependency-lock.json"
  BROWSER_URL="$(node -p 'require(process.argv[1]).platforms["darwin-arm64"].url' "$BROWSER_LOCK")"
  BROWSER_SHA="$(node -p 'require(process.argv[1]).platforms["darwin-arm64"].sha256' "$BROWSER_LOCK")"
  BROWSER_VERSION="$(node -p 'require(process.argv[1]).version' "$BROWSER_LOCK")"
  BROWSER_NATIVE="$PLUGIN_RESOURCES/@deepseek-ai/dsh-experimental-desktop-browser/native"
  BROWSER_CACHE="$REPO_ROOT/dist/.cache/agent-browser/$BROWSER_SHA"
  mkdir -p "$BROWSER_NATIVE" "$(dirname "$BROWSER_CACHE")"
  if [[ ! -f "$BROWSER_CACHE" ]] || [[ "$(shasum -a 256 "$BROWSER_CACHE" | cut -d ' ' -f 1)" != "$BROWSER_SHA" ]]; then
    # curl can rewind a regular output file on retry. A pipe retains the partial first response.
    BROWSER_DOWNLOAD="$(mktemp "${BROWSER_CACHE}.XXXXXXXX")"
    if ! curl --fail --silent --show-error --location --retry 2 --max-time 120 "$BROWSER_URL" -o "$BROWSER_DOWNLOAD" ||
       [[ "$(shasum -a 256 "$BROWSER_DOWNLOAD" | cut -d ' ' -f 1)" != "$BROWSER_SHA" ]]; then
      rm -f "$BROWSER_DOWNLOAD"
      fail "Unable to download the pinned agent-browser binary with its expected SHA-256"
    fi
    mv -f "$BROWSER_DOWNLOAD" "$BROWSER_CACHE"
  fi
  gzip -nc "$BROWSER_CACHE" > "$BROWSER_NATIVE/agent-browser.gz"
  BROWSER_ACTUAL_SHA="$(gzip -dc "$BROWSER_NATIVE/agent-browser.gz" | shasum -a 256 | cut -d ' ' -f 1)"
  [[ "$BROWSER_ACTUAL_SHA" == "$BROWSER_SHA" ]] || fail "Bundled agent-browser SHA-256 mismatch"
  curl --fail --silent --show-error --location --retry 2 --max-time 30 \
    "https://raw.githubusercontent.com/vercel-labs/agent-browser/v$BROWSER_VERSION/LICENSE" -o "$BROWSER_NATIVE/LICENSE"
  ok "Pinned agent-browser archive and license staged"
fi

info "Preparing bundled skills..."
SKILL_RESOURCES="$RESOURCES/bundled-skills"
rm -rf "$SKILL_RESOURCES"
node "$REPO_ROOT/scripts/seed-desktop-bundled-skills.mjs" --out "$SKILL_RESOURCES" \
  || fail "Failed to prepare bundled skills"
ok "Bundled skills embedded"

info "Recording the seed revision..."
node "$REPO_ROOT/scripts/write-seed-rev.mjs" "$RESOURCES" \
  || fail "Failed to record the seed revision"
ok "Seed revision recorded"

# ── 3b. Embed relocatable Python sidecar ────────────────────────────────────

info "Freezing and embedding kb-runtime..."
if [[ "${REUSE_KB_RUNTIME:-0}" == "1" && -x "$REPO_ROOT/dist/.cache/kb-runtime/octopus-kb-sidecar/octopus-kb-sidecar" ]]; then
  info "Reusing dist/.cache/kb-runtime (REUSE_KB_RUNTIME=1)"
else
  bash "$REPO_ROOT/scripts/build-kb-sidecar.sh" || fail "Failed to freeze octopus-kb-sidecar"
fi
rm -rf "$RESOURCES/kb-runtime"
ditto "$REPO_ROOT/dist/.cache/kb-runtime" "$RESOURCES/kb-runtime"
[[ -x "$RESOURCES/kb-runtime/octopus-kb-sidecar/octopus-kb-sidecar" ]] \
  || fail "kb-runtime missing octopus-kb-sidecar after embed"
ok "kb-runtime embedded"

# Embedding invalidates the prior signature. Preparation uses ad-hoc signing
# for readiness; public signing follows verified preparation.
fi
info "Validating the $BUILD_MODE application before signing..."
node "$REPO_ROOT/scripts/desktop-microphone.mjs" --apply "$APP_BUNDLE"
node --import tsx/esm "$REPO_ROOT/scripts/desktop-release-cli.ts" identity "$RESOURCES/build-info.json" "$BUILD_MODE"
if [[ "$PHASE" == sign ]]; then
  node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-macos-gates.ts" verify-no-operator-readiness-residue "$APP_BUNDLE" \
    || fail "Refusing to sign or promote an operator-readiness bundle or bundle with diagnostic residue"
  node --import tsx/esm "$REPO_ROOT/scripts/desktop-macos-preparation.ts" verify "$APP_BUNDLE" "$ARCH" "$BUILD_MODE"
else
  INTERNAL_SIGN_IDENTITY="-"
  if [[ "$BUILD_MODE" == internal && "$PHASE" == complete ]]; then
    if [[ "$USE_LOCAL_CERT" == 1 ]]; then
      INTERNAL_SIGN_IDENTITY="$(node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --resolve-local-identity --opt-in)"
      if [[ "$INTERNAL_SIGN_IDENTITY" == "-" ]]; then
        fail "--local-cert requested, but \"Octopus Local Dev\" certificate is not installed. Run: bash scripts/setup-local-codesign-cert.sh"
      fi
      info "Using machine-local codesign identity ($INTERNAL_SIGN_IDENTITY) for local-dev DMG ($DMG_OUTPUT)"
    else
      INTERNAL_SIGN_IDENTITY="$(node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --resolve-local-identity)"
      if [[ "$INTERNAL_SIGN_IDENTITY" != "-" ]]; then
        info "Using explicit OCTOPUS_LOCAL_CODESIGN_IDENTITY ($INTERNAL_SIGN_IDENTITY)"
      fi
    fi
  fi
  # The readiness check executes bundled code before a Developer ID key is imported.
  node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --prepare "$APP_BUNDLE" "$INTERNAL_SIGN_IDENTITY"
  /usr/bin/codesign --force --deep --sign "$INTERNAL_SIGN_IDENTITY" --timestamp=none "$APP_BUNDLE"
  /usr/bin/codesign --verify --deep --strict "$APP_BUNDLE"
  node --import tsx/esm "$REPO_ROOT/scripts/desktop-macos-preparation.ts" refresh "$APP_BUNDLE"
  /usr/bin/codesign --verify --deep --strict "$APP_BUNDLE"
  if [[ "$ARCH" == arm64 && "${CUA_MODE:-bundled}" != excluded-baseline ]]; then
    node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --verify-assist "$APP_BUNDLE" internal \
      || fail "Post-seal assist helper identity check failed (internal)"
  fi
  info "Running readiness checklist before sealing prepared bytes..."
  VERIFY_BUNDLE_EXTRA_ARGS=()
  if [[ "${ASSIST_OPERATOR_READINESS:-0}" == 1 ]]; then
    VERIFY_BUNDLE_EXTRA_ARGS=(--assist-operator-readiness)
  elif [[ "${ASSIST_PILOT_POLICY:-0}" == 1 ]]; then
    VERIFY_BUNDLE_EXTRA_ARGS=(--assist-pilot-policy)
  fi
  if ! DSH_DESKTOP_CUA_MODE="${CUA_MODE:-bundled}" \
    DSH_DESKTOP_VERIFY_PHASE=prepare \
    DSH_DESKTOP_VERIFY_MODE=internal \
    bash "$REPO_ROOT/scripts/verify-desktop-bundle.sh" --phase prepare --mode internal --cua-mode "${CUA_MODE:-bundled}" ${VERIFY_BUNDLE_EXTRA_ARGS[@]+"${VERIFY_BUNDLE_EXTRA_ARGS[@]}"} "$APP_BUNDLE"; then
    fail "Readiness checklist failed — no prepared application or DMG produced"
  fi
  if [[ "$PHASE" == prepare && "${ASSIST_OPERATOR_READINESS:-0}" == 1 ]]; then
    rm -f "${APP_BUNDLE}.prepared.json"
    node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-macos-gates.ts" record-operator-readiness "$APP_BUNDLE" \
      --phase prepare --mode internal --arch "$ARCH" --cua-mode "${CUA_MODE:-bundled}" \
      || fail "Failed to pass 14-case assist smoke or record private operator-readiness receipt"
    ok "Operator-readiness application prepared (private, non-distributable, no DMG); receipt at ${APP_BUNDLE}.operator-readiness.json"
    exit 0
  fi
  if [[ "$ARCH" == arm64 && "${CUA_MODE:-bundled}" != excluded-baseline ]]; then
    node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-macos-gates.ts" assist-smoke "$APP_BUNDLE" --mode internal \
      || fail "14-case desktop-assist smoke failed during preparation — no prepared application or DMG produced"
  fi
  if [[ "$PHASE" == prepare ]]; then
    node --import tsx/esm "$REPO_ROOT/scripts/desktop-macos-preparation.ts" record "$APP_BUNDLE" "$ARCH" "$BUILD_MODE"
    ok "Readiness-verified application prepared; import signing credentials before --sign-prepared"
    exit 0
  fi
fi
if [[ "$BUILD_MODE" == public ]]; then
  node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" "$APP_BUNDLE" \
    "$DSH_MAC_SIGNING_IDENTITY" "$DSH_MAC_TEAM_ID" "$REPO_ROOT/scripts/desktop-node-entitlements.plist"
  /usr/bin/codesign --force --entitlements "$REPO_ROOT/scripts/desktop-app-entitlements.plist" "${SIGN_ARGS[@]}" "$APP_BUNDLE"
  # Static codesign + Team ID + hardened runtime + timestamp across outer app and every Mach-O/nested bundle
  # ONLY while signing keychain is live; runtime execution checks run after keychain removal.
  node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --verify-bundle "$APP_BUNDLE" public "$DSH_MAC_TEAM_ID" \
    || fail "Post-seal static bundle signature check failed (public)"
  if [[ "$ARCH" == arm64 && "${CUA_MODE:-bundled}" != excluded-baseline ]]; then
    # Static codesign + Team ID + manifest digest checks ONLY while signing keychain is live;
    # runtime execution checks run after keychain removal in verify-desktop-bundle.sh.
    node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --verify-assist-static "$APP_BUNDLE" public "$DSH_MAC_TEAM_ID" \
      || fail "Post-seal static assist helper identity check failed (public)"
  elif [[ "${CUA_MODE:-bundled}" == excluded-baseline ]]; then
    node --import tsx/esm "$REPO_ROOT/scripts/verify-desktop-macos-gates.ts" verify-payload-absence "$APP_BUNDLE" --cua-mode excluded-baseline --arch "$ARCH" \
      || fail "Post-seal excluded-baseline payload absence check failed (public)"
  fi
fi
if ! /usr/bin/codesign --verify --deep --strict "$APP_BUNDLE"; then
  fail "codesign --verify failed after embedding"
fi
ok "Bundle signature verified ($BUILD_MODE)"

# Prepared public inputs already passed readiness before the signing key was imported.
# The workflow repeats mounted checks only after removing the signing keychain.

# ── 5. Create DMG ───────────────────────────────────────────────────────────

info "Creating DMG..."
mkdir -p "$(dirname "$DMG_OUTPUT")"
rm -f "$DMG_OUTPUT" "${DMG_OUTPUT}.release.json" "${DMG_OUTPUT}.baseline-proof.json"

if [[ "${CUA_MODE:-bundled}" == excluded-baseline ]]; then
  STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dsh-dmg-root.XXXXXXXX")"
  trap 'rm -rf "$STAGE"' EXIT
else
  STAGE="$REPO_ROOT/dist/.cache/dmg-root"
  rm -rf "$STAGE"
  mkdir -p "$STAGE"
fi
node "$REPO_ROOT/scripts/stage-desktop-dmg.mjs" "$BUILD_MODE" "$APP_BUNDLE" "$STAGE"
DMG_HELPER_ARGS=()
if [[ "$BUILD_MODE" == internal ]]; then
  chmod +x "$STAGE/安装并打开.command"
  DMG_HELPER_ARGS=(--icon "安装并打开.command" 560 180)
fi

DMG_GENERATOR=""
DMG_COMPRESSION="UDZO"
if command -v create-dmg &>/dev/null; then
  CREATE_DMG_STATUS=0
  create-dmg \
    --volname "$APP_NAME" \
    --window-pos 200 120 \
    --window-size 720 440 \
    --icon-size 80 \
    --icon "$APP_NAME.app" 140 180 \
    --app-drop-link 360 180 \
    --format "$DMG_COMPRESSION" \
    ${DMG_HELPER_ARGS[@]+"${DMG_HELPER_ARGS[@]}"} \
    "$DMG_OUTPUT" \
    "$STAGE" || CREATE_DMG_STATUS=$?
  if [[ "$CREATE_DMG_STATUS" != 0 ]]; then
    rm -f "$DMG_OUTPUT"
    fail "create-dmg failed (status=$CREATE_DMG_STATUS) — refusing partial or placeholder DMG"
  fi
  [[ -f "$DMG_OUTPUT" ]] || fail "create-dmg exited 0 without producing $DMG_OUTPUT"
  DMG_GENERATOR="create-dmg"
  ok "DMG created at $DMG_OUTPUT"
else
  if ! hdiutil create -volname "$APP_NAME" -srcfolder "$STAGE" -ov -format "$DMG_COMPRESSION" "$DMG_OUTPUT"; then
    rm -f "$DMG_OUTPUT"
    fail "hdiutil create failed for $DMG_OUTPUT"
  fi
  [[ -f "$DMG_OUTPUT" ]] || fail "hdiutil create exited 0 without producing $DMG_OUTPUT"
  DMG_GENERATOR="hdiutil-udzo"
  ok "DMG created at $DMG_OUTPUT"
fi

echo ""
DMG_IMAGEINFO=""
if ! DMG_IMAGEINFO="$(hdiutil imageinfo "$DMG_OUTPUT")"; then
  rm -f "$DMG_OUTPUT"
  fail "hdiutil imageinfo failed for $DMG_OUTPUT"
fi
DMG_ACTUAL_FORMAT=""
while IFS= read -r line; do
  case "$line" in
    "Format: "*) DMG_ACTUAL_FORMAT="${line#Format: }"; break ;;
  esac
done <<< "$DMG_IMAGEINFO"
if [[ "$DMG_ACTUAL_FORMAT" != "$DMG_COMPRESSION" ]]; then
  rm -f "$DMG_OUTPUT"
  fail "Produced DMG format mismatch: expected $DMG_COMPRESSION, got '${DMG_ACTUAL_FORMAT:-unknown}'"
fi
CARGO_TAURI_BIN="$REPO_ROOT/apps/desktop/src-tauri/target/release/dsh-desktop"
if [[ "$CUA_MODE" == excluded-baseline ]]; then
  if [[ "$BUILD_MODE" == public ]]; then
    /usr/bin/codesign --force --sign "$DSH_MAC_SIGNING_IDENTITY" --timestamp "$DMG_OUTPUT"
  fi
  BASELINE_PROOF_OUT="${DELTA_META_OUT:-${DMG_OUTPUT}.baseline-proof.json}"
  node --import tsx/esm "$REPO_ROOT/scripts/verify-macos-installer-delta.ts" record-baseline-proof \
    --dmg "$DMG_OUTPUT" \
    --app "$APP_BUNDLE" \
    --tauri-bin "$CARGO_TAURI_BIN" \
    --arch "$ARCH" \
    --mode "$BUILD_MODE" \
    --dmg-generator "$DMG_GENERATOR" \
    --compression "$DMG_COMPRESSION" \
    --out "$BASELINE_PROOF_OUT" \
    || fail "Failed to record private excluded-baseline proof"
  ok "Private excluded-baseline DMG ready (non-distributable, never notarized or uploaded): $DMG_OUTPUT"
  exit 0
fi

if [[ "$BUILD_MODE" == public ]]; then
  /usr/bin/codesign --force --sign "$DSH_MAC_SIGNING_IDENTITY" --timestamp "$DMG_OUTPUT"
  xcrun notarytool submit "$DMG_OUTPUT" --keychain-profile "$DSH_NOTARY_PROFILE" --wait
  xcrun stapler staple "$DMG_OUTPUT"
  xcrun stapler validate "$DMG_OUTPUT"
fi
node --import tsx/esm "$REPO_ROOT/scripts/desktop-release-cli.ts" manifest "$DMG_OUTPUT" "$RESOURCES" "macos-$ARCH" "$BUILD_MODE" "$DMG_OUTPUT.release.json" "$APP_BUNDLE"
if [[ -n "$DELTA_META_OUT" ]]; then
  node --import tsx/esm "$REPO_ROOT/scripts/verify-macos-installer-delta.ts" record-candidate-meta \
    --dmg "$DMG_OUTPUT" \
    --app "$APP_BUNDLE" \
    --tauri-bin "$CARGO_TAURI_BIN" \
    --cua-mode "$CUA_MODE" \
    --arch "$ARCH" \
    --mode "$BUILD_MODE" \
    --dmg-generator "$DMG_GENERATOR" \
    --compression "$DMG_COMPRESSION" \
    --out "$DELTA_META_OUT" \
    || fail "Failed to record candidate installer delta metadata"
fi
ok "Done! Distribute: $DMG_OUTPUT"
echo ""
echo "  微信发出后请附带这段话："
echo "  若提示「已损坏」，不是文件坏了。把 app 拖到应用程序，打开终端粘贴："
echo "  xattr -cr /Applications/octopus_DSH.app"
echo "  然后再从启动台打开。也可双击 DMG 里的「安装并打开.command」。"
echo ""
