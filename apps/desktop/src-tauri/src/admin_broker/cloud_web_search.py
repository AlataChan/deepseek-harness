"""Configure the Linux resident's independent DeepSeek Search API credential via verified SSH."""
from datetime import datetime, timezone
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
PROVIDER_ID = "deepseek-search-api"
SEARCH_API_BASE = "https://api.deepseek.com/v1/tools"
KEY = "DEEPSEEK_WEB_SEARCH_API_KEY"
PROBE_PATH_ENV = "DSH_WEB_SEARCH_PROBE_STATUS_PATH"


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
    require(env.get(b"DEEPSEEK_SEARCH_API_BASE_URL", SEARCH_API_BASE.encode()).rstrip(b"/") == SEARCH_API_BASE.encode(),
            "unsupported_profile")
    standard_profile(Path(home), slug)
    return env.get(KEY.encode(), b"").decode("ascii")


def probe_search(key):
    require(re.fullmatch(r"[A-Za-z0-9._-]{8,512}", key), "missing_or_invalid_key")
    conn = HTTPSConnection("api.deepseek.com", timeout=20)
    try:
        conn.request(
            "POST",
            "/v1/tools/search",
            json.dumps({"query": "octopus health check", "count": 1, "need_content": False}),
            {
                "content-type": "application/json",
                "accept": "application/json",
                "authorization": "Bearer " + key,
            },
        )
        response = conn.getresponse()
        if response.status != 200:
            raise Refused("provider_" + str(response.status))
        payload = json.loads(response.read(65537))
        require(isinstance(payload, dict), "provider_empty_response")
    finally:
        conn.close()


def atomic(path, data, mode=0o600):
    fd, filename = tempfile.mkstemp(dir=path.parent)
    try:
        os.fchmod(fd, mode)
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


def read_probe_status(path):
    if not os.path.lexists(path):
        return None
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 16384:
            return None
        parsed = json.loads(path.read_bytes().decode("utf-8"))
        if not isinstance(parsed, dict):
            return None
        if isinstance(parsed.get("ok"), bool) and isinstance(parsed.get("checkedAt"), str):
            return {
                "ok": parsed["ok"],
                "checkedAt": parsed["checkedAt"],
                "providerId": parsed.get("providerId", PROVIDER_ID),
                "code": str(parsed.get("code", "OK" if parsed["ok"] else "UNKNOWN"))[:64],
            }
    except Exception:
        return None
    return None


def write_probe_status(path, ok, code):
    record = {
        "ok": bool(ok),
        "checkedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "providerId": PROVIDER_ID,
        "code": str(code)[:64],
    }
    atomic(path, (json.dumps(record) + "\n").encode("utf-8"), mode=0o644)
    return record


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
    atomic(path, data, mode=0o600)
    try:
        restart(new_key)
    except Exception:
        try:
            if previous is None:
                path.unlink()
            else:
                atomic(path, previous, mode=0o600)
            restart(old_key)
        except Exception:
            raise Refused("recovery_required") from None
        raise Refused("restored_previous_configuration") from None


def execute(request):
    identity(request)
    old = resident(request)
    action = request["action"]
    require(action in ("status", "test", "configure", "rotate"), "unsupported_action")
    config = Path("/etc/dsh-im")
    probe_file = config / (request["tenantId"] + "-octopus-web-search-probe.json")
    if action == "status":
        return {
            "ok": True,
            "providerId": PROVIDER_ID,
            "credentialPresent": bool(old),
            "tested": False,
            "lastProbe": read_probe_status(probe_file),
        }
    key = old if action == "test" else request["key"]
    try:
        probe_search(key)
    except Refused as err:
        if action == "test" and config.is_dir():
            try:
                trusted(config, True)
                write_probe_status(probe_file, False, str(err))
            except Exception:
                pass
        raise
    if action == "test":
        last_probe = None
        if config.is_dir():
            trusted(config, True)
            last_probe = write_probe_status(probe_file, True, "OK")
        return {
            "ok": True,
            "providerId": PROVIDER_ID,
            "credentialPresent": bool(old),
            "tested": True,
            "lastProbe": last_probe,
        }
    dropdir = Path("/etc/systemd/system/" + UNIT + ".d")
    trusted(config, True)
    trusted(dropdir, True)
    # Dedicated env file and systemd drop-in; stays independent of 80-octopus-model.conf.
    secret = config / (request["tenantId"] + "-octopus-web-search.env")
    dropin = dropdir / "85-octopus-web-search.conf"
    contents = (
        "[Service]\n"
        f"EnvironmentFile=-{secret}\n"
        f"Environment={PROBE_PATH_ENV}={probe_file}\n"
    ).encode("utf-8")
    if os.path.lexists(dropin):
        trusted(dropin)
        require(dropin.read_bytes() == contents, "configuration_conflict")
    else:
        atomic(dropin, contents, mode=0o644)
    previous = None
    if os.path.lexists(secret):
        trusted(secret)
        require(not secret.stat().st_mode & 0o077, "unsafe_configuration")
        previous = secret.read_bytes()
    last_probe = write_probe_status(probe_file, True, "OK")
    run("/usr/bin/systemctl", "daemon-reload")
    wire = (KEY + "=" + key + "\n").encode("utf-8")
    if previous != wire or old != key:
        apply_secret(secret, wire, previous, lambda k: restart_verified(request, k), old, key)
    return {
        "ok": True,
        "providerId": PROVIDER_ID,
        "credentialPresent": True,
        "tested": True,
        "lastProbe": last_probe,
    }


if __name__ == "__main__":
    try:
        req = json.load(sys.stdin)
        with open("/run/octopus-cloud-web-search.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = execute(req)
        print(json.dumps(result))
    except Refused as error:
        print(error)
        sys.exit(1)
    except Exception:
        print("connection_or_service_error")
        sys.exit(1)
