//! NDJSON stand-in for the Tauri invoke + Channel surface.

use dsh_desktop::admin_broker::{AdminConfirmationSpec, ConfirmationDriver};
use dsh_desktop::carrier::ShutdownOutcome;
use dsh_desktop::{
    forward_carrier_events, AdminBroker, AdminBrokerApiRequestArgs, CacheBundleArgs,
    ConnectorWriteBrokerArgs, DesktopShell, ExchangeAdminSessionArgs, ProjectPublicationBrokerArgs,
    ProjectScheduleBrokerArgs, RuntimeConfig, SshInstallArgs,
    SshVerifyChallengeArgs, TrustSshHostKeyArgs,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Harness-only deterministic confirmation driver (never compiled into the production desktop binary).
struct HarnessConfirmationDriver {
    allow: bool,
}

impl ConfirmationDriver for HarnessConfirmationDriver {
    fn is_available(&self) -> bool {
        true
    }

    fn confirm(&self, _spec: &AdminConfirmationSpec) -> Result<bool, String> {
        Ok(self.allow)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TenantIdArgs {
    tenant_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OptionalTenantIdArgs {
    tenant_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostKeyProbeArgs {
    host: String,
    port: Option<u16>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForceIsolationArgs {
    unavailable: bool,
}

#[derive(Debug, Deserialize)]
struct HarnessRequest {
    id: u64,
    cmd: String,
    #[serde(default)]
    args: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureArgs {
    node_path: Option<String>,
    runtime_path: Option<String>,
    workspace_root: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SendArgs {
    line: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedProfileArgs {
    profile_dir: PathBuf,
    resources_dir: PathBuf,
    revision: String,
}

fn env_dir(name: &str, default: PathBuf) -> PathBuf {
    std::env::var_os(name).map(PathBuf::from).unwrap_or(default)
}

fn write_line(out: &Mutex<std::io::Stdout>, value: &Value) -> Result<(), String> {
    let mut guard = out.lock().map_err(|error| error.to_string())?;
    writeln!(guard, "{value}").map_err(|error| error.to_string())?;
    guard.flush().map_err(|error| error.to_string())
}

fn reply_ok(out: &Mutex<std::io::Stdout>, id: u64, result: Value) -> Result<(), String> {
    write_line(out, &json!({ "id": id, "ok": true, "result": result }))
}

fn reply_err(out: &Mutex<std::io::Stdout>, id: u64, error: impl ToString) -> Result<(), String> {
    write_line(
        out,
        &json!({ "id": id, "ok": false, "error": error.to_string() }),
    )
}

fn dispatch(
    shell: &Arc<Mutex<DesktopShell>>,
    broker: &Arc<AdminBroker>,
    out: &Arc<Mutex<std::io::Stdout>>,
    mut request: HarnessRequest,
) -> Result<(), String> {
    // Tauri wraps typed broker arguments in `args`; direct harness callers pass them flat.
    if request.cmd.starts_with("admin_broker_") {
        let tauri_args = request
            .args
            .as_object_mut()
            .filter(|args| args.len() == 1)
            .and_then(|args| args.remove("args"));
        if let Some(args) = tauri_args {
            request.args = args;
        }
    }
    match request.cmd.as_str() {
        "admin_broker_isolation_status" => {
            return reply_ok(
                out,
                request.id,
                serde_json::to_value(broker.isolation_status()).map_err(|e| e.to_string())?,
            );
        }
        "admin_broker_set_isolation_unavailable_for_harness" => {
            let args: ForceIsolationArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            broker.set_force_isolation_unavailable(args.unavailable);
            return reply_ok(out, request.id, Value::Null);
        }
        "admin_broker_session_status" => {
            let args: TenantIdArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return reply_ok(
                out,
                request.id,
                serde_json::to_value(broker.session_status(&args.tenant_id))
                    .map_err(|e| e.to_string())?,
            );
        }
        "admin_broker_clear_session" => {
            let args: OptionalTenantIdArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            broker.clear_session(args.tenant_id.as_deref());
            return reply_ok(out, request.id, Value::Null);
        }
        "admin_broker_ssh_host_key_probe" => {
            let args: HostKeyProbeArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.probe_ssh_host_key(&args.host, args.port) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_ssh_trust_host_key" => {
            let args: TrustSshHostKeyArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.trust_ssh_host_key(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_ssh_verify_challenge" => {
            let args: SshVerifyChallengeArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.ssh_verify_challenge(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_exchange_admin_session" => {
            let args: ExchangeAdminSessionArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.exchange_admin_session(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_privileged_request" => {
            let args: AdminBrokerApiRequestArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.privileged_request(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_admin_api" => {
            let args: AdminBrokerApiRequestArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.admin_api_request(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_confirm_project_publication" => {
            let args: ProjectPublicationBrokerArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.confirm_project_publication(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_confirm_connector_write" => {
            let args: ConnectorWriteBrokerArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.confirm_connector_write(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_confirm_project_schedule" => {
            let args: ProjectScheduleBrokerArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.confirm_project_schedule(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_pick_bootstrap_identity" => {
            return match broker.pick_bootstrap_identity() {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_discover_linux" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.discover_linux(args) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_cloud_model" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.cloud_model(args) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_cloud_web_search" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.cloud_web_search(args) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_cloud_feishu" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.cloud_feishu(args) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_cloud_dingtalk" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.cloud_dingtalk(args) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_saved_linux_status" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.saved_linux_status(args) {
                Ok(value) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(value).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_reconnect_saved_linux" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.reconnect_saved_linux(args) {
                Ok(value) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(value).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_update_saved_linux_key" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.update_saved_linux_key(args) {
                Ok(value) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(value).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_install_saved_linux" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.install_saved_linux(args) {
                Ok(()) => reply_ok(out, request.id, Value::Null),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_resume_saved_linux" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.resume_saved_linux(args) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_disconnect_saved_linux" => {
            let args = serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.disconnect_saved_linux(args) {
                Ok(()) => reply_ok(out, request.id, Value::Null),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_enroll_linux" => {
            return match broker.enroll_linux(request.args["connectionId"].as_str().ok_or("connectionId required")?) {
                Ok(value) => reply_ok(out, request.id, value),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        "admin_broker_ssh_install" => {
            let args: SshInstallArgs =
                serde_json::from_value(request.args).map_err(|e| e.to_string())?;
            return match broker.ssh_install(&args) {
                Ok(res) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(res).map_err(|e| e.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            };
        }
        _ => {}
    }
    let mut guard = shell.lock().map_err(|error| error.to_string())?;
    match request.cmd.as_str() {
        "seed_profile" => {
            let args: SeedProfileArgs = serde_json::from_value(request.args)
                .map_err(|error| error.to_string())?;
            match dsh_desktop::app::seed_profile_for_harness(
                &args.profile_dir, &args.resources_dir, &args.revision,
            ) {
                Ok(outcome) => reply_ok(out, request.id, json!({ "outcome": outcome })),
                Err(error) => reply_err(out, request.id, error),
            }
        }
        "runtime_configure" => {
            let args: ConfigureArgs =
                serde_json::from_value(request.args).map_err(|error| error.to_string())?;
            match guard.configure(&RuntimeConfig {
                node_path: args.node_path,
                runtime_path: args.runtime_path,
                workspace_root: args.workspace_root,
            }) {
                Ok(config) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(config).map_err(|error| error.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            }
        }
        "runtime_get_config" => match guard.get_config() {
            Ok(config) => reply_ok(
                out,
                request.id,
                serde_json::to_value(config).map_err(|error| error.to_string())?,
            ),
            Err(error) => reply_err(out, request.id, error),
        },
        "runtime_resolve" => match guard.resolve() {
            Ok(resolved) => reply_ok(
                out,
                request.id,
                serde_json::to_value(resolved).map_err(|error| error.to_string())?,
            ),
            Err(error) => reply_err(out, request.id, error),
        },
        "carrier_open" => match guard.carrier_open() {
            Ok(result) => {
                let generation_id = result.generation_id.clone();
                let payload = serde_json::to_value(&result).map_err(|error| error.to_string())?;
                drop(guard);
                let shared = Arc::clone(shell);
                let out_events = Arc::clone(out);
                forward_carrier_events(shared, generation_id, move |event| {
                    serde_json::to_value(&event)
                        .ok()
                        .and_then(|value| write_line(&out_events, &value).ok())
                        .is_some()
                });
                reply_ok(out, request.id, payload)
            }
            Err(error) => reply_err(out, request.id, error),
        },
        "carrier_send" => {
            let args: SendArgs =
                serde_json::from_value(request.args).map_err(|error| error.to_string())?;
            match guard.carrier_send(&args.line) {
                Ok(()) => reply_ok(out, request.id, Value::Null),
                Err(error) => reply_err(out, request.id, error),
            }
        }
        "carrier_close" => match guard.shutdown_for_harness() {
            Ok(Some(ShutdownOutcome::Killed)) => {
                reply_err(out, request.id, "companion shutdown exceeded 5s")
            }
            Ok(_) => reply_ok(out, request.id, Value::Null),
            Err(error) => reply_err(out, request.id, error),
        },
        "cache_bundle" => {
            let args: CacheBundleArgs =
                serde_json::from_value(request.args).map_err(|error| error.to_string())?;
            match guard.cache_bundle_from_args(&args) {
                Ok(result) => reply_ok(
                    out,
                    request.id,
                    serde_json::to_value(result).map_err(|error| error.to_string())?,
                ),
                Err(error) => reply_err(out, request.id, error),
            }
        }
        other => reply_err(out, request.id, format!("unknown command: {other}")),
    }
}

fn main() {
    let home = env_dir(
        "DSH_DESKTOP_HARNESS_HOME",
        std::env::current_dir()
            .expect("cwd")
            .join(".dsh-desktop-harness"),
    );
    let config_dir = env_dir("DSH_DESKTOP_HARNESS_CONFIG", home.join("config"));
    let cache_root = env_dir("DSH_DESKTOP_HARNESS_CACHE", home.join("cache"));
    let cli_path = env_dir(
        "DSH_DESKTOP_HARNESS_CLI",
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/installed-runtime-cli.js"),
    );
    let path_value = std::env::var("PATH").unwrap_or_default();
    std::fs::create_dir_all(&config_dir).expect("create harness config dir");
    std::fs::create_dir_all(&cache_root).expect("create harness cache dir");
    let allow_confirm = std::env::var("DSH_HARNESS_CONFIRM_ADMIN").as_deref() != Ok("deny");
    let explicit_node = std::env::var_os("DSH_DESKTOP_HARNESS_NODE").map(PathBuf::from);
    let broker = Arc::new(
        AdminBroker::with_confirmation_driver(
            &config_dir,
            explicit_node,
            Arc::new(HarnessConfirmationDriver {
                allow: allow_confirm,
            }),
        )
        .expect("create harness admin broker"),
    );
    if std::env::var("DSH_HARNESS_ALLOW_SIMULATED_SIGNING_KEY").as_deref() == Ok("1") {
        broker.set_allow_simulated_signing_key_for_harness(true);
    }
    broker.monitor_registered_connections();
    let shell = Arc::new(Mutex::new(DesktopShell::new(
        config_dir,
        cache_root,
        cli_path,
        path_value,
        dsh_desktop::runtime::BundledResources::default(),
    )));
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) if !line.is_empty() => line,
            Ok(_) => continue,
            Err(error) => {
                eprintln!("carrier-harness stdin: {error}");
                break;
            }
        };
        let request: HarnessRequest = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => {
                let _ = write_line(&out, &json!({ "ok": false, "error": error.to_string() }));
                continue;
            }
        };
        if let Err(error) = dispatch(&shell, &broker, &out, request) {
            eprintln!("carrier-harness: {error}");
            break;
        }
    }
    if let Ok(mut guard) = shell.lock() {
        if let Err(error) = guard.shutdown_for_harness() {
            eprintln!("carrier-harness shutdown: {error}");
        }
    };
}
