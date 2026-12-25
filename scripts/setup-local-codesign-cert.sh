#!/usr/bin/env bash
# Create and trust a persistent local macOS Code Signing certificate ("Octopus Local Dev")
# in the current user's login keychain so local internal octopus_DSH.dmg rebuilds keep
# macOS TCC permissions (Accessibility, Input Monitoring, Screen Recording, Microphone)
# across reinstalls instead of resetting on every ad-hoc CDHash change.
set -euo pipefail

CERT_NAME="${OCTOPUS_LOCAL_CODESIGN_IDENTITY:-Octopus Local Dev}"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script is macOS-only." >&2
  exit 1
fi

if /usr/bin/security find-identity -v -p codesigning | grep -Fq "\"$CERT_NAME\""; then
  echo "Persistent local codesign certificate \"$CERT_NAME\" is already installed and trusted."
  echo "Use \"bash scripts/install-local-dev.sh\" (~5s local install) or \"bash scripts/build-dmg.sh --local-cert\" while keeping dist/octopus_DSH.dmg portable for distribution."
  exit 0
fi

TMPDIR_CERT="$(mktemp -d)"
chmod 700 "$TMPDIR_CERT"
trap 'rm -rf "$TMPDIR_CERT"' EXIT

CONF="$TMPDIR_CERT/cert.cnf"
KEY_PEM="$TMPDIR_CERT/key.pem"
CERT_PEM="$TMPDIR_CERT/cert.pem"
P12_FILE="$TMPDIR_CERT/cert.p12"
PASS="$(/usr/bin/openssl rand -hex 24)"

cat > "$CONF" <<EOF
[req]
distinguished_name = req_dn
x509_extensions = v3_codesign
prompt = no

[req_dn]
CN = $CERT_NAME

[v3_codesign]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
EOF

echo "Generating 10-year local Code Signing certificate \"$CERT_NAME\"..."
/usr/bin/openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
  -config "$CONF" \
  -keyout "$KEY_PEM" \
  -out "$CERT_PEM" 2>/dev/null

# OpenSSL 3 requires -legacy for macOS Keychain PKCS#12 import; LibreSSL omits -legacy.
if ! /usr/bin/openssl pkcs12 -export -legacy \
  -inkey "$KEY_PEM" -in "$CERT_PEM" -out "$P12_FILE" -passout "pass:$PASS" 2>/dev/null; then
  /usr/bin/openssl pkcs12 -export \
    -inkey "$KEY_PEM" -in "$CERT_PEM" -out "$P12_FILE" -passout "pass:$PASS" 2>/dev/null
fi

echo "Importing \"$CERT_NAME\" into $KEYCHAIN..."
/usr/bin/security import "$P12_FILE" \
  -k "$KEYCHAIN" \
  -P "$PASS" \
  -T /usr/bin/codesign \
  -T /usr/bin/security >/dev/null

echo "Trusting \"$CERT_NAME\" for code signing (macOS may prompt for your password or Touch ID once)..."
/usr/bin/security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$CERT_PEM"

if ! /usr/bin/security find-identity -v -p codesigning | grep -Fq "\"$CERT_NAME\""; then
  echo "Certificate imported, but not yet listed as a valid codesigning identity." >&2
  echo "Open Keychain Access -> login -> \"$CERT_NAME\" -> Trust -> Code Signing -> Always Trust." >&2
  exit 1
fi

echo "Done! \"$CERT_NAME\" is ready. Use \"bash scripts/install-local-dev.sh\" to install locally with persistent TCC permissions while keeping dist/octopus_DSH.dmg portable for distribution."
