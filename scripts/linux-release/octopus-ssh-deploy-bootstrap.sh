#!/bin/sh
# Zero-Node POSIX bootstrapper for restricted SSH deployment (`octopus-ssh-deploy`).
# Captures externally supplied bundle, manifest, and signature bytes into a private
# root-owned 0700 custody directory BEFORE verification, validates the signed manifest
# (SHA-256 + Ed25519 via OpenSSL against a separately provisioned trusted public key)
# and tarball SHA-256 on those exact captured bytes, and executes ONLY the verified bytes.
set -eu

if [ -x /opt/octopus/current/bin/node ] && [ -f /opt/octopus/current/scripts/octopus-ssh-deploy.mjs ]; then
  exec /opt/octopus/current/bin/node /opt/octopus/current/scripts/octopus-ssh-deploy.mjs "$@"
fi

fail_json() {
  code="$1"
  msg="$2"
  printf '{"ok":false,"code":"%s","message":"%s"}\n' "$code" "$msg" >&2
  exit 1
}

[ -n "${SSH_ORIGINAL_COMMAND:-}" ] || fail_json "INVALID_SSH_COMMAND" "Missing SSH_ORIGINAL_COMMAND"
# shellcheck disable=SC2086
set -- $SSH_ORIGINAL_COMMAND
[ "$#" -eq 6 ] || fail_json "INVALID_SSH_COMMAND" "Invalid octopus-ssh-deploy argument count"
[ "$1" = "octopus-ssh-deploy" ] || fail_json "INVALID_SSH_COMMAND" "Command not permitted"

GRANT_ID="$2"
BUNDLE_B64="$3"
MANIFEST_SHA="$4"
PUBKEY_PATH="${OCTOPUS_RELEASE_SIGNING_PUBKEY:-/etc/dsh-im/release-signing-pub.pem}"

case "$GRANT_ID" in
  ''|*[!A-Za-z0-9._:@/-]*|*..*|-*)
    fail_json "INVALID_ARGUMENT" "Invalid grantId token" ;;
esac
case "$MANIFEST_SHA" in
  *[!0-9a-f]*)
    fail_json "INVALID_ARGUMENT" "Invalid manifest SHA-256" ;;
esac
[ "${#MANIFEST_SHA}" -eq 64 ] || fail_json "INVALID_ARGUMENT" "Manifest SHA-256 must be 64 hex chars"
[ -f "$PUBKEY_PATH" ] && [ ! -L "$PUBKEY_PATH" ] || fail_json "RELEASE_SIGNING_KEY_MISSING" "Release signing public key missing or symlinked"

b64_std=$(printf '%s' "$BUNDLE_B64" | tr '_-' '/+')
rem=$(( ${#b64_std} % 4 ))
if [ "$rem" -eq 2 ]; then
  b64_std="${b64_std}=="
elif [ "$rem" -eq 3 ]; then
  b64_std="${b64_std}="
fi
BUNDLE_SRC=$(printf '%s' "$b64_std" | base64 -d 2>/dev/null || true)
case "$BUNDLE_SRC" in
  file://*) BUNDLE_PATH="${BUNDLE_SRC#file://}" ;;
  *) BUNDLE_PATH="$BUNDLE_SRC" ;;
esac

case "$BUNDLE_PATH" in
  /*\.tar\.gz) ;;
  *) fail_json "INVALID_BUNDLE_SOURCE" "Bundle path must be an absolute .tar.gz path" ;;
esac
case "$BUNDLE_PATH" in
  *..*) fail_json "INVALID_BUNDLE_SOURCE" "Bundle path must not contain traversal" ;;
esac

MANIFEST_PATH="${BUNDLE_PATH}.manifest.json"
SIG_PATH="${BUNDLE_PATH}.manifest.json.sig"
[ ! -L "$BUNDLE_PATH" ] && [ -f "$BUNDLE_PATH" ] || fail_json "BUNDLE_NOT_FOUND" "Release bundle tarball missing or symlinked"
[ ! -L "$MANIFEST_PATH" ] && [ -f "$MANIFEST_PATH" ] || fail_json "MANIFEST_NOT_FOUND" "Release manifest missing or symlinked"
[ ! -L "$SIG_PATH" ] && [ -f "$SIG_PATH" ] || fail_json "MANIFEST_SIG_NOT_FOUND" "Release manifest signature missing or symlinked"

# Capture externally supplied inputs into a private root-owned 0700 custody directory
# BEFORE any digest or signature verification so caller-writable paths cannot race TOCTOU.
mkdir -p /opt/octopus
chmod 0755 /opt/octopus
STAGE=$(mktemp -d /opt/octopus/.bootstrap-XXXXXX)
chmod 0700 "$STAGE"
CUSTODY="$STAGE/custody"
mkdir -p "$CUSTODY"
chmod 0700 "$CUSTODY"
trap 'rm -rf "$STAGE"' EXIT

umask 077
cp -P -- "$MANIFEST_PATH" "$CUSTODY/manifest.json" || fail_json "MANIFEST_CAPTURE_FAILED" "Failed to capture manifest"
cp -P -- "$SIG_PATH" "$CUSTODY/manifest.json.sig" || fail_json "MANIFEST_SIG_CAPTURE_FAILED" "Failed to capture manifest signature"
cp -P -- "$BUNDLE_PATH" "$CUSTODY/bundle.tar.gz" || fail_json "BUNDLE_CAPTURE_FAILED" "Failed to capture release bundle"
[ ! -L "$CUSTODY/manifest.json" ] && [ -f "$CUSTODY/manifest.json" ] || fail_json "MANIFEST_CAPTURE_FAILED" "Captured manifest is not a regular file"
[ ! -L "$CUSTODY/manifest.json.sig" ] && [ -f "$CUSTODY/manifest.json.sig" ] || fail_json "MANIFEST_SIG_CAPTURE_FAILED" "Captured signature is not a regular file"
[ ! -L "$CUSTODY/bundle.tar.gz" ] && [ -f "$CUSTODY/bundle.tar.gz" ] || fail_json "BUNDLE_CAPTURE_FAILED" "Captured bundle is not a regular file"
chmod 0600 "$CUSTODY/manifest.json" "$CUSTODY/manifest.json.sig" "$CUSTODY/bundle.tar.gz"

ACTUAL_MANIFEST_SHA=$(sha256sum "$CUSTODY/manifest.json" | awk '{print $1}')
[ "$ACTUAL_MANIFEST_SHA" = "$MANIFEST_SHA" ] || fail_json "MANIFEST_DIGEST_MISMATCH" "Manifest SHA-256 mismatch"

base64 -d "$CUSTODY/manifest.json.sig" > "$STAGE/manifest.sig.bin" 2>/dev/null || fail_json "MANIFEST_SIGNATURE_INVALID" "Malformed signature"
openssl pkeyutl -verify -pubin -inkey "$PUBKEY_PATH" -rawin -in "$CUSTODY/manifest.json" -sigfile "$STAGE/manifest.sig.bin" >/dev/null 2>&1 \
  || fail_json "MANIFEST_SIGNATURE_INVALID" "Ed25519 signature verification failed"

EXPECTED_BUNDLE_SHA=$(sed -n 's/.*"bundleSha256"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{64\}\)".*/\1/p' "$CUSTODY/manifest.json" | head -n 1)
[ "${#EXPECTED_BUNDLE_SHA}" -eq 64 ] || fail_json "MANIFEST_INVALID" "Missing bundleSha256 in manifest"
ACTUAL_BUNDLE_SHA=$(sha256sum "$CUSTODY/bundle.tar.gz" | awk '{print $1}')
[ "$ACTUAL_BUNDLE_SHA" = "$EXPECTED_BUNDLE_SHA" ] || fail_json "BUNDLE_DIGEST_MISMATCH" "Bundle tarball SHA-256 mismatch"

# Extract and execute ONLY from the exact verified custody bytes.
tar -xzf "$CUSTODY/bundle.tar.gz" -C "$STAGE" release/bin/node release/scripts
[ -x "$STAGE/release/bin/node" ] || fail_json "BUNDLE_INCOMPLETE" "Missing embedded Node binary"
[ -f "$STAGE/release/scripts/octopus-ssh-deploy.mjs" ] || fail_json "BUNDLE_INCOMPLETE" "Missing deploy script"

"$STAGE/release/bin/node" "$STAGE/release/scripts/octopus-ssh-deploy.mjs" \
  --captured-bundle "$CUSTODY/bundle.tar.gz" \
  --captured-manifest "$CUSTODY/manifest.json" \
  --captured-signature "$CUSTODY/manifest.json.sig"
