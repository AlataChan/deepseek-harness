//! First-device setup across a pinned SSH connection. Cloud SSH identity files
//! authenticate transport only. Device proof requires a Secure Enclave signature.
use super::*;
#[path = "cloud_model.rs"]
pub mod cloud_model;
use std::net::{TcpListener, TcpStream};

const REMOTE_STATUS: &str = r#"set -e
test "$(/usr/bin/uname -s)" = Linux
/usr/bin/uname -m
if test -x /opt/octopus/bin/octopus-first-admin; then
  if metadata=$(/usr/bin/sudo -n -- /opt/octopus/bin/octopus-first-admin status); then
    printf '%s\n' "$metadata"
    exit 0
  fi
  test -f /var/lib/octopus-first-install.pending || exit 1
fi
/usr/bin/sudo -n -- /usr/bin/true
if test -f /var/lib/octopus-first-install.pending; then
  echo resume
  /usr/bin/sudo -n -- /usr/bin/cat /var/lib/octopus-first-install.pending | /usr/bin/python3 -I -S -c 'import base64,sys
lines=sys.stdin.read().splitlines()
if len(lines)!=2: sys.exit("Invalid installation receipt")
print(base64.b64decode(lines[1],validate=True).decode("utf-8"))'
  exit
fi
if test -e /opt/octopus/current || test -d /etc/dsh-im/tenants; then
  echo legacy
  /usr/bin/sudo -n -- /usr/bin/python3 -I -S -c 'import json,os,stat
root="/etc/dsh-im/tenants"
def checked(path,directory):
 s=os.lstat(path)
 if s.st_uid or s.st_mode & 0o022 or not (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode)): sys.exit("Insecure tenant register")
import sys
checked("/etc/dsh-im",True); checked(root,True)
dirs=[p for p in os.scandir(root) if p.is_dir()]
if len(dirs)!=1: sys.exit("Exactly one installed tenant is required")
checked(dirs[0].path,True)
path=os.path.join(dirs[0].path,"admin-register.json")
checked(path,False)
with open(path) as f: r=json.load(f)
if r["tenantId"].removeprefix("tenant-")!=dirs[0].name: sys.exit("Tenant directory mismatch")
first=next((v["memberId"] for v in r.get("auditLog",[]) if v["action"]=="init"), None)
print(json.dumps({"tenantId":r["tenantId"],"organizationName":r["organizationName"],"firstAdminMemberId":first}))'
else
  echo new
fi"#;

/// Select an existing local organization by its transport trust settings.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedLinuxArgs {
    tenant_id: String,
    endpoint_url: String,
    server_cert_sha256: String,
}

/// A connection uses the identity returned by the native file chooser.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscoverLinuxArgs {
    pub host: String,
    pub port: Option<u16>,
    pub ssh_user: String,
    pub key_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct BootstrapTarget {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) ssh_user: String,
    pub(crate) identity: PathBuf,
    pub(crate) state: String,
    pub(crate) arch: String,
    service: Option<Service>,
    #[serde(default)]
    pub(crate) install_organization: Option<String>,
    #[serde(default)]
    pub(crate) install_tenant: Option<String>,
    #[serde(default)]
    remote_port: Option<u16>,
}

impl BootstrapTarget {
    pub(crate) fn destination(&self) -> String {
        format!("{}@{}", self.ssh_user, self.host)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Service {
    organization_name: String,
    tenant_id: String,
    first_admin_member_id: String,
    first_admin_status: String,
    endpoint_url: String,
    ca_cert_pem: String,
    server_cert_sha256: String,
}

struct Tunnel(Child, String);
impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[derive(Default)]
pub(super) struct BootstrapState {
    keys: Mutex<HashMap<String, PathBuf>>,
    targets: Mutex<HashMap<String, BootstrapTarget>>,
    tunnels: Mutex<HashMap<String, Tunnel>>,
    enrollment_lock: Mutex<()>,
}

fn locked<T>(value: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>, String> {
    value
        .lock()
        .map_err(|_| "Native onboarding state unavailable".into())
}

fn ssh_token(value: &str) -> Result<&str, String> {
    if value.is_empty()
        || value.len() > 256
        || value.starts_with('-')
        || !value
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"._-".contains(&v))
    {
        return Err("INVALID_SSH_TOKEN: invalid account or challenge identifier".into());
    }
    Ok(value)
}

#[cfg(target_os = "macos")]
extern "C" {
    fn dsh_choose_bootstrap_file(offline_release: libc::c_int) -> *mut libc::c_char;
    fn dsh_device_identity(
        wrapped: *const libc::c_char,
        challenge: *const libc::c_char,
        reason: *const libc::c_char,
    ) -> *mut libc::c_char;
}

#[cfg(target_os = "macos")]
fn take_native_string(ptr: *mut libc::c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    // All native string results are returned by strdup and owned by this caller.
    unsafe {
        let result = std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned();
        libc::free(ptr.cast());
        Some(result)
    }
}

pub(super) fn pick_offline_linux_package() -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        take_native_string(unsafe { dsh_choose_bootstrap_file(1) }).map(PathBuf::from)
            .ok_or_else(|| "LINUX_PACKAGE_SELECTION_CANCELLED".into())
    }
    #[cfg(not(target_os = "macos"))]
    Err("Native macOS file selection required".into())
}

fn ssh_nonce(value: &str) -> Result<&str, String> {
    if !(16..=256).contains(&value.len())
        || !value
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"-_".contains(&v))
    {
        return Err("Invalid bootstrap challenge nonce".into());
    }
    Ok(value)
}

fn device_key(wrapped: &str, challenge: &str, reason: &str) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        let arg = |v: &str| CString::new(v).map_err(|_| "Invalid native device input".to_owned());
        let (wrapped, challenge, reason) = (arg(wrapped)?, arg(challenge)?, arg(reason)?);
        let response = take_native_string(unsafe {
            dsh_device_identity(wrapped.as_ptr(), challenge.as_ptr(), reason.as_ptr())
        })
        .ok_or("Secure Enclave identity unavailable")?;
        let parsed: Value = serde_json::from_str(&response).map_err(|e| e.to_string())?;
        if let Some(error) = parsed["error"].as_str() {
            return Err(format!("MAC_DEVICE_AUTH: {error}"));
        }
        Ok(parsed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (wrapped, challenge, reason);
        Err("MAC_DEVICE_AUTH: native macOS required".into())
    }
}

fn read_record(path: &Path) -> Result<Value, String> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data)
            .map_err(|_| "DEVICE_STORAGE_ERROR: unreadable device record".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(error) => Err(error.to_string()),
    }
}

fn fresh_device_secret() -> Result<String, String> {
    #[cfg(unix)]
    {
        let mut random = [0; 32];
        fs::File::open("/dev/urandom")
            .and_then(|mut file| file.read_exact(&mut random))
            .map_err(|e| e.to_string())?;
        Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random))
    }
    #[cfg(not(unix))]
    {
        Err("Native macOS required".into())
    }
}

fn write_record(path: &Path, value: &Value) -> Result<(), String> {
    let tmp = path.with_extension(Uuid::new_v4().to_string());
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let out = (|| {
        let mut file = options.open(&tmp)?;
        serde_json::to_writer(&mut file, value)?;
        file.sync_all()?;
        fs::rename(&tmp, path)?;
        #[cfg(unix)]
        fs::File::open(path.parent().ok_or(std::io::ErrorKind::InvalidInput)?)?.sync_all()?;
        Ok::<(), std::io::Error>(())
    })();
    if out.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    out.map_err(|e| format!("DEVICE_STORAGE_ERROR: {e}"))
}

impl AdminBroker {
    /// Choose the transport key in a native dialog. The WebView receives an opaque reference.
    pub fn pick_bootstrap_identity(&self) -> Result<Value, String> {
        self.require_isolated()?;
        #[cfg(target_os = "macos")]
        {
            let Some(selected) = take_native_string(unsafe { dsh_choose_bootstrap_file(0) })
            else {
                return Ok(Value::Null);
            };
            let path = fs::canonicalize(selected).map_err(|e| e.to_string())?;
            let info = path.metadata().map_err(|e| e.to_string())?;
            if !info.is_file() || info.permissions().mode() & 0o077 != 0 {
                return Err("SSH_IDENTITY_PERMISSIONS: choose a private SSH identity readable only by your account (0600)".into());
            }
            let key_id = Uuid::new_v4().to_string();
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            locked(&self.bootstrap.keys)?.insert(key_id.clone(), path);
            Ok(json!({"keyId":key_id,"name":name}))
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err("Native macOS file selection required".into())
        }
    }

    pub(crate) fn bootstrap_target(&self, connection_id: &str) -> Result<BootstrapTarget, String> {
        locked(&self.bootstrap.targets)?
            .get(connection_id)
            .cloned()
            .ok_or_else(|| "SSH_CONNECTION_EXPIRED: connect to the server again".into())
    }

    /// Prepare only pinned noninteractive transport. Callers select a fixed remote operation.
    pub(crate) fn bootstrap_ssh_command(
        &self,
        target: &BootstrapTarget,
    ) -> Result<Command, String> {
        self.require_isolated()?;
        validate_ssh_host(&target.host)?;
        ssh_token(&target.ssh_user)?;
        let mut cmd = Command::new("/usr/bin/ssh");
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .args([
                "-F",
                "/dev/null",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "IdentityAgent=none",
                "-o",
                "ForwardAgent=no",
                "-o",
                "ForwardX11=no",
                "-o",
                "ControlPath=none",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "GlobalKnownHostsFile=/dev/null",
                "-o",
                "HostKeyAlgorithms=ssh-ed25519",
                "-o",
                "UpdateHostKeys=no",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=2",
            ])
            .arg("-o")
            .arg(format!(
                "UserKnownHostsFile=\"{}\"",
                self.known_hosts_path().display()
            ))
            .arg("-p")
            .arg(target.port.to_string())
            .arg("-i")
            .arg(&target.identity);
        hide_child_console(&mut cmd);
        Ok(cmd)
    }

    fn bootstrap_remote(&self, target: &BootstrapTarget, command: &str) -> Result<String, String> {
        let child = self
            .bootstrap_ssh_command(target)?
            .arg("--")
            .arg(target.destination())
            .arg(command)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let (stdout, stderr, code) =
            wait_child_with_timeout_draining(child, Duration::from_secs(30))?;
        if code != 0 {
            return Err(format!("SSH_BOOTSTRAP_FAILED ({code}): {}", stderr.trim()));
        }
        Ok(stdout)
    }

    fn bootstrap_tunnel(
        &self,
        target: &BootstrapTarget,
        remote_port: u16,
        local_port: u16,
    ) -> Result<Tunnel, String> {
        let probe = TcpListener::bind(("127.0.0.1", local_port)).map_err(|e| e.to_string())?;
        let addr = probe.local_addr().map_err(|e| e.to_string())?;
        drop(probe);
        // stdin is a lease owned by this process. The remote cat exits on EOF, including
        // when the broker is killed, allowing OpenSSH to tear down its forwards.
        let child = self
            .bootstrap_ssh_command(target)?
            .args(["-o", "ExitOnForwardFailure=yes", "-L"])
            .arg(format!("127.0.0.1:{}:127.0.0.1:{remote_port}", addr.port()))
            .arg("--")
            .arg(target.destination())
            .arg("exec /bin/cat >/dev/null")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut tunnel = Tunnel(child, format!("https://{addr}"));
        let start = std::time::Instant::now();
        loop {
            if tunnel.0.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Err(
                    "SSH_TUNNEL_FAILED: verify SSH forwarding is allowed on this server".into(),
                );
            }
            if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok() {
                break;
            }
            if start.elapsed() >= Duration::from_secs(15) {
                return Err("SSH_TUNNEL_TIMEOUT".into());
            }
            thread::sleep(Duration::from_millis(80));
        }
        Ok(tunnel)
    }

    fn record_path(&self, service: &Service) -> PathBuf {
        let binding = serde_json::to_vec(&(
            &service.tenant_id,
            &service.server_cert_sha256,
            &service.first_admin_member_id,
        ))
        .expect("strings serialize as JSON");
        self.broker_dir.join(format!(
            "device-{}.json",
            hex::encode(Sha256::digest(binding))
        ))
    }

    fn local_endpoint(
        &self,
        target: &BootstrapTarget,
        remote_port: u16,
        service: &Service,
        saved: &Value,
    ) -> Result<String, String> {
        let key = self.record_path(service).to_string_lossy().into_owned();
        let mut tunnels = locked(&self.bootstrap.tunnels)?;
        if let Some(child) = tunnels.get_mut(&key) {
            if child.0.try_wait().map_err(|e| e.to_string())?.is_none() {
                return Ok(child.1.clone());
            }
        }
        let port = saved["connection"]["service"]["endpointUrl"]
            .as_str()
            .and_then(|value| tauri::Url::parse(value).ok())
            .and_then(|url| url.port())
            .unwrap_or(0);
        let child = self.bootstrap_tunnel(target, remote_port, port)?;
        let endpoint = child.1.clone();
        tunnels.insert(key, child);
        Ok(endpoint)
    }

    /// Keep saved SSH forwarding available across sleep, network changes and offline startup.
    pub fn monitor_registered_connections(self: &Arc<Self>) {
        let owner = Arc::downgrade(self);
        thread::spawn(move || {
            let interval = Duration::from_secs(10);
            let mut delay = interval;
            while let Some(broker) = owner.upgrade() {
                let restored = broker.restore_registered_connections();
                drop(broker);
                thread::sleep(delay);
                delay = if restored {
                    interval
                } else {
                    (delay * 2).min(Duration::from_secs(60))
                };
            }
        });
    }

    fn restore_registered_connections(&self) -> bool {
        let Ok(_restore_guard) = locked(&self.bootstrap.enrollment_lock) else {
            return false;
        };
        let Ok(entries) = fs::read_dir(&self.broker_dir) else {
            return false;
        };
        let mut restored = true;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("device-") || !name.ends_with(".json") {
                continue;
            }
            if let Err(error) = self.restore_registered_connection(&entry.path()) {
                restored = false;
                eprintln!("Octopus Linux connection needs attention: {error}");
            }
        }
        restored
    }

    fn restore_registered_connection(&self, path: &Path) -> Result<(), String> {
        if let Some(tunnel) =
            locked(&self.bootstrap.tunnels)?.get_mut(path.to_string_lossy().as_ref())
        {
            if tunnel.0.try_wait().map_err(|e| e.to_string())?.is_none() {
                return Ok(());
            }
        }
        let saved = read_record(path)?;
        if saved["disconnected"] == true {
            return Ok(());
        }
        let target: BootstrapTarget =
            serde_json::from_value(saved["connection"].clone()).map_err(|e| e.to_string())?;
        let Some(remote_port) = target.remote_port else {
            return Ok(());
        };
        let service = target.service.as_ref().ok_or("Missing saved endpoint")?;
        if self.record_path(service) != path
            || !target.identity.is_absolute()
            || !target.identity.is_file()
        {
            return Err("Invalid saved connection".into());
        }
        self.assert_host_key_pinned_and_matching(&target.host, target.port)?;
        self.local_endpoint(&target, remote_port, service, &saved)?;
        Ok(())
    }

    /// Inspect service and Linux privilege with the selected connection, and verify HTTPS.
    pub fn discover_linux(&self, args: DiscoverLinuxArgs) -> Result<Value, String> {
        self.require_isolated()?;
        ssh_token(&args.ssh_user)?;
        if args.host.trim() != args.host || args.port == Some(0) {
            return Err("INVALID_SSH_HOST".into());
        }
        let port = args.port.unwrap_or(22);
        self.assert_host_key_pinned_and_matching(&args.host, port)?;
        let identity = locked(&self.bootstrap.keys)?
            .get(&args.key_id)
            .cloned()
            .ok_or("Select the SSH key file again")?;
        let id = Uuid::new_v4().to_string();
        let mut target = BootstrapTarget {
            host: args.host,
            port,
            ssh_user: args.ssh_user,
            identity,
            state: String::new(),
            arch: String::new(),
            service: None,
            install_organization: None,
            install_tenant: None,
            remote_port: None,
        };
        let output = self.bootstrap_remote(&target, REMOTE_STATUS)?;
        let (arch, status) = output
            .trim()
            .split_once('\n')
            .ok_or("Invalid Linux discovery response")?;
        target.arch = match arch {
            "x86_64" => "x64",
            "aarch64" | "arm64" => "arm64",
            _ => return Err(format!("Unsupported Linux architecture: {arch}")),
        }
        .to_string();
        let result = if status == "new" {
            target.state = "new".into();
            json!({"connectionId":id,"state":"new"})
        } else if let Some(org) = status.strip_prefix("resume\n") {
            target.state = "new".into();
            target.install_organization = Some(org.to_owned());
            json!({"connectionId":id,"state":"new","organizationName":org})
        } else if let Some(register) = status.strip_prefix("legacy\n") {
            let metadata: Value = serde_json::from_str(register)
                .map_err(|_| "Unreadable existing Octopus organization")?;
            target.install_organization = Some(required_str(&metadata, "organizationName")?);
            target.install_tenant = Some(required_str(&metadata, "tenantId")?);
            target.state = "legacy".into();
            json!({"connectionId":id,"state":"legacy","organizationName":required_str(&metadata,"organizationName")?,"tenantId":required_str(&metadata,"tenantId")?,"firstAdminMemberId":required_str(&metadata,"firstAdminMemberId")?})
        } else {
            let mut service: Service =
                serde_json::from_str(status).map_err(|e| format!("INVALID_SERVICE_STATUS: {e}"))?;
            let url = tauri::Url::parse(&service.endpoint_url).map_err(|e| e.to_string())?;
            if url.scheme() != "https"
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || url.path() != "/"
            {
                return Err("INVALID_SERVICE_ENDPOINT".into());
            }
            let record = read_record(&self.record_path(&service))?;
            if matches!(url.host_str(), Some("127.0.0.1" | "localhost")) {
                let port = url.port().unwrap_or(443);
                target.remote_port = Some(port);
                service.endpoint_url = self.local_endpoint(&target, port, &service, &record)?;
            }
            let cap = self.tls13_pinned_post(
                &service.endpoint_url,
                "/v1/admin/capabilities",
                &service.ca_cert_pem,
                &service.server_cert_sha256,
                None,
                &json!({}),
            )?;
            if cap.status_code != 200
                || cap.body["capabilities"]["tenantId"] != service.tenant_id
                || cap.body["organizationName"] != service.organization_name
            {
                return Err("HTTPS_ORGANIZATION_MISMATCH: verify the installed service is healthy and owns its certificate".into());
            }
            if !matches!(
                service.first_admin_status.as_str(),
                "claimed" | "unclaimed" | "hardware_required"
            ) {
                return Err("FIRST_ADMIN_UNAVAILABLE: no active initial administrator".into());
            }
            let can_resume = if service.first_admin_status == "claimed" {
                self.registered_device_matches(&service, &record)?
            } else {
                false
            };
            let result = json!({"connectionId":id,"state":"installed","organizationName":service.organization_name,"tenantId":service.tenant_id,
                "firstAdminMemberId":service.first_admin_member_id,"enrolled":service.first_admin_status=="claimed","hardwareRequired":service.first_admin_status=="hardware_required",
                "canResume":can_resume});
            target.install_organization = Some(service.organization_name.clone());
            target.install_tenant = Some(service.tenant_id.clone());
            target.service = Some(service);
            target.state = "installed".into();
            result
        };
        locked(&self.bootstrap.targets)?.insert(id, target);
        Ok(result)
    }

    fn registered_device_matches(&self, service: &Service, record: &Value) -> Result<bool, String> {
        let token = record["enrollment"]["deviceToken"]
            .as_str()
            .or(record["pending"]["deviceToken"].as_str());
        let Some(token) = token else { return Ok(false) };
        let Some(wrapped) = record["wrapped"].as_str() else {
            return Ok(false);
        };
        // Reconstruct only the public key. A copied Secure Enclave blob from a different
        // Mac is unusable and never qualifies its current user for the resume action.
        let Ok(public) = device_key(wrapped, "", "") else {
            return Ok(false);
        };
        if public["publicKeyFingerprint"] != record["publicKeyFingerprint"] {
            return Ok(false);
        }
        let status = self.tls13_pinned_post(
            &service.endpoint_url,
            "/v1/org/status",
            &service.ca_cert_pem,
            &service.server_cert_sha256,
            Some(&format!("Bearer {token}")),
            &json!({}),
        )?;
        Ok(status.status_code == 200
            && status.body["memberId"] == service.first_admin_member_id
            && status.body["tenantId"] == service.tenant_id
            && status.body["isHostAdmin"] == true
            && (status.body["deviceId"] == record["enrollment"]["device"]["deviceId"]
                || status.body["deviceId"] == record["pending"]["deviceId"]))
    }

    fn saved_linux_record(
        &self,
        args: &SavedLinuxArgs,
    ) -> Result<(PathBuf, Value, BootstrapTarget), String> {
        for entry in fs::read_dir(&self.broker_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("device-") || !name.ends_with(".json") {
                continue;
            }
            let record = read_record(&entry.path())?;
            let Some(settings) = record.get("connection") else {
                continue;
            };
            let target: BootstrapTarget =
                serde_json::from_value(settings.clone()).map_err(|_| "Invalid saved connection")?;
            if let Some(service) = target.service.as_ref() {
                if service.tenant_id == args.tenant_id
                    && service.endpoint_url == args.endpoint_url
                    && service.server_cert_sha256 == args.server_cert_sha256
                    && self.record_path(service) == entry.path()
                {
                    return Ok((entry.path(), record, target));
                }
            }
        }
        Err("SAVED_ADMIN_DEVICE_NOT_FOUND".into())
    }

    /// Resume an enrolled device using its saved transport and a fresh native signing challenge.
    pub fn resume_saved_linux(&self, args: SavedLinuxArgs) -> Result<Value, String> {
        self.require_isolated()?;
        let (_, record, mut target) = self.saved_linux_record(&args)?;
        if record["disconnected"] == true {
            return Err("SAVED_CONNECTION_DISCONNECTED".into());
        }
        let service = target
            .service
            .as_ref()
            .ok_or("Missing saved organization")?;
        if let Some(port) = target.remote_port {
            self.local_endpoint(&target, port, service, &record)?;
        }
        if !self.registered_device_matches(service, &record)? {
            return Err("DEVICE_REVOKED_OR_UNAVAILABLE".into());
        }
        target.service.as_mut().unwrap().first_admin_status = "claimed".into();
        let id = Uuid::new_v4().to_string();
        locked(&self.bootstrap.targets)?.insert(id.clone(), target);
        let result = self.enroll_linux(&id);
        locked(&self.bootstrap.targets)?.remove(&id);
        result
    }

    /// Remove transport forwarding and suspend automatic reconnect for a disconnected organization.
    pub fn disconnect_saved_linux(&self, args: SavedLinuxArgs) -> Result<(), String> {
        let _guard = locked(&self.bootstrap.enrollment_lock)?;
        let (path, mut record, _) = self.saved_linux_record(&args)?;
        record["disconnected"] = json!(true);
        write_record(&path, &record)?;
        locked(&self.bootstrap.tunnels)?.remove(path.to_string_lossy().as_ref());
        self.clear_session(Some(&args.tenant_id));
        Ok(())
    }

    /// Complete or renew a server-bound device enrollment, retaining the admin token inside the broker.
    pub fn enroll_linux(&self, connection_id: &str) -> Result<Value, String> {
        self.require_isolated()?;
        let _lock = locked(&self.bootstrap.enrollment_lock)?;
        let target = self.bootstrap_target(connection_id)?;
        let service = target
            .service
            .as_ref()
            .ok_or("Inspect the running service before enrollment")?;
        if service.first_admin_status == "hardware_required" {
            return Err("HARDWARE_KEY_REQUIRED_BY_ORGANIZATION".into());
        }
        let record_path = self.record_path(service);
        let mut record = read_record(&record_path)?;
        if service.first_admin_status == "claimed"
            && record["enrollment"].is_null()
            && record["pending"].is_object()
        {
            let token = required_str(&record["pending"], "deviceToken")?;
            let auth = format!("Bearer {token}");
            let directory = self.tls13_pinned_post(
                &service.endpoint_url,
                "/v1/org/directory",
                &service.ca_cert_pem,
                &service.server_cert_sha256,
                Some(&auth),
                &json!({}),
            )?;
            if directory.status_code != 200 {
                return Err("FIRST_ADMIN_ALREADY_REGISTERED: this device was not enrolled".into());
            }
            let member = directory.body["members"]
                .as_array()
                .and_then(|rows| {
                    rows.iter()
                        .find(|v| v["memberId"] == service.first_admin_member_id)
                })
                .ok_or("Enrolled member not found")?;
            let device = directory.body["devices"]
                .as_array()
                .and_then(|rows| {
                    rows.iter()
                        .find(|v| v["deviceId"] == record["pending"]["deviceId"])
                })
                .ok_or("Enrolled device not found")?;
            let cap = self.tls13_pinned_post(
                &service.endpoint_url,
                "/v1/admin/capabilities",
                &service.ca_cert_pem,
                &service.server_cert_sha256,
                None,
                &json!({}),
            )?;
            if cap.status_code != 200 {
                return Err("HTTPS_CAPABILITIES_FAILED".into());
            }
            record["enrollment"] = json!({"device":device,"member":member,"capabilities":cap.body["capabilities"],"organizationName":service.organization_name,"tenantId":service.tenant_id,"deviceToken":token});
            record["pending"] = Value::Null;
            write_record(&record_path, &record)?;
        }
        let resuming = record["enrollment"].is_object();
        if !resuming && service.first_admin_status == "claimed" {
            return Err(
                "FIRST_ADMIN_ALREADY_REGISTERED: another device has claimed this administrator"
                    .into(),
            );
        }
        let reason = format!(
            "{} · {}@{} · {}\n{}",
            service.organization_name,
            target.ssh_user,
            target.host,
            service.first_admin_member_id,
            if resuming {
                "使用本机设备密钥验证管理员身份"
            } else {
                "将这台 Mac 登记为首位管理员设备"
            }
        );
        let wrapped = record["wrapped"].as_str().unwrap_or("");
        let public = device_key(wrapped, "", &reason)?;
        if wrapped.is_empty() {
            record["wrapped"] = public["wrapped"].clone();
            record["publicKeyFingerprint"] = public["publicKeyFingerprint"].clone();
            write_record(&record_path, &record)?;
        }
        let token = record["enrollment"]["deviceToken"]
            .as_str()
            .map(String::from);
        let (path, body) = if resuming {
            ("/v1/org/admin-session/begin", json!({}))
        } else {
            (
                "/v1/org/enroll/first-admin/begin",
                json!({"clientProtocolVersions":[1],"memberId":service.first_admin_member_id,"deviceLabel":"Octopus Mac","publicKeyPem":public["publicKeyPem"]}),
            )
        };
        let authorization = token.as_ref().map(|v| format!("Bearer {v}"));
        let begun = self.tls13_pinned_post(
            &service.endpoint_url,
            path,
            &service.ca_cert_pem,
            &service.server_cert_sha256,
            authorization.as_deref(),
            &body,
        )?;
        if begun.status_code != 200 {
            return Err(format!(
                "FIRST_ADMIN_CHALLENGE_FAILED ({}): {}",
                begun.status_code, begun.body
            ));
        }
        let challenge = &begun.body;
        let challenge_id = required_str(challenge, "challengeId")?;
        let device_id = required_str(challenge, "deviceId")?;
        let fp = required_str(challenge, "publicKeyFingerprint")?;
        let proof = required_str(challenge, "proofChallenge")?;
        if challenge["memberId"] != service.first_admin_member_id
            || challenge["tenantId"] != service.tenant_id
            || fp != required_str(&public, "publicKeyFingerprint")?
            || (resuming && record["enrollment"]["device"]["deviceId"] != device_id)
        {
            return Err("ADMIN_CHALLENGE_BINDING_MISMATCH".into());
        }
        let device_secret = if resuming {
            None
        } else {
            Some(fresh_device_secret()?)
        };
        let signed_proof = match &device_secret {
            Some(secret) => format!("octopus-device-proof-v1:{proof}:{secret}"),
            None => format!("octopus-device-proof-v1:{proof}"),
        };
        let signed = device_key(&required_str(&record, "wrapped")?, &signed_proof, &reason)?;
        let mut completion =
            json!({"challengeId":challenge_id,"signatureBase64":signed["signatureBase64"]});
        if !resuming {
            let nonce = required_str(challenge, "nonce")?;
            let cmd = format!(
                "exec /usr/bin/sudo -n -- /opt/octopus/bin/octopus-first-admin verify {} {} {} {}",
                ssh_token(&challenge_id)?,
                ssh_nonce(&nonce)?,
                ssh_token(&device_id)?,
                ssh_token(&fp)?
            );
            let output = self.bootstrap_remote(&target, &cmd)?;
            let verified: Value = serde_json::from_str(&output)
                .map_err(|_| "Invalid Linux administrator verification response")?;
            if verified["verified"] != true
                || verified["challengeId"] != challenge_id
                || verified["deviceId"] != device_id
                || verified["memberId"] != service.first_admin_member_id
            {
                return Err("BOOTSTRAP_GRANT_MISMATCH".into());
            }
            completion["enrollmentId"] = challenge["enrollmentId"].clone();
            let secret = device_secret.ok_or("Missing device secret")?;
            completion["deviceSecret"] = json!(secret);
            record["connection"] = serde_json::to_value(&target).map_err(|e| e.to_string())?;
            record["pending"] =
                json!({"deviceId":device_id,"deviceToken":format!("dsh-dev.{device_id}.{secret}")});
            write_record(&record_path, &record)?;
        }
        let result = self.exchange_admin_session(&ExchangeAdminSessionArgs {
            endpoint_url: service.endpoint_url.clone(),
            ca_cert_pem: service.ca_cert_pem.clone(),
            server_cert_sha256: service.server_cert_sha256.clone(),
            mode: if resuming { "exchange" } else { "first_admin" }.into(),
            device_token: token,
            body: completion,
        })?;
        if let Some(mut enrollment) = result.enrollment {
            if let Some(obj) = enrollment.as_object_mut() {
                obj.remove("adminSession");
            }
            record["enrollment"] = enrollment;
            record["pending"] = Value::Null;
        }
        record["connection"] = serde_json::to_value(&target).map_err(|e| e.to_string())?;
        record["disconnected"] = json!(false);
        if let Err(error) = write_record(&record_path, &record) {
            self.clear_session(Some(&service.tenant_id));
            return Err(error);
        }
        Ok(
            json!({"session":result.session,"endpointUrl":service.endpoint_url,"caCertPem":service.ca_cert_pem,"serverCertSha256":service.server_cert_sha256,"enrollment":record["enrollment"]}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unresolved_connection_is_retried_but_explicit_disconnect_is_respected() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let record = broker.broker_dir.join("device-test.json");
        write_record(&record, &json!({"disconnected": false})).unwrap();
        assert!(!broker.restore_registered_connections());
        write_record(&record, &json!({"disconnected": true})).unwrap();
        assert!(broker.restore_registered_connections());
    }

    #[test]
    fn ssh_args_reject_remote_shell_syntax() {
        for value in ["alice;env", "-root", "bob\n", "a b", "$(id)", "x/../y"] {
            assert!(ssh_token(value).is_err());
        }
        assert!(ssh_nonce("-vA12345678901234567890123456789").is_ok());
        assert!(ssh_nonce("abc;echo shell data").is_err());
        assert_eq!(ssh_token("N0nce-1_2.3").unwrap(), "N0nce-1_2.3");
    }
}
