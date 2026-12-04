"""Linux model setup exercises without organization credentials or external network calls."""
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

script = Path(__file__).resolve().parents[1] / "src-tauri/src/admin_broker/cloud_model.py"
spec = importlib.util.spec_from_file_location("cloud_model", script)
model = importlib.util.module_from_spec(spec)
spec.loader.exec_module(model)
REQUEST = {"tenantId": "tenant-test", "organizationName": "Example", "serverCertSha256": "a" * 64,
           "model": "test-model", "action": "configure", "key": "example-key-123"}


class CloudModelTest(unittest.TestCase):
    def test_genuine_messages_post_with_verified_tls_and_no_provider_error_body(self):
        calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, self.headers["x-api-key"], body["model"]))
                ok = self.headers["x-api-key"] == REQUEST["key"]
                self.send_response(200 if ok else 401)
                self.end_headers()
                self.wfile.write(json.dumps({"type": "message", "content": [
                    {"type": "text", "text": "OK"}]} if ok else {"error": "secret-error"}).encode())

        original = http.client.HTTPSConnection
        with tempfile.TemporaryDirectory() as td:
            cert, key = [str(Path(td) / name) for name in ("cert.pem", "key.pem")]
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                            "-subj", "/CN=localhost", "-keyout", key, "-out", cert,
                            "-addext", "subjectAltName=DNS:localhost"], check=True, capture_output=True)
            with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                ctx.load_cert_chain(cert, key)
                server.socket = ctx.wrap_socket(server.socket, server_side=True)
                thread = threading.Thread(target=server.serve_forever)
                thread.start()

                def connect(host, timeout):
                    self.assertEqual(host, "api.deepseek.com")
                    return original("localhost", server.server_port, timeout=timeout,
                                    context=ssl.create_default_context(cafile=cert))
                try:
                    with patch.object(model, "HTTPSConnection", connect):
                        model.infer(REQUEST["model"], REQUEST["key"])
                        with self.assertRaisesRegex(model.Refused, "^provider_401$"):
                            model.infer(REQUEST["model"], "invalid-test-key")
                finally:
                    server.shutdown()
                    thread.join()
            self.assertEqual(calls[0], ("/anthropic/v1/messages", REQUEST["key"], REQUEST["model"]))

    def test_rollback_restores_old_key_and_permissions_after_failed_restart(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "model.env"
            before = b"DEEPSEEK_API_KEY=old-example\n"
            after = b"DEEPSEEK_API_KEY=new-example\n"
            model.atomic(path, before)
            calls = []

            def restart(key):
                calls.append(key)
                self.assertEqual(path.read_bytes(), after if key == "new-example" else before)
                if key == "new-example":
                    raise RuntimeError("failed to start")

            with self.assertRaisesRegex(model.Refused, "^restored_previous_configuration$"):
                model.apply_secret(path, after, before, restart, "old-example", "new-example")
            self.assertEqual(calls, ["new-example", "old-example"])
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
            self.assertEqual(list(Path(td).iterdir()), [path])

    def test_invalid_provider_key_never_reaches_files_or_service_restart(self):
        with patch.object(model, "identity"), patch.object(model, "resident", return_value="old-example"), \
                patch.object(model, "infer", side_effect=model.Refused("provider_401")), \
                patch.object(model, "atomic") as writer, patch.object(model, "run") as systemctl:
            with self.assertRaisesRegex(model.Refused, "^provider_401$"):
                model.execute(REQUEST)
            writer.assert_not_called()
            systemctl.assert_not_called()

    def test_test_action_checks_key_in_live_service_without_writes(self):
        with patch.object(model, "identity"), patch.object(model, "resident", return_value="active-key"), \
                patch.object(model, "infer") as invoke, patch.object(model, "atomic") as writer:
            model.execute({**REQUEST, "action": "test"})
            invoke.assert_called_once_with(REQUEST["model"], "active-key")
            writer.assert_not_called()

    def test_wrong_tenant_rejected_before_inference(self):
        metadata = {**REQUEST, "tenantId": "tenant-other", "firstAdminStatus": "claimed"}
        with patch.object(model, "run", return_value=json.dumps(metadata)), patch.object(model, "infer") as inference:
            with self.assertRaisesRegex(model.Refused, "^organization_changed$"):
                model.execute(REQUEST)
            inference.assert_not_called()


if __name__ == "__main__":
    unittest.main()
