//! Native administrator actions for the installed DeepSeek Linux resident.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudModelArgs {
    connection: SavedLinuxArgs,
    action: Action,
    model: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Configure,
    Test,
}

#[cfg(target_os = "macos")]
fn prompt_key(org: &str) -> Result<String, String> {
    use std::ffi::{CStr, CString};
    extern "C" {
        fn dsh_choose_cloud_model_key(org: *const libc::c_char) -> *mut libc::c_char;
    }
    let name = CString::new(org).map_err(|_| "Invalid organization")?;
    unsafe {
        let ptr = dsh_choose_cloud_model_key(name.as_ptr());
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
fn prompt_key(_: &str) -> Result<String, String> {
    Err("Native macOS required".into())
}

impl AdminBroker {
    /// Test a Linux model or persist a key supplied directly to the secure macOS field.
    pub fn cloud_model(&self, args: CloudModelArgs) -> Result<Value, String> {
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
        let caps = self.tls13_pinned_post(
            &service.endpoint_url,
            "/v1/admin/capabilities",
            &service.ca_cert_pem,
            &service.server_cert_sha256,
            None,
            &json!({}),
        )?;
        let routes = caps.body["capabilities"]["availableModelRoutes"].as_array();
        if caps.status_code != 200
            || caps.body["capabilities"]["tenantId"] != service.tenant_id
            || !routes.is_some_and(|routes| {
                routes
                    .iter()
                    .any(|r| r["provider"] == "deepseek-official" && r["model"] == args.model)
            })
        {
            return Err("unsupported_model".into());
        }
        let configure = args.action == Action::Configure;
        let spec = AdminConfirmationSpec {
            action: if configure {
                "配置云端模型密钥"
            } else {
                "测试云端模型连接"
            }
            .into(),
            organization_name: service.organization_name.clone(),
            request_id: None,
            candidate_revision_id: None,
            manifest_digest: None,
            audience_scope: None,
            audience_summary: format!(
                "{} · {} · {}",
                target.host,
                args.model,
                if configure {
                    "向 DeepSeek 发送一次测试请求，保存密钥并重启机构常驻服务"
                } else {
                    "向 DeepSeek 发送一次测试请求"
                }
            ),
        };
        if !self.confirmation.confirm(&spec)? {
            return Err("ADMIN_CONFIRMATION_CANCELLED".into());
        }
        let mut req = json!({"tenantId":service.tenant_id, "organizationName":service.organization_name,
            "serverCertSha256":service.server_cert_sha256, "model":args.model, "action":args.action});
        if configure {
            req["key"] = Value::String(prompt_key(&service.organization_name)?);
        }
        verify_admin()?;
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(include_bytes!("cloud_model.py"));
        let command = format!("exec /usr/bin/sudo -n -- /usr/bin/python3 -I -S -c 'import base64;exec(compile(base64.b64decode(\"{encoded}\"),\"<octopus-model>\",\"exec\"))'");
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
        if sent.is_err() || status != 0 || output.trim() != "ok" {
            let err = output.trim();
            return Err(match err {
                "unsafe_configuration"
                | "configuration_conflict"
                | "organization_changed"
                | "unsupported_profile"
                | "unsupported_model"
                | "missing_or_invalid_key"
                | "restored_previous_configuration"
                | "recovery_required"
                | "resident_unavailable"
                | "provider_empty_response" => err.into(),
                _ if err.len() == 12
                    && err.starts_with("provider_")
                    && err[9..].bytes().all(|b| b.is_ascii_digit()) =>
                {
                    err.into()
                }
                _ => "connection_or_service_error".into(),
            });
        }
        Ok(json!({"model":args.model,"tested":true}))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn exercises_the_shipped_linux_model_configurator() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/test_cloud_model.py");
        let result = Command::new("python3")
            .arg("-B")
            .arg(path)
            .status()
            .unwrap();
        assert!(result.success());
    }

    #[test]
    fn renderer_cannot_supply_credentials_or_destinations_for_model_requests() {
        let connection = json!({"tenantId":"tenant-test","endpointUrl":"https://127.0.0.1:8444",
            "serverCertSha256":"a".repeat(64)});
        for field in ["key", "apiKey", "baseURL", "command"] {
            let mut args =
                json!({"connection":connection,"action":"configure","model":"deepseek-flash"});
            args[field] = json!("test");
            assert!(serde_json::from_value::<CloudModelArgs>(args).is_err());
        }
    }
}
