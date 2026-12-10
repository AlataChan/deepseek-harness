"""Linux cloud Feishu configurator unit tests using synthetic HTTPS and route IPC fixtures."""
import http.client
import http.server
import importlib.util
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / "src-tauri/src/admin_broker/cloud_feishu.py"
spec = importlib.util.spec_from_file_location("cloud_feishu", script)
feishu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(feishu)

BASE_REQUEST = {
    "tenantId": "tenant-a",
    "organizationName": "Example Org",
    "serverCertSha256": "a" * 64,
    "action": "configure",
    "appId": "cli_test_app_001",
    "appSecret": "sec_synthetic_feishu_value_999",
    "domain": "https://open.feishu.cn",
}


class CloudFeishuTest(unittest.TestCase):
    def test_verify_feishu_platform_resolves_bot_identity_and_redacts_secrets(self):
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append(("POST", self.path))
                if self.path == "/open-apis/auth/v3/tenant_access_token/internal":
                    ok = body.get("app_id") == "cli_test_app_001" and body.get("app_secret") == BASE_REQUEST["appSecret"]
                    self.send_response(200 if ok else 401)
                    self.end_headers()
                    payload = {"code": 0, "tenant_access_token": "t-synth-token"} if ok else {"code": 10014, "msg": "bad secret"}
                    self.wfile.write(json.dumps(payload).encode())
                    return
                if self.path == "/callback/ws/endpoint":
                    ok = body.get("AppID") == "cli_test_app_001" and body.get("AppSecret") == BASE_REQUEST["appSecret"]
                    self.send_response(200)
                    self.end_headers()
                    payload = {"code": 0, "data": {"URL": "wss://feishu.invalid/ws"}} if ok else {"code": 1000040343, "msg": "no event perm"}
                    self.wfile.write(json.dumps(payload).encode())
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self):
                calls.append(("GET", self.path))
                if self.path == "/open-apis/bot/v3/info":
                    ok = self.headers.get("Authorization") == "Bearer t-synth-token"
                    self.send_response(200 if ok else 401)
                    self.end_headers()
                    payload = {"code": 0, "bot": {"open_id": "ou_bot_synthetic_1", "app_name": "Octopus Pilot Bot", "activate_status": 2}}
                    self.wfile.write(json.dumps(payload).encode())
                    return
                self.send_response(404)
                self.end_headers()

        original = http.client.HTTPSConnection
        with tempfile.TemporaryDirectory() as td:
            cert, key = [str(Path(td) / name) for name in ("cert.pem", "key.pem")]
            subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                 "-subj", "/CN=localhost", "-keyout", key, "-out", cert,
                 "-addext", "subjectAltName=DNS:localhost"],
                check=True, capture_output=True,
            )
            with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                ctx.load_cert_chain(cert, key)
                server.socket = ctx.wrap_socket(server.socket, server_side=True)
                thread = threading.Thread(target=server.serve_forever)
                thread.start()

                def connect(host, port=443, timeout=20):
                    self.assertEqual(host, "open.feishu.cn")
                    return original("localhost", server.server_port, timeout=timeout,
                                    context=ssl.create_default_context(cafile=cert))
                try:
                    with patch.object(feishu, "HTTPSConnection", connect):
                        bot = feishu.verify_feishu_platform("https://open.feishu.cn", "cli_test_app_001", BASE_REQUEST["appSecret"])
                        self.assertEqual(bot, {"botOpenId": "ou_bot_synthetic_1", "botName": "Octopus Pilot Bot"})
                        with self.assertRaises(feishu.Refused) as invalid:
                            feishu.verify_feishu_platform("https://open.feishu.cn", "cli_test_app_001", "wrong-secret-000")
                        self.assertEqual(invalid.exception.code, "invalid_credentials")
                        self.assertNotIn("wrong-secret-000", str(invalid.exception))
                finally:
                    server.shutdown()
                    thread.join()
        self.assertEqual(calls[:3], [
            ("POST", "/open-apis/auth/v3/tenant_access_token/internal"),
            ("GET", "/open-apis/bot/v3/info"),
            ("POST", "/callback/ws/endpoint"),
        ])

    def test_event_permission_error_is_classified_without_writes(self):
        def fake_req(domain, method, path, body=None, headers=None):
            if path.endswith("tenant_access_token/internal"):
                return 200, {"code": 0, "tenant_access_token": "tok"}
            if path.endswith("bot/v3/info"):
                return 200, {"code": 99991672, "msg": "Access denied"}
            return 200, {"code": 0}

        with patch.object(feishu, "feishu_json_request", fake_req):
            with self.assertRaises(feishu.Refused) as err:
                feishu.verify_feishu_platform("https://open.feishu.cn", "cli_test_app_001", BASE_REQUEST["appSecret"])
            self.assertEqual(err.exception.code, "feishu_event_permissions")

    def test_standalone_activation_writes_0600_env_reconciles_dropin_and_preserves_tenant_isolation(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            etc = root / "etc"
            systemd = root / "systemd"
            dropin_dir = systemd / "dsh-im-a-resident.service.d"
            dropin_dir.mkdir(parents=True)
            etc.mkdir(parents=True)
            dropin = dropin_dir / "30-octopus-standalone.conf"
            standalone_bytes = feishu.expected_standalone_contents("a")
            dropin.write_bytes(standalone_bytes)
            ingress_env = etc / "ingress.env"

            calls = []
            def fake_run(*args, check=True, timeout=35):
                calls.append(args)
                return b""

            with patch.object(feishu, "ETC_ROOT", etc), \
                 patch.object(feishu, "INGRESS_ENV", ingress_env), \
                 patch.object(feishu, "SYSTEMD_DIR", systemd), \
                 patch.object(feishu, "trusted"), \
                 patch.object(feishu, "identity"), \
                 patch.object(feishu, "resident_unit_for", return_value="dsh-im-a-resident.service"), \
                 patch.object(feishu, "verify_resident", return_value={b"DSH_HOME": b"/var/lib/dsh-im/a/home"}), \
                 patch.object(feishu, "check_release_support"), \
                 patch.object(feishu, "verify_feishu_platform", return_value={"botOpenId": "ou_bot_1", "botName": "Bot"}), \
                 patch.object(feishu, "systemctl_show", return_value={"ActiveState": "inactive", "UnitFileState": "disabled"}), \
                 patch.object(feishu, "wait_for_ingress_ready", return_value={"listenerState": "active", "websocketState": "connected"}), \
                 patch.object(feishu, "wait_for_resident_ready") as wait_res, \
                 patch.object(feishu, "run", side_effect=fake_run):
                result = feishu.execute(BASE_REQUEST)

            self.assertTrue(result["ok"])
            self.assertTrue(result["configured"])
            self.assertTrue(result["standaloneReconciled"])
            self.assertFalse(result["rolledBack"])
            self.assertEqual(result["botOpenId"], "ou_bot_1")
            self.assertEqual(result["websocket"], "connected")
            self.assertEqual(result["routeReadiness"], "ready")
            self.assertNotIn(BASE_REQUEST["appSecret"], json.dumps(result))
            self.assertFalse(dropin.exists())
            self.assertTrue(ingress_env.exists())
            self.assertEqual(os.stat(ingress_env).st_mode & 0o777, 0o600)
            env_text = ingress_env.read_text(encoding="utf-8")
            self.assertIn('FEISHU_APP_ID="cli_test_app_001"', env_text)
            self.assertIn('FEISHU_BOT_OPEN_ID="ou_bot_1"', env_text)
            self.assertIn('DSH_IM_TENANT_A_ROUTE_IPC_SOCKET="/run/dsh-im-routes/a/route.sock"', env_text)
            wait_res.assert_called_once()

    def test_failed_cutover_rolls_back_standalone_state_cleanly(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            etc = root / "etc"
            systemd = root / "systemd"
            dropin_dir = systemd / "dsh-im-a-resident.service.d"
            dropin_dir.mkdir(parents=True)
            etc.mkdir(parents=True)
            dropin = dropin_dir / "30-octopus-standalone.conf"
            standalone_bytes = feishu.expected_standalone_contents("a")
            dropin.write_bytes(standalone_bytes)
            ingress_env = etc / "ingress.env"

            with patch.object(feishu, "ETC_ROOT", etc), \
                 patch.object(feishu, "INGRESS_ENV", ingress_env), \
                 patch.object(feishu, "SYSTEMD_DIR", systemd), \
                 patch.object(feishu, "trusted"), \
                 patch.object(feishu, "identity"), \
                 patch.object(feishu, "resident_unit_for", return_value="dsh-im-a-resident.service"), \
                 patch.object(feishu, "verify_resident", return_value={b"DSH_HOME": b"/var/lib/dsh-im/a/home"}), \
                 patch.object(feishu, "check_release_support"), \
                 patch.object(feishu, "verify_feishu_platform", return_value={"botOpenId": "ou_bot_1", "botName": "Bot"}), \
                 patch.object(feishu, "systemctl_show", return_value={"ActiveState": "inactive", "UnitFileState": "disabled"}), \
                 patch.object(feishu, "wait_for_ingress_ready", side_effect=feishu.Refused("websocket_unavailable")), \
                 patch.object(feishu, "wait_for_resident_ready") as wait_res, \
                 patch.object(feishu, "run", return_value=b""):
                with self.assertRaises(feishu.Refused) as err:
                    feishu.execute(BASE_REQUEST)

            self.assertEqual(err.exception.code, "websocket_unavailable")
            self.assertTrue(err.exception.rolled_back)
            self.assertFalse(ingress_env.exists())
            self.assertTrue(dropin.exists())
            self.assertEqual(dropin.read_bytes(), standalone_bytes)
            wait_res.assert_called_once()

    def test_failed_rotation_restores_previous_working_ingress_env(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            etc = root / "etc"
            systemd = root / "systemd"
            (systemd / "dsh-im-a-resident.service.d").mkdir(parents=True)
            etc.mkdir(parents=True)
            ingress_env = etc / "ingress.env"
            old_env = b'FEISHU_APP_ID="cli_test_app_001"\nFEISHU_APP_SECRET="old_secret_12345"\nDSH_IM_OPERATOR_BINDINGS="[]"\n'
            ingress_env.write_bytes(old_env)
            os.chmod(ingress_env, 0o600)

            wait_calls = []
            def fake_wait(route_sock, tenant_id, app_id, timeout_s=20.0):
                wait_calls.append(app_id)
                if len(wait_calls) == 1:
                    raise feishu.Refused("ingress_start_failed")
                return {"listenerState": "active", "websocketState": "connected"}

            with patch.object(feishu, "ETC_ROOT", etc), \
                 patch.object(feishu, "INGRESS_ENV", ingress_env), \
                 patch.object(feishu, "SYSTEMD_DIR", systemd), \
                 patch.object(feishu, "trusted"), \
                 patch.object(feishu, "identity"), \
                 patch.object(feishu, "resident_unit_for", return_value="dsh-im-a-resident.service"), \
                 patch.object(feishu, "verify_resident", return_value={b"DSH_IM_ROUTE_IPC_SOCKET": b"/run/dsh-im-routes/a/route.sock"}), \
                 patch.object(feishu, "check_release_support"), \
                 patch.object(feishu, "verify_feishu_platform", return_value={"botOpenId": "ou_bot_1", "botName": "Bot"}), \
                 patch.object(feishu, "systemctl_show", return_value={"ActiveState": "active", "UnitFileState": "enabled"}), \
                 patch.object(feishu, "wait_for_ingress_ready", side_effect=fake_wait), \
                 patch.object(feishu, "run", return_value=b""):
                with self.assertRaises(feishu.Refused) as err:
                    feishu.execute({**BASE_REQUEST, "action": "rotate", "appSecret": "new_secret_987654"})

            self.assertEqual(err.exception.code, "ingress_start_failed")
            self.assertTrue(err.exception.rolled_back)
            self.assertEqual(ingress_env.read_bytes(), old_env)
            self.assertEqual(os.stat(ingress_env).st_mode & 0o777, 0o600)

    def test_listener_ownership_conflict_refuses_mutating_other_tenant_ingress(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            etc = root / "etc"
            systemd = root / "systemd"
            (systemd / "dsh-im-a-resident.service.d").mkdir(parents=True)
            etc.mkdir(parents=True)
            ingress_env = etc / "ingress.env"
            other_env = b'FEISHU_APP_ID="cli_other_tenant"\nFEISHU_APP_SECRET="other_secret_1234"\nDSH_IM_TENANT_B_ROUTE_IPC_SOCKET="/run/dsh-im-routes/b/route.sock"\n'
            ingress_env.write_bytes(other_env)
            os.chmod(ingress_env, 0o600)

            with patch.object(feishu, "ETC_ROOT", etc), \
                 patch.object(feishu, "INGRESS_ENV", ingress_env), \
                 patch.object(feishu, "SYSTEMD_DIR", systemd), \
                 patch.object(feishu, "trusted"), \
                 patch.object(feishu, "identity"), \
                 patch.object(feishu, "resident_unit_for", return_value="dsh-im-a-resident.service"), \
                 patch.object(feishu, "verify_resident", return_value={b"DSH_HOME": b"/var/lib/dsh-im/a/home"}), \
                 patch.object(feishu, "check_release_support"), \
                 patch.object(feishu, "verify_feishu_platform") as verify_fn:
                with self.assertRaises(feishu.Refused) as err:
                    feishu.execute(BASE_REQUEST)
                self.assertEqual(err.exception.code, "listener_ownership_conflict")
                verify_fn.assert_not_called()
            self.assertEqual(ingress_env.read_bytes(), other_env)

    def test_probe_route_ipc_speaks_ndjson_protocol_and_resumes_released_app(self):
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "route.sock"
            received = []

            def server_thread(srv):
                conn, _ = srv.accept()
                with conn:
                    reader = conn.makefile("r", encoding="utf-8")
                    for line in reader:
                        msg = json.loads(line)
                        received.append(msg["type"])
                        if msg["type"] == "init":
                            reply = {"id": msg["id"], "type": "init_ack", "protocolVersion": 1, "tenantId": "tenant-a"}
                        elif msg["type"] == "resume_feishu_app":
                            reply = {"id": msg["id"], "type": "resume_feishu_app_ack", "resumed": True}
                        else:
                            reply = {
                                "id": msg["id"],
                                "type": "inspect_listener_ack",
                                "configuredAppId": "cli_test_app_001",
                                "botOpenId": "ou_bot_1",
                                "listenerState": "active",
                                "websocketState": "connected",
                                "activeIngressEnabled": True,
                                "activeGroupRouteChatId": None,
                                "releasedApps": {},
                            }
                        conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))

            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(sock_path))
            srv.listen(1)
            t = threading.Thread(target=server_thread, args=(srv,))
            t.start()
            try:
                status = feishu.probe_route_ipc(sock_path, "tenant-a", resume_app_id="cli_test_app_001")
                self.assertEqual(status["websocketState"], "connected")
                self.assertEqual(status["botOpenId"], "ou_bot_1")
            finally:
                t.join(timeout=5)
                srv.close()
            self.assertEqual(received, ["init", "resume_feishu_app", "inspect_listener"])


if __name__ == "__main__":
    unittest.main()
