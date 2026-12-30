//! Real HTTP/WS tests use isolated stores and loopback listeners, never user configuration.
mod memory_graph;
#[cfg(unix)]
mod extension_scope;

use super::*;
use serde_json::{json, Value};
use std::time::Duration;
use tempfile::TempDir;
const SECRET: &str = "test-peer-secret-at-least-32-bytes";

#[tokio::test]
async fn memory_locale_http_contract() {
    const FIXTURE: &str = "KODE_TEST_MEMORY_LOCALE_HTTP_ROOT";
    let Some(root) = std::env::var_os(FIXTURE) else {
        let root = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "messaging::tests::memory_locale_http_contract"])
            .env(FIXTURE, root.path())
            .env("KODE_WORKBENCH_CONNECTION", root.path().join("connection.json"))
            .env("KODE_GUI_STATE_PATH", root.path().join("state.json"))
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        return;
    };
    let root = std::path::PathBuf::from(root);
    std::fs::write(root.join("state.json"), r#"{"locale":"en"}"#).unwrap();
    let server = unstarted_server("locale-test", vec![], Default::default()).await;
    let base = format!("{}/api/v1/messaging/memory", server.url);
    let client = reqwest::Client::new();
    let post = |body: Value| client.post(format!("{base}/locale"))
        .bearer_auth("admin-test").json(&body).send();
    let get = || client.get(format!("{base}/auto-digest")).bearer_auth("admin-test").send();
    let before: Value = get().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(before["effective_content_locale"], "en");
    assert_eq!(before.get("kode_locale"), Some(&Value::Null));
    for body in [
        json!({}),
        json!(["en"]),
        json!({"locale":1}),
        json!({"locale":""}),
        json!({"locale":"zh--CN"}),
        json!({"locale":"bad/locale"}),
        json!({"locale":null,"extra":true}),
    ] {
        assert_eq!(post(body).await.unwrap().status(), 400);
    }
    let response: Value = post(json!({"locale":"zh_cn"})).await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(response, json!({"kode_locale":"zh-CN","effective_content_locale":"zh-CN"}));
    let file = root.join("memory-runtime.json");
    let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
    post(json!({"locale":"ZH-CN"})).await.unwrap().error_for_status().unwrap();
    assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), modified);
    let mut settings: Value = get().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(settings["kode_locale"], "zh-CN");
    assert_eq!(settings["effective_content_locale"], "zh-CN");
    settings["content_language"] = json!("ja");
    let saved: Value = client.post(format!("{base}/auto-digest")).bearer_auth("admin-test")
        .json(&settings).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(saved["effective_content_locale"], "ja");
    assert_eq!(saved["kode_locale"], "zh-CN");
    let doc: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    assert!(doc["auto_digest"].get("kode_locale").is_none());
    assert!(doc["auto_digest"].get("effective_content_locale").is_none());
    let cleared: Value = post(json!({"locale":null})).await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(cleared, json!({"kode_locale":null,"effective_content_locale":"ja"}));
}

#[tokio::test]
async fn session_directory_reports_archive_state_and_requires_opt_in() {
    let left = server("directory-left", vec![]).await;
    let right = server("directory-right", vec![]).await;
    let active = register(&left, "active").await;
    register(&left, "local-archived").await;
    register(&right, "remote-archived").await;
    // The same ID on a different host must retain its own visibility.
    register(&right, "local-archived").await;
    for (server, id) in [(&left, "local-archived"), (&right, "remote-archived")] {
        let doc = server.hub.store.document("workspaces").unwrap();
        server.hub.store.save_document("workspaces", doc["revision"].as_u64().unwrap(),
            json!({"global":{"archivedSessionIds":[id]}})).unwrap();
    }
    right.hub.add_peer(peer("directory-left", None)).unwrap();
    left.hub.add_peer(peer("directory-right", Some(right.url.clone()))).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !left.hub.directory().unwrap().iter().any(|row|
            row.address.node_id == "directory-right" && row.archived)
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap();

    let client = reqwest::Client::new();
    for (query, expected_archived) in [
        ("", 0),
        ("?include_archived=true", 2),
        ("?workspace_metadata=true&include_archived=true", 2),
    ] {
        let result: Value = client.get(format!("{}/api/v1/messaging/sessions{query}", left.url))
            .bearer_auth(&active.owner_token).send().await.unwrap()
            .error_for_status().unwrap().json().await.unwrap();
        let rows = result["sessions"].as_array().unwrap();
        assert_eq!(rows.len(), 2 + expected_archived);
        assert_eq!(rows.iter().filter(|row| row["archived"] == true).count(), expected_archived);
        assert_eq!(rows.iter().filter(|row| row["archived"] == false).count(), 2);
    }
}

#[tokio::test]
async fn session_directory_resolves_runtime_numeric_and_legacy_archive_aliases() {
    let s = unstarted_server("archive-aliases", vec![], Default::default()).await;
    let caller = register(&s, "active").await;
    let publication = serde_json::from_value(json!({
        "runtime":"gui","boot_id":"archive-test","sessions":[{
            "session_id":"runtime-alias","dto":{"session_uuid":"thread-alias","status":"idle"},"events":[]
        }]
    })).unwrap();
    let published = s._ctx.runtimes.publish(&s._ctx, publication).unwrap();
    let numeric = published["sessions"][0]["id"].as_u64().unwrap().to_string();
    let principal = format!("kode:runtime:gui:{numeric}");
    for id in [&principal, &numeric] {
        s.hub.store.sync_native_session(id, id, false).unwrap();
    }
    register(&s, "legacy-dsh-alias").await;
    s.hub.store.save_document("dsh-session-index", 0, json!({
        "native_sessions":[{"session_id":"thread-alias","dsh_session_id":"legacy-dsh-alias"}]
    })).unwrap();
    let url = format!("{}/api/v1/messaging/sessions", s.url);
    let client = reqwest::Client::new();
    for alias in [numeric.as_str(), principal.as_str(), "runtime-alias", "thread-alias", "legacy-dsh-alias"] {
        let doc = s.hub.store.document("workspaces").unwrap();
        s.hub.store.save_document("workspaces", doc["revision"].as_u64().unwrap(),
            json!({"global":{"archivedSessionIds":[alias]}})).unwrap();
        for include in [false, true] {
            let result: Value = client.get(&url).query(&[("include_archived",include)])
                .bearer_auth(&caller.owner_token).send().await.unwrap()
                .error_for_status().unwrap().json().await.unwrap();
            let rows = result["sessions"].as_array().unwrap();
            assert_eq!(rows.len(), if include { 4 } else { 1 }, "{alias}: {rows:?}");
            for row in rows {
                assert_eq!(row["archived"], row["address"]["session_id"] != "active", "{alias}: {row}");
            }
        }
    }
}

#[tokio::test]
async fn archive_document_changes_hide_sessions_without_retiring_the_runtime() {
    let server = server("archive-test", vec![]).await;
    let ctx = &server._ctx;
    let publication = serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"test",
        "sessions":[{"session_id":"removed","dto":{"status":"idle"},
            "events":[{"key":"1","kind":"message","payload":{"text":"kept"}}]}]
    })).unwrap();
    let result = ctx.runtimes.publish(ctx, publication).unwrap();
    let id = result["sessions"][0]["id"].as_u64().unwrap();
    let initial = server.hub.reconcile_archive_visibility().unwrap().ids.clone();
    let document = server.hub.store.document("workspaces").unwrap();
    server.hub.store.save_document("workspaces", document["revision"].as_u64().unwrap(),
        json!({"global":{"archivedSessionIds":["removed"]}})).unwrap();
    let ids = server.hub.reconcile_archive_visibility().unwrap().ids.clone();
    assert!(!Arc::ptr_eq(&initial, &ids));
    assert!(ids.contains("removed"));
    let mut snapshots = ctx.runtimes.snapshots();
    assert_eq!(snapshots[0]["dto"]["status"], "idle");
    super::project_ctx_sessions(ctx, &mut snapshots);
    assert_eq!(snapshots[0]["dto"]["archived"], true);
    assert!(crate::cloud_sync::session_snapshots(ctx).is_empty());
    assert_eq!(ctx.runtimes.history(id, 0, 10).unwrap().len(), 1);
    let mut events = ctx.bus.subscribe();
    assert!(Arc::ptr_eq(&ids, &server.hub.reconcile_archive_visibility().unwrap().ids));
    server.hub.store.save_document("workspaces", document["revision"].as_u64().unwrap() + 1,
        json!({"global":{"archivedSessionIds":["removed"],"pinnedSessionIds":["other"]}})).unwrap();
    assert!(Arc::ptr_eq(&ids, &server.hub.reconcile_archive_visibility().unwrap().ids));
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn mobile_cloud_grouping_follows_workspace_moves_from_the_backend() {
    let server = server("workspace-mobile", vec![]).await;
    let ctx = &server._ctx;
    let publication = serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"test",
        "sessions":[{"session_id":"restored","dto":{"status":"idle","cwd":"/deleted/kode"}}]
    })).unwrap();
    ctx.runtimes.publish(ctx, publication).unwrap();
    let workspaces = |path: &str| json!({"tables":{"workspaces":{
        "project":{"path":path,"sessionIds":["restored"]}
    }}});
    server.hub.store.save_document("workspaces", 0, workspaces("/projects/kode")).unwrap();
    let mobile = crate::cloud_sync::session_snapshots(ctx);
    assert_eq!(mobile[0]["dto"]["cwd"], "/projects/kode");
    assert_eq!(mobile[0]["dto"]["execution_cwd"], "/deleted/kode");
    assert_eq!(ctx.runtimes.snapshots()[0]["dto"]["cwd"], "/deleted/kode");
    server.hub.store.save_document("workspaces", 1, workspaces("/projects/moved")).unwrap();
    let moved = crate::cloud_sync::session_snapshots(ctx);
    assert_eq!(moved[0]["dto"]["cwd"], "/projects/moved");
    assert_eq!(moved[0]["local_id"], mobile[0]["local_id"]);
}

struct Server {
    hub: Arc<Hub>,
    url: String,
    task: tokio::task::JoinHandle<()>,
    _ctx: Arc<crate::Ctx>,
    _root: TempDir,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.hub.shutdown();
        self.task.abort();
    }
}
async fn server(node: &str, peers: Vec<Peer>) -> Server {
    server_with_config(node, peers, kode_core::config::Config::default()).await
}
// Registry tests declare their available Agents rather than probing developer CLI installs.
fn fixture_agent_config(kinds: &[&str]) -> kode_core::config::Config {
    let mut config = kode_core::config::Config::default();
    config.backends.retain(|key, _| kinds.contains(&key.as_str()));
    for (key, backend) in &mut config.backends {
        backend.enabled = Some(true);
        backend.protocol = Some(key.clone());
        backend.command = "fixture-agent-not-executed".into();
    }
    config
}
async fn server_with_config(node: &str, peers: Vec<Peer>, config: kode_core::config::Config) -> Server {
    let server = unstarted_server(node, peers, config).await;
    server.hub.start();
    server
}

async fn unstarted_server(node: &str, peers: Vec<Peer>, config: kode_core::config::Config) -> Server {
    let root = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(config, "admin-test".into());
    let hub = Hub::open_with_agent_home(
        Config {
            node_id: node.into(),
            database: root.path().join("messages.sqlite"),
            peers,
        },
        &ctx,
        root.path().join("agent-home"),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = hub.router();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Server {
        hub,
        url,
        task,
        _ctx: ctx,
        _root: root,
    }
}
fn peer(node: &str, url: Option<String>) -> Peer {
    Peer {
        node_id: node.into(),
        link_token: SECRET.into(),
        url,
        ssh: None,
    }
}
#[tokio::test]
async fn owner_can_pair_live_hosts_without_restart_or_exposing_link_secrets() {
    let left = server("pair-left", vec![]).await;
    let right = server("pair-right", vec![]).await;
    let sender = register(&left, "sender").await;
    let _receiver = register(&right, "receiver").await;
    let client = reqwest::Client::new();
    let path = format!("{}/api/v1/messaging/workbench/peers", left.url);
    let remote = peer("pair-right", Some(right.url.clone()));
    assert_eq!(client.post(&path).bearer_auth(&sender.owner_token).json(&remote).send().await.unwrap().status(), 403);
    right.hub.add_peer(peer("pair-left", None)).unwrap();
    let response = client.post(&path).bearer_auth("admin-test").json(&remote).send().await.unwrap();
    assert!(response.status().is_success());
    assert!(!response.text().await.unwrap().contains(SECRET));
    assert_eq!(client.get(&path).bearer_auth(&sender.owner_token).send().await.unwrap().status(), 403);
    let paired:Value=client.get(&path).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();
    assert_eq!(paired["peers"][0]["link_token"],SECRET);
    let stored = left.hub.store.document("managed-peers").unwrap();
    assert_eq!(stored["revision"], 1);
    assert_eq!(super::peers::load(&left.hub.store, &left.hub.config).unwrap().len(), 1);
    assert!(client.post(&path).bearer_auth("admin-test").json(&remote).send().await.unwrap().status().is_success());
    assert_eq!(left.hub.store.document("managed-peers").unwrap()["revision"], 1);
    let mut conflicting = remote.clone(); conflicting.link_token = "a-different-owner-secret-32-characters".into();
    assert_eq!(client.post(&path).bearer_auth("admin-test").json(&conflicting).send().await.unwrap().status(), 400);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !left.hub.directory().unwrap().iter().any(|s| s.address.node_id == "pair-right") {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    let response = send(&left, &sender.owner_token, &request("pair-right", "receiver", "paired-message")).await;
    assert!(response.status().is_success());
    let message: Message = response.json().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while right.hub.store.get(&message.id).unwrap().is_none() { tokio::time::sleep(std::time::Duration::from_millis(50)).await; }
    }).await.unwrap();
    let remove = format!("{path}/remove");
    assert_eq!(client.post(&remove).bearer_auth(&sender.owner_token).json(&json!({"node_id":"pair-right"})).send().await.unwrap().status(), 403);
    assert!(client.post(&remove).bearer_auth("admin-test").json(&json!({"node_id":"pair-right"})).send().await.unwrap().status().is_success());
    assert!(left.hub.peers().is_empty());
    assert!(super::peers::load(&left.hub.store, &left.hub.config).unwrap().is_empty());
    assert!(!left.hub.peer_allowed("pair-right", SECRET));
}
#[tokio::test]
async fn workbench_configuration_is_durable_versioned_and_not_agent_accessible() {
    let s = server("workbench-test", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/documents/ssh-hosts", s.url);
    let unchanged = client.get(&url).query(&[("if_none_match_rev", 0)]).bearer_auth("admin-test").send().await.unwrap();
    assert_eq!(unchanged.status(), 304);
    assert_eq!(unchanged.headers()["etag"], "\"0\"");
    assert!(unchanged.bytes().await.unwrap().is_empty());
    let absent: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();
    assert_eq!(absent, json!({"revision":0,"value":null}));
    let saved: Value = client.post(&url).bearer_auth("admin-test").json(&json!({"expected_revision":0,"value":[{"id":"build","token":"server-only-secret"}]})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(saved["revision"], 1);
    let stale = client.post(&url).bearer_auth("admin-test").json(&json!({"expected_revision":0,"value":[]})).send().await.unwrap();
    assert_eq!(stale.status(), 400);
    let owner = register(&s, "agent-reader").await;
    assert_eq!(client.get(&url).bearer_auth(owner.owner_token).send().await.unwrap().status(), 403);
    let current: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();
    assert_eq!(current, saved);
    for key in ["bot-connectors", "bot-voice", "wecom-bridge"] {
        let doc_url = format!("{}/api/v1/messaging/workbench/documents/{key}", s.url);
        let written: Value = client.post(&doc_url).bearer_auth("admin-test").json(&json!({"expected_revision":0,"value":{"version":1,"key":key}})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(written["revision"], 1);
        let read_back: Value = client.get(&doc_url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(read_back["value"]["key"], key);
    }
    assert_eq!(client.get(format!("{}/api/v1/messaging/workbench/documents/arbitrary-file", s.url)).bearer_auth("admin-test").send().await.unwrap().status(), 400);
}

#[tokio::test]
async fn workbench_session_index_accepts_documents_larger_than_message_limit() {
    let s = server("large-index-test", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/documents/session-index", s.url);
    let value = json!({"version": 1, "native_sessions": [], "metadata": "x".repeat(256 * 1024)});
    let saved: Value = client.post(&url).bearer_auth("admin-test")
        .json(&json!({"expected_revision": 0, "value": value}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(saved["value"], value);
    let loaded: Value = client.get(&url).bearer_auth("admin-test")
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(loaded, saved);
}

#[cfg(not(windows))]
#[tokio::test]
async fn archived_legacy_gui_tabs_need_no_adapter_and_are_restorable_without_losing_metadata() {
    let s=server("cold-archive",vec![]).await;
    let native_id="session-kode-example";
    let tab=json!({"backend_key":"removed-claude","session_id":"old-native-thread","cwd":"/srv/project","title":"Original title","endpoint_id":null,"transport_kind":"acp"});
    let mut native=tab.clone();native["dsh_session_id"]=json!(native_id);native["title"]=json!("Saved metadata title");
    let index=s.hub.store.document("session-index").unwrap();
    s.hub.store.save_document("session-index",index["revision"].as_u64().unwrap(),json!({"version":1,"gui":{"tabs":[tab],"endpoints":[]},"native_sessions":[native]})).unwrap();
    let document=super::workspaces::ensure(&s.hub).unwrap();
    let mut workspaces=document["value"].clone();workspaces["global"]["archivedSessionIds"]=json!([native_id]);
    let archived=super::session_lifecycle::save_workspace_archive(&s.hub,document["revision"].as_u64().unwrap(),workspaces.clone()).unwrap();
    let client=reqwest::Client::new();
    let catalog:Value=client.get(format!("{}/api/v1/messaging/workbench/catalog",s.url)).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(catalog["tabs"].as_array().unwrap().is_empty());
    assert_eq!(s.hub.store.document("workspaces").unwrap()["revision"],archived["revision"],"read-side catalog must not advance the workspaces revision");
    workspaces["global"]["archivedSessionIds"]=json!([]);
    super::session_lifecycle::save_workspace_archive(&s.hub,archived["revision"].as_u64().unwrap(),workspaces).unwrap();
    let restored:Value=client.get(format!("{}/api/v1/messaging/workbench/catalog",s.url)).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(restored["tabs"][0]["title"],"Saved metadata title");
    assert_eq!(restored["tabs"][0]["session_id"],"old-native-thread");
    assert_eq!(restored["tabs"][0]["transport_kind"],"acp");
    assert_eq!(s.hub.store.document("session-index").unwrap()["value"]["gui"]["tabs"].as_array().unwrap().len(),1);
}

/// Archive transitions own the workspaces revision through the paired
/// workspace/lifecycle write. Reads and the observation pass must not advance
/// it, or a legacy workspace-only write can silently resurrect archive states.
#[tokio::test]
async fn paired_archive_writes_keep_reads_from_advancing_the_workspace_revision() {
    let s = server("paired-archive", vec![]).await;
    let hub = &s.hub;
    let document = super::workspaces::ensure(hub).unwrap();
    let mut value = document["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["session-paired"]);
    let archived = super::session_lifecycle::save_workspace_archive(hub, document["revision"].as_u64().unwrap(), value.clone()).unwrap();
    let lifecycle = hub.store.document("session-lifecycle").unwrap();
    assert_eq!(lifecycle["value"]["sessions"]["session-paired"]["visibility"], "archived");
    let revision = archived["revision"].clone();
    assert!(hub.reconcile_archive_visibility().unwrap().ids.contains("session-paired"));

    let client = reqwest::Client::new();
    for path in [
        "/api/v1/messaging/workbench/catalog",
        "/api/v1/messaging/runtime/sessions?projection=desktop",
        "/api/v1/messaging/workbench/documents/workspaces",
        "/api/v1/messaging/workbench/documents/session-lifecycle",
        "/api/v1/messaging/session-lifecycle",
    ] {
        client.get(format!("{}{path}", s.url)).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap();
    }
    super::session_lifecycle::maintain(hub).unwrap();
    assert_eq!(hub.store.document("workspaces").unwrap()["revision"], revision, "reads and maintenance must not rewrite a consistent workspace/lifecycle pair");
    assert_eq!(hub.store.document("session-lifecycle").unwrap(), lifecycle);

    value["global"]["archivedSessionIds"] = json!([]);
    let restored = super::session_lifecycle::save_workspace_archive(hub, revision.as_u64().unwrap(), value).unwrap();
    assert_eq!(restored["revision"], json!(revision.as_u64().unwrap() + 1));
    assert_eq!(hub.store.document("session-lifecycle").unwrap()["value"]["sessions"]["session-paired"]["visibility"], "visible");
    assert!(!hub.reconcile_archive_visibility().unwrap().ids.contains("session-paired"));
}

/// Registration happens inside `runtime_publish`; the restart regression must
/// go through HTTP so it also covers `store.register` / `kode:runtime:gui`.
#[tokio::test]
async fn gui_restart_reuses_runtime_principal_without_duplicate_registration() {
    let s = server("gui-restart", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/runtime/publish", s.url);
    let publish = |pid: u64, aliases: Vec<&str>| {
        let dto = json!({"status":"idle","backend_key":"codex","session_uuid":"uuid-restart","title":"Commit Code","native_runtime_id":1,"native_process_id":pid,"cwd":"/tmp/example"});
        json!({"runtime":"gui","boot_id":"gui-test","sessions":[{
            "session_id":"gui:codex:uuid-restart","aliases":aliases,"dto":dto,"events":[]
        }]})
    };
    let first: Value = client.post(&url).bearer_auth("admin-test")
        .json(&publish(111, vec!["gui:111:1"]))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let second: Value = client.post(&url).bearer_auth("admin-test")
        .json(&publish(222, vec!["gui:222:2"]))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(first["sessions"][0]["id"], second["sessions"][0]["id"]);
    let principals: Vec<_> = s.hub.store.sessions().unwrap().into_iter()
        .filter(|row| row.address.session_id.starts_with("kode:runtime:gui:"))
        .collect();
    assert_eq!(principals.len(), 1, "one principal for one restored tab");
    assert_eq!(s._ctx.runtimes.snapshots().len(), 1);
}

/// The owner-side admin API must be read-only until an explicit apply, and the
/// default apply archives without ever purging a record.
#[tokio::test]
async fn lifecycle_dry_run_is_read_only_and_apply_archives_without_purge() {
    // Keep background maintenance from applying the preview between HTTP requests.
    let s = unstarted_server("lifecycle-api", vec![], Default::default()).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/session-lifecycle", s.url);
    let publish = |id: &str| serde_json::from_value::<crate::runtime::Publication>(json!({
        "runtime":"gui","boot_id":"gui-test",
        "sessions":[{"session_id":id,"dto":{"status":"idle","title":"Commit Code","backend_key":"codex","cwd":"/tmp/example","session_uuid":"uuid-shared","native_process_id":std::process::id(),"owner_alive":true},"events":[]}]
    })).unwrap();
    for id in ["gui:1:1", "gui:1:2"] {
        let result = s._ctx.runtimes.publish(&s._ctx, publish(id)).unwrap();
        let public = result["sessions"][0]["id"].as_u64().unwrap();
        let sid = format!("kode:runtime:gui:{public}");
        s.hub.store.register(super::model::RegisterRequest {
            session_id: sid.clone(), title: "Commit Code".into(), runtime: "kode".into(), owner_token: None,
        }).unwrap();
    }
    let preview: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let tree_url = format!("{url}/tree");
    assert_eq!(client.get(&tree_url).send().await.unwrap().status(), 401);
    let tree: Value = client.get(&tree_url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(tree, json!({"tree":preview["tree"]}));
    assert_eq!(preview["plan"]["mode"], "dry_run");
    assert_eq!(preview["plan"]["counts"]["duplicate_gui"], 1);
    assert_eq!(preview["policy"]["idle_minutes"], 30);
    assert_eq!(preview["policy"]["max_children"], 10);
    assert!(preview["tree"]["roots"].as_array().unwrap().len() >= 1);
    assert!(s.hub.store.document("session-lifecycle").unwrap()["value"].is_null(), "GET must not write");
    let again: Value = client.post(&url).bearer_auth("admin-test").json(&json!({"apply":false}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(again["plan"]["counts"], preview["plan"]["counts"]);
    assert!(s.hub.store.document("session-lifecycle").unwrap()["value"].is_null(), "POST dry-run must not write");
    let applied: Value = client.post(&url).bearer_auth("admin-test").json(&json!({"apply":true}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(applied["mode"], "apply");
    assert_eq!(applied["written"], true);
    assert!(applied["actions"].as_array().unwrap().iter().all(|a| a["kind"] != "purge"));
    let doc = s.hub.store.document("session-lifecycle").unwrap();
    let states = doc["value"]["sessions"].as_object().unwrap();
    assert!(states.values().any(|row| row["state"] == "archived" && row["alias_of"].is_string()));
    let archived = s.hub.store.document("workspaces").unwrap()["value"]["global"]["archivedSessionIds"].clone();
    assert!(archived.as_array().unwrap().len() >= 1);
}

/// Explicit purge is the only path that removes a record past its retention.
#[tokio::test]
async fn lifecycle_purge_requires_an_explicit_flag() {
    let s = unstarted_server("lifecycle-purge", vec![], Default::default()).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/session-lifecycle", s.url);
    let workspace = workspaces::ensure(&s.hub).unwrap();
    let mut value = workspace["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["session-old"]);
    s.hub.store.save_documents([
        ("workspaces", workspace["revision"].as_u64().unwrap(), value),
        ("session-lifecycle", 0, json!({
            "version": 1,
            "sessions": {"session-old": {"state": "archived", "state_changed_at": 1}}
        })),
    ]).unwrap();
    s.hub.store.register(super::model::RegisterRequest {
        session_id: "session-old".into(), title: "Old".into(), runtime: "dsh".into(), owner_token: None,
    }).unwrap();
    let preview: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(preview["plan"]["counts"]["purge_eligible"].as_u64().unwrap_or(0) >= 1);
    assert!(!preview["plan"]["actions"].as_array().unwrap().iter().any(|a| a["kind"] == "purge"));
    let applied: Value = client.post(&url).bearer_auth("admin-test").json(&json!({"apply":true}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(!applied["actions"].as_array().unwrap().iter().any(|a| a["kind"] == "purge"));
    assert_eq!(s.hub.store.document("session-lifecycle").unwrap()["value"]["sessions"]["session-old"]["state"], "archived");
    let purged: Value = client.post(&url).bearer_auth("admin-test").json(&json!({"apply":true,"purge":true}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(purged["mode"], "purge");
    assert!(purged["actions"].as_array().unwrap().iter().any(|a| a["kind"] == "purge"));
    assert_eq!(s.hub.store.document("session-lifecycle").unwrap()["value"]["sessions"]["session-old"]["state"], "purged");
}

#[tokio::test]
async fn publisher_and_runtime_health_skip_presentation_and_preserve_full_directory() {
    let s = server("gui-projection", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/runtime", s.url);
    let publish = json!({"runtime":"gui","boot_id":"publisher","sessions":[
        {"session_id":"live","dto":{"status":"idle","title":"Raw","native_process_id":std::process::id()},"events":[]},
        {"session_id":"old","dto":{"status":"exited","title":"Retired"},"events":[]}
    ]});
    client.post(format!("{url}/publish")).bearer_auth("admin-test").json(&publish)
        .send().await.unwrap().error_for_status().unwrap();
    let get = |query: &'static str| {
        let request = client.get(format!("{url}/sessions{query}")).bearer_auth("admin-test");
        async move { request.send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap() }
    };
    assert_eq!(get("?runtimes_only=1").await, json!({"sessions":[],"runtimes":{"gui":true,"dsh":false}}));
    let before = get("").await;
    assert_eq!(before["sessions"].as_array().unwrap().len(), 2);
    let raw = get("?runtime=gui&projection=publication").await;
    assert_eq!(raw["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(raw["sessions"][0]["runtime_session_id"], "live");
    assert_eq!(raw["sessions"][0]["owner_alive"], true);
    assert_eq!(raw["sessions"][0]["title"], "Raw");
    assert_eq!(before, get("").await);
    let desktop = get("?projection=desktop").await;
    assert_eq!(desktop["archive_filtered"], true);
    assert_eq!(desktop["sessions"], before["sessions"]);
    let live = get("?projection=desktop&live_only=1").await;
    assert_eq!(live["archive_filtered"], true);
    assert_eq!(live["sessions"], json!([before["sessions"].as_array().unwrap().iter()
        .find(|row| row["status"] != "exited").unwrap()]));
    assert_eq!(before, get("").await);
}

#[tokio::test]
async fn runtime_directory_applies_archive_without_losing_history_or_identity() {
    let s = server("runtime-archive", vec![]).await;
    let publication = serde_json::from_value::<crate::runtime::Publication>(json!({
        "runtime":"dsh","boot_id":"archive-test","sessions":[{"session_id":"session-archive-example",
        "dto":{"title":"Archive fixture","status":"idle"},
        "events":[{"key":"one","kind":"message","payload":{"role":"user","text":"Retained history"}}]}]
    })).unwrap();
    let published = s._ctx.runtimes.publish(&s._ctx, publication).unwrap();
    let id = published["sessions"][0]["id"].as_u64().unwrap();
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/runtime/sessions", s.url);
    let initial: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(initial["sessions"][0]["id"], id);
    let document = super::workspaces::ensure(&s.hub).unwrap();
    let mut value = document["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["session-archive-example"]);
    let saved = super::session_lifecycle::save_workspace_archive(&s.hub, document["revision"].as_u64().unwrap(), value.clone()).unwrap();
    let archived: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(archived["sessions"].as_array().unwrap().is_empty());
    let recovery: Value = client.get(format!("{url}?projection=desktop&recovery_id=session-archive-example"))
        .bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(recovery["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(recovery["sessions"][0]["id"], id);
    assert_eq!(recovery["sessions"][0]["status"], "exited");
    let different: Value = client.get(format!("{url}?projection=desktop&recovery_id=unrelated-session"))
        .bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(different["sessions"].as_array().unwrap().is_empty());

    assert_eq!(s._ctx.runtimes.history(id, 0, 100).unwrap().len(), 1);
    assert_eq!(s.hub.store.document("workspaces").unwrap()["revision"], saved["revision"], "read-side directory requests must not advance the workspaces revision");
    value["global"]["archivedSessionIds"] = json!([]);
    super::session_lifecycle::save_workspace_archive(&s.hub, saved["revision"].as_u64().unwrap(), value).unwrap();
    let restored: Value = client.get(&url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(restored["sessions"][0]["id"], id);
}
async fn register(s: &Server, id: &str) -> Registration {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/sessions", s.url))
        .bearer_auth("admin-test")
        .json(&json!({"session_id":id,"title":id,"runtime":"dsh"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}
fn request(node: &str, target: &str, key: &str) -> SendRequest {
    SendRequest {
        relation: None,
        source: None,
        target: Address {
            node_id: node.into(),
            session_id: target.into(),
        },
        content: "review this change".into(),
        title: None,
        idempotency_key: key.into(),
        in_reply_to: None,
        interrupt: true,
        ttl_seconds: 300,
    }
}
async fn send(s: &Server, token: &str, req: &SendRequest) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/messages", s.url))
        .bearer_auth(token)
        .json(req)
        .send()
        .await
        .unwrap()
}
async fn wait_status(hub: &Hub, id: &str, status: Status) {
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            if hub
                .store
                .get(id)
                .unwrap()
                .is_some_and(|m| m.status == status)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
}
#[tokio::test]
async fn pending_probe_is_scoped_read_only_and_excludes_expired_or_claimed_work() {
    let s = server("local", vec![]).await;
    let a = register(&s, "alice").await;
    let b = register(&s, "bob").await;
    let client = reqwest::Client::new();
    let path = format!("{}/api/v1/messaging/sessions/bob/pending", s.url);
    assert_eq!(
        client
            .get(&path)
            .bearer_auth(&a.owner_token)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let m: Message = send(&s, &a.owner_token, &request("local", "bob", "wakeup"))
        .await
        .json()
        .await
        .unwrap();
    for _ in 0..2 {
        let probe: Value = client
            .get(&path)
            .bearer_auth(&b.owner_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(probe["pending"], 1);
        assert_eq!(
            s.hub.store.get(&m.id).unwrap().unwrap().status,
            Status::Received
        );
    }
    let mut expired = s.hub.store.get(&m.id).unwrap().unwrap();
    expired.expires_at = 0;
    s.hub.store.save(&expired).unwrap();
    assert_eq!(s.hub.store.pending_count("bob").unwrap(), 0);
    let _ = send(&s, &a.owner_token, &request("local", "bob", "claim-wakeup")).await;
    assert_eq!(s.hub.store.pending_count("bob").unwrap(), 1);
    s.hub.claim("bob").unwrap();
    assert_eq!(s.hub.store.pending_count("bob").unwrap(), 0);
}

#[tokio::test]
async fn titled_creation_retry_keeps_the_untitled_legacy_assignment() {
    let s = server("local", vec![]).await;
    let a = register(&s, "alice").await;
    let b = register(&s, "bob").await;
    let mut req = request("local", "bob", &format!("create:{}", "a".repeat(64)));
    let legacy: Message = send(&s, &a.owner_token, &req)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s.hub.claim("bob").unwrap()[0].id, legacy.id);
    req.title = Some("Feat-Review".into());
    let retry: Message = send(&s, &a.owner_token, &req)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retry.id, legacy.id);
    assert!(retry.title.is_none());
    assert!(s.hub.claim("bob").unwrap().is_empty());

    req.content = "Different task".into();
    assert_eq!(send(&s, &a.owner_token, &req).await.status(), 400);
    req.idempotency_key = format!("create:{}", "b".repeat(64));
    assert!(send(&s, &a.owner_token, &req).await.status().is_success());
    req.title = Some("Different subject".into());
    assert_eq!(send(&s, &a.owner_token, &req).await.status(), 400);
    assert!(s.hub.claim(&b.session.address.session_id).unwrap()[0].title.is_some());
}

#[tokio::test]
async fn scoped_http_delivery_reply_dedup_and_access_control() {
    let s = server("local", vec![]).await;
    let a = register(&s, "alice").await;
    let b = register(&s, "bob").await;
    let c = register(&s, "charlie").await;
    let mut req = request("local", "bob", "one");
    let title = "🦊".repeat(MAX_TITLE_CHARS);
    for invalid_title in [" ".into(), "\nTitle".into(), "line\u{2028}break".into(), format!("{title}🦊")] {
        req.title = Some(invalid_title);
        assert_eq!(send(&s, &a.owner_token, &req).await.status(), 400);
    }
    req.title = Some(title);
    let m: Message = send(&s, &a.owner_token, &req)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let again: Message = send(&s, &a.owner_token, &req).await.json().await.unwrap();
    assert_eq!(m.id, again.id);
    assert_eq!(again.title, req.title);
    let mut changed_title = req.clone();
    changed_title.title = Some("Different subject".into());
    assert_eq!(send(&s, &a.owner_token, &changed_title).await.status(), 400);
    let mut changed = req.clone();
    changed.content = "different".into();
    assert_eq!(send(&s, &a.owner_token, &changed).await.status(), 400);
    let mut spoof = req;
    spoof.source = Some("bob".into());
    assert_eq!(send(&s, &a.owner_token, &spoof).await.status(), 403);
    let client = reqwest::Client::new();
    assert_eq!(
        client
            .get(format!("{}/api/v1/messaging/messages/{}", s.url, m.id))
            .bearer_auth(&c.owner_token)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        client
            .get(format!("{}/api/v1/messaging/node", s.url))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let claim: Value = client
        .post(format!("{}/api/v1/messaging/sessions/bob/claim", s.url))
        .bearer_auth(&b.owner_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(claim["messages"][0]["id"], m.id);
    assert_eq!(claim["messages"][0]["title"], m.title.as_deref().unwrap());
    let empty: Value = client
        .post(format!("{}/api/v1/messaging/sessions/bob/claim", s.url))
        .bearer_auth(&b.owner_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty["messages"].as_array().unwrap().len(), 0);
    let settle = client
        .post(format!("{}/api/v1/messaging/messages/{}", s.url, m.id))
        .bearer_auth(&b.owner_token)
        .json(&json!({"session_id":"bob","status":"accepted"}))
        .send()
        .await
        .unwrap();
    assert!(settle.status().is_success());
    let mut reply = request("local", "alice", "reply");
    reply.content = "review done".into();
    reply.in_reply_to = Some(m.id.clone());
    assert!(send(&s, &b.owner_token, &reply).await.status().is_success());
    let events: Value = client
        .get(format!("{}/api/v1/messaging/events", s.url))
        .bearer_auth(&c.owner_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(events["events"].as_array().unwrap().is_empty());
    assert_eq!(register_conflict(&s, "alice").await, 400);
}
async fn register_conflict(s: &Server, id: &str) -> u16 {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/sessions", s.url))
        .bearer_auth("admin-test")
        .json(&json!({"session_id":id,"title":id}))
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}
#[tokio::test]
async fn one_initiated_link_delivers_both_directions_and_replies() {
    let remote = server("remote", vec![peer("local", None)]).await;
    let local = server("local", vec![peer("remote", Some(remote.url.clone()))]).await;
    let a = register(&local, "alice").await;
    let b = register(&remote, "bob").await;
    let mut req = request("remote", "bob", "cross");
    req.title = Some("Review the request".into());
    let m: Message = send(&local, &a.owner_token, &req)
        .await
        .json()
        .await
        .unwrap();
    wait_status(&remote.hub, &m.id, Status::Received).await;
    let claimed = remote.hub.claim("bob").unwrap();
    assert_eq!(claimed[0].id, m.id);
    assert_eq!(claimed[0].title, req.title);
    remote
        .hub
        .settle("bob", &m.id, Status::Accepted, None)
        .unwrap();
    wait_status(&local.hub, &m.id, Status::Accepted).await;
    let mut reply = request("local", "alice", "back");
    reply.in_reply_to = Some(m.id);
    reply.title = Some("Review complete".into());
    let r: Message = send(&remote, &b.owner_token, &reply)
        .await
        .json()
        .await
        .unwrap();
    wait_status(&local.hub, &r.id, Status::Received).await;
    let claimed = local.hub.claim("alice").unwrap();
    assert_eq!(claimed[0].id, r.id);
    assert_eq!(claimed[0].title, reply.title);
    assert_eq!(claimed[0].in_reply_to, reply.in_reply_to);
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    assert!(local
        .hub
        .directory()
        .unwrap()
        .iter()
        .any(|s| s.address.node_id == "remote" && s.address.session_id == "bob"));
    assert_eq!(remote.hub.store.messages().unwrap().len(), 2);
}
#[tokio::test]
async fn durable_reopen_fences_owners_and_marks_ambiguous_submission() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("store.sqlite");
    let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "admin".into());
    let cfg = Config {
        node_id: "local".into(),
        database: path.clone(),
        peers: vec![],
    };
    let hub = Hub::open(cfg.clone(), &ctx).unwrap();
    let a = hub
        .store
        .register(RegisterRequest {
            session_id: "alice".into(),
            title: "Alice".into(),
            runtime: "dsh".into(),
            owner_token: None,
        })
        .unwrap();
    hub.store
        .register(RegisterRequest {
            session_id: "bob".into(),
            title: "Bob".into(),
            runtime: "dsh".into(),
            owner_token: None,
        })
        .unwrap();
    let m = hub
        .send("alice", request("local", "bob", "durable"))
        .unwrap();
    hub.claim("bob").unwrap();
    assert!(Hub::open(cfg.clone(), &ctx).is_err());
    drop(hub);
    let hub = Hub::open(cfg, &ctx).unwrap();
    assert_eq!(
        hub.store.get(&m.id).unwrap().unwrap().status,
        Status::Uncertain
    );
    let resumed = hub
        .store
        .register(RegisterRequest {
            session_id: "alice".into(),
            title: "restored".into(),
            runtime: "dsh".into(),
            owner_token: Some(a.owner_token.clone()),
        })
        .unwrap();
    assert_ne!(a.owner_token, resumed.owner_token);
    assert!(hub.store.principal(&a.owner_token).unwrap().is_none());
    assert!(
        !hub.store
            .sessions()
            .unwrap()
            .iter()
            .find(|s| s.address.session_id == "bob")
            .unwrap()
            .online
    );
    assert!(hub.claim("bob").unwrap().is_empty());
    assert!(Store::open(&path, "different").is_err());
}
#[tokio::test]
async fn expired_messages_never_enter_runtime_and_foreign_peers_cannot_spoof() {
    let s = server("local", vec![peer("remote", None)]).await;
    register(&s, "alice").await;
    register(&s, "bob").await;
    let mut m = s
        .hub
        .send("alice", request("local", "bob", "expiry"))
        .unwrap();
    m.expires_at = now() - 1;
    s.hub.store.save(&m).unwrap();
    assert!(s.hub.claim("bob").unwrap().is_empty());
    assert_eq!(
        s.hub.store.get(&m.id).unwrap().unwrap().status,
        Status::Expired
    );
    assert!(s.hub.receive("remote", m).is_err());
}

/// Run explicitly with a disposable sshd fixture; a direct loopback WS test is not SSH proof.
#[tokio::test]
#[ignore = "requires KODE_TEST_SSH_CONFIG and KODE_TEST_SSH_PORT for an isolated sshd"]
async fn ssh_link_delivers_messages_in_both_directions() {
    let config_file = std::env::var_os("KODE_TEST_SSH_CONFIG")
        .expect("SSH fixture config")
        .into();
    let port = std::env::var("KODE_TEST_SSH_PORT")
        .expect("SSH fixture port")
        .parse()
        .unwrap();
    let remote = server("remote", vec![peer("local", None)]).await;
    let remote_port = remote.url.rsplit(':').next().unwrap().parse().unwrap();
    let mut connection = peer("remote", None);
    connection.ssh = Some(super::ssh::SshConfig {
        host: "messaging.example".into(),
        port,
        remote_port,
        config_file: Some(config_file),
    });
    let local = server("local", vec![connection]).await;
    let alice = register(&local, "alice").await;
    let bob = register(&remote, "bob").await;
    let mut req = request("remote", "bob", "over-ssh");
    req.title = Some("SSH request".into());
    let m: Message = send(&local, &alice.owner_token, &req)
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    wait_status(&remote.hub, &m.id, Status::Received).await;
    let claimed = remote.hub.claim("bob").unwrap();
    assert_eq!(claimed[0].id, m.id);
    assert_eq!(claimed[0].title, req.title);
    remote
        .hub
        .settle("bob", &m.id, Status::Accepted, None)
        .unwrap();
    wait_status(&local.hub, &m.id, Status::Accepted).await;
    let mut reply = request("local", "alice", "ssh-reply");
    reply.in_reply_to = Some(m.id);
    reply.title = Some("SSH result".into());
    let m: Message = send(&remote, &bob.owner_token, &reply)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_status(&local.hub, &m.id, Status::Received).await;
    let claimed = local.hub.claim("alice").unwrap();
    assert_eq!(claimed[0].title, reply.title);
    assert_eq!(claimed[0].in_reply_to, reply.in_reply_to);
}

#[cfg(not(windows))]
#[tokio::test]
async fn existing_pty_session_receives_once_after_busy_and_approval_clear() {
    use kode_core::{
        config::BackendConfig,
        session::{state::Status as RuntimeStatus, Session},
    };
    let s = unstarted_server("local", vec![], Default::default()).await;
    let backend = BackendConfig {
        protocol: None,
        command: "/bin/sh".into(),
        args: vec!["-c".into(), "cat".into()],
        default_model: None,
        model_flag: None,
        permission_mode_flag: None,
        mcp_setup: None,
        acp: None,
        enabled: None,
    };
    let session = Session::new(
        77,
        "fixture-cli",
        &backend,
        100,
        30,
        std::time::Duration::from_secs(1),
        100,
        s._root.path(),
        s._ctx.core_tx.clone(),
        None,
        None,
        None,
        false,
        None,
        &[],
        None,
    )
    .unwrap();
    s._ctx.sessions.lock().insert(77, session);
    s.hub.tick().await.unwrap();
    let target = s
        .hub
        .store
        .sessions()
        .unwrap()
        .into_iter()
        .find(|i| i.runtime == "kode")
        .unwrap()
        .address;
    let alice = register(&s, "alice").await;
    let req = request("local", &target.session_id, "pty-once");
    let m: Message = send(&s, &alice.owner_token, &req)
        .await
        .json()
        .await
        .unwrap();
    s._ctx.sessions.lock().get_mut(&77).unwrap().state.status = RuntimeStatus::Busy;
    s.hub.tick().await.unwrap();
    assert_eq!(
        s.hub.store.get(&m.id).unwrap().unwrap().status,
        Status::Received
    );
    s._ctx.sessions.lock().get_mut(&77).unwrap().state.status = RuntimeStatus::Idle;
    s._ctx.bus.emit(crate::EventEnvelope::new(
        77,
        "ask_user_question",
        json!({"question":"approve?"}),
    ));
    s.hub.tick().await.unwrap();
    assert_eq!(
        s.hub.store.get(&m.id).unwrap().unwrap().status,
        Status::Received
    );
    s._ctx.bus.emit(crate::EventEnvelope::new(
        77,
        "session.attention_cleared",
        json!({}),
    ));
    s.hub.tick().await.unwrap();
    assert_eq!(s.hub.store.get(&m.id).unwrap().unwrap().status, Status::Accepted);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            if s._ctx.sessions.lock()[&77]
                .parser
                .screen()
                .contents()
                .contains("review this change")
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let repeated: Message = send(&s, &alice.owner_token, &req)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(m.id, repeated.id);
    assert!(s.hub.claim(&target.session_id).unwrap().is_empty());
    s._ctx.sessions.lock().remove(&77);
}

#[cfg(not(windows))]
#[tokio::test]
async fn tick_skips_steady_native_writes_and_repairs_edited_session_index() {
    use kode_core::session::{state::Status as RuntimeStatus, Session};

    let root = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(Default::default(), "admin-test".into());
    let hub = Hub::open_with_agent_home(
        Config { node_id: "tick-test".into(), database: root.path().join("messages.sqlite"), peers: vec![] },
        &ctx,
        root.path().join("agent-home"),
    ).unwrap();
    let mut backend = ctx.config.backends["codex"].clone();
    backend.protocol = Some("raw".into());
    backend.command = "/bin/cat".into();
    backend.args.clear();
    let mut session = Session::new(
        77, "fixture", &backend, 100, 30, std::time::Duration::from_secs(1), 100,
        root.path(), ctx.core_tx.clone(), None, None, None, false, None, &[], None,
    ).unwrap();
    session.session_id = Some("native-thread".into());
    session.agent_profile_id = Some("fixture-agent".into());
    session.state.status = RuntimeStatus::Idle;
    ctx.sessions.lock().insert(77, session);
    hub.tick().await.unwrap();
    let changes = || hub.store.db.lock().query_row("SELECT total_changes()", [], |row| row.get::<_, u64>(0)).unwrap();
    let first = changes();
    hub.tick().await.unwrap();
    hub.tick().await.unwrap();
    assert_eq!(changes(), first);

    ctx.sessions.lock().get_mut(&77).unwrap().state.title = "Renamed".into();
    hub.tick().await.unwrap();
    assert_eq!(hub.store.sessions().unwrap()[0].title, "Renamed");
    let index = hub.store.document("session-index").unwrap();
    assert_eq!(index["value"]["native_sessions"][0]["title"], "Renamed");
    hub.store.save_document("session-index", index["revision"].as_u64().unwrap(), json!({"native_sessions":[]})).unwrap();
    hub.tick().await.unwrap();
    assert_eq!(hub.store.document("session-index").unwrap()["value"]["native_sessions"][0]["session_id"], "native-thread");

    ctx.sessions.lock().get_mut(&77).unwrap().state.status = RuntimeStatus::Exited(None);
    hub.tick().await.unwrap();
    assert!(!hub.store.sessions().unwrap()[0].online);
}

#[tokio::test]
async fn failed_receiver_reconnects_and_drains_durable_outbox_without_duplicates() {
    // Keep the remote store across a bridge restart, while the initiating node stays up.
    let root = tempfile::tempdir().unwrap();
    let config = Config {
        node_id: "remote".into(),
        database: root.path().join("messages.sqlite"),
        peers: vec![peer("local", None)],
    };
    let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "admin-test".into());
    let remote = Hub::open(config.clone(), &ctx).unwrap();
    remote
        .store
        .register(RegisterRequest {
            session_id: "bob".into(),
            title: "Bob".into(),
            runtime: "dsh".into(),
            owner_token: None,
        })
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = remote.router();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    remote.start();
    let local = server(
        "local",
        vec![peer("remote", Some(format!("http://{address}")))],
    )
    .await;
    let alice = register(&local, "alice").await;
    let first: Message = send(
        &local,
        &alice.owner_token,
        &request("remote", "bob", "before-disconnect"),
    )
    .await
    .json()
    .await
    .unwrap();
    wait_status(&remote, &first.id, Status::Received).await;
    let previous_remote = Arc::downgrade(&remote);
    remote.shutdown();
    task.abort();
    let _ = task.await;
    drop(remote);
    // Background tasks can still hold the hub and its store lock after shutdown.
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        while previous_remote.strong_count() != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the old bridge should release its messaging store");
    let queued: Message = send(
        &local,
        &alice.owner_token,
        &request("remote", "bob", "while-offline"),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(queued.status, Status::Queued);
    let recovered = Hub::open(config, &ctx).unwrap();
    let listener = tokio::net::TcpListener::bind(address).await.unwrap();
    let router = recovered.router();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    recovered.start();
    wait_status(&recovered, &queued.id, Status::Received).await;
    assert_eq!(recovered.store.messages().unwrap().len(), 2);
    let one = recovered.claim("bob").unwrap();
    assert_eq!(one[0].id, first.id);
    recovered
        .settle("bob", &first.id, Status::Accepted, None)
        .unwrap();
    let two = recovered.claim("bob").unwrap();
    assert_eq!(two[0].id, queued.id);
    recovered
        .settle("bob", &queued.id, Status::Accepted, None)
        .unwrap();
    wait_status(&local.hub, &queued.id, Status::Accepted).await;
    assert!(recovered.claim("bob").unwrap().is_empty());
    recovered.shutdown();
    task.abort();
}

#[tokio::test]
async fn native_configs_with_the_same_agent_type_and_uuid_remain_independent() {
    let s = server("local", vec![]).await;
    for (id, key) in [(71, "codex"), (72, "tcodex")] {
        let session = kode_core::session::Session::structured(
            id,
            key,
            key,
            s._root.path(),
            "same-native-uuid".into(),
            "fixture".into(),
        );
        s._ctx.sessions.lock().insert(id, session);
    }
    s.hub.tick().await.unwrap();
    let directory = s.hub.store.sessions().unwrap();
    assert!(directory
        .iter()
        .any(|s| s.address.session_id == "kode:codex:same-native-uuid"));
    assert!(directory
        .iter()
        .any(|s| s.address.session_id == "kode:tcodex:same-native-uuid"));
    let client = reqwest::Client::new();
    for id in [71, 72] {
        let response = client
            .post(format!("{}/api/v1/messaging/native/{id}/credential", s.url))
            .bearer_auth("admin-test")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());
        let scoped: Value = response.json().await.unwrap();
        let own: Value = client
            .get(format!("{}/api/v1/messaging/self", s.url))
            .bearer_auth(scoped["token"].as_str().unwrap())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(own["address"], scoped["address"]);
    }
    let alice = register(&s, "alice").await;
    let m: Message = send(
        &s,
        &alice.owner_token,
        &request("local", "kode:codex:same-native-uuid", "no-live-runtime"),
    )
    .await
    .json()
    .await
    .unwrap();
    s.hub.tick().await.unwrap();
    assert_eq!(
        s.hub.store.get(&m.id).unwrap().unwrap().status,
        Status::Received
    );
    assert_eq!(
        client
            .post(format!("{}/api/v1/messaging/native/71/credential", s.url))
            .bearer_auth(&alice.owner_token)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
}

#[tokio::test]
async fn reply_chain_is_bounded_and_late_receipts_resolve_uncertainty() {
    let s = server("local", vec![peer("remote", None)]).await;
    register(&s, "alice").await;
    register(&s, "bob").await;
    let mut message = s
        .hub
        .send("alice", request("local", "bob", "root"))
        .unwrap();
    register(&s, "observer").await;
    let mut cross_level = request("local", "observer", "cross-level");
    cross_level.in_reply_to = Some(message.id.clone());
    let error = s.hub.send("bob", cross_level).unwrap_err().to_string();
    assert!(error.contains("reply to the direct requester, or omit in_reply_to"));
    for hop in 1..=8 {
        let mut reply = request("local", &message.source.session_id, &format!("hop-{hop}"));
        reply.in_reply_to = Some(message.id.clone());
        message = s.hub.send(&message.target.session_id, reply).unwrap();
        assert_eq!(message.hop_count, hop);
    }
    let mut reply = request("local", &message.source.session_id, "too-many");
    reply.in_reply_to = Some(message.id.clone());
    assert!(s
        .hub
        .send(&message.target.session_id, reply)
        .unwrap_err()
        .to_string()
        .contains("chain limit"));
    let mut remote = s
        .hub
        .send("alice", request("remote", "bob", "uncertain-remote"))
        .unwrap();
    remote.status = Status::Uncertain;
    s.hub.store.save(&remote).unwrap();
    s.hub
        .receipt("remote", &remote.id, Status::Accepted, None)
        .unwrap();
    assert_eq!(
        s.hub.store.get(&remote.id).unwrap().unwrap().status,
        Status::Accepted
    );
}

#[tokio::test]
async fn title_refresh_preserves_owner_and_claim_and_reaches_peer_directory() {
    let remote = server("remote", vec![peer("local", None)]).await;
    let local = server("local", vec![peer("remote", Some(remote.url.clone()))]).await;
    let a = register(&local, "alice").await;
    let b = register(&local, "bob").await;
    let m: Message = send(
        &local,
        &b.owner_token,
        &request("local", "alice", "title-check"),
    )
    .await
    .json()
    .await
    .unwrap();
    local.hub.claim("alice").unwrap();
    let endpoint = format!("{}/api/v1/messaging/sessions/alice/title", local.url);
    let client = reqwest::Client::new();
    let denied = client
        .post(&endpoint)
        .bearer_auth(&b.owner_token)
        .json(&json!({"title":"Wrong owner"}))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status().as_u16(), 403);
    client
        .post(&endpoint)
        .bearer_auth(&a.owner_token)
        .json(&json!({"title":"Architecture review"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(
        local.hub.store.principal(&a.owner_token).unwrap(),
        Some("alice".into())
    );
    assert_eq!(
        local.hub.store.get(&m.id).unwrap().unwrap().status,
        Status::Delivering
    );
    let invalid = client
        .post(&endpoint)
        .bearer_auth(&a.owner_token)
        .json(&json!({"title":""}))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status().as_u16(), 400);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if remote.hub.directory().unwrap().iter().any(|s| {
            s.address.node_id == "local"
                && s.address.session_id == "alice"
                && s.title == "Architecture review"
        }) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "peer title did not refresh"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

fn empty_workspaces() -> Value { json!({"version":2,"tables":{"workspaces":{}},"global":{"initialized":true,"workspaceIds":[],"archivedSessionIds":[],"pinnedSessionIds":[]}}) }
#[cfg(not(windows))]
#[tokio::test]
async fn native_catalog_survives_opened_tab_saves_and_uses_workspace_titles() {
    let s=server("session-catalog-local",vec![]).await;
    let mut projects=empty_workspaces();
    projects["tables"]["workspaces"]["project"]=json!({"path":"/srv/project","title":"Named project","sessionIds":["inline-session"]});
    projects["tables"]["workspaces"]["project-z"]=json!({"path":"/srv/project","title":"Second project","sessionIds":[]});
    projects["global"]["workspaceIds"]=json!(["project", "project-z"]);
    s.hub.store.save_document("workspaces",0,projects).unwrap();
    let tab=json!({"backend_key":"codex","cwd":"/srv/project","session_id":"native-thread","title":"Native helper","env":{"SECRET":"must-not-leak"}});
    s.hub.store.save_document("session-index",0,json!({"gui":{"tabs":[tab],"endpoints":[]}})).unwrap();
    let mut agents=s.hub.store.document("agents").unwrap();agents["value"]["bindings"]=json!({"inline-session":{"threadId":"native-thread","profile":{"env":{"SECRET":"must-not-leak"}}}});
    s.hub.store.save_document("agents",agents["revision"].as_u64().unwrap(),agents["value"].clone()).unwrap();
    s.hub.store.register(RegisterRequest {
        session_id: "inline-session".into(), title: "Directory title".into(), runtime: "dsh".into(), owner_token: None,
    }).unwrap();
    let client=reqwest::Client::new();let url=format!("{}/api/v1/messaging/workbench/sessions",s.url);
    let first:Value=client.get(&url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(first["tabs"][0]["workspace_title"],"Named project");
    assert_eq!(first["tabs"][0]["title"],"Directory title");
    assert_eq!(first["tabs"][0]["dsh_session_id"],"inline-session");
    assert!(!first.to_string().contains("must-not-leak"));
    let mut index=s.hub.store.document("session-index").unwrap();index["value"]["gui"]["tabs"]=json!([]);
    s.hub.store.save_document("session-index",index["revision"].as_u64().unwrap(),index["value"].clone()).unwrap();
    let after:Value=client.get(&url).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();
    assert_eq!(after["tabs"].as_array().unwrap().len(),1);
    assert_eq!(after["tabs"][0]["session_id"],"native-thread");
    let owner=register(&s,"catalog-reader").await;
    assert_eq!(client.get(&url).bearer_auth(owner.owner_token).send().await.unwrap().status(),403);
}
#[cfg(not(windows))]
#[tokio::test]
async fn peer_session_catalog_is_paginated_scoped_and_credential_free() {
    let remote=server("catalog-remote",vec![peer("catalog-local",None)]).await;
    let local=server("catalog-local",vec![peer("catalog-remote",Some(remote.url.clone()))]).await;
    remote.hub.store.save_document("workspaces",0,empty_workspaces()).unwrap();
    let rows=(0..50).map(|i|json!({"backend_key":"codex","session_id":format!("thread-{i}"),"cwd":format!("/srv/{}","directory".repeat(300)),"title":"Remote helper","env":{"SECRET":"private"}})).collect::<Vec<_>>();
    remote.hub.store.save_document("session-index",0,json!({"native_sessions":rows,"gui":{"tabs":[{"backend_key":"codex","session_id":"foreign","cwd":"/srv/foreign","endpoint_id":{"kind":"remote","id":"another.example"}}],"endpoints":[{"token":"private"}]}})).unwrap();
    let mut offset=0;let mut count=0;
    loop {
        let page=local.hub.workspace("catalog-remote",workspaces::Command::SessionCatalog{offset}).await.unwrap();
        assert_eq!(page["node_id"],"catalog-remote");assert!(page.to_string().len()<64*1024);
        assert!(!page.to_string().contains("private"));
        for row in page["tabs"].as_array().unwrap() {assert!(row["endpoint_id"].is_null());assert_eq!(row["workspace_title"],"未分组");}
        count+=page["tabs"].as_array().unwrap().len();
        if let Some(next)=page["next_offset"].as_u64(){offset=next as usize;}else{break;}
    }
    assert_eq!(count,50);assert!(local.hub.workspace_pending.lock().is_empty());
    let _=tokio::time::timeout(std::time::Duration::from_millis(1),local.hub.workspace("catalog-remote",workspaces::Command::List)).await;
    assert!(local.hub.workspace_pending.lock().is_empty());
}
#[cfg(not(windows))]
#[tokio::test]
async fn workspaces_are_one_durable_node_owned_catalog_without_default_recreation() {
    let s=server("workspace-local",vec![]).await;
    s.hub.store.save_document("workspaces",0,empty_workspaces()).unwrap();
    let client=reqwest::Client::new();let url=format!("{}/api/v1/messaging/workbench/workspaces",s.url);
    let path=s._root.path().join("project");std::fs::create_dir(&path).unwrap();
    let created: Value=client.post(&url).bearer_auth("admin-test").json(&json!({"action":"create","path":path})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let id=created["workspace_id"].as_str().unwrap();
    assert_eq!(created["workspaces"].as_array().unwrap().len(),1);
    let doc=s.hub.store.document("workspaces").unwrap();assert_eq!(doc["value"]["tables"]["workspaces"][id]["path"],json!(std::fs::canonicalize(&path).unwrap()));
    let again:Value=client.post(&url).bearer_auth("admin-test").json(&json!({"action":"create","path":path})).send().await.unwrap().json().await.unwrap();assert_eq!(again["workspace_id"],id);
    assert_eq!(client.post(&url).bearer_auth("admin-test").json(&json!({"action":"create","path":"relative/path"})).send().await.unwrap().status(),400);
    let owner=register(&s,"workspace-reader").await;assert_eq!(client.get(&url).bearer_auth(owner.owner_token).send().await.unwrap().status(),403);
    client.post(&url).bearer_auth("admin-test").json(&json!({"action":"delete","id":id})).send().await.unwrap().error_for_status().unwrap();
    let empty:Value=client.get(&url).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();assert!(empty["workspaces"].as_array().unwrap().is_empty());assert!(path.is_dir());
    assert!(s.hub.store.document("workspaces").unwrap()["value"]["global"].get("defaultWorkspaceId").is_none());
}
#[tokio::test]
async fn workspace_endpoint_omits_missing_paths_and_prunes_only_managed_worktrees() {
    let s = server("workspace-prune", vec![]).await;
    s.hub.store.save_document("workspaces", 0, empty_workspaces()).unwrap();
    let root = s._root.path().join("worktrees");
    super::integrations::configure(&s.hub, super::integrations::Settings {
        worktree_root_dir: root.to_string_lossy().into_owned(),
        ..Default::default()
    }).unwrap();
    super::worktrees::tests::create_live_checkout(&root);
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/workspaces", s.url);
    let mut ids = Vec::new();
    for (path, title) in [
        (root.join("orphan"), "Orphan"),
        (root.join("live"), "AAA live worktree"),
        (s._root.path().join("external"), "External project"),
        (s._root.path().join("project2"), "Project 2"),
        (s._root.path().join("project10"), "Project 10"),
    ] {
        std::fs::create_dir_all(&path).unwrap();
        let created: Value = client.post(&url).bearer_auth("admin-test")
            .json(&json!({"action":"create","path":path,"title":title}))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        ids.push(created["workspace_id"].clone());
    }
    std::fs::remove_dir(root.join("orphan")).unwrap();
    std::fs::remove_dir(s._root.path().join("external")).unwrap();
    let viewed: Value = client.get(&url).query(&[("node_id", "workspace-prune")])
        .bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let visible = viewed["workspaces"].as_array().unwrap().iter().map(|row| row["id"].clone()).collect::<Vec<_>>();
    assert_eq!(visible, [ids[3].clone(), ids[4].clone(), ids[1].clone()]);
    let doc = s.hub.store.document("workspaces").unwrap();
    assert!(doc["value"]["tables"]["workspaces"].get(ids[0].as_str().unwrap()).is_none());
    assert!(doc["value"]["tables"]["workspaces"].get(ids[2].as_str().unwrap()).is_some());
    assert_eq!(doc["revision"], viewed["revision"]);
}

#[cfg(not(windows))]
#[tokio::test]
async fn workspace_operations_route_to_the_ssh_peer_node_and_cannot_use_local_ids() {
    let remote=server("workspace-remote",vec![peer("workspace-local",None)]).await;
    let local=server("workspace-local",vec![peer("workspace-remote",Some(remote.url.clone()))]).await;
    for s in [&local,&remote] {s.hub.store.save_document("workspaces",0,empty_workspaces()).unwrap();}
    let remote_path=remote._root.path().join("remote-project");std::fs::create_dir(&remote_path).unwrap();
    let client=reqwest::Client::new();let url=format!("{}/api/v1/messaging/workbench/workspaces",local.url);
    let created:Value=client.post(&url).bearer_auth("admin-test").json(&json!({"action":"create","node_id":"workspace-remote","path":remote_path,"title":"Remote project"})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(created["node_id"],"workspace-remote");assert_eq!(created["workspaces"][0]["title"],"Remote project");
    assert!(local.hub.store.document("workspaces").unwrap()["value"]["tables"]["workspaces"].as_object().unwrap().is_empty());
    let wrong=client.post(&url).bearer_auth("admin-test").json(&json!({"action":"rename","node_id":"workspace-remote","id":"local-only-workspace","title":"Wrong"})).send().await.unwrap();assert_eq!(wrong.status(),400);
    let viewed:Value=client.get(&url).query(&[("node_id","workspace-remote")]).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();assert_eq!(viewed["workspaces"][0]["path"],json!(std::fs::canonicalize(&remote_path).unwrap()));
}

#[cfg(not(windows))]
#[tokio::test]
async fn agent_hub_is_backend_owned_owner_only_and_shared_by_independent_clients(){
    let s=server("agent-hub",vec![]).await;let first=reqwest::Client::new();let second=reqwest::Client::new();
    let url=format!("{}/api/v1/messaging/workbench/agent-hub",s.url);
    assert_eq!(first.get(&url).send().await.unwrap().status(),401);
    let agent=register(&s,"extension-reader").await;
    assert_eq!(first.get(&url).bearer_auth(&agent.owner_token).send().await.unwrap().status(),403);
    assert_eq!(first.post(&url).bearer_auth(&agent.owner_token).json(&json!({"action":"power","enabled":true})).send().await.unwrap().status(),403);
    let source=s._root.path().join("fixtures");std::fs::create_dir_all(source.join("skills/example/references")).unwrap();
    std::fs::write(source.join("skills/example/SKILL.md"),"---\nname: example\ndescription: Fixture\n---\nTest").unwrap();
    std::fs::write(source.join("skills/example/references/guide.md"),"original").unwrap();
    let targets = super::extension_files::TARGETS.iter().map(|(id, _)| id).collect::<Vec<_>>();
    let saved=first.post(&url).bearer_auth("admin-test").json(&json!({"action":"save-source","source":{"id":"team","kind":"local","location":source,"targets":targets}})).send().await.unwrap();assert!(saved.status().is_success(),"{}",saved.text().await.unwrap());
    let synced=second.post(&url).bearer_auth("admin-test").json(&json!({"action":"sync-source","id":"team"})).send().await.unwrap();assert!(synced.status().is_success(),"{}",synced.text().await.unwrap());
    let state:Value=first.get(&url).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();
    assert_eq!(state["sources"][0]["skills"],json!(["skills--example"]));
    for(_,target)in super::extension_files::TARGETS{
        assert_eq!(std::fs::read_to_string(s.hub.extensions.home.join(target).join("team--skills--example/references/guide.md")).unwrap(),"original");
    }
    let stored=s.hub.store.document("agent-hub").unwrap();assert!(stored["revision"].as_u64().unwrap()>=2);assert_eq!(stored["value"]["sources"][0]["id"],"team");
    std::fs::write(source.join("skills/example/references/guide.md"),"updated").unwrap();
    assert!(first.post(&url).bearer_auth("admin-test").json(&json!({"action":"sync-source","id":"team"})).send().await.unwrap().status().is_success());
    assert_eq!(std::fs::read_to_string(s.hub.extensions.home.join(".claude/skills/team--skills--example/references/guide.md")).unwrap(),"updated");
    assert!(second.post(&url).bearer_auth("admin-test").json(&json!({"action":"remove-source","id":"team"})).send().await.unwrap().status().is_success());
    assert!(!s.hub.extensions.home.join(".claude/skills/team--skills--example").exists());
}
#[cfg(unix)]
#[tokio::test]
#[ignore = "requires a recent Antigravity CLI on PATH; uses a disposable HOME"]
async fn extension_antigravity_real_cli_syncs_native_and_claude_packages() {
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    let executable = crate::backend_probe::which("agy").expect("install agy for this regression");
    let s = server("agy-plugins", vec![]).await;
    let home = s._root.path().join("agy-account");
    fs::create_dir(&home).unwrap();
    let cli = |args: &[&str]| {
        let output = Command::new(&executable)
            .args(args)
            .env("HOME", &home)
            .current_dir(s._root.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    };
    let installed =
        || serde_json::from_slice::<Vec<Value>>(&cli(&["plugin", "list", "--json"])).unwrap();
    let package = |name: &str, parent: &Path| {
        let path = parent.join(name);
        fs::create_dir_all(&path).unwrap();
        fs::write(
            path.join("plugin.json"),
            json!({
                "name":name,"version":"1.0.0","description":"Test plugin"
            })
            .to_string(),
        )
        .unwrap();
        path
    };
    let manual = package("fixture-manual", s._root.path());
    cli(&["plugin", "install", manual.to_str().unwrap()]);

    let agents = s.hub.store.document("agents").unwrap();
    let mut config = agents["value"].clone();
    config["profiles"].as_array_mut().unwrap().push(json!({
        "id":"fixture-agy","name":"Antigravity test","type":"antigravity",
        "executable":executable,"args":[],"env":{"HOME":home}
    }));
    super::agents::save(&s.hub, agents["revision"].as_u64().unwrap(), config).unwrap();

    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/agent-hub", s.url);
    let post = |payload: Value| {
        client
            .post(&url)
            .bearer_auth("admin-test")
            .json(&payload)
            .send()
    };
    async fn success(response: reqwest::Response) -> Value {
        let status = response.status();
        let body = response.text().await.unwrap();
        assert!(status.is_success(), "{status}: {body}");
        serde_json::from_str(&body).unwrap()
    }
    let view = success(
        client
            .get(&url)
            .bearer_auth("admin-test")
            .send()
            .await
            .unwrap(),
    )
    .await;
    let target = view["profileTargets"]["fixture-agy"].as_str().unwrap();
    assert_eq!(
        view["targets"][target],
        json!(home.join(".gemini/config/skills"))
    );
    let origin = s._root.path().join("sources");
    let native = package("fixture-native", &origin);
    fs::write(
        native.join("mcp_config.json"),
        r#"{"mcpServers":{"remote-tool":{"serverUrl":"https://service.example/mcp"}}}"#,
    )
    .unwrap();
    fs::create_dir_all(native.join("skills/inside")).unwrap();
    fs::write(
        native.join("skills/inside/SKILL.md"),
        "---\nname: inside\ndescription: Test skill\n---\nTest",
    )
    .unwrap();
    let claude = origin.join("claude");
    fs::create_dir_all(claude.join(".claude-plugin")).unwrap();
    fs::create_dir_all(claude.join("config")).unwrap();
    fs::write(claude.join(".claude-plugin/plugin.json"), r#"{"name":"fixture-converted","version":"1.0.0","description":"Test conversion","mcpServers":"./config/tools.json"}"#).unwrap();
    fs::write(claude.join("config/tools.json"), r#"{"mcpServers":{"external":{"type":"http","url":"https://service.example/converted"},"local-tool":{"command":"/bin/true"}}}"#).unwrap();
    fs::create_dir_all(origin.join("loose")).unwrap();
    fs::write(
        origin.join("loose/SKILL.md"),
        "---\nname: loose\ndescription: Test skill\n---\nTest",
    )
    .unwrap();

    let source = |id, location: &Path, targets: Value| json!({"id":id,"kind":"local","location":location,"targets":targets});
    success(post(json!({"action":"save-source","source":source("test-packages",&origin,json!([target]))})).await.unwrap()).await;
    let sync = |id| json!({"action":"sync-source","id":id});
    let synced = success(post(sync("test-packages")).await.unwrap()).await;
    let record = &synced["sources"][0];
    assert_eq!(record["nativeStatus"][target], "installed", "{record}");
    assert!(record.get("antigravityInstalls").is_none());
    let root = home.join(".gemini/config");
    assert!(root.join("skills/test-packages--loose").is_symlink());
    assert!(!root
        .join("skills/test-packages--fixture-native--skills--inside")
        .exists());
    let rows = installed();
    assert!(
        rows.iter()
            .any(|r| r["name"] == "fixture-native" && r["mcpServers"] == json!(["remote-tool"])),
        "{rows:?}"
    );
    assert!(
        rows.iter().any(|r| r["name"] == "fixture-converted"
            && r["mcpServers"].as_array().is_some_and(
                |v| v.contains(&json!("external")) && v.contains(&json!("local-tool"))
            )),
        "{rows:?}"
    );

    let status = || json!({"action":"mcp-status","id":"test-packages","profileId":"fixture-agy"});
    let login = |name| json!({"action":"mcp-login","id":"test-packages","profileId":"fixture-agy","packageKey":"fixture-native","name":name});
    let rows = success(post(status()).await.unwrap()).await;
    assert!(
        rows["rows"]
            .as_array()
            .unwrap()
            .contains(&json!({"packageKey":"claude","name":"local-tool","status":"not-required"})),
        "{rows}"
    );
    assert!(rows["rows"].as_array().unwrap().contains(&json!({
        "packageKey":"claude","name":"external","status":"interactive","plugin":"fixture-converted"
    })), "{rows}");
    assert_eq!(
        success(post(login("remote-tool")).await.unwrap()).await,
        json!({"interactive":{"plugin":"fixture-native"}})
    );
    assert_eq!(post(login("wrong-name")).await.unwrap().status(), 400);

    let toggle = |enabled| {
        json!({
            "action":"set-package-enabled","id":"test-packages","release":record["release"],"packageKey":"fixture-native","enabled":enabled
        })
    };
    success(post(toggle(false)).await.unwrap()).await;
    assert!(installed()
        .iter()
        .any(|row| row["name"] == "fixture-native" && row["enabled"] == false));
    assert_eq!(post(login("remote-tool")).await.unwrap().status(), 400);
    assert_eq!(
        success(post(toggle(true)).await.unwrap()).await["sources"][0]["nativeStatus"][target],
        "installed"
    );
    assert!(installed()
        .iter()
        .any(|row| row["name"] == "fixture-native" && row["enabled"] == true));
    let scope = |mode| json!({"action":"set-source-scope","id":"test-packages","mode":mode,"botIds":[]});
    let private = success(post(scope("selected")).await.unwrap()).await;
    assert!(!installed().iter().any(|r| r["name"] == "fixture-native" || r["name"] == "fixture-converted"));
    assert!(!root.join("skills/test-packages--loose").is_symlink());
    let staged = &private["sources"][0]["stagedPlugins"];
    let releases = s.hub.extensions.root.join("sources").canonicalize().unwrap();
    for (kind, name) in [("antigravity", "fixture-native"), ("claude", "fixture-converted")] {
        let pkg = &staged[kind][0];
        assert_eq!(pkg["name"], name);
        assert!(Path::new(pkg["path"].as_str().unwrap()).starts_with(&releases));
    }
    assert!(!s.hub.extensions.root.join("staging").exists());
    success(post(scope("all")).await.unwrap()).await;
    assert!(root.join("skills/test-packages--loose").is_symlink());
    fs::write(
        native.join("plugin.json"),
        r#"{"name":"fixture-native","version":"1.1.0","description":"New release"}"#,
    )
    .unwrap();
    success(post(sync("test-packages")).await.unwrap()).await;
    assert!(installed()
        .iter()
        .any(|row| row["name"] == "fixture-native" && row["version"] == "1.1.0"));
    let edited = success(
        post(
            json!({"action":"save-source","intent":"edit","expectedTargets":[target],
        "source":source("test-packages",&origin,json!(["dsh"]))}),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(edited["sources"][0]["syncedTargets"], json!([target]));
    let removed_target = success(post(sync("test-packages")).await.unwrap()).await;
    assert!(removed_target["sources"][0]["nativeStatus"]
        .get(target)
        .is_none());
    assert!(!root.join("skills/test-packages--loose").exists());
    assert!(!installed()
        .iter()
        .any(|r| r["name"] == "fixture-native" || r["name"] == "fixture-converted"));

    let conflict = package("fixture-manual", &s._root.path().join("conflicting-source"));
    success(
        post(json!({"action":"save-source","source":source("conflict",&conflict,json!([target]))}))
            .await
            .unwrap(),
    )
    .await;
    let conflicted = success(post(sync("conflict")).await.unwrap()).await;
    let source = conflicted["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "conflict")
        .unwrap();
    assert!(
        source["nativeStatus"][target]
            .as_str()
            .unwrap()
            .starts_with("failed:"),
        "{source}"
    );
    success(
        post(json!({"action":"remove-source","id":"conflict"}))
            .await
            .unwrap(),
    )
    .await;
    assert!(installed().iter().any(|r| r["name"] == "fixture-manual"));
}

#[cfg(not(windows))]
#[cfg(unix)]
#[tokio::test]
async fn extension_mcp_login_rechecks_the_same_cli_profile_without_exposing_its_output() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = server("mcp-login", vec![]).await;
    let hub = &fixture.hub;
    let root = fixture._root.path();
    let origin = root.join("source");
    let executable = root.join("claude");
    std::fs::create_dir_all(origin.join(".claude-plugin")).unwrap();
    std::fs::write(origin.join(".claude-plugin/plugin.json"),
        r#"{"name":"demo","mcpServers":{"calendar":{"type":"http","url":"https://example.com/calendar"}}}"#).unwrap();
    std::fs::write(&executable, r#"#!/bin/sh
[ "$1" = "--plugin-dir" ] && [ -f "$2/.claude-plugin/plugin.json" ] && [ "$3" = "mcp" ] || exit 2
case "$4" in
get) [ "$5" = "plugin:demo:calendar" ] || exit 3
     if [ -f "$PROBE_FILE" ]; then echo 'Status: ✓ Connected'; else echo 'Status: ⚠ Needs authentication'; fi
     echo 'private-cli-output';;
login) [ -t 0 ] || exit 1
       if [ "$EXPECT_NO_BROWSER" = 1 ]; then
         [ "$5" = "--no-browser" ] || exit 4
         shift
       fi
       [ "$5" = "--" ] && [ "$6" = "plugin:demo:calendar" ] || exit 4
       [ ! -f "$PROBE_FILE.skip" ] || exit 0
       touch "$PROBE_FILE";;
*) exit 5;;
esac
"#).unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
    let agents = hub.store.document("agents").unwrap();
    let mut state = agents["value"].clone();
    state["profiles"] = json!([{"id":"fixture","type":"claude","executable":executable,"env":{"PROBE_FILE":root.join("authorized"),"EXPECT_NO_BROWSER":if cfg!(target_os="macos") {"1"} else {"0"}}}]);
    hub.store.save_document("agents",agents["revision"].as_u64().unwrap(),state).unwrap();
    hub.extensions.change(hub, json!({"action":"save-source","source":{"id":"sample","kind":"local","location":origin,"targets":["claude","tclaude","dsh"]}})).unwrap();
    hub.extensions.change(hub, json!({"action":"sync-source","id":"sample"})).unwrap();
    let mut request = json!({"action":"mcp-status","id":"sample","profileId":"fixture"});
    let expected = |status| json!({"rows":[{"name":"calendar","packageKey":".","status":status}]});
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), expected("login-required"));
    request["action"] = json!("mcp-login");
    request["packageKey"] = json!(".");
    request["name"] = json!("wrong");
    assert!(super::extension_auth::execute(hub,&request).await.is_err());
    assert!(!root.join("authorized").exists());
    request["name"] = json!("calendar");
    let skip = root.join("authorized.skip");
    std::fs::write(&skip, "").unwrap();
    assert!(super::extension_auth::execute(hub,&request).await.unwrap_err().to_string().contains("尚未确认"));
    std::fs::remove_file(skip).unwrap();
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), expected("connected"));
    request["partial"] = json!(true);
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), json!({"partial":true,"rows":expected("connected")["rows"]}));
    let wrapper = root.join("tclaude");
    std::fs::write(&wrapper, "#!/bin/sh\n[ \"$1:$2:$3\" = 'mcp:get:plugin:demo:calendar' ] || exit 2\necho '  URL: https://example.com/calendar'\necho '  Status: ✔ Connected'\n").unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    let agents = hub.store.document("agents").unwrap();
    let mut state = agents["value"].clone();
    state["profiles"][0]["executable"] = json!(wrapper);
    hub.store.save_document("agents",agents["revision"].as_u64().unwrap(),state).unwrap();
    request["action"] = json!("mcp-status");
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), expected("connected"));
    let script = std::fs::read_to_string(&wrapper).unwrap();
    std::fs::write(&wrapper, script.replace("example.com/calendar", "example.com/other")).unwrap();
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), expected("connected"));
    hub.extensions.auth_status.invalidate();
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), expected("manual"));
    request["action"] = json!("mcp-status");
    request["profileId"] = json!("builtin-dsh");
    assert_eq!(super::extension_auth::execute(hub,&request).await.unwrap(), expected("manual"));
    request["profileId"] = json!("missing-profile");
    assert!(super::extension_auth::execute(hub,&request).await.is_err());
}

#[tokio::test]
async fn toggling_one_extension_uses_the_installed_release_and_preserves_siblings() {
    let fixture = server("package-toggle", vec![]).await;
    let hub = &fixture.hub;
    let origin = fixture._root.path().join("packages");
    for name in ["one", "two"] {
        let p = origin.join(name);
        std::fs::create_dir_all(p.join(".claude-plugin")).unwrap();
        std::fs::create_dir_all(p.join("skills/tool")).unwrap();
        std::fs::write(p.join(".claude-plugin/plugin.json"), json!({"name":name}).to_string()).unwrap();
        std::fs::write(p.join("skills/tool/SKILL.md"), "test skill").unwrap();
    }
    let change = |input| hub.extensions.change(hub, input);
    change(json!({"action":"save-source","source":{"id":"sample","kind":"local","location":origin,"targets":["claude"]}})).unwrap();
    let synced = change(json!({"action":"sync-source","id":"sample"})).unwrap();
    // Exercise a pre-toggle release as it exists on an upgraded host.
    let mut legacy = super::extensions::state(hub).unwrap();
    for pkg in legacy["sources"][0]["packages"].as_array_mut().unwrap() {
        pkg.as_object_mut().unwrap().remove("enabled");
        pkg.as_object_mut().unwrap().remove("key");
    }
    super::extensions::save(hub, &legacy).unwrap();
    let upgraded = hub.extensions.view(hub).unwrap();
    assert_eq!(upgraded["capabilities"]["packageToggle"], true);
    assert_eq!(upgraded["sources"][0]["packages"][0]["key"], "one");
    assert_eq!(upgraded["sources"][0]["packages"][0]["enabled"], true);
    let toggle = |enabled| json!({"action":"set-package-enabled","id":"sample","packageKey":"one","release":synced["sources"][0]["release"],"enabled":enabled});
    #[cfg(unix)]
    {
        let pkg = std::path::PathBuf::from(synced["sources"][0]["plugins"]["claude"][0]["path"].as_str().unwrap());
        let mcp = pkg.join("mcp");
        std::fs::create_dir_all(&mcp).unwrap();
        std::os::unix::fs::symlink(fixture._root.path(), mcp.join("node_modules")).unwrap();
        // Other links in the same installed package must still pass validation.
        let escape = mcp.join("outside");
        std::os::unix::fs::symlink(fixture._root.path(), &escape).unwrap();
        assert!(change(toggle(false)).unwrap_err().to_string().contains("mcp/outside"));
        std::fs::remove_file(escape).unwrap();
    }
    let off = change(toggle(false)).unwrap();
    let source = &off["sources"][0];
    assert_eq!(source["plugins"]["claude"].as_array().unwrap().len(), 1);
    assert_eq!(source["plugins"]["claude"][0]["name"], "two");
    assert_eq!(source["packages"][0]["enabled"], false);
    assert_eq!(source["packages"][1]["enabled"], true);
    let skills = hub.extensions.home.join(".claude/skills");
    assert!(!skills.join("sample--one--skills--tool").exists());
    assert!(skills.join("sample--two--skills--tool").exists());
    let on = change(toggle(true)).unwrap();
    assert_eq!(on["sources"][0]["plugins"]["claude"].as_array().unwrap().len(), 2);
    assert!(skills.join("sample--one--skills--tool").exists());
    change(toggle(false)).unwrap();
    let synced = change(json!({"action":"sync-source","id":"sample"})).unwrap();
    assert_eq!(synced["sources"][0]["packages"][0]["enabled"], false);
    assert!(change(toggle(true)).is_err());
}

#[tokio::test]
async fn backend_extension_preview_catalog_and_logo_are_safe_and_owner_only(){
    let s=server("extension-preview",vec![]).await;let client=reqwest::Client::new();
    let url=format!("{}/api/v1/messaging/workbench/agent-hub",s.url);let source=s._root.path().join("source");
    std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();std::fs::create_dir_all(source.join("skills/example")).unwrap();
    std::fs::create_dir_all(source.join("commands")).unwrap();std::fs::create_dir_all(source.join("assets")).unwrap();std::fs::create_dir_all(source.join("config")).unwrap();
    std::fs::create_dir_all(source.join("hooks")).unwrap();std::fs::create_dir_all(source.join("rules")).unwrap();std::fs::create_dir_all(source.join("agents")).unwrap();
    std::fs::write(source.join("plugin.meta.json"),r#"{"id":"fixture","displayName":"Fixture Toolkit","version":"1.2.3","description":"Fixture description","author":{"name":"fixture-team"},"category":"Engineering"}"#).unwrap();
    std::fs::write(source.join(".codex-plugin/plugin.json"),r#"{"name":"fixture","version":"1.2.3","mcpServers":"./config/servers.json","hooks":"./hooks/hooks.test.json","interface":{"displayName":"Fixture Toolkit","shortDescription":"Short fixture","longDescription":"Long fixture","logo":"./assets/logo.png"}}"#).unwrap();
    std::fs::write(source.join("skills/example/SKILL.md"),"---\nname: example-skill\ndescription: Example skill description\n---\nBody must not be published").unwrap();
    std::fs::write(source.join("commands/build.md"),"---\nname: build\ndescription: Build fixture\n---\nCommand body").unwrap();
    std::fs::write(source.join("agents/reviewer.md"),"---\nname: reviewer\ndescription: Reviews fixture changes\n---\nAgent body must not be published").unwrap();
    std::fs::write(source.join("commands/multiline.md"),"---\nname: multiline\ndescription: >-\n  First folded line\n  Second folded line\n---\nBody").unwrap();
    std::fs::write(source.join("config/servers.json"),r#"{"mcpServers":{"remote":{"type":"http","url":"https://example.test/?token=SECRET","headers":{"Authorization":"SECRET"}},"local":{"command":"SECRET"}}}"#).unwrap();
    std::fs::write(source.join("mcp.json"),r#"{"mcpServers":{"unreferenced":{"type":"http","url":"https://example.test"}}}"#).unwrap();
    std::fs::write(source.join("hooks/hooks.test.json"),r#"{"description":"Fixture hooks","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"SECRET"}]}],"SessionStart":[{"hooks":[]}]}}"#).unwrap();
    std::fs::write(source.join("rules/discipline.md"),"---\ndescription: Fixture rule\n---\nRule body must not be published").unwrap();
    std::fs::write(source.join("rules/discipline.mdc"),"---\ndescription: Duplicate cursor rule\n---\nDuplicate body").unwrap();
    let png=[0x89,b'P',b'N',b'G',0x0d,0x0a,0x1a,0x0a,1,2,3];std::fs::write(source.join("assets/logo.png"),png).unwrap();
    let saved=client.post(&url).bearer_auth("admin-test").json(&json!({"action":"save-source","source":{"id":"team","kind":"local","location":source,"targets":["dsh"]}})).send().await.unwrap();assert!(saved.status().is_success(),"{}",saved.text().await.unwrap());
    let synced=client.post(&url).bearer_auth("admin-test").json(&json!({"action":"sync-source","id":"team"})).send().await.unwrap();assert!(synced.status().is_success(),"{}",synced.text().await.unwrap());
    let state:Value=client.get(&url).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();let row=&state["sources"][0];let package=&row["packages"][0];
    assert_eq!(row["skills"],json!(["skills--example"]));assert_eq!(package["path"],".");assert_eq!(package["displayName"],"Fixture Toolkit");
    assert_eq!(package["description"],"Short fixture");assert_eq!(package["longDescription"],"Long fixture");assert_eq!(package["author"],"fixture-team");
    assert_eq!(package["skills"][0]["name"],"example-skill");assert_eq!(package["skills"][0]["description"],"Example skill description");
    assert_eq!(package["commands"][0]["name"],"build");assert_eq!(package["commands"][0]["description"],"Build fixture");
    assert_eq!(package["agents"],json!([{"name":"reviewer","description":"Reviews fixture changes"}]));
    assert_eq!(package["commands"][1]["name"],"multiline");assert_eq!(package["commands"][1]["description"],"First folded line Second folded line");
    assert_eq!(package["hooks"],json!([{"name":"PreToolUse","description":"Fixture hooks"},{"name":"SessionStart","description":"Fixture hooks"}]));
    assert_eq!(package["rules"],json!([{"name":"discipline","description":"Fixture rule"}]));
    assert_eq!(package["mcp"],json!([{"name":"local","type":"stdio"},{"name":"remote","type":"http"}]));
    let serialized=row.to_string();assert!(!serialized.contains("SECRET"));assert!(!serialized.contains("Body must not"));assert!(!serialized.contains("Command body"));assert!(!serialized.contains("Rule body"));assert!(!serialized.contains("Duplicate body"));assert!(!serialized.contains("Agent body"));
    let logo=format!("{url}?logo=team&package=0");assert_eq!(client.get(&logo).send().await.unwrap().status(),401);
    let agent=register(&s,"logo-reader").await;assert_eq!(client.get(&logo).bearer_auth(&agent.owner_token).send().await.unwrap().status(),403);
    assert_eq!(client.get(format!("{url}?logo=team&package=99")).bearer_auth("admin-test").send().await.unwrap().status(),404);
    let response=client.get(&logo).bearer_auth("admin-test").send().await.unwrap();assert_eq!(response.status(),200);
    assert_eq!(response.headers().get("content-type").unwrap(),"image/png");assert_eq!(response.bytes().await.unwrap().as_ref(),png);
}
#[cfg(unix)]
#[tokio::test]
async fn backend_extension_sync_reclaims_old_links_after_source_state_is_lost() {
    let server = server("extension-recovery", vec![]).await;
    let extension = &server.hub.extensions;
    let source = server._root.path().join("source");
    std::fs::create_dir_all(source.join("sample")).unwrap();
    std::fs::write(source.join("sample/SKILL.md"), "new release").unwrap();
    extension.change(&server.hub, json!({"action":"save-source","source":{
        "id":"team", "kind":"local", "location":source, "targets":["claude","dsh"],
    }})).unwrap();

    let retired = extension.root.canonicalize().unwrap()
        .join("sources/team/releases")
        .join(uuid::Uuid::new_v4().to_string())
        .join("package/sample");
    let local = extension.home.join(".claude/skills/team--sample");
    let other = extension.home.join(".agents/skills/team--sample");
    for link in [&local, &other] {
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&retired, link).unwrap();
        assert!(!link.exists());
    }

    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/agent-hub", server.url);
    let sync = || client.post(&url).bearer_auth("admin-test").json(&json!({"action":"sync-source","id":"team"}));
    let response = sync().send().await.unwrap();
    let status = response.status();
    let state: Value = response.json().await.unwrap();
    assert_eq!(status, 200, "{state}");
    assert_eq!(state["sources"][0]["links"].as_array().unwrap().len(), 2);
    for link in [&local, &other] {
        assert_ne!(std::fs::read_link(link).unwrap(), retired);
        assert_eq!(std::fs::read_to_string(link.join("SKILL.md")).unwrap(), "new release");
    }

    let local_release = std::fs::read_link(&local).unwrap();
    std::fs::remove_file(&other).unwrap();
    std::os::unix::fs::symlink(source.join("sample"), &other).unwrap();
    assert_eq!(sync().send().await.unwrap().status(), 400);
    assert_eq!(std::fs::read_link(&local).unwrap(), local_release);
    assert_eq!(std::fs::read_link(&other).unwrap(), source.join("sample"));
}

#[cfg(not(windows))]
#[tokio::test]
async fn backend_extension_conflicts_preserve_every_previous_target_and_foreign_files(){
    let s=server("extension-conflict",vec![]).await;let source=s._root.path().join("source");std::fs::create_dir_all(source.join("one")).unwrap();std::fs::write(source.join("one/SKILL.md"),"first").unwrap();
    let ext=&s.hub.extensions;ext.change(&s.hub,json!({"action":"save-source","source":{"id":"team","kind":"local","location":source}})).unwrap();ext.change(&s.hub,json!({"action":"sync-source","id":"team"})).unwrap();
    let path=ext.home.join(".agents/skills/team--one");let prior=std::fs::read_link(&path).unwrap();
    std::fs::create_dir_all(source.join("new")).unwrap();std::fs::write(source.join("new/SKILL.md"),"new").unwrap();
    let foreign=ext.home.join(".cursor/skills/team--new");std::fs::create_dir_all(&foreign).unwrap();
    assert!(ext.change(&s.hub,json!({"action":"sync-source","id":"team"})).unwrap_err().to_string().contains("同步冲突"));
    assert_eq!(std::fs::read_link(path).unwrap(),prior);assert!(!ext.home.join(".agents/skills/team--new").exists());assert!(foreign.is_dir());
    ext.change(&s.hub,json!({"action":"remove-source","id":"team"})).unwrap();assert!(foreign.is_dir());
}
#[tokio::test]
async fn backend_extension_launch_args_are_available_to_gui_and_match_native_target_manifests(){
    let s=server_with_config("native-plugins",vec![],fixture_agent_config(&["claude","codebuddy","cursor"])).await;let source=s._root.path().join("source");
    for target in ["claude","codebuddy","cursor"]{std::fs::create_dir_all(source.join(format!(".{target}-plugin"))).unwrap();std::fs::write(source.join(format!(".{target}-plugin/plugin.json")),r#"{"name":"fixture","version":"0.0.1"}"#).unwrap();}
    let ext=&s.hub.extensions;ext.change(&s.hub,json!({"action":"save-source","source":{"id":"native","kind":"local","location":source,"targets":["claude","codebuddy","cursor"]}})).unwrap();
    ext.change(&s.hub,json!({"action":"sync-source","id":"native"})).unwrap();
    let state=ext.view(&s.hub).unwrap();assert_eq!(state["sources"][0]["nativeStatus"]["claude"],"ready");
    for target in ["claude","codebuddy","cursor"]{let args=super::extensions::launch_args(&s.hub,&json!({"type":target})).unwrap();assert_eq!(args[0],"--plugin-dir");assert!(std::path::Path::new(&args[1]).join(format!(".{target}-plugin/plugin.json")).is_file());}
    let catalog=super::agents::catalog(&s.hub).unwrap();
    assert!(catalog.extension_args.values().any(|args|args.iter().any(|arg|arg=="--plugin-dir")),"GUI catalog must receive backend-owned native launch arguments");
    for(key,args)in &catalog.extension_args{if !args.is_empty(){assert!(super::agents::resolve(&catalog,key,None).unwrap().args.contains(&"--plugin-dir".into()));assert!(!catalog.backends[key].args.contains(&"--plugin-dir".into()),"managed arguments must not pollute editable launch configuration");}}
}
#[cfg(unix)]
#[tokio::test]
async fn extension_sources_sync_multiple_configured_cli_directories_and_apply_target_edits() {
    let mut config = fixture_agent_config(&["claude", "tclaude", "tcodex"]);
    for (kind, backend) in &mut config.backends {
        backend.command = format!("/example/bin/{kind}");
    }
    let s = server_with_config("extension-targets", vec![], config).await;
    let ext = &s.hub.extensions;
    let agents = s.hub.store.document("agents").unwrap();
    let custom_skills = ext.home.join("custom-config/skills");
    let mut registry = agents["value"].clone();
    registry["profiles"].as_array_mut().unwrap().push(json!({
        "id":"fixture-custom", "name":"Custom ACP", "type":"custom", "origin":"custom",
        "executable":"fixture-acp", "args":[], "env":{"KODE_SKILLS_DIR":custom_skills}
    }));
    super::agents::save(&s.hub, agents["revision"].as_u64().unwrap(), registry).unwrap();
    let catalog = ext.view(&s.hub).unwrap();
    let targets = &catalog["profileTargets"];
    assert_eq!(targets["kode-tclaude"], "tclaude");
    assert_eq!(targets["kode-tcodex"], "tcodex");
    let custom = &targets["fixture-custom"];
    assert_eq!(catalog["targets"][custom.as_str().unwrap()], json!(custom_skills));
    let origin = s._root.path().join("source");
    std::fs::create_dir_all(origin.join("fixture")).unwrap();
    std::fs::write(origin.join("fixture/SKILL.md"), "fixture").unwrap();
    std::fs::create_dir_all(origin.join(".claude-plugin")).unwrap();
    std::fs::write(origin.join(".claude-plugin/plugin.json"), r#"{"name":"fixture","version":"0.0.1"}"#).unwrap();
    let request = |targets: Value| json!({"id":"multi","kind":"local","location":origin,"targets":targets});
    let initial = json!(["tclaude", "tcodex", custom]);
    ext.change(&s.hub, json!({"action":"save-source","intent":"create","source":request(initial.clone())})).unwrap();
    let synced = ext.change(&s.hub, json!({"action":"sync-source","id":"multi"})).unwrap();
    let installed = &synced["sources"][0];
    assert_eq!(installed["nativeStatus"]["tclaude"], "ready");
    assert_eq!(installed["nativeStatus"][custom.as_str().unwrap()], "skills-only");
    assert!(custom_skills.join("multi--fixture").is_symlink());
    assert!(ext.home.join(".tcodex/skills/multi--fixture").is_symlink());
    assert!(ext.home.join(".tclaude/skills/multi--fixture").is_symlink());
    assert!(!ext.home.join(".claude/skills/multi--fixture").exists());
    let profile = json!({"type":"claude","executable":"tclaude"});
    assert_eq!(super::extensions::launch_args(&s.hub, &profile).unwrap()[0], "--plugin-dir");
    assert!(super::extensions::launch_args(&s.hub, &json!({"type":"claude","executable":"claude"})).unwrap().is_empty());
    let edit = |previous: Value| json!({"action":"save-source","intent":"edit","expectedTargets":previous,"source":request(json!(["claude", custom]))});
    assert!(ext.change(&s.hub, edit(json!(["tcodex"]))).is_err());
    let edited = ext.change(&s.hub, edit(initial.clone())).unwrap();
    assert_eq!(edited["sources"][0]["syncedTargets"], initial);
    assert!(!super::extensions::launch_args(&s.hub, &profile).unwrap().is_empty());
    ext.change(&s.hub, json!({"action":"sync-source","id":"multi"})).unwrap();
    assert!(ext.home.join(".claude/skills/multi--fixture").is_symlink());
    assert!(!ext.home.join(".tclaude/skills/multi--fixture").exists());
    assert!(!ext.home.join(".tcodex/skills/multi--fixture").exists());
    assert!(custom_skills.join("multi--fixture").is_symlink());
    assert!(super::extensions::launch_args(&s.hub, &profile).unwrap().is_empty());
}

#[tokio::test]
async fn backend_extension_validation_rejects_escaping_paths_and_links(){
    let s=server("extension-paths",vec![]).await;let ext=&s.hub.extensions;
    for source in [json!({"id":"../escape","kind":"local","location":"/srv/fixtures"}),json!({"id":"valid","kind":"git","location":"--upload-pack=fixture"}),json!({"id":"valid","kind":"local","location":"/srv/fixtures","subdir":"../escape"}),json!({"id":"valid","kind":"local","location":"/srv/fixtures","targets":["unknown"]})]{assert!(ext.change(&s.hub,json!({"action":"save-source","source":source})).is_err());}
    #[cfg(unix)]{
        let source=s._root.path().join("source");std::fs::create_dir_all(source.join("skill")).unwrap();std::fs::write(source.join("skill/SKILL.md"),"fixture").unwrap();
        let outside=s._root.path().join("outside");std::fs::write(&outside,"outside").unwrap();std::os::unix::fs::symlink(outside,source.join("skill/reference")).unwrap();
        ext.change(&s.hub,json!({"action":"save-source","source":{"id":"escape","kind":"local","location":source}})).unwrap();assert!(ext.change(&s.hub,json!({"action":"sync-source","id":"escape"})).unwrap_err().to_string().contains("超出包目录"));
    }
}
#[tokio::test]
async fn backend_handoff_routes_between_runtimes_and_retries_without_duplicate_work() {
    backend_handoff_case("gui", "dsh", None).await;
    backend_handoff_case("dsh", "gui", None).await;
}

#[tokio::test]
async fn backend_handoff_skill_delivers_only_the_brief_and_rejects_conflicting_retries() {
    backend_handoff_case("dsh", "dsh", Some("# Handoff brief\n\nFinish the small fixture.")).await;
}

#[tokio::test]
async fn history_handoff_recovers_a_legacy_creation_receipt_without_replaying_work() {
    use sha2::{Digest, Sha256};
    use std::time::Duration;

    let s = server_with_config("history-handoff", vec![], fixture_agent_config(&["codex"])).await;
    let ctx = s._ctx.clone();
    let config = s.hub.store.document("agents").unwrap();
    let profile = config["value"]["profiles"].as_array().unwrap().iter()
        .find(|profile| profile["type"] == "codex").unwrap();
    let cwd = s._root.path();
    let backend_key = format!("dsh:{}", profile["id"].as_str().unwrap());
    let boot = "legacy-host";
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/handoff", s.url);
    let send = |input: Value| {
        let endpoint = if input.get("brief").is_some() { "skill" } else { "history" };
        let request = client.post(format!("{url}/{endpoint}")).bearer_auth("admin-test").json(&input);
        tokio::spawn(async move { request.send().await.unwrap() })
    };
    let source = json!({"source_session_id":"cold-source-without-backend-projection","cwd":cwd});
    let list = || client.get(format!("{url}/pending")).bearer_auth("admin-test")
        .query(&source).send();
    let resume = |source: Value, request_id: &str| {
        let request = client.post(format!("{url}/retry")).bearer_auth("admin-test")
            .json(&json!({"source":source,"request_id":request_id}));
        tokio::spawn(async move { request.send().await.unwrap() })
    };
    let publish = |sessions: Vec<Value>| {
        ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": boot, "sessions": sessions
        })).unwrap()).unwrap()
    };
    publish(vec![]);

    for (request_id, existing) in [("recover-empty", false), ("recover-active", true)] {
        let mut input = json!({
            "source_session_id": "cold-source-without-backend-projection",
            "source_runtime": "dsh", "profile_id": profile["id"],
            "target_runtime": "dsh", "request_id": request_id,
            "history": {"cwd": cwd, "title": "Cold source",
                "transcript": "USER: Continue the saved task", "truncated": true}
        });
        if !existing {
            let guest = register(&s, "history-guest").await;
            assert_eq!(client.post(format!("{url}/history")).bearer_auth(&guest.owner_token).json(&input).send().await.unwrap().status(), 403);
            assert_eq!(client.get(format!("{url}/pending")).bearer_auth(guest.owner_token).query(&source).send().await.unwrap().status(), 403);
            let mut oversized = input.clone();
            oversized["history"]["transcript"] = json!("界".repeat(16_001));
            assert_eq!(send(oversized).await.unwrap().status(), 400);
        } else {
            input.as_object_mut().unwrap().remove("history");
            input["source_cwd"] = json!(cwd);
            input["brief"] = json!("The old Agent prepared this brief before it became unavailable.");
        }
        let request = send(input.clone());
        let claimed = ctx.runtimes.claim_wait("dsh", boot, Duration::from_secs(3)).await.unwrap();
        let create = &claimed["commands"][0];
        let create_id = format!("handoff:{request_id}:create");
        assert_eq!(create["id"], create_id);
        assert_eq!(create["kind"], "create_session");
        assert_eq!(create["payload"]["backend_key"], backend_key);
        assert_eq!(create["payload"]["cwd"], json!(cwd));
        let native = format!("mobile-{:x}", Sha256::digest(create_id.as_bytes()));

        let receipt = if existing {
            json!({"error": "Kode backend returned invalid JSON (HTTP 413, /api/v1/messaging/runtime/publish)"})
        } else {
            json!({"value": null})
        };
        ctx.runtimes.settle("dsh", boot, &create_id, receipt).unwrap();
        let rejected = request.await.unwrap();
        assert_eq!(rejected.status(), 400);
        if !existing {
            assert!(rejected.text().await.unwrap().contains("Incomplete dsh creation receipt"));
        }

        let events = if existing {
            vec![json!({"key":"human","kind":"message","payload":{"id":"human","role":"user","text":"Already working here"}})]
        } else {
            Vec::new()
        };
        let target = publish(vec![json!({
            "session_id":native, "dto":{"cwd":cwd,"backend_key":"Codex","runtime_backend_key":backend_key,
            "status": if existing { "busy" } else { "exited" }}, "events":events
        })]);
        let target_id = &target["sessions"][0]["id"];

        let pending: Value = list().await.unwrap().json().await.unwrap();
        assert_eq!(pending, json!({"pending":[{"requestId":request_id,"targetName":profile["name"]}]}));
        let mut different_source = source.clone();
        different_source["source_session_id"] = json!("another-session");
        assert_eq!(resume(different_source, request_id).await.unwrap().status(), 400);
        // A reopened dialog can retry with just the original identity, even
        // when the old Agent or its history can no longer be read.
        let retry = resume(source.clone(), request_id);
        if !existing {
            let claimed = ctx.runtimes.claim_wait("dsh", boot, Duration::from_secs(3)).await.unwrap();
            let command = &claimed["commands"][0];
            assert_eq!(command["kind"], "input");
            assert_eq!(command["session_id"], native);
            assert_eq!(command["payload"]["only_if_blank"], true);
            let text = command["payload"]["text"].as_str().unwrap();
            assert!(text.contains("Continue the saved task"));
            assert!(text.contains("Draft a short handoff brief") && text.contains("Earlier messages were omitted."));
            ctx.runtimes.settle("dsh", boot, command["id"].as_str().unwrap(), json!({"value":{"accepted":true}})).unwrap();
        }
        let response = retry.await.unwrap();
        assert!(response.status().is_success(), "{}", response.text().await.unwrap());
        let result: Value = response.json().await.unwrap();
        assert_eq!(result["sessionId"], native);
        assert_eq!(&result["id"], target_id);
        assert_eq!(result["existingConversation"] == true, existing);
        if !existing {
            input["history"]["transcript"] = json!("USER: A later message");
        }
        assert_eq!(send(input).await.unwrap().json::<Value>().await.unwrap(), result);
        assert_eq!(list().await.unwrap().json::<Value>().await.unwrap(), json!({"pending":[]}));
        assert!(ctx.runtimes.claim("dsh", boot).unwrap()["commands"].as_array().unwrap().is_empty());
    }
}

async fn backend_handoff_case(source_runtime: &str, target_runtime: &str, brief: Option<&str>) {
    let s = server_with_config("handoff-test", vec![], fixture_agent_config(&["codex"])).await;
    let client = reqwest::Client::new();
    let ctx = s._ctx.clone();
    let publication = |runtime: &str, sid: &str, events: Vec<Value>| {
        serde_json::from_value::<crate::runtime::Publication>(json!({
            "runtime": runtime,
            "boot_id": format!("{runtime}-boot"),
            "sessions": [{"session_id": sid, "dto": {
                "title": "Fixture conversation", "cwd": s._root.path(), "status": "idle"
            }, "events": events}]
        }))
        .unwrap()
    };
    let events = vec![
        json!({"key": "one", "kind": "message", "payload": {
            "id": "u1", "role": "user", "text": "Do the fixture task", "source_kind": "user"
        }}),
        json!({"key": "two", "kind": "message", "payload": {
            "id": "a1", "role": "assistant", "text": "Prior answer",
            "content": [{"type": "reasoning", "text": "HIDDEN REASONING"}]
        }}),
        json!({"key": "three", "kind": "message", "payload": {
            "id": "p1", "role": "user", "text": "PRIVATE PEER", "source_kind": "agent-message"
        }}),
    ];
    ctx.runtimes
        .publish(&ctx, publication(source_runtime, "original", events))
        .unwrap();
    ctx.runtimes
        .publish(&ctx, publication(target_runtime, "existing", vec![]))
        .unwrap();
    let registry = s.hub.store.document("agents").unwrap();
    let profile = registry["value"]["profiles"]
        .as_array().unwrap().iter().find(|profile| profile["type"] == "codex").unwrap();
    let legacy_url = format!("{}/api/v1/messaging/workbench/handoff", s.url);
    let mut input = json!({
        "source_session_id": "original", "source_runtime": source_runtime,
        "profile_id": profile["id"], "target_runtime": target_runtime,
        "request_id": "fixture-request"
    });
    let url = if let Some(brief) = brief {
        let url = format!("{legacy_url}/skill");
        let missing_brief = client.post(&url).bearer_auth("admin-test").json(&input).send().await.unwrap();
        assert_eq!(missing_brief.status(), 400);
        for invalid in [json!(null), json!("  \n"), json!("长".repeat(4001))] {
            input["brief"] = invalid;
            let rejected = client.post(&url).bearer_auth("admin-test").json(&input).send().await.unwrap();
            assert_eq!(rejected.status(), 400);
        }
        input["brief"] = json!(brief);
        input["source_session_id"] = json!("not-in-owner-directory");
        input["source_cwd"] = json!(s._root.path());
        input["model"] = json!("fixture-model");
        input["reasoning_effort"] = json!("high");
        let legacy = client.post(&legacy_url).bearer_auth("admin-test").json(&input).send().await.unwrap();
        assert_eq!(legacy.status(), 400);
        url
    } else {
        legacy_url.clone()
    };
    assert_eq!(client.post(&url).json(&input).send().await.unwrap().status(), 401);
    let agent = register(&s, "handoff-agent").await;
    assert_eq!(
        client.post(&url).bearer_auth(&agent.owner_token).json(&input).send().await.unwrap().status(),
        403
    );
    let request = {
        let client = client.clone();
        let url = url.clone();
        let input = input.clone();
        tokio::spawn(async move {
            client.post(url).bearer_auth("admin-test").json(&input).send().await.unwrap()
        })
    };
    let boot = format!("{target_runtime}-boot");
    let mut operations = vec![];
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while operations.len() < 2 {
            let claimed = ctx.runtimes.claim(target_runtime, &boot).unwrap();
            for command in claimed["commands"].as_array().unwrap() {
                let kind = command["kind"].as_str().unwrap();
                operations.push(kind.to_string());
                let payload = &command["payload"];
                let value = if kind == "create_session" {
                    assert_eq!(payload["cwd"], json!(s._root.path()));
                    if brief.is_some() { assert_eq!(payload["model"], "fixture-model"); assert_eq!(payload["reasoning_effort"], "high"); }
                    assert!(payload["backend_key"].as_str().unwrap().starts_with(&format!("{target_runtime}:")));
                    let mapped = ctx.runtimes.publish(&ctx, publication(target_runtime, "target", vec![])).unwrap();
                    let id = mapped["sessions"][0]["id"].as_u64().unwrap();
                    json!({"id": id, "runtime_session_id": "target"})
                } else {
                    assert_eq!(kind, "input");
                    let text = payload["text"].as_str().unwrap();
                    if let Some(brief) = brief {
                        assert!(text.contains(brief));
                        assert!(!text.contains("Do the fixture task") && !text.contains("Prior answer"));
                    } else {
                        assert!(text.contains("Do the fixture task") && text.contains("Prior answer"));
                    }
                    assert!(!text.contains("PRIVATE PEER") && !text.contains("HIDDEN REASONING"));
                    json!({"accepted": true})
                };
                ctx.runtimes
                    .settle(target_runtime, &boot, command["id"].as_str().unwrap(), json!({"value": value}))
                    .unwrap();
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(operations, ["create_session", "input"]);

    let response = request.await.unwrap();
    assert!(response.status().is_success(), "{}", response.text().await.unwrap());
    let result: Value = response.json().await.unwrap();
    assert_eq!(result["sessionId"], "target");
    let edges = s.hub.store.document(super::session_tree::DOCUMENT).unwrap();
    let edge = &edges["value"]["links"]["target"];
    assert_eq!(edge["parent"], input["source_session_id"]);
    assert_eq!(edge["child_id"], result["id"]);
    assert_eq!(edge["kind"], "helper");
    let repeated: Value = client.post(&url).bearer_auth("admin-test").json(&input).send().await.unwrap().json().await.unwrap();
    assert_eq!(result, repeated);
    assert!(ctx.runtimes.claim(target_runtime, &boot).unwrap()["commands"].as_array().unwrap().is_empty());
    let mut conflict = input.clone();
    if brief.is_some() {
        let mut changed_model = input.clone();
        changed_model["model"] = json!("other-model");
        let retry = client.post(&url).bearer_auth("admin-test").json(&changed_model).send().await.unwrap();
        assert_eq!(retry.status(), 400);
        conflict["brief"] = json!("Another handoff brief");
    } else {
        conflict["source_session_id"] = json!("different");
    }
    assert_eq!(client.post(&url).bearer_auth("admin-test").json(&conflict).send().await.unwrap().status(), 400);
    if brief.is_some() {
        conflict.as_object_mut().unwrap().remove("brief");
        assert_eq!(client.post(&legacy_url).bearer_auth("admin-test").json(&conflict).send().await.unwrap().status(), 400);
    }

    let records = s.hub.store.document("agent-handoffs").unwrap();
    let record = &records["value"]["fixture-request"];
    assert!(record.get("task").is_none());
    assert_eq!(record["result"], result);
    if let Some(brief) = brief {
        assert_eq!(record["fingerprint"][4].as_str().unwrap().len(), 64);
        assert!(!record.to_string().contains(brief));
    } else {
        assert_eq!(record["fingerprint"].as_array().unwrap().len(), 4);
    }
}
#[test]
#[cfg(unix)]
fn backend_extension_commit_failure_restores_updated_and_pruned_links(){
    let root=tempfile::tempdir().unwrap();let old=root.path().join("old");let new=root.path().join("new");std::fs::create_dir(&old).unwrap();std::fs::create_dir(&new).unwrap();
    let one=root.path().join("one");let two=root.path().join("two");std::os::unix::fs::symlink(&old,&one).unwrap();std::os::unix::fs::symlink(&old,&two).unwrap();
    let previous=vec![json!({"path":one,"to":old}),json!({"path":two,"to":old})];let next=vec![json!({"path":one,"to":new})];
    assert!(super::extension_files::replace(&previous,&next,||anyhow::bail!("fixture commit failed")).is_err());
    assert_eq!(std::fs::read_link(one).unwrap(),old);assert_eq!(std::fs::read_link(two).unwrap(),old);
}

#[tokio::test]
async fn usage_history_requires_admin_and_valid_period_and_timezone() {
    let server = server("usage-admin", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/model-usage", server.url);
    assert_eq!(client.get(format!("{url}?period=today")).send().await.unwrap().status(), 401);
    let token = register(&server, "usage-session").await;
    assert_eq!(client.get(format!("{url}?period=today")).bearer_auth(token.owner_token).send().await.unwrap().status(), 403);
    for query in ["period=unknown", "period=today&timezone_offset_minutes=1440"] {
        assert_eq!(client.get(format!("{url}?{query}")).bearer_auth("admin-test").send().await.unwrap().status(), 400);
    }
    assert_eq!(client.post(format!("{url}?period=today")).bearer_auth("admin-test").send().await.unwrap().status(), 405);
    let endpoints = format!("{}/api/v1/messaging/workbench/catalog?view=endpoints", server.url);
    assert_eq!(client.get(&endpoints).send().await.unwrap().status(), 401);
    assert_eq!(client.get(&endpoints).bearer_auth(register(&server, "endpoints-session").await.owner_token).send().await.unwrap().status(), 403);
    let body: Value = client.get(&endpoints).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(body["endpoints"].is_array());
    assert!(body.get("tabs").is_none());
}

#[tokio::test]
async fn native_title_requires_admin_and_valid_native_identity() {
    let s = server("native-title", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/native-title", s.url);
    let input = json!({"backend_key":"unknown-backend","session_id":"thread","cwd":std::env::temp_dir().join("project"),"title":"Renamed"});
    assert_eq!(client.post(&url).json(&input).send().await.unwrap().status(), 401);
    let result: Value = client.post(&url).bearer_auth("admin-test").json(&input).send().await.unwrap().json().await.unwrap();
    assert_eq!(result["supported"], false);
    for invalid in [json!({"session_id":"../thread"}), json!({"cwd":"relative"}), json!({"title":"  "})] {
        let mut body = input.clone();
        for (key, value) in invalid.as_object().unwrap() { body[key] = value.clone(); }
        assert_eq!(client.post(&url).bearer_auth("admin-test").json(&body).send().await.unwrap().status(), 400);
    }
}

#[tokio::test]
async fn idle_hub_does_not_rerun_session_maintenance_or_archive_reconciliation() {
    use std::{sync::atomic::Ordering, time::Duration};

    let s = unstarted_server("idle-maintenance", vec![], Default::default()).await;
    // Workspace initialization writes a revision and legitimately wakes
    // maintenance. Seed it before the background workers subscribe.
    s.hub.store.save_document("workspaces", 0, json!({
        "version": 2,
        "tables": {"workspaces": {}},
        "global": {"initialized": true, "workspaceIds": [], "archivedSessionIds": [], "pinnedSessionIds": []}
    })).unwrap();
    s.hub.start();
    // Both workers have an initial pass. Start the idle measurement once
    // the archive revision and the startup lifecycle cursor are applied.
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let archive_ready = s.hub.archives.lock().revisions.is_some();
            let lifecycle_ready = s.hub.ext.store.state("lifecycle_workspace_cursor").unwrap().is_some();
            if archive_ready && lifecycle_ready {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("initial lifecycle maintenance and archive reconciliation");
    let initial_maintenance = s.hub.maintenance_calls.load(Ordering::Relaxed);
    let initial_reconcile = s.hub.archive_reconcile_calls.load(Ordering::Relaxed);
    // Keep Tokio from advancing automatically to the long maintenance
    // backstop when the fixture has no runnable tasks between steps.
    let (release_clock, hold_clock) = std::sync::mpsc::channel::<()>();
    let clock = tokio::task::spawn_blocking(move || hold_clock.recv());
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    for _ in 0..40 {
        tokio::time::advance(Duration::from_millis(250)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(started.elapsed(), Duration::from_secs(10));
    tokio::time::resume();
    drop(release_clock);
    clock.await.unwrap().unwrap_err();
    // Let any queued blocking work finish before reading the counters.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(s.hub.maintenance_calls.load(Ordering::Relaxed) - initial_maintenance, 0);
    assert_eq!(s.hub.archive_reconcile_calls.load(Ordering::Relaxed) - initial_reconcile, 0);
}

#[tokio::test]
async fn event_wait_is_held_open_until_a_message_arrives() {
    let s = server("local", vec![]).await;
    let alice = register(&s, "alice").await;
    let bob = register(&s, "bob").await;
    let client = reqwest::Client::new();
    let started = std::time::Instant::now();
    let empty: Value = client.get(format!("{}/api/v1/messaging/events?after=0&wait=1", s.url)).bearer_auth(&bob.owner_token).send().await.unwrap().json().await.unwrap();
    assert!(empty["events"].as_array().unwrap().is_empty());
    assert!(started.elapsed() >= std::time::Duration::from_millis(900), "an empty wait is held for its duration");
    let started = std::time::Instant::now();
    let empty: Value = client.get(format!("{}/api/v1/messaging/events?after=0&wait=30&wait_ms=250", s.url))
        .bearer_auth(&bob.owner_token).timeout(std::time::Duration::from_secs(5))
        .send().await.unwrap().json().await.unwrap();
    assert!(empty["events"].as_array().unwrap().is_empty());
    assert!(started.elapsed() >= std::time::Duration::from_millis(250));
    let waiting = {
        let (url, token) = (format!("{}/api/v1/messaging/events?after=0&wait_ms=20000", s.url), bob.owner_token.clone());
        tokio::spawn(async move { reqwest::Client::new().get(url).bearer_auth(token).send().await.unwrap().json::<Value>().await.unwrap() })
    };
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let sent_at = std::time::Instant::now();
    send(&s, &alice.owner_token, &request("local", "bob", "wake")).await.error_for_status().unwrap();
    let woke = tokio::time::timeout(std::time::Duration::from_secs(5), waiting).await.expect("woken by the commit").unwrap();
    assert!(!woke["events"].as_array().unwrap().is_empty());
    assert!(sent_at.elapsed() < std::time::Duration::from_secs(2), "the waiter wakes on the commit, not a poll");
}

#[tokio::test]
async fn queued_delivery_survives_storage_and_never_reaches_an_unaware_receiver() {
    let s = server("local", vec![]).await;
    register(&s, "alice").await;
    register(&s, "bob").await;
    let mut req = request("local", "bob", "queue-only");
    req.interrupt = false;
    let m = s.hub.send("alice", req.clone()).unwrap();
    assert!(!s.hub.store.get(&m.id).unwrap().unwrap().interrupt);
    req.interrupt = true;
    assert!(s.hub.send("alice", req.clone()).is_err());
    assert!(s.hub.claim_for_runtime("bob", false).unwrap().is_empty());
    assert_eq!(s.hub.store.get(&m.id).unwrap().unwrap().status, Status::Rejected);
    req.interrupt = false;
    req.idempotency_key = "new-send".into();
    s.hub.send("alice", req).unwrap();
    assert!(!s.hub.claim_for_runtime("bob", true).unwrap()[0].interrupt);
}

#[tokio::test]
async fn session_message_images_are_persisted_and_scoped_to_the_receiving_peer() {
    let sender = server("image-sender", vec![peer("image-receiver", None)]).await;
    sender.hub.store.register(RegisterRequest {
        session_id: "source".into(), title: "Source".into(), runtime: "dsh".into(), owner_token: None,
    }).unwrap();
    let file = sender._root.path().join("screenshot.gif");
    std::fs::write(&file, b"GIF89a test image").unwrap();
    let images = ext::session_tools::register_send_images(&sender.hub, "source", json!([file, file])).await
        .map_err(|error| error.1).unwrap();
    assert_eq!(images.len(), 1);
    let message = sender.hub.send_with_images("source", request("image-receiver", "target", "gif"), images, false, false).unwrap();
    let stored = sender.hub.store.get(&message.id).unwrap().unwrap();
    assert_eq!(stored.images, message.images);
    assert!(native_message_body(&stored).contains("[Kode image attachments:"));
    let id = stored.images[0]["id"].as_str().unwrap();
    assert!(sender.hub.serve_peer_image("other-node", &stored.id, id.into(), 0).await.is_err());
    let chunk = sender.hub.serve_peer_image("image-receiver", &stored.id, id.into(), 0).await.unwrap();
    assert_eq!(chunk["mime"], "image/gif");
    assert_eq!(chunk["complete"], true);
}

#[tokio::test]
async fn session_cursor_ledger_is_monotonic_and_bounds_safe_compaction() {
    let s = server("cursor-node", vec![]).await;
    let alice = register(&s, "alice").await;
    let bob = register(&s, "bob").await;
    let client = reqwest::Client::new();

    // Send and settle one message, plus leave a second message non-terminal.
    let m1 = send(&s, &alice.owner_token, &request("cursor-node", "bob", "first"))
        .await
        .error_for_status()
        .unwrap()
        .json::<Message>()
        .await
        .unwrap();
    assert_eq!(s.hub.claim("bob").unwrap().len(), 1);
    s.hub
        .settle("bob", &m1.id, Status::Accepted, Some("done".into()))
        .unwrap();
    let _m2 = send(&s, &alice.owner_token, &request("cursor-node", "bob", "second"))
        .await
        .error_for_status()
        .unwrap()
        .json::<Message>()
        .await
        .unwrap();

    // Foreign session token cannot read or advance bob's cursor.
    let forbidden = client
        .get(format!("{}/api/v1/messaging/sessions/bob/cursor", s.url))
        .bearer_auth(&alice.owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), reqwest::StatusCode::FORBIDDEN);

    let initial: kode_protocol::CursorState = client
        .get(format!("{}/api/v1/messaging/sessions/bob/cursor", s.url))
        .bearer_auth(&bob.owner_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(initial.news >= 4);
    assert_eq!(initial.seen, 0);
    assert_eq!(initial.noted, 0);
    assert_eq!(initial.unread, initial.news);
    assert_eq!(initial.retention_floor, 0);

    // Compaction refuses to delete anything while cursors are at 0.
    assert_eq!(s.hub.store.compact_events(100).unwrap(), 0);

    // Advance bob's seen=3, noted=2; regression attempt (seen=1) must not go backwards.
    let updated: kode_protocol::CursorState = client
        .post(format!("{}/api/v1/messaging/sessions/bob/cursor", s.url))
        .bearer_auth(&bob.owner_token)
        .json(&json!({"seen": 3, "noted": 2}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated.seen, 3);
    assert_eq!(updated.noted, 2);
    assert_eq!(updated.retention_floor, 2);

    let no_regress: kode_protocol::CursorState = client
        .post(format!("{}/api/v1/messaging/sessions/bob/cursor", s.url))
        .bearer_auth(&bob.owner_token)
        .json(&json!({"seen": 1}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(no_regress.seen, 3);
    assert_eq!(no_regress.noted, 2);

    // Advance bob's noted past m1's terminal event (seq 3). Only terminal events <= floor are compacted.
    let settled_cursor: kode_protocol::CursorState = client
        .post(format!("{}/api/v1/messaging/sessions/bob/cursor", s.url))
        .bearer_auth(&bob.owner_token)
        .json(&json!({"seen": 3, "noted": 3}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settled_cursor.retention_floor, 3);
    // Session tokens cannot invoke admin compaction.
    assert_eq!(
        client
            .post(format!("{}/api/v1/messaging/protocol/compact", s.url))
            .bearer_auth(&bob.owner_token)
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let retention: Value = client
        .get(format!("{}/api/v1/messaging/protocol/retention", s.url))
        .bearer_auth("admin-test")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retention["retention_floor"], 3);
    let compacted: Value = client
        .post(format!("{}/api/v1/messaging/protocol/compact", s.url))
        .bearer_auth("admin-test")
        .json(&json!({"limit": 100}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        compacted["compacted"], 1,
        "only the terminal event at or below floor=3 is compacted"
    );
}

#[tokio::test]
async fn protocol_schema_and_node_metadata_are_discoverable() {
    let s = server("schema-node", vec![]).await;
    let alice = register(&s, "alice").await;
    let client = reqwest::Client::new();

    let node: Value = client
        .get(format!("{}/api/v1/messaging/node", s.url))
        .bearer_auth(&alice.owner_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(node["protocol_version"], 1);
    assert_eq!(node["protocol_generation"], kode_protocol::PROTOCOL_GENERATION);
    assert_eq!(node["protocol"], kode_protocol::PROTOCOL_NAME);
    assert_eq!(node["server_kind"], "rust-bridge");
    assert_eq!(node["node_id"], "schema-node");
    assert!(node["event_cursor"].is_u64());
    assert!(node["features"]
        .as_array()
        .unwrap()
        .contains(&json!(kode_protocol::FEATURE_SEQ_HISTORY)));
    assert!(node["capabilities"].is_array());
    assert_eq!(node["stream_heartbeat"], true);
    assert_eq!(node["stream_missed"], true);
    assert_eq!(node["cursor_ledger"], true);
    assert!(node["event_cursor"].is_u64());

    let schema: Value = client
        .get(format!("{}/api/v1/messaging/protocol/schema", s.url))
        .bearer_auth(&alice.owner_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let released: Value = serde_json::from_str(kode_protocol::schema::RELEASED_SCHEMA_JSON).unwrap();
    assert!(kode_protocol::schema::check_backwards_compatible(&released, &schema).is_ok());

    let events: Value = client
        .get(format!("{}/api/v1/messaging/events?after=0", s.url))
        .bearer_auth(&alice.owner_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(events["latest_seq"].is_u64());
}

#[tokio::test]
async fn bridge_ws_emits_stream_missed_when_bus_lags() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "ws-test-token".into());
    let router = crate::build_router(ctx.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("Authorization", "Bearer ws-test-token".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();

    let hello_raw = ws.next().await.unwrap().unwrap().into_text().unwrap();
    let hello: Value = serde_json::from_str(&hello_raw).unwrap();
    assert_eq!(hello["type"], "connection.hello");
    assert_eq!(hello["payload"]["protocol_generation"], kode_protocol::PROTOCOL_GENERATION);
    assert_eq!(hello["payload"]["protocol"], kode_protocol::PROTOCOL_NAME);
    assert_eq!(hello["payload"]["protocol_version"], 1);
    assert_eq!(hello["payload"]["server_kind"], "rust-bridge");
    assert!(hello["payload"]["event_cursor"].is_u64());
    assert_eq!(hello["payload"]["event_seq"], hello["payload"]["event_cursor"]);
    assert!(hello["payload"]["features"]
        .as_array()
        .unwrap()
        .contains(&json!(kode_protocol::FEATURE_SEQ_HISTORY)));
    let features = hello["payload"]["protocol_features"].as_array().unwrap();
    assert!(features.iter().any(|v| v == kode_protocol::FEATURE_STREAM_HEARTBEAT));
    assert!(features.iter().any(|v| v == kode_protocol::FEATURE_STREAM_MISSED));

    // Overflow the 256-slot BridgeBus broadcast ring before the WS client drains.
    for i in 0..400u64 {
        ctx.bus.emit(crate::EventEnvelope::new(
            1,
            "message",
            json!({"text": format!("msg-{i}")}),
        ));
    }

    let mut missed_frame = None;
    for _ in 0..500 {
        let raw = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let frame: Value = serde_json::from_str(&raw).unwrap();
        if frame["type"] == kode_protocol::STREAM_MISSED_EVENT {
            missed_frame = Some(frame);
            break;
        }
    }
    let missed = missed_frame.expect("lagged bridge WS client must receive stream.missed");
    assert!(missed["payload"]["missed_count"].as_u64().unwrap() > 0);
    assert!(missed["payload"]["snapshot_seq"].as_u64().unwrap() >= 400);
    assert!(
        missed["payload"]["snapshot"]["sessions"].is_array(),
        "stream.missed must carry a real session snapshot"
    );
    task.abort();
}

#[tokio::test]
async fn runtime_history_subscription_wakes_for_the_selected_session_and_returns_only_new_events() {
    let s = server("runtime-history-subscription", vec![]).await;
    let publish = |id: &str, key: &str| {
        let publication = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"test","sessions":[{"session_id":id,"dto":{"status":"idle"},"events":[{"key":key,"kind":"message","payload":{"text":key}}]}]
        })).unwrap();
        s._ctx.runtimes.publish(&s._ctx, publication).unwrap()
    };
    let id = publish("selected", "first")["sessions"][0]["id"].as_u64().unwrap();
    let cursor = s._ctx.runtimes.history(id, 0, 10).unwrap()[0].ts + 1;
    let url = format!("{}/api/v1/messaging/runtime/history?id={id}&from={cursor}&wait_ms=2000", s.url);
    let read = tokio::spawn(async move {
        reqwest::Client::new().get(url).bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap()
    });
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    publish("other", "unrelated");
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    assert!(!read.is_finished());
    publish("selected", "second");
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), read).await.unwrap().unwrap();
    assert_eq!(result["events"].as_array().unwrap().len(), 1);
    assert_eq!(result["events"][0]["payload"]["text"], "second");
}

#[tokio::test]
async fn session_send_defaults_to_queue_for_peers_and_interrupts_for_children() {
    let s = server("relations", vec![]).await;
    for id in ["parent", "child", "peer"] {
        s.hub.store.register(RegisterRequest {
            session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
    }
    s.hub.store.save_document("session-tree", 0, json!({
        "version":1, "links":{"child":{"parent":"parent","kind":"helper","created":1}}
    })).unwrap();
    let omitted = |target, key| {
        let mut body = json!(request("relations", target, key));
        body.as_object_mut().unwrap().remove("interrupt");
        body
    };
    let post = |from: &str, mut request: Value| {
        request["source"] = json!(from);
        reqwest::Client::new().post(format!("{}/api/v1/messaging/messages", s.url))
            .bearer_auth("admin-test").json(&request).send()
    };
    let assignment: Message = post("parent", omitted("child", "assign"))
        .await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(assignment.relation.as_deref(), Some("child_assignment"));
    assert!(assignment.interrupt);
    let mut reply = omitted("parent", "report");
    reply["in_reply_to"] = json!(assignment.id);
    let report: Message = post("child", reply).await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(report.relation.as_deref(), Some("child_report"));
    assert!(report.interrupt);

    let peer: Message = post("parent", omitted("peer", "peer-request"))
        .await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(peer.relation.as_deref(), Some("peer_request"));
    assert!(!peer.interrupt);
    let mut reply = omitted("parent", "peer-reply");
    reply["in_reply_to"] = json!(peer.id);
    let queued: Message = post("peer", reply.clone()).await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(queued.relation.as_deref(), Some("peer_reply"));
    assert!(!queued.interrupt);
    reply["idempotency_key"] = json!("peer-explicit");
    reply["interrupt"] = json!(true);
    let explicit: Message = post("peer", reply).await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(explicit.interrupt);
}

/// The `kode_sessions_send` HTTP path turns a "状态：完成" reply into a done
/// state row, then runs the existing release/cascade chain.
#[tokio::test]
async fn completion_reply_over_http_marks_the_child_done() {
    let s = server("completion-http", vec![]).await;
    for id in ["parent", "child"] {
        s.hub.store.register(RegisterRequest {
            session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
    }
    let tree = s.hub.store.document("session-tree").unwrap();
    s.hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(), json!({
        "version": 1,
        "links": {"child": {"parent": "parent", "kind": "helper", "title": "调研", "created": 1}}
    })).unwrap();
    let assignment = s.hub.send("parent", request("completion-http", "child", "assign-1")).unwrap();
    let mut reply = request("completion-http", "parent", "reply-1");
    reply.source = Some("child".into());
    reply.in_reply_to = Some(assignment.id.clone());
    reply.content = "状态：完成\n结论：已合入".into();
    let response = send(&s, "admin-test", &reply).await;
    assert!(response.status().is_success(), "{:?}", response.text().await.unwrap_or_default());
    assert_eq!(s.hub.store.document("session-lifecycle").unwrap()["value"]["sessions"]["child"]["state"], "done");
}

#[tokio::test]
async fn session_lifecycle_wakes_on_workspace_archive_commit() {
    let s = server("archive-subscription", vec![]).await;
    let hub = &s.hub;
    let workspace = super::workspaces::ensure(hub).unwrap();
    let revision = workspace["revision"].as_u64().unwrap();
    let mut wake = hub.store.lifecycle_wake.subscribe();

    // Wait for the startup pass so the assertions exercise the subscription.
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while hub.ext.store.state("lifecycle_workspace_cursor").unwrap().is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.unwrap();

    hub.store.save_document("session-tree", 0, json!({
        "version": 1,
        "links": {"child": {"parent": "parent", "kind": "helper"}}
    })).unwrap();
    let mut value = workspace["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["parent"]);
    super::session_lifecycle::save_workspace_archive(hub, revision, value).unwrap();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let stored = hub.store.document("session-lifecycle").unwrap();
            if stored["value"]["sessions"]["child"]["state"] == "done" {
                assert_eq!(stored["value"]["sessions"]["parent"]["state"], "archived");
                break;
            }
            wake.changed().await.unwrap();
        }
    }).await.expect("workspace revision wakes the lifecycle worker");
}

/// dsh's archive-session writes the workspaces document directly; its hook
/// must mark the archived parent's children done.
#[tokio::test]
async fn archiving_a_parent_through_the_workbench_document_marks_children_done() {
    let s = server("archive-parent-http", vec![]).await;
    let tree = s.hub.store.document("session-tree").unwrap();
    s.hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(), json!({
        "version": 1,
        "links": {"child": {"parent": "parent", "kind": "helper", "title": "调研", "created": 1}}
    })).unwrap();
    let spaces = super::workspaces::ensure(&s.hub).unwrap();
    let mut value = spaces["value"].clone();
    value["global"]["archivedSessionIds"] = json!(["parent"]);
    let response: Value = reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/documents/workspaces", s.url))
        .bearer_auth("admin-test")
        .json(&json!({"expected_revision": spaces["revision"], "value": value}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(response.is_object(), "{response}");
    assert_eq!(s.hub.store.document("session-lifecycle").unwrap()["value"]["sessions"]["child"]["state"], "done");

    // A subsequent pin-only save must not rerun the archive cascade.
    let tree = s.hub.store.document("session-tree").unwrap();
    s.hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(), json!({
        "version": 1, "links": {"later": {"parent":"parent","kind":"helper","title":"other","created":2}}
    })).unwrap();
    let spaces = super::workspaces::ensure(&s.hub).unwrap();
    let mut value = spaces["value"].clone();
    value["global"]["pinnedSessionIds"] = json!(["later"]);
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/documents/workspaces", s.url))
        .bearer_auth("admin-test")
        .json(&json!({"expected_revision": spaces["revision"], "value": value}))
        .send().await.unwrap().error_for_status().unwrap();
    assert!(s.hub.store.document("session-lifecycle").unwrap()["value"]["sessions"]["later"].is_null());
}

#[tokio::test]
async fn memory_verification_is_owner_only_and_reflected_in_the_browser() {
    let server = server("verify-memory", vec![]).await;
    let root = server._root.path().join("test-vault");
    let mut store = kode_memory::MemoryStore::open(&root).unwrap();
    let id = store.write_for_test("owner", None, kode_memory::Scope::Shared,
        "Check the workspace configuration", vec![], None).unwrap();
    *server.hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
        store: tokio::sync::Mutex::new(store),
        budget: tokio::sync::Mutex::new(kode_memory::BudgetStore::open(&root).unwrap()),
        root,
    }));
    let agent = register(&server, "review-agent").await;
    let client = reqwest::Client::new();
    let facts = format!("{}/api/v1/messaging/memory/facts", server.url);
    let verify = format!("{facts}/{id}/verify");
    let denied = client.post(&verify).bearer_auth(&agent.owner_token).send().await.unwrap();
    assert_eq!(denied.status(), 403);
    let response = client.post(&verify).bearer_auth("admin-test").send().await.unwrap();
    assert!(response.status().is_success());
    let data: Value = client.get(&facts).bearer_auth("admin-test").send().await.unwrap().json().await.unwrap();
    assert!(data["facts"][0]["health"]["last_verified_at"].is_string());
    assert_eq!(data["facts"][0]["health"]["useful_count"], 0);
}

#[tokio::test]
async fn memory_git_routes_configure_and_sync_the_owner_vault() {
    let server = server("git-memory", vec![]).await;
    let root = server._root.path().join("git-memory-vault");
    *server.hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
        store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
        budget: tokio::sync::Mutex::new(kode_memory::BudgetStore::open(&root).unwrap()),
        root: root.clone(),
    }));
    let remote = server._root.path().join("remote.git");
    assert!(std::process::Command::new("git")
        .args(["init", "--bare", "-b", "memories"])
        .arg(&remote)
        .output()
        .unwrap()
        .status
        .success());

    let agent = register(&server, "git-agent").await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/memory/git", server.url);
    let sync_url = format!("{url}/sync");
    assert_eq!(
        client.get(&url).bearer_auth(&agent.owner_token).send().await.unwrap().status(),
        403
    );
    assert_eq!(
        client.post(&sync_url).bearer_auth(&agent.owner_token).json(&json!({}))
            .send().await.unwrap().status(),
        403
    );
    let config = json!({
        "remote": remote,
        "branch": "memories",
        "auto_sync": false,
        "auto_push": false,
        "sync_pending": false
    });
    let saved: Value = client.post(&url).bearer_auth("admin-test").json(&config)
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(saved["branch"], "memories");
    assert_eq!(saved["remote"], config["remote"]);
    assert_eq!(saved["initialized"], true);

    let pull: Value = client.post(&sync_url).bearer_auth("admin-test")
        .json(&json!({"pull_only":true})).send().await.unwrap().error_for_status().unwrap()
        .json().await.unwrap();
    assert_eq!(pull["pushed"], false);
    let sync: Value = client.post(&sync_url).bearer_auth("admin-test")
        .json(&json!({})).send().await.unwrap().error_for_status().unwrap()
        .json().await.unwrap();
    assert_eq!(sync["pushed"], true);
    let status: Value = client.get(&url).bearer_auth("admin-test")
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(status["auto_sync"], false);
    assert_eq!(status["auto_push"], false);
    assert_eq!(status["last_success"]["report"]["pushed"], true);
}

#[tokio::test]
async fn runtime_sessions_live_only_composes_with_runtime_and_presence_queries() {
    let s = server("live-query", vec![]).await;
    let publication = serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"test","sessions":[
            {"session_id":"still-here","dto":{"status":"idle"}},
            {"session_id":"closed","dto":{"status":"exited"}}
        ]
    })).unwrap();
    s._ctx.runtimes.publish(&s._ctx, publication).unwrap();
    let client = reqwest::Client::new();
    for (query, count) in [("", 2), ("live_only=1", 1), ("live_only=true&runtime=dsh", 1),
        ("live_only=1&runtime=gui", 0), ("live_only=1&runtimes_only=1", 0)] {
        let result: Value = client.get(format!("{}/api/v1/messaging/runtime/sessions?{query}", s.url))
            .bearer_auth("admin-test").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(result["sessions"].as_array().unwrap().len(), count, "{query}");
        if count == 1 { assert_eq!(result["sessions"][0]["status"], "idle"); }
    }
}

#[tokio::test]
async fn directory_events_follow_commits_from_another_sqlite_connection() {
    let server = server("directory-events", vec![]).await;
    let client = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/directory-events", server.url);
    let session = register(&server, "agent").await;
    let denied = client.get(&url).bearer_auth(session.owner_token).send().await.unwrap();
    assert_eq!(denied.status(), reqwest::StatusCode::FORBIDDEN);
    let mut feed = client.get(&url).bearer_auth("admin-test").send().await.unwrap();
    assert!(feed.status().is_success());
    async fn next(feed: &mut reqwest::Response, revision: u64, kind: &str) {
        let expected = format!("id: {kind}\ndata: {revision}\n");
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let mut received = Vec::new();
            while !String::from_utf8_lossy(&received).contains(&expected) {
                received.extend(feed.chunk().await.unwrap().expect("directory event stream ended"));
            }
        }).await.unwrap_or_else(|_| panic!("directory revision {revision} did not arrive"));
    }
    next(&mut feed, 1, "directory").await;

    let writer = rusqlite::Connection::open(&server.hub.config.database).unwrap();
    assert_eq!(writer.execute("UPDATE sessions SET info = json_set(info, '$.title', 'Named') WHERE id = 'agent'", []).unwrap(), 1);
    next(&mut feed, 2, "directory").await;

    let publication = serde_json::from_value(json!({
        "runtime": "dsh", "boot_id": "test",
        "sessions": [{"session_id": "new", "dto": {"status": "idle", "cwd": "/project"}}]
    })).unwrap();
    server._ctx.runtimes.publish(&server._ctx, publication).unwrap();
    next(&mut feed, 3, "runtime").await;
}
