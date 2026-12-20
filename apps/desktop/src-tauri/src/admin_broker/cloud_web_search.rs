//! Native administrator actions for the installed Linux resident's independent web search credential.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudWebSearchArgs {
    connection: SavedLinuxArgs,
    action: WebSearchAction,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum WebSearchAction {
    Status,
    Test,
    Configure,
    Rotate,
}

#[cfg(target_os = "macos")]
fn prompt_search_key(org: &str, rotate: bool) -> Result<String, String> {
    use std::ffi::{CStr, CString};
    extern "C" {
        fn dsh_choose_cloud_web_search_key(org: *const libc::c_char, rotate: libc::c_int) -> *mut libc::c_char;
    }
    let name = CString::new(org).map_err(|_| "Invalid organization")?;
    unsafe {
        let ptr = dsh_choose_cloud_web_search_key(name.as_ptr(), if rotate { 1 } else { 0 });
        if ptr.is_null() {
            return Err("ADMIN_CONFIRMATION_CANCELLED".into());
        }
        let input = CStr::from_ptr(ptr).to_bytes();
        let key = String::from_utf8(input.to_vec());
        libc::memset(ptr.cast(), 0, input.len());
        libc::free(ptr.cast());
        key.map_err(|_| "missing_or_invalid_key".to_owned())
    }
}

#[cfg(not(target_os = "macos"))]
fn prompt_search_key(_: &str, _: bool) -> Result<String, String> {
    Err("Native macOS required".into())
}

impl AdminBroker {
    /// Inspect, test, provision, or rotate the Linux resident's independent DeepSeek Search API key.
    pub fn cloud_web_search(&self, args: CloudWebSearchArgs) -> Result<Value, String> {
        self.require_isolated()?;
        let _guard = locked(&self.bootstrap.enrollment_lock)?;
        let (_, record, target) = self.saved_linux_record(&args.connection)?;
        let service = target
            .service
            .as_ref()
            .ok_or("SAVED_ADMIN_DEVICE_NOT_FOUND")?;
        let verify_admin = || -> Result<(), String> {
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
            if result.status_code != 200 {
                return Err("ADMIN_SESSION_REQUIRED".into());
            }
            Ok(())
        };
        verify_admin()?;
        let mutates_key = matches!(args.action, WebSearchAction::Configure | WebSearchAction::Rotate);
        if args.action != WebSearchAction::Status {
            let spec = AdminConfirmationSpec {
                action: match args.action {
                    WebSearchAction::Configure => "配置云端网页搜索密钥",
                    WebSearchAction::Rotate => "轮换云端网页搜索密钥",
                    WebSearchAction::Test => "测试云端网页搜索连接",
                    WebSearchAction::Status => unreachable!(),
                }
                .into(),
                organization_name: service.organization_name.clone(),
                request_id: None,
                candidate_revision_id: None,
                manifest_digest: None,
                audience_scope: None,
                audience_summary: format!(
                    "{} · deepseek-search-api · {}",
                    target.host,
                    if mutates_key {
                        "向 DeepSeek Search API 发送一次验证请求，写入独立服务环境文件并重启机构常驻服务"
                    } else {
                        "向 DeepSeek Search API 发送一次验证请求并记录非敏感探测结果"
                    }
                ),
            };
            if !self.confirmation.confirm(&spec)? {
                return Err("ADMIN_CONFIRMATION_CANCELLED".into());
            }
        }
        let mut req = json!({
            "tenantId": service.tenant_id,
            "organizationName": service.organization_name,
            "serverCertSha256": service.server_cert_sha256,
            "action": args.action,
        });
        if mutates_key {
            let rotate = args.action == WebSearchAction::Rotate;
            req["key"] = Value::String(prompt_search_key(&service.organization_name, rotate)?);
        }
        verify_admin()?;
        let encoded = base64::engine::general_purpose::STANDARD
            .encode(include_bytes!("cloud_web_search.py"));
        let command = format!(
            "exec /usr/bin/sudo -n -- /usr/bin/python3 -I -S -c 'import base64;exec(compile(base64.b64decode(\"{encoded}\"),\"<octopus-web-search>\",\"exec\"))'"
        );
        let mut child = self
            .bootstrap_ssh_command(&target)?
            .arg("--")
            .arg(target.destination())
            .arg(command)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "connection_or_service_error")?;
        let sent = serde_json::to_writer(child.stdin.take().ok_or("SSH_STDIN_UNAVAILABLE")?, &req);
        drop(req);
        let (output, _, status) =
            wait_child_with_timeout_draining(child, Duration::from_secs(220))?;
        let trimmed = output.trim();
        if sent.is_err() || status != 0 {
            return Err(match trimmed {
                "unsafe_configuration"
                | "configuration_conflict"
                | "organization_changed"
                | "unsupported_profile"
                | "unsupported_action"
                | "missing_or_invalid_key"
                | "restored_previous_configuration"
                | "recovery_required"
                | "resident_unavailable"
                | "provider_empty_response" => trimmed.into(),
                _ if trimmed.len() == 12
                    && trimmed.starts_with("provider_")
                    && trimmed[9..].bytes().all(|b| b.is_ascii_digit()) =>
                {
                    trimmed.into()
                }
                _ => "connection_or_service_error".into(),
            });
        }
        let parsed: Value =
            serde_json::from_str(trimmed).map_err(|_| "connection_or_service_error")?;
        let credential_present = parsed["credentialPresent"]
            .as_bool()
            .ok_or("connection_or_service_error")?;
        let tested = parsed["tested"].as_bool().unwrap_or(false);
        let last_probe = parsed
            .get("lastProbe")
            .and_then(|v| {
                if v.is_null() {
                    return Some(Value::Null);
                }
                let ok = v.get("ok")?.as_bool()?;
                let checked_at = v.get("checkedAt")?.as_str()?;
                let provider_id = v.get("providerId").and_then(Value::as_str).unwrap_or("deepseek-search-api");
                let code = v.get("code").and_then(Value::as_str).unwrap_or("OK");
                Some(json!({
                    "ok": ok,
                    "checkedAt": checked_at,
                    "providerId": provider_id,
                    "code": code,
                }))
            })
            .unwrap_or(Value::Null);
        Ok(json!({
            "providerId": "deepseek-search-api",
            "credentialPresent": credential_present,
            "tested": tested,
            "lastProbe": last_probe,
        }))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn exercises_the_shipped_linux_web_search_configurator() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/test_cloud_web_search.py");
        let result = Command::new("python3")
            .arg("-B")
            .arg(path)
            .status()
            .unwrap();
        assert!(result.success());
    }

    #[test]
    fn renderer_cannot_supply_credentials_or_destinations_for_web_search_requests() {
        let connection = json!({
            "tenantId": "tenant-test",
            "endpointUrl": "https://127.0.0.1:8444",
            "serverCertSha256": "a".repeat(64)
        });
        for field in ["key", "apiKey", "baseURL", "command", "envFile"] {
            let mut args = json!({
                "connection": connection,
                "action": "configure"
            });
            args[field] = json!("test");
            assert!(serde_json::from_value::<CloudWebSearchArgs>(args).is_err());
        }
    }
}
