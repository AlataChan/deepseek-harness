# Invoked by the Desktop broker under sudo -n on the host whose SSH key was pinned.
set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[ "$(id -u)" = 0 ] && [ "$(uname -s)" = Linux ] || exit 2
case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) exit 2 ;; esac
exec 9>/run/octopus-desktop-install.lock
flock -n 9 || { echo 'Another installation is running' >&2; exit 1; }
receipt=/var/lib/octopus-first-install.pending
case "$1" in
  new)
    if [ ! -f "$receipt" ]; then
      for existing in /opt/octopus /etc/dsh-im /usr/local/bin/dsh /var/lib/dsh-im; do
        if [ -e "$existing" ] || [ -L "$existing" ]; then echo 'Existing Octopus installation found; reconnect to inspect it' >&2; exit 1; fi
      done
    fi ;;
  legacy|installed)
    [ -d /opt/octopus/current ] && {
      if [ "$1" = installed ]; then test -x /opt/octopus/bin/octopus-first-admin; else test ! -e /opt/octopus/bin/octopus-first-admin; fi
    } || { echo 'Server state changed; reconnect to inspect it' >&2; exit 1; }
    python3 -I -S - "$5" "$6" <<'PYTHON'
import base64, json, os, stat, sys
org, tenant = (base64.b64decode(v,validate=True).decode() for v in sys.argv[1:])
root = '/etc/dsh-im/tenants'
dirs = [d for d in os.scandir(root) if d.is_dir()]
if len(dirs) != 1 or tenant.removeprefix('tenant-') != dirs[0].name:
    sys.exit('Tenant changed since discovery')
path = os.path.join(dirs[0].path, 'admin-register.json')
for name, directory in [('/etc/dsh-im',True), (root,True), (dirs[0].path,True), (path,False)]:
    st = os.lstat(name)
    if st.st_uid or st.st_mode & 0o022 or not (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode)):
        sys.exit('Insecure tenant register')
with open(path) as file:
    data = json.load(file)
if data['tenantId'] != tenant or data['organizationName'] != org:
    sys.exit('Organization changed since discovery')
PYTHON
    ;;
  *) exit 2 ;;
esac
stage=$(mktemp -d /var/tmp/octopus-desktop.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
printf '%s' "$2" | base64 -d > trust.pem
printf '%s' "$3" | base64 -d > manifest
printf '%s' "$4" | base64 -d > signature
openssl pkeyutl -verify -pubin -inkey trust.pem -rawin -in manifest -sigfile signature >/dev/null
cat > bundle.tgz
python3 - "$arch" <<'PY'
import hashlib, json, os, sys
with open('manifest', encoding='utf-8') as file:
    manifest = json.load(file)
if not (manifest['product'] == 'octopus-cloud-linux' and manifest['arch'] == sys.argv[1]
        and manifest['qaOnly'] is False and manifest['gitDirty'] is False
        and manifest['signerMode'] == 'provisioned-release-key'
        and manifest['bundleBytes'] == os.stat('bundle.tgz').st_size):
    sys.exit('Linux release or architecture mismatch')
digest = hashlib.sha256()
with open('bundle.tgz', 'rb') as file:
    for chunk in iter(lambda: file.read(1024 * 1024), b''):
        digest.update(chunk)
if digest.hexdigest() != manifest['bundleSha256']:
    sys.exit('Linux release checksum mismatch')
PY
if [ "$1" = new ]; then
  manifest_sum=$(sha256sum manifest)
  printf '%s\n%s\n' "${manifest_sum%% *}" "$5" > proposed
  if [ -f "$receipt" ]; then
    cmp -s "$receipt" proposed || { echo 'Resume the interrupted installation with the original signed release and organization' >&2; exit 1; }
  else
    tmp_receipt=$(mktemp /var/lib/.octopus-first-install.XXXXXXXX)
    cat proposed > "$tmp_receipt"
    mv -T "$tmp_receipt" "$receipt"
  fi
fi
tar -xzf bundle.tgz --no-same-owner --same-permissions
org=$(printf '%s' "$5" | base64 -d)
umask 022
if [ "$1" != new ]; then
  release/bin/node release/scripts/octopus-linux-install.mjs --release-dir "$stage/release" --upgrade-existing --move-release-dir
else
  release/bin/node release/scripts/octopus-linux-install.mjs --release-dir "$stage/release" --org-name "$org" --first-admin-member first-admin --admin-tls-host 127.0.0.1 --move-release-dir
  rm -f "$receipt"
fi
