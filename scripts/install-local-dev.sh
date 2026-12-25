#!/usr/bin/env bash
# Install octopus_DSH locally into /Applications/octopus_DSH.app signed with this Mac's
# persistent "Octopus Local Dev" certificate so macOS TCC permissions survive reinstalls
# while dist/octopus_DSH.dmg remains universally portable (ad-hoc) for sharing with others.
#
# Usage:
#   bash scripts/install-local-dev.sh [--source <path-to-dmg-or-app>] [--no-open]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CERT_NAME="${OCTOPUS_LOCAL_CODESIGN_IDENTITY:-Octopus Local Dev}"
SOURCE_PATH="$REPO_ROOT/dist/octopus_DSH.dmg"
OPEN_AFTER=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source)
      SOURCE_PATH="${2:?Missing --source path}"
      shift 2
      ;;
    --no-open)
      OPEN_AFTER=0
      shift
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script is macOS-only." >&2
  exit 1
fi

if ! /usr/bin/security find-identity -v -p codesigning | grep -Fq "\"$CERT_NAME\""; then
  echo "Local codesign certificate \"$CERT_NAME\" not found in Keychain." >&2
  echo "Run: bash scripts/setup-local-codesign-cert.sh" >&2
  exit 1
fi

if [[ ! -e "$SOURCE_PATH" ]]; then
  echo "Source bundle or DMG not found: $SOURCE_PATH" >&2
  exit 1
fi

TMP_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/octopus-local-install.XXXXXXXX")"
MNT_DIR=""
cleanup() {
  if [[ -n "$MNT_DIR" ]]; then
    /usr/bin/hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_STAGE"
}
trap cleanup EXIT

STAGED_APP="$TMP_STAGE/octopus_DSH.app"
if [[ -d "$SOURCE_PATH" && "$SOURCE_PATH" == *.app ]]; then
  echo "Staging app from $SOURCE_PATH..."
  /usr/bin/ditto "$SOURCE_PATH" "$STAGED_APP"
elif [[ -f "$SOURCE_PATH" && "$SOURCE_PATH" == *.dmg ]]; then
  MNT_DIR="$TMP_STAGE/mnt"
  mkdir -p "$MNT_DIR"
  echo "Mounting $SOURCE_PATH..."
  /usr/bin/hdiutil attach -nobrowse -readonly -mountpoint "$MNT_DIR" "$SOURCE_PATH" >/dev/null
  if [[ ! -d "$MNT_DIR/octopus_DSH.app" ]]; then
    echo "Mounted DMG does not contain octopus_DSH.app: $SOURCE_PATH" >&2
    exit 1
  fi
  echo "Copying octopus_DSH.app into local staging..."
  /usr/bin/ditto "$MNT_DIR/octopus_DSH.app" "$STAGED_APP"
  /usr/bin/hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true
  MNT_DIR=""
else
  echo "Expected a .dmg file or .app directory: $SOURCE_PATH" >&2
  exit 1
fi

/usr/bin/xattr -cr "$STAGED_APP"

echo "Signing staged octopus_DSH.app with local certificate \"$CERT_NAME\"..."
node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --prepare "$STAGED_APP" "$CERT_NAME"
/usr/bin/codesign --force --deep --sign "$CERT_NAME" --timestamp=none "$STAGED_APP"
/usr/bin/codesign --verify --deep --strict "$STAGED_APP"
if [[ "$(uname -m)" == "arm64" && -d "$STAGED_APP/Contents/Helpers" ]]; then
  node --import tsx/esm "$REPO_ROOT/scripts/sign-desktop-macos.ts" --verify-assist "$STAGED_APP" internal
fi

echo "Replacing /Applications/octopus_DSH.app..."
/usr/bin/osascript -e 'tell application id "studio.octopus.dsh" to quit' >/dev/null 2>&1 || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if ! /usr/bin/pgrep -f '/Applications/octopus_DSH\.app/Contents/MacOS/dsh-desktop' >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done
/usr/bin/pkill -f '/Applications/octopus_DSH\.app/Contents/MacOS/dsh-desktop' >/dev/null 2>&1 || true

rm -rf /Applications/octopus_DSH.app
/usr/bin/ditto "$STAGED_APP" /Applications/octopus_DSH.app
/usr/bin/xattr -cr /Applications/octopus_DSH.app
/usr/bin/codesign --verify --deep --strict /Applications/octopus_DSH.app

echo "Installed /Applications/octopus_DSH.app signed with \"$CERT_NAME\" (dist/octopus_DSH.dmg remains portable for sharing)."
if [[ "$OPEN_AFTER" == 1 ]]; then
  /usr/bin/open /Applications/octopus_DSH.app
fi
