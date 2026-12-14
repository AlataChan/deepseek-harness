//! First-device setup and resilient saved-connection recovery across a pinned SSH transport.
//! Cloud SSH identity files authenticate transport only. Device proof requires a Secure Enclave signature.
use super::*;
#[path = "cloud_dingtalk.rs"]
pub mod cloud_dingtalk;
#[path = "cloud_feishu.rs"]
pub mod cloud_feishu;
#[path = "cloud_model.rs"]
pub mod cloud_model;
#[path = "cloud_web_search.rs"]
pub mod cloud_web_search;
use std::net::{TcpListener, TcpStream};
use std::time::Instant;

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

/// Bounded exponential retry backoff schedule in seconds for transient connection failures.
const RECONNECT_BACKOFF_SECS: &[u64] = &[2, 4, 8, 16, 30, 60];

#[cfg(target_os = "macos")]
fn prompt_cloud_ingress_secret(org: &str, app_id: &str, dingtalk: bool) -> Result<String, String> {
    use std::ffi::{CStr, CString};
    extern "C" {
        fn dsh_choose_cloud_ingress_secret(
            org: *const libc::c_char,
            app_id: *const libc::c_char,
            dingtalk: libc::c_int,
        ) -> *mut libc::c_char;
    }
    let name = CString::new(org).map_err(|_| "Invalid organization")?;
    let app = CString::new(app_id).map_err(|_| "Invalid application identifier")?;
    unsafe {
        let ptr = dsh_choose_cloud_ingress_secret(name.as_ptr(), app.as_ptr(), i32::from(dingtalk));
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
fn prompt_cloud_ingress_secret(_: &str, _: &str, _: bool) -> Result<String, String> {
    Err("Native macOS required".into())
}

/// Select an existing local organization by its transport trust settings.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedLinuxArgs {
    pub tenant_id: String,
    pub endpoint_url: String,
    pub server_cert_sha256: String,
}

/// Request live or cached saved-Linux connection status, optionally triggering an immediate reconnect.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedLinuxStatusArgs {
    #[serde(default)]
    pub connection: Option<SavedLinuxArgs>,
    #[serde(default)]
    pub reconnect: Option<bool>,
}

/// Explicit, redacted transport and trust state of a saved Linux connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SavedLinuxConnectionState {
    Connected,
    Reconnecting,
    ServiceUnavailable,
    Disconnected,
    DeviceRevoked,
    TrustChanged,
    KeyUnavailable,
}

/// Redacted live status of a saved Linux connection, keeping transport health and admin session independent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedLinuxConnectionStatus {
    pub tenant_id: String,
    pub organization_name: String,
    pub endpoint_url: String,
    pub server_cert_sha256: String,
    pub first_admin_member_id: String,
    pub host: String,
    pub port: u16,
    pub ssh_user: String,
    pub key_name: String,
    pub state: SavedLinuxConnectionState,
    pub reason_code: Option<String>,
    pub recovery_action: Option<String>,
    pub disconnected: bool,
    pub tunnel_alive: bool,
    pub service_reachable: bool,
    pub admin_session_active: bool,
    pub admin_session_expires_at: Option<String>,
    pub in_flight: bool,
    pub next_retry_in_ms: Option<u64>,
    pub last_checked_at_ms: Option<u64>,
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

    fn key_name(&self) -> String {
        self.identity
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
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
struct SlotRuntime {
    in_flight: bool,
    disconnect_gen: u64,
    consecutive_failures: u32,
    next_retry_at: Option<Instant>,
    last_status: Option<SavedLinuxConnectionStatus>,
}

#[derive(Default)]
struct ConnectionSlot {
    runtime: Mutex<SlotRuntime>,
    done: Condvar,
}

trait SavedConnectionDriver: Send + Sync {
    fn validate_identity(&self, path: &Path) -> Result<(), String>;
    fn verify_host_key(&self, broker: &AdminBroker, host: &str, port: u16) -> Result<(), String>;
    fn tunnel_is_alive(&self, broker: &AdminBroker, key: &str) -> Result<bool, String>;
    fn open_tunnel(
        &self,
        broker: &AdminBroker,
        key: &str,
        target: &BootstrapTarget,
        remote_port: u16,
        saved: &Value,
    ) -> Result<String, String>;
    fn drop_tunnel(&self, broker: &AdminBroker, key: &str);
    fn pinned_post(
        &self,
        broker: &AdminBroker,
        endpoint_url: &str,
        path: &str,
        ca_cert_pem: &str,
        server_cert_sha256: &str,
        authorization: Option<&str>,
        body: &Value,
    ) -> Result<AdminBrokerApiResponse, String>;
}

struct SystemSavedConnectionDriver;

impl SavedConnectionDriver for SystemSavedConnectionDriver {
    fn validate_identity(&self, path: &Path) -> Result<(), String> {
        validate_identity_file(path)
    }

    fn verify_host_key(&self, broker: &AdminBroker, host: &str, port: u16) -> Result<(), String> {
        broker.assert_host_key_pinned_and_matching(host, port)
    }

    fn tunnel_is_alive(&self, broker: &AdminBroker, key: &str) -> Result<bool, String> {
        let mut tunnels = locked(&broker.bootstrap.tunnels)?;
        let alive = match tunnels.get_mut(key) {
            Some(tunnel) => match tunnel.0.try_wait() {
                Ok(None) => true,
                Ok(Some(_)) | Err(_) => false,
            },
            None => false,
        };
        if !alive {
            tunnels.remove(key);
        }
        Ok(alive)
    }

    fn open_tunnel(
        &self,
        broker: &AdminBroker,
        key: &str,
        target: &BootstrapTarget,
        remote_port: u16,
        saved: &Value,
    ) -> Result<String, String> {
        let port = saved["connection"]["service"]["endpointUrl"]
            .as_str()
            .and_then(|value| tauri::Url::parse(value).ok())
            .and_then(|url| url.port())
            .unwrap_or(0);
        let child = broker.bootstrap_tunnel(target, remote_port, port)?;
        let endpoint = child.1.clone();
        locked(&broker.bootstrap.tunnels)?.insert(key.to_owned(), child);
        Ok(endpoint)
    }

    fn drop_tunnel(&self, broker: &AdminBroker, key: &str) {
        if let Ok(mut tunnels) = broker.bootstrap.tunnels.lock() {
            tunnels.remove(key);
        }
    }

    fn pinned_post(
        &self,
        broker: &AdminBroker,
        endpoint_url: &str,
        path: &str,
        ca_cert_pem: &str,
        server_cert_sha256: &str,
        authorization: Option<&str>,
        body: &Value,
    ) -> Result<AdminBrokerApiResponse, String> {
        broker.tls13_pinned_post(
            endpoint_url,
            path,
            ca_cert_pem,
            server_cert_sha256,
            authorization,
            body,
        )
    }
}

pub(super) struct BootstrapState {
    keys: Mutex<HashMap<String, PathBuf>>,
    targets: Mutex<HashMap<String, BootstrapTarget>>,
    tunnels: Mutex<HashMap<String, Tunnel>>,
    enrollment_lock: Mutex<()>,
    slots: Mutex<HashMap<String, Arc<ConnectionSlot>>>,
    monitor_wake: Arc<(Mutex<u64>, Condvar)>,
    driver: Mutex<Arc<dyn SavedConnectionDriver>>,
}

impl Default for BootstrapState {
    fn default() -> Self {
        Self {
            keys: Mutex::new(HashMap::new()),
            targets: Mutex::new(HashMap::new()),
            tunnels: Mutex::new(HashMap::new()),
            enrollment_lock: Mutex::new(()),
            slots: Mutex::new(HashMap::new()),
            monitor_wake: Arc::new((Mutex::new(0), Condvar::new())),
            driver: Mutex::new(Arc::new(SystemSavedConnectionDriver)),
        }
    }
}

fn locked<T>(value: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>, String> {
    value
        .lock()
        .map_err(|_| "Native onboarding state unavailable".into())
}

fn backoff_for_failures(failures: u32) -> Duration {
    if failures == 0 {
        return Duration::from_secs(0);
    }
    let index = (failures.saturating_sub(1) as usize).min(RECONNECT_BACKOFF_SECS.len() - 1);
    Duration::from_secs(RECONNECT_BACKOFF_SECS[index])
}

fn validate_identity_file(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("SSH_IDENTITY_MISSING: saved SSH key path is invalid".into());
    }
    let info = fs::metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            "SSH_IDENTITY_MISSING: saved SSH key file was not found".to_owned()
        } else {
            format!("SSH_IDENTITY_UNREADABLE: {err}")
        }
    })?;
    if !info.is_file() {
        return Err("SSH_IDENTITY_MISSING: saved SSH key path is not a regular file".into());
    }
    #[cfg(unix)]
    if info.permissions().mode() & 0o077 != 0 {
        return Err(
            "SSH_IDENTITY_PERMISSIONS: choose a private SSH identity readable only by your account (0600)"
                .into(),
        );
    }
    fs::File::open(path).map_err(|err| format!("SSH_IDENTITY_UNREADABLE: {err}"))?;
    Ok(())
}

fn is_trust_error(error: &str) -> bool {
    error.contains("TLS_PIN_MISMATCH")
        || error.contains("HOST_KEY_MISMATCH")
        || error.contains("HOST_KEY_UNTRUSTED")
        || error.contains("HTTPS_ORGANIZATION_MISMATCH")
        || error.contains("UNABLE_TO_VERIFY")
        || error.contains("DEPTH_ZERO_SELF_SIGNED_CERT")
        || error.contains("SELF_SIGNED_CERT")
        || error.contains("CERT_HAS_EXPIRED")
        || error.contains("ERR_TLS_CERT_ALTNAME_INVALID")
}

fn is_timeout_error(error: &str) -> bool {
    error.contains("TLS_TIMEOUT") || error.contains("SSH_TUNNEL_TIMEOUT") || error.contains("timed out")
}

fn extract_error_code(error: &str, fallback: &str) -> String {
    let head = error.split(':').next().unwrap_or(error).trim();
    if !head.is_empty()
        && head.len() <= 64
        && head
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        head.to_owned()
    } else {
        fallback.to_owned()
    }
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
        take_native_string(unsafe { dsh_choose_bootstrap_file(1) })
            .map(PathBuf::from)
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

struct ProbeOutcome {
    status: SavedLinuxConnectionStatus,
    retryable: bool,
}

impl AdminBroker {
    fn connection_driver(&self) -> Arc<dyn SavedConnectionDriver> {
        self.bootstrap
            .driver
            .lock()
            .map(|guard| Arc::clone(&*guard))
            .unwrap_or_else(|_| Arc::new(SystemSavedConnectionDriver))
    }

    #[cfg(test)]
    fn set_saved_connection_driver(&self, driver: Arc<dyn SavedConnectionDriver>) {
        if let Ok(mut guard) = self.bootstrap.driver.lock() {
            *guard = driver;
        }
    }

    fn connection_slot(&self, key: &str) -> Result<Arc<ConnectionSlot>, String> {
        let mut slots = locked(&self.bootstrap.slots)?;
        Ok(Arc::clone(
            slots
                .entry(key.to_owned())
                .or_insert_with(|| Arc::new(ConnectionSlot::default())),
        ))
    }

    fn wake_connection_monitor(&self) {
        let (lock, cvar) = &*self.bootstrap.monitor_wake;
        if let Ok(mut seq) = lock.lock() {
            *seq = seq.wrapping_add(1);
            cvar.notify_all();
        }
    }

    fn build_saved_status(
        &self,
        target: &BootstrapTarget,
        service: &Service,
        state: SavedLinuxConnectionState,
        reason_code: Option<String>,
        recovery_action: Option<String>,
        disconnected: bool,
        tunnel_alive: bool,
        service_reachable: bool,
        in_flight: bool,
        next_retry_in_ms: Option<u64>,
    ) -> SavedLinuxConnectionStatus {
        let session = self.session_status(&service.tenant_id);
        SavedLinuxConnectionStatus {
            tenant_id: service.tenant_id.clone(),
            organization_name: service.organization_name.clone(),
            endpoint_url: service.endpoint_url.clone(),
            server_cert_sha256: service.server_cert_sha256.clone(),
            first_admin_member_id: service.first_admin_member_id.clone(),
            host: target.host.clone(),
            port: target.port,
            ssh_user: target.ssh_user.clone(),
            key_name: target.key_name(),
            state,
            reason_code,
            recovery_action,
            disconnected,
            tunnel_alive,
            service_reachable,
            admin_session_active: session.is_some(),
            admin_session_expires_at: session.map(|s| s.expires_at),
            in_flight,
            next_retry_in_ms,
            last_checked_at_ms: Some(now_unix_ms()),
        }
    }

    fn refresh_status_overlay(
        &self,
        mut status: SavedLinuxConnectionStatus,
        in_flight: bool,
        next_retry_at: Option<Instant>,
    ) -> SavedLinuxConnectionStatus {
        let session = self.session_status(&status.tenant_id);
        status.admin_session_active = session.is_some();
        status.admin_session_expires_at = session.map(|s| s.expires_at);
        status.in_flight = in_flight;
        status.next_retry_in_ms = next_retry_at.map(|instant| {
            instant
                .saturating_duration_since(Instant::now())
                .as_millis() as u64
        });
        status
    }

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
            validate_identity_file(&path)?;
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
                "ServerAliveInterval=10",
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
        let start = Instant::now();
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

    fn probe_saved_connection_unlocked(
        &self,
        path: &Path,
        key: &str,
    ) -> Result<ProbeOutcome, String> {
        let driver = self.connection_driver();
        let saved = read_record(path)?;
        let target: BootstrapTarget =
            serde_json::from_value(saved["connection"].clone()).map_err(|e| e.to_string())?;
        let service = target
            .service
            .as_ref()
            .ok_or_else(|| "Missing saved endpoint".to_owned())?;
        if self.record_path(service) != path {
            return Err("Invalid saved connection".into());
        }

        if saved["disconnected"] == true {
            driver.drop_tunnel(self, key);
            self.clear_session(Some(&service.tenant_id));
            return Ok(ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::Disconnected,
                    Some("SAVED_CONNECTION_DISCONNECTED".into()),
                    Some("reconnect".into()),
                    true,
                    false,
                    false,
                    false,
                    None,
                ),
                retryable: false,
            });
        }

        let uses_ssh = target.remote_port.is_some();
        if uses_ssh {
            if let Err(err) = driver.validate_identity(&target.identity) {
                if !driver.tunnel_is_alive(self, key).unwrap_or(false) {
                    driver.drop_tunnel(self, key);
                }
                return Ok(ProbeOutcome {
                    status: self.build_saved_status(
                        &target,
                        service,
                        SavedLinuxConnectionState::KeyUnavailable,
                        Some(extract_error_code(&err, "SSH_IDENTITY_UNAVAILABLE")),
                        Some("update_key".into()),
                        false,
                        false,
                        false,
                        false,
                        None,
                    ),
                    retryable: false,
                });
            }
        }

        let mut tunnel_alive = if uses_ssh {
            driver.tunnel_is_alive(self, key).unwrap_or(false)
        } else {
            false
        };

        if let Some(remote_port) = target.remote_port {
            if !tunnel_alive {
                if let Err(err) = driver.verify_host_key(self, &target.host, target.port) {
                    driver.drop_tunnel(self, key);
                    if is_trust_error(&err) {
                        self.clear_session(Some(&service.tenant_id));
                        return Ok(ProbeOutcome {
                            status: self.build_saved_status(
                                &target,
                                service,
                                SavedLinuxConnectionState::TrustChanged,
                                Some(extract_error_code(&err, "HOST_KEY_MISMATCH")),
                                Some("reverify_trust".into()),
                                false,
                                false,
                                false,
                                false,
                                None,
                            ),
                            retryable: false,
                        });
                    }
                    return Ok(ProbeOutcome {
                        status: self.build_saved_status(
                            &target,
                            service,
                            SavedLinuxConnectionState::Reconnecting,
                            Some(extract_error_code(&err, "SSH_HOST_PROBE_FAILED")),
                            Some("reconnect".into()),
                            false,
                            false,
                            false,
                            false,
                            None,
                        ),
                        retryable: true,
                    });
                }

                if let Err(err) = driver.open_tunnel(self, key, &target, remote_port, &saved) {
                    driver.drop_tunnel(self, key);
                    if is_trust_error(&err) {
                        self.clear_session(Some(&service.tenant_id));
                        return Ok(ProbeOutcome {
                            status: self.build_saved_status(
                                &target,
                                service,
                                SavedLinuxConnectionState::TrustChanged,
                                Some(extract_error_code(&err, "HOST_KEY_MISMATCH")),
                                Some("reverify_trust".into()),
                                false,
                                false,
                                false,
                                false,
                                None,
                            ),
                            retryable: false,
                        });
                    }
                    let err_lower = err.to_ascii_lowercase();
                    if err.contains("SSH_IDENTITY") || err_lower.contains("permission denied (publickey") {
                        return Ok(ProbeOutcome {
                            status: self.build_saved_status(
                                &target,
                                service,
                                SavedLinuxConnectionState::KeyUnavailable,
                                Some(extract_error_code(&err, "SSH_IDENTITY_UNAVAILABLE")),
                                Some("update_key".into()),
                                false,
                                false,
                                false,
                                false,
                                None,
                            ),
                            retryable: false,
                        });
                    }
                    return Ok(ProbeOutcome {
                        status: self.build_saved_status(
                            &target,
                            service,
                            SavedLinuxConnectionState::Reconnecting,
                            Some(extract_error_code(&err, "SSH_TUNNEL_FAILED")),
                            Some("reconnect".into()),
                            false,
                            false,
                            false,
                            false,
                            None,
                        ),
                        retryable: true,
                    });
                }
                tunnel_alive = true;
            }
        }

        let classify_transport_failure = |err: &str| -> ProbeOutcome {
            if is_trust_error(err) {
                driver.drop_tunnel(self, key);
                self.clear_session(Some(&service.tenant_id));
                return ProbeOutcome {
                    status: self.build_saved_status(
                        &target,
                        service,
                        SavedLinuxConnectionState::TrustChanged,
                        Some(extract_error_code(err, "TLS_PIN_MISMATCH")),
                        Some("reverify_trust".into()),
                        false,
                        false,
                        false,
                        false,
                        None,
                    ),
                    retryable: false,
                };
            }
            if uses_ssh && is_timeout_error(err) {
                // Drop stalled half-open SSH tunnels (e.g. after macOS sleep/network switch).
                driver.drop_tunnel(self, key);
                return ProbeOutcome {
                    status: self.build_saved_status(
                        &target,
                        service,
                        SavedLinuxConnectionState::Reconnecting,
                        Some("SSH_TUNNEL_STALLED".into()),
                        Some("reconnect".into()),
                        false,
                        false,
                        false,
                        false,
                        None,
                    ),
                    retryable: true,
                };
            }
            let still_alive = if uses_ssh {
                driver.tunnel_is_alive(self, key).unwrap_or(false)
            } else {
                false
            };
            if uses_ssh && !still_alive {
                driver.drop_tunnel(self, key);
                return ProbeOutcome {
                    status: self.build_saved_status(
                        &target,
                        service,
                        SavedLinuxConnectionState::Reconnecting,
                        Some("SSH_TUNNEL_DROPPED".into()),
                        Some("reconnect".into()),
                        false,
                        false,
                        false,
                        false,
                        None,
                    ),
                    retryable: true,
                };
            }
            ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::ServiceUnavailable,
                    Some("SERVICE_UNAVAILABLE".into()),
                    Some("check_service".into()),
                    false,
                    still_alive,
                    false,
                    false,
                    None,
                ),
                retryable: true,
            }
        };

        let cap = match driver.pinned_post(
            self,
            &service.endpoint_url,
            "/v1/admin/capabilities",
            &service.ca_cert_pem,
            &service.server_cert_sha256,
            None,
            &json!({}),
        ) {
            Ok(resp) => resp,
            Err(err) => return Ok(classify_transport_failure(&err)),
        };

        if matches!(cap.status_code, 502 | 503 | 504) {
            let still_alive = if uses_ssh {
                driver.tunnel_is_alive(self, key).unwrap_or(tunnel_alive)
            } else {
                false
            };
            return Ok(ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::ServiceUnavailable,
                    Some("SERVICE_UNAVAILABLE".into()),
                    Some("check_service".into()),
                    false,
                    still_alive,
                    false,
                    false,
                    None,
                ),
                retryable: true,
            });
        }
        if cap.status_code != 200
            || cap.body["capabilities"]["tenantId"] != service.tenant_id
            || cap.body["organizationName"] != service.organization_name
        {
            driver.drop_tunnel(self, key);
            self.clear_session(Some(&service.tenant_id));
            return Ok(ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::TrustChanged,
                    Some("HTTPS_ORGANIZATION_MISMATCH".into()),
                    Some("reverify_trust".into()),
                    false,
                    false,
                    false,
                    false,
                    None,
                ),
                retryable: false,
            });
        }

        let token = saved["enrollment"]["deviceToken"]
            .as_str()
            .or(saved["pending"]["deviceToken"].as_str());
        let Some(token) = token else {
            self.clear_session(Some(&service.tenant_id));
            return Ok(ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::DeviceRevoked,
                    Some("DEVICE_NOT_ENROLLED".into()),
                    Some("reenroll".into()),
                    false,
                    tunnel_alive,
                    true,
                    false,
                    None,
                ),
                retryable: false,
            });
        };

        let org_status = match driver.pinned_post(
            self,
            &service.endpoint_url,
            "/v1/org/status",
            &service.ca_cert_pem,
            &service.server_cert_sha256,
            Some(&format!("Bearer {token}")),
            &json!({}),
        ) {
            Ok(resp) => resp,
            Err(err) => return Ok(classify_transport_failure(&err)),
        };

        if org_status.status_code >= 500 {
            let still_alive = if uses_ssh {
                driver.tunnel_is_alive(self, key).unwrap_or(tunnel_alive)
            } else {
                false
            };
            return Ok(ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::ServiceUnavailable,
                    Some("SERVICE_UNAVAILABLE".into()),
                    Some("check_service".into()),
                    false,
                    still_alive,
                    false,
                    false,
                    None,
                ),
                retryable: true,
            });
        }

        let expected_device = org_status.body["deviceId"] == saved["enrollment"]["device"]["deviceId"]
            || org_status.body["deviceId"] == saved["pending"]["deviceId"];
        let active_device = org_status.status_code == 200
            && org_status.body["memberId"] == service.first_admin_member_id
            && org_status.body["tenantId"] == service.tenant_id
            && org_status.body["isHostAdmin"] == true
            && expected_device;

        if !active_device {
            self.clear_session(Some(&service.tenant_id));
            let reason = org_status
                .body
                .get("code")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("DEVICE_REVOKED")
                .to_owned();
            return Ok(ProbeOutcome {
                status: self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::DeviceRevoked,
                    Some(reason),
                    Some("reenroll".into()),
                    false,
                    tunnel_alive,
                    true,
                    false,
                    None,
                ),
                retryable: false,
            });
        }

        Ok(ProbeOutcome {
            status: self.build_saved_status(
                &target,
                service,
                SavedLinuxConnectionState::Connected,
                None,
                None,
                false,
                tunnel_alive,
                true,
                false,
                None,
            ),
            retryable: false,
        })
    }

    /// Run at most one in-flight restore/health check per saved connection path.
    fn restore_saved_connection_single_flight(
        &self,
        path: &Path,
        force_now: bool,
    ) -> Result<SavedLinuxConnectionStatus, String> {
        let key = path.to_string_lossy().into_owned();
        let slot = self.connection_slot(&key)?;

        let start_gen = {
            let mut rt = locked(&slot.runtime)?;
            while rt.in_flight {
                rt = slot
                    .done
                    .wait(rt)
                    .map_err(|_| "Native onboarding state unavailable".to_owned())?;
                if let Some(status) = rt.last_status.clone() {
                    return Ok(self.refresh_status_overlay(status, false, rt.next_retry_at));
                }
            }
            if !force_now {
                if let Some(last) = rt.last_status.as_ref() {
                    match last.state {
                        SavedLinuxConnectionState::Disconnected
                        | SavedLinuxConnectionState::DeviceRevoked
                        | SavedLinuxConnectionState::TrustChanged
                        | SavedLinuxConnectionState::KeyUnavailable => {
                            return Ok(self.refresh_status_overlay(
                                last.clone(),
                                false,
                                rt.next_retry_at,
                            ));
                        }
                        SavedLinuxConnectionState::Reconnecting
                        | SavedLinuxConnectionState::ServiceUnavailable => {
                            if let Some(next_at) = rt.next_retry_at {
                                if Instant::now() < next_at {
                                    return Ok(self.refresh_status_overlay(
                                        last.clone(),
                                        false,
                                        Some(next_at),
                                    ));
                                }
                            }
                        }
                        SavedLinuxConnectionState::Connected => {}
                    }
                }
            }
            rt.in_flight = true;
            rt.disconnect_gen
        };

        struct InFlightReset<'a> {
            slot: &'a ConnectionSlot,
            armed: bool,
        }
        impl Drop for InFlightReset<'_> {
            fn drop(&mut self) {
                if self.armed {
                    if let Ok(mut rt) = self.slot.runtime.lock() {
                        rt.in_flight = false;
                        self.slot.done.notify_all();
                    }
                }
            }
        }
        let mut reset_guard = InFlightReset {
            slot: &slot,
            armed: true,
        };

        let result = self.probe_saved_connection_unlocked(path, &key);

        let mut rt = locked(&slot.runtime)?;
        rt.in_flight = false;
        reset_guard.armed = false;

        match result {
            Ok(outcome) => {
                // Guard against a manual disconnect racing with an in-flight restore.
                let raced_disconnect = rt.disconnect_gen != start_gen
                    || read_record(path).is_ok_and(|rec| rec["disconnected"] == true);
                if raced_disconnect && outcome.status.state != SavedLinuxConnectionState::Disconnected {
                    self.connection_driver().drop_tunnel(self, &key);
                    self.clear_session(Some(&outcome.status.tenant_id));
                    let mut disconnected_status = outcome.status;
                    disconnected_status.state = SavedLinuxConnectionState::Disconnected;
                    disconnected_status.reason_code = Some("SAVED_CONNECTION_DISCONNECTED".into());
                    disconnected_status.recovery_action = Some("reconnect".into());
                    disconnected_status.disconnected = true;
                    disconnected_status.tunnel_alive = false;
                    disconnected_status.service_reachable = false;
                    disconnected_status.admin_session_active = false;
                    disconnected_status.admin_session_expires_at = None;
                    disconnected_status.next_retry_in_ms = None;
                    rt.consecutive_failures = 0;
                    rt.next_retry_at = None;
                    rt.last_status = Some(disconnected_status.clone());
                    slot.done.notify_all();
                    return Ok(disconnected_status);
                }

                if outcome.retryable {
                    rt.consecutive_failures = rt.consecutive_failures.saturating_add(1);
                    let delay = backoff_for_failures(rt.consecutive_failures);
                    let next_at = Instant::now() + delay;
                    rt.next_retry_at = Some(next_at);
                    let mut status = outcome.status;
                    status.next_retry_in_ms = Some(delay.as_millis() as u64);
                    rt.last_status = Some(status.clone());
                    slot.done.notify_all();
                    Ok(status)
                } else {
                    rt.consecutive_failures = 0;
                    rt.next_retry_at = None;
                    let status = outcome.status;
                    rt.last_status = Some(status.clone());
                    slot.done.notify_all();
                    Ok(status)
                }
            }
            Err(err) => {
                slot.done.notify_all();
                Err(err)
            }
        }
    }

    fn next_monitor_wait_duration(&self) -> Duration {
        let default_wait = Duration::from_secs(10);
        let Ok(slots) = self.bootstrap.slots.lock() else {
            return default_wait;
        };
        let now = Instant::now();
        let mut earliest = default_wait;
        for slot in slots.values() {
            if let Ok(rt) = slot.runtime.lock() {
                if let Some(next_at) = rt.next_retry_at {
                    let remaining = next_at.saturating_duration_since(now);
                    if remaining < earliest {
                        earliest = remaining.max(Duration::from_millis(250));
                    }
                }
            }
        }
        earliest
    }

    /// Keep saved SSH forwarding and reachability monitored across sleep, network changes, and offline startup.
    pub fn monitor_registered_connections(self: &Arc<Self>) {
        let owner = Arc::downgrade(self);
        thread::spawn(move || {
            let mut last_seq = 0u64;
            while let Some(broker) = owner.upgrade() {
                let _ = broker.restore_registered_connections();
                let wait = broker.next_monitor_wait_duration();
                let wake = Arc::clone(&broker.bootstrap.monitor_wake);
                drop(broker);
                let (lock, cvar) = &*wake;
                if let Ok(guard) = lock.lock() {
                    if *guard == last_seq {
                        let (guard, _) = cvar
                            .wait_timeout(guard, wait)
                            .unwrap_or_else(|e| e.into_inner());
                        last_seq = *guard;
                    } else {
                        last_seq = *guard;
                    }
                };
            }
        });
    }

    fn restore_registered_connections(&self) -> bool {
        let Ok(entries) = fs::read_dir(&self.broker_dir) else {
            return false;
        };
        let mut all_healthy = true;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("device-") || !name.ends_with(".json") {
                continue;
            }
            match self.restore_saved_connection_single_flight(&entry.path(), false) {
                Ok(status) => {
                    if matches!(
                        status.state,
                        SavedLinuxConnectionState::Reconnecting
                            | SavedLinuxConnectionState::ServiceUnavailable
                    ) {
                        all_healthy = false;
                    }
                }
                Err(error) => {
                    all_healthy = false;
                    eprintln!("Octopus Linux connection needs attention: {error}");
                }
            }
        }
        all_healthy
    }

    fn primary_saved_linux_record(&self) -> Result<Option<(PathBuf, Value, BootstrapTarget)>, String> {
        let mut fallback: Option<(PathBuf, Value, BootstrapTarget)> = None;
        for entry in fs::read_dir(&self.broker_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("device-") || !name.ends_with(".json") {
                continue;
            }
            let Ok(record) = read_record(&entry.path()) else {
                continue;
            };
            let Some(settings) = record.get("connection") else {
                continue;
            };
            let Ok(target) = serde_json::from_value::<BootstrapTarget>(settings.clone()) else {
                continue;
            };
            let Some(service) = target.service.as_ref() else {
                continue;
            };
            if self.record_path(service) != entry.path() {
                continue;
            }
            if record["disconnected"] != true && record["enrollment"].is_object() {
                return Ok(Some((entry.path(), record, target)));
            }
            if fallback.is_none() {
                fallback = Some((entry.path(), record, target));
            }
        }
        Ok(fallback)
    }

    /// Return redacted live status for a saved Linux connection, optionally forcing an immediate reconnect.
    pub fn saved_linux_status(
        &self,
        args: SavedLinuxStatusArgs,
    ) -> Result<Option<SavedLinuxConnectionStatus>, String> {
        let found = match args.connection {
            Some(conn) => match self.saved_linux_record(&conn) {
                Ok(item) => Some(item),
                Err(err) if err == "SAVED_ADMIN_DEVICE_NOT_FOUND" => None,
                Err(err) => return Err(err),
            },
            None => self.primary_saved_linux_record()?,
        };
        let Some((path, record, target)) = found else {
            return Ok(None);
        };
        let Some(service) = target.service.as_ref() else {
            return Ok(None);
        };
        let key = path.to_string_lossy().into_owned();
        if args.reconnect == Some(true) {
            return self
                .restore_saved_connection_single_flight(&path, true)
                .map(Some);
        }

        let slot = self.connection_slot(&key)?;
        {
            let rt = locked(&slot.runtime)?;
            if rt.in_flight {
                let status = rt.last_status.clone().unwrap_or_else(|| {
                    self.build_saved_status(
                        &target,
                        service,
                        SavedLinuxConnectionState::Reconnecting,
                        Some("RECONNECTING".into()),
                        Some("reconnect".into()),
                        record["disconnected"] == true,
                        false,
                        false,
                        true,
                        None,
                    )
                });
                return Ok(Some(self.refresh_status_overlay(status, true, rt.next_retry_at)));
            }
            if let Some(status) = rt.last_status.clone() {
                let due = rt
                    .next_retry_at
                    .is_some_and(|instant| Instant::now() >= instant);
                let next_at = rt.next_retry_at;
                drop(rt);
                if due {
                    self.wake_connection_monitor();
                }
                return Ok(Some(self.refresh_status_overlay(status, false, next_at)));
            }
        }

        // First status read on cold start before background monitor finishes: evaluate single-flight.
        self.restore_saved_connection_single_flight(&path, false)
            .map(Some)
    }

    /// Explicitly reconnect a saved Linux connection (clearing any prior manual disconnect and backoff).
    pub fn reconnect_saved_linux(
        &self,
        args: SavedLinuxArgs,
    ) -> Result<SavedLinuxConnectionStatus, String> {
        let (path, mut record, _) = self.saved_linux_record(&args)?;
        if record["disconnected"] == true {
            record["disconnected"] = json!(false);
            write_record(&path, &record)?;
        }
        let key = path.to_string_lossy().into_owned();
        let slot = self.connection_slot(&key)?;
        {
            let mut rt = locked(&slot.runtime)?;
            rt.consecutive_failures = 0;
            rt.next_retry_at = None;
        }
        self.wake_connection_monitor();
        self.restore_saved_connection_single_flight(&path, true)
    }

    /// Replace an inaccessible or insecure SSH identity file on a saved Linux connection via native file selection.
    pub fn update_saved_linux_key(
        &self,
        args: SavedLinuxArgs,
    ) -> Result<SavedLinuxConnectionStatus, String> {
        self.require_isolated()?;
        let (path, mut record, mut target) = self.saved_linux_record(&args)?;
        #[cfg(target_os = "macos")]
        let selected = take_native_string(unsafe { dsh_choose_bootstrap_file(0) })
            .ok_or_else(|| "SSH_KEY_SELECTION_CANCELLED".to_owned())?;
        #[cfg(not(target_os = "macos"))]
        let selected: String = return Err("Native macOS file selection required".into());

        let new_identity = fs::canonicalize(selected).map_err(|e| e.to_string())?;
        validate_identity_file(&new_identity)?;
        target.identity = new_identity;
        record["connection"] = serde_json::to_value(&target).map_err(|e| e.to_string())?;
        record["disconnected"] = json!(false);
        write_record(&path, &record)?;

        let key = path.to_string_lossy().into_owned();
        self.connection_driver().drop_tunnel(self, &key);
        let slot = self.connection_slot(&key)?;
        {
            let mut rt = locked(&slot.runtime)?;
            rt.consecutive_failures = 0;
            rt.next_retry_at = None;
            rt.last_status = None;
        }
        self.wake_connection_monitor();
        self.restore_saved_connection_single_flight(&path, true)
    }

    /// Upgrade an existing saved Linux server using the signed offline Linux package flow without re-entering host/key.
    pub fn install_saved_linux(&self, args: SavedLinuxArgs) -> Result<(), String> {
        self.require_isolated()?;
        let _guard = locked(&self.bootstrap.enrollment_lock)?;
        let (path, record, mut target) = self.saved_linux_record(&args)?;
        if record["disconnected"] == true {
            return Err("SAVED_CONNECTION_DISCONNECTED".into());
        }
        validate_identity_file(&target.identity)?;
        self.assert_host_key_pinned_and_matching(&target.host, target.port)?;
        let service = target
            .service
            .clone()
            .ok_or_else(|| "SAVED_ADMIN_DEVICE_NOT_FOUND".to_owned())?;
        target.state = "installed".into();
        target.install_organization = Some(service.organization_name.clone());
        target.install_tenant = Some(service.tenant_id.clone());
        let id = Uuid::new_v4().to_string();
        locked(&self.bootstrap.targets)?.insert(id.clone(), target);
        let result = self.install_discovered_linux(&id, &service.organization_name);
        locked(&self.bootstrap.targets)?.remove(&id);
        if result.is_ok() {
            let key = path.to_string_lossy().into_owned();
            if let Ok(slot) = self.connection_slot(&key) {
                if let Ok(mut rt) = slot.runtime.lock() {
                    rt.consecutive_failures = 0;
                    rt.next_retry_at = None;
                }
            }
            self.wake_connection_monitor();
        }
        result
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
        validate_identity_file(&identity)?;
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
                    && service
                        .server_cert_sha256
                        .eq_ignore_ascii_case(&args.server_cert_sha256)
                    && self.record_path(service) == entry.path()
                {
                    return Ok((entry.path(), record, target));
                }
            }
        }
        Err("SAVED_ADMIN_DEVICE_NOT_FOUND".into())
    }

    fn verify_cloud_ingress_admin(&self, record: &Value, service: &Service) -> Result<Value, String> {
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
    }

    fn run_cloud_ingress_helper(
        &self,
        target: &BootstrapTarget,
        command: String,
        request: Value,
        writes_settings: bool,
        map_error: impl FnOnce(&str, bool) -> String,
    ) -> Result<Value, String> {
        self.assert_host_key_pinned_and_matching(&target.host, target.port)?;
        let mut child = self
            .bootstrap_ssh_command(target)?
            .arg("--")
            .arg(target.destination())
            .arg(command)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| "connection_or_service_error")?;
        let sent = serde_json::to_writer(child.stdin.take().ok_or("SSH_STDIN_UNAVAILABLE")?, &request);
        drop(request);
        let (output, stderr, status) = wait_child_with_timeout_draining(child, Duration::from_secs(120))
            .map_err(|_| "uncertain_apply")?;
        if sent.is_err() {
            return Err("connection_or_service_error".into());
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(output.trim()) {
            if status == 0 && parsed.get("ok") == Some(&Value::Bool(true)) {
                return Ok(parsed);
            }
            if let Some(code) = parsed.get("code").and_then(Value::as_str) {
                let rolled_back = parsed.get("rolledBack").and_then(Value::as_bool).unwrap_or(false);
                return Err(map_error(code, rolled_back));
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
        Err(if writes_settings { "uncertain_apply" } else { "connection_or_service_error" }.into())
    }

    /// Resume an enrolled device using its saved transport and a fresh native signing challenge.
    pub fn resume_saved_linux(&self, args: SavedLinuxArgs) -> Result<Value, String> {
        self.require_isolated()?;
        let (path, record, mut target) = self.saved_linux_record(&args)?;
        if record["disconnected"] == true {
            return Err("SAVED_CONNECTION_DISCONNECTED".into());
        }
        let status = self.restore_saved_connection_single_flight(&path, true)?;
        match status.state {
            SavedLinuxConnectionState::Connected => {}
            SavedLinuxConnectionState::Disconnected => {
                return Err("SAVED_CONNECTION_DISCONNECTED".into());
            }
            SavedLinuxConnectionState::KeyUnavailable => {
                return Err(status
                    .reason_code
                    .unwrap_or_else(|| "SSH_IDENTITY_UNAVAILABLE".into()));
            }
            SavedLinuxConnectionState::TrustChanged => {
                return Err(status
                    .reason_code
                    .unwrap_or_else(|| "TRUST_CHANGED".into()));
            }
            SavedLinuxConnectionState::DeviceRevoked => {
                return Err(status
                    .reason_code
                    .unwrap_or_else(|| "DEVICE_REVOKED".into()));
            }
            SavedLinuxConnectionState::ServiceUnavailable => {
                return Err("SERVICE_UNAVAILABLE".into());
            }
            SavedLinuxConnectionState::Reconnecting => {
                return Err(status
                    .reason_code
                    .unwrap_or_else(|| "TRANSPORT_UNAVAILABLE".into()));
            }
        }
        let service = target
            .service
            .as_ref()
            .ok_or("Missing saved organization")?;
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
        let (path, mut record, target) = self.saved_linux_record(&args)?;
        record["disconnected"] = json!(true);
        write_record(&path, &record)?;

        let key = path.to_string_lossy().into_owned();
        self.connection_driver().drop_tunnel(self, &key);
        self.clear_session(Some(&args.tenant_id));

        let slot = self.connection_slot(&key)?;
        {
            let mut rt = locked(&slot.runtime)?;
            rt.disconnect_gen = rt.disconnect_gen.wrapping_add(1);
            rt.consecutive_failures = 0;
            rt.next_retry_at = None;
            if let Some(service) = target.service.as_ref() {
                rt.last_status = Some(self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::Disconnected,
                    Some("SAVED_CONNECTION_DISCONNECTED".into()),
                    Some("reconnect".into()),
                    true,
                    false,
                    false,
                    false,
                    None,
                ));
            }
        }
        self.wake_connection_monitor();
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
        let key = record_path.to_string_lossy().into_owned();
        if let Ok(slot) = self.connection_slot(&key) {
            if let Ok(mut rt) = slot.runtime.lock() {
                rt.consecutive_failures = 0;
                rt.next_retry_at = None;
                rt.last_status = Some(self.build_saved_status(
                    &target,
                    service,
                    SavedLinuxConnectionState::Connected,
                    None,
                    None,
                    false,
                    target.remote_port.is_some(),
                    true,
                    false,
                    None,
                ));
            }
        }
        self.wake_connection_monitor();
        Ok(
            json!({"session":result.session,"endpointUrl":service.endpoint_url,"caCertPem":service.ca_cert_pem,"serverCertSha256":service.server_cert_sha256,"enrollment":record["enrollment"]}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    struct FakeSavedDriver {
        identity_result: Mutex<Result<(), String>>,
        host_key_result: Mutex<Result<(), String>>,
        tunnel_alive: Mutex<bool>,
        open_tunnel_result: Mutex<Result<String, String>>,
        capabilities_result: Mutex<Result<AdminBrokerApiResponse, String>>,
        org_status_result: Mutex<Result<AdminBrokerApiResponse, String>>,
        open_tunnel_calls: AtomicUsize,
        host_key_calls: AtomicUsize,
        drop_tunnel_calls: AtomicUsize,
        probe_delay_ms: AtomicUsize,
    }

    impl FakeSavedDriver {
        fn healthy() -> Self {
            Self {
                identity_result: Mutex::new(Ok(())),
                host_key_result: Mutex::new(Ok(())),
                tunnel_alive: Mutex::new(false),
                open_tunnel_result: Mutex::new(Ok("https://127.0.0.1:49443".into())),
                capabilities_result: Mutex::new(Ok(AdminBrokerApiResponse {
                    status_code: 200,
                    body: json!({
                        "organizationName": "Green Eco NGO",
                        "capabilities": { "tenantId": "tenant-a" }
                    }),
                })),
                org_status_result: Mutex::new(Ok(AdminBrokerApiResponse {
                    status_code: 200,
                    body: json!({
                        "tenantId": "tenant-a",
                        "memberId": "host-admin",
                        "deviceId": "dev-mac-1",
                        "isHostAdmin": true
                    }),
                })),
                open_tunnel_calls: AtomicUsize::new(0),
                host_key_calls: AtomicUsize::new(0),
                drop_tunnel_calls: AtomicUsize::new(0),
                probe_delay_ms: AtomicUsize::new(0),
            }
        }
    }

    impl SavedConnectionDriver for FakeSavedDriver {
        fn validate_identity(&self, _path: &Path) -> Result<(), String> {
            self.identity_result.lock().unwrap().clone()
        }

        fn verify_host_key(&self, _broker: &AdminBroker, _host: &str, _port: u16) -> Result<(), String> {
            self.host_key_calls.fetch_add(1, Ordering::SeqCst);
            let delay = self.probe_delay_ms.load(Ordering::SeqCst);
            if delay > 0 {
                thread::sleep(Duration::from_millis(delay as u64));
            }
            self.host_key_result.lock().unwrap().clone()
        }

        fn tunnel_is_alive(&self, _broker: &AdminBroker, _key: &str) -> Result<bool, String> {
            Ok(*self.tunnel_alive.lock().unwrap())
        }

        fn open_tunnel(
            &self,
            _broker: &AdminBroker,
            _key: &str,
            _target: &BootstrapTarget,
            _remote_port: u16,
            _saved: &Value,
        ) -> Result<String, String> {
            self.open_tunnel_calls.fetch_add(1, Ordering::SeqCst);
            let res = self.open_tunnel_result.lock().unwrap().clone();
            if res.is_ok() {
                *self.tunnel_alive.lock().unwrap() = true;
            }
            res
        }

        fn drop_tunnel(&self, _broker: &AdminBroker, _key: &str) {
            self.drop_tunnel_calls.fetch_add(1, Ordering::SeqCst);
            *self.tunnel_alive.lock().unwrap() = false;
        }

        fn pinned_post(
            &self,
            _broker: &AdminBroker,
            _endpoint_url: &str,
            path: &str,
            _ca_cert_pem: &str,
            _server_cert_sha256: &str,
            _authorization: Option<&str>,
            _body: &Value,
        ) -> Result<AdminBrokerApiResponse, String> {
            match path {
                "/v1/admin/capabilities" => self.capabilities_result.lock().unwrap().clone(),
                "/v1/org/status" => self.org_status_result.lock().unwrap().clone(),
                other => Err(format!("UNEXPECTED_PATH: {other}")),
            }
        }
    }

    fn seed_saved_enrollment(broker: &AdminBroker, root: &Path, disconnected: bool) -> (PathBuf, SavedLinuxArgs) {
        let key_path = root.join("id_ed25519");
        fs::write(&key_path, "test-key").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).unwrap();
        let pin = "a".repeat(64);
        let service = Service {
            organization_name: "Green Eco NGO".into(),
            tenant_id: "tenant-a".into(),
            first_admin_member_id: "host-admin".into(),
            first_admin_status: "claimed".into(),
            endpoint_url: "https://127.0.0.1:49443".into(),
            ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
            server_cert_sha256: pin.clone(),
        };
        let target = BootstrapTarget {
            host: "cloud.example.org".into(),
            port: 22,
            ssh_user: "octopus".into(),
            identity: key_path,
            state: "installed".into(),
            arch: "x64".into(),
            service: Some(service.clone()),
            install_organization: Some("Green Eco NGO".into()),
            install_tenant: Some("tenant-a".into()),
            remote_port: Some(8444),
        };
        let record_path = broker.record_path(&service);
        write_record(
            &record_path,
            &json!({
                "disconnected": disconnected,
                "wrapped": "dGVzdC13cmFwcGVk",
                "publicKeyFingerprint": "b".repeat(64),
                "connection": target,
                "enrollment": {
                    "tenantId": "tenant-a",
                    "organizationName": "Green Eco NGO",
                    "deviceToken": "dsh-dev.dev-mac-1.secret",
                    "device": { "deviceId": "dev-mac-1" }
                }
            }),
        )
        .unwrap();
        let args = SavedLinuxArgs {
            tenant_id: "tenant-a".into(),
            endpoint_url: "https://127.0.0.1:49443".into(),
            server_cert_sha256: pin,
        };
        (record_path, args)
    }

    #[test]
    fn cold_start_with_saved_enrollment_restores_transport_without_setup_prompts() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let driver = Arc::new(FakeSavedDriver::healthy());
        broker.set_saved_connection_driver(driver.clone());
        let (_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        let status = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args),
                reconnect: None,
            })
            .unwrap()
            .expect("saved status");
        assert_eq!(status.state, SavedLinuxConnectionState::Connected);
        assert!(status.tunnel_alive);
        assert!(status.service_reachable);
        assert!(!status.admin_session_active);
        assert_eq!(status.key_name, "id_ed25519");
        assert_eq!(driver.open_tunnel_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn offline_launch_uses_single_flight_bounded_backoff_and_recovers() {
        let root = tempfile::tempdir().unwrap();
        let broker = Arc::new(AdminBroker::new(root.path(), None).unwrap());
        let driver = Arc::new(FakeSavedDriver::healthy());
        *driver.host_key_result.lock().unwrap() = Err("SSH_HOST_PROBE_FAILED: network unreachable".into());
        driver.probe_delay_ms.store(60, Ordering::SeqCst);
        broker.set_saved_connection_driver(driver.clone());
        let (record_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        // Concurrent reconnect calls MUST coalesce into one single-flight attempt.
        let barrier = Arc::new(Barrier::new(3));
        let mut handles = Vec::new();
        for _ in 0..3 {
            let b = Arc::clone(&broker);
            let p = record_path.clone();
            let bar = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                bar.wait();
                b.restore_saved_connection_single_flight(&p, true).unwrap()
            }));
        }
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(driver.host_key_calls.load(Ordering::SeqCst), 1);
        for st in &results {
            assert_eq!(st.state, SavedLinuxConnectionState::Reconnecting);
            assert!(!st.service_reachable);
            assert!(
                matches!(st.next_retry_in_ms, Some(ms) if (1000..=2000).contains(&ms)),
                "expected bounded initial retry delay ~2000ms, got {:?}",
                st.next_retry_in_ms
            );
        }

        // Verify bounded exponential retry cap reaches 60s and never grows unboundedly.
        assert_eq!(backoff_for_failures(1), Duration::from_secs(2));
        assert_eq!(backoff_for_failures(2), Duration::from_secs(4));
        assert_eq!(backoff_for_failures(5), Duration::from_secs(30));
        assert_eq!(backoff_for_failures(99), Duration::from_secs(60));

        // Network recovers -> reconnect succeeds and clears backoff.
        driver.probe_delay_ms.store(0, Ordering::SeqCst);
        *driver.host_key_result.lock().unwrap() = Ok(());
        let recovered = broker.reconnect_saved_linux(args).unwrap();
        assert_eq!(recovered.state, SavedLinuxConnectionState::Connected);
        assert!(recovered.tunnel_alive);
        assert!(recovered.service_reachable);
        assert_eq!(recovered.next_retry_in_ms, None);
    }

    #[test]
    fn live_ssh_forward_with_service_unavailable_keeps_tunnel_and_never_claims_connected() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let driver = Arc::new(FakeSavedDriver::healthy());
        *driver.capabilities_result.lock().unwrap() =
            Err("TLS_TRANSPORT_ERROR: connect ECONNREFUSED 127.0.0.1:49443".into());
        broker.set_saved_connection_driver(driver.clone());
        let (_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        let status = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args.clone()),
                reconnect: Some(true),
            })
            .unwrap()
            .expect("status");
        assert_eq!(status.state, SavedLinuxConnectionState::ServiceUnavailable);
        assert!(status.tunnel_alive, "healthy SSH forward must stay alive during service restart");
        assert!(!status.service_reachable);
        assert_eq!(status.recovery_action.as_deref(), Some("check_service"));
        assert_eq!(driver.drop_tunnel_calls.load(Ordering::SeqCst), 0);

        // Once the Linux resident service finishes restarting, the existing tunnel transitions to Connected.
        *driver.capabilities_result.lock().unwrap() = Ok(AdminBrokerApiResponse {
            status_code: 200,
            body: json!({
                "organizationName": "Green Eco NGO",
                "capabilities": { "tenantId": "tenant-a" }
            }),
        });
        let recovered = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args),
                reconnect: Some(true),
            })
            .unwrap()
            .expect("recovered");
        assert_eq!(recovered.state, SavedLinuxConnectionState::Connected);
        assert_eq!(driver.open_tunnel_calls.load(Ordering::SeqCst), 1, "reuses existing live SSH tunnel");
    }

    #[test]
    fn explicit_disconnect_persists_across_relaunch_until_explicit_reconnect() {
        let root = tempfile::tempdir().unwrap();
        let broker1 = AdminBroker::new(root.path(), None).unwrap();
        let driver1 = Arc::new(FakeSavedDriver::healthy());
        broker1.set_saved_connection_driver(driver1.clone());
        let (_path, args) = seed_saved_enrollment(&broker1, root.path(), false);

        let initial = broker1
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args.clone()),
                reconnect: Some(true),
            })
            .unwrap()
            .unwrap();
        assert_eq!(initial.state, SavedLinuxConnectionState::Connected);

        broker1.disconnect_saved_linux(args.clone()).unwrap();
        assert_eq!(driver1.drop_tunnel_calls.load(Ordering::SeqCst), 1);

        // Simulated Desktop relaunch with a brand new broker instance pointing to the same data dir.
        let broker2 = AdminBroker::new(root.path(), None).unwrap();
        let driver2 = Arc::new(FakeSavedDriver::healthy());
        broker2.set_saved_connection_driver(driver2.clone());
        assert!(broker2.restore_registered_connections());
        assert_eq!(driver2.open_tunnel_calls.load(Ordering::SeqCst), 0);

        let after_relaunch = broker2
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: None,
                reconnect: None,
            })
            .unwrap()
            .expect("disconnected record still discoverable for one-click reconnect");
        assert_eq!(after_relaunch.state, SavedLinuxConnectionState::Disconnected);
        assert!(after_relaunch.disconnected);
        assert_eq!(after_relaunch.recovery_action.as_deref(), Some("reconnect"));

        // Explicit user reconnect clears disconnected flag and restores saved connection.
        let reconnected = broker2.reconnect_saved_linux(args).unwrap();
        assert_eq!(reconnected.state, SavedLinuxConnectionState::Connected);
        assert!(!reconnected.disconnected);
        assert_eq!(driver2.open_tunnel_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn revoked_device_stops_auto_retry_and_clears_admin_session() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let driver = Arc::new(FakeSavedDriver::healthy());
        *driver.org_status_result.lock().unwrap() = Ok(AdminBrokerApiResponse {
            status_code: 401,
            body: json!({ "code": "DEVICE_REVOKED", "message": "revoked" }),
        });
        broker.set_saved_connection_driver(driver.clone());
        let (_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        let status = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args),
                reconnect: Some(true),
            })
            .unwrap()
            .unwrap();
        assert_eq!(status.state, SavedLinuxConnectionState::DeviceRevoked);
        assert_eq!(status.reason_code.as_deref(), Some("DEVICE_REVOKED"));
        assert_eq!(status.recovery_action.as_deref(), Some("reenroll"));
        assert_eq!(status.next_retry_in_ms, None);
        // Background monitor must NOT auto-retry a revoked device.
        assert!(broker.restore_registered_connections());
    }

    #[test]
    fn host_key_or_tls_pin_mismatch_transitions_to_trust_changed_and_stops_auto_retry() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let driver = Arc::new(FakeSavedDriver::healthy());
        *driver.host_key_result.lock().unwrap() = Err("HOST_KEY_MISMATCH: changed".into());
        broker.set_saved_connection_driver(driver.clone());
        let (_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        let host_mismatch = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args.clone()),
                reconnect: Some(true),
            })
            .unwrap()
            .unwrap();
        assert_eq!(host_mismatch.state, SavedLinuxConnectionState::TrustChanged);
        assert_eq!(host_mismatch.reason_code.as_deref(), Some("HOST_KEY_MISMATCH"));
        assert_eq!(host_mismatch.recovery_action.as_deref(), Some("reverify_trust"));
        assert_eq!(host_mismatch.next_retry_in_ms, None);

        // Now test TLS leaf pin mismatch after SSH succeeds.
        *driver.host_key_result.lock().unwrap() = Ok(());
        *driver.capabilities_result.lock().unwrap() = Err("TLS_PIN_MISMATCH: expected aaa got bbb".into());
        let tls_mismatch = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args),
                reconnect: Some(true),
            })
            .unwrap()
            .unwrap();
        assert_eq!(tls_mismatch.state, SavedLinuxConnectionState::TrustChanged);
        assert_eq!(tls_mismatch.reason_code.as_deref(), Some("TLS_PIN_MISMATCH"));
        assert_eq!(tls_mismatch.recovery_action.as_deref(), Some("reverify_trust"));
        assert!(!tls_mismatch.tunnel_alive);
    }

    #[test]
    fn inaccessible_ssh_key_reports_key_unavailable_without_looping() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let driver = Arc::new(FakeSavedDriver::healthy());
        *driver.identity_result.lock().unwrap() = Err("SSH_IDENTITY_PERMISSIONS: 0644".into());
        broker.set_saved_connection_driver(driver.clone());
        let (_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        let status = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args),
                reconnect: Some(true),
            })
            .unwrap()
            .unwrap();
        assert_eq!(status.state, SavedLinuxConnectionState::KeyUnavailable);
        assert_eq!(status.reason_code.as_deref(), Some("SSH_IDENTITY_PERMISSIONS"));
        assert_eq!(status.recovery_action.as_deref(), Some("update_key"));
        assert_eq!(driver.open_tunnel_calls.load(Ordering::SeqCst), 0);
        assert!(broker.restore_registered_connections());
    }

    #[test]
    fn expired_admin_session_keeps_healthy_saved_connection_connected() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let driver = Arc::new(FakeSavedDriver::healthy());
        broker.set_saved_connection_driver(driver);
        let (_path, args) = seed_saved_enrollment(&broker, root.path(), false);

        {
            let mut guard = broker.sessions.lock().unwrap();
            guard.insert(
                "tenant-a".into(),
                ActiveAdminSession {
                    info: RedactedAdminSessionInfo {
                        session_id: "sess-old".into(),
                        tenant_id: "tenant-a".into(),
                        organization_name: "Green Eco NGO".into(),
                        member_id: "host-admin".into(),
                        device_id: "dev-mac-1".into(),
                        endpoint_url: "https://127.0.0.1:49443".into(),
                        expires_at: "2020-01-01T00:00:00.000Z".into(),
                        grant_generation: 1,
                        register_generation: 1,
                    },
                    ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                    server_cert_sha256: "a".repeat(64),
                    session_token: "dsh-admsess.old.secret".into(),
                },
            );
        }

        let status = broker
            .saved_linux_status(SavedLinuxStatusArgs {
                connection: Some(args),
                reconnect: Some(true),
            })
            .unwrap()
            .unwrap();
        assert_eq!(status.state, SavedLinuxConnectionState::Connected);
        assert!(status.service_reachable);
        assert!(!status.admin_session_active, "expired admin session must not mark transport disconnected");
        assert!(status.admin_session_expires_at.is_none());
    }

    #[test]
    fn unresolved_connection_is_retried_but_explicit_disconnect_is_respected() {
        let root = tempfile::tempdir().unwrap();
        let broker = AdminBroker::new(root.path(), None).unwrap();
        let record = broker.broker_dir.join("device-test.json");
        write_record(&record, &json!({"disconnected": false})).unwrap();
        assert!(!broker.restore_registered_connections());
        let driver = Arc::new(FakeSavedDriver::healthy());
        broker.set_saved_connection_driver(driver);
        let _ = fs::remove_file(&record);
        let (_path, _args) = seed_saved_enrollment(&broker, root.path(), true);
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
