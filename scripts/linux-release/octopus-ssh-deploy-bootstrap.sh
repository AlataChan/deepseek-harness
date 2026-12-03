#!/bin/sh
# Zero-Node POSIX bootstrapper for restricted SSH deployment (`octopus-ssh-deploy`).
# On a clean Linux host without pre-installed Node, verifies the signed release manifest
# (SHA-256 + Ed25519 via OpenSSL) and tarball SHA-256 BEFORE extracting the bundle's own
# embedded Node 24 runtime and executing `octopus-ssh-deploy.mjs`.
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
[ -f "$PUBKEY_PATH" ] || fail_json "RELEASE_SIGNING_KEY_MISSING" "Release signing public key missing"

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
[ -f "$BUNDLE_PATH" ] || fail_json "BUNDLE_NOT_FOUND" "Release bundle tarball not found"
MANIFEST_PATH="${BUNDLE_PATH}.manifest.json"
SIG_PATH="${BUNDLE_PATH}.manifest.json.sig"
[ -f "$MANIFEST_PATH" ] || fail_json "MANIFEST_NOT_FOUND" "Release manifest not found"
[ -f "$SIG_PATH" ] || fail_json "MANIFEST_SIG_NOT_FOUND" "Release manifest signature not found"

ACTUAL_MANIFEST_SHA=$(sha256sum "$MANIFEST_PATH" | awk '{print $1}')
[ "$ACTUAL_MANIFEST_SHA" = "$MANIFEST_SHA" ] || fail_json "MANIFEST_DIGEST_MISMATCH" "Manifest SHA-256 mismatch"

mkdir -p /opt/octopus
STAGE=$(mktemp -d /opt/octopus/.bootstrap-XXXXXX)
chmod 0700 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT

base64 -d "$SIG_PATH" > "$STAGE/manifest.sig.bin" 2>/dev/null || fail_json "MANIFEST_SIGNATURE_INVALID" "Malformed signature"
openssl pkeyutl -verify -pubin -inkey "$PUBKEY_PATH" -rawin -in "$MANIFEST_PATH" -sigfile "$STAGE/manifest.sig.bin" >/dev/null 2>&1 \
  || fail_json "MANIFEST_SIGNATURE_INVALID" "Ed25519 signature verification failed"

EXPECTED_BUNDLE_SHA=$(sed -n 's/.*"bundleSha256"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{64\}\)".*/\1/p' "$MANIFEST_PATH" | head -n 1)
[ "${#EXPECTED_BUNDLE_SHA}" -eq 64 ] || fail_json "MANIFEST_INVALID" "Missing bundleSha256 in manifest"
ACTUAL_BUNDLE_SHA=$(sha256sum "$BUNDLE_PATH" | awk '{print $1}')
[ "$ACTUAL_BUNDLE_SHA" = "$EXPECTED_BUNDLE_SHA" ] || fail_json "BUNDLE_DIGEST_MISMATCH" "Bundle tarball SHA-256 mismatch"

tar -xzf "$BUNDLE_PATH" -C "$STAGE" release/bin/node release/scripts
[ -x "$STAGE/release/bin/node" ] || fail_json "BUNDLE_INCOMPLETE" "Missing embedded Node binary"
[ -f "$STAGE/release/scripts/octopus-ssh-deploy.mjs" ] || fail_json "BUNDLE_INCOMPLETE" "Missing deploy script"

"$STAGE/release/bin/node" "$STAGE/release/scripts/octopus-ssh-deploy.mjs"
