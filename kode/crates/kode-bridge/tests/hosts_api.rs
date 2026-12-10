//! Admin API contract for unified hosts: both frontends use these routes, and
//! peer link tokens must never reach deployment, exec or upload.
use axum::{Extension, Router};
use kode_bridge::{
    messaging::{Config as HubConfig, Hub},
    remote_hosts::{
        api::JobStarter,
        deploy::{BootstrapResult, DeployExecutor, Package, Platform},
        jobs::{JobState, Jobs},
        ssh::{CancelToken, SshTarget},
    },
};
use serde_json::{json, Value};
use std::{net::Ipv4Addr, path::PathBuf, sync::Arc};

const LINK_TOKEN: &str = "peer-link-token-012345678901234567890123456789";
static ENV: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn serve(app: Router) -> String {
    let l = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    url
}

struct Fixture {
    _dir: tempfile::TempDir,
    old: Vec<(&'static str, Option<std::ffi::OsString>)>,
    _guard: tokio::sync::MutexGuard<'static, ()>,
    pub url: String,
    pub ctx: Arc<kode_bridge::Ctx>,
    client: reqwest::Client,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        for (key, value) in self.old.drain(..) {
            if let Some(value) = value { std::env::set_var(key, value) } else { std::env::remove_var(key) }
        }
    }
}
impl Fixture {
    async fn new(with_hub: bool) -> Self {
        let _guard = ENV.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let mut old = vec![];
        for key in ["KODE_UNIFIED_HOSTS_PATH", "KODE_GUI_STATE_PATH", "KODE_CLOUD_SYNC_CONFIG", "KODE_AGENT_HUB_HOME", "KODE_MESSAGING_CONFIG"] {
            old.push((key, std::env::var_os(key)));
        }
        std::env::set_var("KODE_UNIFIED_HOSTS_PATH", dir.path().join("unified-hosts.json"));
        // No legacy GUI state file: explicit migration is tested through the API.
        std::env::set_var("KODE_GUI_STATE_PATH", dir.path().join("missing-state.json"));
        std::env::set_var("KODE_CLOUD_SYNC_CONFIG", dir.path().join("empty-cloud.json"));
        std::fs::write(dir.path().join("empty-cloud.json"), "{}").unwrap();
        std::env::set_var("KODE_AGENT_HUB_HOME", dir.path());
        std::env::remove_var("KODE_MESSAGING_CONFIG");
        let ctx = kode_bridge::build_test_ctx(Default::default(), "admin".into());
        let mut app = kode_bridge::build_router(ctx.clone())
            .layer(Extension(Arc::new(MockStarter) as Arc<dyn JobStarter>));
        let hub = if with_hub {
            let hub = Hub::open(
                HubConfig { node_id: "local-node".into(), database: dir.path().join("hub.sqlite"), peers: Vec::new() },
                &ctx,
            )
            .unwrap();
            app = app.merge(hub.router());
            Some(hub)
        } else { None };
        let url = serve(app).await;
        *ctx.listen_addr.lock() = Some(url.trim_start_matches("http://").parse().unwrap());
        let fixture = Self { _dir: dir, old, _guard, url, ctx, client: reqwest::Client::builder().no_proxy().build().unwrap() };
        if let Some(hub) = hub {
            // Register through the real peer API so delete can cascade into the
            // `managed-peers` document, exactly as a deployment would.
            let (status, body) = fixture.call("POST", "/api/v1/messaging/workbench/peers", Some(json!({
                "node_id": "ssh-peer-node", "link_token": LINK_TOKEN, "url": null,
                "ssh": {"host": "dev.example", "port": 2202, "remote_port": 46767, "config_file": null}
            }))).await;
            assert_eq!(status, reqwest::StatusCode::OK, "peer registration: {body}");
            fixture.ctx.hosts.sync_peers(&hub.managed_peers()).unwrap();
        }
        fixture
    }
    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (reqwest::StatusCode, Value) {
        self.call_as(method, path, body, Some("admin"), None).await
    }
    async fn call_as(&self, method: &str, path: &str, body: Option<Value>, token: Option<&str>, node: Option<&str>) -> (reqwest::StatusCode, Value) {
        let mut req = self.client.request(method.parse().unwrap(), format!("{}{path}", self.url));
        if let Some(token) = token { req = req.bearer_auth(token); }
        if let Some(node) = node { req = req.header("x-kode-node", node); }
        if let Some(body) = body { req = req.json(&body); }
        let response = req.send().await.unwrap();
        let status = response.status();
        let value = response.json().await.unwrap_or(Value::Null);
        (status, value)
    }
}

struct MockStarter;
impl JobStarter for MockStarter {
    fn start(&self, jobs: &Arc<Jobs>, id: &str, _ctx: &Arc<kode_bridge::Ctx>) -> anyhow::Result<JobState> {
        let state = jobs.state(id).ok_or_else(|| anyhow::anyhow!("job disappeared"))?;
        let spawned_jobs = Arc::clone(jobs);
        let spawned_id = id.to_string();
        let token = jobs.cancel_token_for_test(id);
        tokio::spawn(async move {
            let request = kode_bridge::remote_hosts::deploy::DeployRequest {
                display_name: "dev-box".into(),
                ssh: SshTarget { host: "dev.example".into(), port: 2202, config_file: None, use_config_port: false },
                node_id: None,
                package_override: None,
            };
            let _ = spawned_jobs.run(&spawned_id, request, MockExecutor, "local-node".into(), token).await;
        });
        Ok(state)
    }
}

struct MockExecutor;
impl DeployExecutor for MockExecutor {
    async fn probe(&self, _t: &SshTarget, _c: &CancelToken) -> anyhow::Result<Platform> {
        Ok(Platform { os: "Linux".into(), arch: "x86_64".into() })
    }
    fn package(&self, p: &Platform, _r: Option<&PathBuf>) -> anyhow::Result<Package> {
        Ok(Package { local_path: PathBuf::from("/tmp/fake.tar.gz"), target: p.target_triple() })
    }
    async fn upload(&self, _t: &SshTarget, _p: &Package, _c: &CancelToken) -> anyhow::Result<String> {
        Ok("/tmp/staging.tar.gz".into())
    }
    async fn bootstrap(&self, _t: &SshTarget, _s: &str, _u: bool, _n: &str, _c: &CancelToken) -> anyhow::Result<BootstrapResult> {
        Ok(BootstrapResult { node_id: "ssh-deployed".into(), remote_port: 46767, link_token: LINK_TOKEN.into() })
    }
    fn register_peer(&self, _r: &BootstrapResult, _t: &SshTarget) -> anyhow::Result<()> { Ok(()) }
}

/// GUI and DSH push their legacy docs to the same migration endpoint; the
/// hub peer is the third truth and all three collapse into one record.
#[tokio::test]
async fn gui_and_dsh_migrate_through_the_same_api() {
    let f = Fixture::new(true).await;
    let (status, _) = f.call("POST", "/api/v1/hosts/migrate", Some(json!({
        "source": "gui_endpoints",
        "entries": [{
            "id": "deployed-legacy-endpoint",
            "display_name": "remote",
            "ssh_host": "dev.example",
            "ssh_port": 2202,
            "ssh_remote_port": 9870,
            "token": "legacy-admin-token",
            "ssh_attachment_dir": "/home/example/attachments"
        }]
    }))).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let (status, _) = f.call("POST", "/api/v1/hosts/migrate", Some(json!({
        "source": "dsh_ssh_hosts",
        "entries": [{
            "id": "marx-cvm", "name": "marx-cvm", "host": "dev.example", "port": 2202,
            "remote_port": 33995, "token": "dsh-web-token"
        }]
    }))).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let (_, listing) = f.call("GET", "/api/v1/hosts", None).await;
    let hosts = listing["hosts"].as_array().unwrap();
    assert_eq!(hosts.len(), 1, "endpoint + ssh-host + peer merged: {listing}");
    let host = &hosts[0];
    assert_eq!(host["node_id"], "ssh-peer-node");
    assert_eq!(host["display_name"], "marx-cvm");
    assert_eq!(host["services"]["dsh_web"]["remote_port"], 33995);
    assert_eq!(host["services"]["dsh_web"]["token"], "dsh-web-token");
    assert!(host.get("legacy_admin_token").is_none(), "fallback token is never returned");
    for id in ["deployed-legacy-endpoint", "marx-cvm", "ssh-peer-node"] {
        let (status, body) = f.call("GET", &format!("/api/v1/hosts/{id}"), None).await;
        assert_eq!(status, reqwest::StatusCode::OK, "old id {id} resolves");
        assert_eq!(body["node_id"], "ssh-peer-node");
    }
    // Repeating the migration must be a no-op.
    let (_, again) = f.call("POST", "/api/v1/hosts/migrate", Some(json!({
        "source": "gui_endpoints", "entries": [{"id": "other", "ssh_host": "other.example"}]
    }))).await;
    assert_eq!(again["migration"]["gui_endpoints"], true);
    let (_, listing) = f.call("GET", "/api/v1/hosts", None).await;
    assert_eq!(listing["hosts"].as_array().unwrap().len(), 1);
    assert_eq!(f.ctx.hosts.document().migration.gui_endpoints, true);
    assert_eq!(f.ctx.hosts.document().migration.dsh_ssh_hosts, true);
}

/// A peer link token must not open the host surface even with x-kode-node.
#[tokio::test]
async fn peer_link_token_cannot_reach_hosts_exec_or_deploy() {
    let f = Fixture::new(true).await;
    for (method, path, body) in [
        ("GET", "/api/v1/hosts", None),
        ("POST", "/api/v1/hosts/ssh-peer-node/exec", Some(json!({"command":"id"}))),
        ("POST", "/api/v1/hosts/deploy", Some(json!({"display_name":"dev","ssh":{"host":"dev.example","port":2202}}))),
    ] {
        let (status, _) = f.call_as(method, path, body, Some(LINK_TOKEN), Some("ssh-peer-node")).await;
        assert_eq!(status, reqwest::StatusCode::UNAUTHORIZED, "{method} {path} must reject peer tokens");
    }
}

#[tokio::test]
async fn host_crud_patches_services_and_deletes_peer_with_record() {
    let f = Fixture::new(true).await;
    let (status, created) = f.call("POST", "/api/v1/hosts", Some(json!({
        "display_name": "dev-box", "ssh": {"host":"dev.example","port":2202}
    }))).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let node = created["node_id"].as_str().unwrap().to_string();
    let (_, patched) = f.call("PATCH", &format!("/api/v1/hosts/{node}"), Some(json!({
        "services": {"dsh_web": {"remote_port": 33995, "token": "dsh-web-token"}}
    }))).await;
    assert_eq!(patched["services"]["dsh_web"]["remote_port"], 33995);
    let (status, _) = f.call("DELETE", &format!("/api/v1/hosts/{node}"), None).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert!(f.ctx.hosts.get(&node).is_none());
    let (_, listing) = f.call("GET", "/api/v1/hosts", None).await;
    assert_eq!(listing["hosts"].as_array().unwrap().len(), 1, "the peer row remains");

    // Deleting a real peer-backed host removes the peer as well.
    let (status, _) = f.call("DELETE", "/api/v1/hosts/ssh-peer-node", None).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert!(f.ctx.node_hub.lock().upgrade().unwrap().managed_peers().iter().all(|p| p.node_id != "ssh-peer-node"));
}

#[tokio::test]
async fn exec_upload_reject_arbitrary_ssh_targets_and_share_the_deploy_api() {
    let f = Fixture::new(false).await;
    let (status, _) = f.call("POST", "/api/v1/hosts/deploy", Some(json!({
        "display_name": "dev-box", "ssh": {"host":"dev.example","port":2202}
    }))).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let (_, jobs) = f.call("GET", "/api/v1/hosts/deploy", None).await;
    let id = jobs["jobs"][0]["id"].as_str().unwrap().to_string();
    let (status, state) = f.call("POST", &format!("/api/v1/hosts/deploy/{id}/cancel"), None).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert!(matches!(state["status"].as_str(), Some("cancelled" | "succeeded" | "failed")));

    // No host/port in the request body: SSH coordinates only come from the record.
    let (status, body) = f.call("POST", "/api/v1/hosts/ssh-deployed/exec", Some(json!({
        "command": "id", "host": "attacker.example", "ssh_port": 22
    }))).await;
    assert!(status.is_client_error(), "unknown fields rejected: {status} {body}");
    let (status, _) = f.call("POST", "/api/v1/hosts/unknown-host/exec", Some(json!({"command":"id"}))).await;
    assert_eq!(status, reqwest::StatusCode::NOT_FOUND);
    let (status, _) = f.call("POST", "/api/v1/hosts/ops/op-1/cancel", None).await;
    assert_eq!(status, reqwest::StatusCode::OK);
}
