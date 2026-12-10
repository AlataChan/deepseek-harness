//! Native administrator actions for configuring, rotating, and testing cloud Feishu ingress on Linux.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudFeishuArgs {
    connection: SavedLinuxArgs,
    action: FeishuAction,
    #[serde(default)]
    app_id: Option<String>,
    #[serde(default)]
    domain: Option<String>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum FeishuAction {
    Test,
    Configure,
    Rotate,
}

#[cfg(target_os = "macos")]
fn prompt_feishu_secret(org: &str, app_id: &str) -> Result<String, String> {
    use std::ffi::{CStr, CString};
    extern "C" {
        fn dsh_choose_cloud_feishu_secret(
            org: *const libc::c_char,
            app_id: *const libc::c_char,
        ) -> *mut libc::c_char;
    }
    let name = CString::new(org).map_err(|_| "Invalid organization")?;
    let app = CString::new(app_id).map_err(|_| "Invalid Feishu App ID")?;
    unsafe {
        let ptr = dsh_choose_cloud_feishu_secret(name.as_ptr(), app.as_ptr());
        if ptr.is_null() {
            return Err("ADMIN_CONFIRMATION_CANCELLED".into());
        }
        let input = CStr::from_ptr(ptr).to_bytes();
        let secret = String::from_utf8(input.to_vec());
        libc::memset(ptr.cast(), 0, input.len());
        libc::free(ptr.cast());
        secret.map_err(|_| "invalid_credentials".to_owned())
    }
}

#[cfg(not(target_os = "macos"))]
fn prompt_feishu_secret(_: &str, _: &str) -> Result<String, String> {
    Err("Native macOS required".into())
}

fn validate_feishu_app_id(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if !(4..=128).contains(&trimmed.len())
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("invalid_credentials".into());
    }
    Ok(trimmed.to_owned())
}

fn validate_feishu_domain(domain: Option<&str>) -> Result<String, String> {
    match domain.map(str::trim).filter(|v| !v.is_empty()) {
        None | Some("https://open.feishu.cn") => Ok("https://open.feishu.cn".into()),
        Some("https://open.larksuite.com") => Ok("https://open.larksuite.com".into()),
        Some(_) => Err("invalid_domain".into()),
    }
}

fn map_feishu_error(raw_code: &str, rolled_back: bool) -> String {
    let code = match raw_code {
        "unsafe_configuration"
        | "configuration_conflict"
        | "organization_changed"
        | "unsupported_profile"
        | "unsupported_action"
        | "invalid_domain"
        | "invalid_credentials"
        | "feishu_platform_unreachable"
        | "feishu_event_permissions"
        | "listener_ownership_conflict"
        | "version_mismatch"
        | "not_configured"
        | "ingress_start_failed"
        | "websocket_unavailable"
        | "route_ipc_unavailable"
        | "resident_unavailable"
        | "recovery_required" => raw_code,
        _ => "connection_or_service_error",
    };
    if rolled_back {
        format!("restored_previous_configuration:{code}")
    } else {
        code.to_owned()
    }
}

impl AdminBroker {
    /// Test, configure, or rotate the Linux Feishu ingress service from a registered macOS administrator.
    /// The App Secret is collected strictly through a native macOS secure prompt and streamed only on SSH stdin.
    pub fn cloud_feishu(&self, args: CloudFeishuArgs) -> Result<Value, String> {
        self.require_isolated()?;
        let _guard = locked(&self.bootstrap.enrollment_lock)?;
        let (_, record, target) = self.saved_linux_record(&args.connection)?;
        let service = target
            .service
            .as_ref()
            .ok_or("SAVED_ADMIN_DEVICE_NOT_FOUND")?;

        let verify_admin = || -> Result<Value, String> {
            let active = self.get_bound_session(
                &service.tenant_id,
                &service.endpoint_url,
                Some(&service.ca_cert_pem),
                Some(&service.server_cert_sha256),
            )?;
            if record["disconnected"] == true
                || record["enrollment"]["device"]["deviceId"] != active.info.device_id
                || active.info.member_id != service.first_admin_member_id
            {
                return Err("SAVED_ADMIN_DEVICE_NOT_FOUND".into());
            }
            let result = self.tls13_pinned_post(
                &service.endpoint_url,
                "/v1/admin/deployments/inspect",
                &service.ca_cert_pem,
                &service.server_cert_sha256,
                Some(&format!("Bearer {}", active.session_token)),
                &json!({}),
            )?;
            self.evict_session_if_auth_failed(&service.tenant_id, &result);
            if result.status_code != 200 {
                return Err("ADMIN_SESSION_REQUIRED".into());
            }
            Ok(result.body)
        };

        let inspected = verify_admin()?;
        let domain = validate_feishu_domain(args.domain.as_deref())?;
        let app_id = match args.action {
            FeishuAction::Configure => {
                let raw = args.app_id.as_deref().ok_or("invalid_credentials")?;
                Some(validate_feishu_app_id(raw)?)
            }
            FeishuAction::Rotate => {
                let fallback = inspected["feishuListener"]["configuredAppId"].as_str();
                let raw = args
                    .app_id
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or(fallback)
                    .ok_or("not_configured")?;
                Some(validate_feishu_app_id(raw)?)
            }
            FeishuAction::Test => match args.app_id.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(raw) => Some(validate_feishu_app_id(raw)?),
                None => None,
            },
        };

        let action_label = match args.action {
            FeishuAction::Configure => "配置并启用云端飞书接入",
            FeishuAction::Rotate => "修复或轮换云端飞书凭据",
            FeishuAction::Test => "测试云端飞书接入状态",
        };
        let summary_detail = match args.action {
            FeishuAction::Configure => "验证飞书应用身份、仅写入飞书接入配置并启用云端长连接",
            FeishuAction::Rotate => "验证新凭据、更新飞书接入配置并保留现有组织、版本与群路由",
            FeishuAction::Test => "检查飞书凭据、平台连通性、长连接与路由就绪状态",
        };
        let spec = AdminConfirmationSpec {
            action: action_label.into(),
            organization_name: service.organization_name.clone(),
            request_id: app_id.clone(),
            candidate_revision_id: None,
            manifest_digest: None,
            audience_scope: None,
            audience_summary: format!(
                "{} · {} · {}",
                target.host,
                app_id.as_deref().unwrap_or("当前已配置应用"),
                summary_detail
            ),
        };
        if !self.confirmation.confirm(&spec)? {
            return Err("ADMIN_CONFIRMATION_CANCELLED".into());
        }

        let mut req = json!({
            "tenantId": service.tenant_id,
            "organizationName": service.organization_name,
            "serverCertSha256": service.server_cert_sha256,
            "action": args.action,
            "domain": domain,
        });
        if let Some(ref id) = app_id {
            req["appId"] = Value::String(id.clone());
        }
        if matches!(args.action, FeishuAction::Configure | FeishuAction::Rotate) {
            let prompt_id = app_id.as_deref().unwrap_or("");
            req["appSecret"] = Value::String(prompt_feishu_secret(&service.organization_name, prompt_id)?);
        }

        verify_admin()?;
        self.assert_host_key_pinned_and_matching(&target.host, target.port)?;

        let encoded =
            base64::engine::general_purpose::STANDARD.encode(include_bytes!("cloud_feishu.py"));
        let command = format!(
            "exec /usr/bin/sudo -n -- /usr/bin/python3 -I -S -c 'import base64;exec(compile(base64.b64decode(\"{encoded}\"),\"<octopus-feishu>\",\"exec\"))'"
        );
        let mut child = self
            .bootstrap_ssh_command(&target)?
            .arg("--")
            .arg(target.destination())
            .arg(command)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| "connection_or_service_error")?;
        let sent = serde_json::to_writer(child.stdin.take().ok_or("SSH_STDIN_UNAVAILABLE")?, &req);
        drop(req);
        let wait_result = wait_child_with_timeout_draining(child, Duration::from_secs(120));
        let (output, stderr, status) = match wait_result {
            Ok(res) => res,
            Err(_) => return Err("uncertain_apply".into()),
        };
        if sent.is_err() {
            return Err("connection_or_service_error".into());
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(output.trim()) {
            if status == 0 && parsed.get("ok") == Some(&Value::Bool(true)) {
                return Ok(parsed);
            }
            if let Some(code) = parsed.get("code").and_then(Value::as_str) {
                let rolled_back = parsed
                    .get("rolledBack")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                return Err(map_feishu_error(code, rolled_back));
            }
        }
        let err_lower = stderr.to_ascii_lowercase();
        if err_lower.contains("password is required")
            || err_lower.contains("not in the sudoers")
            || err_lower.contains("not allowed to execute")
            || err_lower.contains("permission denied (publickey")
        {
            return Err("ssh_privilege_unavailable".into());
        }
        if matches!(args.action, FeishuAction::Configure | FeishuAction::Rotate) {
            return Err("uncertain_apply".into());
        }
        Err("connection_or_service_error".into())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn renderer_cannot_supply_feishu_secrets_or_commands() {
        let connection = json!({
            "tenantId": "tenant-a",
            "endpointUrl": "https://127.0.0.1:8444",
            "serverCertSha256": "a".repeat(64)
        });
        for field in ["appSecret", "secret", "key", "command", "env", "sshUser"] {
            let mut args = json!({
                "connection": connection,
                "action": "configure",
                "appId": "cli_test_app_001"
            });
            args[field] = json!("forbidden");
            assert!(
                serde_json::from_value::<CloudFeishuArgs>(args).is_err(),
                "renderer field '{field}' must be rejected"
            );
        }
    }

    #[test]
    fn unauthorized_cloud_feishu_request_is_rejected_before_confirmation() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let args: CloudFeishuArgs = serde_json::from_value(json!({
            "connection": {
                "tenantId": "tenant-a",
                "endpointUrl": "https://127.0.0.1:8444",
                "serverCertSha256": "a".repeat(64)
            },
            "action": "test"
        }))
        .unwrap();
        assert!(broker.cloud_feishu(args).is_err());
    }

    #[test]
    fn maps_rolled_back_and_typed_error_codes_without_leaking_arbitrary_text() {
        assert_eq!(
            map_feishu_error("websocket_unavailable", true),
            "restored_previous_configuration:websocket_unavailable"
        );
        assert_eq!(map_feishu_error("invalid_credentials", false), "invalid_credentials");
        assert_eq!(map_feishu_error("feishu_event_permissions", false), "feishu_event_permissions");
        assert_eq!(map_feishu_error("version_mismatch", false), "version_mismatch");
        assert_eq!(
            map_feishu_error("listener_ownership_conflict", false),
            "listener_ownership_conflict"
        );
        assert_eq!(
            map_feishu_error("raw secret leak attempt", false),
            "connection_or_service_error"
        );
    }

    #[test]
    fn exercises_the_shipped_linux_feishu_configurator() {
        let status = Command::new("/usr/bin/python3")
            .args(["-B", "../tests/test_cloud_feishu.py"])
            .status()
            .expect("run python3 test_cloud_feishu.py");
        assert!(status.success(), "test_cloud_feishu.py failed");
    }
}
