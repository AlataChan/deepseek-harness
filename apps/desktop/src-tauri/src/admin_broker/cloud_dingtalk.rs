//! Native administrator actions for a Linux DingTalk Stream private-chat binding.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudDingTalkArgs {
    connection: SavedLinuxArgs,
    action: DingTalkAction,
    client_id: Option<String>,
    corp_id: Option<String>,
    sender_id: Option<String>,
    conversation_id: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum DingTalkAction {
    Test,
    Configure,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ListenerState {
    Active,
    Stopped,
    NotConfigured,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum CredentialsState {
    Verified,
    Missing,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DingTalkReceipt {
    ok: bool,
    configured: bool,
    client_id: Option<String>,
    corp_id: Option<String>,
    sender_id: Option<String>,
    conversation_id: Option<String>,
    credentials: CredentialsState,
    listener_state: ListenerState,
    rolled_back: bool,
}

fn binding_id(input: Option<&str>) -> Result<&str, String> {
    let value = input.unwrap_or_default().trim();
    if value.is_empty() || value.len() > 512 || value.chars().any(char::is_control) {
        return Err("invalid_credentials".into());
    }
    Ok(value)
}

fn map_dingtalk_error(code: &str, rolled_back: bool) -> String {
    let code = match code {
        "configuration_conflict"
        | "organization_changed"
        | "unsupported_profile"
        | "unsupported_action"
        | "unsafe_configuration"
        | "invalid_credentials"
        | "dingtalk_platform_unreachable"
        | "listener_ownership_conflict"
        | "version_mismatch"
        | "ingress_start_failed"
        | "websocket_unavailable"
        | "route_ipc_unavailable"
        | "resident_unavailable"
        | "recovery_required" => code,
        _ => "connection_or_service_error",
    };
    if rolled_back {
        format!("restored_previous_configuration:{code}")
    } else {
        code.to_owned()
    }
}

impl AdminBroker {
    /// Administer the DingTalk binding using the saved Linux administrator connection.
    /// macOS collects the AppSecret, which travels only on authenticated SSH stdin.
    pub fn cloud_dingtalk(&self, args: CloudDingTalkArgs) -> Result<Value, String> {
        self.require_isolated()?;
        let _guard = locked(&self.bootstrap.enrollment_lock)?;
        let (_, record, target) = self.saved_linux_record(&args.connection)?;
        let service = target
            .service
            .as_ref()
            .ok_or("SAVED_ADMIN_DEVICE_NOT_FOUND")?;
        self.verify_cloud_ingress_admin(&record, service)?;

        let writes_settings = args.action == DingTalkAction::Configure;
        let mut request = json!({
            "tenantId": service.tenant_id,
            "organizationName": service.organization_name,
            "serverCertSha256": service.server_cert_sha256,
            "action": args.action,
        });
        let spec = if writes_settings {
            let client_id = binding_id(args.client_id.as_deref())?;
            let corp_id = binding_id(args.corp_id.as_deref())?;
            let sender_id = binding_id(args.sender_id.as_deref())?;
            let conversation_id = binding_id(args.conversation_id.as_deref())?;
            request["clientId"] = json!(client_id);
            request["corpId"] = json!(corp_id);
            request["senderId"] = json!(sender_id);
            request["conversationId"] = json!(conversation_id);
            AdminConfirmationSpec {
                action: "配置并启用云端钉钉".into(),
                organization_name: service.organization_name.clone(),
                request_id: Some(client_id.into()),
                candidate_revision_id: None,
                manifest_digest: None,
                audience_scope: None,
                audience_summary: format!(
                    "{} · 应用 {} · 组织 {} · 私聊 {} · 授权发送人 {}",
                    target.host, client_id, corp_id, conversation_id, sender_id,
                ),
            }
        } else {
            AdminConfirmationSpec {
                action: "测试云端钉钉连接".into(),
                organization_name: service.organization_name.clone(),
                request_id: None,
                candidate_revision_id: None,
                manifest_digest: None,
                audience_scope: None,
                audience_summary: target.host.clone(),
            }
        };
        if !self.confirmation.confirm(&spec)? {
            return Err("ADMIN_CONFIRMATION_CANCELLED".into());
        }
        if writes_settings {
            let client_id = request["clientId"].as_str().ok_or("invalid_credentials")?;
            request["clientSecret"] = json!(prompt_cloud_ingress_secret(
                &service.organization_name,
                client_id,
                true,
            )?);
        }
        self.verify_cloud_ingress_admin(&record, service)?;

        let common =
            base64::engine::general_purpose::STANDARD.encode(include_bytes!("cloud_feishu.py"));
        let helper =
            base64::engine::general_purpose::STANDARD.encode(include_bytes!("cloud_dingtalk.py"));
        let command = format!(
            "exec /usr/bin/sudo -n -- /usr/bin/python3 -I -S -c 'import base64;scope={{\"__name__\":\"octopus_cloud_common\"}};exec(compile(base64.b64decode(\"{common}\"),\"<octopus-cloud-common>\",\"exec\"),scope);scope[\"__name__\"]=\"__main__\";exec(compile(base64.b64decode(\"{helper}\"),\"<octopus-dingtalk>\",\"exec\"),scope)'"
        );
        let result = self.run_cloud_ingress_helper(
            &target,
            command,
            request,
            writes_settings,
            map_dingtalk_error,
        )?;
        let receipt = serde_json::from_value::<DingTalkReceipt>(result).map_err(|_| {
            if writes_settings {
                "uncertain_apply"
            } else {
                "connection_or_service_error"
            }
        })?;
        serde_json::to_value(receipt).map_err(|_| "connection_or_service_error".into())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn refuses_renderer_secret_and_protects_private_chat_binding() {
        let request = json!({
            "connection": { "tenantId": "tenant-a", "endpointUrl": "https://127.0.0.1:8444", "serverCertSha256": "a".repeat(64) },
            "action": "configure",
            "clientId": "dingtalk-app",
            "corpId": "dingtalk-corp",
            "senderId": "$:sender",
            "conversationId": "cid+abc/=="
        });
        let args: CloudDingTalkArgs = serde_json::from_value(request.clone()).unwrap();
        assert_eq!(binding_id(args.sender_id.as_deref()).unwrap(), "$:sender");
        assert_eq!(
            binding_id(args.conversation_id.as_deref()).unwrap(),
            "cid+abc/=="
        );
        assert!(binding_id(Some("cid\nother")).is_err());

        for field in ["clientSecret", "command", "sshUser"] {
            let mut invalid = request.clone();
            invalid[field] = json!("forbidden");
            assert!(serde_json::from_value::<CloudDingTalkArgs>(invalid).is_err());
        }
        let mut receipt = json!({
            "ok": true, "configured": false, "clientId": null, "corpId": null, "senderId": null,
            "conversationId": null, "credentials": "missing", "listenerState": "not_configured", "rolledBack": false,
        });
        assert!(serde_json::from_value::<DingTalkReceipt>(receipt.clone()).is_ok());
        receipt["clientSecret"] = json!("forbidden");
        assert!(serde_json::from_value::<DingTalkReceipt>(receipt).is_err());
    }

    #[test]
    fn unauthorized_cloud_dingtalk_request_stops_before_native_confirmation() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let args: CloudDingTalkArgs = serde_json::from_value(json!({
            "connection": { "tenantId": "tenant-a", "endpointUrl": "https://127.0.0.1:8444", "serverCertSha256": "a".repeat(64) },
            "action": "test",
        })).unwrap();
        assert!(broker.cloud_dingtalk(args).is_err());
        assert_eq!(
            map_dingtalk_error("arbitrary reply", true),
            "restored_previous_configuration:connection_or_service_error"
        );
    }
}
