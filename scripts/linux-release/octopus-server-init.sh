#!/bin/sh
# Executable IT-first zero-Node server provisioning script (`octopus-server-init.sh`).
#
# Run once as root on a clean Linux host (no pre-installed Node required) to:
# 1. Provision the separately distributed trusted Ed25519 release signing public key
#    into `/etc/dsh-im/release-signing-pub.pem` (0644 root:root).
# 2. Install the zero-Node restricted SSH deploy bootstrapper into `/opt/octopus/bin/octopus-ssh-deploy`.
# 3. Capture the staged Linux release bundle (tarball + manifest + signature) into a private
#    0700 root custody directory, verify its Ed25519 signature and SHA-256 digests against the
#    trusted public key, and install the verified files under `/opt/octopus/releases/`.
# 4. Provision the dedicated unprivileged SSH deploy account, narrow sudoers rule, one-time
#    time-bounded grant JSON (`/etc/dsh-im/deploy-grants/<grantId>.json`), and expiring
#    restricted `authorized_keys` forced-command entry.
# 5. Print a JSON handoff summary containing the exact `serverBundlePath`, `grantId`,
#    `manifestSha256`, `sshUser`, and `expiresAt` to enter in the Desktop SSH install wizard.
set -eu

fail_json() {
  code="$1"
  msg="$2"
  printf '{"ok":false,"code":"%s","message":"%s"}\n' "$code" "$msg" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail_json "ROOT_REQUIRED" "octopus-server-init.sh must run as root"

PUBKEY_SRC=""
BOOTSTRAP_SRC=""
BUNDLE_SRC=""
SSH_USER="octopus-deploy"
SSH_PUBKEY_FILE=""
GRANT_ID=""
TENANT_ID="tenant-a"
FIRST_ADMIN_MEMBER="member-admin-1"
FIRST_ADMIN_DISPLAY=""
FIRST_ADMIN_PRINCIPAL=""
AUTHORIZED_PROJECTS="proj-default"
CREDENTIAL_REFS="cred-default"
ADMIN_TLS_HOST="127.0.0.1"
ADMIN_TLS_PORT="8444"
PUBLIC_ENDPOINT_URL=""
EXPIRES_IN_SECONDS="900"
DEADLINE_SECONDS="180"
GRANTS_DIR="/etc/dsh-im/deploy-grants"
TRUSTED_PUBKEY_DST="/etc/dsh-im/release-signing-pub.pem"
RELEASES_DIR="/opt/octopus/releases"
SIMULATE_HANG_SECONDS=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release-signing-pubkey) PUBKEY_SRC="$2"; shift 2 ;;
    --bootstrap-script) BOOTSTRAP_SRC="$2"; shift 2 ;;
    --bundle) BUNDLE_SRC="$2"; shift 2 ;;
    --ssh-user) SSH_USER="$2"; shift 2 ;;
    --ssh-pubkey-file) SSH_PUBKEY_FILE="$2"; shift 2 ;;
    --grant-id) GRANT_ID="$2"; shift 2 ;;
    --tenant) TENANT_ID="$2"; shift 2 ;;
    --first-admin-member) FIRST_ADMIN_MEMBER="$2"; shift 2 ;;
    --first-admin-display-name) FIRST_ADMIN_DISPLAY="$2"; shift 2 ;;
    --first-admin-principal) FIRST_ADMIN_PRINCIPAL="$2"; shift 2 ;;
    --authorized-projects) AUTHORIZED_PROJECTS="$2"; shift 2 ;;
    --credential-refs) CREDENTIAL_REFS="$2"; shift 2 ;;
    --admin-tls-host) ADMIN_TLS_HOST="$2"; shift 2 ;;
    --admin-tls-port) ADMIN_TLS_PORT="$2"; shift 2 ;;
    --public-endpoint-url) PUBLIC_ENDPOINT_URL="$2"; shift 2 ;;
    --expires-in-seconds) EXPIRES_IN_SECONDS="$2"; shift 2 ;;
    --deadline-seconds) DEADLINE_SECONDS="$2"; shift 2 ;;
    --grants-dir) GRANTS_DIR="$2"; shift 2 ;;
    --simulate-hang-seconds) SIMULATE_HANG_SECONDS="$2"; shift 2 ;;
    *) fail_json "INVALID_ARGUMENT" "Unknown flag: $1" ;;
  esac
done

assert_token() {
  val="$1"
  name="$2"
  case "$val" in
    ''|*[!A-Za-z0-9._:@/-]*|*..*|-*)
      fail_json "INVALID_ARGUMENT" "Invalid ${name} token" ;;
  esac
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

json_csv_array() {
  raw="$1"
  out="["
  first=1
  old_ifs="$IFS"
  IFS=','
  for item in $raw; do
    trimmed=$(printf '%s' "$item" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
    [ -n "$trimmed" ] || continue
    esc=$(json_escape "$trimmed")
    if [ "$first" -eq 1 ]; then
      out="${out}\"${esc}\""
      first=0
    else
      out="${out}, \"${esc}\""
    fi
  done
  IFS="$old_ifs"
  printf '%s]' "$out"
}

[ -n "$PUBKEY_SRC" ] || fail_json "INVALID_ARGUMENT" "Missing --release-signing-pubkey"
[ -n "$BOOTSTRAP_SRC" ] || fail_json "INVALID_ARGUMENT" "Missing --bootstrap-script"
[ -n "$BUNDLE_SRC" ] || fail_json "INVALID_ARGUMENT" "Missing --bundle"
[ -n "$SSH_PUBKEY_FILE" ] || fail_json "INVALID_ARGUMENT" "Missing --ssh-pubkey-file"
[ -n "$GRANT_ID" ] || fail_json "INVALID_ARGUMENT" "Missing --grant-id"

assert_token "$SSH_USER" "ssh-user"
assert_token "$GRANT_ID" "grant-id"
assert_token "$TENANT_ID" "tenant"
assert_token "$FIRST_ADMIN_MEMBER" "first-admin-member"
[ -n "$FIRST_ADMIN_DISPLAY" ] || FIRST_ADMIN_DISPLAY="$FIRST_ADMIN_MEMBER"
[ -n "$FIRST_ADMIN_PRINCIPAL" ] || FIRST_ADMIN_PRINCIPAL="${FIRST_ADMIN_MEMBER}@host"
assert_token "$FIRST_ADMIN_PRINCIPAL" "first-admin-principal"
[ -n "$PUBLIC_ENDPOINT_URL" ] || PUBLIC_ENDPOINT_URL="https://${ADMIN_TLS_HOST}:${ADMIN_TLS_PORT}"

case "$TENANT_ID" in
  tenant-*) TENANT_SLUG="${TENANT_ID#tenant-}" ;;
  *) TENANT_SLUG="$TENANT_ID" ;;
esac
case "$TENANT_SLUG" in
  ''|*[!a-z0-9_-]*) fail_json "INVALID_TENANT_ID" "Invalid tenant slug" ;;
esac

case "$ADMIN_TLS_PORT" in
  ''|*[!0-9]*) fail_json "INVALID_ARGUMENT" "Invalid --admin-tls-port" ;;
esac
case "$EXPIRES_IN_SECONDS" in
  ''|-|*[!0-9-]*) fail_json "INVALID_ARGUMENT" "Invalid --expires-in-seconds" ;;
esac
case "$DEADLINE_SECONDS" in
  ''|*[!0-9]*) fail_json "INVALID_ARGUMENT" "Invalid --deadline-seconds" ;;
esac

[ ! -L "$PUBKEY_SRC" ] && [ -f "$PUBKEY_SRC" ] || fail_json "RELEASE_SIGNING_KEY_MISSING" "Trusted public key missing or symlinked"
[ ! -L "$BOOTSTRAP_SRC" ] && [ -f "$BOOTSTRAP_SRC" ] || fail_json "BOOTSTRAP_MISSING" "Bootstrap script missing or symlinked"
[ ! -L "$SSH_PUBKEY_FILE" ] && [ -f "$SSH_PUBKEY_FILE" ] || fail_json "SSH_PUBKEY_MISSING" "SSH public key file missing or symlinked"

MANIFEST_SRC="${BUNDLE_SRC}.manifest.json"
SIG_SRC="${BUNDLE_SRC}.manifest.json.sig"
[ ! -L "$BUNDLE_SRC" ] && [ -f "$BUNDLE_SRC" ] || fail_json "BUNDLE_NOT_FOUND" "Release tarball missing or symlinked"
[ ! -L "$MANIFEST_SRC" ] && [ -f "$MANIFEST_SRC" ] || fail_json "MANIFEST_NOT_FOUND" "Release manifest missing or symlinked"
[ ! -L "$SIG_SRC" ] && [ -f "$SIG_SRC" ] || fail_json "MANIFEST_SIG_NOT_FOUND" "Release manifest signature missing or symlinked"

# 1. Provision directories, trusted public key, and zero-Node bootstrapper.
mkdir -p /etc/dsh-im "$GRANTS_DIR" /opt/octopus/bin "$RELEASES_DIR"
chmod 0755 /etc/dsh-im /opt/octopus /opt/octopus/bin "$RELEASES_DIR"
chmod 0700 "$GRANTS_DIR"

install -m 0644 -o root -g root "$PUBKEY_SRC" "$TRUSTED_PUBKEY_DST"
install -m 0755 -o root -g root "$BOOTSTRAP_SRC" /opt/octopus/bin/octopus-ssh-deploy

# 2. Capture external bundle artifacts into a private 0700 custody directory BEFORE verification.
STAGE=$(mktemp -d /opt/octopus/.server-init-XXXXXX)
chmod 0700 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
umask 077
cp -P -- "$MANIFEST_SRC" "$STAGE/manifest.json"
cp -P -- "$SIG_SRC" "$STAGE/manifest.json.sig"
cp -P -- "$BUNDLE_SRC" "$STAGE/bundle.tar.gz"
chmod 0600 "$STAGE/manifest.json" "$STAGE/manifest.json.sig" "$STAGE/bundle.tar.gz"

MANIFEST_SHA=$(sha256sum "$STAGE/manifest.json" | awk '{print $1}')
base64 -d "$STAGE/manifest.json.sig" > "$STAGE/manifest.sig.bin" 2>/dev/null \
  || fail_json "MANIFEST_SIGNATURE_INVALID" "Malformed base64 manifest signature"
openssl pkeyutl -verify -pubin -inkey "$TRUSTED_PUBKEY_DST" -rawin \
  -in "$STAGE/manifest.json" -sigfile "$STAGE/manifest.sig.bin" >/dev/null 2>&1 \
  || fail_json "MANIFEST_SIGNATURE_INVALID" "Release manifest failed Ed25519 verification against trusted public key"

EXPECTED_BUNDLE_SHA=$(sed -n 's/.*"bundleSha256"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{64\}\)".*/\1/p' "$STAGE/manifest.json" | head -n 1)
[ "${#EXPECTED_BUNDLE_SHA}" -eq 64 ] || fail_json "MANIFEST_INVALID" "Missing bundleSha256 in release manifest"
ACTUAL_BUNDLE_SHA=$(sha256sum "$STAGE/bundle.tar.gz" | awk '{print $1}')
[ "$ACTUAL_BUNDLE_SHA" = "$EXPECTED_BUNDLE_SHA" ] \
  || fail_json "BUNDLE_DIGEST_MISMATCH" "Release tarball SHA-256 does not match signed manifest"

# 3. Install verified bundle files into root-owned /opt/octopus/releases/.
BUNDLE_NAME=$(basename "$BUNDLE_SRC")
SERVER_BUNDLE_PATH="${RELEASES_DIR}/${BUNDLE_NAME}"
install -m 0644 -o root -g root "$STAGE/bundle.tar.gz" "$SERVER_BUNDLE_PATH"
install -m 0644 -o root -g root "$STAGE/manifest.json" "${SERVER_BUNDLE_PATH}.manifest.json"
install -m 0644 -o root -g root "$STAGE/manifest.json.sig" "${SERVER_BUNDLE_PATH}.manifest.json.sig"

# 4. Provision unprivileged deploy account, sudoers rule, and expiring forced-command key.
if ! id -u "$SSH_USER" >/dev/null 2>&1; then
  useradd -m -s /bin/sh "$SSH_USER"
fi
if [ -x /usr/sbin/usermod ]; then
  usermod -p '*' "$SSH_USER" >/dev/null 2>&1 || true
fi
SSH_HOME=$(getent passwd "$SSH_USER" | cut -d: -f6)
[ -n "$SSH_HOME" ] || fail_json "SSH_USER_HOME_MISSING" "Could not resolve home directory for deploy user"

SUDOERS_TMP="$STAGE/sudoers"
cat > "$SUDOERS_TMP" <<EOF
Defaults:${SSH_USER} env_keep += "SSH_ORIGINAL_COMMAND"
${SSH_USER} ALL=(root) NOPASSWD: /opt/octopus/bin/octopus-ssh-deploy
EOF
if command -v visudo >/dev/null 2>&1; then
  visudo -cf "$SUDOERS_TMP" >/dev/null 2>&1 || fail_json "SUDOERS_INVALID" "Generated sudoers rule failed visudo check"
fi
mkdir -p /etc/sudoers.d
install -m 0440 -o root -g root "$SUDOERS_TMP" "/etc/sudoers.d/octopus-deploy-${SSH_USER}"

NOW_EPOCH=$(date +%s)
EXP_EPOCH=$(( NOW_EPOCH + EXPIRES_IN_SECONDS ))
ISSUED_AT=$(date -u -d "@${NOW_EPOCH}" +%Y-%m-%dT%H:%M:%S.000Z)
EXPIRES_AT=$(date -u -d "@${EXP_EPOCH}" +%Y-%m-%dT%H:%M:%S.000Z)
OPENSSH_EXPIRY=$(date -d "@${EXP_EPOCH}" +%Y%m%d%H%M%S)

PROJECTS_JSON=$(json_csv_array "$AUTHORIZED_PROJECTS")
CREDS_JSON=$(json_csv_array "$CREDENTIAL_REFS")
HANG_LINE=""
if [ -n "$SIMULATE_HANG_SECONDS" ]; then
  HANG_LINE="  \"simulateHangSeconds\": ${SIMULATE_HANG_SECONDS},"
fi

GRANT_PATH="${GRANTS_DIR}/${GRANT_ID}.json"
GRANT_TMP="${GRANT_PATH}.tmp.$$"
cat > "$GRANT_TMP" <<EOF
{
  "schemaVersion": 1,
  "grantId": "$(json_escape "$GRANT_ID")",
  "tenantId": "$(json_escape "$TENANT_ID")",
  "tenantSlug": "$(json_escape "$TENANT_SLUG")",
  "manifestSha256": "${MANIFEST_SHA}",
  "firstAdminMemberId": "$(json_escape "$FIRST_ADMIN_MEMBER")",
  "firstAdminDisplayName": "$(json_escape "$FIRST_ADMIN_DISPLAY")",
  "firstAdminPrincipal": "$(json_escape "$FIRST_ADMIN_PRINCIPAL")",
  "authorizedProjects": ${PROJECTS_JSON},
  "credentialRefs": ${CREDS_JSON},
  "adminTlsHost": "$(json_escape "$ADMIN_TLS_HOST")",
  "adminTlsPort": ${ADMIN_TLS_PORT},
  "publicEndpointUrl": "$(json_escape "$PUBLIC_ENDPOINT_URL")",
  "releaseSigningPubKeyPath": "$(json_escape "$TRUSTED_PUBKEY_DST")",
${HANG_LINE}
  "deadlineSeconds": ${DEADLINE_SECONDS},
  "issuedAt": "${ISSUED_AT}",
  "expiresAt": "${EXPIRES_AT}",
  "issuedBy": "octopus-server-init"
}
EOF
chmod 0600 "$GRANT_TMP"
mv "$GRANT_TMP" "$GRANT_PATH"

SSH_PUBKEY_LINE=$(tr -d '\r\n' < "$SSH_PUBKEY_FILE")
[ -n "$SSH_PUBKEY_LINE" ] || fail_json "SSH_PUBKEY_INVALID" "SSH public key file is empty"
mkdir -p "${SSH_HOME}/.ssh"
AUTH_KEYS="${SSH_HOME}/.ssh/authorized_keys"
printf 'restrict,expiry-time="%s",command="/usr/bin/sudo -n /opt/octopus/bin/octopus-ssh-deploy" %s\n' \
  "$OPENSSH_EXPIRY" "$SSH_PUBKEY_LINE" >> "$AUTH_KEYS"
SSH_UID=$(id -u "$SSH_USER")
SSH_GID=$(id -g "$SSH_USER")
chown -R "${SSH_UID}:${SSH_GID}" "${SSH_HOME}/.ssh"
chmod 0700 "${SSH_HOME}/.ssh"
chmod 0600 "$AUTH_KEYS"

printf '{"ok":true,"action":"octopus-server-init","sshUser":"%s","grantId":"%s","grantPath":"%s","serverBundlePath":"%s","manifestSha256":"%s","bundleSha256":"%s","firstAdminMemberId":"%s","expiresAt":"%s","releaseSigningPubKeyPath":"%s","forcedCommand":"/usr/bin/sudo -n /opt/octopus/bin/octopus-ssh-deploy"}\n' \
  "$(json_escape "$SSH_USER")" \
  "$(json_escape "$GRANT_ID")" \
  "$(json_escape "$GRANT_PATH")" \
  "$(json_escape "$SERVER_BUNDLE_PATH")" \
  "$MANIFEST_SHA" \
  "$ACTUAL_BUNDLE_SHA" \
  "$(json_escape "$FIRST_ADMIN_MEMBER")" \
  "$EXPIRES_AT" \
  "$(json_escape "$TRUSTED_PUBKEY_DST")"
