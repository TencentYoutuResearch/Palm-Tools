//! Workbench workspace pairing is now just another deployment job on the
//! shared bridge core; GUI no longer uploads a bundle or runs ssh itself.
use anyhow::{bail, Result};
use serde_json::json;
use std::time::Duration;

/// Create/upgrade a shared workbench through `/api/v1/hosts/deploy`.
/// Returns the canonical node_id (same value the GUI exposes as endpoint id).
pub(crate) async fn pair(
    _client: &reqwest::Client,
    _base: &str,
    _token: &str,
    host: &str,
    port: u16,
    upgrade: bool,
) -> Result<String> {
    let mut body = json!({
        "display_name": host,
        "ssh": { "host": host, "port": if port == 0 { 22 } else { port } }
    });
    if upgrade {
        body["node_id"] = json!(format!("ssh-{}", host));
    }
    let job = crate::hosts_client::hosts_post("/deploy", body)
        .await
        .map_err(anyhow::Error::msg)?;
    let id = job["id"].as_str().unwrap_or_default().to_string();
    if id.is_empty() {
        bail!("bridge did not return a deployment job id")
    }
    loop {
        let state = crate::hosts_client::hosts_get(&format!("/deploy/{id}"))
            .await
            .map_err(anyhow::Error::msg)?;
        match state["status"].as_str().unwrap_or_default() {
            "succeeded" => {
                return state["node_id"]
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| anyhow::anyhow!("deployment returned no node id"))
            }
            "failed" | "cancelled" => {
                bail!("{}", state["error"].as_str().unwrap_or("deployment stopped"))
            }
            _ => tokio::time::sleep(Duration::from_millis(200)).await,
        }
    }
}
