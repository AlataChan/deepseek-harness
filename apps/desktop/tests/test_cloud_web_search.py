"""Linux web search credential configurator exercises without production credentials or external network calls."""
import http.client
import http.server
import importlib.util
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / "src-tauri/src/admin_broker/cloud_web_search.py"
spec = importlib.util.spec_from_file_location("cloud_web_search", script)
search_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(search_mod)

REQUEST = {
    "tenantId": "tenant-test",
    "organizationName": "Example",
    "serverCertSha256": "a" * 64,
    "action": "configure",
    "key": "search-example-key-123",
}


class CloudWebSearchTest(unittest.TestCase):
    def test_genuine_search_probe_uses_bearer_auth_and_need_content_false_without_leaking_body(self):
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, self.headers["authorization"], body))
                ok = self.headers["authorization"] == "Bearer " + REQUEST["key"]
                self.send_response(200 if ok else 401)
                self.end_headers()
                self.wfile.write(
                    json.dumps({"results": []} if ok else {"error": "secret-provider-error"}).encode()
                )

        original = http.client.HTTPSConnection
        with tempfile.TemporaryDirectory() as td:
            cert, key = [str(Path(td) / name) for name in ("cert.pem", "key.pem")]
            subprocess.run(
                [
                    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-keyout", key, "-out", cert,
                    "-addext", "subjectAltName=DNS:localhost",
                ],
                check=True,
                capture_output=True,
            )
            with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                ctx.load_cert_chain(cert, key)
                server.socket = ctx.wrap_socket(server.socket, server_side=True)
                thread = threading.Thread(target=server.serve_forever)
                thread.start()

                def connect(host, timeout):
                    self.assertEqual(host, "api.deepseek.com")
                    return original(
                        "localhost",
                        server.server_port,
                        timeout=timeout,
                        context=ssl.create_default_context(cafile=cert),
                    )

                try:
                    with patch.object(search_mod, "HTTPSConnection", connect):
                        search_mod.probe_search(REQUEST["key"])
                        with self.assertRaisesRegex(search_mod.Refused, "^provider_401$"):
                            search_mod.probe_search("invalid-search-key")
                finally:
                    server.shutdown()
                    thread.join()

            self.assertEqual(calls[0][0], "/v1/tools/search")
            self.assertEqual(calls[0][1], "Bearer " + REQUEST["key"])
            self.assertEqual(calls[0][2]["need_content"], False)
            self.assertEqual(calls[0][2]["count"], 1)
            self.assertNotIn("ori_question", calls[0][2])

    def test_status_reports_credential_presence_and_last_probe_separately_without_network(self):
        with tempfile.TemporaryDirectory() as td:
            probe_path = Path(td) / "tenant-test-octopus-web-search-probe.json"
            search_mod.write_probe_status(probe_path, False, "provider_401")
            with patch.object(search_mod, "identity"), \
                    patch.object(search_mod, "resident", return_value="active-search-key"), \
                    patch.object(search_mod, "probe_search") as probe_fn, \
                    patch.object(search_mod, "Path", side_effect=lambda p: Path(td) if p == "/etc/dsh-im" else Path(p)):
                result = search_mod.execute({**REQUEST, "action": "status"})
            probe_fn.assert_not_called()
            self.assertTrue(result["credentialPresent"])
            self.assertEqual(result["tested"], False)
            self.assertEqual(result["lastProbe"]["ok"], False)
            self.assertEqual(result["lastProbe"]["code"], "provider_401")
            self.assertNotIn("active-search-key", json.dumps(result))

    def test_rollback_restores_previous_search_key_and_0600_mode_on_failed_restart(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "tenant-test-octopus-web-search.env"
            before = b"DEEPSEEK_WEB_SEARCH_API_KEY=old-search-key\n"
            after = b"DEEPSEEK_WEB_SEARCH_API_KEY=new-search-key\n"
            search_mod.atomic(path, before, mode=0o600)
            calls = []

            def restart(key):
                calls.append(key)
                self.assertEqual(path.read_bytes(), after if key == "new-search-key" else before)
                if key == "new-search-key":
                    raise RuntimeError("failed to start")

            with self.assertRaisesRegex(search_mod.Refused, "^restored_previous_configuration$"):
                search_mod.apply_secret(path, after, before, restart, "old-search-key", "new-search-key")
            self.assertEqual(calls, ["new-search-key", "old-search-key"])
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_invalid_search_key_never_touches_files_or_restarts_resident(self):
        with patch.object(search_mod, "identity"), \
                patch.object(search_mod, "resident", return_value="old-key"), \
                patch.object(search_mod, "probe_search", side_effect=search_mod.Refused("provider_401")), \
                patch.object(search_mod, "atomic") as writer, \
                patch.object(search_mod, "run") as systemctl:
            with self.assertRaisesRegex(search_mod.Refused, "^provider_401$"):
                search_mod.execute({**REQUEST, "action": "rotate"})
            writer.assert_not_called()
            systemctl.assert_not_called()

    def test_wrong_tenant_rejected_before_probe(self):
        metadata = {**REQUEST, "tenantId": "tenant-other", "firstAdminStatus": "claimed"}
        with patch.object(search_mod, "run", return_value=json.dumps(metadata)), \
                patch.object(search_mod, "probe_search") as probe:
            with self.assertRaisesRegex(search_mod.Refused, "^organization_changed$"):
                search_mod.execute(REQUEST)
            probe.assert_not_called()


if __name__ == "__main__":
    unittest.main()
