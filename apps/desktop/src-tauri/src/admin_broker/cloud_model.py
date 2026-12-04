"""Configure the shipped Linux resident via the desktop's authenticated SSH channel."""
import fcntl
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time

UNIT = "dsh-im-a-resident.service"
OFFICIAL = "https://api.deepseek.com/anthropic"
KEY = "DEEPSEEK_API_KEY"


class Refused(Exception):
    """User-facing error code; never include a key or provider response."""


def require(condition, code):
    if not condition:
        raise Refused(code)


def trusted(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(info.st_uid == 0 and not info.st_mode & 0o022 and kind(info.st_mode),
            "unsafe_configuration")


def run(*args):
    completed = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                               timeout=35, check=True)
    return completed.stdout


def identity(request):
    metadata = json.loads(run("/opt/octopus/bin/octopus-first-admin", "status"))
    require(all(metadata.get(k) == request[k] for k in
                ("tenantId", "serverCertSha256", "organizationName")) and
            metadata.get("firstAdminStatus") == "claimed", "organization_changed")


def profile_file(path):
    # The resident owns its profile. Read only bounded, regular files without following links.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size < 1_048_576, "unsupported_profile")
        data = stream.read(1_048_576)
        require(len(data) < 1_048_576, "unsupported_profile")
        return data


def standard_profile(home, slug):
    source = Path("/opt/octopus/current/examples/profiles/tenant-a-resident")
    installed = home / "profiles/tenant-a-resident"
    # Custom profile patches and credentials can take precedence over the service environment.
    overrides = [home / ".credentials.yaml", home / "settings.yaml", home / ".env",
                 home.parent / "workspace/.env", Path(f"/etc/dsh-im/tenant-{slug}-resident.patch.yml")]
    require(not any(os.path.lexists(p) for p in overrides), "unsupported_profile")
    require(profile_file(installed / "package.json") == profile_file(source / "package.json") and
            profile_file(installed / "cordis.patch.yml") ==
            profile_file(source / "cordis.patch.yml").replace(b"/var/lib/dsh-im/a",
                                                            os.fsencode(home.parent)),
            "unsupported_profile")


def resident(request):
    slug = request["tenantId"].removeprefix("tenant-")
    require(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,47}", slug), "unsupported_profile")
    pid = int(run("/usr/bin/systemctl", "show", "-p", "MainPID", "--value", UNIT))
    require(pid > 1, "resident_unavailable")
    data = Path(f"/proc/{pid}/environ").read_bytes()
    env = dict(v.split(b"=", 1) for v in data.split(b"\0") if b"=" in v)
    home = f"/var/lib/dsh-im/{slug}/home"
    require(env.get(b"DSH_HOME") == home.encode() and
            env.get(b"DSH_IM_ADMIN_REGISTER_PATH") ==
            f"/etc/dsh-im/tenants/{slug}/admin-register.json".encode(), "organization_changed")
    require(env.get(b"DEEPSEEK_BASE_URL", OFFICIAL.encode()).rstrip(b"/") == OFFICIAL.encode(), "unsupported_profile")
    standard_profile(Path(home), slug)
    return env.get(KEY.encode(), b"").decode("ascii")


def infer(model, key):
    require(re.fullmatch(r"[A-Za-z0-9._-]{8,512}", key), "missing_or_invalid_key")
    conn = HTTPSConnection("api.deepseek.com", timeout=20)
    try:
        conn.request("POST", "/anthropic/v1/messages",
                     json.dumps({"model": model, "messages": [{"role": "user", "content": "Reply OK."}],
                                 "max_tokens": 16, "thinking": {"type": "disabled"}}),
                     {"content-type": "application/json", "x-api-key": key,
                      "anthropic-version": "2023-06-01"})
        response = conn.getresponse()
        if response.status != 200:
            raise Refused("provider_" + str(response.status))
        message = json.loads(response.read(65537))
        require(message.get("type") == "message" and
                any(b.get("type") == "text" and b.get("text", "").strip()
                    for b in message.get("content", [])), "provider_empty_response")
    finally:
        conn.close()


def atomic(path, data):
    fd, filename = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(filename, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(filename).unlink(missing_ok=True)


def restart_verified(request, key):
    run("/usr/bin/systemctl", "restart", UNIT)
    for _ in range(25):
        try:
            identity(request)
            require(resident(request) == key, "credential_not_effective")
            return
        except (subprocess.SubprocessError, FileNotFoundError, Refused):
            time.sleep(0.4)
    raise Refused("resident_unavailable")


def apply_secret(path, data, previous, restart, old_key, new_key):
    atomic(path, data)
    try:
        restart(new_key)
    except Exception:
        try:
            if previous is None:
                path.unlink()
            else:
                atomic(path, previous)
            restart(old_key)
        except Exception:
            raise Refused("recovery_required") from None
        raise Refused("restored_previous_configuration") from None


def execute(request):
    identity(request)
    old = resident(request)
    model = request["model"]
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", model), "unsupported_model")
    action = request["action"]
    require(action in ("test", "configure"), "unsupported_action")
    key = old if action == "test" else request["key"]
    infer(model, key)
    if action == "test":
        return
    config = Path("/etc/dsh-im")
    dropdir = Path("/etc/systemd/system/" + UNIT + ".d")
    trusted(config, True)
    trusted(dropdir, True)
    # Keep credentials separate from the installer-owned environment, which upgrades regenerate.
    secret = config / (request["tenantId"] + "-octopus-model.env")
    dropin = dropdir / "80-octopus-model.conf"
    contents = f"[Service]\nEnvironmentFile=-{secret}\n".encode()
    if os.path.lexists(dropin):
        trusted(dropin)
        require(dropin.read_bytes() == contents, "configuration_conflict")
    else:
        atomic(dropin, contents)
    previous = None
    if os.path.lexists(secret):
        trusted(secret)
        require(not secret.stat().st_mode & 0o077, "unsafe_configuration")
        previous = secret.read_bytes()
    run("/usr/bin/systemctl", "daemon-reload")
    wire = (KEY + "=" + key + "\n").encode()
    if previous != wire or old != key:
        apply_secret(secret, wire, previous, lambda k: restart_verified(request, k), old, key)


if __name__ == "__main__":
    try:
        req = json.load(sys.stdin)
        with open("/run/octopus-cloud-model.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            execute(req)
        print("ok")
    except Refused as error:
        print(error)
        sys.exit(1)
    except Exception:
        print("connection_or_service_error")
        sys.exit(1)
