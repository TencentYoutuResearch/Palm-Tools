//! GUI deploy panel adapter. The only implementation of SSH deployment lives
//! in `kode_bridge::remote_hosts`; this module just creates an admin-API job
//! and mirrors its steps into the existing `deploy-progress` Tauri event.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Deserialize)]
pub struct DeployReq {
    pub ssh_host: String,
    pub display_name: Option<String>,
    #[serde(default)]
    pub ssh_port: u16,
    /// Legacy field: the workbench port is discovered by the bootstrap now.
    #[serde(default)]
    pub remote_port: Option<u16>,
}

#[derive(Debug, Serialize)]
pub struct DeployResult {
    pub endpoint_id: String,
    pub endpoint_created: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct DeployProgress {
    pub step: String,
    pub status: String,
    pub message: String,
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

fn body(req: &DeployReq) -> Value {
    json!({
        "display_name": req.display_name.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| req.ssh_host.clone()),
        "ssh": { "host": req.ssh_host, "port": if req.ssh_port == 0 { 22 } else { req.ssh_port } }
    })
}

#[tauri::command]
pub async fn deploy_remote_bridge(req: DeployReq, app: AppHandle) -> Result<DeployResult, String> {
    if req.ssh_host.trim().is_empty() {
        return Err("ssh_host is required".into());
    }
    let job = crate::hosts_client::hosts_post("/deploy", body(&req)).await?;
    let id = job["id"]
        .as_str()
        .ok_or_else(|| "bridge did not return a deployment job id".to_string())?
        .to_string();
    let upgrade = job["upgrade"].as_bool().unwrap_or(false);
    let mut emitted: Vec<(String, String)> = Vec::new();
    loop {
        let state = crate::hosts_client::hosts_get(&format!("/deploy/{id}")).await?;
        for step in state["steps"].as_array().unwrap_or(&Vec::new()) {
            let name = step["step"].as_str().unwrap_or_default().to_string();
            let status = step["status"].as_str().unwrap_or_default().to_string();
            let key = (name.clone(), status.clone());
            if emitted.contains(&key) {
                continue;
            }
            emitted.push(key);
            emit(
                &app,
                &name,
                &status,
                step["message"].as_str().unwrap_or_default(),
            );
        }
        match state["status"].as_str().unwrap_or_default() {
            "succeeded" => {
                let node_id = state["node_id"].as_str().unwrap_or_default().to_string();
                return Ok(DeployResult {
                    endpoint_id: node_id,
                    endpoint_created: !upgrade,
                });
            }
            "failed" | "cancelled" => {
                return Err(state["error"]
                    .as_str()
                    .unwrap_or("deployment stopped")
                    .to_string());
            }
            _ => tokio::time::sleep(Duration::from_millis(200)).await,
        }
    }
}

/// Cancel an in-flight deployment from the GUI.
#[tauri::command]
pub async fn cancel_remote_deploy(job_id: String) -> Result<Value, String> {
    crate::hosts_client::hosts_post(&format!("/deploy/{job_id}/cancel"), json!({})).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_maps_to_the_shared_deploy_job_shape() {
        let req = DeployReq {
            ssh_host: "dev.example".into(),
            display_name: None,
            ssh_port: 2202,
            remote_port: Some(9870),
        };
        let value = body(&req);
        assert_eq!(value["display_name"], "dev.example");
        assert_eq!(value["ssh"]["port"], 2202);
        assert!(value.get("token").is_none());
        assert!(value.get("remote_port").is_none());
    }
}
