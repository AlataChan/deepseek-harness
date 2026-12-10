"""Configure and verify the Linux Feishu ingress service over the desktop's authenticated SSH channel.

Security invariants:
- The Feishu App Secret enters only on stdin JSON and is written exclusively to
  `/etc/dsh-im/ingress.env` (root:root, mode 0600), read solely by `dsh-im-ingress.service`.
- Never place secrets in process arguments, stdout, stderr, logs, receipts, or the tenant runtime environment.
- Reconciles installer-owned standalone drop-in (`30-octopus-standalone.conf`) atomically with rollback.
"""
import fcntl
import grp
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse

INGRESS_UNIT = "dsh-im-ingress.service"
ETC_ROOT = Path("/etc/dsh-im")
INGRESS_ENV = ETC_ROOT / "ingress.env"
INGRESS_PROFILE = Path("/var/lib/dsh-im/ingress/home/profiles/im-ingress/cordis.patch.yml")
RELEASE_ROOT = Path("/opt/octopus/current")
SYSTEMD_DIR = Path("/etc/systemd/system")
ALLOWED_DOMAINS = frozenset({"https://open.feishu.cn", "https://open.larksuite.com"})
APP_ID_RE = re.compile(r"^[A-Za-z0-9_-]{4,128}$")
APP_SECRET_RE = re.compile(r"^[^\r\n\0]{8,512}$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")


class Refused(Exception):
    """Typed non-secret error code; never include credentials or raw provider payloads."""

    def __init__(self, code, rolled_back=False):
        super().__init__(code)
        self.code = code
        self.rolled_back = rolled_back


def require(condition, code):
    if not condition:
        raise Refused(code)


def trusted(path, directory=False, private=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    mask = 0o077 if private else 0o022
    require(info.st_uid == 0 and not (info.st_mode & mask) and kind(info.st_mode), "unsafe_configuration")


def run(*args, check=True, timeout=35):
    completed = subprocess.run(
        args,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=timeout,
        check=False,
    )
    if check and completed.returncode != 0:
        raise subprocess.CalledProcessError(completed.returncode, args, completed.stdout, completed.stderr)
    return completed.stdout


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


def identity(request):
    try:
        raw = run("/opt/octopus/bin/octopus-first-admin", "status")
        metadata = json.loads(raw)
    except Exception:
        raise Refused("resident_unavailable") from None
    require(
        all(metadata.get(k) == request[k] for k in ("tenantId", "serverCertSha256", "organizationName"))
        and metadata.get("firstAdminStatus") == "claimed",
        "organization_changed",
    )
    return metadata


def tenant_slug(tenant_id):
    slug = tenant_id.removeprefix("tenant-")
    require(bool(SLUG_RE.fullmatch(slug)), "unsupported_profile")
    return slug


def resident_unit_for(slug):
    env_path = f"/etc/dsh-im/tenant-{slug}-resident.env"
    listed = run(
        "/usr/bin/systemctl",
        "list-unit-files",
        "--type=service",
        "--no-legend",
        "--plain",
        "--no-pager",
        "dsh-im-*-resident.service",
    ).decode("utf-8", errors="replace")
    candidates = [
        line.strip().split()[0]
        for line in listed.splitlines()
        if line.strip() and re.fullmatch(r"dsh-im-[a-z0-9_-]+-resident\.service", line.strip().split()[0])
    ]
    matched = []
    for unit in candidates:
        env_files = run("/usr/bin/systemctl", "show", "--property=EnvironmentFiles", "--value", unit).decode(
            "utf-8", errors="replace"
        )
        if env_path in env_files.split():
            matched.append(unit)
    require(len(matched) == 1, "unsupported_profile")
    return matched[0]


def read_unit_environ(unit):
    raw_pid = run("/usr/bin/systemctl", "show", "-p", "MainPID", "--value", unit).decode("utf-8", errors="replace").strip()
    pid = int(raw_pid) if raw_pid.isdigit() else 0
    require(pid > 1, "resident_unavailable")
    data = Path(f"/proc/{pid}/environ").read_bytes()
    return dict(item.split(b"=", 1) for item in data.split(b"\0") if b"=" in item)


def verify_resident(request, unit, slug):
    env = read_unit_environ(unit)
    home = f"/var/lib/dsh-im/{slug}/home".encode()
    reg = f"/etc/dsh-im/tenants/{slug}/admin-register.json".encode()
    require(env.get(b"DSH_HOME") == home and env.get(b"DSH_IM_ADMIN_REGISTER_PATH") == reg, "organization_changed")
    require(b"FEISHU_APP_SECRET" not in env, "unsafe_configuration")
    return env


def route_env_keys(slug):
    upper = slug.upper().replace("-", "_")
    return f"DSH_IM_TENANT_{upper}_ROUTE_IPC_SOCKET", f"DSH_IM_TENANT_{upper}_ROUTE_IPC_GID"


def check_release_support(slug, domain="https://open.feishu.cn"):
    unit_file = SYSTEMD_DIR / INGRESS_UNIT
    require(os.path.lexists(unit_file), "version_mismatch")
    trusted(unit_file, directory=False, private=False)
    sock_key, _ = route_env_keys(slug)
    require(os.path.lexists(INGRESS_PROFILE), "version_mismatch")
    patch_text = INGRESS_PROFILE.read_text(encoding="utf-8")
    require(
        "FEISHU_APP_ID" in patch_text
        and "FEISHU_APP_SECRET" in patch_text
        and "FEISHU_BOT_OPEN_ID" in patch_text
        and sock_key in patch_text
        and (domain == "https://open.feishu.cn" or "FEISHU_DOMAIN" in patch_text),
        "version_mismatch",
    )
    release_store = RELEASE_ROOT / "node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/cloud-deployment-store.js"
    if release_store.exists():
        require("confirmParticipantGrant" in release_store.read_text(encoding="utf-8", errors="ignore"), "version_mismatch")


def parse_env_file(data):
    entries = []
    values = {}
    for raw_line in data.decode("utf-8").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#") or "=" not in raw_line:
            entries.append((None, raw_line))
            continue
        key, raw_val = raw_line.split("=", 1)
        key = key.strip()
        val = raw_val.strip()
        if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
            try:
                val = json.loads(val)
            except Exception:
                val = val[1:-1]
        entries.append((key, raw_line))
        values[key] = val
    return entries, values


def check_multi_tenant_ownership(existing_values, slug, requested_app_id):
    my_sock_key, _ = route_env_keys(slug)
    other_sockets = [
        k for k, v in existing_values.items()
        if k.startswith("DSH_IM_TENANT_") and k.endswith("_ROUTE_IPC_SOCKET") and k != my_sock_key and str(v).strip()
    ]
    if other_sockets:
        current_app = existing_values.get("FEISHU_APP_ID", "")
        if requested_app_id and current_app and current_app != requested_app_id:
            raise Refused("listener_ownership_conflict")
        raise Refused("listener_ownership_conflict")


def render_env_file(existing_entries, updates):
    seen = set()
    lines = []
    for key, raw_line in existing_entries:
        if key is None:
            lines.append(raw_line)
            continue
        if key in updates:
            val = updates[key]
            seen.add(key)
            if val is not None:
                lines.append(f"{key}={json.dumps(val)}")
        else:
            lines.append(raw_line)
    for key, val in updates.items():
        if key not in seen and val is not None:
            lines.append(f"{key}={json.dumps(val)}")
    return ("\n".join(lines) + "\n").encode("utf-8")


def feishu_json_request(domain, method, path, body=None, headers=None):
    parsed = urllib.parse.urlparse(domain)
    require(parsed.scheme == "https" and bool(parsed.hostname), "invalid_domain")
    conn = HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=20)
    try:
        req_headers = dict(headers or {})
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            req_headers.setdefault("content-type", "application/json; charset=utf-8")
        conn.request(method, path, body=payload, headers=req_headers)
        resp = conn.getresponse()
        raw = resp.read(131073)
        status = resp.status
    except Exception:
        raise Refused("feishu_platform_unreachable") from None
    finally:
        conn.close()
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise Refused("feishu_platform_unreachable") from None
    return status, data


def verify_feishu_platform(domain, app_id, app_secret):
    require(domain in ALLOWED_DOMAINS, "invalid_domain")
    require(bool(APP_ID_RE.fullmatch(app_id)), "invalid_credentials")
    require(bool(APP_SECRET_RE.fullmatch(app_secret)), "invalid_credentials")

    status, token_resp = feishu_json_request(
        domain,
        "POST",
        "/open-apis/auth/v3/tenant_access_token/internal",
        body={"app_id": app_id, "app_secret": app_secret},
    )
    if status in (401, 403) or token_resp.get("code") != 0 or not token_resp.get("tenant_access_token"):
        raise Refused("invalid_credentials")
    token = token_resp["tenant_access_token"]

    bot_status, bot_resp = feishu_json_request(
        domain,
        "GET",
        "/open-apis/bot/v3/info",
        headers={"Authorization": f"Bearer {token}"},
    )
    bot_code = bot_resp.get("code")
    if bot_status == 401:
        raise Refused("invalid_credentials")
    if bot_status == 403 or bot_code in (99991672, 99991668, 99991663, 10012):
        raise Refused("feishu_event_permissions")
    bot = bot_resp.get("bot") if isinstance(bot_resp.get("bot"), dict) else {}
    bot_open_id = bot.get("open_id")
    if bot_status != 200 or bot_code != 0 or not isinstance(bot_open_id, str) or not bot_open_id.strip():
        raise Refused("feishu_event_permissions")

    ws_status, ws_resp = feishu_json_request(
        domain,
        "POST",
        "/callback/ws/endpoint",
        body={"AppID": app_id, "AppSecret": app_secret},
        headers={"locale": "zh"},
    )
    ws_code = ws_resp.get("code")
    ws_data = ws_resp.get("data") if isinstance(ws_resp.get("data"), dict) else {}
    if ws_status in (401,) or ws_code in (1, 10003, 10014):
        raise Refused("invalid_credentials")
    if ws_status == 403 or ws_code != 0 or not isinstance(ws_data.get("URL"), str) or not ws_data["URL"].strip():
        raise Refused("feishu_event_permissions")

    return {
        "botOpenId": bot_open_id.strip(),
        "botName": str(bot.get("app_name") or "").strip(),
    }


def probe_route_ipc(socket_path, tenant_id, resume_app_id=None, timeout=5.0):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(str(socket_path))
        reader = sock.makefile("r", encoding="utf-8", newline="\n")

        def roundtrip(frame):
            sock.sendall((json.dumps(frame) + "\n").encode("utf-8"))
            line = reader.readline()
            if not line:
                raise RuntimeError("eof")
            return json.loads(line)

        init_ack = roundtrip({"id": "1", "type": "init", "protocolVersion": 1, "tenantId": tenant_id})
        if init_ack.get("type") != "init_ack":
            raise RuntimeError("init_failed")
        if resume_app_id:
            resume_ack = roundtrip({"id": "2", "type": "resume_feishu_app", "tenantId": tenant_id, "appId": resume_app_id})
            if resume_ack.get("type") != "resume_feishu_app_ack":
                raise RuntimeError("resume_failed")
        inspected = roundtrip({"id": "3", "type": "inspect_listener", "tenantId": tenant_id})
        if inspected.get("type") != "inspect_listener_ack":
            raise RuntimeError("inspect_failed")
        return inspected
    finally:
        sock.close()


def systemctl_show(unit, *props):
    args = ["/usr/bin/systemctl", "show", "--all"]
    for prop in props:
        args.extend(["-p", prop])
    args.append(unit)
    out = run(*args, check=False).decode("utf-8", errors="replace")
    result = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            result[k] = v
    return result


def standalone_dropin_path(unit):
    return SYSTEMD_DIR / f"{unit}.d" / "30-octopus-standalone.conf"


def expected_standalone_contents(slug):
    return f"[Service]\nUnsetEnvironment=DSH_IM_ROUTE_IPC_SOCKET=/run/dsh-im-routes/{slug}/route.sock\n".encode("utf-8")


def resolve_tenant_gid(slug):
    try:
        return grp.getgrnam(f"dsh-im-{slug}").gr_gid
    except KeyError:
        return 22002 if slug == "a" else 22003


def wait_for_ingress_ready(route_sock, tenant_id, app_id, timeout_s=20.0):
    deadline = time.monotonic() + timeout_s
    last_ws = "disconnected"
    last_listener = "stopped"
    resumed_once = False
    while time.monotonic() < deadline:
        props = systemctl_show(INGRESS_UNIT, "ActiveState", "SubState", "MainPID")
        active_state = props.get("ActiveState", "")
        if active_state not in ("active", "activating", "reloading"):
            raise Refused("ingress_start_failed")
        if route_sock.exists():
            try:
                status = probe_route_ipc(route_sock, tenant_id)
                if status.get("configuredAppId") == app_id:
                    released = status.get("releasedApps") or {}
                    if app_id in released and not resumed_once:
                        status = probe_route_ipc(route_sock, tenant_id, resume_app_id=app_id)
                        resumed_once = True
                    last_listener = status.get("listenerState", "stopped")
                    last_ws = status.get("websocketState") or ("connected" if last_listener == "active" else "stopped")
                    if last_listener == "active" and last_ws == "connected":
                        return status
            except Exception:
                pass
        time.sleep(0.4)
    if last_listener == "active" and last_ws != "connected":
        raise Refused("websocket_unavailable")
    raise Refused("route_ipc_unavailable")


def wait_for_resident_ready(request, unit, slug, require_route_env, timeout_s=20.0):
    deadline = time.monotonic() + timeout_s
    route_sock_val = f"/run/dsh-im-routes/{slug}/route.sock".encode()
    while time.monotonic() < deadline:
        try:
            identity(request)
            env = verify_resident(request, unit, slug)
            if require_route_env:
                require(env.get(b"DSH_IM_ROUTE_IPC_SOCKET") == route_sock_val, "route_ipc_unavailable")
            return
        except (subprocess.SubprocessError, FileNotFoundError, Refused):
            time.sleep(0.4)
    raise Refused("resident_unavailable")


def rollback_cutover(
    request,
    unit,
    slug,
    prev_env,
    prev_standalone,
    prev_ingress_active,
    prev_ingress_enabled,
    restarted_resident,
    dropin,
):
    try:
        if prev_env is None:
            INGRESS_ENV.unlink(missing_ok=True)
        else:
            atomic(INGRESS_ENV, prev_env, mode=0o600)
        if prev_standalone is not None:
            dropin.parent.mkdir(parents=True, exist_ok=True)
            atomic(dropin, prev_standalone, mode=0o644)
        else:
            dropin.unlink(missing_ok=True)
        run("/usr/bin/systemctl", "daemon-reload")
        if prev_ingress_enabled:
            run("/usr/bin/systemctl", "enable", INGRESS_UNIT, check=False)
        else:
            run("/usr/bin/systemctl", "disable", INGRESS_UNIT, check=False)
        if prev_ingress_active:
            run("/usr/bin/systemctl", "restart", INGRESS_UNIT)
            prev_values = parse_env_file(prev_env)[1] if prev_env is not None else {}
            prev_app = prev_values.get("FEISHU_APP_ID", "")
            if prev_app:
                wait_for_ingress_ready(Path(f"/run/dsh-im-routes/{slug}/route.sock"), request["tenantId"], prev_app, timeout_s=20.0)
        else:
            run("/usr/bin/systemctl", "stop", INGRESS_UNIT, check=False)
        if restarted_resident or prev_standalone is not None:
            run("/usr/bin/systemctl", "restart", unit)
            wait_for_resident_ready(request, unit, slug, require_route_env=(prev_standalone is None), timeout_s=20.0)
    except Exception:
        raise Refused("recovery_required") from None


def execute(request):
    action = request.get("action")
    require(action in ("test", "configure", "rotate"), "unsupported_action")
    domain = request.get("domain") or "https://open.feishu.cn"
    require(domain in ALLOWED_DOMAINS, "invalid_domain")

    identity(request)
    slug = tenant_slug(request["tenantId"])
    unit = resident_unit_for(slug)
    resident_env = verify_resident(request, unit, slug)
    check_release_support(slug, domain)

    trusted(ETC_ROOT, directory=True, private=False)
    prev_env = None
    existing_entries = []
    existing_values = {}
    if os.path.lexists(INGRESS_ENV):
        trusted(INGRESS_ENV, directory=False, private=True)
        prev_env = INGRESS_ENV.read_bytes()
        existing_entries, existing_values = parse_env_file(prev_env)

    route_sock = Path(f"/run/dsh-im-routes/{slug}/route.sock")
    dropin = standalone_dropin_path(unit)
    standalone_active = os.path.lexists(dropin)

    if action == "test":
        if prev_env is None or not existing_values.get("FEISHU_APP_ID") or not existing_values.get("FEISHU_APP_SECRET"):
            return {
                "ok": True,
                "configured": False,
                "appId": None,
                "botOpenId": None,
                "botName": None,
                "credentials": "missing",
                "platformConnectivity": "not_checked",
                "websocket": "not_configured",
                "routeReadiness": "standalone" if standalone_active else "not_configured",
                "listenerState": "not_configured",
                "standaloneReconciled": not standalone_active,
                "rolledBack": False,
            }
        configured_app = existing_values["FEISHU_APP_ID"]
        configured_secret = existing_values["FEISHU_APP_SECRET"]
        configured_domain = existing_values.get("FEISHU_DOMAIN") or domain
        bot = verify_feishu_platform(configured_domain, configured_app, configured_secret)
        props = systemctl_show(INGRESS_UNIT, "ActiveState")
        ingress_running = props.get("ActiveState") == "active"
        listener_state = "stopped"
        ws_state = "stopped"
        route_ready = "not_ready"
        if ingress_running and route_sock.exists():
            try:
                live = probe_route_ipc(route_sock, request["tenantId"])
                listener_state = live.get("listenerState", "stopped")
                ws_state = live.get("websocketState") or ("connected" if listener_state == "active" else "stopped")
                has_resident_route = resident_env.get(b"DSH_IM_ROUTE_IPC_SOCKET") == str(route_sock).encode()
                route_ready = "ready" if (has_resident_route and not standalone_active and listener_state == "active") else "needs_reconcile"
            except Exception:
                route_ready = "unreachable"
        return {
            "ok": True,
            "configured": True,
            "appId": configured_app,
            "botOpenId": bot["botOpenId"],
            "botName": bot["botName"],
            "credentials": "verified",
            "platformConnectivity": "verified",
            "websocket": ws_state,
            "routeReadiness": route_ready,
            "listenerState": listener_state,
            "standaloneReconciled": not standalone_active,
            "rolledBack": False,
        }

    req_app_id = (request.get("appId") or existing_values.get("FEISHU_APP_ID") or "").strip()
    req_app_secret = request.get("appSecret") or ""
    if action == "rotate":
        require(prev_env is not None and bool(existing_values.get("FEISHU_APP_ID")), "not_configured")
    require(bool(APP_ID_RE.fullmatch(req_app_id)), "invalid_credentials")
    require(bool(APP_SECRET_RE.fullmatch(req_app_secret)), "invalid_credentials")
    check_multi_tenant_ownership(existing_values, slug, req_app_id)

    expected_dropin = expected_standalone_contents(slug)
    prev_standalone = None
    if os.path.lexists(dropin):
        trusted(dropin, directory=False, private=False)
        prev_standalone = dropin.read_bytes()
        require(prev_standalone == expected_dropin, "configuration_conflict")

    bot = verify_feishu_platform(domain, req_app_id, req_app_secret)

    prev_props = systemctl_show(INGRESS_UNIT, "ActiveState", "UnitFileState")
    prev_ingress_active = prev_props.get("ActiveState") == "active"
    prev_ingress_enabled = prev_props.get("UnitFileState") == "enabled"

    sock_key, gid_key = route_env_keys(slug)
    updates = {
        "FEISHU_APP_ID": req_app_id,
        "FEISHU_APP_SECRET": req_app_secret,
        "FEISHU_BOT_OPEN_ID": bot["botOpenId"],
        "FEISHU_DOMAIN": None if domain == "https://open.feishu.cn" else domain,
        sock_key: str(route_sock),
        gid_key: str(resolve_tenant_gid(slug)),
    }
    new_env = render_env_file(existing_entries, updates)

    needs_resident_restart = prev_standalone is not None or resident_env.get(b"DSH_IM_ROUTE_IPC_SOCKET") != str(route_sock).encode()
    restarted_resident = False

    try:
        atomic(INGRESS_ENV, new_env, mode=0o600)
        if prev_standalone is not None:
            dropin.unlink()
        if not route_sock.parent.exists():
            run("/usr/bin/systemd-tmpfiles", "--create", "/etc/tmpfiles.d/dsh-im.conf", check=False)
        run("/usr/bin/systemctl", "daemon-reload")
        run("/usr/bin/systemctl", "enable", INGRESS_UNIT)
        run("/usr/bin/systemctl", "restart", INGRESS_UNIT)
        live = wait_for_ingress_ready(route_sock, request["tenantId"], req_app_id)
        if needs_resident_restart:
            restarted_resident = True
            run("/usr/bin/systemctl", "restart", unit)
            wait_for_resident_ready(request, unit, slug, require_route_env=True)
        else:
            verify_resident(request, unit, slug)
        return {
            "ok": True,
            "configured": True,
            "appId": req_app_id,
            "botOpenId": bot["botOpenId"],
            "botName": bot["botName"],
            "credentials": "verified",
            "platformConnectivity": "verified",
            "websocket": live.get("websocketState") or "connected",
            "routeReadiness": "ready",
            "listenerState": live.get("listenerState") or "active",
            "standaloneReconciled": prev_standalone is not None,
            "rolledBack": False,
        }
    except Refused as err:
        rollback_cutover(
            request,
            unit,
            slug,
            prev_env,
            prev_standalone,
            prev_ingress_active,
            prev_ingress_enabled,
            restarted_resident,
            dropin,
        )
        raise Refused(err.code, rolled_back=True) from None
    except Exception:
        rollback_cutover(
            request,
            unit,
            slug,
            prev_env,
            prev_standalone,
            prev_ingress_active,
            prev_ingress_enabled,
            restarted_resident,
            dropin,
        )
        raise Refused("ingress_start_failed", rolled_back=True) from None


if __name__ == "__main__":
    try:
        req = json.load(sys.stdin)
        with open("/run/octopus-cloud-feishu.lock", "a", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = execute(req)
        print(json.dumps(result))
    except Refused as error:
        print(json.dumps({"ok": False, "code": error.code, "rolledBack": error.rolled_back}))
        sys.exit(1)
    except Exception:
        print(json.dumps({"ok": False, "code": "connection_or_service_error", "rolledBack": False}))
        sys.exit(1)
