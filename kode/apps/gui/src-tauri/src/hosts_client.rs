//! GUI is a frontend: every host operation goes through the local bridge's
//! admin API, and remote sessions go through `/api/v1/nodes/:node/...`.
//! No remote admin token and no SSH argv live in the GUI process.
use serde_json::Value;
use std::{net::SocketAddr, sync::OnceLock};

static BRIDGE_ADDR: OnceLock<SocketAddr> = OnceLock::new();

pub fn set_bridge_addr(addr: SocketAddr) {
    let _ = BRIDGE_ADDR.set(addr);
}

pub fn bridge_addr() -> SocketAddr {
    BRIDGE_ADDR.get().copied().unwrap_or_else(|| {
        let port = std::env::var("KODE_BRIDGE_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(47870);
        SocketAddr::from(([127, 0, 0, 1], port))
    })
}

pub fn base() -> String {
    format!("http://{}", bridge_addr())
}

pub fn admin_token() -> String {
    let state = crate::persistence::load();
    match state.bridge_token.filter(|t| !t.is_empty()) {
        Some(token) => token,
        None => crate::persistence::load_or_init_bridge_token(),
    }
}

fn segment(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

/// Prefix for all of a node's proxied `/api/v1/...` paths.
pub fn node_base(node: &str) -> String {
    format!("{}/api/v1/nodes/{}", base(), segment(node))
}

/// Node-proxy URL for one of the bridge's `/api/v1/...` paths.
pub fn node_url(node: &str, path: &str) -> String {
    let tail = path.trim_start_matches('/').trim_start_matches("api/v1/");
    format!("{}/api/v1/nodes/{}/{}", base(), segment(node), tail)
}

/// GUI's PTY WebSocket now terminates on the local bridge's node proxy.
pub fn node_ws_url(node: &str) -> String {
    format!(
        "{}/api/v1/nodes/{}/ws?token={}",
        base(),
        segment(node),
        segment(&admin_token())
    )
}

pub fn hosts_url(path: &str) -> String {
    format!("{}/api/v1/hosts{}", base(), path)
}

pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .no_proxy()
        .build()
        .map_err(|e| format!("http client: {e}"))
}

async fn send(method: reqwest::Method, url: String, body: Option<Value>) -> Result<Value, String> {
    let mut req = client()?.request(method, url).bearer_auth(admin_token());
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.map_err(|e| format!("bridge request: {e}"))?;
    let status = resp.status();
    let value = resp.json::<Value>().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(format!(
            "bridge returned {status}: {}",
            value["detail"].as_str().unwrap_or("request failed")
        ));
    }
    Ok(value)
}

pub async fn hosts_get(path: &str) -> Result<Value, String> {
    send(reqwest::Method::GET, hosts_url(path), None).await
}

pub async fn hosts_post(path: &str, body: Value) -> Result<Value, String> {
    send(reqwest::Method::POST, hosts_url(path), Some(body)).await
}

pub async fn hosts_patch(path: &str, body: Value) -> Result<Value, String> {
    send(reqwest::Method::PATCH, hosts_url(path), Some(body)).await
}

pub async fn hosts_delete(path: &str) -> Result<Value, String> {
    send(reqwest::Method::DELETE, hosts_url(path), None).await
}

/// GET on a remote node through the shared node proxy.
pub async fn node_get(node: &str, path: &str, query: &[(&str, &str)]) -> Result<Value, String> {
    let url = node_url(node, path);
    let resp = client()?
        .get(url)
        .bearer_auth(admin_token())
        .query(query)
        .send()
        .await
        .map_err(|e| format!("node request: {e}"))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("node returned {status}: {body}"));
    }
    serde_json::from_str(&body).map_err(|e| format!("node response: {e}"))
}

/// Arbitrary REST call to a remote node through the local bridge proxy.
pub async fn node_send(
    method: reqwest::Method,
    node: &str,
    path: &str,
    query: &[(&str, &str)],
    body: Option<Value>,
) -> Result<Value, String> {
    let mut req = client()?
        .request(method, node_url(node, path))
        .bearer_auth(admin_token())
        .query(query);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.map_err(|e| format!("node request: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(format!("node returned {status}: {}", value["detail"].as_str().unwrap_or(&text)));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_urls_use_the_proxy_prefix() {
        assert!(node_url("dev-box", "/api/v1/fs/list").ends_with("/api/v1/nodes/dev-box/fs/list"));
        assert!(node_url("a b", "/api/v1/memory/pending").contains("/nodes/a+b/"));
        assert!(node_ws_url("dev-box").contains("/api/v1/nodes/dev-box/ws?token="));
    }
}
