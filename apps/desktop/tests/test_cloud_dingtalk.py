"""Desktop-managed DingTalk Linux configuration without real credentials or services."""

from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch


broker_path = Path(__file__).resolve().parents[1] / "src-tauri/src/admin_broker"
broker = types.ModuleType("octopus_cloud_test")
for name in ("cloud_feishu.py", "cloud_dingtalk.py"):
    source = broker_path / name
    exec(compile(source.read_bytes(), str(source), "exec"), broker.__dict__)

REQUEST = {
    "tenantId": "tenant-a",
    "organizationName": "Fixture",
    "serverCertSha256": "a" * 64,
    "action": "configure",
    "clientId": "ding_app",
    "clientSecret": "synthetic-secret",
    "corpId": "ding_company",
    "senderId": "$:sender",
    "conversationId": "cidABC=",
}


class CloudDingTalkTest(unittest.TestCase):
    def test_configure_verifies_stream_and_keeps_feishu_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            feishu = root / "ingress.env"
            feishu.write_bytes(b'FEISHU_APP_ID="cli_synthetic"\n')
            ding = root / "dingtalk.env"
            profile = root / "cordis.patch.yml"
            profile.write_text("cloudDingTalk: enabled\n")
            feishu_live = {"configuredAppId": "cli_synthetic", "listenerState": "active", "websocketState": "connected"}
            with patch.multiple(broker, ETC_ROOT=root, INGRESS_ENV=feishu, SYSTEMD_DIR=root, INGRESS_PROFILE=profile), \
                    patch.object(broker, "trusted"), patch.object(broker, "identity"), \
                    patch.object(broker, "resident_unit_for", return_value="resident.service"), \
                    patch.object(broker, "verify_resident", return_value={b"DSH_IM_ROUTE_IPC_SOCKET": b"/run/dsh-im-routes/a/route.sock"}), \
                    patch.object(broker, "check_dingtalk_credentials") as verify, \
                    patch.object(broker, "systemctl_show", return_value={"ActiveState": "active", "UnitFileState": "enabled"}), \
                    patch.object(broker, "probe_route_ipc", side_effect=[feishu_live, {
                        **feishu_live, "dingTalk": {"clientId": REQUEST["clientId"], "connected": True},
                    }]), patch.object(broker, "run") as run:
                result = broker.execute_dingtalk(REQUEST)
            self.assertEqual(result["listenerState"], "active")
            self.assertEqual(result["senderId"], REQUEST["senderId"])
            self.assertEqual(result["conversationId"], REQUEST["conversationId"])
            self.assertNotIn(REQUEST["clientSecret"], str(result))
            self.assertEqual(ding.stat().st_mode & 0o777, 0o600)
            self.assertEqual(feishu.read_bytes(), b'FEISHU_APP_ID="cli_synthetic"\n')
            verify.assert_called_once_with(REQUEST["clientId"], REQUEST["clientSecret"])
            self.assertFalse(any("resident.service" in call.args for call in run.call_args_list))

    def test_failed_stream_restores_dingtalk_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            feishu = root / "ingress.env"
            feishu.write_bytes(b'FEISHU_APP_ID="cli_synthetic"\n')
            ding = root / "dingtalk.env"
            previous = b'DSH_IM_DINGTALK_CLIENT_ID="previous"\n'
            ding.write_bytes(previous)
            profile = root / "cordis.patch.yml"
            profile.write_text("cloudDingTalk: enabled\n")
            feishu_live = {"configuredAppId": "cli_synthetic", "listenerState": "active", "websocketState": "connected"}
            with patch.multiple(broker, ETC_ROOT=root, INGRESS_ENV=feishu, SYSTEMD_DIR=root, INGRESS_PROFILE=profile), \
                    patch.object(broker, "trusted"), patch.object(broker, "identity"), \
                    patch.object(broker, "resident_unit_for", return_value="resident.service"), \
                    patch.object(broker, "verify_resident", return_value={b"DSH_IM_ROUTE_IPC_SOCKET": b"/run/dsh-im-routes/a/route.sock"}), \
                    patch.object(broker, "check_dingtalk_credentials"), \
                    patch.object(broker, "systemctl_show", return_value={"ActiveState": "active", "UnitFileState": "enabled"}), \
                    patch.object(broker, "probe_route_ipc", return_value=feishu_live), \
                    patch.object(broker, "wait_for_dingtalk_ready", side_effect=broker.Refused("websocket_unavailable")), \
                    patch.object(broker, "run") as run:
                with self.assertRaises(broker.Refused) as failure:
                    broker.execute_dingtalk(REQUEST)
            self.assertEqual(failure.exception.code, "websocket_unavailable")
            self.assertTrue(failure.exception.rolled_back)
            self.assertEqual(ding.read_bytes(), previous)
            self.assertFalse((root / "dsh-im-ingress.service.d/20-octopus-dingtalk.conf").exists())
            self.assertEqual(feishu.read_bytes(), b'FEISHU_APP_ID="cli_synthetic"\n')
            self.assertEqual(sum('restart' in call.args for call in run.call_args_list), 2)
