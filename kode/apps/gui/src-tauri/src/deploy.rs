//! Deploy or upgrade the shared workbench over SSH and register the same
//! authenticated endpoint for workspace discovery, model probing and PTY traffic.

use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use kode_core::process::HideConsole;
use tauri::{AppHandle, Emitter, State};

use crate::endpoints::register_transport;
use crate::persistence::{self, PersistedEndpoint};
use crate::state::AppState;

const TARBALL_RESOURCE: &str = "resources/kode-remote-memory-bridge-linux-musl.tar.gz";
/// 前端 → 后端的部署请求。
#[derive(Debug, Deserialize)]
pub struct DeployReq {
    /// `user@host` 或 `~/.ssh/config` Host 别名
    pub ssh_host: String,
    /// endpoint 的 UI 显示名。空 = 新建时用 ssh_host;复用时保留旧名。
    #[serde(default)]
    pub display_name: String,
    /// SSH 服务端口(0 / 22 → 默认)
    #[serde(default = "default_ssh_port")]
    pub ssh_port: u16,
}

fn default_ssh_port() -> u16 {
    22
}

/// 后端 → 前端的部署结果。
#[derive(Debug, Serialize)]
pub struct DeployResult {
    /// 创建/复用的 endpoint id
    pub endpoint_id: String,
    /// 本次部署是新建 endpoint 还是复用已有的
    pub endpoint_created: bool,
}

/// 分步进度 payload,通过 `deploy-progress` event 推送。
#[derive(Debug, Clone, Serialize)]
pub struct DeployProgress {
    /// 步骤枚举名(跟前端 STEP_LABELS key 对齐)
    pub step: String,
    /// `running` / `done` / `failed`
    pub status: String,
    /// 人话描述(失败时是错误信息)
    pub message: String,
}

#[tauri::command]
pub async fn deploy_remote_bridge(
    req: DeployReq,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<DeployResult, String> {
    let ssh_host = req.ssh_host.trim().to_string();
    if ssh_host.is_empty() {
        return Err("ssh_host is empty".into());
    }
    let display_name = req.display_name.trim().to_string();

    let active_transport = persistence::load().endpoints.unwrap_or_default().into_iter()
        .find(|ep| matches_ssh(ep, &ssh_host, req.ssh_port))
        .and_then(|ep| state.remote_transports.lock().get(&ep.id).cloned());
    let _deployment = active_transport.as_ref().map(|transport| transport.begin_deployment()).transpose()?;

    let (client, document_url, token) = crate::workbench_state::connection()
        .await.map_err(|error| error.to_string())?;
    let workbench = document_url.trim_end_matches("/documents/session-index");
    emit(&app, "Pairing", "running", "Deploying the shared Kode backend over SSH");
    let paired = match crate::remote_workbench::pair(&client, workbench, &token, &ssh_host, req.ssh_port, true).await {
        Ok(paired) => paired,
        Err(error) => {
            emit(&app, "Pairing", "failed", &error.to_string());
            return Err(error.to_string());
        }
    };
    emit(&app, "Pairing", "done", "SSH backend paired");
    let admin_token = paired.admin_token.ok_or("Paired backend returned no administrator token")?;
    emit(&app, "CreatingEndpoint", "running", "registering endpoint");
    let base_url = format!("http://127.0.0.1:{}", paired.port);
    let (endpoint_id, endpoint_created) = match upsert_endpoint(
        &state,
        &ssh_host,
        req.ssh_port,
        paired.port,
        &base_url,
        &admin_token,
        &display_name,
    ) {
        Ok(v) => v,
        Err(e) => {
            emit(&app, "CreatingEndpoint", "failed", &e);
            return Err(format!("create endpoint failed: {e}"));
        }
    };
    emit(
        &app,
        "CreatingEndpoint",
        "done",
        if endpoint_created {
            "endpoint created"
        } else {
            "endpoint updated (reused)"
        },
    );

    emit(&app, "Done", "done", "deployment complete");
    Ok(DeployResult {
        endpoint_id,
        endpoint_created,
    })
}

/// 定位本地 tarball:优先从当前可执行文件附近找 resource,
/// fallback 到 target/ 编译产物(dev 自测用,允许资源未打包时也能部署)。
pub(crate) fn resolve_local_tarball() -> Result<String, String> {
    // 1. dev/run 模式:target/debug/resources/...
    // 2. app bundle:.../Contents/Resources/resources/...
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let bundle_resource = exe_dir
                .parent()
                .map(|p| p.join("Resources").join(TARBALL_RESOURCE))
                .unwrap_or_default();
            for p in [exe_dir.join(TARBALL_RESOURCE), bundle_resource] {
                if p.exists() && p.metadata().map(|m| m.len() > 0).unwrap_or(false) {
                    return Ok(p.to_string_lossy().into_owned());
                }
            }
        }
    }
    // 2. fallback:repo 根的 target/remote-memory-bridge/ 产物
    let candidates = [
        "target/remote-memory-bridge/kode-remote-memory-bridge-x86_64-unknown-linux-musl.tar.gz",
        "../target/remote-memory-bridge/kode-remote-memory-bridge-x86_64-unknown-linux-musl.tar.gz",
    ];
    for c in candidates {
        let expanded = expand_home(c);
        if std::path::Path::new(&expanded).exists() {
            return Ok(expanded);
        }
    }
    Err(format!(
        "tarball not found. Run `bash deploy/build-remote-memory-bridge.sh --musl` first, \
         or build the GUI with `tauri build` to bundle it as a resource."
    ))
}

fn expand_home(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    p.to_string()
}

/// `scp -P <port> -o BatchMode=yes <src> <host>:<dst>`
/// 注意:scp 的端口参数是大写 `-P`(ssh 是小写 `-p`)。
pub(crate) fn run_scp(
    ssh_host: &str,
    ssh_port: u16,
    local: &str,
    remote: &str,
) -> Result<String, String> {
    let mut cmd = Command::new("scp").hide_console();
    if ssh_port != 0 && ssh_port != 22 {
        cmd.arg("-P").arg(ssh_port.to_string());
    }
    cmd.arg("-o").arg("BatchMode=yes");
    cmd.arg("-o").arg("ConnectTimeout=8");
    cmd.arg(local).arg(format!("{ssh_host}:{remote}"));
    run_and_capture(cmd, "scp")
}

/// `ssh -p <port> -o BatchMode=yes <host> <cmd>`
pub(crate) fn run_ssh(ssh_host: &str, ssh_port: u16, cmd_str: &str) -> Result<String, String> {
    let mut cmd = Command::new("ssh").hide_console();
    if ssh_port != 0 && ssh_port != 22 {
        cmd.arg("-p").arg(ssh_port.to_string());
    }
    cmd.arg("-o").arg("BatchMode=yes");
    cmd.arg("-o").arg("ConnectTimeout=8");
    cmd.arg("-o").arg("ServerAliveInterval=15");
    cmd.arg("-o").arg("ServerAliveCountMax=3");
    cmd.arg(ssh_host).arg(cmd_str);
    run_and_capture(cmd, "ssh")
}

pub(crate) fn run_and_capture(mut cmd: Command, label: &str) -> Result<String, String> {
    let out = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("{label} binary not found in PATH")
            } else {
                format!("spawn {label}: {e}")
            }
        })?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        // stderr 经常混入 ssh 诊断噪声(known_hosts 提示、devcloud 的 "authz success"
        // 鉴权横幅等),这些不是真正的错误。过滤掉已知噪声行,只留有用信息。
        let stderr = filter_ssh_noise(&String::from_utf8_lossy(&out.stderr));
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("exited with code {}", out.status.code().unwrap_or(-1))
        };
        Err(detail)
    }
}

/// 从 stderr 里过滤掉 ssh/scp 的诊断噪声行(不是真正错误)。
///
/// 已知噪声:
/// - `Warning: Permanently added '[host]:port' (ED25519) to the list of known hosts.`
///   首次连新 host 往 known_hosts 加指纹的标准提示
/// - `authz success` / `authz` 相关横幅(devcloud 等环境的鉴权 banner)
/// - 空行
///
/// 保留所有其它行(真正的错误信息)。
fn filter_ssh_noise(stderr: &str) -> String {
    stderr
        .lines()
        .filter(|line| {
            let t = line.trim();
            if t.is_empty() {
                return false;
            }
            if t.starts_with("Warning: Permanently added ") && t.contains("known hosts") {
                return false;
            }
            // devcloud 鉴权横幅(可能带各种前缀/大小写)
            let lower = t.to_ascii_lowercase();
            if lower == "authz success" || lower.starts_with("authz success") {
                return false;
            }
            true
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 同 host 复用:有则更新 token + 重用 id,无则新建 + 注册 transport。
/// 返回 (endpoint_id, created)。
fn upsert_endpoint(
    state: &AppState,
    ssh_host: &str,
    ssh_port: u16,
    remote_port: u16,
    base_url: &str,
    bridge_token: &str,
    display_name: &str,
) -> Result<(String, bool), String> {
    let mut persisted = persistence::load();
    let mut endpoints = persisted.endpoints.clone().unwrap_or_default();

    // 查同 ssh_host 的已有 endpoint
    if let Some(existing) = endpoints.iter_mut().find(|ep| matches_ssh(ep, ssh_host, ssh_port)) {
        existing.token = bridge_token.to_string();
        existing.base_url = base_url.to_string();
        existing.ssh_port = ssh_port;
        existing.ssh_remote_port = remote_port;
        if !display_name.trim().is_empty() {
            existing.display_name = display_name.trim().to_string();
        }
        let id = existing.id.clone();
        let persisted_display_name = existing.display_name.clone();
        let ssh_attachment_dir = existing.ssh_attachment_dir.clone();
        persisted.endpoints = Some(endpoints);
        persistence::save_sync(&persisted).map_err(|e| format!("persist failed: {e}"))?;
        // 重新注册 transport(用新 token)
        register_transport(
            state,
            &PersistedEndpoint {
                id: id.clone(),
                display_name: persisted_display_name,
                base_url: base_url.to_string(),
                token: bridge_token.to_string(),
                ssh_host: ssh_host.to_string(),
                ssh_port,
                ssh_remote_port: remote_port,
                ssh_attachment_dir,
            },
        );
        return Ok((id, false));
    }

    // 新建:id 用 ssh_host 派生(user@host → user-host)
    let id = format!("deployed-{}", ssh_host.replace('@', "-").replace('.', "-"));
    let display_name = if display_name.trim().is_empty() {
        ssh_host.to_string()
    } else {
        display_name.trim().to_string()
    };
    // 防止 id 跟某个已存的撞(理论罕见,但兜底)
    let mut final_id = id.clone();
    let mut suffix = 1;
    while endpoints.iter().any(|e| e.id == final_id) {
        final_id = format!("{id}-{suffix}");
        suffix += 1;
    }

    let new_entry = PersistedEndpoint {
        id: final_id.clone(),
        display_name,
        base_url: base_url.to_string(),
        token: bridge_token.to_string(),
        ssh_host: ssh_host.to_string(),
        ssh_port,
        ssh_remote_port: remote_port,
        ssh_attachment_dir: persistence::default_attachment_dir(),
    };
    endpoints.push(new_entry.clone());
    persisted.endpoints = Some(endpoints);
    persistence::save_sync(&persisted).map_err(|e| format!("persist failed: {e}"))?;
    register_transport(state, &new_entry);

    Ok((final_id, true))
}

fn emit(app: &AppHandle, step: &str, status: &str, message: &str) {
    let _ = app.emit(
        "deploy-progress",
        DeployProgress {
            step: step.to_string(),
            status: status.to_string(),
            message: message.to_string(),
        },
    );
}

fn normalize_ssh_port(port: u16) -> u16 {
    if port == 0 { 22 } else { port }
}

fn matches_ssh(endpoint: &PersistedEndpoint, host: &str, port: u16) -> bool {
    endpoint.ssh_host == host && normalize_ssh_port(endpoint.ssh_port) == normalize_ssh_port(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── filter_ssh_noise ──
    // 托管 SSH 场景:stderr 混了 known_hosts 提示 + authz 横幅 + 真错误,
    // 只应该把真错误留给用户看。

    #[test]
    fn filter_strips_known_hosts_warning() {
        let s = "Warning: Permanently added '[sync-host.example.com]:2222' (ED25519) to the list of known hosts.\nauthz success\n";
        // known_hosts 提示 + authz 横幅都是噪声,全过滤掉
        assert_eq!(filter_ssh_noise(s), "");
    }

    #[test]
    fn filter_strips_authz_success_banner() {
        assert_eq!(filter_ssh_noise("authz success\nreal error"), "real error");
        assert_eq!(filter_ssh_noise("Authz Success"), "");
    }

    #[test]
    fn filter_keeps_real_errors() {
        let s = "bash: pkill: command not found";
        assert_eq!(filter_ssh_noise(s), s);
    }

    #[test]
    fn filter_strips_all_noise_leaves_empty() {
        let s = "\nWarning: Permanently added '[h]:22' (RSA) to the list of known hosts.\nauthz success\n\n";
        assert_eq!(filter_ssh_noise(s), "");
    }

    #[test]
    fn filter_combines_noise_and_real_error() {
        let s = "Warning: Permanently added '[h]:22' (ED25519) to the list of known hosts.\nauthz success\nbash: curl: command not found";
        assert_eq!(filter_ssh_noise(s), "bash: curl: command not found");
    }
}
