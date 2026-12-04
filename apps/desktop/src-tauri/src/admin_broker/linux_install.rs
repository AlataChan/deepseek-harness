//! Deliver the app's signed Linux runtime to a previously inspected host.
use super::*;
use base64::engine::general_purpose::STANDARD;

impl AdminBroker {
    pub(crate) fn install_discovered_linux(
        &self,
        connection_id: &str,
        organization_name: &str,
        resources: &Path,
    ) -> Result<(), String> {
        self.require_isolated()?;
        let target = self.bootstrap_target(connection_id)?;
        if !matches!(target.state.as_str(), "new" | "legacy")
            || !matches!(target.arch.as_str(), "x64" | "arm64")
        {
            return Err("LINUX_INSTALL_STATE_CHANGED: reconnect to the server".into());
        }
        let org = target.install_organization.as_deref().unwrap_or(organization_name).trim();
        if org.is_empty() || org.chars().count() > 128 || org.chars().any(char::is_control) {
            return Err("INVALID_ORGANIZATION_NAME".into());
        }
        let kit = resources.join("linux-bootstrap").join(&target.arch);
        let read = |name: &str| {
            fs::read(kit.join(name)).map_err(|_| format!("缺少已签名的 Linux {} 安装包（{}）", target.arch, name))
        };
        let manifest = read("manifest.json")?;
        let signature = String::from_utf8(read("manifest.sig")?).map_err(|e| e.to_string())?;
        let signature = STANDARD.decode(signature.trim()).map_err(|e| e.to_string())?;
        let public_key = include_bytes!("../../../../../scripts/linux-release/desktop-release.pub.pem");
        let bundle = fs::File::open(kit.join("release.tar.gz")).map_err(|e| e.to_string())?;
        let action = if target.state == "legacy" { "更新现有云服务以登记管理员设备" } else { "在新服务器上安装小绿鲸" };
        if !self.confirmation.confirm(&AdminConfirmationSpec {
            action: action.into(), organization_name: org.into(),
            audience_summary: target.destination(), manifest_digest: Some(hex::encode(Sha256::digest(&manifest))),
            request_id: None, candidate_revision_id: None, audience_scope: None,
        })? {
            return Err("ADMIN_CONFIRMATION_CANCELLED".into());
        }
        // All variable arguments are enums or base64. User input never becomes remote shell syntax.
        let script = STANDARD.encode(include_bytes!("install-linux.sh"));
        let remote = format!(
            "sudo -n /bin/sh -c \"$(printf %s {script} | base64 -d)\" octopus {} {} {} {} {} {}",
            target.state, STANDARD.encode(public_key), STANDARD.encode(manifest),
            STANDARD.encode(signature), STANDARD.encode(org),
            target.install_tenant.as_deref().map(|id| STANDARD.encode(id)).unwrap_or_else(|| "-".into()),
        );
        let mut cmd = self.bootstrap_ssh_command(&target)?;
        let child = cmd.arg("--").arg(target.destination()).arg(remote)
            .stdin(Stdio::from(bundle)).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|e| e.to_string())?;
        let (_, stderr, code) = wait_child_with_timeout_draining(child, Duration::from_secs(900))?;
        if code != 0 { return Err(format!("LINUX_INSTALL_FAILED: {}", stderr.trim())); }
        Ok(())
    }
}
