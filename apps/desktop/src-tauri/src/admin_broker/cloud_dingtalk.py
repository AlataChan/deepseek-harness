"""Configure the Linux DingTalk Stream on the same ingress process as Feishu.

The native broker loads cloud_feishu.py into the shared execution scope for
root-owned file validation, verified tenant identity, and route IPC primitives.
"""

DINGTALK_REQUIRED_FIELDS = {
    "clientId": "DSH_IM_DINGTALK_CLIENT_ID",
    "clientSecret": "DSH_IM_DINGTALK_CLIENT_SECRET",
    "corpId": "DSH_IM_DINGTALK_CORP_ID",
}
DINGTALK_OPTIONAL_FIELDS = {
    "senderId": "DSH_IM_DINGTALK_SENDER_ID",
    "conversationId": "DSH_IM_DINGTALK_CONVERSATION_ID",
    "robotCode": "DSH_IM_DINGTALK_ROBOT_CODE",
}
DINGTALK_FIELDS = {**DINGTALK_REQUIRED_FIELDS, **DINGTALK_OPTIONAL_FIELDS}
DINGTALK_DROPIN = b"[Service]\nEnvironmentFile=-/etc/dsh-im/dingtalk.env\n"


def check_dingtalk_credentials(client_id, client_secret):
    conn = HTTPSConnection("api.dingtalk.com", timeout=15)
    try:
        payload = json.dumps({"appKey": client_id, "appSecret": client_secret}).encode("utf-8")
        conn.request("POST", "/v1.0/oauth2/accessToken", body=payload,
                     headers={"Content-Type": "application/json; charset=utf-8"})
        response = conn.getresponse()
        if response.status >= 500:
            raise Refused("dingtalk_platform_unreachable")
        require(response.status == 200, "invalid_credentials")
        token = json.loads(response.read(32769))
        require(isinstance(token, dict) and bool(token.get("accessToken")), "invalid_credentials")
    except Refused:
        raise
    except Exception:
        raise Refused("dingtalk_platform_unreachable") from None
    finally:
        conn.close()


def ding_request_values(request):
    values = {}
    for field, env in DINGTALK_REQUIRED_FIELDS.items():
        value = request.get(field)
        require(isinstance(value, str) and re.fullmatch(r"[!-~]{1,512}", value) is not None,
                "invalid_credentials")
        values[env] = value
    for field, env in DINGTALK_OPTIONAL_FIELDS.items():
        value = request.get(field)
        if value is not None and value != "":
            require(isinstance(value, str) and re.fullmatch(r"[!-~]{1,512}", value) is not None,
                    "invalid_credentials")
            values[env] = value
    has_sender = "DSH_IM_DINGTALK_SENDER_ID" in values
    has_conv = "DSH_IM_DINGTALK_CONVERSATION_ID" in values
    require(has_sender == has_conv, "invalid_credentials")
    if request.get("allowGroupOriginalReply") is True:
        values["DSH_IM_DINGTALK_ALLOW_GROUP_CHAT"] = "true"
    if request.get("proactiveDeliveryEnabled") is True:
        values["DSH_IM_DINGTALK_PROACTIVE_ENABLED"] = "true"
    values["DSH_IM_DINGTALK_TARGET_TENANT_ID"] = request["tenantId"]
    return values


def ding_listener_connected(route, client_id):
    status = route.get("dingTalk") or {}
    return status.get("clientId") == client_id and status.get("connected") is True


def ding_receipt(values, connected=False):
    configured = bool(values)
    return {
        "ok": True,
        "configured": configured,
        **{field: values.get(env) for field, env in DINGTALK_FIELDS.items() if field != "clientSecret"},
        "allowGroupOriginalReply": values.get("DSH_IM_DINGTALK_ALLOW_GROUP_CHAT") == "true",
        "proactiveDeliveryEnabled": values.get("DSH_IM_DINGTALK_PROACTIVE_ENABLED") == "true",
        "credentials": "verified" if configured else "missing",
        "listenerState": "active" if connected else ("stopped" if configured else "not_configured"),
        "rolledBack": False,
    }


def wait_for_dingtalk_ready(route_socket, tenant_id, client_id, previous_feishu, timeout_s=23):
    deadline = time.monotonic() + timeout_s
    saw_route = False
    while time.monotonic() < deadline:
        state = systemctl_show(INGRESS_UNIT, "ActiveState").get("ActiveState")
        require(state in ("active", "activating", "reloading"), "ingress_start_failed")
        try:
            live = probe_route_ipc(route_socket, tenant_id)
        except (OSError, RuntimeError, ValueError):
            time.sleep(0.4)
            continue
        saw_route = True
        feishu_restored = previous_feishu.get("listenerState") != "active" or (
            live.get("configuredAppId") == previous_feishu.get("configuredAppId")
            and live.get("websocketState") == "connected"
        )
        if ding_listener_connected(live, client_id) and feishu_restored:
            return
        time.sleep(0.4)
    raise Refused("websocket_unavailable" if saw_route else "route_ipc_unavailable")


def execute_dingtalk(request):
    action = request.get("action")
    require(action in ("test", "configure"), "unsupported_action")
    identity(request)
    tenant_id = request["tenantId"]
    slug = tenant_slug(tenant_id)
    resident = resident_unit_for(slug)
    resident_env = verify_resident(request, resident, slug)
    route_socket = Path(f"/run/dsh-im-routes/{slug}/route.sock")
    ding_env = ETC_ROOT / "dingtalk.env"
    unit_dir = SYSTEMD_DIR / f"{INGRESS_UNIT}.d"
    dropin = unit_dir / "20-octopus-dingtalk.conf"
    trusted(ETC_ROOT, directory=True)
    previous_env = None
    previous_values = {}
    if os.path.lexists(ding_env):
        trusted(ding_env, private=True)
        previous_env = ding_env.read_bytes()
        _, previous_values = parse_env_file(previous_env)
        require(previous_values.get("DSH_IM_DINGTALK_TARGET_TENANT_ID", tenant_id) == tenant_id,
                "configuration_conflict")
    if action == "test":
        if not previous_values:
            return ding_receipt({})
        require(all(previous_values.get(k) for k in DINGTALK_REQUIRED_FIELDS.values()), "invalid_credentials")
        client_id = previous_values[DINGTALK_FIELDS["clientId"]]
        check_dingtalk_credentials(client_id, previous_values[DINGTALK_FIELDS["clientSecret"]])
        try:
            connected = ding_listener_connected(probe_route_ipc(route_socket, tenant_id), client_id)
        except (OSError, RuntimeError, ValueError):
            connected = False
        return ding_receipt(previous_values, connected)

    require(INGRESS_PROFILE.is_file() and "cloudDingTalk:" in INGRESS_PROFILE.read_text("utf-8"), "version_mismatch")
    require(resident_env.get(b"DSH_IM_ROUTE_IPC_SOCKET") == str(route_socket).encode(), "route_ipc_unavailable")
    unit = SYSTEMD_DIR / INGRESS_UNIT
    trusted(unit)
    if os.path.lexists(unit_dir):
        trusted(unit_dir, directory=True)
    previous_dropin = None
    if os.path.lexists(dropin):
        trusted(dropin)
        previous_dropin = dropin.read_bytes()
        require(previous_dropin == DINGTALK_DROPIN, "configuration_conflict")
    values = ding_request_values(request)
    client_id = values[DINGTALK_FIELDS["clientId"]]
    check_dingtalk_credentials(client_id, values[DINGTALK_FIELDS["clientSecret"]])
    old_unit = systemctl_show(INGRESS_UNIT, "ActiveState", "UnitFileState")
    was_active = old_unit.get("ActiveState") == "active"
    try:
        previous_feishu = probe_route_ipc(route_socket, tenant_id) if was_active else {}
    except (OSError, RuntimeError, ValueError):
        raise Refused("route_ipc_unavailable") from None
    try:
        unit_dir.mkdir(mode=0o755, exist_ok=True)
        atomic(ding_env, render_env_file([], values), mode=0o600)
        atomic(dropin, DINGTALK_DROPIN, mode=0o644)
        run("/usr/bin/systemctl", "daemon-reload")
        run("/usr/bin/systemctl", "restart", INGRESS_UNIT)
        wait_for_dingtalk_ready(route_socket, tenant_id, client_id, previous_feishu)
        run("/usr/bin/systemctl", "enable", INGRESS_UNIT)
        return ding_receipt(values, True)
    except Exception as error:
        try:
            for path, content, mode in ((ding_env, previous_env, 0o600), (dropin, previous_dropin, 0o644)):
                if content is None:
                    path.unlink(missing_ok=True)
                else:
                    atomic(path, content, mode=mode)
            run("/usr/bin/systemctl", "daemon-reload")
            run("/usr/bin/systemctl", "restart" if was_active else "stop", INGRESS_UNIT)
            if old_unit.get("UnitFileState") == "disabled":
                run("/usr/bin/systemctl", "disable", INGRESS_UNIT)
        except Exception:
            raise Refused("recovery_required") from None
        code = error.code if isinstance(error, Refused) else "ingress_start_failed"
        raise Refused(code, rolled_back=True) from None


if __name__ == "__main__":
    try:
        req = json.load(sys.stdin)
        with open("/run/octopus-cloud-feishu.lock", "a", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = execute_dingtalk(req)
        print(json.dumps(result))
    except Refused as error:
        print(json.dumps({"ok": False, "code": error.code, "rolledBack": error.rolled_back}))
        sys.exit(1)
    except Exception:
        print(json.dumps({"ok": False, "code": "connection_or_service_error", "rolledBack": False}))
        sys.exit(1)
