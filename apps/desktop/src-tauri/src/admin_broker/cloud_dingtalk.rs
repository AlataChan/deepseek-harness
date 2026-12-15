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
    allow_group_original_reply: Option<bool>,
    proactive_delivery_enabled: Option<bool>,
    robot_code: Option<String>,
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
    #[serde(default)]
    allow_group_original_reply: bool,
    #[serde(default)]
    proactive_delivery_enabled: bool,
    #[serde(default)]
    robot_code: Option<String>,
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

fn optional_binding_id(input: Option<&str>) -> Result<Option<&str>, String> {
    let Some(raw) = input else {
        return Ok(None);
    };
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if value.len() > 512 || value.chars().any(char::is_control) {
        return Err("invalid_credentials".into());
    }
    Ok(Some(value))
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
            let sender_id = optional_binding_id(args.sender_id.as_deref())?;
            let conversation_id = optional_binding_id(args.conversation_id.as_deref())?;
            if sender_id.is_some() != conversation_id.is_some() {
                return Err("invalid_credentials".into());
            }
            let allow_group = args.allow_group_original_reply.unwrap_or(false);
            let proactive = args.proactive_delivery_enabled.unwrap_or(false);
            let robot_code = optional_binding_id(args.robot_code.as_deref())?;
            request["clientId"] = json!(client_id);
            request["corpId"] = json!(corp_id);
            if let (Some(sender), Some(conv)) = (sender_id, conversation_id) {
                request["senderId"] = json!(sender);
                request["conversationId"] = json!(conv);
            }
            request["allowGroupOriginalReply"] = json!(allow_group);
            request["proactiveDeliveryEnabled"] = json!(proactive);
            if let Some(code) = robot_code {
                request["robotCode"] = json!(code);
            }
            let binding_summary = match (sender_id, conversation_id) {
                (Some(sender), Some(conv)) => format!("私聊 {conv} · 授权发送人 {sender}"),
                _ => "成员验证口令绑定模式".into(),
            };
            AdminConfirmationSpec {
                action: "配置并启用云端钉钉".into(),
                organization_name: service.organization_name.clone(),
                request_id: Some(client_id.into()),
                candidate_revision_id: None,
                manifest_digest: None,
                audience_scope: None,
                audience_summary: format!(
                    "{} · 应用 {} · 组织 {} · {} · 群内回复:{} · 主动投递:{}",
                    target.host,
                    client_id,
                    corp_id,
                    binding_summary,
                    if allow_group { "开启" } else { "关闭" },
                    if proactive { "已认证开启" } else { "关闭" },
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

        let org_mode = json!({
            "connection": { "tenantId": "tenant-a", "endpointUrl": "https://127.0.0.1:8444", "serverCertSha256": "a".repeat(64) },
            "action": "configure",
            "clientId": "dingtalk-org-app",
            "corpId": "dingtalk-org-corp",
            "allowGroupOriginalReply": true,
            "proactiveDeliveryEnabled": false,
            "robotCode": "ding-robot-01"
        });
        let parsed_org: CloudDingTalkArgs = serde_json::from_value(org_mode).unwrap();
        assert!(parsed_org.sender_id.is_none());
        assert!(parsed_org.conversation_id.is_none());
        assert_eq!(parsed_org.allow_group_original_reply, Some(true));
        assert_eq!(parsed_org.proactive_delivery_enabled, Some(false));
        assert_eq!(parsed_org.robot_code.as_deref(), Some("ding-robot-01"));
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
