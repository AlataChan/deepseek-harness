//! OS-isolated native desktop administrator broker.
//!
//! Owns short-lived SSH-verified `AdminSession` custody in Rust process memory,
//! per-invocation kernel-verified (`LOCAL_PEERPID` / `SO_PEERCRED`) SSH signing
//! socket proxying, dedicated `known_hosts` host-key pinning, TLS 1.3 leaf-pinned
//! HTTPS transport, and native OS user-present approval confirmation.
//!
//! Neither the local Node companion nor agent shell processes can access the
//! in-memory `AdminSession`, connect to the signing proxy socket, or confirm an
//! approval or rollback decision.

mod linux_install;
mod offline_linux;

pub mod linux_onboarding;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::io::AsRawFd;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};

use crate::hide_child_console;

/// Privileged admin HTTPS paths that ALWAYS require native user-present confirmation.
const CONFIRMATION_REQUIRED_PATHS: &[&str] = &[
    "/v1/org/requests/decide",
    "/v1/org/employees/policy",
    "/v1/org/employees/unpublish",
    "/v1/org/requests/activate",
    "/v1/admin/deployments/activate",
    "/v1/admin/deployments/rollback",
    "/v1/admin/deployments/capabilities/disable",
    "/v1/org/members/remove",
    "/v1/org/devices/revoke",
    "/v1/admin/feishu/group-binding/confirm",
    "/v1/admin/feishu/release",
    "/v1/admin/feishu/participants/confirm",
    "/v1/admin/feishu/participants/revoke",
    "/v1/admin/schedules/create",
    "/v1/admin/schedules/update",
    "/v1/admin/schedules/stop",
    "/v1/admin/schedules/trigger",
    "/v1/admin/schedules/reconcile",
    "/v1/admin/schedules/ceilings/set",
    "/v1/admin/schedules/identities/provision",
    "/v1/admin/schedules/identities/rotate",
    "/v1/admin/schedules/identities/renew",
    "/v1/admin/schedules/identities/disable",
    "/v1/admin/schedules/identities/enable",
    "/v1/admin/schedules/identities/revoke",
    "/v1/admin/schedules/emergency-disable",
    "/v1/admin/dingtalk/route/configure",
    "/v1/admin/dingtalk/participants/confirm",
    "/v1/admin/dingtalk/participants/revoke",
    "/v1/admin/dingtalk/group-binding/confirm",
    "/v1/admin/dingtalk/group-binding/revoke",
    "/v1/admin/connectors/resources/enroll",
    "/v1/admin/connectors/resources/revoke",
    "/v1/admin/connectors/capabilities/disable",
    "/v1/admin/connectors/credentials/bind",
    "/v1/admin/connectors/credentials/revoke",
];

/// Enrolled-device non-host project-owner publication confirmation paths.
/// Strictly separate from host-admin paths: NEVER reads SSH `AdminSession` and grants zero host administration.
const PROJECT_PUBLICATION_CONFIRMATION_PATHS: &[&str] = &[
    "/v1/org/project-publications/decide",
    "/v1/org/project-publications/reconcile",
];

/// Enrolled-device Phase D connector write approval and uncertain reconciliation confirmation paths.
/// Strictly uses action-bound Ed25519 `actionProof`, NEVER reads SSH `AdminSession`, and rejects host-admin paths.
const CONNECTOR_WRITE_CONFIRMATION_PATHS: &[&str] = &[
    "/v1/org/connectors/writes/decide",
    "/v1/org/connectors/writes/reconcile",
];

/// Enrolled-device P2 designated project manager schedule mutation confirmation paths.
/// Strictly uses single-use Ed25519 `actionProof`, NEVER reads SSH `AdminSession`, and rejects host-admin paths.
const PROJECT_SCHEDULE_CONFIRMATION_PATHS: &[&str] = &[
    "/v1/org/projects/schedules/create",
    "/v1/org/projects/schedules/update",
    "/v1/org/projects/schedules/stop",
    "/v1/org/projects/schedules/trigger",
    "/v1/org/projects/schedules/reconcile",
];

/// Non-destructive admin HTTPS paths permitted through the unconfirmed admin API helper.
const ADMIN_READ_OR_SETUP_PATHS: &[&str] = &[
    "/v1/admin/deployments/inspect",
    "/v1/admin/capabilities/status",
    "/v1/admin/capabilities/readiness",
    "/v1/admin/phase-c/capabilities",
    "/v1/org/capabilities/status",
    "/v1/org/phase-c/capabilities",
    "/v1/org/clarifications/list",
    "/v1/org/schedules/list",
    "/v1/org/schedules/get",
    "/v1/org/schedules/occurrences/list",
    "/v1/admin/schedules/ceilings/get",
    "/v1/admin/schedules/identities/list",
    "/v1/org/projects/schedules/list",
    "/v1/org/projects/schedules/get",
    "/v1/org/projects/schedules/occurrences/list",
    "/v1/org/projects/schedules/identity/get",
    "/v1/org/dingtalk/status",
    "/v1/admin/phase-d/capabilities",
    "/v1/org/phase-d/capabilities",
    "/v1/org/connectors/resources/list",
    "/v1/org/connectors/writes/list",
    "/v1/org/connectors/writes/get",
    "/v1/admin/validate",
    "/v1/admin/deployments/stage",
    "/v1/org/requests/list",
    "/v1/org/requests/get",
    "/v1/org/directory",
    "/v1/org/invites/create",
    "/v1/org/invites/confirm",
    "/v1/admin/feishu/group-binding/begin",
    "/v1/admin/feishu/group-binding/status",
    "/v1/admin/feishu/group-binding/cancel",
    "/v1/admin/feishu/participants/begin",
    "/v1/admin/feishu/participants/status",
    "/v1/admin/feishu/participants/cancel",
    "/v1/admin/dingtalk/participants/begin",
    "/v1/admin/dingtalk/participants/status",
    "/v1/admin/dingtalk/participants/cancel",
    "/v1/admin/dingtalk/group-binding/begin",
    "/v1/admin/dingtalk/group-binding/status",
    "/v1/admin/dingtalk/group-binding/cancel",
    "/v1/org/notifications/test-dm",
];

/// Inline Node TLS 1.3 leaf-pinned HTTPS transport script.
/// Reads `{ endpointUrl, path, caCertPem, serverCertSha256, authorization, body }`
/// from stdin so bearer credentials never appear in argv, env, or disk files.
const TLS13_PINNED_POST_SCRIPT: &str = r#"
import https from 'node:https';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const raw = readFileSync(0, 'utf8');
const req = JSON.parse(raw);
const url = new URL(req.path, req.endpointUrl);
if (url.protocol !== 'https:') {
  process.stdout.write(JSON.stringify({ ok: false, statusCode: 0, code: 'INSECURE_ENDPOINT', message: 'Admin endpoint must use HTTPS' }));
  process.exit(0);
}
const payload = JSON.stringify(req.body ?? {});
const expectedPin = String(req.serverCertSha256 || '').trim().toLowerCase();
const headers = {
  'content-type': 'application/json',
  'content-length': String(Buffer.byteLength(payload)),
  'connection': 'close',
};
if (req.authorization) headers['authorization'] = req.authorization;

let finished = false;
const finish = (obj) => {
  if (finished) return;
  finished = true;
  process.stdout.write(JSON.stringify(obj));
};

const clientReq = https.request({
  protocol: url.protocol,
  hostname: url.hostname,
  port: url.port ? Number(url.port) : 443,
  path: `${url.pathname}${url.search}`,
  method: 'POST',
  ca: req.caCertPem,
  rejectUnauthorized: true,
  minVersion: 'TLSv1.3',
  maxVersion: 'TLSv1.3',
  headers,
  timeout: 20000,
}, (res) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
    finish({ ok: true, statusCode: res.statusCode ?? 0, body: parsed });
  });
});

let pinVerified = false;
clientReq.on('socket', (socket) => {
  socket.on('secureConnect', () => {
    const peer = socket.getPeerCertificate(true);
    if (!peer || !peer.raw) {
      clientReq.destroy(new Error('TLS_PIN_MISMATCH: missing peer certificate'));
      return;
    }
    const actualPin = createHash('sha256').update(peer.raw).digest('hex').toLowerCase();
    if (actualPin !== expectedPin) {
      clientReq.destroy(new Error(`TLS_PIN_MISMATCH: expected ${expectedPin}, got ${actualPin}`));
      return;
    }
    pinVerified = true;
    clientReq.write(payload);
    clientReq.end();
  });
});

clientReq.on('timeout', () => {
  clientReq.destroy(new Error('TLS_TIMEOUT: request timed out'));
});

clientReq.on('error', (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  const code = !pinVerified && msg.includes('TLS_PIN_MISMATCH') ? 'TLS_PIN_MISMATCH' : 'TLS_TRANSPORT_ERROR';
  finish({ ok: false, statusCode: 0, code, message: msg });
});
"#;

/// Platform isolation capability report returned to Desktop UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminIsolationStatus {
    /// True only when OS-level signing socket isolation and native confirmation are verified.
    pub isolated: bool,
    /// Host operating system tag (`macos`, `linux`, `windows`, etc.).
    pub platform: String,
    /// Enforcement mechanism description when `isolated` is true.
    pub mechanism: Option<String>,
    /// Failure code when `isolated` is false (`ISOLATION_UNAVAILABLE`).
    pub code: Option<String>,
    /// Human-readable reason when `isolated` is false.
    pub reason: Option<String>,
    /// Verified self PID returned by kernel peer-identity probe, if available.
    pub verified_peer_pid: Option<u32>,
}

/// Redacted summary of an in-memory SSH-verified administrator session.
/// The raw bearer token is NEVER serialized or exposed outside Rust RAM.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedAdminSessionInfo {
    /// Server-issued session UUID.
    pub session_id: String,
    /// Tenant identifier bound to this session.
    pub tenant_id: String,
    /// Verified organization display name.
    pub organization_name: String,
    /// Verified administrator member identifier.
    pub member_id: String,
    /// Enrolled device identifier bound to this session.
    pub device_id: String,
    /// Target HTTPS admin endpoint URL.
    pub endpoint_url: String,
    /// Session expiry ISO-8601 timestamp.
    pub expires_at: String,
    /// Host register grant generation bound to this session.
    pub grant_generation: u64,
    /// Host register generation bound to this session.
    pub register_generation: u64,
}

/// Secret-bearing in-memory administrator session held ONLY inside Rust heap memory.
/// Binds the verified endpoint, CA trust anchor, and leaf certificate pin at enrollment
/// so later privileged calls never trust WebView-supplied TLS overrides.
#[derive(Debug, Clone)]
struct ActiveAdminSession {
    info: RedactedAdminSessionInfo,
    /// Verified CA certificate PEM bound when this session was established.
    ca_cert_pem: String,
    /// Verified leaf certificate SHA-256 hex digest bound when this session was established.
    server_cert_sha256: String,
    /// Secret bearer token (`dsh-admsess.<id>.<secret>`). Never serialized or written to disk.
    session_token: String,
}

/// Result of probing an SSH server's host key against the broker's dedicated `known_hosts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostKeyProbeResult {
    /// `new_host`, `matched`, or `mismatch`.
    pub status: String,
    /// Error code (`HOST_KEY_MISMATCH`) when a pinned host key changed.
    pub code: Option<String>,
    /// Target host name or IP address.
    pub host: String,
    /// Target SSH port.
    pub port: u16,
    /// SSH host key algorithm (e.g. `ssh-ed25519`).
    pub key_type: String,
    /// Raw `known_hosts` entry line returned by the server.
    pub public_key_line: String,
    /// SHA-256 fingerprint (`SHA256:...`) of the server's presented key.
    pub fingerprint_sha256: String,
    /// Previously pinned fingerprint when `status == "mismatch"`.
    pub expected_fingerprint_sha256: Option<String>,
}

/// Arguments for pinning a user-verified SSH host key into the broker's dedicated `known_hosts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustSshHostKeyArgs {
    /// Target SSH host name or IP address.
    pub host: String,
    /// Target SSH port (defaults to 22).
    pub port: Option<u16>,
    /// Exact raw public key line returned by `admin_broker_ssh_host_key_probe`.
    pub public_key_line: String,
    /// Exact SHA-256 fingerprint (`SHA256:...`) displayed to and confirmed by the user.
    pub expected_fingerprint_sha256: String,
}

/// Arguments for running restricted SSH administrator challenge verification (`octopus-ssh-admin-verify`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshVerifyChallengeArgs {
    /// Target Linux host name or IP address.
    pub host: String,
    /// Target SSH port (defaults to 22).
    pub port: Option<u16>,
    /// SSH login username on the Linux host.
    pub ssh_user: String,
    /// Optional explicit SSH key path for isolated key custody (otherwise uses broker-proxied upstream agent).
    pub identity_path: Option<String>,
    /// Target tenant identifier.
    pub tenant_id: String,
    /// Pending challenge UUID issued by Linux HTTPS.
    pub challenge_id: String,
    /// One-time challenge nonce issued by Linux HTTPS.
    pub nonce: String,
    /// Claimed administrator member identifier.
    pub member_id: String,
    /// Enrolled device UUID.
    pub device_id: String,
    /// SHA-256 hex fingerprint of the enrolled Ed25519 device public key.
    pub public_key_fingerprint: String,
}

/// Structured result of a restricted SSH challenge verification call.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshVerifyChallengeResult {
    /// True when the host verifier confirmed the challenge over local tenant IPC.
    pub verified: bool,
    /// Verified challenge UUID.
    pub challenge_id: String,
    /// Verified administrator member identifier.
    pub member_id: String,
    /// Verified SSH principal reported by the Linux host.
    pub verified_ssh_principal: Option<String>,
    /// Count of unauthorized external peer connections rejected by kernel peer-PID gate.
    pub rejected_unauthorized_peers: usize,
    /// Raw structured response payload from the Linux host verifier.
    pub host_response: Value,
}

/// Arguments for exchanging a verified SSH challenge for an in-memory `AdminSession`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeAdminSessionArgs {
    /// Tenant HTTPS admin endpoint URL.
    pub endpoint_url: String,
    /// Pinned CA certificate PEM.
    pub ca_cert_pem: String,
    /// Pinned leaf certificate SHA-256 hex digest.
    pub server_cert_sha256: String,
    /// Route path (`/v1/org/enroll/first-admin/complete` or `/v1/org/admin-sessions/exchange`).
    pub mode: String,
    /// Optional device bearer token (required when `mode == "exchange"`).
    pub device_token: Option<String>,
    /// JSON body sent to the selected exchange endpoint.
    pub body: Value,
}

/// Result of exchanging an SSH-verified challenge into the broker's in-memory session store.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeAdminSessionResult {
    /// Redacted metadata of the stored in-memory `AdminSession` (zero raw token).
    pub session: RedactedAdminSessionInfo,
    /// Redacted enrollment payload (present when `mode == "first_admin"`, with `adminSession.sessionToken` stripped).
    pub enrollment: Option<Value>,
}

/// Exact confirmation binding shown to the administrator in the native OS confirmation dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminConfirmationSpec {
    /// Action tag: `approve_publication`, `reject_publication`, `activate_revision`, `rollback_revision`,
    /// `revoke_member`, `revoke_device`, `confirm_group_binding`, or `release_feishu_app`.
    pub action: String,
    /// Verified organization display name.
    pub organization_name: String,
    /// Publication request UUID when approving, rejecting, or activating a request.
    pub request_id: Option<String>,
    /// Exact candidate or target revision identifier.
    pub candidate_revision_id: Option<String>,
    /// Exact SHA-256 manifest digest bound to the approval decision.
    pub manifest_digest: Option<String>,
    /// Audience scope (`narrow` or `organization_wide`).
    pub audience_scope: Option<String>,
    /// Human-readable summary of target audience, member, or change impact.
    pub audience_summary: String,
}

/// Native confirmation binding for a designated non-host project manager deciding or reconciling
/// a project-owner private-to-group publication request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPublicationConfirmationSpec {
    /// Action tag: `approve_project_publication`, `reject_project_publication`, or `reconcile_project_publication`.
    pub action: String,
    /// Organization display name shown in the native confirmation prompt.
    pub organization_name: String,
    /// Project code owning the task and bound destination group.
    pub project_code: String,
    /// Exact project publication UUID.
    pub publication_id: String,
    /// Exact cloud task identifier pinned to this publication.
    pub task_id: String,
    /// Exact published employee revision identifier pinned to this publication.
    pub revision_id: String,
    /// Exact bound Feishu destination group chat ID.
    pub destination_chat_id: String,
    /// Exact server-computed SHA-256 binding digest covering payload, task, revision, and destination.
    pub binding_digest: String,
    /// `text_summary` or `artifact_version`.
    pub payload_kind: String,
    /// Exact SHA-256 of the approved text summary when `payload_kind == "text_summary"`.
    pub summary_sha256: Option<String>,
    /// Exact artifact UUID when `payload_kind == "artifact_version"`.
    pub artifact_id: Option<String>,
    /// Exact immutable artifact version number when `payload_kind == "artifact_version"`.
    pub artifact_version: Option<u64>,
    /// Exact immutable artifact SHA-256 when `payload_kind == "artifact_version"`.
    pub artifact_sha256: Option<String>,
    /// Human-readable destination and cited-source summary displayed in the native prompt.
    pub audience_summary: String,
    /// Optional explicit audience scope (`narrow`, `project_members`, `organization_wide`) shown in the native prompt.
    #[serde(default)]
    pub audience_scope: Option<String>,
}

/// Single-use, short-lived, action-bound cryptographic device proof for project publication confirmation.
/// Never carries a long-lived `dsh-dev.*` bearer token or `dsh-admsess.*` host-admin session.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPublicationActionProofArgs {
    /// Enrolled member device UUID registered on the Linux service.
    pub device_id: String,
    /// Server-issued single-use confirmation challenge UUID.
    pub challenge_id: String,
    /// Base64-encoded Ed25519/P-256 signature over the server-issued canonical action challenge payload.
    pub signature_base64: String,
    /// RFC3339 UTC expiry timestamp of the single-use challenge.
    pub expires_at: String,
}

/// Arguments for executing a confirmed non-host designated manager project-publication request.
/// Strictly uses a short-lived action-bound `actionProof`, never accepts long-lived bearer tokens,
/// and never touches SSH admin sessions.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPublicationBrokerArgs {
    /// Target Linux resident HTTPS endpoint URL.
    pub endpoint_url: String,
    /// Verified CA certificate PEM trust anchor.
    pub ca_cert_pem: String,
    /// Exact 64-character lowercase SHA-256 leaf certificate pin.
    pub server_cert_sha256: String,
    /// Single-use server-verifiable action-bound device proof (zero `dsh-dev.*` or `dsh-admsess.*`).
    pub action_proof: ProjectPublicationActionProofArgs,
    /// Must be `/v1/org/project-publications/decide` or `/v1/org/project-publications/reconcile`.
    pub path: String,
    /// Exact JSON request payload sent after native confirmation succeeds.
    pub body: Value,
    /// Native confirmation binding strictly validated against `body`.
    pub confirmation: ProjectPublicationConfirmationSpec,
}

/// Exact confirmation binding for approving, rejecting, or reconciling a Phase D connector write.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorWriteConfirmationSpec {
    /// `approve_connector_write`, `reject_connector_write`, or `reconcile_connector_write`.
    pub action: String,
    /// Organization display name shown in the native prompt.
    pub organization_name: String,
    /// Exact project code bound to the write intent.
    pub project_code: String,
    /// Exact write intent UUID.
    pub write_id: String,
    /// Exact enrolled connector resource ID.
    pub resource_id: String,
    /// Exact target record ID.
    pub record_id: String,
    /// Exact single writable field ID.
    pub field_id: String,
    /// Exact single writable field display name.
    pub field_name: String,
    /// Exact SHA-256 hex digest of the proposed plain-text value.
    pub proposed_value_sha256: String,
    /// Canonical SHA-256 binding digest over actor, operation, target, field, value, and audience.
    pub binding_digest: String,
    /// Audience (`private` or `group`).
    pub audience: String,
    /// Human-readable summary shown in the native confirmation prompt.
    pub audience_summary: String,
}

/// Arguments for confirming a Phase D connector write decision or uncertain reconciliation via native OS prompt.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorWriteBrokerArgs {
    /// Target Linux resident HTTPS endpoint URL.
    pub endpoint_url: String,
    /// Verified CA certificate PEM trust anchor.
    pub ca_cert_pem: String,
    /// Exact 64-character lowercase SHA-256 leaf certificate pin.
    pub server_cert_sha256: String,
    /// Single-use server-verifiable action-bound device proof (zero `dsh-dev.*` or `dsh-admsess.*`).
    pub action_proof: ProjectPublicationActionProofArgs,
    /// Must be `/v1/org/connectors/writes/decide` or `/v1/org/connectors/writes/reconcile`.
    pub path: String,
    /// Exact JSON request payload sent after native confirmation succeeds.
    pub body: Value,
    /// Native confirmation binding strictly validated against `body`.
    pub confirmation: ConnectorWriteConfirmationSpec,
}

/// Exact confirmation binding for a P2 designated project manager mutating a project-owned schedule.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScheduleConfirmationSpec {
    /// `create_project_schedule`, `update_project_schedule`, `stop_project_schedule`,
    /// `trigger_project_schedule`, or `reconcile_project_schedule`.
    pub action: String,
    /// Organization display name shown in the native prompt.
    pub organization_name: String,
    /// Exact project code bound to the schedule mutation.
    pub project_code: String,
    /// Tenant-unique dispatch ID (on create) or schedule rule UUID (on update/stop/trigger) or occurrence key (on reconcile).
    pub target_id: String,
    /// Canonical SHA-256 binding digest over tenant, project, action, and request payload.
    pub binding_digest: String,
    /// Human-readable summary of timing, recipient, budget, or reconciliation impact shown in the native prompt.
    pub audience_summary: String,
}

/// Arguments for executing a confirmed P2 designated project manager schedule mutation via native OS prompt.
/// Strictly uses single-use Ed25519 `actionProof`, NEVER accepts bearer tokens (`dsh-dev.*`/`dsh-admsess.*`),
/// NEVER touches SSH `AdminSession`, and rejects every host-admin path.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScheduleBrokerArgs {
    /// Target Linux resident HTTPS endpoint URL.
    pub endpoint_url: String,
    /// Verified CA certificate PEM trust anchor.
    pub ca_cert_pem: String,
    /// Exact 64-character lowercase SHA-256 leaf certificate pin.
    pub server_cert_sha256: String,
    /// Single-use server-verifiable action-bound device proof (zero `dsh-dev.*` or `dsh-admsess.*`).
    pub action_proof: ProjectPublicationActionProofArgs,
    /// Must be one of `PROJECT_SCHEDULE_CONFIRMATION_PATHS`.
    pub path: String,
    /// Exact JSON request payload sent after native confirmation succeeds.
    pub body: Value,
    /// Native confirmation binding strictly validated against `body`.
    pub confirmation: ProjectScheduleConfirmationSpec,
}

/// Arguments for an authenticated HTTPS administration call executed by the native broker.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminBrokerApiRequestArgs {
    /// Tenant identifier selecting the in-memory `AdminSession`.
    pub tenant_id: String,
    /// Target HTTPS endpoint URL (must match the active session's bound endpoint).
    pub endpoint_url: String,
    /// Optional CA certificate PEM; when supplied it MUST match the session-bound trust anchor.
    /// The broker always uses its trusted in-memory session CA on the wire.
    #[serde(default)]
    pub ca_cert_pem: Option<String>,
    /// Optional leaf certificate SHA-256 pin; when supplied it MUST match the session-bound pin.
    /// The broker always uses its trusted in-memory session pin on the wire.
    #[serde(default)]
    pub server_cert_sha256: Option<String>,
    /// HTTPS API path on `ResidentAdminTlsServer`.
    pub path: String,
    /// Request JSON body.
    pub body: Value,
    /// Native confirmation binding (REQUIRED for all privileged approval/activation/rollback/revocation paths).
    pub confirmation: Option<AdminConfirmationSpec>,
}

/// Structured response from a broker-executed HTTPS administration call.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminBrokerApiResponse {
    /// HTTP status code returned by the Linux resident service.
    pub status_code: u16,
    /// Parsed JSON response body.
    pub body: Value,
}

/// Arguments for guided restricted SSH installation (`octopus-ssh-deploy`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshInstallArgs {
    /// Target Linux host name or IP address.
    pub host: String,
    /// Target SSH port (defaults to 22).
    pub port: Option<u16>,
    /// SSH login username mapped to the restricted deployment authorized_keys entry.
    pub ssh_user: String,
    /// Optional explicit SSH deployment key path (otherwise uses broker-proxied upstream agent).
    pub identity_path: Option<String>,
    /// One-time deployment grant identifier issued by Linux IT.
    pub grant_id: String,
    /// Release bundle path or URL accepted by `octopus-ssh-deploy`.
    pub bundle_source: String,
    /// Expected SHA-256 hex digest of the signed Linux release manifest.
    pub manifest_sha256: String,
    /// Organization name to stamp on initial installation.
    pub organization_name: String,
    /// First administrator member identifier to initialize in the host register.
    pub first_admin_member_id: String,
    /// Optional expected HTTPS endpoint override for post-SSH TLS verification.
    pub verify_https_after_close: Option<bool>,
}

/// Structured result returned after restricted SSH deployment and post-SSH HTTPS verification.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshInstallResult {
    /// Raw JSON summary printed by `octopus-ssh-deploy`.
    pub deploy_summary: Value,
    /// Whether post-SSH TLS 1.3 `/v1/admin/capabilities` check succeeded after SSH exited.
    pub https_verified_after_ssh_close: bool,
    /// Count of unauthorized external peer connections rejected by kernel peer-PID gate.
    pub rejected_unauthorized_peers: usize,
}

#[cfg(target_os = "macos")]
extern "C" {
    fn dsh_macos_can_evaluate_device_owner_auth() -> libc::c_int;
    fn dsh_macos_evaluate_device_owner_auth(reason_utf8: *const libc::c_char) -> libc::c_int;
}

/// Native user-present confirmation interface.
/// Production desktop builds ALWAYS wire `MacOsNativeConfirmationDriver` backed by
/// macOS `LocalAuthentication.framework` (`LAPolicyDeviceOwnerAuthentication`).
pub trait ConfirmationDriver: Send + Sync {
    /// Return whether OS-owned user-present confirmation is genuinely available on this host.
    fn is_available(&self) -> bool;
    /// Present the exact bound action details to the user and return `Ok(true)` only on explicit confirmation.
    fn confirm(&self, spec: &AdminConfirmationSpec) -> Result<bool, String>;
}

/// Production macOS native confirmation driver backed by `LocalAuthentication.framework`
/// (`LAPolicyDeviceOwnerAuthentication`: Touch ID / Apple Watch / secure macOS login password sheet).
/// Unlike AppleScript dialogs (`osascript`), `LocalAuthentication` is enforced by the macOS secure
/// system agent and blocks programmatic clicks from authorized Accessibility / AppleEvents automation.
#[derive(Debug, Default)]
pub struct MacOsNativeConfirmationDriver;

impl MacOsNativeConfirmationDriver {
    /// Render the exact human-readable confirmation prompt text bound to the revision and audience fields.
    pub fn format_prompt(spec: &AdminConfirmationSpec) -> String {
        let action_label = match spec.action.as_str() {
            "enable_direct_publish" => "允许机构成员自行发布 AI 员工给全员",
            "disable_direct_publish" => "关闭机构成员直接发布",
            "unpublish_employee" => "从机构共享中下架员工",
            "approve_publication" => "批准上线并发布到云端",
            "reject_publication" => "驳回云端上线申请",
            "activate_revision" => "激活指定云端版本",
            "rollback_revision" => "回滚云端版本",
            "disable_employee_capability" => "立即停用云端员工公开网页能力",
            "revoke_member" => "移出组织成员并撤销其访问权限",
            "revoke_device" => "撤销设备访问权限",
            "confirm_group_binding" => "确认绑定飞书群聊",
            "release_feishu_app" => "解绑并停止飞书监听",
            "approve_project_publication" => "批准项目成果发布到已绑定群聊",
            "reject_project_publication" => "驳回项目成果发布申请",
            "reconcile_project_publication" => "核对并结清不确定状态的群聊发布",
            "approve_project_handoff" => "批准项目跨项交接并交付到目标项目",
            "reject_project_handoff" => "驳回项目跨项交接申请",
            "approve_disclosure_review" => "批准项目内容复审及公开范围",
            "reject_disclosure_review" => "驳回项目内容复审申请",
            "enroll_connector_resource" => "登记机构授权的飞书多维表格业务资源",
            "revoke_connector_resource" => "立即撤权并停用飞书多维表格业务资源",
            "disable_connector_capability" => "立即停用云端员工业务连接器能力",
            "bind_connector_credential" => "绑定受委托飞书用户凭据或网关凭据",
            "revoke_connector_credential" => "立即撤销业务连接器凭据",
            "approve_connector_write" => "批准受控飞书多维表格单字段写入",
            "reject_connector_write" => "驳回飞书多维表格写入申请",
            "reconcile_connector_write" => "核对并结清结果不明的业务写入",
            "set_schedule_ceilings" => "修改租户定时任务上限与项目调度开关",
            "provision_project_identity" => "签发项目专用最小权限执行身份",
            "rotate_project_identity" => "轮换项目执行身份凭据代数",
            "renew_project_identity" => "续期项目执行身份授权有效期",
            "disable_project_identity" => "立即停用项目执行身份并阻断定时任务",
            "enable_project_identity" => "重新启用已停用的项目执行身份",
            "revoke_project_identity" => "永久撤销项目执行身份",
            "emergency_disable_schedule" => "紧急停用项目定时任务",
            "create_project_schedule" => "创建项目定时任务（使用项目专用执行身份）",
            "update_project_schedule" => "更新项目定时任务配置与接收人",
            "stop_project_schedule" => "永久停止项目定时任务",
            "trigger_project_schedule" => "立即手动触发一次项目定时任务",
            "reconcile_project_schedule" => "核对并处理项目定时任务执行记录",
            other => other,
        };
        let mut lines = vec![
            format!("组织：{}", spec.organization_name),
            format!("操作：{action_label}"),
        ];
        if let Some(req_id) = &spec.request_id {
            lines.push(format!("申请单号：{req_id}"));
        }
        if let Some(rev_id) = &spec.candidate_revision_id {
            lines.push(format!("目标版本：{rev_id}"));
        }
        if let Some(digest) = &spec.manifest_digest {
            let short = if digest.len() > 24 {
                format!("{}…{}", &digest[..12], &digest[digest.len() - 8..])
            } else {
                digest.clone()
            };
            lines.push(format!("清单摘要：{short}"));
        }
        if let Some(scope) = &spec.audience_scope {
            let scope_label = if scope == "organization_wide" {
                "全组织可见（高风险）"
            } else {
                "窄范围可见"
            };
            lines.push(format!("可见范围：{scope_label}"));
        }
        lines.push(format!("影响说明：{}", spec.audience_summary));
        lines.join("\n")
    }
}

impl ConfirmationDriver for MacOsNativeConfirmationDriver {
    #[cfg(target_os = "macos")]
    fn is_available(&self) -> bool {
        // SAFETY: pure Objective-C LAContext capability query with no pointer arguments.
        unsafe { dsh_macos_can_evaluate_device_owner_auth() == 1 }
    }

    #[cfg(not(target_os = "macos"))]
    fn is_available(&self) -> bool {
        false
    }

    #[cfg(target_os = "macos")]
    fn confirm(&self, spec: &AdminConfirmationSpec) -> Result<bool, String> {
        let prompt = Self::format_prompt(spec);
        let c_reason = std::ffi::CString::new(prompt)
            .map_err(|_| "ADMIN_CONFIRMATION_FAILED: prompt contains NUL byte".to_string())?;
        // SAFETY: `c_reason` is a valid NUL-terminated UTF-8 string for the duration of the synchronous call.
        let status = unsafe { dsh_macos_evaluate_device_owner_auth(c_reason.as_ptr()) };
        match status {
            1 => Ok(true),
            0 => Ok(false),
            _ => Err(
                "ISOLATION_UNAVAILABLE: macOS LocalAuthentication (Touch ID / secure device owner password) is unavailable in this session"
                    .into(),
            ),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn confirm(&self, _spec: &AdminConfirmationSpec) -> Result<bool, String> {
        Err("ISOLATION_UNAVAILABLE: native OS user-present administrator confirmation is unavailable on this platform".into())
    }
}

/// Core native administrator broker owned by the Tauri desktop window process.
pub struct AdminBroker {
    broker_dir: PathBuf,
    /// Authenticated bundled Node executable supplied exclusively by the native app bundle.
    /// NEVER populated from `PATH` or WebView/user runtime configuration.
    node_path: Mutex<Option<PathBuf>>,
    sessions: Mutex<HashMap<String, ActiveAdminSession>>,
    bootstrap: linux_onboarding::BootstrapState,
    confirmation: Arc<dyn ConfirmationDriver>,
    force_isolation_unavailable: AtomicBool,
    #[cfg(any(test, feature = "harness"))]
    allow_simulated_signing_key: AtomicBool,
}

impl AdminBroker {
    /// Construct a new native broker rooted at `<config_dir>/admin-broker`.
    /// Never inherits ambient `SSH_AUTH_SOCK` or `PATH` Node executables.
    pub fn new(config_dir: &Path, bundled_node_path: Option<PathBuf>) -> Result<Self, String> {
        Self::with_confirmation_driver(
            config_dir,
            bundled_node_path,
            Arc::new(MacOsNativeConfirmationDriver),
        )
    }

    /// Construct a native broker with an explicit authenticated Node path and confirmation driver.
    pub fn with_confirmation_driver(
        config_dir: &Path,
        bundled_node_path: Option<PathBuf>,
        confirmation: Arc<dyn ConfirmationDriver>,
    ) -> Result<Self, String> {
        let broker_dir = config_dir.join("admin-broker");
        fs::create_dir_all(&broker_dir)
            .map_err(|err| format!("failed to create broker directory: {err}"))?;
        set_private_dir_mode(&broker_dir)?;
        Ok(Self {
            broker_dir,
            node_path: Mutex::new(bundled_node_path),
            sessions: Mutex::new(HashMap::new()),
            bootstrap: Default::default(),
            confirmation,
            force_isolation_unavailable: AtomicBool::new(false),
            #[cfg(any(test, feature = "harness"))]
            allow_simulated_signing_key: AtomicBool::new(false),
        })
    }

    /// Test/harness helper: force platform isolation check to report unavailable so fail-closed paths can be verified.
    #[cfg(any(test, feature = "harness"))]
    pub fn set_force_isolation_unavailable(&self, unavailable: bool) {
        self.force_isolation_unavailable
            .store(unavailable, Ordering::SeqCst);
    }

    /// Test/harness helper ONLY (compile-time excluded from release builds): permit ephemeral
    /// software SSH test keys through the `LOCAL_PEERPID` proxy when no physical FIDO2/Secure-Enclave
    /// hardware token is attached during automated Docker `sshd` qualification.
    #[cfg(any(test, feature = "harness"))]
    pub fn set_allow_simulated_signing_key_for_harness(&self, allow: bool) {
        self.allow_simulated_signing_key
            .store(allow, Ordering::SeqCst);
    }

    /// Dedicated broker-owned `known_hosts` file path (`0600`).
    pub fn known_hosts_path(&self) -> PathBuf {
        self.broker_dir.join("admin_known_hosts")
    }

    /// Actively probe OS-level administrator isolation:
    /// 1. macOS host with `/usr/bin/ssh`
    /// 2. Kernel `LOCAL_PEERPID` peer-identity verification
    /// 3. Authenticated bundled Node executable for TLS 1.3 leaf-pinned transport (no `PATH` fallback)
    /// 4. Native OS `LocalAuthentication.framework` user-present confirmation availability
    /// Fails closed (`ISOLATION_UNAVAILABLE`) whenever any requirement is missing.
    pub fn isolation_status(&self) -> AdminIsolationStatus {
        let platform = std::env::consts::OS.to_string();
        if self.force_isolation_unavailable.load(Ordering::SeqCst) {
            return AdminIsolationStatus {
                isolated: false,
                platform,
                mechanism: None,
                code: Some("ISOLATION_UNAVAILABLE".into()),
                reason: Some("OS-level administrator isolation is disabled or unavailable on this host".into()),
                verified_peer_pid: None,
            };
        }

        #[cfg(target_os = "macos")]
        {
            if !Path::new("/usr/bin/ssh").is_file() {
                return AdminIsolationStatus {
                    isolated: false,
                    platform,
                    mechanism: None,
                    code: Some("ISOLATION_UNAVAILABLE".into()),
                    reason: Some("Required macOS OpenSSH binary (/usr/bin/ssh) is missing".into()),
                    verified_peer_pid: None,
                };
            }
            if let Err(reason) = self.resolve_authenticated_node_binary() {
                return AdminIsolationStatus {
                    isolated: false,
                    platform,
                    mechanism: None,
                    code: Some("ISOLATION_UNAVAILABLE".into()),
                    reason: Some(reason),
                    verified_peer_pid: None,
                };
            }
            if !self.confirmation.is_available() {
                return AdminIsolationStatus {
                    isolated: false,
                    platform,
                    mechanism: None,
                    code: Some("ISOLATION_UNAVAILABLE".into()),
                    reason: Some(
                        "Native macOS LocalAuthentication (Touch ID / secure device owner password) is unavailable in this session; use IT host installation and invitation-based connection"
                            .into(),
                    ),
                    verified_peer_pid: None,
                };
            }
            match probe_kernel_peer_pid_self() {
                Ok(pid) => AdminIsolationStatus {
                    isolated: true,
                    platform,
                    mechanism: Some(
                        "macos_native_broker_local_peerpid_local_auth_and_hardware_sk_ssh".into(),
                    ),
                    code: None,
                    reason: None,
                    verified_peer_pid: Some(pid),
                },
                Err(reason) => AdminIsolationStatus {
                    isolated: false,
                    platform,
                    mechanism: None,
                    code: Some("ISOLATION_UNAVAILABLE".into()),
                    reason: Some(reason),
                    verified_peer_pid: None,
                },
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            AdminIsolationStatus {
                isolated: false,
                platform,
                mechanism: None,
                code: Some("ISOLATION_UNAVAILABLE".into()),
                reason: Some("OS-level administrator isolation is not supported on this platform; use IT host CLI and member enrollment".into()),
                verified_peer_pid: None,
            }
        }
    }

    fn require_isolated(&self) -> Result<(), String> {
        let status = self.isolation_status();
        if !status.isolated {
            return Err(format!(
                "{}: {}",
                status.code.unwrap_or_else(|| "ISOLATION_UNAVAILABLE".into()),
                status
                    .reason
                    .unwrap_or_else(|| "OS-level administrator isolation unavailable".into())
            ));
        }
        Ok(())
    }

    /// Return redacted metadata for an active in-memory `AdminSession`, if present and unexpired.
    pub fn session_status(&self, tenant_id: &str) -> Option<RedactedAdminSessionInfo> {
        let mut guard = self.sessions.lock().ok()?;
        let expired = guard
            .get(tenant_id)
            .is_some_and(|entry| is_rfc3339_expired(&entry.info.expires_at));
        if expired {
            guard.remove(tenant_id);
            return None;
        }
        guard.get(tenant_id).map(|entry| entry.info.clone())
    }

    /// Clear any in-memory `AdminSession` for the specified tenant (or all tenants when `None`).
    pub fn clear_session(&self, tenant_id: Option<&str>) {
        if let Ok(mut guard) = self.sessions.lock() {
            match tenant_id {
                Some(tid) => {
                    guard.remove(tid);
                }
                None => guard.clear(),
            }
        }
    }

    /// Probe the SSH host key of `host:port` and compare against the broker's dedicated `known_hosts`.
    pub fn probe_ssh_host_key(&self, host: &str, port: Option<u16>) -> Result<SshHostKeyProbeResult, String> {
        validate_ssh_host(host)?;
        let port = port.unwrap_or(22);
        let mut cmd = Command::new("/usr/bin/ssh-keyscan");
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .arg("-T")
            .arg("5")
            .arg("-p")
            .arg(port.to_string())
            .arg("-t")
            .arg("ed25519")
            .arg(host)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_child_console(&mut cmd);
        let output = cmd
            .output()
            .map_err(|err| format!("SSH_HOST_PROBE_FAILED: {err}"))?;
        if !output.status.success() {
            return Err(format!(
                "SSH_HOST_PROBE_FAILED: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let line = stdout
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .ok_or_else(|| "SSH_HOST_PROBE_FAILED: no SSH host key returned".to_string())?;
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 3 {
            return Err("SSH_HOST_PROBE_FAILED: malformed ssh-keyscan line".into());
        }
        let key_type = parts[1].to_string();
        let actual_fp = compute_ssh_public_key_sha256(parts[2])?;
        let canonical_host = format_known_hosts_host(host, port);
        let normalized_line = format!("{canonical_host} {key_type} {}", parts[2]);

        let pinned = self.find_pinned_host_key(&canonical_host)?;
        match pinned {
            None => Ok(SshHostKeyProbeResult {
                status: "new_host".into(),
                code: None,
                host: host.to_string(),
                port,
                key_type,
                public_key_line: normalized_line,
                fingerprint_sha256: actual_fp,
                expected_fingerprint_sha256: None,
            }),
            Some(expected_fp) if expected_fp == actual_fp => Ok(SshHostKeyProbeResult {
                status: "matched".into(),
                code: None,
                host: host.to_string(),
                port,
                key_type,
                public_key_line: normalized_line,
                fingerprint_sha256: actual_fp,
                expected_fingerprint_sha256: Some(expected_fp),
            }),
            Some(expected_fp) => Ok(SshHostKeyProbeResult {
                status: "mismatch".into(),
                code: Some("HOST_KEY_MISMATCH".into()),
                host: host.to_string(),
                port,
                key_type,
                public_key_line: normalized_line,
                fingerprint_sha256: actual_fp,
                expected_fingerprint_sha256: Some(expected_fp),
            }),
        }
    }

    /// Pin a newly verified SSH host key into `<broker_dir>/admin_known_hosts`.
    /// Refuses to overwrite an existing conflicting key for the same host:port.
    pub fn trust_ssh_host_key(&self, args: &TrustSshHostKeyArgs) -> Result<SshHostKeyProbeResult, String> {
        validate_ssh_host(&args.host)?;
        let port = args.port.unwrap_or(22);
        let canonical_host = format_known_hosts_host(&args.host, port);
        let parts: Vec<&str> = args.public_key_line.split_whitespace().collect();
        if parts.len() < 3 {
            return Err("HOST_KEY_INVALID: malformed public key line".into());
        }
        let key_type = parts[1].to_string();
        let actual_fp = compute_ssh_public_key_sha256(parts[2])?;
        if actual_fp != args.expected_fingerprint_sha256 {
            return Err(format!(
                "HOST_KEY_MISMATCH: confirmed fingerprint {} does not match key {}",
                args.expected_fingerprint_sha256, actual_fp
            ));
        }
        if let Some(existing_fp) = self.find_pinned_host_key(&canonical_host)? {
            if existing_fp != actual_fp {
                return Err(format!(
                    "HOST_KEY_MISMATCH: host {} already pinned to {}; refusing silent overwrite with {}",
                    canonical_host, existing_fp, actual_fp
                ));
            }
            return Ok(SshHostKeyProbeResult {
                status: "matched".into(),
                code: None,
                host: args.host.clone(),
                port,
                public_key_line: format!("{canonical_host} {key_type} {}", parts[2]),
                key_type,
                fingerprint_sha256: actual_fp,
                expected_fingerprint_sha256: Some(existing_fp),
            });
        }
        let normalized_line = format!("{canonical_host} {key_type} {}", parts[2]);
        let known_hosts = self.known_hosts_path();
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&known_hosts)
            .map_err(|err| format!("failed to open admin_known_hosts: {err}"))?;
        set_private_file_mode(&known_hosts)?;
        writeln!(file, "{normalized_line}")
            .map_err(|err| format!("failed to write admin_known_hosts: {err}"))?;
        Ok(SshHostKeyProbeResult {
            status: "matched".into(),
            code: None,
            host: args.host.clone(),
            port,
            key_type,
            public_key_line: normalized_line,
            fingerprint_sha256: actual_fp.clone(),
            expected_fingerprint_sha256: Some(actual_fp),
        })
    }

    /// Execute the restricted SSH administrator challenge verification command (`octopus-ssh-admin-verify`)
    /// over a kernel `LOCAL_PEERPID`-gated per-invocation signing socket proxy.
    pub fn ssh_verify_challenge(
        &self,
        args: &SshVerifyChallengeArgs,
    ) -> Result<SshVerifyChallengeResult, String> {
        self.require_isolated()?;
        validate_ssh_host(&args.host)?;
        validate_ssh_token(&args.ssh_user, "ssh_user")?;
        validate_ssh_token(&args.tenant_id, "tenant_id")?;
        validate_ssh_token(&args.challenge_id, "challenge_id")?;
        validate_ssh_token(&args.nonce, "nonce")?;
        validate_ssh_token(&args.member_id, "member_id")?;
        validate_ssh_token(&args.device_id, "device_id")?;
        validate_ssh_token(&args.public_key_fingerprint, "public_key_fingerprint")?;

        let port = args.port.unwrap_or(22);
        self.assert_host_key_pinned_and_matching(&args.host, port)?;

        let remote_cmd = format!(
            "octopus-ssh-admin-verify {} {} {} {} {} {}",
            args.tenant_id,
            args.challenge_id,
            args.nonce,
            args.member_id,
            args.device_id,
            args.public_key_fingerprint
        );
        let (stdout, stderr, exit_code, rejected_peers) = self.run_isolated_ssh(
            &args.host,
            port,
            &args.ssh_user,
            args.identity_path.as_deref().map(Path::new),
            &remote_cmd,
            Duration::from_secs(30),
        )?;
        if exit_code != 0 {
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            return Err(format!(
                "SSH_ADMIN_VERIFY_FAILED (exit {exit_code}): {detail}"
            ));
        }
        let parsed: Value = serde_json::from_str(stdout.trim()).map_err(|err| {
            format!(
                "SSH_ADMIN_VERIFY_FAILED: invalid JSON output from Linux verifier: {err} ({})",
                stdout.trim()
            )
        })?;
        let verified = parsed
            .get("verified")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !verified {
            return Err(format!("SSH_ADMIN_VERIFY_DENIED: {parsed}"));
        }
        Ok(SshVerifyChallengeResult {
            verified: true,
            challenge_id: args.challenge_id.clone(),
            member_id: args.member_id.clone(),
            verified_ssh_principal: parsed
                .get("verifiedSshPrincipal")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            rejected_unauthorized_peers: rejected_peers,
            host_response: parsed,
        })
    }

    /// Execute the restricted SSH deployment command (`octopus-ssh-deploy`) through the
    /// `LOCAL_PEERPID`-gated signing socket proxy, then verify HTTPS reachability after SSH closes.
    pub fn ssh_install(&self, args: &SshInstallArgs) -> Result<SshInstallResult, String> {
        self.require_isolated()?;
        validate_ssh_host(&args.host)?;
        validate_ssh_token(&args.ssh_user, "ssh_user")?;
        validate_ssh_token(&args.grant_id, "grant_id")?;
        validate_ssh_token(&args.manifest_sha256, "manifest_sha256")?;
        validate_ssh_token(&args.first_admin_member_id, "first_admin_member_id")?;
        if args.bundle_source.trim().is_empty()
            || args.bundle_source.contains('\n')
            || args.bundle_source.contains('\r')
            || args.bundle_source.contains('\'')
        {
            return Err("INVALID_BUNDLE_SOURCE: bundle source contains forbidden characters".into());
        }
        if args.organization_name.trim().is_empty()
            || args.organization_name.contains('\n')
            || args.organization_name.contains('\r')
        {
            return Err("INVALID_ORGANIZATION_NAME: organization name must be a single non-empty line".into());
        }

        let port = args.port.unwrap_or(22);
        self.assert_host_key_pinned_and_matching(&args.host, port)?;

        let org_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(args.organization_name.trim().as_bytes());
        let bundle_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(args.bundle_source.trim().as_bytes());
        let remote_cmd = format!(
            "octopus-ssh-deploy {} {} {} {} {}",
            args.grant_id,
            bundle_b64,
            args.manifest_sha256,
            org_b64,
            args.first_admin_member_id
        );
        let (stdout, stderr, exit_code, rejected_peers) = self.run_isolated_ssh(
            &args.host,
            port,
            &args.ssh_user,
            args.identity_path.as_deref().map(Path::new),
            &remote_cmd,
            Duration::from_secs(180),
        )?;
        if exit_code != 0 {
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            return Err(format!("SSH_DEPLOY_FAILED (exit {exit_code}): {detail}"));
        }
        let deploy_summary: Value = serde_json::from_str(stdout.trim()).map_err(|err| {
            format!(
                "SSH_DEPLOY_FAILED: invalid JSON output from octopus-ssh-deploy: {err} ({})",
                stdout.trim()
            )
        })?;

        let mut https_verified = false;
        if args.verify_https_after_close.unwrap_or(true) {
            if let (Some(endpoint), Some(ca_pem), Some(cert_pin)) = (
                deploy_summary.get("endpointUrl").and_then(Value::as_str),
                deploy_summary.get("caCertPem").and_then(Value::as_str),
                deploy_summary
                    .get("serverCertSha256")
                    .and_then(Value::as_str),
            ) {
                let probe = self.tls13_pinned_post(
                    endpoint,
                    "/v1/admin/capabilities",
                    ca_pem,
                    cert_pin,
                    None,
                    &json!({}),
                )?;
                if probe.status_code != 200 {
                    return Err(format!(
                        "POST_INSTALL_HTTPS_FAILED: status {} body {}",
                        probe.status_code, probe.body
                    ));
                }
                https_verified = true;
            }
        }

        Ok(SshInstallResult {
            deploy_summary,
            https_verified_after_ssh_close: https_verified,
            rejected_unauthorized_peers: rejected_peers,
        })
    }

    /// Exchange a verified SSH challenge into an in-memory `AdminSession` held exclusively in Rust RAM.
    /// Never returns the raw `sessionToken` to the WebView or writes it to disk.
    pub fn exchange_admin_session(
        &self,
        args: &ExchangeAdminSessionArgs,
    ) -> Result<ExchangeAdminSessionResult, String> {
        self.require_isolated()?;
        let (path, auth_header) = match args.mode.as_str() {
            "first_admin" => ("/v1/org/enroll/first-admin/complete", None),
            "exchange" => {
                let device_token = args
                    .device_token
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| "DEVICE_TOKEN_REQUIRED: missing enrolled device token".to_string())?;
                (
                    "/v1/org/admin-session/exchange",
                    Some(format!("Bearer {device_token}")),
                )
            }
            other => return Err(format!("INVALID_EXCHANGE_MODE: unsupported mode '{other}'")),
        };

        let response = self.tls13_pinned_post(
            &args.endpoint_url,
            path,
            &args.ca_cert_pem,
            &args.server_cert_sha256,
            auth_header.as_deref(),
            &args.body,
        )?;
        if response.status_code != 200 {
            return Err(format!(
                "ADMIN_SESSION_EXCHANGE_FAILED ({}): {}",
                response.status_code, response.body
            ));
        }

        let (session_obj, tenant_id, org_name, member_id, device_id, enrollment_redacted) =
            if args.mode == "first_admin" {
                let s = response
                    .body
                    .get("adminSession")
                    .ok_or_else(|| "ADMIN_SESSION_EXCHANGE_FAILED: missing adminSession".to_string())?;
                let tid = required_str(&response.body, "tenantId")?;
                let org = required_str(&response.body, "organizationName")?;
                let mid = required_str(
                    response
                        .body
                        .get("member")
                        .ok_or_else(|| "missing member".to_string())?,
                    "memberId",
                )?;
                let did = required_str(
                    response
                        .body
                        .get("device")
                        .ok_or_else(|| "missing device".to_string())?,
                    "deviceId",
                )?;
                let mut redacted = response.body.clone();
                if let Some(obj) = redacted
                    .get_mut("adminSession")
                    .and_then(Value::as_object_mut)
                {
                    obj.remove("sessionToken");
                }
                (s, tid, org, mid, did, Some(redacted))
            } else {
                let s = &response.body;
                let tid = required_str(s, "tenantId")?;
                let org = s
                    .get("organizationName")
                    .and_then(Value::as_str)
                    .unwrap_or(&tid)
                    .to_string();
                let mid = required_str(s, "memberId")?;
                let did = required_str(s, "deviceId")?;
                (s, tid, org, mid, did, None)
            };

        let session_id = required_str(session_obj, "sessionId")?;
        let session_token = required_str(session_obj, "sessionToken")?;
        let expires_at = required_str(session_obj, "expiresAt")?;
        let grant_generation = session_obj
            .get("grantGeneration")
            .and_then(Value::as_u64)
            .ok_or_else(|| "ADMIN_SESSION_EXCHANGE_FAILED: missing grantGeneration".to_string())?;
        let register_generation = session_obj
            .get("registerGeneration")
            .and_then(Value::as_u64)
            .ok_or_else(|| "ADMIN_SESSION_EXCHANGE_FAILED: missing registerGeneration".to_string())?;

        let canonical_pin = args.server_cert_sha256.trim().to_ascii_lowercase();
        let info = RedactedAdminSessionInfo {
            session_id,
            tenant_id: tenant_id.clone(),
            organization_name: org_name,
            member_id,
            device_id,
            endpoint_url: args.endpoint_url.clone(),
            expires_at,
            grant_generation,
            register_generation,
        };
        {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|err| format!("session lock poisoned: {err}"))?;
            guard.insert(
                tenant_id,
                ActiveAdminSession {
                    info: info.clone(),
                    ca_cert_pem: args.ca_cert_pem.clone(),
                    server_cert_sha256: canonical_pin,
                    session_token,
                },
            );
        }
        Ok(ExchangeAdminSessionResult {
            session: info,
            enrollment: enrollment_redacted,
        })
    }

    /// Execute a high-impact privileged administrator action (approve, reject, activate, rollback, revoke, bind/release)
    /// AFTER validating payload-to-confirmation binding and obtaining native OS user-present confirmation.
    pub fn privileged_request(
        &self,
        args: &AdminBrokerApiRequestArgs,
    ) -> Result<AdminBrokerApiResponse, String> {
        self.require_isolated()?;
        if !CONFIRMATION_REQUIRED_PATHS.contains(&args.path.as_str()) {
            return Err(format!(
                "UNSUPPORTED_PRIVILEGED_PATH: '{}' is not a recognized privileged action path",
                args.path
            ));
        }
        let spec = args.confirmation.as_ref().ok_or_else(|| {
            "ADMIN_CONFIRMATION_REQUIRED: native user-present confirmation specification is required".to_string()
        })?;
        validate_confirmation_binding(&args.path, &args.body, spec)?;

        let active = self.get_bound_session(
            &args.tenant_id,
            &args.endpoint_url,
            args.ca_cert_pem.as_deref(),
            args.server_cert_sha256.as_deref(),
        )?;
        let mut display = spec.clone();
        display.organization_name = active.info.organization_name.clone();
        if args.path == "/v1/admin/feishu/group-binding/confirm" {
            let status = self.tls13_pinned_post(
                &active.info.endpoint_url, "/v1/admin/feishu/group-binding/status",
                &active.ca_cert_pem, &active.server_cert_sha256, Some(&format!("Bearer {}", active.session_token)),
                &json!({ "challengeId": args.body["challengeId"] }),
            )?;
            self.evict_session_if_auth_failed(&args.tenant_id, &status);
            if status.status_code != 200 {
                return Err("GROUP_BINDING_CHALLENGE_UNAVAILABLE".into());
            }
            bind_group_confirmation(&mut display, &args.body, &status.body["challenge"], &active.info.tenant_id)?;
        } else if args.path == "/v1/admin/feishu/release" {
            display.audience_summary = required_str(&args.body, "appId")?;
        } else if args.path == "/v1/admin/feishu/participants/confirm" {
            let status = self.tls13_pinned_post(
                &active.info.endpoint_url, "/v1/admin/feishu/participants/status",
                &active.ca_cert_pem, &active.server_cert_sha256, Some(&format!("Bearer {}", active.session_token)),
                &json!({ "challengeId": args.body["challengeId"] }),
            )?;
            self.evict_session_if_auth_failed(&args.tenant_id, &status);
            if status.status_code != 200 {
                return Err("PARTICIPANT_CHALLENGE_UNAVAILABLE".into());
            }
            bind_participant_confirmation(&mut display, &args.body, &status.body["challenge"], &active.info.tenant_id)?;
        } else if args.path == "/v1/admin/feishu/participants/revoke" {
            display.audience_summary = format!("吊销飞书访问授权 {}", required_str(&args.body, "grantId")?);
        } else if args.path == "/v1/admin/schedules/create" {
            display.audience_summary = format!("创建云端定时任务 {}", required_str(&args.body, "title")?);
        } else if args.path == "/v1/admin/schedules/update" {
            display.audience_summary = format!("更新云端定时任务 {}", required_str(&args.body, "scheduleRuleId")?);
        } else if args.path == "/v1/admin/schedules/stop" {
            display.audience_summary = format!("停用云端定时任务 {}", required_str(&args.body, "scheduleRuleId")?);
        } else if args.path == "/v1/admin/schedules/trigger" {
            display.audience_summary = format!("手动触发云端定时任务 {}", required_str(&args.body, "scheduleRuleId")?);
        } else if args.path == "/v1/admin/schedules/reconcile" {
            display.audience_summary = format!(
                "核销不确定定时投递 {} ({})",
                required_str(&args.body, "occurrenceKey")?,
                required_str(&args.body, "action")?,
            );
        } else if args.path == "/v1/admin/dingtalk/route/configure" {
            display.audience_summary = format!(
                "配置云端钉钉路由 · 应用 {} · 组织 {}",
                required_str(&args.body, "clientId")?,
                required_str(&args.body, "corpId")?,
            );
        } else if args.path == "/v1/admin/dingtalk/participants/confirm" {
            display.audience_summary = format!("确认钉钉成员授权口令 {}", required_str(&args.body, "challengeId")?);
        } else if args.path == "/v1/admin/dingtalk/participants/revoke" {
            display.audience_summary = format!("吊销钉钉成员访问授权 {}", required_str(&args.body, "grantId")?);
        } else if args.path == "/v1/admin/dingtalk/group-binding/confirm" {
            display.audience_summary = format!("确认钉钉群绑定口令 {}", required_str(&args.body, "challengeId")?);
        } else if args.path == "/v1/admin/dingtalk/group-binding/revoke" {
            display.audience_summary = format!("停用钉钉群路由 {}", required_str(&args.body, "routeId")?);
        }
        if matches!(args.path.as_str(), "/v1/org/employees/policy" | "/v1/org/employees/unpublish") {
            display.audience_summary = "本机构所有已加入的成员".into();
        }
        let confirmed = self.confirmation.confirm(&display)?;
        if !confirmed {
            return Err("ADMIN_CONFIRMATION_CANCELLED: administrator cancelled the native confirmation prompt".into());
        }

        let response = self.tls13_pinned_post(
            &active.info.endpoint_url,
            &args.path,
            &active.ca_cert_pem,
            &active.server_cert_sha256,
            Some(&format!("Bearer {}", active.session_token)),
            &args.body,
        )?;
        self.evict_session_if_auth_failed(&args.tenant_id, &response);
        Ok(response)
    }

    /// Execute a designated non-host project manager publication decision or uncertain-delivery
    /// reconciliation AFTER validating exact task/revision/material/destination bindings and obtaining
    /// OS-native user-present confirmation.
    ///
    /// Strictly submits a short-lived, single-use, exact-action-bound `actionProof`, NEVER accepts
    /// raw bearer tokens (`dsh-dev.*` or `dsh-admsess.*`), NEVER reads or grants an SSH `AdminSession`,
    /// and rejects every host-administration path.
    pub fn confirm_project_publication(
        &self,
        args: &ProjectPublicationBrokerArgs,
    ) -> Result<AdminBrokerApiResponse, String> {
        self.require_isolated()?;
        if !PROJECT_PUBLICATION_CONFIRMATION_PATHS.contains(&args.path.as_str()) {
            return Err(format!(
                "UNSUPPORTED_PROJECT_PUBLICATION_PATH: '{}' is not an allowed project publication confirmation path",
                args.path
            ));
        }
        let device_id = args.action_proof.device_id.trim();
        let challenge_id = args.action_proof.challenge_id.trim();
        let signature_base64 = args.action_proof.signature_base64.trim();
        let expires_at = args.action_proof.expires_at.trim();
        if device_id.is_empty()
            || challenge_id.is_empty()
            || signature_base64.len() < 16
            || expires_at.is_empty()
        {
            return Err(
                "ACTION_PROOF_REQUIRED: project publication confirmation requires a valid action-bound device proof"
                    .into(),
            );
        }
        for field in [device_id, challenge_id, signature_base64] {
            if field.starts_with("dsh-dev.") || field.starts_with("dsh-admsess.") {
                return Err(
                    "BEARER_CREDENTIAL_REJECTED: raw bearer tokens must never cross the WebView confirmation boundary"
                        .into(),
                );
            }
        }
        if is_rfc3339_expired(expires_at) {
            return Err(
                "ACTION_PROOF_EXPIRED: project publication confirmation challenge has expired"
                    .into(),
            );
        }
        let ca_pem = args.ca_cert_pem.trim();
        if ca_pem.is_empty() {
            return Err("TLS_TRUST_REQUIRED: caCertPem is required for pinned project publication confirmation".into());
        }
        let pin = args.server_cert_sha256.trim().to_ascii_lowercase();
        if pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("TLS_PIN_INVALID: serverCertSha256 must be a 64-character hex SHA-256 fingerprint".into());
        }
        validate_project_publication_confirmation_binding(&args.path, &args.body, &args.confirmation)?;
        if let Some(body_proof) = args.body.get("actionProof") {
            let body_device = required_str(body_proof, "deviceId")?;
            let body_challenge = required_str(body_proof, "challengeId")?;
            let body_sig = required_str(body_proof, "signatureBase64")?;
            if body_device != device_id || body_challenge != challenge_id || body_sig != signature_base64 {
                return Err(
                    "CONFIRMATION_BINDING_MISMATCH: body.actionProof does not match args.actionProof"
                        .into(),
                );
            }
        }

        let payload_detail = if args.confirmation.payload_kind == "artifact_version" {
            let art_id = args.confirmation.artifact_id.as_deref().unwrap_or("unknown");
            let art_ver = args.confirmation.artifact_version.unwrap_or(0);
            let art_sha = args.confirmation.artifact_sha256.as_deref().unwrap_or("");
            let short_sha = if art_sha.len() > 16 {
                format!("{}…{}", &art_sha[..8], &art_sha[art_sha.len() - 6..])
            } else {
                art_sha.to_string()
            };
            format!("交付物 {art_id}@v{art_ver} ({short_sha})")
        } else {
            let sum_sha = args.confirmation.summary_sha256.as_deref().unwrap_or("");
            let short_sha = if sum_sha.len() > 16 {
                format!("{}…{}", &sum_sha[..8], &sum_sha[sum_sha.len() - 6..])
            } else {
                sum_sha.to_string()
            };
            format!("文本摘要 ({short_sha})")
        };

        let is_handoff = args.confirmation.task_id.starts_with("handoff:");
        let is_disclosure = args.confirmation.task_id.starts_with("disclosure:");
        let display_action = if is_handoff {
            match args.confirmation.action.as_str() {
                "approve_project_publication" => "approve_project_handoff".to_string(),
                "reject_project_publication" => "reject_project_handoff".to_string(),
                other => other.to_string(),
            }
        } else if is_disclosure {
            match args.confirmation.action.as_str() {
                "approve_project_publication" => "approve_disclosure_review".to_string(),
                "reject_project_publication" => "reject_disclosure_review".to_string(),
                other => other.to_string(),
            }
        } else {
            args.confirmation.action.clone()
        };
        let target_summary = if is_handoff {
            format!(
                "交接 {} · 目标 {}",
                args.confirmation.task_id,
                args.confirmation.destination_chat_id
            )
        } else if is_disclosure {
            format!(
                "复审 {} · 目标范围 {}",
                args.confirmation.task_id,
                args.confirmation.destination_chat_id
            )
        } else {
            format!(
                "任务 {} · 版本 {} · 群 {}",
                args.confirmation.task_id,
                args.confirmation.revision_id,
                args.confirmation.destination_chat_id
            )
        };
        let resolved_audience_scope = args
            .confirmation
            .audience_scope
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .or_else(|| {
                args.confirmation
                    .destination_chat_id
                    .strip_prefix("audience:")
                    .filter(|v| !v.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| "project_members".into());

        let display = AdminConfirmationSpec {
            action: display_action,
            organization_name: args.confirmation.organization_name.clone(),
            request_id: Some(args.confirmation.publication_id.clone()),
            candidate_revision_id: Some(target_summary),
            manifest_digest: Some(args.confirmation.binding_digest.clone()),
            audience_scope: Some(resolved_audience_scope),
            audience_summary: format!(
                "项目 {} · {} · {}",
                args.confirmation.project_code,
                payload_detail,
                args.confirmation.audience_summary
            ),
        };

        let confirmed = self.confirmation.confirm(&display)?;
        if !confirmed {
            return Err(
                "PROJECT_PUBLICATION_CONFIRMATION_CANCELLED: designated manager cancelled the native confirmation prompt"
                    .into(),
            );
        }

        let mut wire_body = args.body.clone();
        if let Some(obj) = wire_body.as_object_mut() {
            obj.insert(
                "actionProof".into(),
                json!({
                    "deviceId": device_id,
                    "challengeId": challenge_id,
                    "signatureBase64": signature_base64,
                }),
            );
        }

        self.tls13_pinned_post(
            &args.endpoint_url,
            &args.path,
            ca_pem,
            &pin,
            None,
            &wire_body,
        )
    }

    /// Execute a confirmed P2 designated project manager schedule mutation AFTER validating exact
    /// project/target/action/bindingDigest integrity and obtaining OS-native user-present confirmation.
    ///
    /// Strictly submits a short-lived, single-use, exact-action-bound Ed25519 `actionProof`,
    /// NEVER accepts raw bearer tokens (`dsh-dev.*` or `dsh-admsess.*`), NEVER reads or grants an
    /// SSH `AdminSession`, and rejects every host-administration path.
    pub fn confirm_project_schedule(
        &self,
        args: &ProjectScheduleBrokerArgs,
    ) -> Result<AdminBrokerApiResponse, String> {
        self.require_isolated()?;
        if !PROJECT_SCHEDULE_CONFIRMATION_PATHS.contains(&args.path.as_str()) {
            return Err(format!(
                "UNSUPPORTED_PROJECT_SCHEDULE_PATH: '{}' is not an allowed project schedule confirmation path",
                args.path
            ));
        }
        let device_id = args.action_proof.device_id.trim();
        let challenge_id = args.action_proof.challenge_id.trim();
        let signature_base64 = args.action_proof.signature_base64.trim();
        let expires_at = args.action_proof.expires_at.trim();
        if device_id.is_empty()
            || challenge_id.is_empty()
            || signature_base64.len() < 16
            || expires_at.is_empty()
        {
            return Err(
                "ACTION_PROOF_REQUIRED: project schedule confirmation requires a valid action-bound device proof"
                    .into(),
            );
        }
        for field in [device_id, challenge_id, signature_base64] {
            if field.starts_with("dsh-dev.") || field.starts_with("dsh-admsess.") {
                return Err(
                    "BEARER_CREDENTIAL_REJECTED: raw bearer tokens must never cross the WebView confirmation boundary"
                        .into(),
                );
            }
        }
        if is_rfc3339_expired(expires_at) {
            return Err(
                "ACTION_PROOF_EXPIRED: project schedule confirmation challenge has expired"
                    .into(),
            );
        }
        let ca_pem = args.ca_cert_pem.trim();
        if ca_pem.is_empty() {
            return Err("TLS_TRUST_REQUIRED: caCertPem is required for pinned project schedule confirmation".into());
        }
        let pin = args.server_cert_sha256.trim().to_ascii_lowercase();
        if pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("TLS_PIN_INVALID: serverCertSha256 must be a 64-character hex SHA-256 fingerprint".into());
        }
        validate_project_schedule_confirmation_binding(&args.path, &args.body, &args.confirmation)?;
        if let Some(body_proof) = args.body.get("actionProof") {
            let body_device = required_str(body_proof, "deviceId")?;
            let body_challenge = required_str(body_proof, "challengeId")?;
            let body_sig = required_str(body_proof, "signatureBase64")?;
            if body_device != device_id || body_challenge != challenge_id || body_sig != signature_base64 {
                return Err(
                    "CONFIRMATION_BINDING_MISMATCH: body.actionProof does not match args.actionProof"
                        .into(),
                );
            }
        }

        let display = AdminConfirmationSpec {
            action: args.confirmation.action.clone(),
            organization_name: args.confirmation.organization_name.clone(),
            request_id: Some(args.confirmation.target_id.clone()),
            candidate_revision_id: Some(format!("项目 {}", args.confirmation.project_code)),
            manifest_digest: Some(args.confirmation.binding_digest.clone()),
            audience_scope: Some("project_members".into()),
            audience_summary: format!(
                "项目 {} · 目标 {} · {}",
                args.confirmation.project_code,
                args.confirmation.target_id,
                args.confirmation.audience_summary
            ),
        };

        let confirmed = self.confirmation.confirm(&display)?;
        if !confirmed {
            return Err(
                "PROJECT_SCHEDULE_CONFIRMATION_CANCELLED: designated manager cancelled the native confirmation prompt"
                    .into(),
            );
        }

        let mut wire_body = args.body.clone();
        if let Some(obj) = wire_body.as_object_mut() {
            obj.insert(
                "actionProof".into(),
                json!({
                    "deviceId": device_id,
                    "challengeId": challenge_id,
                    "signatureBase64": signature_base64,
                }),
            );
        }

        self.tls13_pinned_post(
            &args.endpoint_url,
            &args.path,
            ca_pem,
            &pin,
            None,
            &wire_body,
        )
    }

    /// Execute a confirmed Phase D connector write decision or uncertain reconciliation AFTER
    /// validating exact resource/record/field/value/bindingDigest integrity and obtaining OS-native
    /// user-present confirmation.
    ///
    /// Strictly uses a short-lived action-bound `actionProof`, NEVER accepts raw bearer tokens
    /// (`dsh-dev.*` or `dsh-admsess.*`), NEVER touches SSH `AdminSession`, and rejects host-admin paths.
    pub fn confirm_connector_write(
        &self,
        args: &ConnectorWriteBrokerArgs,
    ) -> Result<AdminBrokerApiResponse, String> {
        self.require_isolated()?;
        if !CONNECTOR_WRITE_CONFIRMATION_PATHS.contains(&args.path.as_str()) {
            return Err(format!(
                "UNSUPPORTED_CONNECTOR_WRITE_PATH: '{}' is not an allowed connector write confirmation path",
                args.path
            ));
        }
        let device_id = args.action_proof.device_id.trim();
        let challenge_id = args.action_proof.challenge_id.trim();
        let signature_base64 = args.action_proof.signature_base64.trim();
        let expires_at = args.action_proof.expires_at.trim();
        if device_id.is_empty()
            || challenge_id.is_empty()
            || signature_base64.len() < 16
            || expires_at.is_empty()
        {
            return Err(
                "ACTION_PROOF_REQUIRED: connector write confirmation requires a valid action-bound device proof"
                    .into(),
            );
        }
        for field in [device_id, challenge_id, signature_base64] {
            if field.starts_with("dsh-dev.") || field.starts_with("dsh-admsess.") {
                return Err(
                    "BEARER_CREDENTIAL_REJECTED: raw bearer tokens must never cross the WebView confirmation boundary"
                        .into(),
                );
            }
        }
        if is_rfc3339_expired(expires_at) {
            return Err(
                "ACTION_PROOF_EXPIRED: connector write confirmation challenge has expired"
                    .into(),
            );
        }
        let ca_pem = args.ca_cert_pem.trim();
        if ca_pem.is_empty() {
            return Err("TLS_TRUST_REQUIRED: caCertPem is required for pinned connector write confirmation".into());
        }
        let pin = args.server_cert_sha256.trim().to_ascii_lowercase();
        if pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("TLS_PIN_INVALID: serverCertSha256 must be a 64-character hex SHA-256 fingerprint".into());
        }
        validate_connector_write_confirmation_binding(&args.path, &args.body, &args.confirmation)?;
        if let Some(body_proof) = args.body.get("actionProof") {
            let body_device = required_str(body_proof, "deviceId")?;
            let body_challenge = required_str(body_proof, "challengeId")?;
            let body_sig = required_str(body_proof, "signatureBase64")?;
            if body_device != device_id || body_challenge != challenge_id || body_sig != signature_base64 {
                return Err(
                    "CONFIRMATION_BINDING_MISMATCH: body.actionProof does not match args.actionProof"
                        .into(),
                );
            }
        }

        let short_val = if args.confirmation.proposed_value_sha256.len() > 16 {
            format!(
                "{}…{}",
                &args.confirmation.proposed_value_sha256[..8],
                &args.confirmation.proposed_value_sha256[args.confirmation.proposed_value_sha256.len() - 6..]
            )
        } else {
            args.confirmation.proposed_value_sha256.clone()
        };
        let display = AdminConfirmationSpec {
            action: args.confirmation.action.clone(),
            organization_name: args.confirmation.organization_name.clone(),
            request_id: Some(args.confirmation.write_id.clone()),
            candidate_revision_id: Some(format!(
                "资源 {} · 记录 {} · 字段 {} ({})",
                args.confirmation.resource_id,
                args.confirmation.record_id,
                args.confirmation.field_name,
                args.confirmation.field_id
            )),
            manifest_digest: Some(args.confirmation.binding_digest.clone()),
            audience_scope: Some(args.confirmation.audience.clone()),
            audience_summary: format!(
                "项目 {} · 值摘要 {} · {}",
                args.confirmation.project_code,
                short_val,
                args.confirmation.audience_summary
            ),
        };

        let confirmed = self.confirmation.confirm(&display)?;
        if !confirmed {
            return Err(
                "CONNECTOR_WRITE_CONFIRMATION_CANCELLED: designated approver cancelled the native confirmation prompt"
                    .into(),
            );
        }

        let mut wire_body = args.body.clone();
        if let Some(obj) = wire_body.as_object_mut() {
            obj.insert(
                "actionProof".into(),
                json!({
                    "deviceId": device_id,
                    "challengeId": challenge_id,
                    "signatureBase64": signature_base64,
                }),
            );
        }

        self.tls13_pinned_post(
            &args.endpoint_url,
            &args.path,
            ca_pem,
            &pin,
            None,
            &wire_body,
        )
    }

    /// Execute a read-only or non-destructive administration API request using the broker's in-memory session.
    /// Explicitly rejects high-impact paths so callers can never bypass native confirmation.
    pub fn admin_api_request(
        &self,
        args: &AdminBrokerApiRequestArgs,
    ) -> Result<AdminBrokerApiResponse, String> {
        self.require_isolated()?;
        if CONFIRMATION_REQUIRED_PATHS.contains(&args.path.as_str()) {
            return Err(format!(
                "ADMIN_CONFIRMATION_REQUIRED: '{}' must invoke admin_broker_privileged_request with native confirmation",
                args.path
            ));
        }
        if !ADMIN_READ_OR_SETUP_PATHS.contains(&args.path.as_str()) {
            return Err(format!(
                "UNSUPPORTED_ADMIN_API_PATH: '{}' is not an allowed broker admin path",
                args.path
            ));
        }
        let active = self.get_bound_session(
            &args.tenant_id,
            &args.endpoint_url,
            args.ca_cert_pem.as_deref(),
            args.server_cert_sha256.as_deref(),
        )?;
        let response = self.tls13_pinned_post(
            &active.info.endpoint_url,
            &args.path,
            &active.ca_cert_pem,
            &active.server_cert_sha256,
            Some(&format!("Bearer {}", active.session_token)),
            &args.body,
        )?;
        self.evict_session_if_auth_failed(&args.tenant_id, &response);
        Ok(response)
    }

    fn get_bound_session(
        &self,
        tenant_id: &str,
        endpoint_url: &str,
        supplied_ca_pem: Option<&str>,
        supplied_cert_pin: Option<&str>,
    ) -> Result<ActiveAdminSession, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|err| format!("session lock poisoned: {err}"))?;
        if guard
            .get(tenant_id)
            .is_some_and(|entry| is_rfc3339_expired(&entry.info.expires_at))
        {
            guard.remove(tenant_id);
            return Err(
                "ADMIN_SESSION_REQUIRED: administrator session expired; verify this device again"
                    .into(),
            );
        }
        let active = guard.get(tenant_id).cloned().ok_or_else(|| {
            "ADMIN_SESSION_REQUIRED: no active SSH-verified administrator session in native broker"
                .to_string()
        })?;
        if active.info.endpoint_url != endpoint_url {
            return Err(
                "ADMIN_SESSION_ENDPOINT_MISMATCH: target endpoint does not match verified administrator session"
                    .into(),
            );
        }
        if let Some(ca) = supplied_ca_pem.filter(|s| !s.trim().is_empty()) {
            if ca.trim() != active.ca_cert_pem.trim() {
                return Err(
                    "ADMIN_SESSION_TLS_PIN_MISMATCH: caller CA certificate does not match verified session trust anchor"
                        .into(),
                );
            }
        }
        if let Some(pin) = supplied_cert_pin.filter(|s| !s.trim().is_empty()) {
            if pin.trim().to_ascii_lowercase() != active.server_cert_sha256 {
                return Err(
                    "ADMIN_SESSION_TLS_PIN_MISMATCH: caller leaf certificate pin does not match verified session"
                        .into(),
                );
            }
        }
        Ok(active)
    }

    fn evict_session_if_auth_failed(&self, tenant_id: &str, response: &AdminBrokerApiResponse) {
        if response.status_code == 401 || response.status_code == 403 {
            let code = response.body.get("code").and_then(Value::as_str).unwrap_or("");
            if matches!(
                code,
                "ADMIN_SESSION_EXPIRED"
                    | "ADMIN_SESSION_REVOKED"
                    | "ADMIN_GRANT_REVOKED"
                    | "ADMIN_SESSION_REQUIRED"
                    | "MEMBER_REMOVED"
                    | "DEVICE_REVOKED"
            ) {
                self.clear_session(Some(tenant_id));
            }
        }
    }

    fn find_pinned_host_key(&self, canonical_host: &str) -> Result<Option<String>, String> {
        let path = self.known_hosts_path();
        if !path.is_file() {
            return Ok(None);
        }
        let contents = fs::read_to_string(&path)
            .map_err(|err| format!("failed to read admin_known_hosts: {err}"))?;
        for line in contents.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let parts: Vec<&str> = trimmed.split_whitespace().collect();
            if parts.len() >= 3 && parts[0].split(',').any(|h| h == canonical_host) {
                return Ok(Some(compute_ssh_public_key_sha256(parts[2])?));
            }
        }
        Ok(None)
    }

    fn assert_host_key_pinned_and_matching(&self, host: &str, port: u16) -> Result<(), String> {
        let probe = self.probe_ssh_host_key(host, Some(port))?;
        match probe.status.as_str() {
            "matched" => Ok(()),
            "mismatch" => Err(format!(
                "HOST_KEY_MISMATCH: SSH host key for {}:{} changed (expected {}, got {})",
                host,
                port,
                probe.expected_fingerprint_sha256.unwrap_or_default(),
                probe.fingerprint_sha256
            )),
            _ => Err(format!(
                "HOST_KEY_UNTRUSTED: SSH host key for {}:{} ({}) must be verified and pinned before connecting",
                host, port, probe.fingerprint_sha256
            )),
        }
    }

    #[cfg(unix)]
    fn run_isolated_ssh(
        &self,
        host: &str,
        port: u16,
        ssh_user: &str,
        identity_path: Option<&Path>,
        remote_command: &str,
        timeout: Duration,
    ) -> Result<(String, String, i32, usize), String> {
        let Some(id_path) = identity_path else {
            return Err(
                "ISOLATION_UNAVAILABLE: ambient SSH_AUTH_SOCK agents are not isolated from same-user agent processes; configure a hardware/OS user-presence SSH key (sk-ssh-ed25519@openssh.com or sk-ecdsa-sha2-nistp256@openssh.com) or use IT host installation and invitation-based connection"
                    .into(),
            );
        };

        let key_kind = validate_ssh_signing_identity_file(id_path)?;
        let use_direct_hardware_sk = matches!(key_kind, QualifiedSshSigningKeyKind::HardwareUserPresenceSk);

        #[cfg(any(test, feature = "harness"))]
        let harness_simulated_allowed = self.allow_simulated_signing_key.load(Ordering::SeqCst);
        #[cfg(not(any(test, feature = "harness")))]
        let harness_simulated_allowed = false;

        if !use_direct_hardware_sk && !harness_simulated_allowed {
            return Err(
                "ISOLATION_UNAVAILABLE: ordinary same-user-readable software SSH key files cannot be isolated from same-user local agent processes; configure a hardware/Secure-Enclave FIDO2 user-presence SSH key (sk-ssh-ed25519@openssh.com or sk-ecdsa-sha2-nistp256@openssh.com) or use IT host installation and invitation-based connection"
                    .into(),
            );
        }

        let known_hosts = self.known_hosts_path();

        if use_direct_hardware_sk {
            // Hardware/OS user-presence FIDO2/Secure-Enclave key handle: invoke `/usr/bin/ssh`
            // directly with `IdentityAgent=none` and `IdentitiesOnly=yes` (ZERO same-UID ssh-agent).
            let (tmp_dir, home_dir) = create_short_private_socket_dir("h")?;
            let mut cmd = Command::new("/usr/bin/ssh");
            cmd.env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("HOME", &home_dir)
                .arg("-p")
                .arg(port.to_string())
                .arg("-i")
                .arg(id_path)
                .arg("-o")
                .arg("IdentityAgent=none")
                .arg("-o")
                .arg("IdentitiesOnly=yes")
                .arg("-o")
                .arg("BatchMode=yes")
                .arg("-o")
                .arg("ControlMaster=no")
                .arg("-o")
                .arg("ControlPath=none")
                .arg("-o")
                .arg("ControlPersist=no")
                .arg("-o")
                .arg("ForwardAgent=no")
                .arg("-o")
                .arg("ForwardX11=no")
                .arg("-o")
                .arg("ClearAllForwardings=yes")
                .arg("-o")
                .arg("PermitLocalCommand=no")
                .arg("-o")
                .arg("RequestTTY=no")
                .arg("-o")
                .arg("StrictHostKeyChecking=yes")
                .arg("-o")
                .arg(format!("UserKnownHostsFile={}", known_hosts.display()))
                .arg("-o")
                .arg("ConnectTimeout=15")
                .arg("-o")
                .arg("ServerAliveInterval=10")
                .arg("-o")
                .arg("ServerAliveCountMax=3")
                .arg(format!("{ssh_user}@{host}"))
                .arg(remote_command)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            hide_child_console(&mut cmd);

            let child = cmd
                .spawn()
                .map_err(|err| format!("SSH_SPAWN_FAILED: {err}"))?;
            let result = wait_child_with_timeout_draining(child, timeout)
                .map(|(stdout, stderr, code)| (stdout, stderr, code, 0usize));
            let _ = fs::remove_dir_all(&tmp_dir);
            return result;
        }

        // Harness-only simulated software key path (compile-time excluded from release builds):
        // exercises the kernel `LOCAL_PEERPID` signing proxy against real OpenSSH `sshd`.
        let proxy = SshSigningProxy::start(Some(id_path), None)?;
        let mut cmd = Command::new("/usr/bin/ssh");
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", proxy.home_dir())
            .env("SSH_AUTH_SOCK", proxy.socket_path())
            .arg("-p")
            .arg(port.to_string())
            .arg("-o")
            .arg("BatchMode=yes")
            .arg("-o")
            .arg("ControlMaster=no")
            .arg("-o")
            .arg("ControlPath=none")
            .arg("-o")
            .arg("ControlPersist=no")
            .arg("-o")
            .arg("ForwardAgent=no")
            .arg("-o")
            .arg("ForwardX11=no")
            .arg("-o")
            .arg("ClearAllForwardings=yes")
            .arg("-o")
            .arg("PermitLocalCommand=no")
            .arg("-o")
            .arg("RequestTTY=no")
            .arg("-o")
            .arg("StrictHostKeyChecking=yes")
            .arg("-o")
            .arg(format!("UserKnownHostsFile={}", known_hosts.display()))
            .arg("-o")
            .arg("ConnectTimeout=15")
            .arg("-o")
            .arg("ServerAliveInterval=10")
            .arg("-o")
            .arg("ServerAliveCountMax=3")
            .arg("-o")
            .arg("IdentitiesOnly=no")
            .arg(format!("{ssh_user}@{host}"))
            .arg(remote_command)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_child_console(&mut cmd);

        let child = cmd
            .spawn()
            .map_err(|err| format!("SSH_SPAWN_FAILED: {err}"))?;
        proxy.authorize_pid(child.id());

        let result = wait_child_with_timeout_draining(child, timeout);
        let rejected = proxy.rejected_unauthorized_peers();
        drop(proxy);
        result.map(|(stdout, stderr, code)| (stdout, stderr, code, rejected))
    }

    #[cfg(not(unix))]
    fn run_isolated_ssh(
        &self,
        _host: &str,
        _port: u16,
        _ssh_user: &str,
        _identity_path: Option<&Path>,
        _remote_command: &str,
        _timeout: Duration,
    ) -> Result<(String, String, i32, usize), String> {
        Err("ISOLATION_UNAVAILABLE: kernel peer-PID SSH signing isolation requires Unix".into())
    }

    /// Resolve ONLY the explicitly authenticated bundled Node binary path.
    /// NEVER searches `PATH` or accepts group/world-writable executables.
    fn resolve_authenticated_node_binary(&self) -> Result<PathBuf, String> {
        let guard = self
            .node_path
            .lock()
            .map_err(|err| format!("ISOLATION_UNAVAILABLE: node path lock poisoned: {err}"))?;
        let Some(path) = guard.as_ref() else {
            return Err(
                "ISOLATION_UNAVAILABLE: authenticated bundled TLS transport executable is not configured (PATH fallback disabled)"
                    .into(),
            );
        };
        if !path.is_absolute() {
            return Err(
                "ISOLATION_UNAVAILABLE: authenticated bundled TLS transport executable must be an absolute path"
                    .into(),
            );
        }
        let canonical = fs::canonicalize(path).map_err(|err| {
            format!("ISOLATION_UNAVAILABLE: authenticated bundled TLS transport executable is inaccessible: {err}")
        })?;
        let meta = fs::metadata(&canonical).map_err(|err| {
            format!("ISOLATION_UNAVAILABLE: unable to stat bundled TLS transport executable: {err}")
        })?;
        if !meta.is_file() {
            return Err(
                "ISOLATION_UNAVAILABLE: authenticated bundled TLS transport path is not a regular file"
                    .into(),
            );
        }
        #[cfg(unix)]
        {
            let mode = meta.permissions().mode();
            if (mode & 0o111) == 0 {
                return Err(
                    "ISOLATION_UNAVAILABLE: authenticated bundled TLS transport binary is not executable"
                        .into(),
                );
            }
            if (mode & 0o002) != 0 {
                return Err(
                    "ISOLATION_UNAVAILABLE: bundled TLS transport binary is world-writable"
                        .into(),
                );
            }
        }
        Ok(canonical)
    }

    fn tls13_pinned_post(
        &self,
        endpoint_url: &str,
        path: &str,
        ca_cert_pem: &str,
        server_cert_sha256: &str,
        authorization: Option<&str>,
        body: &Value,
    ) -> Result<AdminBrokerApiResponse, String> {
        let node = self.resolve_authenticated_node_binary()?;
        let mut cmd = Command::new(node);
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .arg("--input-type=module")
            .arg("-e")
            .arg(TLS13_PINNED_POST_SCRIPT)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_child_console(&mut cmd);
        let mut child = cmd
            .spawn()
            .map_err(|err| format!("TLS_TRANSPORT_SPAWN_FAILED: {err}"))?;
        let request_payload = json!({
            "endpointUrl": endpoint_url,
            "path": path,
            "caCertPem": ca_cert_pem,
            "serverCertSha256": server_cert_sha256,
            "authorization": authorization,
            "body": body,
        });
        {
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| "TLS_TRANSPORT_FAILED: missing stdin pipe".to_string())?;
            serde_json::to_writer(&mut stdin, &request_payload)
                .map_err(|err| format!("TLS_TRANSPORT_WRITE_FAILED: {err}"))?;
        }
        let output = child
            .wait_with_output()
            .map_err(|err| format!("TLS_TRANSPORT_WAIT_FAILED: {err}"))?;
        if !output.status.success() {
            return Err(format!(
                "TLS_TRANSPORT_ERROR: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let parsed: Value = serde_json::from_slice(&output.stdout).map_err(|err| {
            format!(
                "TLS_TRANSPORT_ERROR: malformed transport response: {err} ({})",
                String::from_utf8_lossy(&output.stdout).trim()
            )
        })?;
        if !parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            let code = parsed
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("TLS_TRANSPORT_ERROR");
            let msg = parsed
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("TLS 1.3 transport failure");
            return Err(format!("{code}: {msg}"));
        }
        let status_code = parsed
            .get("statusCode")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u16;
        let resp_body = parsed.get("body").cloned().unwrap_or(Value::Null);
        Ok(AdminBrokerApiResponse {
            status_code,
            body: resp_body,
        })
    }
}

/// Kernel peer-PID-gated per-invocation SSH-agent signing socket proxy.
/// Only allows `SSH_AGENTC_REQUEST_IDENTITIES (11)` and `SSH_AGENTC_SIGN_REQUEST (13)`
/// from the single authorized PID matching the broker-spawned `/usr/bin/ssh` process.
#[cfg(unix)]
pub struct SshSigningProxy {
    proxy_dir: PathBuf,
    home_dir: PathBuf,
    socket_path: PathBuf,
    ephemeral_agent_dir: Option<PathBuf>,
    ephemeral_agent: Option<Child>,
    allowed_pid: Arc<(Mutex<Option<u32>>, Condvar)>,
    stop: Arc<AtomicBool>,
    rejected_unauthorized_peers: Arc<AtomicUsize>,
    thread_handle: Option<thread::JoinHandle<()>>,
}

#[cfg(unix)]
impl SshSigningProxy {
    /// Start a fresh per-invocation signing proxy socket inside a `0700` temp directory.
    pub fn start(
        identity_path: Option<&Path>,
        upstream_auth_sock: Option<&Path>,
    ) -> Result<Self, String> {
        let (base_tmp, home_dir) = create_short_private_socket_dir("p")?;

        let (upstream_sock, ephemeral_agent_dir, ephemeral_agent) =
            if let Some(id_path) = identity_path {
                let (dir, sock, child) = start_ephemeral_ssh_agent(id_path)?;
                (sock, Some(dir), Some(child))
            } else {
                let sock = upstream_auth_sock
                    .ok_or_else(|| {
                        "SSH_AGENT_UNAVAILABLE: no SSH signing agent or dedicated admin key available"
                            .to_string()
                    })?
                    .to_path_buf();
                (sock, None, None)
            };

        let socket_path = base_tmp.join("s.sock");
        let listener = UnixListener::bind(&socket_path)
            .map_err(|err| format!("failed to bind signing proxy socket: {err}"))?;
        set_private_file_mode(&socket_path)?;
        listener
            .set_nonblocking(true)
            .map_err(|err| format!("failed to configure nonblocking listener: {err}"))?;

        let allowed_pid = Arc::new((Mutex::new(None), Condvar::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let rejected = Arc::new(AtomicUsize::new(0));

        let allowed_clone = Arc::clone(&allowed_pid);
        let stop_clone = Arc::clone(&stop);
        let rejected_clone = Arc::clone(&rejected);
        let upstream_clone = upstream_sock.clone();

        let thread_handle = thread::spawn(move || {
            while !stop_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _addr)) => {
                        let expected_pid = wait_for_authorized_pid(&allowed_clone, &stop_clone);
                        let Some(expected) = expected_pid else {
                            continue;
                        };
                        match verify_peer_pid_and_uid(&stream, expected) {
                            Ok(true) => {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                                let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
                                proxy_ssh_agent_session(stream, &upstream_clone);
                            }
                            Ok(false) | Err(_) => {
                                rejected_clone.fetch_add(1, Ordering::SeqCst);
                                drop(stream);
                            }
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            proxy_dir: base_tmp,
            home_dir,
            socket_path,
            ephemeral_agent_dir,
            ephemeral_agent,
            allowed_pid,
            stop,
            rejected_unauthorized_peers: rejected,
            thread_handle: Some(thread_handle),
        })
    }

    /// Publish the exact single child PID permitted to connect to the signing socket.
    pub fn authorize_pid(&self, pid: u32) {
        let (lock, cvar) = &*self.allowed_pid;
        if let Ok(mut guard) = lock.lock() {
            *guard = Some(pid);
            cvar.notify_all();
        }
    }

    /// Path of the per-invocation `LOCAL_PEERPID`-gated signing socket.
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    /// Scrubbed `0700` temporary HOME directory passed to `/usr/bin/ssh`.
    pub fn home_dir(&self) -> &Path {
        &self.home_dir
    }

    /// Number of unauthorized peer connections rejected by kernel peer-PID verification.
    pub fn rejected_unauthorized_peers(&self) -> usize {
        self.rejected_unauthorized_peers.load(Ordering::SeqCst)
    }
}

#[cfg(unix)]
impl Drop for SshSigningProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let (_, cvar) = &*self.allowed_pid;
        cvar.notify_all();
        if let Some(handle) = self.thread_handle.take() {
            let _ = handle.join();
        }
        if let Some(mut agent) = self.ephemeral_agent.take() {
            let _ = agent.kill();
            let _ = agent.wait();
        }
        let _ = fs::remove_dir_all(&self.proxy_dir);
        if let Some(dir) = &self.ephemeral_agent_dir {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

#[cfg(unix)]
fn start_ephemeral_ssh_agent(identity_path: &Path) -> Result<(PathBuf, PathBuf, Child), String> {
    if !identity_path.is_file() {
        return Err(format!(
            "SSH_IDENTITY_NOT_FOUND: key file '{}' does not exist",
            identity_path.display()
        ));
    }
    let (agent_dir, _) = create_short_private_socket_dir("a")?;
    let sock = agent_dir.join("u.sock");

    let mut agent_cmd = Command::new("/usr/bin/ssh-agent");
    agent_cmd
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .arg("-D")
        .arg("-a")
        .arg(&sock)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    hide_child_console(&mut agent_cmd);
    let mut agent = agent_cmd
        .spawn()
        .map_err(|err| format!("SSH_AGENT_SPAWN_FAILED: {err}"))?;

    let ready_deadline = SystemTime::now() + Duration::from_secs(5);
    while !sock.exists() {
        if let Ok(Some(_)) = agent.try_wait() {
            let _ = fs::remove_dir_all(&agent_dir);
            return Err("SSH_AGENT_SPAWN_FAILED: ephemeral ssh-agent exited early".into());
        }
        if SystemTime::now() >= ready_deadline {
            let _ = agent.kill();
            let _ = agent.wait();
            let _ = fs::remove_dir_all(&agent_dir);
            return Err("SSH_AGENT_SPAWN_FAILED: timed out waiting for ephemeral ssh-agent socket".into());
        }
        thread::sleep(Duration::from_millis(15));
    }

    let mut add_cmd = Command::new("/usr/bin/ssh-add");
    add_cmd
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("SSH_AUTH_SOCK", &sock)
        .env("SSH_ASKPASS_REQUIRE", "never")
        .arg(identity_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_child_console(&mut add_cmd);
    let add_out = add_cmd
        .output()
        .map_err(|err| format!("SSH_ADD_FAILED: {err}"))?;
    if !add_out.status.success() {
        let _ = agent.kill();
        let _ = agent.wait();
        let _ = fs::remove_dir_all(&agent_dir);
        return Err(format!(
            "SSH_ADD_FAILED: {}",
            String::from_utf8_lossy(&add_out.stderr).trim()
        ));
    }
    Ok((agent_dir, sock, agent))
}

#[cfg(unix)]
fn wait_for_authorized_pid(
    shared: &Arc<(Mutex<Option<u32>>, Condvar)>,
    stop: &Arc<AtomicBool>,
) -> Option<u32> {
    let (lock, cvar) = &**shared;
    let mut guard = lock.lock().ok()?;
    let deadline = SystemTime::now() + Duration::from_secs(5);
    while guard.is_none() && !stop.load(Ordering::SeqCst) {
        let remaining = deadline
            .duration_since(SystemTime::now())
            .unwrap_or(Duration::ZERO);
        if remaining.is_zero() {
            return None;
        }
        let Ok((next, _)) = cvar.wait_timeout(guard, remaining) else {
            return None;
        };
        guard = next;
    }
    *guard
}

#[cfg(target_os = "macos")]
fn verify_peer_pid_and_uid(stream: &UnixStream, expected_pid: u32) -> Result<bool, String> {
    const SOL_LOCAL: libc::c_int = 0;
    const LOCAL_PEERPID: libc::c_int = 0x002;
    let fd = stream.as_raw_fd();
    let mut peer_pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            SOL_LOCAL,
            LOCAL_PEERPID,
            (&mut peer_pid as *mut libc::pid_t).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(format!(
            "getsockopt(LOCAL_PEERPID) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    let eid_rc = unsafe { libc::getpeereid(fd, &mut euid, &mut egid) };
    if eid_rc != 0 {
        return Err(format!(
            "getpeereid failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let my_uid = unsafe { libc::geteuid() };
    Ok(peer_pid > 0 && (peer_pid as u32) == expected_pid && euid == my_uid)
}

#[cfg(target_os = "linux")]
fn verify_peer_pid_and_uid(stream: &UnixStream, expected_pid: u32) -> Result<bool, String> {
    let fd = stream.as_raw_fd();
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(format!(
            "getsockopt(SO_PEERCRED) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let my_uid = unsafe { libc::geteuid() };
    Ok(cred.pid > 0 && (cred.pid as u32) == expected_pid && cred.uid == my_uid)
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn verify_peer_pid_and_uid(_stream: &UnixStream, _expected_pid: u32) -> Result<bool, String> {
    Err("ISOLATION_UNAVAILABLE: peer PID verification not implemented on this Unix platform".into())
}

#[cfg(unix)]
fn create_short_private_socket_dir(tag: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = if Path::new("/tmp").is_dir() {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    let short_id = &Uuid::new_v4().simple().to_string()[..12];
    let dir = root.join(format!("dsh-{tag}-{short_id}"));
    // Atomic mkdir without create_dir_all prevents pre-existing symlink hijacking in /tmp.
    fs::create_dir(&dir)
        .map_err(|err| format!("failed to create private socket dir {}: {err}", dir.display()))?;
    set_private_dir_mode(&dir)?;
    let home = dir.join("h");
    fs::create_dir(&home)
        .map_err(|err| format!("failed to create private home dir: {err}"))?;
    set_private_dir_mode(&home)?;
    Ok((dir, home))
}

#[cfg(target_os = "macos")]
fn probe_kernel_peer_pid_self() -> Result<u32, String> {
    let (probe_dir, _) = create_short_private_socket_dir("k")?;
    let sock_path = probe_dir.join("p.sock");
    let listener =
        UnixListener::bind(&sock_path).map_err(|err| format!("peerpid probe bind failed: {err}"))?;
    let client = UnixStream::connect(&sock_path)
        .map_err(|err| format!("peerpid probe connect failed: {err}"))?;
    let (server_stream, _) = listener
        .accept()
        .map_err(|err| format!("peerpid probe accept failed: {err}"))?;
    let self_pid = std::process::id();
    let verified = verify_peer_pid_and_uid(&server_stream, self_pid);
    drop(client);
    drop(server_stream);
    drop(listener);
    let _ = fs::remove_dir_all(&probe_dir);
    if verified? {
        Ok(self_pid)
    } else {
        Err("LOCAL_PEERPID self-check returned mismatched PID".into())
    }
}

/// Forward ONLY `SSH_AGENTC_REQUEST_IDENTITIES (11)` and `SSH_AGENTC_SIGN_REQUEST (13)`
/// between the kernel-verified `ssh` child and the upstream signing agent.
#[cfg(unix)]
fn proxy_ssh_agent_session(mut client: UnixStream, upstream_sock: &Path) {
    const MAX_AGENT_FRAME: usize = 256 * 1024;
    const SSH_AGENT_FAILURE: [u8; 5] = [0, 0, 0, 1, 5];
    const SSH_AGENTC_REQUEST_IDENTITIES: u8 = 11;
    const SSH_AGENTC_SIGN_REQUEST: u8 = 13;

    let Ok(mut upstream) = UnixStream::connect(upstream_sock) else {
        return;
    };
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = upstream.set_write_timeout(Some(Duration::from_secs(10)));

    loop {
        let mut len_buf = [0u8; 4];
        if client.read_exact(&mut len_buf).is_err() {
            break;
        }
        let frame_len = u32::from_be_bytes(len_buf) as usize;
        if frame_len == 0 || frame_len > MAX_AGENT_FRAME {
            break;
        }
        let mut payload = vec![0u8; frame_len];
        if client.read_exact(&mut payload).is_err() {
            break;
        }
        let msg_type = payload[0];
        if msg_type != SSH_AGENTC_REQUEST_IDENTITIES && msg_type != SSH_AGENTC_SIGN_REQUEST {
            let _ = client.write_all(&SSH_AGENT_FAILURE);
            continue;
        }
        if upstream.write_all(&len_buf).is_err() || upstream.write_all(&payload).is_err() {
            break;
        }
        let mut resp_len_buf = [0u8; 4];
        if upstream.read_exact(&mut resp_len_buf).is_err() {
            break;
        }
        let resp_len = u32::from_be_bytes(resp_len_buf) as usize;
        if resp_len == 0 || resp_len > MAX_AGENT_FRAME {
            break;
        }
        let mut resp_payload = vec![0u8; resp_len];
        if upstream.read_exact(&mut resp_payload).is_err() {
            break;
        }
        if client.write_all(&resp_len_buf).is_err() || client.write_all(&resp_payload).is_err() {
            break;
        }
    }
}

/// Strictly validate that the native confirmation details shown to the administrator
/// match the exact wire request body before showing the OS confirmation prompt.
pub fn validate_confirmation_binding(
    path: &str,
    body: &Value,
    spec: &AdminConfirmationSpec,
) -> Result<(), String> {
    if spec.organization_name.trim().is_empty() || spec.audience_summary.trim().is_empty() {
        return Err("CONFIRMATION_BINDING_MISMATCH: organizationName and audienceSummary are required".into());
    }
    match path {
        "/v1/org/employees/policy" => {
            let action = match body["enabled"].as_bool() {
                Some(true) => "enable_direct_publish",
                Some(false) => "disable_direct_publish",
                None => return Err("CONFIRMATION_BINDING_MISMATCH: enabled flag required".into()),
            };
            if spec.action != action {
                return Err("CONFIRMATION_BINDING_MISMATCH: publishing policy mismatch".into());
            }
        }
        "/v1/org/employees/unpublish" => {
            if spec.action != "unpublish_employee"
                || spec.request_id.as_deref() != Some(required_str(body, "employeeId")?.as_str())
                || spec.candidate_revision_id.as_deref() != Some(required_str(body, "revisionId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: shared employee or revision mismatch".into());
            }
        }
        "/v1/org/requests/decide" => {
            let decision = required_str(body, "decision")?;
            let expected_action = match decision.as_str() {
                "approve" | "approved" => "approve_publication",
                "reject" | "rejected" => "reject_publication",
                other => {
                    return Err(format!(
                        "CONFIRMATION_BINDING_MISMATCH: unsupported request decision '{other}'"
                    ))
                }
            };
            if spec.action != expected_action {
                return Err(format!(
                    "CONFIRMATION_BINDING_MISMATCH: confirmation action '{}' does not match decision '{}'",
                    spec.action, decision
                ));
            }
            let body_req_id = required_str(body, "requestId")?;
            if spec.request_id.as_deref() != Some(body_req_id.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: requestId mismatch".into());
            }
            let body_manifest = required_str(body, "expectedManifestDigest")?;
            if spec.manifest_digest.as_deref() != Some(body_manifest.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: manifestDigest mismatch".into());
            }
            if let Some(body_rev) = body.get("expectedCandidateRevisionId").and_then(Value::as_str) {
                if spec.candidate_revision_id.as_deref() != Some(body_rev) {
                    return Err("CONFIRMATION_BINDING_MISMATCH: candidateRevisionId mismatch".into());
                }
            } else if spec.candidate_revision_id.as_deref().unwrap_or("").is_empty() {
                return Err("CONFIRMATION_BINDING_MISMATCH: candidateRevisionId is required".into());
            }
            if let Some(body_scope) = body.get("expectedAudienceScope").and_then(Value::as_str) {
                if spec.audience_scope.as_deref() != Some(body_scope) {
                    return Err("CONFIRMATION_BINDING_MISMATCH: audienceScope mismatch".into());
                }
            }
        }
        "/v1/org/requests/activate" => {
            if spec.action != "activate_revision" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected activate_revision action".into());
            }
            let body_req_id = required_str(body, "requestId")?;
            if spec.request_id.as_deref() != Some(body_req_id.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: requestId mismatch".into());
            }
        }
        "/v1/admin/deployments/activate" => {
            if spec.action != "activate_revision" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected activate_revision action".into());
            }
            let body_rev = required_str(body, "revisionId")?;
            if spec.candidate_revision_id.as_deref() != Some(body_rev.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: revisionId mismatch".into());
            }
        }
        "/v1/admin/deployments/rollback" => {
            if spec.action != "rollback_revision" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected rollback_revision action".into());
            }
            let body_rev = required_str(body, "targetRevisionId")?;
            if spec.candidate_revision_id.as_deref() != Some(body_rev.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: targetRevisionId mismatch".into());
            }
        }
        "/v1/admin/deployments/capabilities/disable" => {
            if spec.action != "disable_employee_capability" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected disable_employee_capability action".into());
            }
            let employee_id = required_str(body, "employeeId")?;
            let capability = required_str(body, "capability")?;
            if capability != "web_search" && capability != "web_fetch" {
                return Err(format!("CONFIRMATION_BINDING_MISMATCH: unsupported capability '{capability}'"));
            }
            let audience = required_str(body, "audience")?;
            if audience != "private" && audience != "group" {
                return Err(format!("CONFIRMATION_BINDING_MISMATCH: unsupported audience '{audience}'"));
            }
            let operation_id = required_str(body, "operationId")?;
            if body.get("expectedAuthorizationSeq").and_then(Value::as_u64).is_none() {
                return Err("CONFIRMATION_BINDING_MISMATCH: expectedAuthorizationSeq must be a non-negative integer".into());
            }
            if spec.request_id.as_deref() != Some(operation_id.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: operationId mismatch".into());
            }
            let expected_binding = format!("{employee_id}:{capability}:{audience}");
            if spec.candidate_revision_id.as_deref() != Some(expected_binding.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: employee, capability, or audience binding mismatch".into());
            }
            if !spec.audience_summary.contains(employee_id.as_str())
                || !spec.audience_summary.contains(capability.as_str())
                || !spec.audience_summary.contains(audience.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: audienceSummary must name employeeId, capability, and audience".into());
            }
        }
        "/v1/org/members/remove" => {
            if spec.action != "revoke_member" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected revoke_member action".into());
            }
        }
        "/v1/org/devices/revoke" => {
            if spec.action != "revoke_device" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected revoke_device action".into());
            }
        }
        "/v1/admin/feishu/group-binding/confirm" => {
            if spec.action != "confirm_group_binding" ||
                spec.request_id.as_deref() != Some(required_str(body, "challengeId")?.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: Feishu challenge mismatch".into());
            }
        }
        "/v1/admin/feishu/release" => {
            if spec.action != "release_feishu_app" ||
                spec.request_id.as_deref() != Some(required_str(body, "appId")?.as_str()) ||
                spec.candidate_revision_id.as_deref() != body.get("expectedActiveRevisionId").and_then(Value::as_str) {
                return Err("CONFIRMATION_BINDING_MISMATCH: Feishu app or active revision mismatch".into());
            }
        }
        "/v1/admin/feishu/participants/confirm" => {
            if spec.action != "grant_feishu_participant"
                || spec.request_id.as_deref() != Some(required_str(body, "challengeId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: Feishu participant challenge mismatch".into());
            }
        }
        "/v1/admin/feishu/participants/revoke" => {
            if spec.action != "revoke_feishu_participant"
                || spec.request_id.as_deref() != Some(required_str(body, "grantId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: Feishu participant grant mismatch".into());
            }
        }
        "/v1/admin/schedules/create" => {
            if spec.action != "create_cloud_schedule"
                || spec.request_id.as_deref() != Some(required_str(body, "projectCode")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule create project mismatch".into());
            }
        }
        "/v1/admin/schedules/update" => {
            if spec.action != "update_cloud_schedule"
                || spec.request_id.as_deref() != Some(required_str(body, "scheduleRuleId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule update ID mismatch".into());
            }
        }
        "/v1/admin/schedules/stop" => {
            if spec.action != "stop_cloud_schedule"
                || spec.request_id.as_deref() != Some(required_str(body, "scheduleRuleId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule stop ID mismatch".into());
            }
        }
        "/v1/admin/schedules/trigger" => {
            if spec.action != "trigger_cloud_schedule"
                || spec.request_id.as_deref() != Some(required_str(body, "scheduleRuleId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule trigger ID mismatch".into());
            }
        }
        "/v1/admin/schedules/reconcile" => {
            if spec.action != "reconcile_cloud_schedule"
                || spec.request_id.as_deref() != Some(required_str(body, "occurrenceKey")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule reconciliation key mismatch".into());
            }
        }
        "/v1/admin/dingtalk/route/configure" => {
            if spec.action != "configure_dingtalk_route"
                || spec.request_id.as_deref() != Some(required_str(body, "clientId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: DingTalk clientId mismatch".into());
            }
        }
        "/v1/admin/dingtalk/participants/confirm" => {
            if spec.action != "grant_dingtalk_participant"
                || spec.request_id.as_deref() != Some(required_str(body, "challengeId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: DingTalk participant challenge mismatch".into());
            }
        }
        "/v1/admin/dingtalk/participants/revoke" => {
            if spec.action != "revoke_dingtalk_participant"
                || spec.request_id.as_deref() != Some(required_str(body, "grantId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: DingTalk participant grant mismatch".into());
            }
        }
        "/v1/admin/dingtalk/group-binding/confirm" => {
            if spec.action != "confirm_dingtalk_group"
                || spec.request_id.as_deref() != Some(required_str(body, "challengeId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: DingTalk group challenge mismatch".into());
            }
        }
        "/v1/admin/dingtalk/group-binding/revoke" => {
            if spec.action != "revoke_dingtalk_group"
                || spec.request_id.as_deref() != Some(required_str(body, "routeId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: DingTalk group route mismatch".into());
            }
        }
        "/v1/admin/connectors/resources/enroll" => {
            if spec.action != "enroll_connector_resource"
                || spec.request_id.as_deref() != Some(required_str(body, "resourceId")?.as_str())
                || spec.candidate_revision_id.as_deref() != Some(required_str(body, "recordId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: connector resource enrollment mismatch".into());
            }
        }
        "/v1/admin/connectors/resources/revoke" => {
            if spec.action != "revoke_connector_resource"
                || spec.request_id.as_deref() != Some(required_str(body, "resourceId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: connector resource revocation mismatch".into());
            }
        }
        "/v1/admin/connectors/capabilities/disable" => {
            if spec.action != "disable_connector_capability"
                || spec.request_id.as_deref() != Some(required_str(body, "operationId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: connector capability disable mismatch".into());
            }
            let emp = required_str(body, "employeeId")?;
            let res_id = required_str(body, "resourceId")?;
            let op = required_str(body, "operation")?;
            let aud = required_str(body, "audience")?;
            let expected_binding = format!("{emp}:{res_id}:{op}:{aud}");
            if spec.candidate_revision_id.as_deref() != Some(expected_binding.as_str()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: connector capability tuple mismatch".into());
            }
        }
        "/v1/admin/connectors/credentials/bind" => {
            if spec.action != "bind_connector_credential"
                || spec.request_id.as_deref() != Some(required_str(body, "resourceId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: connector credential binding resource mismatch".into());
            }
        }
        "/v1/admin/connectors/credentials/revoke" => {
            if spec.action != "revoke_connector_credential"
                || spec.request_id.as_deref() != Some(required_str(body, "resourceId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: connector credential revocation resource mismatch".into());
            }
        }
        "/v1/admin/schedules/ceilings/set" => {
            if spec.action != "set_schedule_ceilings" {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule ceilings action mismatch".into());
            }
            if body.as_object().map_or(true, |m| m.is_empty()) {
                return Err("CONFIRMATION_BINDING_MISMATCH: schedule ceilings payload must not be empty".into());
            }
        }
        "/v1/admin/schedules/identities/provision" => {
            if spec.action != "provision_project_identity"
                || spec.request_id.as_deref() != Some(required_str(body, "projectCode")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: project identity provision projectCode mismatch".into());
            }
        }
        "/v1/admin/schedules/identities/rotate" => {
            if spec.action != "rotate_project_identity"
                || spec.request_id.as_deref() != Some(required_str(body, "identityId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: project identity rotate identityId mismatch".into());
            }
        }
        "/v1/admin/schedules/identities/renew" => {
            if spec.action != "renew_project_identity"
                || spec.request_id.as_deref() != Some(required_str(body, "identityId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: project identity renew identityId mismatch".into());
            }
        }
        "/v1/admin/schedules/identities/disable" => {
            if spec.action != "disable_project_identity"
                || spec.request_id.as_deref() != Some(required_str(body, "identityId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: project identity disable identityId mismatch".into());
            }
        }
        "/v1/admin/schedules/identities/enable" => {
            if spec.action != "enable_project_identity"
                || spec.request_id.as_deref() != Some(required_str(body, "identityId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: project identity enable identityId mismatch".into());
            }
        }
        "/v1/admin/schedules/identities/revoke" => {
            if spec.action != "revoke_project_identity"
                || spec.request_id.as_deref() != Some(required_str(body, "identityId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: project identity revoke identityId mismatch".into());
            }
        }
        "/v1/admin/schedules/emergency-disable" => {
            if spec.action != "emergency_disable_schedule"
                || spec.request_id.as_deref() != Some(required_str(body, "scheduleRuleId")?.as_str())
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: emergency schedule disable scheduleRuleId mismatch".into());
            }
        }
        other => {
            return Err(format!("CONFIRMATION_BINDING_MISMATCH: unsupported path '{other}'"));
        }
    }
    Ok(())
}

/// Strictly validate that native confirmation details shown to a designated project manager
/// match the exact `projectCode`, target (`dispatchId` / `scheduleRuleId` / `occurrenceKey`),
/// `action`, and `bindingDigest` in `body`.
pub fn validate_project_schedule_confirmation_binding(
    path: &str,
    body: &Value,
    spec: &ProjectScheduleConfirmationSpec,
) -> Result<(), String> {
    if spec.organization_name.trim().is_empty()
        || spec.project_code.trim().is_empty()
        || spec.target_id.trim().is_empty()
        || spec.audience_summary.trim().is_empty()
    {
        return Err(
            "CONFIRMATION_BINDING_MISMATCH: organizationName, projectCode, targetId, and audienceSummary are required"
                .into(),
        );
    }
    if !is_sha256_hex(spec.binding_digest.trim()) {
        return Err("CONFIRMATION_BINDING_MISMATCH: bindingDigest must be a 64-char lowercase SHA-256 hex digest".into());
    }
    let body_project = required_str(body, "projectCode")?;
    if spec.project_code.trim() != body_project {
        return Err("CONFIRMATION_BINDING_MISMATCH: projectCode mismatch".into());
    }
    match path {
        "/v1/org/projects/schedules/create" => {
            if spec.action != "create_project_schedule" {
                return Err("CONFIRMATION_BINDING_MISMATCH: create action mismatch".into());
            }
            if spec.target_id.trim() != required_str(body, "dispatchId")? {
                return Err("CONFIRMATION_BINDING_MISMATCH: dispatchId mismatch".into());
            }
        }
        "/v1/org/projects/schedules/update" => {
            if spec.action != "update_project_schedule" {
                return Err("CONFIRMATION_BINDING_MISMATCH: update action mismatch".into());
            }
            if spec.target_id.trim() != required_str(body, "scheduleRuleId")? {
                return Err("CONFIRMATION_BINDING_MISMATCH: scheduleRuleId mismatch".into());
            }
        }
        "/v1/org/projects/schedules/stop" => {
            if spec.action != "stop_project_schedule" {
                return Err("CONFIRMATION_BINDING_MISMATCH: stop action mismatch".into());
            }
            if spec.target_id.trim() != required_str(body, "scheduleRuleId")? {
                return Err("CONFIRMATION_BINDING_MISMATCH: scheduleRuleId mismatch".into());
            }
        }
        "/v1/org/projects/schedules/trigger" => {
            if spec.action != "trigger_project_schedule" {
                return Err("CONFIRMATION_BINDING_MISMATCH: trigger action mismatch".into());
            }
            if spec.target_id.trim() != required_str(body, "scheduleRuleId")? {
                return Err("CONFIRMATION_BINDING_MISMATCH: scheduleRuleId mismatch".into());
            }
        }
        "/v1/org/projects/schedules/reconcile" => {
            if spec.action != "reconcile_project_schedule" {
                return Err("CONFIRMATION_BINDING_MISMATCH: reconcile action mismatch".into());
            }
            if spec.target_id.trim() != required_str(body, "occurrenceKey")? {
                return Err("CONFIRMATION_BINDING_MISMATCH: occurrenceKey mismatch".into());
            }
        }
        other => {
            return Err(format!("CONFIRMATION_BINDING_MISMATCH: unsupported project schedule path '{other}'"));
        }
    }
    Ok(())
}

fn bind_group_confirmation(spec: &mut AdminConfirmationSpec, body: &Value, challenge: &Value, tenant_id: &str) -> Result<(), String> {
    if challenge["tenantId"] != tenant_id || challenge["status"] != "captured" ||
        challenge["challengeId"] != body["challengeId"] ||
        spec.candidate_revision_id.as_deref() != Some(required_str(challenge, "targetRevisionId")?.as_str()) {
        return Err("CONFIRMATION_BINDING_MISMATCH: Feishu challenge changed".into());
    }
    let app = required_str(challenge, "appId")?;
    let chat = required_str(challenge, "capturedChatId")?;
    let bot = required_str(body, "botOpenId")?;
    let policy = match body["recipientPolicy"].as_str() {
        Some("dm_only") => "仅私聊",
        Some("group_notice_and_dm") => "群内状态通知，详情私聊",
        Some("group_reply") => "在原群回复正文，群成员可见",
        Some("approved_snapshot_to_group") => "审批后在群内发布",
        _ => return Err("Invalid Feishu recipient policy".into()),
    };
    let readable = body["groupReadable"].as_bool().ok_or("Missing group access policy")?;
    let approvers = body["approvers"].as_array().ok_or("Missing group approvers")?
        .iter().map(|p| required_str(p, "value")).collect::<Result<Vec<_>, _>>()?;
    spec.audience_summary = format!("应用 {app} · 群 {chat} · 机器人 {bot} · {policy} · 群内读取资料 {} · 审批人 {}",
        if readable { "允许" } else { "关闭" }, approvers.join(", "));
    Ok(())
}

fn bind_participant_confirmation(spec: &mut AdminConfirmationSpec, body: &Value, challenge: &Value, tenant_id: &str) -> Result<(), String> {
    if challenge["tenantId"] != tenant_id
        || challenge["status"] != "captured"
        || challenge["challengeId"] != body["challengeId"]
    {
        return Err("CONFIRMATION_BINDING_MISMATCH: Feishu participant challenge changed".into());
    }
    let app = required_str(challenge, "appId")?;
    let label = required_str(challenge, "label")?;
    let project = required_str(challenge, "projectCode")?;
    let chat = required_str(challenge, "capturedChatId")?;
    let person = challenge
        .get("capturedPerson")
        .ok_or("CONFIRMATION_BINDING_MISMATCH: missing verified Feishu identity")?;
    let sender_id = required_str(person, "value")?;
    spec.audience_summary = format!("应用 {app} · 成员 {label} ({sender_id}) · 项目 {project} · 私聊 {chat}");
    Ok(())
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Strictly validate that native confirmation details shown to a designated Phase D approver
/// match the exact immutable writeId, resourceId, recordId, fieldId, fieldName, value digest,
/// bindingDigest, and action in `body`.
pub fn validate_connector_write_confirmation_binding(
    path: &str,
    body: &Value,
    spec: &ConnectorWriteConfirmationSpec,
) -> Result<(), String> {
    if spec.organization_name.trim().is_empty()
        || spec.project_code.trim().is_empty()
        || spec.audience_summary.trim().is_empty()
    {
        return Err(
            "CONFIRMATION_BINDING_MISMATCH: organizationName, projectCode, and audienceSummary are required"
                .into(),
        );
    }
    if !is_sha256_hex(spec.binding_digest.trim()) {
        return Err("CONFIRMATION_BINDING_MISMATCH: bindingDigest must be a 64-char lowercase SHA-256 hex digest".into());
    }
    if !is_sha256_hex(spec.proposed_value_sha256.trim()) {
        return Err("CONFIRMATION_BINDING_MISMATCH: proposedValueSha256 must be a 64-char lowercase SHA-256 hex digest".into());
    }
    if spec.audience != "private" && spec.audience != "group" {
        return Err("CONFIRMATION_BINDING_MISMATCH: audience must be 'private' or 'group'".into());
    }
    let body_write_id = required_str(body, "writeId")?;
    if spec.write_id.trim() != body_write_id {
        return Err("CONFIRMATION_BINDING_MISMATCH: writeId mismatch".into());
    }
    let body_binding = required_str(body, "expectedBindingDigest")?;
    if spec.binding_digest.trim() != body_binding {
        return Err("CONFIRMATION_BINDING_MISMATCH: expectedBindingDigest mismatch".into());
    }
    match path {
        "/v1/org/connectors/writes/decide" => {
            let decision = required_str(body, "decision")?;
            let expected_action = match decision.as_str() {
                "approve" => "approve_connector_write",
                "reject" => "reject_connector_write",
                other => {
                    return Err(format!(
                        "CONFIRMATION_BINDING_MISMATCH: unsupported connector write decision '{other}'"
                    ))
                }
            };
            if spec.action != expected_action {
                return Err(format!(
                    "CONFIRMATION_BINDING_MISMATCH: confirmation action '{}' does not match decision '{}'",
                    spec.action, decision
                ));
            }
            if required_str(body, "expectedResourceId")? != spec.resource_id.trim()
                || required_str(body, "expectedRecordId")? != spec.record_id.trim()
                || required_str(body, "expectedFieldId")? != spec.field_id.trim()
                || required_str(body, "expectedFieldName")? != spec.field_name.trim()
                || required_str(body, "expectedProposedValueSha256")? != spec.proposed_value_sha256.trim()
                || required_str(body, "expectedAudience")? != spec.audience.trim()
            {
                return Err("CONFIRMATION_BINDING_MISMATCH: target resource, record, field, value, or audience mismatch".into());
            }
        }
        "/v1/org/connectors/writes/reconcile" => {
            if spec.action != "reconcile_connector_write" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected reconcile_connector_write action".into());
            }
            let outcome = required_str(body, "outcome")?;
            if !matches!(
                outcome.as_str(),
                "confirmed_applied" | "confirmed_not_applied_cancel" | "confirmed_not_applied_retry"
            ) {
                return Err(format!(
                    "CONFIRMATION_BINDING_MISMATCH: unsupported reconciliation outcome '{outcome}'"
                ));
            }
            if required_str(body, "reason")?.is_empty() {
                return Err("CONFIRMATION_BINDING_MISMATCH: reconciliation reason is required".into());
            }
        }
        other => {
            return Err(format!("CONFIRMATION_BINDING_MISMATCH: unsupported connector write path '{other}'"));
        }
    }
    Ok(())
}

/// Strictly validate that the native confirmation details shown to the designated project manager
/// match the exact pinned task, revision, material digest, destination group, and action in `body`.
pub fn validate_project_publication_confirmation_binding(
    path: &str,
    body: &Value,
    spec: &ProjectPublicationConfirmationSpec,
) -> Result<(), String> {
    if spec.organization_name.trim().is_empty()
        || spec.project_code.trim().is_empty()
        || spec.audience_summary.trim().is_empty()
    {
        return Err(
            "CONFIRMATION_BINDING_MISMATCH: organizationName, projectCode, and audienceSummary are required"
                .into(),
        );
    }
    if !is_sha256_hex(spec.binding_digest.trim()) {
        return Err("CONFIRMATION_BINDING_MISMATCH: bindingDigest must be a 64-char lowercase SHA-256 hex digest".into());
    }
    let body_pub_id = required_str(body, "publicationId")?;
    if spec.publication_id.trim() != body_pub_id {
        return Err("CONFIRMATION_BINDING_MISMATCH: publicationId mismatch".into());
    }
    let body_task_id = required_str(body, "expectedTaskId")?;
    if spec.task_id.trim() != body_task_id {
        return Err("CONFIRMATION_BINDING_MISMATCH: expectedTaskId mismatch".into());
    }
    let body_rev_id = required_str(body, "expectedRevisionId")?;
    if spec.revision_id.trim() != body_rev_id {
        return Err("CONFIRMATION_BINDING_MISMATCH: expectedRevisionId mismatch".into());
    }
    let body_chat_id = required_str(body, "expectedDestinationChatId")?;
    if spec.destination_chat_id.trim() != body_chat_id {
        return Err("CONFIRMATION_BINDING_MISMATCH: expectedDestinationChatId mismatch".into());
    }
    let body_binding = required_str(body, "expectedBindingDigest")?;
    if spec.binding_digest.trim() != body_binding {
        return Err("CONFIRMATION_BINDING_MISMATCH: expectedBindingDigest mismatch".into());
    }

    match spec.payload_kind.as_str() {
        "text_summary" => {
            let sum_sha = spec.summary_sha256.as_deref().map(str::trim).unwrap_or("");
            if !is_sha256_hex(sum_sha) {
                return Err("CONFIRMATION_BINDING_MISMATCH: summarySha256 is required for text_summary".into());
            }
            if path == "/v1/org/project-publications/decide" {
                let body_sum = required_str(body, "expectedSummarySha256")?;
                if body_sum != sum_sha {
                    return Err("CONFIRMATION_BINDING_MISMATCH: expectedSummarySha256 mismatch".into());
                }
            }
        }
        "artifact_version" => {
            let art_id = spec.artifact_id.as_deref().map(str::trim).unwrap_or("");
            let art_ver = spec.artifact_version.unwrap_or(0);
            let art_sha = spec.artifact_sha256.as_deref().map(str::trim).unwrap_or("");
            if art_id.is_empty() || art_ver == 0 || !is_sha256_hex(art_sha) {
                return Err("CONFIRMATION_BINDING_MISMATCH: artifactId, artifactVersion, and artifactSha256 are required for artifact_version".into());
            }
            if path == "/v1/org/project-publications/decide" {
                let body_art_id = required_str(body, "expectedArtifactId")?;
                let body_art_ver = body.get("expectedArtifactVersion").and_then(Value::as_u64).unwrap_or(0);
                let body_art_sha = required_str(body, "expectedArtifactSha256")?;
                if body_art_id != art_id || body_art_ver != art_ver || body_art_sha != art_sha {
                    return Err("CONFIRMATION_BINDING_MISMATCH: artifact binding fields mismatch".into());
                }
            }
        }
        other => {
            return Err(format!(
                "CONFIRMATION_BINDING_MISMATCH: unsupported payloadKind '{other}'"
            ));
        }
    }

    match path {
        "/v1/org/project-publications/decide" => {
            let decision = required_str(body, "decision")?;
            let expected_action = match decision.as_str() {
                "approve" => "approve_project_publication",
                "reject" => "reject_project_publication",
                other => {
                    return Err(format!(
                        "CONFIRMATION_BINDING_MISMATCH: unsupported project publication decision '{other}'"
                    ))
                }
            };
            if spec.action != expected_action {
                return Err(format!(
                    "CONFIRMATION_BINDING_MISMATCH: confirmation action '{}' does not match decision '{}'",
                    spec.action, decision
                ));
            }
        }
        "/v1/org/project-publications/reconcile" => {
            if spec.action != "reconcile_project_publication" {
                return Err("CONFIRMATION_BINDING_MISMATCH: expected reconcile_project_publication action".into());
            }
            let outcome = required_str(body, "outcome")?;
            if !matches!(
                outcome.as_str(),
                "confirmed_sent" | "confirmed_not_sent_retry" | "confirmed_not_sent_cancel"
            ) {
                return Err(format!(
                    "CONFIRMATION_BINDING_MISMATCH: unsupported reconciliation outcome '{outcome}'"
                ));
            }
            let _ = required_str(body, "reason")?;
        }
        other => {
            return Err(format!(
                "CONFIRMATION_BINDING_MISMATCH: unsupported project publication path '{other}'"
            ));
        }
    }
    Ok(())
}

fn required_str(value: &Value, field: &str) -> Result<String, String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| format!("MISSING_FIELD: expected non-empty string field '{field}'"))
}

fn validate_ssh_host(host: &str) -> Result<(), String> {
    let trimmed = host.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 253
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
    {
        return Err(format!("INVALID_SSH_HOST: '{host}'"));
    }
    Ok(())
}

fn validate_ssh_token(value: &str, name: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 256
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '=' | '/'))
    {
        return Err(format!("INVALID_SSH_TOKEN: invalid {name}"));
    }
    Ok(())
}

fn format_known_hosts_host(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

fn compute_ssh_public_key_sha256(base64_blob: &str) -> Result<String, String> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(base64_blob.trim())
        .map_err(|err| format!("SSH_HOST_KEY_INVALID: bad base64 blob: {err}"))?;
    let digest = Sha256::digest(&decoded);
    let encoded = base64::engine::general_purpose::STANDARD_NO_PAD.encode(digest);
    Ok(format!("SHA256:{encoded}"))
}

#[cfg(unix)]
fn set_private_dir_mode(path: &Path) -> Result<(), String> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|err| format!("failed to chmod 0700 {}: {err}", path.display()))
}

#[cfg(not(unix))]
fn set_private_dir_mode(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn set_private_file_mode(path: &Path) -> Result<(), String> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|err| format!("failed to chmod 0600 {}: {err}", path.display()))
}

#[cfg(not(unix))]
fn set_private_file_mode(_path: &Path) -> Result<(), String> {
    Ok(())
}

/// Wait for a spawned child process up to `timeout` while concurrently draining stdout/stderr
/// on dedicated threads so outputs exceeding the OS 64KB pipe buffer can never deadlock.
#[cfg(unix)]
fn wait_child_with_timeout_draining(
    mut child: Child,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    let stdout_handle = child.stdout.take().map(|mut stream| {
        thread::spawn(move || {
            let mut buf = String::new();
            let _ = stream.read_to_string(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut stream| {
        thread::spawn(move || {
            let mut buf = String::new();
            let _ = stream.read_to_string(&mut buf);
            buf
        })
    });
    let deadline = SystemTime::now() + timeout;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|err| format!("SSH_WAIT_FAILED: {err}"))?
        {
            let stdout = stdout_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            let stderr = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            return Ok((stdout, stderr, status.code().unwrap_or(1)));
        }
        if SystemTime::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_handle.map(|h| h.join());
            let _ = stderr_handle.map(|h| h.join());
            return Err("SSH_TIMEOUT: remote SSH operation exceeded deadline".into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// Classification of an SSH identity file inspected by the native broker before use.
#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualifiedSshSigningKeyKind {
    /// Hardware FIDO2 or macOS Secure-Enclave user-presence key (`sk-ssh-ed25519@openssh.com` / `sk-ecdsa-sha2-nistp256@openssh.com`).
    HardwareUserPresenceSk,
    /// Ordinary software private key (rejected in production builds; allowed only under test/harness simulation).
    SoftwareKey,
}

#[cfg(unix)]
fn read_ssh_string<'a>(slice: &'a [u8], cursor: &mut usize) -> Option<&'a [u8]> {
    if *cursor + 4 > slice.len() {
        return None;
    }
    let len = u32::from_be_bytes([
        slice[*cursor],
        slice[*cursor + 1],
        slice[*cursor + 2],
        slice[*cursor + 3],
    ]) as usize;
    *cursor += 4;
    if *cursor + len > slice.len() {
        return None;
    }
    let out = &slice[*cursor..*cursor + len];
    *cursor += len;
    Some(out)
}

/// Inspect an OpenSSH private key file on disk, enforcing strict POSIX permissions (`0600`, non-symlink)
/// and parsing the OpenSSH v1 binary header to classify whether it is a hardware/OS user-presence
/// `sk-*` key handle or an ordinary software private key.
#[cfg(unix)]
pub fn validate_ssh_signing_identity_file(path: &Path) -> Result<QualifiedSshSigningKeyKind, String> {
    let meta = fs::symlink_metadata(path).map_err(|err| {
        format!("SSH_IDENTITY_NOT_FOUND: key file '{}' is inaccessible: {err}", path.display())
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(format!(
            "ISOLATION_UNAVAILABLE: SSH key '{}' must be a regular non-symlink file",
            path.display()
        ));
    }
    let mode = meta.permissions().mode();
    if (mode & 0o077) != 0 {
        return Err(format!(
            "ISOLATION_UNAVAILABLE: SSH key '{}' permissions 0{:o} are accessible to group/others (must be 0600)",
            path.display(),
            mode & 0o777
        ));
    }
    let raw = fs::read_to_string(path).map_err(|err| {
        format!("SSH_IDENTITY_UNREADABLE: failed to read '{}': {err}", path.display())
    })?;
    let mut b64 = String::new();
    let mut in_body = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed == "-----BEGIN OPENSSH PRIVATE KEY-----" {
            in_body = true;
            continue;
        }
        if trimmed == "-----END OPENSSH PRIVATE KEY-----" {
            break;
        }
        if in_body {
            b64.push_str(trimmed);
        }
    }
    if b64.is_empty() {
        return Err("ISOLATION_UNAVAILABLE: SSH identity file is not a valid OpenSSH v1 private key".into());
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&b64)
        .map_err(|err| format!("ISOLATION_UNAVAILABLE: malformed OpenSSH private key base64: {err}"))?;
    const MAGIC: &[u8] = b"openssh-key-v1\0";
    if !decoded.starts_with(MAGIC) {
        return Err("ISOLATION_UNAVAILABLE: unsupported SSH private key header".into());
    }
    let mut cursor = MAGIC.len();
    let _cipher = read_ssh_string(&decoded, &mut cursor)
        .ok_or_else(|| "ISOLATION_UNAVAILABLE: truncated OpenSSH key ciphername".to_string())?;
    let _kdf = read_ssh_string(&decoded, &mut cursor)
        .ok_or_else(|| "ISOLATION_UNAVAILABLE: truncated OpenSSH key kdfname".to_string())?;
    let _kdf_opts = read_ssh_string(&decoded, &mut cursor)
        .ok_or_else(|| "ISOLATION_UNAVAILABLE: truncated OpenSSH key kdfoptions".to_string())?;
    if cursor + 4 > decoded.len() {
        return Err("ISOLATION_UNAVAILABLE: truncated OpenSSH key count".into());
    }
    let num_keys = u32::from_be_bytes([
        decoded[cursor],
        decoded[cursor + 1],
        decoded[cursor + 2],
        decoded[cursor + 3],
    ]);
    cursor += 4;
    if num_keys == 0 {
        return Err("ISOLATION_UNAVAILABLE: OpenSSH private key contains zero keys".into());
    }
    let pub_blob = read_ssh_string(&decoded, &mut cursor)
        .ok_or_else(|| "ISOLATION_UNAVAILABLE: truncated OpenSSH public key blob".to_string())?;
    let mut pub_cursor = 0usize;
    let key_type_bytes = read_ssh_string(pub_blob, &mut pub_cursor)
        .ok_or_else(|| "ISOLATION_UNAVAILABLE: truncated OpenSSH public key algorithm".to_string())?;
    let key_type = std::str::from_utf8(key_type_bytes)
        .map_err(|_| "ISOLATION_UNAVAILABLE: non-UTF8 OpenSSH key algorithm".to_string())?;
    if matches!(
        key_type,
        "sk-ssh-ed25519@openssh.com" | "sk-ecdsa-sha2-nistp256@openssh.com"
    ) {
        Ok(QualifiedSshSigningKeyKind::HardwareUserPresenceSk)
    } else {
        Ok(QualifiedSshSigningKeyKind::SoftwareKey)
    }
}

/// Monotonic epoch seconds helper (used in audit/diagnostics).
pub fn current_epoch_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tempfile::tempdir;

    struct ScriptedConfirmationDriver {
        allow: bool,
        calls: AtomicUsize,
        last_spec: Mutex<Option<AdminConfirmationSpec>>,
    }

    impl ScriptedConfirmationDriver {
        fn new(allow: bool) -> Self {
            Self {
                allow,
                calls: AtomicUsize::new(0),
                last_spec: Mutex::new(None),
            }
        }
    }

    impl ConfirmationDriver for ScriptedConfirmationDriver {
        fn is_available(&self) -> bool {
            true
        }

        fn confirm(&self, spec: &AdminConfirmationSpec) -> Result<bool, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.last_spec.lock() {
                *guard = Some(spec.clone());
            }
            Ok(self.allow)
        }
    }

    fn make_fake_bundled_node(dir: &Path) -> PathBuf {
        let p = dir.join("bundled-node");
        fs::write(&p, "#!/bin/sh\nexit 0\n").expect("write fake bundled node");
        #[cfg(unix)]
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        p
    }

    fn build_openssh_key_with_type(key_type: &str) -> String {
        fn push_ssh_str(buf: &mut Vec<u8>, bytes: &[u8]) {
            buf.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            buf.extend_from_slice(bytes);
        }
        let mut pub_blob = Vec::new();
        push_ssh_str(&mut pub_blob, key_type.as_bytes());
        push_ssh_str(&mut pub_blob, &[1u8; 32]);
        let mut body = Vec::new();
        body.extend_from_slice(b"openssh-key-v1\0");
        push_ssh_str(&mut body, b"none");
        push_ssh_str(&mut body, b"none");
        push_ssh_str(&mut body, b"");
        body.extend_from_slice(&1u32.to_be_bytes());
        push_ssh_str(&mut body, &pub_blob);
        push_ssh_str(&mut body, &[0u8; 16]);
        let encoded = base64::engine::general_purpose::STANDARD.encode(&body);
        format!(
            "-----BEGIN OPENSSH PRIVATE KEY-----\n{encoded}\n-----END OPENSSH PRIVATE KEY-----\n"
        )
    }

    #[test]
    fn direct_publishing_confirmation_binds_policy_and_employee_revision() {
        let mut spec = AdminConfirmationSpec {
            action: "enable_direct_publish".into(), organization_name: "Fixture".into(),
            audience_summary: "Organization".into(), request_id: None, candidate_revision_id: None,
            manifest_digest: None, audience_scope: None,
        };
        let policy = "/v1/org/employees/policy";
        let takedown = "/v1/org/employees/unpublish";
        assert!(CONFIRMATION_REQUIRED_PATHS.contains(&policy));
        assert!(CONFIRMATION_REQUIRED_PATHS.contains(&takedown));
        validate_confirmation_binding(policy, &json!({"enabled":true}), &spec).unwrap();
        assert!(validate_confirmation_binding(policy, &json!({"enabled":false}), &spec).is_err());
        spec.action = "unpublish_employee".into();
        spec.request_id = Some("employee".into());
        spec.candidate_revision_id = Some("revision".into());
        validate_confirmation_binding(takedown, &json!({"employeeId":"employee","revisionId":"revision"}), &spec).unwrap();
        assert!(validate_confirmation_binding(takedown, &json!({"employeeId":"other","revisionId":"revision"}), &spec).is_err());
        assert!(validate_confirmation_binding(takedown, &json!({"employeeId":"employee","revisionId":"other"}), &spec).is_err());
    }

    #[test]
    fn feishu_confirmation_binds_the_captured_chat_and_the_exact_released_application() {
        let mut spec = AdminConfirmationSpec {
            action:"confirm_group_binding".into(), organization_name:"Fixture".into(),
            request_id:Some("challenge".into()), candidate_revision_id:Some("revision".into()),
            manifest_digest:None, audience_scope:None, audience_summary:"untrusted description".into(),
        };
        let path = "/v1/admin/feishu/group-binding/confirm";
        let request = json!({"challengeId":"challenge","groupReadable":false,"approvers":[],
            "botOpenId":"bot","recipientPolicy":"dm_only"});
        let captured = json!({"challengeId":"challenge","appId":"app","tenantId":"tenant",
            "capturedChatId":"chat-123","targetRevisionId":"revision","status":"captured"});
        assert!(validate_confirmation_binding(path, &json!({"challengeId":"other"}), &spec).is_err());
        assert!(bind_group_confirmation(&mut spec, &request, &captured, "other").is_err());
        bind_group_confirmation(&mut spec, &request, &captured, "tenant").unwrap();
        assert!(spec.audience_summary.contains("chat-123"));
        assert!(!spec.audience_summary.contains("untrusted"));
        let mut group_reply = request.clone();
        group_reply["recipientPolicy"] = json!("group_reply");
        bind_group_confirmation(&mut spec, &group_reply, &captured, "tenant").unwrap();
        assert!(spec.audience_summary.contains("在原群回复正文，群成员可见"));
        let release = json!({"appId":"app","expectedActiveRevisionId":"revision"});
        spec.action = "release_feishu_app".into();
        assert!(validate_confirmation_binding("/v1/admin/feishu/release",&release,&spec).is_err());
        spec.request_id = Some("app".into());
        validate_confirmation_binding("/v1/admin/feishu/release",&release,&spec).unwrap();
        spec.candidate_revision_id = None;
        assert!(validate_confirmation_binding("/v1/admin/feishu/release",&release,&spec).is_err());
    }

    #[test]
    fn capability_disable_requires_native_confirmation_and_exact_binding() {
        let path = "/v1/admin/deployments/capabilities/disable";
        assert!(CONFIRMATION_REQUIRED_PATHS.contains(&path));
        assert!(!ADMIN_READ_OR_SETUP_PATHS.contains(&path));
        assert!(ADMIN_READ_OR_SETUP_PATHS.contains(&"/v1/admin/capabilities/status"));
        assert!(ADMIN_READ_OR_SETUP_PATHS.contains(&"/v1/admin/capabilities/readiness"));
        assert!(ADMIN_READ_OR_SETUP_PATHS.contains(&"/v1/org/capabilities/status"));
        let body = json!({
            "employeeId": "emp-1",
            "capability": "web_search",
            "audience": "private",
            "expectedAuthorizationSeq": 4,
            "operationId": "op-disable-1",
            "reason": "operator stop"
        });
        let valid_spec = AdminConfirmationSpec {
            action: "disable_employee_capability".into(),
            organization_name: "Fixture Org".into(),
            request_id: Some("op-disable-1".into()),
            candidate_revision_id: Some("emp-1:web_search:private".into()),
            manifest_digest: None,
            audience_scope: None,
            audience_summary: "员工 emp-1 · 能力 web_search · 范围 private".into(),
        };
        validate_confirmation_binding(path, &body, &valid_spec).unwrap();
        let prompt = MacOsNativeConfirmationDriver::format_prompt(&valid_spec);
        assert!(prompt.contains("立即停用云端员工公开网页能力"));
        assert!(prompt.contains("emp-1"));

        let mut wrong_op = valid_spec.clone();
        wrong_op.request_id = Some("op-other".into());
        assert!(validate_confirmation_binding(path, &body, &wrong_op).is_err());

        let mut wrong_binding = valid_spec.clone();
        wrong_binding.candidate_revision_id = Some("emp-1:web_fetch:private".into());
        assert!(validate_confirmation_binding(path, &body, &wrong_binding).is_err());

        let mut wrong_summary = valid_spec.clone();
        wrong_summary.audience_summary = "停用能力".into();
        assert!(validate_confirmation_binding(path, &body, &wrong_summary).is_err());

        let mut bad_seq = body.clone();
        bad_seq["expectedAuthorizationSeq"] = json!(-1);
        assert!(validate_confirmation_binding(path, &bad_seq, &valid_spec).is_err());

        let mut bad_cap = body.clone();
        bad_cap["capability"] = json!("bash");
        assert!(validate_confirmation_binding(path, &bad_cap, &valid_spec).is_err());
    }

    #[test]
    fn macos_isolation_status_requires_bundled_node_and_local_peerpid_and_fails_closed() {
        let dir = tempdir().expect("tempdir");
        let driver = Arc::new(ScriptedConfirmationDriver::new(true));

        // 1. Missing authenticated bundled Node binary MUST fail closed even when PATH has `node`!
        let unbundled = AdminBroker::with_confirmation_driver(dir.path(), None, driver.clone())
            .expect("broker without bundled node");
        let no_node_status = unbundled.isolation_status();
        assert!(!no_node_status.isolated, "must fail closed without authenticated bundled node");
        assert_eq!(no_node_status.code.as_deref(), Some("ISOLATION_UNAVAILABLE"));

        // 2. With authenticated bundled Node + confirmation + macOS LOCAL_PEERPID -> isolated.
        let fake_node = make_fake_bundled_node(dir.path());
        let broker = AdminBroker::with_confirmation_driver(dir.path(), Some(fake_node), driver)
            .expect("broker");

        #[cfg(target_os = "macos")]
        {
            let status = broker.isolation_status();
            assert!(status.isolated, "expected macOS LOCAL_PEERPID isolation: {status:?}");
            assert_eq!(status.verified_peer_pid, Some(std::process::id()));
            assert_eq!(status.code, None);
        }

        // 3. Simulate unsupported platform / unavailable isolation -> MUST fail closed!
        broker.set_force_isolation_unavailable(true);
        let degraded = broker.isolation_status();
        assert!(!degraded.isolated);
        assert_eq!(degraded.code.as_deref(), Some("ISOLATION_UNAVAILABLE"));

        let err = broker
            .admin_api_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: None,
                server_cert_sha256: None,
                path: "/v1/admin/deployments/inspect".into(),
                body: json!({}),
                confirmation: None,
            })
            .expect_err("must fail closed when isolation unavailable");
        assert!(err.contains("ISOLATION_UNAVAILABLE"), "unexpected err: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn production_ssh_rejects_ambient_agent_and_ordinary_software_key_and_accepts_hardware_sk_header() {
        let dir = tempdir().expect("tempdir");
        let fake_node = make_fake_bundled_node(dir.path());
        let driver = Arc::new(ScriptedConfirmationDriver::new(true));
        let broker = AdminBroker::with_confirmation_driver(dir.path(), Some(fake_node), driver)
            .expect("broker");
        // Production default: simulated signing key is FALSE!

        // 1. Ambient SSH_AUTH_SOCK (no explicit key) MUST fail closed with ISOLATION_UNAVAILABLE!
        let ambient_err = broker
            .run_isolated_ssh("192.0.2.10", 22, "octopus-verify", None, "octopus-ssh-admin-verify", Duration::from_secs(5))
            .expect_err("must reject ambient SSH_AUTH_SOCK");
        assert!(ambient_err.contains("ISOLATION_UNAVAILABLE"), "got: {ambient_err}");

        // 2. Ordinary same-user software ssh-ed25519 key file MUST fail closed in production!
        let sw_key = dir.path().join("id_ed25519");
        fs::write(&sw_key, build_openssh_key_with_type("ssh-ed25519")).expect("write sw key");
        set_private_file_mode(&sw_key).expect("chmod 0600");
        assert_eq!(
            validate_ssh_signing_identity_file(&sw_key).expect("classify sw key"),
            QualifiedSshSigningKeyKind::SoftwareKey
        );
        let sw_err = broker
            .run_isolated_ssh("192.0.2.10", 22, "octopus-verify", Some(&sw_key), "octopus-ssh-admin-verify", Duration::from_secs(5))
            .expect_err("must reject ordinary same-user software SSH key");
        assert!(sw_err.contains("ISOLATION_UNAVAILABLE"), "got: {sw_err}");

        // 3. Hardware/Secure-Enclave FIDO2 user-presence sk-* key classifies cleanly; world-readable rejected!
        let sk_key = dir.path().join("id_ed25519_sk");
        fs::write(&sk_key, build_openssh_key_with_type("sk-ssh-ed25519@openssh.com")).expect("write sk key");
        set_private_file_mode(&sk_key).expect("chmod 0600");
        assert_eq!(
            validate_ssh_signing_identity_file(&sk_key).expect("classify sk key"),
            QualifiedSshSigningKeyKind::HardwareUserPresenceSk
        );
        fs::set_permissions(&sk_key, fs::Permissions::from_mode(0o644)).expect("chmod 0644");
        let perm_err = validate_ssh_signing_identity_file(&sk_key)
            .expect_err("must reject group/world readable key");
        assert!(perm_err.contains("ISOLATION_UNAVAILABLE"), "got: {perm_err}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn signing_proxy_rejects_external_same_user_shell_knowing_exact_socket_path() {
        let dir = tempdir().expect("tempdir");
        let key_path = dir.path().join("id_ed25519");
        let mut keygen = Command::new("/usr/bin/ssh-keygen");
        keygen
            .arg("-t")
            .arg("ed25519")
            .arg("-N")
            .arg("")
            .arg("-f")
            .arg(&key_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_child_console(&mut keygen);
        assert!(keygen.status().expect("ssh-keygen").success());

        let proxy = SshSigningProxy::start(Some(&key_path), None).expect("start proxy");
        let exact_socket_path = proxy.socket_path().to_path_buf();

        // Authorize ONLY the current test process PID (simulating the single spawned ssh child).
        proxy.authorize_pid(std::process::id());

        // 1. Authorized PID connects and lists identities -> receives valid SSH_AGENT_IDENTITIES_ANSWER (12).
        {
            let mut ok_stream = UnixStream::connect(&exact_socket_path).expect("authorized connect");
            ok_stream
                .write_all(&[0, 0, 0, 1, 11])
                .expect("write REQUEST_IDENTITIES");
            let mut len_buf = [0u8; 4];
            ok_stream.read_exact(&mut len_buf).expect("read resp len");
            let resp_len = u32::from_be_bytes(len_buf) as usize;
            let mut resp = vec![0u8; resp_len];
            ok_stream.read_exact(&mut resp).expect("read resp payload");
            assert_eq!(resp[0], 12, "expected SSH_AGENT_IDENTITIES_ANSWER (12)");

            // Disallowed opcode (19 = REMOVE_ALL_IDENTITIES) MUST be blocked with SSH_AGENT_FAILURE (5)!
            ok_stream
                .write_all(&[0, 0, 0, 1, 19])
                .expect("write blocked opcode");
            let mut fail_buf = [0u8; 5];
            ok_stream.read_exact(&mut fail_buf).expect("read failure frame");
            assert_eq!(fail_buf, [0, 0, 0, 1, 5]);
        }

        // 2. Concurrent same-user external agent shell process KNOWING the exact socket path tries to connect!
        let mut attacker = Command::new("/bin/sh");
        attacker
            .arg("-c")
            .arg(
                r#"node --input-type=module -e '
import { createConnection } from "node:net";
const sock = createConnection(process.argv[1]);
let bytes = 0;
sock.on("connect", () => { sock.write(Buffer.from([0, 0, 0, 1, 11])); });
sock.on("data", (d) => { bytes += d.length; });
sock.on("close", () => { console.log("BYTES=" + bytes); process.exit(bytes === 0 ? 0 : 2); });
sock.on("error", () => { console.log("BYTES=0"); process.exit(0); });
' "$1""#,
            )
            .arg("--")
            .arg(&exact_socket_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_child_console(&mut attacker);
        let attack_out = attacker.output().expect("run external shell attacker");
        assert!(
            attack_out.status.success(),
            "external shell received agent bytes! stdout={} stderr={}",
            String::from_utf8_lossy(&attack_out.stdout),
            String::from_utf8_lossy(&attack_out.stderr)
        );
        assert!(
            String::from_utf8_lossy(&attack_out.stdout).contains("BYTES=0"),
            "external shell must receive 0 bytes"
        );
        assert!(
            proxy.rejected_unauthorized_peers() >= 1,
            "proxy must record kernel LOCAL_PEERPID rejection"
        );
    }

    #[test]
    fn host_key_pinning_rejects_mismatched_key_without_silent_overwrite() {
        let dir = tempdir().expect("tempdir");
        let fake_node = make_fake_bundled_node(dir.path());
        let driver = Arc::new(ScriptedConfirmationDriver::new(true));
        let broker = AdminBroker::with_confirmation_driver(dir.path(), Some(fake_node), driver)
            .expect("broker");

        let blob1 = base64::engine::general_purpose::STANDARD.encode(b"ssh-ed25519-key-one-bytes");
        let fp1 = compute_ssh_public_key_sha256(&blob1).expect("fp1");
        let blob2 = base64::engine::general_purpose::STANDARD.encode(b"ssh-ed25519-key-two-tampered");
        let fp2 = compute_ssh_public_key_sha256(&blob2).expect("fp2");

        let pinned = broker
            .trust_ssh_host_key(&TrustSshHostKeyArgs {
                host: "192.0.2.10".into(),
                port: Some(2222),
                public_key_line: format!("[192.0.2.10]:2222 ssh-ed25519 {blob1}"),
                expected_fingerprint_sha256: fp1.clone(),
            })
            .expect("first pin");
        assert_eq!(pinned.status, "matched");

        let mismatch_err = broker
            .trust_ssh_host_key(&TrustSshHostKeyArgs {
                host: "192.0.2.10".into(),
                port: Some(2222),
                public_key_line: format!("[192.0.2.10]:2222 ssh-ed25519 {blob2}"),
                expected_fingerprint_sha256: fp2,
            })
            .expect_err("must reject changed host key");
        assert!(mismatch_err.contains("HOST_KEY_MISMATCH"), "got: {mismatch_err}");
    }

    #[test]
    fn confirmation_binding_blocks_mismatched_revision_or_bypass_and_binds_session_tls_pin() {
        let dir = tempdir().expect("tempdir");
        let fake_node = make_fake_bundled_node(dir.path());
        let cancel_driver = Arc::new(ScriptedConfirmationDriver::new(false));
        let broker = AdminBroker::with_confirmation_driver(
            dir.path(),
            Some(fake_node),
            cancel_driver.clone(),
        )
        .expect("broker");

        let secret_token = "dsh-admsess.sess-1.super-secret-in-ram-only";
        let bound_ca = "-----BEGIN CERTIFICATE-----\nTRUSTED_SESSION_CA\n-----END CERTIFICATE-----";
        let bound_pin = "a".repeat(64);
        {
            let mut guard = broker.sessions.lock().expect("lock");
            guard.insert(
                "tenant-a".into(),
                ActiveAdminSession {
                    info: RedactedAdminSessionInfo {
                        session_id: "sess-1".into(),
                        tenant_id: "tenant-a".into(),
                        organization_name: "Green Eco NGO".into(),
                        member_id: "mem-admin".into(),
                        device_id: "dev-1".into(),
                        endpoint_url: "https://127.0.0.1:8444".into(),
                        expires_at: "2099-01-01T00:00:00.000Z".into(),
                        grant_generation: 1,
                        register_generation: 1,
                    },
                    ca_cert_pem: bound_ca.into(),
                    server_cert_sha256: bound_pin.clone(),
                    session_token: secret_token.into(),
                },
            );
        }

        // Redacted session status NEVER leaks raw bearer token.
        let status_json = serde_json::to_string(&broker.session_status("tenant-a")).expect("json");
        assert!(!status_json.contains(secret_token));

        // Broker directory on disk NEVER contains raw bearer token.
        for entry in fs::read_dir(dir.path().join("admin-broker")).expect("read_dir") {
            let p = entry.expect("entry").path();
            if p.is_file() {
                let text = fs::read_to_string(&p).unwrap_or_default();
                assert!(!text.contains(secret_token));
            }
        }

        // Tampering with CA or leaf pin from WebView MUST fail with ADMIN_SESSION_TLS_PIN_MISMATCH!
        let pin_tamper_err = broker
            .admin_api_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some("-----BEGIN CERTIFICATE-----\nROGUE_CA\n-----END CERTIFICATE-----".into()),
                server_cert_sha256: Some("b".repeat(64)),
                path: "/v1/admin/deployments/inspect".into(),
                body: json!({}),
                confirmation: None,
            })
            .expect_err("must reject WebView-supplied CA/pin mismatch");
        assert!(pin_tamper_err.contains("ADMIN_SESSION_TLS_PIN_MISMATCH"), "got: {pin_tamper_err}");

        // Calling admin_api_request on /v1/org/requests/decide MUST fail closed (cannot bypass confirmation).
        let bypass_err = broker
            .admin_api_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: None,
                server_cert_sha256: None,
                path: "/v1/org/requests/decide".into(),
                body: json!({
                    "requestId": "req-1",
                    "decision": "approved",
                    "expectedManifestDigest": "a".repeat(64),
                }),
                confirmation: None,
            })
            .expect_err("must block unconfirmed approval path");
        assert!(bypass_err.contains("ADMIN_CONFIRMATION_REQUIRED"), "got: {bypass_err}");

        // Mismatched manifestDigest between UI confirmation spec and wire payload MUST fail BEFORE prompting!
        let mismatch_err = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: None,
                server_cert_sha256: None,
                path: "/v1/org/requests/decide".into(),
                body: json!({
                    "requestId": "req-1",
                    "decision": "approved",
                    "expectedCandidateRevisionId": "rev-2",
                    "expectedManifestDigest": "b".repeat(64),
                    "expectedAudienceScope": "organization_wide",
                }),
                confirmation: Some(AdminConfirmationSpec {
                    action: "approve_publication".into(),
                    organization_name: "Green Eco NGO".into(),
                    request_id: Some("req-1".into()),
                    candidate_revision_id: Some("rev-2".into()),
                    manifest_digest: Some("a".repeat(64)),
                    audience_scope: Some("narrow".into()),
                    audience_summary: "Only Alice".into(),
                }),
            })
            .expect_err("must reject confirmation mismatch");
        assert!(mismatch_err.contains("CONFIRMATION_BINDING_MISMATCH"), "got: {mismatch_err}");
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 0);

        // Matching confirmation spec invokes native driver using trusted session CA/pin; cancel stops transmission!
        let cancel_err = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some(bound_ca.into()),
                server_cert_sha256: Some(bound_pin),
                path: "/v1/org/requests/decide".into(),
                body: json!({
                    "requestId": "req-1",
                    "decision": "approved",
                    "expectedCandidateRevisionId": "rev-2",
                    "expectedManifestDigest": "a".repeat(64),
                    "expectedAudienceScope": "narrow",
                }),
                confirmation: Some(AdminConfirmationSpec {
                    action: "approve_publication".into(),
                    organization_name: "Green Eco NGO".into(),
                    request_id: Some("req-1".into()),
                    candidate_revision_id: Some("rev-2".into()),
                    manifest_digest: Some("a".repeat(64)),
                    audience_scope: Some("narrow".into()),
                    audience_summary: "Only Alice".into(),
                }),
            })
            .expect_err("user cancel must stop request");
        assert!(cancel_err.contains("ADMIN_CONFIRMATION_CANCELLED"), "got: {cancel_err}");
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 1);

        let prompt_text = MacOsNativeConfirmationDriver::format_prompt(
            cancel_driver.last_spec.lock().expect("lock").as_ref().expect("spec"),
        );
        assert!(prompt_text.contains("Green Eco NGO"));
        assert!(prompt_text.contains("req-1"));
        assert!(prompt_text.contains("rev-2"));
        assert!(prompt_text.contains("窄范围可见"));
    }

    #[test]
    fn expired_admin_session_is_evicted_from_status_and_privileged_requests() {
        let dir = tempfile::tempdir().expect("tempdir");
        let broker = AdminBroker::new(dir.path(), None).expect("broker");
        {
            let mut guard = broker.sessions.lock().expect("lock");
            guard.insert(
                "tenant-a".into(),
                ActiveAdminSession {
                    info: RedactedAdminSessionInfo {
                        session_id: "sess-expired".into(),
                        tenant_id: "tenant-a".into(),
                        organization_name: "Green Eco NGO".into(),
                        member_id: "host-admin".into(),
                        device_id: "dev-1".into(),
                        endpoint_url: "https://127.0.0.1:8444".into(),
                        expires_at: "2020-01-01T00:00:00.000Z".into(),
                        grant_generation: 1,
                        register_generation: 1,
                    },
                    ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                    server_cert_sha256: "a".repeat(64),
                    session_token: "dsh-admsess.expired.secret".into(),
                },
            );
        }
        assert!(
            broker.session_status("tenant-a").is_none(),
            "expired session must be evicted from session_status"
        );
        let err = broker
            .get_bound_session("tenant-a", "https://127.0.0.1:8444", None, None)
            .expect_err("expired session must be rejected");
        assert!(err.contains("ADMIN_SESSION_REQUIRED"), "got: {err}");
    }

    #[test]
    fn phase_c_schedule_and_dingtalk_mutations_require_native_confirmation_and_exact_binding() {
        let dir = tempfile::tempdir().expect("tempdir");
        let fake_node = make_fake_bundled_node(dir.path());
        let cancel_driver = Arc::new(ScriptedConfirmationDriver::new(false));
        let broker = AdminBroker::with_confirmation_driver(dir.path(), Some(fake_node), cancel_driver.clone()).expect("broker");
        let bound_pin = "b".repeat(64);
        let bound_ca = "-----BEGIN CERTIFICATE-----\nPHASEC\n-----END CERTIFICATE-----";
        {
            let mut guard = broker.sessions.lock().expect("lock");
            guard.insert(
                "tenant-a".into(),
                ActiveAdminSession {
                    info: RedactedAdminSessionInfo {
                        session_id: "sess-phase-c".into(),
                        tenant_id: "tenant-a".into(),
                        organization_name: "Green Eco NGO".into(),
                        member_id: "host-admin".into(),
                        device_id: "dev-1".into(),
                        endpoint_url: "https://127.0.0.1:8444".into(),
                        expires_at: "2099-01-01T00:00:00.000Z".into(),
                        grant_generation: 1,
                        register_generation: 1,
                    },
                    ca_cert_pem: bound_ca.into(),
                    server_cert_sha256: bound_pin.clone(),
                    session_token: "dsh-admsess.phasec.secret".into(),
                },
            );
        }

        for (path, body) in [
            ("/v1/admin/schedules/create", json!({ "projectCode": "proj-a", "title": "Daily" })),
            ("/v1/admin/schedules/stop", json!({ "scheduleRuleId": "rule-1" })),
            ("/v1/admin/schedules/reconcile", json!({ "occurrenceKey": "occ-1", "action": "confirm_delivered" })),
            ("/v1/admin/dingtalk/route/configure", json!({ "clientId": "ding-app", "corpId": "ding-corp" })),
            ("/v1/admin/dingtalk/participants/confirm", json!({ "challengeId": "ch-1" })),
            ("/v1/admin/dingtalk/group-binding/confirm", json!({ "challengeId": "grp-1" })),
        ] {
            let err = broker
                .privileged_request(&AdminBrokerApiRequestArgs {
                    tenant_id: "tenant-a".into(),
                    endpoint_url: "https://127.0.0.1:8444".into(),
                    ca_cert_pem: Some(bound_ca.into()),
                    server_cert_sha256: Some(bound_pin.clone()),
                    path: path.into(),
                    body,
                    confirmation: None,
                })
                .expect_err("Phase C mutation must require confirmation");
            assert!(err.contains("ADMIN_CONFIRMATION_REQUIRED"), "{path}: {err}");
        }

        let mismatch = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some(bound_ca.into()),
                server_cert_sha256: Some(bound_pin.clone()),
                path: "/v1/admin/dingtalk/participants/confirm".into(),
                body: json!({ "challengeId": "ch-real" }),
                confirmation: Some(AdminConfirmationSpec {
                    action: "grant_dingtalk_participant".into(),
                    organization_name: "Green Eco NGO".into(),
                    request_id: Some("ch-other".into()),
                    candidate_revision_id: None,
                    manifest_digest: None,
                    audience_scope: None,
                    audience_summary: "Mismatch".into(),
                }),
            })
            .expect_err("mismatched challengeId must fail binding validation");
        assert!(mismatch.contains("CONFIRMATION_BINDING_MISMATCH"), "got: {mismatch}");

        let cancelled = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some(bound_ca.into()),
                server_cert_sha256: Some(bound_pin),
                path: "/v1/admin/schedules/reconcile".into(),
                body: json!({ "occurrenceKey": "occ-1", "action": "confirm_delivered" }),
                confirmation: Some(AdminConfirmationSpec {
                    action: "reconcile_cloud_schedule".into(),
                    organization_name: "Green Eco NGO".into(),
                    request_id: Some("occ-1".into()),
                    candidate_revision_id: None,
                    manifest_digest: None,
                    audience_scope: None,
                    audience_summary: "Confirm".into(),
                }),
            })
            .expect_err("cancel must abort reconcile");
        assert!(cancelled.contains("ADMIN_CONFIRMATION_CANCELLED"), "got: {cancelled}");
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn feishu_participant_grant_and_revoke_require_native_confirmation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let fake_node = dir.path().join("fake-node");
        fs::write(&fake_node, "#!/bin/sh\nexit 0\n").expect("write fake node");
        #[cfg(unix)]
        fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o700)).expect("chmod fake node");
        let cancel_driver = Arc::new(ScriptedConfirmationDriver {
            allow: false,
            calls: AtomicUsize::new(0),
            last_spec: Mutex::new(None),
        });
        let broker = AdminBroker::with_confirmation_driver(dir.path(), Some(fake_node), cancel_driver.clone())
            .expect("broker");
        let bound_pin = "a".repeat(64);
        let bound_ca = "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----";
        {
            let mut guard = broker.sessions.lock().expect("lock");
            guard.insert(
                "tenant-a".into(),
                ActiveAdminSession {
                    info: RedactedAdminSessionInfo {
                        session_id: "sess-1".into(),
                        tenant_id: "tenant-a".into(),
                        organization_name: "Green Eco NGO".into(),
                        member_id: "host-admin".into(),
                        device_id: "dev-1".into(),
                        endpoint_url: "https://127.0.0.1:8444".into(),
                        expires_at: "2099-01-01T00:00:00.000Z".into(),
                        grant_generation: 1,
                        register_generation: 1,
                    },
                    ca_cert_pem: bound_ca.into(),
                    server_cert_sha256: bound_pin.clone(),
                    session_token: "dsh-admsess.test.secret".into(),
                },
            );
        }
        let unconfirmed_grant = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some(bound_ca.into()),
                server_cert_sha256: Some(bound_pin.clone()),
                path: "/v1/admin/feishu/participants/confirm".into(),
                body: json!({ "challengeId": "pch-1" }),
                confirmation: None,
            })
            .expect_err("participant confirm must require native confirmation");
        assert!(unconfirmed_grant.contains("ADMIN_CONFIRMATION_REQUIRED"), "got: {unconfirmed_grant}");

        let unconfirmed_revoke = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some(bound_ca.into()),
                server_cert_sha256: Some(bound_pin.clone()),
                path: "/v1/admin/feishu/participants/revoke".into(),
                body: json!({ "grantId": "pgr-1" }),
                confirmation: None,
            })
            .expect_err("participant revoke must require native confirmation");
        assert!(unconfirmed_revoke.contains("ADMIN_CONFIRMATION_REQUIRED"), "got: {unconfirmed_revoke}");

        let cancel_revoke = broker
            .privileged_request(&AdminBrokerApiRequestArgs {
                tenant_id: "tenant-a".into(),
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: Some(bound_ca.into()),
                server_cert_sha256: Some(bound_pin),
                path: "/v1/admin/feishu/participants/revoke".into(),
                body: json!({ "grantId": "pgr-1" }),
                confirmation: Some(AdminConfirmationSpec {
                    action: "revoke_feishu_participant".into(),
                    organization_name: "Green Eco NGO".into(),
                    request_id: Some("pgr-1".into()),
                    candidate_revision_id: None,
                    manifest_digest: None,
                    audience_scope: None,
                    audience_summary: "Pilot User A".into(),
                }),
            })
            .expect_err("cancel must abort revoke");
        assert!(cancel_revoke.contains("ADMIN_CONFIRMATION_CANCELLED"), "got: {cancel_revoke}");
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn project_publication_confirmation_is_disjoint_from_admin_sessions_and_binds_exact_material() {
        let dir = tempdir().expect("tempdir");
        let fake_node = make_fake_bundled_node(dir.path());
        let cancel_driver = Arc::new(ScriptedConfirmationDriver::new(false));
        let broker = AdminBroker::with_confirmation_driver(
            dir.path(),
            Some(fake_node),
            cancel_driver.clone(),
        )
        .expect("broker");
        // Verify ZERO SSH admin session is required for designated non-host project managers.
        assert!(broker.session_status("tenant-a").is_none());

        let digest_a = "a".repeat(64);
        let digest_b = "b".repeat(64);
        let pin = "c".repeat(64);

        let valid_spec = ProjectPublicationConfirmationSpec {
            action: "approve_project_publication".into(),
            organization_name: "Green Eco NGO".into(),
            project_code: "proj-b".into(),
            publication_id: "11111111-1111-4111-8111-111111111111".into(),
            task_id: "task-001".into(),
            revision_id: "rev-2".into(),
            destination_chat_id: "oc_group_alpha".into(),
            binding_digest: digest_a.clone(),
            payload_kind: "artifact_version".into(),
            summary_sha256: None,
            artifact_id: Some("22222222-2222-4222-8222-222222222222".into()),
            artifact_version: Some(2),
            artifact_sha256: Some(digest_b.clone()),
            audience_summary: "群 oc_group_alpha · 引用 guidelines.md".into(),
            audience_scope: None,
        };

        let valid_proof = ProjectPublicationActionProofArgs {
            device_id: "33333333-3333-4333-8333-333333333333".into(),
            challenge_id: "44444444-4444-4444-8444-444444444444".into(),
            signature_base64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
            expires_at: "2099-01-01T00:00:00.000Z".into(),
        };

        let valid_body = json!({
            "publicationId": "11111111-1111-4111-8111-111111111111",
            "decision": "approve",
            "expectedTaskId": "task-001",
            "expectedRevisionId": "rev-2",
            "expectedDestinationChatId": "oc_group_alpha",
            "expectedBindingDigest": digest_a,
            "expectedArtifactId": "22222222-2222-4222-8222-222222222222",
            "expectedArtifactVersion": 2,
            "expectedArtifactSha256": digest_b,
            "actionProof": {
                "deviceId": valid_proof.device_id,
                "challengeId": valid_proof.challenge_id,
                "signatureBase64": valid_proof.signature_base64,
            },
        });

        // 1. Host admin path MUST be rejected even with a valid action proof.
        let admin_path_err = broker
            .confirm_project_publication(&ProjectPublicationBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: valid_proof.clone(),
                path: "/v1/org/requests/decide".into(),
                body: valid_body.clone(),
                confirmation: valid_spec.clone(),
            })
            .expect_err("host admin path must be rejected");
        assert!(admin_path_err.contains("UNSUPPORTED_PROJECT_PUBLICATION_PATH"));

        // 2. Raw bearer credentials (`dsh-dev.*` / `dsh-admsess.*`) MUST be rejected.
        let bearer_err = broker
            .confirm_project_publication(&ProjectPublicationBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: ProjectPublicationActionProofArgs {
                    device_id: "dsh-dev.dev1.secret1234567890".into(),
                    ..valid_proof.clone()
                },
                path: "/v1/org/project-publications/decide".into(),
                body: valid_body.clone(),
                confirmation: valid_spec.clone(),
            })
            .expect_err("raw bearer token must be rejected");
        assert!(bearer_err.contains("BEARER_CREDENTIAL_REJECTED"));

        // 2b. Expired single-use proof MUST be rejected before prompting the user.
        let expired_err = broker
            .confirm_project_publication(&ProjectPublicationBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: ProjectPublicationActionProofArgs {
                    expires_at: "2020-01-01T00:00:00.000Z".into(),
                    ..valid_proof.clone()
                },
                path: "/v1/org/project-publications/decide".into(),
                body: valid_body.clone(),
                confirmation: valid_spec.clone(),
            })
            .expect_err("expired action proof must be rejected");
        assert!(expired_err.contains("ACTION_PROOF_EXPIRED"));

        // 3. Tampered destination or artifact SHA-256 fails binding BEFORE prompting the user.
        let mut tampered_body = valid_body.clone();
        tampered_body["expectedDestinationChatId"] = json!("oc_group_evil");
        let mismatch_err = broker
            .confirm_project_publication(&ProjectPublicationBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: valid_proof.clone(),
                path: "/v1/org/project-publications/decide".into(),
                body: tampered_body,
                confirmation: valid_spec.clone(),
            })
            .expect_err("destination mismatch must fail before confirmation");
        assert!(mismatch_err.contains("CONFIRMATION_BINDING_MISMATCH"));
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 0);

        // 4. Valid non-host manager confirmation prompts OS driver without SSH admin session or bearer token; cancel aborts cleanly.
        let cancel_err = broker
            .confirm_project_publication(&ProjectPublicationBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: valid_proof.clone(),
                path: "/v1/org/project-publications/decide".into(),
                body: valid_body,
                confirmation: valid_spec,
            })
            .expect_err("cancel must abort without network request");
        assert!(cancel_err.contains("PROJECT_PUBLICATION_CONFIRMATION_CANCELLED"));
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 1);

        // 5. Handoff & renewed disclosure single-inbox items validate exact binding and prompt accurate native copy.
        let handoff_digest = "e".repeat(64);
        let handoff_spec = ProjectPublicationConfirmationSpec {
            action: "approve_project_publication".into(),
            organization_name: "公益测试机构".into(),
            project_code: "proj-alpha".into(),
            publication_id: "44444444-4444-4444-8444-444444444444".into(),
            task_id: "handoff:hnd-123456".into(),
            revision_id: "handoff-rev:hnd-123456".into(),
            destination_chat_id: "project:proj-beta".into(),
            binding_digest: handoff_digest.clone(),
            payload_kind: "text_summary".into(),
            summary_sha256: Some(handoff_digest.clone()),
            artifact_id: None,
            artifact_version: None,
            artifact_sha256: None,
            audience_summary: "目标项目 proj-beta (project_members)".into(),
            audience_scope: Some("project_members".into()),
        };
        let handoff_body = json!({
            "publicationId": handoff_spec.publication_id,
            "decision": "approve",
            "expectedTaskId": handoff_spec.task_id,
            "expectedRevisionId": handoff_spec.revision_id,
            "expectedDestinationChatId": handoff_spec.destination_chat_id,
            "expectedBindingDigest": handoff_spec.binding_digest,
            "expectedSummarySha256": handoff_digest,
            "actionProof": {
                "deviceId": valid_proof.device_id,
                "challengeId": valid_proof.challenge_id,
                "signatureBase64": valid_proof.signature_base64,
            },
        });
        let handoff_cancel = broker
            .confirm_project_publication(&ProjectPublicationBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: valid_proof.clone(),
                path: "/v1/org/project-publications/decide".into(),
                body: handoff_body,
                confirmation: handoff_spec,
            })
            .expect_err("cancelled handoff confirmation must abort before network");
        assert!(handoff_cancel.contains("PROJECT_PUBLICATION_CONFIRMATION_CANCELLED"));
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 2);
        let handoff_prompt = MacOsNativeConfirmationDriver::format_prompt(&AdminConfirmationSpec {
            action: "approve_project_handoff".into(),
            organization_name: "公益测试机构".into(),
            request_id: Some("44444444-4444-4444-8444-444444444444".into()),
            candidate_revision_id: Some("交接 handoff:hnd-123456 · 目标 project:proj-beta".into()),
            manifest_digest: Some(handoff_digest.clone()),
            audience_scope: Some("project_members".into()),
            audience_summary: "项目 proj-alpha".into(),
        });
        assert!(handoff_prompt.contains("批准项目跨项交接并交付到目标项目"));
        let disclosure_prompt = MacOsNativeConfirmationDriver::format_prompt(&AdminConfirmationSpec {
            action: "approve_disclosure_review".into(),
            organization_name: "公益测试机构".into(),
            request_id: Some("55555555-5555-4555-8555-555555555555".into()),
            candidate_revision_id: Some("复审 disclosure:rev-appr-1 · 目标范围 audience:organization_wide".into()),
            manifest_digest: Some(handoff_digest),
            audience_scope: Some("organization_wide".into()),
            audience_summary: "项目 proj-alpha".into(),
        });
        assert!(disclosure_prompt.contains("批准项目内容复审及公开范围"));
    }

    #[test]
    fn phase_d_connector_write_broker_rejects_host_paths_bearer_tokens_expiry_and_tampered_fields() {
        let dir = tempdir().expect("tempdir");
        let fake_node = make_fake_bundled_node(dir.path());
        let cancel_driver = Arc::new(ScriptedConfirmationDriver::new(false));
        let broker = AdminBroker::with_confirmation_driver(
            dir.path(),
            Some(fake_node),
            cancel_driver.clone(),
        )
        .expect("broker");
        assert!(broker.session_status("tenant-a").is_none());
        let pin = "b".repeat(64);
        let binding_digest = "c".repeat(64);
        let value_sha = "d".repeat(64);
        let valid_spec = ConnectorWriteConfirmationSpec {
            action: "approve_connector_write".into(),
            organization_name: "公益测试机构".into(),
            project_code: "proj-phase-d".into(),
            write_id: "33333333-3333-4333-8333-333333333333".into(),
            resource_id: "feishu-base-test-01".into(),
            record_id: "rec_test_d001".into(),
            field_id: "fld_marker_01".into(),
            field_name: "验收标记".into(),
            proposed_value_sha256: value_sha.clone(),
            binding_digest: binding_digest.clone(),
            audience: "private".into(),
            audience_summary: "项目 proj-phase-d · 验收标记=PASS-D001".into(),
        };
        let valid_proof = ProjectPublicationActionProofArgs {
            device_id: "dev_approver_phase_d".into(),
            challenge_id: "44444444-4444-4444-8444-444444444444".into(),
            signature_base64: "c2lnbmF0dXJlLWRlbW8=".into(),
            expires_at: "2099-01-01T00:00:00.000Z".into(),
        };
        let valid_body = json!({
            "writeId": "33333333-3333-4333-8333-333333333333",
            "decision": "approve",
            "expectedResourceId": "feishu-base-test-01",
            "expectedRecordId": "rec_test_d001",
            "expectedFieldId": "fld_marker_01",
            "expectedFieldName": "验收标记",
            "expectedProposedValueSha256": value_sha,
            "expectedBindingDigest": binding_digest,
            "expectedAudience": "private",
            "actionProof": {
                "deviceId": valid_proof.device_id,
                "challengeId": valid_proof.challenge_id,
                "signatureBase64": valid_proof.signature_base64,
            },
        });

        // 1. Host admin path MUST be rejected on connector write confirmation broker.
        let host_path_err = broker
            .confirm_connector_write(&ConnectorWriteBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: valid_proof.clone(),
                path: "/v1/admin/connectors/resources/enroll".into(),
                body: valid_body.clone(),
                confirmation: valid_spec.clone(),
            })
            .expect_err("host admin path must be rejected");
        assert!(host_path_err.contains("UNSUPPORTED_CONNECTOR_WRITE_PATH"));

        // 2. Raw bearer credentials MUST be rejected.
        let bearer_err = broker
            .confirm_connector_write(&ConnectorWriteBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: ProjectPublicationActionProofArgs {
                    device_id: "dsh-admsess.admin1.secret".into(),
                    ..valid_proof.clone()
                },
                path: "/v1/org/connectors/writes/decide".into(),
                body: valid_body.clone(),
                confirmation: valid_spec.clone(),
            })
            .expect_err("raw bearer token must be rejected");
        assert!(bearer_err.contains("BEARER_CREDENTIAL_REJECTED"));

        // 3. Expired single-use proof MUST be rejected before prompting the user.
        let expired_err = broker
            .confirm_connector_write(&ConnectorWriteBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: ProjectPublicationActionProofArgs {
                    expires_at: "2020-01-01T00:00:00.000Z".into(),
                    ..valid_proof.clone()
                },
                path: "/v1/org/connectors/writes/decide".into(),
                body: valid_body.clone(),
                confirmation: valid_spec.clone(),
            })
            .expect_err("expired action proof must be rejected");
        assert!(expired_err.contains("ACTION_PROOF_EXPIRED"));

        // 4. Tampered proposed value hash or target record fails binding BEFORE prompting.
        let mut tampered_body = valid_body.clone();
        tampered_body["expectedRecordId"] = json!("rec_wrong_row");
        let mismatch_err = broker
            .confirm_connector_write(&ConnectorWriteBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin.clone(),
                action_proof: valid_proof.clone(),
                path: "/v1/org/connectors/writes/decide".into(),
                body: tampered_body,
                confirmation: valid_spec.clone(),
            })
            .expect_err("record mismatch must fail before confirmation");
        assert!(mismatch_err.contains("CONFIRMATION_BINDING_MISMATCH"));
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 0);

        // 5. Valid confirmation invokes OS prompt without SSH admin session; cancel aborts cleanly.
        let cancel_err = broker
            .confirm_connector_write(&ConnectorWriteBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: pin,
                action_proof: valid_proof,
                path: "/v1/org/connectors/writes/decide".into(),
                body: valid_body,
                confirmation: valid_spec,
            })
            .expect_err("cancel must abort without network request");
        assert!(cancel_err.contains("CONNECTOR_WRITE_CONFIRMATION_CANCELLED"));
        assert_eq!(cancel_driver.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn phase_d_connector_admin_confirmation_binding_validates_all_paths() {
        let base_spec = AdminConfirmationSpec {
            action: "enroll_connector_resource".into(),
            organization_name: "公益测试机构".into(),
            request_id: Some("feishu-base-test-01".into()),
            candidate_revision_id: Some("rec_test_d001".into()),
            manifest_digest: None,
            audience_scope: Some("proj-phase-d".into()),
            audience_summary: "表 tbl_test · 记录 rec_test_d001".into(),
        };
        let enroll_body = json!({
            "resourceId": "feishu-base-test-01",
            "projectCode": "proj-phase-d",
            "appToken": "app_test_01",
            "tableId": "tbl_test_01",
            "recordId": "rec_test_d001",
        });
        assert!(validate_confirmation_binding("/v1/admin/connectors/resources/enroll", &enroll_body, &base_spec).is_ok());

        let mut wrong_record = base_spec.clone();
        wrong_record.candidate_revision_id = Some("rec_other_row".into());
        assert!(validate_confirmation_binding("/v1/admin/connectors/resources/enroll", &enroll_body, &wrong_record).is_err());

        let disable_spec = AdminConfirmationSpec {
            action: "disable_connector_capability".into(),
            organization_name: "公益测试机构".into(),
            request_id: Some("op-disable-01".into()),
            candidate_revision_id: Some("emp-01:feishu-base-test-01:read_record:private".into()),
            manifest_digest: None,
            audience_scope: Some("private".into()),
            audience_summary: "停用读取".into(),
        };
        let disable_body = json!({
            "operationId": "op-disable-01",
            "employeeId": "emp-01",
            "resourceId": "feishu-base-test-01",
            "operation": "read_record",
            "audience": "private",
        });
        assert!(validate_confirmation_binding("/v1/admin/connectors/capabilities/disable", &disable_body, &disable_spec).is_ok());

        let mut bad_disable_body = disable_body.clone();
        bad_disable_body["operation"] = json!("update_field");
        assert!(validate_confirmation_binding("/v1/admin/connectors/capabilities/disable", &bad_disable_body, &disable_spec).is_err());
    }

    #[test]
    fn p2_admin_schedule_identity_and_manager_confirm_project_schedule_guards() {
        let dir = tempdir().unwrap();
        let fake_node = make_fake_bundled_node(dir.path());
        let broker = AdminBroker::with_confirmation_driver(
            dir.path(),
            Some(fake_node.clone()),
            Arc::new(ScriptedConfirmationDriver::new(true)),
        ).unwrap();

        // Host-admin P2 bindings validate exact projectCode / identityId / scheduleRuleId.
        let prov_spec = AdminConfirmationSpec {
            action: "provision_project_identity".into(),
            organization_name: "公益测试机构".into(),
            request_id: Some("proj-alpha".into()),
            candidate_revision_id: None,
            manifest_digest: None,
            audience_scope: Some("project_members".into()),
            audience_summary: "为 proj-alpha 签发专用执行身份".into(),
        };
        assert!(validate_confirmation_binding(
            "/v1/admin/schedules/identities/provision",
            &json!({ "projectCode": "proj-alpha" }),
            &prov_spec,
        ).is_ok());
        assert!(validate_confirmation_binding(
            "/v1/admin/schedules/identities/provision",
            &json!({ "projectCode": "proj-other" }),
            &prov_spec,
        ).is_err());

        let disable_id_spec = AdminConfirmationSpec {
            action: "disable_project_identity".into(),
            organization_name: "公益测试机构".into(),
            request_id: Some("11111111-1111-4111-8111-111111111111".into()),
            candidate_revision_id: None,
            manifest_digest: None,
            audience_scope: None,
            audience_summary: "停用项目执行身份".into(),
        };
        assert!(validate_confirmation_binding(
            "/v1/admin/schedules/identities/disable",
            &json!({ "identityId": "11111111-1111-4111-8111-111111111111" }),
            &disable_id_spec,
        ).is_ok());
        assert!(validate_confirmation_binding(
            "/v1/admin/schedules/identities/disable",
            &json!({ "identityId": "22222222-2222-4222-8222-222222222222" }),
            &disable_id_spec,
        ).is_err());

        // Designated manager confirm_project_schedule rejects host-admin paths, raw bearer tokens, expired proof, and tampered payloads!
        let valid_conf = ProjectScheduleConfirmationSpec {
            action: "create_project_schedule".into(),
            organization_name: "公益测试机构".into(),
            project_code: "proj-alpha".into(),
            target_id: "alpha-daily".into(),
            binding_digest: "a".repeat(64),
            audience_summary: "每日 09:00 推送至项目群".into(),
        };
        let valid_proof = ProjectPublicationActionProofArgs {
            device_id: "dev-mgr-1".into(),
            challenge_id: "33333333-3333-4333-8333-333333333333".into(),
            signature_base64: "c2lnbmF0dXJlLWJhc2U2NC12YWxpZA==".into(),
            expires_at: "2099-01-01T00:00:00.000Z".into(),
        };
        let valid_body = json!({
            "projectCode": "proj-alpha",
            "dispatchId": "alpha-daily",
        });

        // 1. Rejects host-admin path strictly!
        let host_path_err = broker.confirm_project_schedule(&ProjectScheduleBrokerArgs {
            endpoint_url: "https://127.0.0.1:8444".into(),
            ca_cert_pem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----".into(),
            server_cert_sha256: "b".repeat(64),
            action_proof: valid_proof.clone(),
            path: "/v1/admin/schedules/ceilings/set".into(),
            body: valid_body.clone(),
            confirmation: valid_conf.clone(),
        }).unwrap_err();
        assert!(host_path_err.contains("UNSUPPORTED_PROJECT_SCHEDULE_PATH"));

        // 2. Rejects raw bearer tokens (dsh-dev.* and dsh-admsess.*)!
        for bad_tok in ["dsh-dev.abc.secret", "dsh-admsess.abc.secret"] {
            let mut bad_proof = valid_proof.clone();
            bad_proof.signature_base64 = bad_tok.into();
            let err = broker.confirm_project_schedule(&ProjectScheduleBrokerArgs {
                endpoint_url: "https://127.0.0.1:8444".into(),
                ca_cert_pem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----".into(),
                server_cert_sha256: "b".repeat(64),
                action_proof: bad_proof,
                path: "/v1/org/projects/schedules/create".into(),
                body: valid_body.clone(),
                confirmation: valid_conf.clone(),
            }).unwrap_err();
            assert!(err.contains("BEARER_CREDENTIAL_REJECTED"));
        }

        // 3. Rejects expired challenge proof!
        let mut exp_proof = valid_proof.clone();
        exp_proof.expires_at = "2020-01-01T00:00:00.000Z".into();
        let exp_err = broker.confirm_project_schedule(&ProjectScheduleBrokerArgs {
            endpoint_url: "https://127.0.0.1:8444".into(),
            ca_cert_pem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----".into(),
            server_cert_sha256: "b".repeat(64),
            action_proof: exp_proof,
            path: "/v1/org/projects/schedules/create".into(),
            body: valid_body.clone(),
            confirmation: valid_conf.clone(),
        }).unwrap_err();
        assert!(exp_err.contains("ACTION_PROOF_EXPIRED"));

        // 4. Rejects tampered projectCode / dispatchId!
        let tamper_err = broker.confirm_project_schedule(&ProjectScheduleBrokerArgs {
            endpoint_url: "https://127.0.0.1:8444".into(),
            ca_cert_pem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----".into(),
            server_cert_sha256: "b".repeat(64),
            action_proof: valid_proof.clone(),
            path: "/v1/org/projects/schedules/create".into(),
            body: json!({ "projectCode": "proj-other", "dispatchId": "alpha-daily" }),
            confirmation: valid_conf.clone(),
        }).unwrap_err();
        assert!(tamper_err.contains("CONFIRMATION_BINDING_MISMATCH"));

        // 5. Rejects when user cancels native OS confirmation!
        let cancel_broker = AdminBroker::with_confirmation_driver(
            dir.path(),
            Some(fake_node),
            Arc::new(ScriptedConfirmationDriver::new(false)),
        ).unwrap();
        let cancel_err = cancel_broker.confirm_project_schedule(&ProjectScheduleBrokerArgs {
            endpoint_url: "https://127.0.0.1:8444".into(),
            ca_cert_pem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----".into(),
            server_cert_sha256: "b".repeat(64),
            action_proof: valid_proof,
            path: "/v1/org/projects/schedules/create".into(),
            body: valid_body,
            confirmation: valid_conf,
        }).unwrap_err();
        assert!(cancel_err.contains("PROJECT_SCHEDULE_CONFIRMATION_CANCELLED"));
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_rfc3339_utc_ms(iso: &str) -> Option<u64> {
    let trimmed = iso.trim();
    let without_z = trimmed.strip_suffix('Z').or_else(|| trimmed.strip_suffix('z'))?;
    let (date_part, time_part) = without_z.split_once('T')?;
    let mut date_it = date_part.split('-');
    let year: i64 = date_it.next()?.parse().ok()?;
    let month: u32 = date_it.next()?.parse().ok()?;
    let day: u32 = date_it.next()?.parse().ok()?;
    if date_it.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (hms, frac) = match time_part.split_once('.') {
        Some((h, f)) => (h, Some(f)),
        None => (time_part, None),
    };
    let mut time_it = hms.split(':');
    let hour: u64 = time_it.next()?.parse().ok()?;
    let min: u64 = time_it.next()?.parse().ok()?;
    let sec: u64 = time_it.next()?.parse().ok()?;
    if time_it.next().is_some() || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let millis: u64 = match frac {
        Some(f) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            let mut padded = f.chars().take(3).collect::<String>();
            while padded.len() < 3 {
                padded.push('0');
            }
            padded.parse().ok()?
        }
        None => 0,
        _ => return None,
    };
    // Howard Hinnant days-from-civil algorithm (UTC proleptic Gregorian calendar).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + (doe as i64) - 719468;
    if days < 0 {
        return None;
    }
    let secs = (days as u64).checked_mul(86400)?
        .checked_add(hour * 3600 + min * 60 + sec)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

fn is_rfc3339_expired(iso: &str) -> bool {
    parse_rfc3339_utc_ms(iso).is_some_and(|exp_ms| exp_ms <= now_unix_ms())
}
