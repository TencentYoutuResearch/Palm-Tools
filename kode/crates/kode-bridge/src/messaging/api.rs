//! Administration uses the existing bridge bearer. Agent credentials are session-scoped.
use super::{model::*, Hub};
use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

/// Owner-only memory routes added with tiered admission: the audit trail of
/// automatic admission, its way back, per-project experience and the check
/// against a backend's own memory index.
#[path = "api_memory_audit.rs"]
mod memory_audit;

pub(super) struct Error(pub(super) StatusCode, pub(super) String);
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for Error {
    fn from(e: anyhow::Error) -> Self {
        tracing::debug!(error=%e,"messaging request rejected");
        let code = if e.is::<super::bots::RevisionConflict>() {
            StatusCode::CONFLICT
        } else {
            StatusCode::BAD_REQUEST
        };
        Self(code, e.to_string())
    }
}
type Result<T> = std::result::Result<T, Error>;
#[derive(Clone)]
pub(super) enum Principal {
    Admin,
    Session(String),
}
pub(super) fn auth(hub: &Hub, headers: &HeaderMap) -> Result<Principal> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| Error(StatusCode::UNAUTHORIZED, "unauthorized".into()))?;
    if hub
        .ctx
        .upgrade()
        .is_some_and(|ctx| ctx.is_admin_token(token))
    {
        return Ok(Principal::Admin);
    }
    hub.store
        .principal(token)?
        .map(Principal::Session)
        .ok_or_else(|| Error(StatusCode::UNAUTHORIZED, "unauthorized".into()))
}
pub(super) fn admin(hub: &Hub, h: &HeaderMap) -> Result<()> {
    match auth(hub, h)? {
        Principal::Admin => Ok(()),
        _ => Err(Error(
            StatusCode::FORBIDDEN,
            "administrator required".into(),
        )),
    }
}
fn owner(hub: &Hub, h: &HeaderMap, id: &str) -> Result<()> {
    match auth(hub, h)? {
        Principal::Admin => Ok(()),
        Principal::Session(s) if s == id => Ok(()),
        _ => Err(Error(StatusCode::FORBIDDEN, "foreign session".into())),
    }
}
pub(super) fn router(hub: Arc<Hub>) -> Router {
    Router::new()
        .route("/api/v1/messaging/messages/:id/delivery", get(delivery).post(observe_delivery))
        .route("/api/v1/messaging/sessions/:id/deliveries", get(pending_deliveries))
        .route("/api/v1/messaging/messages/:id/cancellation", get(cancellation).post(request_cancellation))
        .route("/api/v1/messaging/messages/:id/cancellation/result", post(report_cancellation))
        .route("/api/v1/messaging/sessions/:id/cancellations", get(pending_cancellations))

        .route("/api/v1/messaging/workbench/agent-versions", post(agent_versions))
        .route("/api/v1/messaging/workbench/agent-hub", get(agent_hub).post(change_agent_hub))
        .route("/api/v1/messaging/workbench/handoff", post(handoff))
        .route("/api/v1/messaging/workbench/handoff/history", post(handoff_history))
        .route("/api/v1/messaging/workbench/handoff/pending", get(handoff_pending))
        .route("/api/v1/messaging/workbench/handoff/retry", post(handoff_retry))
        .route("/api/v1/messaging/workbench/handoff/skill", post(handoff_skill))
        .route("/api/v1/messaging/model-usage", get(model_usage))
        .route("/api/v1/messaging/model-quota", get(model_quota))
        .route("/api/v1/messaging/integrations", get(integration_status).post(integration_configure))
        .route("/api/v1/messaging/session-lifecycle", get(session_lifecycle_status).post(session_lifecycle_change))
        .route("/api/v1/messaging/session-lifecycle/tree", get(session_lifecycle_tree))
        .route("/api/v1/messaging/worktrees", get(worktrees_scan))
        .route("/api/v1/messaging/worktrees/create", post(worktrees_create))
        .route("/api/v1/messaging/worktrees/set", post(worktrees_set))
        .route("/api/v1/messaging/worktrees/adopt", post(worktrees_adopt))
        .route("/api/v1/messaging/worktrees/policy", post(worktrees_policy))
        .route("/api/v1/messaging/worktrees/sync-primary", post(worktrees_sync_primary))
        .route("/api/v1/messaging/worktrees/cleanup", post(worktrees_cleanup))
        .route("/api/v1/messaging/worktrees/migrate-workspaces", post(worktrees_migrate_workspaces))
        .route("/api/v1/messaging/memory/auto-digest", get(digest_config).post(save_digest))
        .route("/api/v1/messaging/memory/locale", post(save_memory_locale))
        .route("/api/v1/messaging/memory/auto-digest/run", post(run_digest))
        .route("/api/v1/messaging/memory/git", get(memory_git_status).post(memory_git_configure))
        .route("/api/v1/messaging/memory/git/sync", post(memory_git_sync))
        .route("/api/v1/messaging/memory/tool", post(memory_tool))
        .route("/api/v1/messaging/memory/pending", get(memory_pending_list))
        .route("/api/v1/messaging/memory/pending/:id/review", post(memory_pending_review))
        .route("/api/v1/messaging/memory/facts", get(memory_facts_list))
        .route("/api/v1/messaging/memory/auto-committed", get(memory_audit::auto_committed))
        .route("/api/v1/messaging/memory/experiences", get(memory_audit::experiences))
        .route("/api/v1/messaging/memory/parity", post(memory_audit::parity))
        .route("/api/v1/messaging/memory/facts/:id/revert", post(memory_audit::revert))
        .route("/api/v1/messaging/memory/facts/:id/verify", post(memory_fact_verify))
        .route("/api/v1/messaging/memory/facts/:id/deprecate", post(memory_fact_deprecate))
        .route("/api/v1/messaging/cloud/status", get(cloud_status))
        .route("/api/v1/messaging/cloud/status/ws", get(cloud_status_ws))
        .route("/api/v1/messaging/cloud/pair", post(cloud_pair))
        .route("/api/v1/messaging/cloud/activate", post(cloud_activate))
        .route("/api/v1/messaging/cloud/remove_worker", post(cloud_remove_worker))
        .route("/api/v1/messaging/cloud/backend", post(cloud_backend))
        .route("/api/v1/messaging/cloud/account/code", post(cloud_account_code))
        .route("/api/v1/messaging/cloud/account/sign_in", post(cloud_account_sign_in))
        .route("/api/v1/messaging/cloud/account/sign_out", post(cloud_account_sign_out))
        .route("/api/v1/messaging/cloud/account/methods", post(cloud_account_methods))
        .route("/api/v1/messaging/cloud/account/default_relay", get(cloud_account_default_relay).post(cloud_account_default_relay))
        .route("/api/v1/messaging/cloud/account/linked", post(cloud_account_linked))
        .route("/api/v1/messaging/cloud/account/palmx/start", post(cloud_palmx_start))
        .route("/api/v1/messaging/cloud/account/palmx/poll", post(cloud_palmx_poll))
        .route("/api/v1/messaging/cloud/account/palmx/cancel", post(cloud_palmx_cancel))
        .route("/api/v1/messaging/cloud/account/palmx/unbind", post(cloud_palmx_unbind))
        .route("/api/v1/messaging/cloud/account/profile", post(cloud_account_profile))
        .route("/api/v1/messaging/cloud/account/name", post(cloud_account_name))
        .route("/api/v1/messaging/cloud/account/devices", post(cloud_account_devices))
        .route("/api/v1/messaging/cloud/account/palm/sign_in", post(cloud_palm_sign_in))
        .route("/api/v1/messaging/cloud/account/palm/start", post(cloud_palm_start))
        .route("/api/v1/messaging/cloud/account/palm/poll", post(cloud_palm_poll))
        .route("/api/v1/messaging/cloud/account/palm/cancel", post(cloud_palm_cancel))
        .route("/api/v1/messaging/runtime/publish", post(runtime_publish).layer(axum::extract::DefaultBodyLimit::max(8*1024*1024)))
        .route("/api/v1/messaging/runtime/claim", post(runtime_claim))
        .route("/api/v1/messaging/runtime/release", post(runtime_release))
        .route("/api/v1/messaging/runtime/settle", post(runtime_settle))
        .route("/api/v1/messaging/runtime/resume-failed", post(runtime_resume_failed))
        .route("/api/v1/messaging/runtime/recovery-check", post(runtime_recovery_check))
        .route("/api/v1/messaging/runtime/command", post(runtime_command))
        .route("/api/v1/messaging/runtime/request", post(runtime_request))
        .route("/api/v1/messaging/runtime/sessions", get(runtime_sessions))
        .route("/api/v1/messaging/runtime/history", get(runtime_history))
        .route("/api/v1/messaging/node", get(node))
        .route("/api/v1/messaging/protocol/schema", get(protocol_schema))
        .route("/api/v1/messaging/protocol/retention", get(protocol_retention))
        .route("/api/v1/messaging/protocol/compact", post(protocol_compact))
        .route("/api/v1/messaging/workbench/peers", get(workbench_peers).post(add_peer))
        .route("/api/v1/messaging/workbench/peers/remove", post(remove_peer))
        .route("/api/v1/messaging/workbench/catalog", get(workbench_catalog))
        .route("/api/v1/messaging/workbench/agent-authority", get(agent_authority).post(set_agent_authority))
        .route("/api/v1/messaging/workbench/agent-bindings", get(agent_bindings).post(save_agent_bindings).layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024)))
        .route("/api/v1/messaging/workbench/agents", get(agent_catalog).post(change_agent))
        .route(kode_relay_protocol::BOT_ROSTER_PATH, get(bot_roster).post(change_bots))
        .route("/api/v1/messaging/workbench/bots/owner", get(bot_session_owner))
        .route("/api/v1/messaging/workbench/directory-events", get(super::directory_feed::feed))
        .route("/api/v1/messaging/workbench/sessions", get(workbench_sessions))
        .route("/api/v1/messaging/workbench/workspaces", get(workspaces).post(change_workspace))
        .route("/api/v1/messaging/workbench/workspaces/hosts", get(workspace_hosts))
        .route("/api/v1/messaging/workbench/transcript", post(workbench_transcript))
        .route("/api/v1/messaging/workbench/transcripts/check", post(workbench_transcripts_check))
        .route("/api/v1/messaging/workbench/native-title", post(workbench_native_title))
        // Session indexes and Agent bindings grow with persisted conversations.
        .route("/api/v1/messaging/workbench/documents/:key", get(workbench_document).post(save_workbench_document).layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024)))
        .route("/api/v1/messaging/self", get(own_session))
        .route("/api/v1/messaging/native/resolve", post(resolve_native))
        .route(
            "/api/v1/messaging/native/:id/credential",
            post(native_credential),
        )
        .route("/api/v1/messaging/sessions", get(directory).post(register))
        .route("/api/v1/messaging/sessions/:id/heartbeat", post(heartbeat))
        .route("/api/v1/messaging/sessions/:id/title", post(update_title))
        .route("/api/v1/messaging/sessions/:id/offline", post(offline))
        .route("/api/v1/messaging/sessions/:id/claim", post(claim))
        .route("/api/v1/messaging/session-archive", post(super::session_archive::archive))
        .route("/api/v1/messaging/session-cleanup", get(super::session_archive::candidates).post(super::session_archive::cleanup))
        .route("/api/v1/messaging/sessions/:id/pending", get(pending))
        .route(
            "/api/v1/messaging/sessions/:id/cursor",
            get(session_cursor).post(advance_session_cursor),
        )
        .route("/api/v1/messaging/messages", post(send))
        .route("/api/v1/messaging/messages/:id", get(message).post(settle))
        .route("/api/v1/messaging/messages/:id/progress", get(progress))
        .route("/api/v1/messaging/events", get(events))
        .route("/api/v1/messaging/link", get(super::link::upgrade))
        .layer(axum::extract::DefaultBodyLimit::max(128 * 1024))
        .with_state(hub)
}
async fn node(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    auth(&hub, &h)?;
    let (executable, built_at) = server_binary();
    let event_cursor = hub.store.latest_event_seq()?;
    let hello = kode_protocol::ProtocolHello::new(1)
        .with_node_id(hub.node_id())
        .with_server("rust-bridge", env!("CARGO_PKG_VERSION"))
        .with_features([
            kode_protocol::FEATURE_STREAM_HEARTBEAT,
            kode_protocol::FEATURE_STREAM_MISSED,
            kode_protocol::FEATURE_SEQ_HISTORY,
            kode_protocol::FEATURE_PROTOCOL_SCHEMA,
            kode_protocol::FEATURE_CURSOR_LEDGER,
        ])
        .with_event_cursor(event_cursor);
    Ok(Json(hello.into_value_with(json!({
        // Legacy booleans and node metadata stay at the top level for old SDKs.
        "delivery_tracking": true,
        "input_cancellation": true,
        "session_archive": true,
        "message_titles": true,
        "queued_messages": true,
        "managed_peers": true,
        "agent_configuration_authority": true,
        "stream_heartbeat": true,
        "stream_missed": true,
        "cursor_ledger": true,
        "pid": std::process::id(),
        "executable": executable,
        "built_at": built_at
    }))))
}

async fn protocol_schema(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    auth(&hub, &h)?;
    Ok(Json(kode_protocol::schema::protocol_schema()))
}

async fn protocol_retention(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(json!({
        "latest_seq": hub.store.latest_event_seq()?,
        "retention_floor": hub.store.retention_floor()?,
    })))
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct CompactRequest {
    #[serde(default = "default_compact_limit")]
    limit: usize,
}

fn default_compact_limit() -> usize {
    500
}

async fn protocol_compact(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    body: Option<Json<CompactRequest>>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let limit = body.map(|Json(r)| r.limit).unwrap_or_else(default_compact_limit).min(5000);
    let compacted = hub.store.compact_events(limit)?;
    Ok(Json(json!({
        "compacted": compacted,
        "retention_floor": hub.store.retention_floor()?,
        "latest_seq": hub.store.latest_event_seq()?,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AdvanceCursorRequest {
    #[serde(default)]
    seen: Option<u64>,
    #[serde(default)]
    noted: Option<u64>,
}

async fn session_cursor(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<kode_protocol::CursorState>> {
    owner(&hub, &h, &id)?;
    Ok(Json(hub.store.cursor_state(hub.node_id(), &id)?))
}

async fn advance_session_cursor(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<AdvanceCursorRequest>,
) -> Result<Json<kode_protocol::CursorState>> {
    owner(&hub, &h, &id)?;
    if req.seen.is_none() && req.noted.is_none() {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "at least one of seen or noted is required".into(),
        ));
    }
    Ok(Json(
        hub.store
            .advance_cursor(hub.node_id(), &id, req.seen, req.noted)?,
    ))
}
/// Executable path and its modification time (Unix seconds), so a host app
/// can replace a service started from an older build.
pub fn server_binary() -> (Option<String>, Option<u64>) {
    static BINARY: std::sync::OnceLock<(Option<String>, Option<u64>)> = std::sync::OnceLock::new();
    BINARY
        .get_or_init(|| {
            let path = std::env::current_exe().ok();
            let built_at = path
                .as_ref()
                .and_then(|path| std::fs::metadata(path).ok()?.modified().ok())
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|age| age.as_secs());
            (path.map(|path| path.to_string_lossy().into_owned()), built_at)
        })
        .clone()
}
// The standalone session server exposes the same collector as the full bridge.
async fn model_quota(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<crate::quota_usage::QuotaQuery>) -> Response {
    if let Err(error) = admin(&hub, &h) { return error.into_response(); }
    crate::get_model_quota(Query(query)).await.into_response()
}
async fn model_usage(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<crate::model_usage::ModelUsageQuery>) -> Response {
    if let Err(error) = admin(&hub, &h) { return error.into_response(); }
    crate::get_model_usage(Query(query)).await.into_response()
}
async fn workbench_peers(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(json!({"peers":hub.peers()})))
}
async fn add_peer(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(peer): Json<super::Peer>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let node_id = peer.node_id.clone();
    hub.add_peer(peer)?;
    Ok(Json(json!({"node_id":node_id})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PeerRemoval { node_id: String }
async fn remove_peer(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PeerRemoval>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?; hub.remove_peer(&input.node_id)?;
    Ok(Json(json!({"removed":true})))
}
fn document_key(key: &str) -> Result<()> {
    if !matches!(
        key,
        "agents"
            | super::delegation_roles::KEY
            | "ssh-hosts"
            | "session-index"
            | "session-tree"
            | "session-lifecycle"
            | "workspaces"
            | "bot-connectors"
            | "bot-voice"
            | "wecom-bridge"
    ) {
        return Err(Error(StatusCode::BAD_REQUEST, "unknown workbench document".into()));
    }
    Ok(())
}
#[derive(Deserialize)]
struct DocumentQuery {
    if_none_match_rev: Option<u64>,
}

fn document_response(h: &HeaderMap, query: Option<u64>, doc: &serde_json::Value) -> Response {
    let rev = doc["revision"].as_u64().unwrap_or_default();
    // Remote profiles and local bindings advance independently.
    let remote = doc.get("authority_node_id").is_some();
    let tag = if remote {
        use sha2::Digest;
        format!("\"{:x}\"", sha2::Sha256::digest(serde_json::to_vec(doc).unwrap()))
    } else {
        format!("\"{rev}\"")
    };
    let unchanged = (!remote && query == Some(rev)) || h.get_all("if-none-match").iter()
        .filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).map(str::trim)
        .any(|v| v == "*" || v.strip_prefix("W/").unwrap_or(v) == tag);
    let mut response = if unchanged {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        Json(doc).into_response()
    };
    response.headers_mut().insert("etag", tag.parse().unwrap());
    response.headers_mut().insert("x-kode-revision", rev.into());
    response
}

async fn workbench_document(State(hub): State<Arc<Hub>>, h: HeaderMap, Path(key): Path<String>, Query(q): Query<DocumentQuery>) -> Result<Response> {
    admin(&hub, &h)?;
    document_key(&key)?;
    let respond = |doc: &serde_json::Value| document_response(&h, q.if_none_match_rev, doc);
    if key == super::delegation_roles::KEY {
        return Ok(respond(&super::delegation_roles::document(&hub).await?));
    }
    if key == "agents" && super::agent_authority::node(&hub)?.is_some() {
        return Ok(respond(&super::agent_authority::document(&hub).await?));
    }
    let doc = hub.store.shared_document(&key)?;
    if key == "workspaces" && doc["value"].is_null() {
        return Ok(respond(&tokio::task::spawn_blocking(move || { let _gate = hub.gate.lock(); super::workspaces::ensure(&hub) }).await.map_err(anyhow::Error::from)??));
    }
    if key == "agents" {
        let rev = doc["revision"].as_u64();
        let probe = respond(&json!({"revision":rev}));
        if probe.status() == StatusCode::NOT_MODIFIED { return Ok(probe); }
        return Ok(respond(&super::agents::local_execution_document(&hub)?));
    }
    Ok(respond(&doc))
}

#[test]
fn document_validators() {
    let mut headers = HeaderMap::new();
    let doc = json!({"revision":7,"value":{}});
    assert_eq!(document_response(&headers, Some(6), &doc).status(), StatusCode::OK);
    assert_eq!(document_response(&headers, Some(7), &doc).status(), StatusCode::NOT_MODIFIED);
    headers.insert("if-none-match", "\"6\", W/\"7\"".parse().unwrap());
    let response = document_response(&headers, None, &doc);
    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(response.headers()["etag"], "\"7\"");
    assert_eq!(response.headers()["x-kode-revision"], "7");
    // An authority can edit profiles without changing this host's binding revision.
    let mut remote = json!({"revision":7,"authority_node_id":"peer","value":{"profiles":[]}});
    let first = document_response(&headers, Some(7), &remote);
    assert_eq!(first.status(), StatusCode::OK);
    headers.insert("if-none-match", first.headers()["etag"].clone());
    assert_eq!(document_response(&headers, Some(7), &remote).status(), StatusCode::NOT_MODIFIED);
    remote["value"]["profiles"] = json!([{"id":"new"}]);
    assert_eq!(document_response(&headers, Some(7), &remote).status(), StatusCode::OK);
    remote["revision"] = json!(8);
    assert_eq!(document_response(&headers, Some(8), &remote).status(), StatusCode::OK);
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DocumentUpdate { expected_revision: u64, value: serde_json::Value }
async fn save_workbench_document(State(hub): State<Arc<Hub>>, h: HeaderMap, Path(key): Path<String>, Json(update): Json<DocumentUpdate>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?; document_key(&key)?;
    if key == super::delegation_roles::KEY {
        let _guard = hub.gate.lock();
        super::agent_authority::require_local_owner(&hub)?;
        let roles = super::delegation_roles::validate(&update.value)?;
        let (_, roster) = super::bots::roster(&hub)?;
        let previous = super::delegation_roles::all(&hub.store.document(&key)?)?;
        super::delegation_roles::validate_bot_references(&roles, &roster, None, Some(&previous))?;
        let normalized = json!({"version": 1, "roles": roles});
        return Ok(Json(hub.store.save_document(&key, update.expected_revision, normalized)?));
    }
    if key == "workspaces" {
        let worker = hub.clone();
        let (saved, added) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            super::workspaces::validate(&update.value)?;
            let old = worker.store.document("workspaces")?;
            let before = super::session_lifecycle::archive_ids(&old["value"]);
            let added = super::session_lifecycle::archive_ids(&update.value)
                .iter().any(|id| !before.contains(id));
            let saved = super::session_lifecycle::save_workspace_archive(&worker, update.expected_revision, update.value)?;
            Ok((saved, added))
        }).await.map_err(anyhow::Error::from)??;
        if added {
            super::session_lifecycle::settle_after_completion(&hub).await;
        }
        return Ok(Json(saved));
    }
    if key == "agents" {
        return Ok(Json(tokio::task::spawn_blocking(move || { let _gate=hub.gate.lock(); super::agents::save(&hub,update.expected_revision,update.value) }).await.map_err(anyhow::Error::from)??));
    }
    Ok(Json(hub.store.save_document(&key, update.expected_revision, update.value)?))
}
async fn agent_authority(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(json!({"node_id":super::agent_authority::node(&hub)?})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentAuthority { node_id: String }
async fn set_agent_authority(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<AgentAuthority>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    super::agent_authority::enroll(&hub, &input.node_id)?;
    Ok(Json(json!({"node_id":input.node_id})))
}
async fn agent_bindings(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::agent_authority::bindings(&hub)?))
}
async fn save_agent_bindings(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<DocumentUpdate>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::agent_authority::save_bindings(&hub, input.expected_revision, input.value)?))
}
async fn agent_catalog(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<super::agents::Catalog>> {
    admin(&hub,&h)?;
    Ok(Json(super::agents::execution_catalog(&hub).await?))
}
async fn bot_roster(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    tokio::task::spawn_blocking(move || desktop_bot_roster(&hub))
        .await.map_err(|e| Error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

#[derive(Deserialize)]
struct BotOwnerQuery {
    session_id: String,
}

async fn bot_session_owner(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<BotOwnerQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let bot = super::ext::session_tools::session_owner(&hub, &query.session_id)?;
    Ok(Json(json!({"bot_id":bot.map(|bot| bot.id)})))
}

fn desktop_bot_roster(hub: &Hub) -> Result<Json<serde_json::Value>> {
    let (revision, roster) = super::bots::roster(hub)?;
    // Front ends that run a bot outside the GUI runtime (dsh) send this text
    // themselves; one formatter keeps every runtime's persona identical.
    let personas: serde_json::Map<String, serde_json::Value> = roster.bots.iter().map(|bot| (bot.id.clone(), json!(bot.persona_prompt()))).collect();
    let voices = hub.store.document("bot-voice").unwrap_or_default();
    let connectors = hub.store.document("bot-connectors").unwrap_or_default();
    let prompt_documents = json!({"voice":voices["value"].is_object(),"connectors":connectors["value"].is_object()});
    let effective_prompts: serde_json::Map<String, serde_json::Value> = roster.bots.iter()
        .map(|bot| (bot.id.clone(), json!(super::bot_prompt::effective_prompt_from_docs(bot, &voices, &connectors))))
        .collect();
    let index_doc = hub.store.shared_document("session-index").unwrap_or_default();
    let runtime_snaps = hub.ctx.upgrade().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let alias_graph = super::bot_prompt::build_session_aliases(&index_doc, &runtime_snaps);
    let (main_aliases, adopted_aliases) = super::bot_prompt::roster_session_maps(&roster, &alias_graph);
    let root = roster.root();
    let workspaces: serde_json::Map<String, serde_json::Value> = roster.bots.iter().map(|bot| (bot.id.clone(), json!(bot.workspace(&root)))).collect();
    let homes: serde_json::Map<String, serde_json::Value> = roster.bots.iter().map(|bot| (bot.id.clone(), json!(bot.home(&root)))).collect();
    let mut bots = bots_with_unread(hub, &roster)?;
    let avatars = super::session_visibility::AvatarImages::configured();
    for (row, bot) in bots.iter_mut().zip(&roster.bots) {
        row["avatar_image"] = json!(bot.avatar.as_deref().and_then(|a| avatars.resolve(a).1));
    }
    Ok(Json(json!({"revision":revision,"bots":bots,"persona_prompts":personas,"effective_prompts":effective_prompts,"orchestration_prompt":super::bot_prompt::orchestration_prompt(),"prompt_documents":prompt_documents,"main_aliases":main_aliases,"adopted_aliases":adopted_aliases,"workspaces":workspaces,"homes":homes,"adopted":roster.adopted,"quiet_hours":roster.quiet_hours,"root":root,"default_root":super::bots::default_root()})))
}
/// Only display fields cross the mobile setup channel, not desktop prompts,
/// workspace paths, policies or inline image bytes.
pub(crate) fn mobile_bot_roster(hub: &Hub) -> anyhow::Result<serde_json::Value> {
    let (revision, roster) = super::bots::roster(hub)?;
    let avatars = super::session_visibility::AvatarImages::configured();
    let bots: Vec<_> = roster.bots.iter().map(|bot| {
        let (avatar, image) = bot.avatar.as_deref().map(|a| avatars.resolve(a)).unwrap_or_default();
        json!({
            "id": bot.id, "name": bot.name, "tagline": bot.tagline, "banner": bot.banner,
            "backend_key": bot.backend_key, "avatar": avatar, "avatar_image": image,
        })
    }).collect();
    Ok(json!({"revision":revision,"bots":bots}))
}

fn bots_with_unread(hub: &Hub, roster: &super::bots::Roster) -> Result<Vec<serde_json::Value>> {
    let unread = super::ext::attention::unread(hub)?;
    let routing = super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
    Ok(roster.bots.iter().map(|bot| {
        let mut value = json!(bot);
        let workspaces = routing.inferred_workspaces(bot);
        let scopes: std::collections::BTreeSet<_> = workspaces.iter().filter_map(|row| row.project_scope.as_deref()).collect();
        value["inferred_workspaces"] = json!(workspaces);
        value["inferred_project_scopes"] = json!(scopes);
        value["notification_unread"] = json!(unread.get(&bot.id).copied().unwrap_or(0));
        value
    }).collect())
}
async fn change_bots(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(body): Json<serde_json::Value>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    if body["action"] == "notify_main" {
        let id = body["id"].as_str().ok_or_else(|| Error(StatusCode::BAD_REQUEST, "partner ID required".into()))?;
        let (bot, _) = super::bots::resolve(&hub, id)?;
        let Some(main) = bot.main_session else { return Ok(Json(json!({"synced":false}))); };
        let Some(ctx) = hub.ctx.upgrade().filter(|_| main.runtime == "dsh") else {
            return Ok(Json(json!({"synced":false})));
        };
        let reply = ctx.runtimes.request(
            "dsh", Some(&main.session_id), "bot_config_sync",
            json!({"bot_id":id,"session_id":main.session_id}),
            &format!("bot-config-{}", uuid::Uuid::new_v4().simple()),
        ).await?;
        return Ok(Json(reply));
    }
    let change = super::bots::change_request(&hub, body).await?;
    let mut result = json!({"bots":bots_with_unread(&hub, &change.roster)?});
    if let Some(id) = change.saved_id {
        result["saved_id"] = json!(id);
    }
    if !change.warnings.is_empty() {
        result["warnings"] = json!(change.warnings);
    }
    Ok(Json(result))
}
async fn change_agent(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(command): Json<super::agents::Change>) -> Result<Json<super::agents::Catalog>> {
    admin(&hub,&h)?;
    Ok(Json(tokio::task::spawn_blocking(move || { let _gate=hub.gate.lock();super::agents::change(&hub,command) }).await.map_err(anyhow::Error::from)??))
}
#[derive(Deserialize)]
struct WorkspaceNode { node_id: Option<String> }
async fn workspaces(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<WorkspaceNode>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(hub.workspace(query.node_id.as_deref().unwrap_or(""), super::workspaces::Command::List).await?))
}
#[derive(Deserialize)]
struct WorkspaceChange { node_id: Option<String>, #[serde(flatten)] command: super::workspaces::Command }
async fn change_workspace(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<WorkspaceChange>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(hub.workspace(input.node_id.as_deref().unwrap_or(""),input.command).await?))
}
async fn workspace_hosts(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(json!({"local_node_id":hub.node_id(),"hosts":hub.peers().iter().map(|peer| json!({"node_id":peer.node_id,"ssh_host":peer.ssh.as_ref().map(|ssh| &ssh.host),"ssh_port":peer.ssh.as_ref().map(|ssh| ssh.port)})).collect::<Vec<_>>()})))
}
async fn workbench_sessions(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(super::session_catalog::federated(hub).await?))
}
#[derive(Deserialize)]
struct WorkbenchCatalogQuery {
    view: Option<String>,
}
async fn workbench_catalog(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<WorkbenchCatalogQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let state_path = std::env::var_os("KODE_GUI_STATE_PATH").map(std::path::PathBuf::from)
        .or_else(|| dirs::config_dir().map(|path| path.join("kode/state.json")));
    let mut state = match state_path {
        Some(path) => match tokio::fs::read(path).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|error| Error(StatusCode::INTERNAL_SERVER_ERROR, format!("cannot read Kode saved state: {error}")))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
            Err(error) => return Err(Error(StatusCode::INTERNAL_SERVER_ERROR, format!("cannot read Kode saved state: {error}"))),
        }, None => serde_json::json!({}),
    };
    if query.view.as_deref() == Some("endpoints") {
        // GUI adds and removes endpoints in state.json before the open-tab
        // snapshot is replicated. Use that live list when present.
        let endpoints = match state.get("endpoints") {
            Some(rows) => rows.clone(),
            None => hub.store.shared_document("session-index")?
                .pointer("/value/gui/endpoints").cloned().unwrap_or_default(),
        };
        return Ok(Json(json!({"endpoints": endpoints.as_array().map(Vec::as_slice).unwrap_or_default()})));
    }
    let document = hub.store.shared_document("session-index")?;
    if let Some(gui) = document.pointer("/value/gui").and_then(|value| value.as_object()) {
        if let Some(state) = state.as_object_mut() { for (key, value) in gui { state.insert(key.clone(), value.clone()); } }
    }
    let mut tabs=state["tabs"].as_array().cloned().unwrap_or_default();
    // Local callers need the whole catalog. Rebuilding it for each 48 KiB
    // peer page repeatedly read the same database and held the global gate.
    let catalog_hub = hub.clone();
    let native_tabs = tokio::task::spawn_blocking(move || super::session_catalog::local_all(&catalog_hub)).await.map_err(anyhow::Error::from)??;
    fn identity(row: &serde_json::Value) -> (&serde_json::Value, &serde_json::Value) {
        (&row["backend_key"], &row["session_id"])
    }
    let mut local_tabs = std::collections::HashMap::new();
    for (index, row) in tabs.iter().enumerate().filter(|(_, row)| row["endpoint_id"].is_null() || row["endpoint_id"]["kind"] == "local") {
        let (backend, session) = identity(row);
        local_tabs.entry((backend.clone(), session.clone())).or_insert(index);
    }
    for tab in native_tabs {
        let (backend, session) = identity(&tab);
        if let Some(&index) = local_tabs.get(&(backend.clone(), session.clone())) {
            if let (Some(row),Some(native))=(tabs[index].as_object_mut(),tab.as_object()){row.extend(native.clone());}
        } else {tabs.push(tab);}
    }
    let workspace_document=hub.store.shared_document("workspaces")?;
    let mut archived = super::session_catalog::ArchiveLookup::new(&workspace_document);
    let mut native_sessions = std::collections::HashMap::new();
    for row in document.pointer("/value/native_sessions").and_then(serde_json::Value::as_array).into_iter().flatten() {
        native_sessions.entry(identity(row)).or_insert(row);
    }
    tabs.retain(|tab| {
        if !tab["endpoint_id"].is_null() && tab["endpoint_id"]["kind"]!="local" {return true}
        let native = native_sessions.get(&identity(tab));
        let id=tab["dsh_session_id"].as_str().or_else(||native.and_then(|row|row["dsh_session_id"].as_str()));
        !archived.contains_tab(tab) && !id.is_some_and(|id| archived.contains_id(id))
    });
    // This catalog is for saved tabs and their historic backend keys. Agent
    // selection has its own endpoint and requires the controlling node online.
    let agents = super::agents::catalog(&hub)?;
    let backends = serde_json::to_value(&agents.backends).map_err(anyhow::Error::from)?;
    Ok(Json(serde_json::json!({"node_id":hub.node_id(),"tabs":tabs,"endpoints":state.get("endpoints").cloned().unwrap_or(serde_json::json!([])),"session_titles":state.get("session_titles").cloned().unwrap_or(serde_json::json!({})),"backends":backends,"agent_ids":agents.ids})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedTranscript { backend_key: String, session_id: String, cwd: String, limit: Option<usize>, tail_bytes: Option<usize>, before: Option<i64> }
async fn workbench_transcript(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<SavedTranscript>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_id(&input.session_id) || !std::path::Path::new(&input.cwd).is_absolute() { return Err(Error(StatusCode::BAD_REQUEST, "invalid saved session".into())); }
    let catalog = super::agents::catalog(&hub)?;
    let bound = super::agents::bound_backend(&catalog, &input.backend_key, &input.session_id).transpose()?;
    let mut config = bound.or_else(|| catalog.history_backend(&input.backend_key));
    if config.is_none() && kode_core::session::jsonl_tail::Backend::from_backend_key(&input.backend_key).is_none() {
        // An unbound CLI thread may have just been found through Agent discovery.
        config = super::agents::execution_catalog(&hub).await.ok()
            .and_then(|agents| agents.backends.get(agents.canonical_key(&input.backend_key)).cloned());
    }
    let protocol = config.as_ref().map(|config| config.protocol_key(&input.backend_key)).unwrap_or(&input.backend_key);
    let backend = kode_core::session::jsonl_tail::Backend::from_backend_key(protocol).ok_or_else(|| Error(StatusCode::BAD_REQUEST, "unsupported transcript format".into()))?;
    let messages = tokio::task::spawn_blocking(move || -> anyhow::Result<serde_json::Value> {
        let (limit,tail_bytes)=(input.limit.unwrap_or(80).clamp(1,1000),input.tail_bytes.unwrap_or(8*1024*1024).clamp(4096,64*1024*1024));
        if let Some(path) = kode_core::session::jsonl_tail::resolve_transcript_path(backend, std::path::Path::new(&input.cwd), &input.session_id) {
            return super::transcript::recent_before(&path,limit,tail_bytes,input.before);
        }
        let Some(path) = kode_core::session::jsonl_tail::find_compressed_codex_session(backend, &input.session_id) else { return Ok(json!({"messages":[],"available":false})); };
        super::transcript::recent_compressed_before(&path,limit,tail_bytes,input.before)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(messages))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TranscriptCheckItem {
    #[serde(default)]
    backend_key: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TranscriptCheckBatch {
    tabs: Vec<TranscriptCheckItem>,
    #[serde(default)]
    tail_bytes: Option<usize>,
}
/// Batch transcript availability check for sidebar directory projection:
/// loads the agent catalog once and probes files with `available_uncompressed` /
/// `available_compressed` so archived `.jsonl.zst` rollouts do not decompress to EOF.
async fn workbench_transcripts_check(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<TranscriptCheckBatch>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if input.tabs.is_empty() {
        return Ok(Json(json!({"available": []})));
    }
    let catalog = super::agents::catalog(&hub)?;
    let mut execution = None;
    let mut resolved = Vec::with_capacity(input.tabs.len());
    for tab in input.tabs {
        let (Some(backend_key), Some(session_id), Some(cwd)) =
            (tab.backend_key, tab.session_id, tab.cwd)
        else {
            resolved.push(None);
            continue;
        };
        if backend_key.is_empty() || !valid_id(&session_id) || !std::path::Path::new(&cwd).is_absolute() {
            resolved.push(None);
            continue;
        }
        let bound = super::agents::bound_backend(&catalog, &backend_key, &session_id)
            .transpose()
            .ok()
            .flatten();
        let mut config = bound.or_else(|| catalog.history_backend(&backend_key));
        if config.is_none()
            && kode_core::session::jsonl_tail::Backend::from_backend_key(&backend_key).is_none()
        {
            if execution.is_none() {
                execution = Some(super::agents::execution_catalog(&hub).await.ok());
            }
            if let Some(Some(agents)) = execution.as_ref() {
                config = agents
                    .backends
                    .get(agents.canonical_key(&backend_key))
                    .cloned();
            }
        }
        let protocol = config
            .as_ref()
            .map(|cfg| cfg.protocol_key(&backend_key))
            .unwrap_or(&backend_key);
        let backend = kode_core::session::jsonl_tail::Backend::from_backend_key(protocol);
        resolved.push(backend.map(|b| (b, cwd, session_id)));
    }
    let tail_bytes = input.tail_bytes.unwrap_or(4096).clamp(4096, 64 * 1024 * 1024);
    let available = tokio::task::spawn_blocking(move || {
        super::transcript::check_batch(&resolved, tail_bytes)
    })
    .await
    .map_err(anyhow::Error::from)?;
    Ok(Json(json!({"available": available})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NativeTitle {
    backend_key: String,
    session_id: String,
    cwd: String,
    title: String,
}
async fn workbench_native_title(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<NativeTitle>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_id(&input.session_id) || matches!(input.session_id.as_str(), "." | "..") || !std::path::Path::new(&input.cwd).is_absolute() {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid saved session".into()));
    }
    let title = input.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 512 {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid session title".into()));
    }
    let catalog = super::agents::catalog(&hub)?;
    let key = catalog.canonical_key(&input.backend_key);
    let cwd = std::path::Path::new(&input.cwd);
    use kode_core::session::jsonl_tail::Backend;
    let updated = match super::agents::resolve(&catalog, key, Some(&input.session_id)) {
        Ok(config) if Backend::from_backend_key(config.protocol_key(key)).is_some() =>
            super::native_title::persist(&config, key, cwd, &input.session_id, &title).await?,
        Err(_) if !catalog.backends.contains_key(key) => {
            // Historical file-backed sessions can outlive their configured launch profile.
            let Some(backend) = Backend::from_backend_key(key).filter(|b| !b.is_codex_family()) else {
                return Ok(Json(json!({"supported":false})));
            };
            super::native_title::persist_metadata(backend, cwd, &input.session_id, &title).await?
        }
        Ok(_) => return Ok(Json(json!({"supported":false}))),
        Err(error) => return Err(error.into()),
    };
    Ok(Json(json!({"supported":true,"updated":updated})))
}
async fn own_session(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    let Principal::Session(id) = auth(&hub, &h)? else {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "session credential required".into(),
        ));
    };
    Ok(Json(
        json!({"address":Address{node_id:hub.node_id().into(),session_id:id}}),
    ))
}
async fn native_credential(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let live = hub
        .ctx
        .upgrade()
        .is_some_and(|ctx| ctx.sessions.lock().contains_key(&id) || ctx.runtimes.contains(id));
    if !live {
        return Err(Error(
            StatusCode::NOT_FOUND,
            "unknown native session".into(),
        ));
    }
    let session = hub
        .native
        .lock()
        .iter()
        .find(|(_, runtime_id)| **runtime_id == id)
        .map(|(session, _)| session.clone())
        .ok_or_else(|| {
            Error(
                StatusCode::NOT_FOUND,
                "native session is not registered yet".into(),
            )
        })?;
    let token = hub
        .store
        .db_token(&session)?
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown native session".into()))?;
    Ok(Json(
        json!({"address":Address{node_id:hub.node_id().into(),session_id:session},"token":token}),
    ))
}
#[derive(Deserialize)]
struct DirectoryQuery {
    #[serde(default)]
    workspace_metadata: bool,
}

async fn directory(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<DirectoryQuery>,
) -> Result<Json<serde_json::Value>> {
    auth(&hub, &h)?;
    let sessions = hub.directory()?;
    if !query.workspace_metadata {
        return Ok(Json(json!({"sessions":sessions})));
    }
    let routing = super::memory_routing::Routing::new(&hub, &crate::resolve_memory_root());
    let workspaces = hub.store.shared_document("workspaces")?;
    let rows: Vec<_> = sessions.into_iter().map(|session| {
        let mut row = json!(session);
        if session.address.node_id == hub.node_id() {
            if let Some(cwd) = routing.session_workspace(&session.address.session_id) {
                row["cwd"] = json!(cwd);
                if let Some(workspace) = workspaces.pointer("/value/tables/workspaces")
                    .and_then(serde_json::Value::as_object).into_iter().flat_map(|rows| rows.values())
                    .filter_map(|workspace| Some((workspace["path"].as_str()?, &workspace["title"])))
                    .filter(|(path, _)| std::path::Path::new(cwd).starts_with(path))
                    .max_by_key(|(path, _)| path.len())
                {
                    row["workspace_name"] = workspace.1.clone();
                }
            }
        }
        row
    }).collect();
    Ok(Json(json!({"sessions":rows})))
}
async fn register(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(req): Json<RegisterRequest>,
) -> Result<Json<Registration>> {
    admin(&hub, &h)?;
    if req.session_id.starts_with("kode:") || !matches!(req.runtime.as_str(), "dsh" | "external") {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "reserved runtime or session id".into(),
        ));
    }
    let _guard = hub.gate.lock();
    let id = req.session_id.clone();
    let registration = hub.store.register(req)?;
    // A new activation fences the previous token. Claimed external work is never replayed.
    for mut m in hub.store.open_messages()? {
        if m.target.node_id == hub.node_id()
            && m.target.session_id == id
            && m.status == Status::Delivering
        {
            m.status = Status::Uncertain;
            m.detail = Some("runtime owner replaced during submission".into());
            hub.store.save(&m)?;
        }
    }
    Ok(Json(registration))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TitleRequest {
    title: String,
}
async fn update_title(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<TitleRequest>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    hub.store.update_title(&id, &req.title)?;
    Ok(Json(json!({"ok":true})))
}
async fn heartbeat(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    hub.store.heartbeat(&id)?;
    Ok(Json(json!({"ok":true})))
}
async fn offline(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    hub.store.offline(&id)?;
    Ok(Json(json!({"ok":true})))
}
#[derive(serde::Deserialize)]
struct ClaimOptions {
    #[serde(default)]
    queued_messages: bool,
}
async fn claim(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Query(options): Query<ClaimOptions>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    if hub.native.lock().contains_key(&id) {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "native runtime owns this inbox".into(),
        ));
    }
    Ok(Json(json!({"messages":hub.claim_for_runtime(&id, options.queued_messages)?})))
}
async fn pending(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    Ok(Json(json!({"pending":hub.store.pending_count(&id)?})))
}
async fn send(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(mut input): Json<serde_json::Value>,
) -> Result<Json<Message>> {
    let paths = input.as_object_mut().and_then(|object| object.remove("images"));
    let delegation_chain = input.as_object_mut().and_then(|object| object.remove("delegation_chain"))
        .map(serde_json::from_value::<Vec<String>>).transpose()
        .map_err(|_| Error(StatusCode::BAD_REQUEST, "Invalid delegation chain".into()))?
        .unwrap_or_default();
    let managed = match input.as_object_mut().and_then(|object| object.remove("managed_assignment")) {
        None => false,
        Some(serde_json::Value::Bool(value)) => value,
        _ => return Err(Error(StatusCode::BAD_REQUEST, "invalid managed assignment flag".into())),
    };
    if managed {
        admin(&hub, &h)?;
    }
    let default_interrupt = input.get("interrupt").is_none();
    let req: SendRequest = serde_json::from_value(input)
        .map_err(|error| Error(StatusCode::BAD_REQUEST, error.to_string()))?;
    let source = match auth(&hub, &h)? {
        Principal::Admin => req
            .source
            .clone()
            .ok_or_else(|| Error(StatusCode::BAD_REQUEST, "source required".into()))?,
        Principal::Session(id) => {
            if req.source.as_ref().is_some_and(|s| s != &id) {
                return Err(Error(
                    StatusCode::FORBIDDEN,
                    "cannot impersonate another session".into(),
                ));
            }
            id
        }
    };
    let images = match paths {
        Some(paths) => super::ext::session_tools::register_send_images(&hub, &source, paths).await
            .map_err(|error| Error(error.0, error.1))?,
        None => vec![],
    };
    if managed && req.in_reply_to.is_some() {
        return Err(Error(StatusCode::BAD_REQUEST, "a managed assignment cannot be a reply".into()));
    }
    let reply = req.in_reply_to.clone();
    let content = req.content.clone();
    let sent = hub.send_with_lineage(&source, req, images, managed, default_interrupt, delegation_chain, None)?;
    // A child's "状态：完成" reply is a completion signal: mark it done and
    // let the existing cascade/release chain run immediately.
    let done = super::session_lifecycle::mark_done_on_completion(&hub, &source, &content, reply.as_deref())
        .unwrap_or_else(|error| { tracing::debug!(%error, "completion signal skipped"); false });
    if done {
        super::session_lifecycle::settle_after_completion(&hub).await;
    }
    Ok(Json(sent))
}
async fn message(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Message>> {
    let p = auth(&hub, &h)?;
    let m = hub
        .store
        .get(&id)?
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown message".into()))?;
    if let Principal::Session(s) = p {
        if !((m.source.node_id == hub.node_id() && m.source.session_id == s)
            || (m.target.node_id == hub.node_id() && m.target.session_id == s))
        {
            return Err(Error(StatusCode::FORBIDDEN, "foreign message".into()));
        }
    }
    Ok(Json(m))
}
#[derive(Deserialize)]
struct ProgressQuery {
    /// Seconds to hold the request while nothing changed (at most 25).
    #[serde(default)]
    wait: u64,
    /// The `state` the caller already shows; the reply waits for a different one.
    #[serde(default)]
    seen: Option<String>,
}
/// Receipt ladder for a sent request: queued → delivered → working → replied.
/// Terminal failures surface as `failed` with the peer's detail.
pub(super) fn progress_state(
    message: &Message,
    replied: bool,
    cancellation: Option<kode_protocol::CancellationState>,
) -> &'static str {
    if replied {
        return "replied";
    }
    if cancellation == Some(kode_protocol::CancellationState::QueuedRemoved) {
        return "cancelled";
    }
    match message.status {
        Status::Queued => "queued",
        Status::Received => "delivered",
        // The peer runtime took the message: it is working on it now.
        Status::Delivering | Status::Accepted => "working",
        Status::Uncertain | Status::Rejected | Status::Expired => "failed",
    }
}
/// Long-polls the local store; it never contacts the peer. The link pushes
/// receipts and the reply into this store, so a change wakes the request.
async fn progress(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<ProgressQuery>,
) -> Result<Json<serde_json::Value>> {
    let principal = auth(&hub, &h)?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(query.wait.min(25));
    let mut changed = hub.store.changed.subscribe();
    loop {
        let m = hub
            .store
            .get(&id)?
            .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown message".into()))?;
        if let Principal::Session(s) = &principal {
            if !(m.source.node_id == hub.node_id() && &m.source.session_id == s) {
                return Err(Error(StatusCode::FORBIDDEN, "foreign message".into()));
            }
        }
        let reply = hub.store.reply_to(&id)?.filter(|r| r.source == m.target && r.target == m.source);
        let state = progress_state(
            &m,
            reply.is_some(),
            hub.cancellation(&id)?.map(|c| c.state),
        );
        if query.seen.as_deref() != Some(state) || tokio::time::Instant::now() >= deadline {
            return Ok(Json(json!({
                "id": m.id,
                "state": state,
                "status": m.status,
                "detail": m.detail,
                "reply_id": reply.map(|r| r.id),
            })));
        }
        tokio::select! {
            _ = changed.changed() => {}
            _ = tokio::time::sleep_until(deadline) => {}
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settlement {
    session_id: String,
    status: Status,
    detail: Option<String>,
}
async fn settle(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<Settlement>,
) -> Result<Json<Message>> {
    owner(&hub, &h, &req.session_id)?;
    Ok(Json(hub.settle(
        &req.session_id,
        &id,
        req.status,
        req.detail,
    )?))
}
#[derive(Deserialize)]
struct Cursor {
    #[serde(default)]
    after: u64,
    /// Seconds to hold the request open when nothing is newer than `after`.
    #[serde(default)]
    wait: u64,
    wait_ms: Option<u64>,
}
async fn events(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(q): Query<Cursor>,
) -> Result<Json<serde_json::Value>> {
    let session = match auth(&hub, &h)? {
        Principal::Admin => None,
        Principal::Session(s) => Some(s),
    };
    let wait_ms = q.wait_ms.unwrap_or_else(|| q.wait.min(30) * 1000).min(30_000);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(wait_ms);
    loop {
        // Subscribe before reading so a commit in between still wakes us.
        let mut changed = hub.store.changed.subscribe();
        let events = hub.store.events(q.after, session.as_deref())?;
        let now = tokio::time::Instant::now();
        if !events.is_empty() || now >= deadline {
            let cursor = events.last().map_or(q.after, |e| e.seq);
            let latest_seq = hub.store.latest_event_seq()?;
            return Ok(Json(json!({"events":events,"cursor":cursor,"latest_seq":latest_seq})));
        }
        let _ = tokio::time::timeout(deadline - now, changed.changed()).await;
    }
}
async fn runtime_publish(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(mut input): Json<crate::runtime::Publication>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    let result = tokio::task::spawn_blocking(move || -> Result<serde_json::Value> {
        let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
        let archives = hub.reconcile_archive_visibility()?;
        enforce_archive_visibility(&mut input, &archives.ids);
        if input.runtime == "dsh" && !input.sessions.is_empty() { crate::session_images::project_dsh_images(&ctx, &mut input); }
        let mut gui = Vec::new();
        let result = ctx.runtimes.publish_with_titles(&ctx, input, &mut gui)?;
        drop(archives);
        if !gui.is_empty() { hub.store.dispatch.notify_one(); }
        for (id, title) in gui {
            let sid = format!("kode:runtime:gui:{id}");
            hub.store.sync_native_session(&sid, &title, true)?;
            hub.native.lock().insert(sid, id);
        }
        Ok(result)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(result))
}

fn enforce_archive_visibility(input: &mut crate::runtime::Publication, archived: &std::collections::HashSet<String>) {
    for session in &mut input.sessions {
        if archived.contains(session.session_id.as_str())
            || session.dto["session_uuid"].as_str().is_some_and(|id| archived.contains(id))
        {
            session.events.clear();
        }
    }
}

#[cfg(test)]
mod archive_visibility_tests {
    use super::*;

    #[test]
    fn archived_publications_preserve_process_state_and_suppress_history() {
        let mut input: crate::runtime::Publication = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot","sessions":[
                {"session_id":"archived","dto":{"status":"idle"},"events":[{"key":"late","kind":"session.status","payload":{"status":"idle"}}]},
                {"session_id":"alias","dto":{"status":"busy","session_uuid":"archived"},"events":[]},
                {"session_id":"active","dto":{"status":"idle"},"events":[]}
            ]
        })).unwrap();
        enforce_archive_visibility(&mut input, &["archived".to_owned()].into());
        assert_eq!(input.sessions[0].dto["status"], "idle");
        assert!(input.sessions[0].events.is_empty());
        assert_eq!(input.sessions[1].dto["status"], "busy");
        assert_eq!(input.sessions[2].dto["status"], "idle");
        enforce_archive_visibility(&mut input, &Default::default());
        assert_eq!(input.sessions[2].dto["status"], "idle");
    }

    #[test]
    fn transcript_check_batch_accepts_null_and_missing_tab_fields() {
        let batch: TranscriptCheckBatch = serde_json::from_value(json!({
            "tabs": [
                {"backend_key": "codex", "session_id": null, "cwd": "/tmp"},
                {"backend_key": null, "cwd": null},
                {"backend_key": "tclaude", "session_id": "abc", "cwd": "/tmp"}
            ],
            "tail_bytes": 4096
        })).unwrap();
        assert_eq!(batch.tabs.len(), 3);
        assert!(batch.tabs[0].session_id.is_none());
        assert!(batch.tabs[1].backend_key.is_none());
        assert_eq!(batch.tabs[2].session_id.as_deref(), Some("abc"));
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeClaim { runtime:String, boot_id:String, #[serde(default)] wait_ms:u64 }
/// With `wait_ms` the claim is held open until a command arrives (long poll).
async fn runtime_claim(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeClaim>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(ctx.runtimes.claim_wait(&input.runtime,&input.boot_id,std::time::Duration::from_millis(input.wait_ms)).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeSettlement { runtime:String, boot_id:String, id:String, result:serde_json::Value }
async fn runtime_settle(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeSettlement>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    ctx.runtimes.settle(&input.runtime,&input.boot_id,&input.id,input.result)?; Ok(Json(json!({"ok":true})))
}
/// A Host could not continue a session that a restart had interrupted.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeResumeFailure { runtime:String, session_id:String, error:String, boot:u64 }
#[derive(Default, Deserialize)]
struct RuntimeResumeQuery { #[serde(default)] attempt: u64 }
async fn runtime_resume_failed(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<RuntimeResumeQuery>,
    Json(input): Json<RuntimeResumeFailure>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let Some(id) = ctx.runtimes.find(&input.runtime,&input.session_id) else { return Err(Error(StatusCode::NOT_FOUND,"unknown session".into())) };
    super::ext::relay::resume_failed(&hub, id, &input.error, input.boot, query.attempt)?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeRecoveryCheck { runtime: String, session_ids: Vec<String> }

/// Tell a Host which restart candidates belong to terminal tasks or lifecycle
/// records. The Host drops these scheduling entries before reading transcripts.
async fn runtime_recovery_check(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<RuntimeRecoveryCheck>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let ctx = hub.ctx.upgrade().ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "backend stopping".into()))?;
    if input.runtime.is_empty() || input.runtime.len() > 64 || input.session_ids.len() > 2000 {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid recovery check".into()));
    }
    let mut blocked = Vec::new();
    for id in input.session_ids.iter().filter(|id| !id.is_empty() && id.len() <= 160) {
        let aliases = ctx.runtimes.expand_aliases(id, &[]);
        let local = ctx.runtimes.resolve_any(&input.runtime, id, &aliases);
        let mut keys = vec![id.clone()];
        keys.extend(aliases);
        if let Some(local) = local {
            keys.push(format!("kode:runtime:gui:{local}"));
            if let Some(dto) = ctx.runtimes.snapshot(local) {
                for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                    if let Some(value) = dto[field].as_str().filter(|value| !value.is_empty()) {
                        keys.push(value.to_owned());
                    }
                }
            }
        }
        keys.sort();
        keys.dedup();
        let open = hub.ext.store.has_open_session_task_matching(local, &keys).unwrap_or(false);
        let closed = (!open && hub.ext.store.has_closed_session_task_matching(local, &keys).unwrap_or(false))
            .then_some("task_closed");
        let lifecycle = super::session_lifecycle::terminal_recovery_reason(&hub, &keys)
            .ok()
            .flatten();
        let reason = match lifecycle {
            Some(reason @ ("lifecycle_purged" | "lifecycle_archived")) => Some(reason),
            _ if closed.is_some() => closed,
            other => other,
        };
        if let Some(reason) = reason {
            blocked.push(json!({"session_id": id, "reason": reason}));
        }
    }
    Ok(Json(json!({"blocked": blocked})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeCommand { session_id:u64, kind:String, payload:serde_json::Value, request_id:String }
async fn runtime_command(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeCommand>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    if input.kind == "interrupt" && ctx.sessions.lock().contains_key(&input.session_id) {
        crate::interrupt_session(&ctx, input.session_id).map_err(|_| Error(StatusCode::CONFLICT, "Session unavailable".into()))?;
        return Ok(Json(json!({"status":"interrupted"})));
    }
    let reactivate_input = input.kind == "input" && input.payload["only_if_blank"] != true;
    let result = ctx.runtimes.command(input.session_id,&input.kind,input.payload,&input.request_id).await?;
    if reactivate_input {
        let sid = format!("kode:runtime:gui:{}", input.session_id);
        if let Err(error) = super::session_lifecycle::reactivate(&hub, &sid) {
            tracing::debug!(%error, session_id = %sid, "session lifecycle reactivate after runtime input skipped");
        }
    }
    Ok(Json(result))
}
/// Runtime-level operations not addressed to an existing session.
const RUNTIME_REQUESTS: &[&str] = &["import_session"];
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeRequest { runtime:String, kind:String, payload:serde_json::Value, request_id:String }
/// Ask a runtime host to take over a native session (for example dsh
/// resuming a conversation the GUI just stopped running in its PTY).
async fn runtime_request(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeRequest>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    if !RUNTIME_REQUESTS.contains(&input.kind.as_str()) { return Err(Error(StatusCode::BAD_REQUEST,"unsupported runtime request".into())) }
    if !ctx.runtimes.available(&input.runtime) { return Err(Error(StatusCode::SERVICE_UNAVAILABLE,format!("runtime {} is not running",input.runtime))) }
    Ok(Json(ctx.runtimes.request(&input.runtime,None,&input.kind,input.payload,&input.request_id).await?))
}
#[derive(Deserialize, Default)]
struct RuntimeSessionsQuery {
    #[serde(default)]
    runtimes_only: Option<String>,
    live_only: Option<String>,
    runtime: Option<String>,
    projection: Option<String>,
    recovery_id: Option<String>,
}
async fn runtime_sessions(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<RuntimeSessionsQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let runtimes = json!({"gui":ctx.runtimes.available("gui"),"dsh":ctx.runtimes.available("dsh")});
    if matches!(query.runtimes_only.as_deref(), Some("1" | "true")) {
        return Ok(Json(json!({"sessions": [], "runtimes": runtimes})));
    }
    tokio::task::spawn_blocking(move || {
        let publisher = query.runtime.as_deref() == Some("gui") && query.projection.as_deref() == Some("publication");
        let mut snapshots = if publisher {
            ctx.runtimes.gui_publications()
        } else {
            let live_only = matches!(query.live_only.as_deref(), Some("1" | "true"));
            let mut rows = ctx.runtimes.directory(query.runtime.as_deref(), live_only);
            super::project_ctx_sessions(&ctx, &mut rows);
            rows
        };
        let mut result = json!({"runtimes":runtimes});
        result["sessions"] = serde_json::Value::Array(snapshots.iter_mut().map(|s| s["dto"].take()).collect());
        if !publisher {
            let archives = hub.reconcile_archive_visibility()?.ids.clone();
            if let Some(key) = query.recovery_id.as_deref() {
                if let Some(rows) = result["sessions"].as_array_mut() {
                    rows.retain_mut(|row| {
                        let matched = row["runtime"] == "dsh"
                            && ["runtime_session_id", "native_thread_id", "session_uuid"].iter()
                                .any(|field| row[*field].as_str() == Some(key));
                        if matched && (row["archived"] == true || row["runtime_session_id"].as_str().is_some_and(|id| archives.contains(id))) {
                            row["status"] = json!("exited");
                        }
                        matched
                    });
                }
            } else {
                super::session_visibility::filter_archived(&mut result, &archives);
            }
            if query.projection.as_deref() == Some("desktop") {
                result["archive_filtered"] = json!(true);
            }
        }
        Ok(Json(result))
    }).await.map_err(anyhow::Error::from)?
}

async fn cloud_status(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).status()))
}
/// Pushes the status on connect and again on each change it makes.
async fn cloud_status_ws(State(hub): State<Arc<Hub>>, h: HeaderMap, ws: WebSocketUpgrade) -> Result<Response> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let manager=crate::cloud_sync::CloudSyncManager::new(ctx);
    Ok(ws.on_upgrade(move |socket| stream_cloud_status(manager, socket)))
}
async fn stream_cloud_status(manager: crate::cloud_sync::CloudSyncManager, mut socket: WebSocket) {
    let mut changes=manager.subscribe_status();
    let mut sent=String::new();
    loop {
        let status=serde_json::to_string(&manager.status()).unwrap_or_default();
        if status!=sent {
            if socket.send(WsMessage::Text(status.clone())).await.is_err() { return }
            sent=status;
        }
        tokio::select! {
            changed=changes.changed() => if changed.is_err() { return },
            message=socket.recv() => match message { Some(Ok(WsMessage::Close(_)))|Some(Err(_))|None => return, _ => {} },
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudPair { server_url:String }
async fn cloud_pair(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudPair>) -> Result<Json<crate::cloud_sync::CloudPairingPayload>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).configure_and_create_pairing(input.server_url).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}

#[derive(Deserialize)]
struct RuntimeHistory { after_seq: Option<u64>, id:u64, from:Option<u64>, limit:Option<usize>, wait_ms:Option<u64> }
async fn runtime_history(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<RuntimeHistory>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(query.wait_ms.unwrap_or(0).min(10_000));
    // Subscribe before the durable read; broadcast is only a wake-up hint.
    // A lagged subscriber rereads the cursor rather than dropping messages.
    let mut wake = ctx.bus.subscribe();
    loop {
        let native = ctx.sessions.lock().contains_key(&query.id);
        let from = query.from.unwrap_or(0);
        let limit = query.limit.unwrap_or(10000);
        let events = if native {
            json!(ctx.bus.history_for(query.id, from, limit, query.after_seq))
        } else {
            json!(ctx.runtimes.history(query.id, from, limit)?)
        };
        if events.as_array().is_some_and(|rows| !rows.is_empty()) || tokio::time::Instant::now() >= deadline {
            let mut result = json!({"events":events});
            if let Some(dto) = ctx.runtimes.snapshot(query.id) {
                result["queued_inputs"] = dto["queued_inputs"].clone();
            }
            if let Some(status) = super::pa_local::compact_status(&hub, query.id) {
                result["compact_status"] = status;
            }
            return Ok(Json(result));
        }
        loop {
            match tokio::time::timeout_at(deadline, wake.recv()).await {
                Ok(Ok(event)) if event.session_id != query.id => continue,
                _ => break,
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudActivation { backend_id:String }
async fn cloud_activate(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudActivation>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).activate_backend(&input.backend_id).map_err(|e|Error(StatusCode::BAD_REQUEST,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudRemoveWorker { worker_id:String }
async fn cloud_remove_worker(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudRemoveWorker>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).remove_worker(&input.worker_id).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudBackend {name:String,server_url:String,ssh_host:String,ssh_port:u16,remote_port:u16,deployment_kind:String,remote_deploy_dir:Option<String>}
async fn cloud_backend(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudBackend>) -> Result<Json<crate::cloud_sync::CloudBackendSummary>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).upsert_managed_backend(input.name,input.server_url,input.ssh_host,input.ssh_port,input.remote_port,input.deployment_kind,input.remote_deploy_dir).map_err(|e|Error(StatusCode::BAD_REQUEST,e))?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudAccountCode { server_url:String, email:String }
async fn cloud_account_code(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudAccountCode>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let expires_in=crate::cloud_sync::CloudSyncManager::new(ctx).account_send_code(input.server_url,input.email).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"expires_in":expires_in})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudAccountSignIn { code:String }
async fn cloud_account_sign_in(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudAccountSignIn>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_sign_in(input.code).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
async fn cloud_account_sign_out(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudActivation>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_sign_out(&input.backend_id).map_err(|e|Error(StatusCode::BAD_REQUEST,e))?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudServer { server_url:String }
async fn cloud_account_methods(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudServer>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let methods=crate::cloud_sync::CloudSyncManager::new(ctx).account_login_methods(input.server_url).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"methods":methods})))
}
async fn cloud_account_default_relay(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    let url = std::env::var("KODE_RELAY_URL")
        .ok()
        .or_else(|| kode_core::config::Config::load().account.relay_url)
        .map(|u| u.trim().to_string())
        .unwrap_or_default();
    Ok(Json(json!({"server_url": url})))
}
async fn cloud_account_linked(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let linked=crate::cloud_sync::CloudSyncManager::new(ctx).account_linked_methods().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"linked":linked})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PalmxStart { server_url:Option<String>, purpose:crate::cloud_sync::PalmxPurpose }
async fn cloud_palmx_start(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PalmxStart>) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palmx_start(input.server_url,input.purpose).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
async fn cloud_palmx_poll(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palmx_poll().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
async fn cloud_palmx_cancel(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    crate::cloud_sync::CloudSyncManager::new(ctx).palmx_cancel().await;
    Ok(Json(json!({})))
}
async fn cloud_palmx_unbind(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    crate::cloud_sync::CloudSyncManager::new(ctx).palmx_unbind().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"linked":[]})))
}
async fn cloud_account_profile(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_profile().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
async fn cloud_account_devices(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<crate::remote_devices::Request>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::remote_devices::call(&crate::cloud_sync::CloudSyncManager::new(ctx),input).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountName { name:String }
async fn cloud_account_name(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<AccountName>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_set_name(input.name).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PalmSignIn { server_url:String, session_id:String }
async fn cloud_palm_sign_in(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PalmSignIn>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palm_sign_in(input.server_url,input.session_id).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PalmStart { server_url:String }
async fn cloud_palm_start(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PalmStart>) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palm_handoff_start(input.server_url).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
async fn cloud_palm_poll(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palm_handoff_poll().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
async fn cloud_palm_cancel(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    crate::cloud_sync::CloudSyncManager::new(ctx).palm_handoff_cancel().await;
    Ok(Json(json!({})))
}

#[derive(serde::Serialize)]
struct IntegrationStatus {
    #[serde(flatten)]
    settings: super::integrations::Settings,
    kode_version: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_delegation_trigger_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegation_auto_scope: Option<super::integrations::DelegationAutoScope>,
    #[serde(rename = "memoryConfig", skip_serializing_if = "Option::is_none")]
    memory_config: Option<serde_json::Value>,
}

#[derive(serde::Serialize)]
struct IntegrationConfigured {
    #[serde(flatten)]
    settings: super::integrations::Settings,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegation_auto_scope: Option<super::integrations::DelegationAutoScope>,
}

#[derive(Deserialize)]
struct IntegrationQuery {
    delegation: Option<bool>,
    caller_session: Option<String>,
}

async fn integration_status(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<IntegrationQuery>) -> Result<Json<IntegrationStatus>> {
    let source = match auth(&hub, &h)? {
        Principal::Admin => query.caller_session,
        Principal::Session(source) => Some(source),
    };
    let mut settings = super::integrations::settings(&hub)?;
    // Session MCP reads this endpoint even with messaging turned off.
    // An unqualified owner request must always see the global settings.
    let memory_config = if let Some(source) = source {
        let bot = super::ext::session_tools::session_owner(&hub, &source)?;
        let policy = super::bots::memory_policy(bot.as_ref(), settings.memory_enabled);
        settings.memory_enabled = policy.enabled;
        Some(json!(policy))
    } else {
        None
    };
    let policy = if query.delegation == Some(false) {
        None
    } else {
        match settings.delegation_policy(&hub).await {
            Ok(policy) => Some(policy),
            Err(error) => {
                // Other integrations still work offline. Never use a worker's old rule.
                tracing::debug!(%error, "delegation settings unavailable");
                None
            }
        }
    };
    let (prompt, default_delegation_trigger_prompt, delegation_auto_scope) = policy
        .map(|policy| (policy.prompt, Some(policy.default_prompt), Some(policy.auto_scope)))
        .unwrap_or_default();
    settings.delegation_trigger_prompt = prompt;
    Ok(Json(IntegrationStatus {
        settings,
        kode_version: env!("CARGO_PKG_VERSION"),
        default_delegation_trigger_prompt,
        delegation_auto_scope,
        memory_config,
    }))
}
// Git runs synchronously, so every worktree call leaves the async executor.
async fn worktree_call(hub: Arc<Hub>, h: &HeaderMap, call: impl FnOnce(&Hub) -> anyhow::Result<serde_json::Value> + Send + 'static) -> Result<Json<serde_json::Value>> {
    admin(&hub, h)?;
    Ok(Json(tokio::task::spawn_blocking(move || call(&hub)).await.map_err(anyhow::Error::from)??))
}
#[derive(Deserialize)]
struct WorktreeQuery {
    #[serde(flatten)]
    scan: super::worktrees::ScanQuery,
    force: Option<String>,
    refresh: Option<String>,
}
async fn worktrees_scan(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<WorktreeQuery>) -> Result<Json<serde_json::Value>> {
    let force = [query.force, query.refresh].iter().any(|flag| matches!(flag.as_deref(), Some("true" | "1")));
    worktree_call(hub.clone(), &h, move |_| super::worktrees::scan_http(&hub, &query.scan, force)).await
}
async fn worktrees_create(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::worktrees::CreateInput>) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, move |hub| super::worktrees::create(hub, input)).await
}
async fn worktrees_set(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::worktrees::SetInput>) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, move |hub| super::worktrees::set(hub, input)).await
}
async fn worktrees_adopt(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::worktrees::AdoptInput>) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, move |hub| super::worktrees::adopt(hub, input)).await
}
async fn worktrees_migrate_workspaces(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, |hub| super::worktrees::fold_registered_workspaces(hub)).await
}
async fn worktrees_policy(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::worktrees::PolicyInput>) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, move |hub| super::worktrees::policy(hub, input)).await
}
async fn worktrees_sync_primary(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::worktrees::SyncInput>) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, move |hub| super::worktrees::sync_primary(hub, input)).await
}
async fn worktrees_cleanup(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::worktrees::CleanupInput>) -> Result<Json<serde_json::Value>> {
    worktree_call(hub, &h, move |hub| super::worktrees::cleanup(hub, input)).await
}
async fn integration_configure(State(hub): State<Arc<Hub>>, h: HeaderMap,Json(value):Json<super::integrations::Change>)->Result<Json<IntegrationConfigured>> {
    admin(&hub,&h)?;
    let mut settings = super::integrations::change(&hub,value)?;
    let delegation_auto_scope = if super::agent_authority::node(&hub)?.is_some() {
        settings.delegation_trigger_prompt.clear();
        None
    } else {
        Some(super::integrations::delegation_auto_scope(&hub)?)
    };
    Ok(Json(IntegrationConfigured { settings, delegation_auto_scope }))
}

/// Shared lifecycle view / prune dry-run. `node` proxies the very same engine
/// through the existing node directory (local/direct/SSH/cloud dispatch).
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct LifecycleRequest {
    node: Option<String>,
    apply: bool,
    purge: bool,
    release: bool,
    cleanup_worktrees: bool,
}
impl Default for LifecycleRequest {
    fn default() -> Self {
        Self { node: None, apply: false, purge: false, release: false, cleanup_worktrees: false }
    }
}
async fn lifecycle_preview(hub: &Arc<Hub>, node: Option<&str>) -> Result<Json<serde_json::Value>> {
    if let Some(node) = node {
        let ctx = hub.ctx.upgrade().ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "backend stopping".into()))?;
        let (info, value) = crate::node_directory::node_json(
            &ctx, Some(hub), node, axum::http::Method::GET,
            "/api/v1/messaging/session-lifecycle", None, None,
        ).await.map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
        return Ok(Json(json!({"node":info,"preview":value})));
    }
    let clone = hub.clone();
    Ok(Json(tokio::task::spawn_blocking(move || -> Result<serde_json::Value> {
        let snapshot = super::session_lifecycle::preview(&clone, crate::now_ms())?;
        let planned = super::session_lifecycle::plan(
            &snapshot.sessions, &snapshot.policy, crate::now_ms(),
            super::session_lifecycle::Mode::DryRun,
        );
        Ok(json!({
            "settings": super::integrations::settings(&clone)?,
            "policy": snapshot.policy,
            "plan": planned,
            "tree": planned.tree,
        }))
    }).await.map_err(anyhow::Error::from)??))
}
async fn session_lifecycle_status(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<LifecycleRequest>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    lifecycle_preview(&hub, query.node.as_deref()).await
}
async fn session_lifecycle_tree(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let tree = tokio::task::spawn_blocking(move || super::session_lifecycle::inventory_tree(&hub, crate::now_ms()))
        .await.map_err(anyhow::Error::from)??;
    Ok(Json(json!({"tree":tree})))
}
async fn session_lifecycle_change(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<LifecycleRequest>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !input.apply {
        return lifecycle_preview(&hub, input.node.as_deref()).await;
    }
    if let Some(node) = input.node.as_deref() {
        let ctx = hub.ctx.upgrade().ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "backend stopping".into()))?;
        let body = json!({"apply":true,"purge":input.purge,"release":input.release,"cleanup_worktrees":input.cleanup_worktrees});
        let (info, value) = crate::node_directory::node_json(
            &ctx, Some(&hub), node, axum::http::Method::POST,
            "/api/v1/messaging/session-lifecycle", None, Some(body),
        ).await.map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
        return Ok(Json(json!({"node":info,"result":value})));
    }
    let mode = if input.purge { super::session_lifecycle::Mode::Purge } else { super::session_lifecycle::Mode::Apply };
    let release = input.release;
    let cleanup = input.cleanup_worktrees;
    let blocking_hub = hub.clone();
    let mut result = tokio::task::spawn_blocking(move || {
        super::session_lifecycle::execute(&blocking_hub, mode, release, cleanup)
    }).await.map_err(anyhow::Error::from)??;
    if release && mode.writes() {
        if let Some(ctx) = hub.ctx.upgrade() {
            let effects = result["effects"].as_array().cloned().unwrap_or_default();
            result["released"] = json!(super::session_lifecycle::release_processes(&ctx, &effects).await);
        }
    }
    Ok(Json(result))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemoryTool {name:String,arguments:serde_json::Value}
async fn memory_tool(State(hub): State<Arc<Hub>>, h: HeaderMap,Json(input):Json<MemoryTool>)->Result<Json<serde_json::Value>> {
    let source=match auth(&hub,&h)? {Principal::Admin=>"owner".into(),Principal::Session(source)=>source};
    let shared_proposal = input.name == "memory_propose"
        && input.arguments["scope"] == "shared" && input.arguments["force"] != true;
    let mut output = super::integrations::tool(&hub, &source, &input.name, input.arguments).await?;
    if shared_proposal && super::ext::session_tools::session_owner(&hub, &source).ok().flatten().is_some() {
        output["scope_hint"] = json!("Shared scope was explicitly requested. Prefer project:* for project-specific facts and bot:* for partner-specific facts. Use shared for knowledge that applies across projects.");
    }
    Ok(Json(output))
}
fn valid_memory_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
async fn memory_git_status(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::integrations::memory_git_status(&hub).await?))
}

async fn memory_git_configure(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<super::integrations::MemoryGitOptions>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::integrations::memory_git_configure(&hub, input).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemoryGitSync {
    #[serde(default)]
    pull_only: bool,
}

async fn memory_git_sync(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<MemoryGitSync>,
) -> Result<Json<kode_memory::SyncReport>> {
    admin(&hub, &h)?;
    Ok(Json(super::integrations::memory_git_sync(&hub, input.pull_only).await?))
}

#[derive(Deserialize)]
struct MemoryPendingQuery {
    scope: Option<String>,
}
async fn memory_pending_list(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<MemoryPendingQuery>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::integrations::memory_pending(&hub, query.scope.as_deref()).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemoryReviewRequest {
    verdict: super::integrations::ReviewVerdict,
}
async fn memory_pending_review(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<MemoryReviewRequest>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(super::integrations::memory_review(&hub, &id, input.verdict).await?))
}
#[derive(Deserialize)]
struct MemoryFactsQuery {
    q: Option<String>,
    scope: Option<String>,
    limit: Option<usize>,
    graph: Option<String>,
}
async fn memory_facts_list(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<MemoryFactsQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let max_limit = if query.graph.as_deref() == Some("1") {
        1000
    } else {
        100
    };
    Ok(Json(
        super::integrations::memory_facts(
            &hub,
            query.q.as_deref(),
            query.scope.as_deref(),
            query.limit.unwrap_or(50).clamp(1, max_limit),
        )
        .await?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemoryDeprecateRequest {
    #[serde(default)]
    reason: String,
}
async fn memory_fact_verify(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(super::integrations::memory_verify(&hub, &id).await?))
}
async fn memory_fact_deprecate(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<MemoryDeprecateRequest>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(
        super::integrations::memory_deprecate(&hub, &id, &input.reason).await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NativeResolution { native_id:u64, process_id:u64 }
async fn resolve_native(State(hub):State<Arc<Hub>>,h:HeaderMap,Json(input):Json<NativeResolution>)->Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    if input.process_id == u64::from(std::process::id())
        && ctx.sessions.lock().contains_key(&input.native_id)
    {
        return native_credential(State(hub), h, Path(input.native_id)).await;
    }
    let id=ctx.runtimes.shared_identities().iter().find(|row|row["dto"]["runtime"]=="gui" && row["dto"]["native_runtime_id"]==input.native_id && row["dto"]["native_process_id"]==input.process_id).and_then(|row|row["local_id"].as_u64()).ok_or_else(||Error(StatusCode::NOT_FOUND,"GUI session has not published yet".into()))?;
    native_credential(State(hub),h,Path(id)).await
}

async fn runtime_release(State(hub):State<Arc<Hub>>,h:HeaderMap,Json(input):Json<RuntimeClaim>)->Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    ctx.runtimes.release(&input.runtime,&input.boot_id)?;Ok(Json(json!({"ok":true})))
}

async fn agent_versions(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Json(request): Json<super::agent_updates::Request>,
) -> Result<Json<std::collections::HashMap<String, super::agent_updates::Status>>> {
    admin(&hub, &headers)?;
    Ok(Json(hub.agent_updates.execute(&hub, request).await?))
}

#[derive(Deserialize)]
struct AgentHubQuery {
    logo: Option<String>,
    package: Option<usize>,
}
async fn agent_hub(State(hub):State<Arc<Hub>>, h:HeaderMap, Query(query):Query<AgentHubQuery>)->Result<Response>{
    admin(&hub,&h)?;
    if let Some(source_id) = query.logo {
        let owner = hub.clone();
        let package = query.package.unwrap_or(0);
        let result = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let state = super::extensions::state(&owner)?;
            let source = state["sources"].as_array().and_then(|rows| rows.iter().find(|row| row["id"].as_str() == Some(&source_id))).ok_or_else(|| anyhow::anyhow!("source not found"))?;
            super::extension_files::logo(&owner.extensions.root, source, package)
        }).await.map_err(anyhow::Error::from)?;
        let (bytes, mime) = result.map_err(|_| Error(StatusCode::NOT_FOUND, "logo unavailable".into()))?;
        return Ok(([
            ("content-type", mime),
            ("cache-control", "private, max-age=60"),
            ("x-content-type-options", "nosniff"),
        ], bytes).into_response())
    }
    let agents = match super::agent_authority::node(&hub)? {
        Some(_) => Some(super::agent_authority::document(&hub).await?),
        None => None,
    };
    Ok(Json(tokio::task::spawn_blocking(move||hub.extensions.view_with_agents(&hub,agents.as_ref())).await.map_err(anyhow::Error::from)??).into_response())
}
async fn change_agent_hub(State(hub):State<Arc<Hub>>, h:HeaderMap, Json(input):Json<serde_json::Value>)->Result<Json<serde_json::Value>>{
    admin(&hub,&h)?;
    if matches!(input["action"].as_str(), Some("mcp-status" | "mcp-login")) {
        return Ok(Json(super::extension_auth::execute(&hub, &input).await?));
    }
    let agents = match super::agent_authority::node(&hub)? {
        Some(_) if input["action"] != "power" => Some(super::agent_authority::document(&hub).await?),
        _ => None,
    };
    Ok(Json(tokio::task::spawn_blocking(move||hub.extensions.change_with_agents(&hub,input,agents.as_ref())).await.map_err(anyhow::Error::from)??))
}
async fn handoff(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<super::handoff::Request>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if input.brief.is_some() || input.history.is_some() {
        return Err(Error(StatusCode::BAD_REQUEST, "use the handoff endpoint for prepared context".into()));
    }
    Ok(Json(super::handoff::execute(hub, input).await?))
}

async fn handoff_history(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<super::handoff::Request>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if input.history.is_none() || input.brief.is_some() {
        return Err(Error(StatusCode::BAD_REQUEST, "handoff history required".into()));
    }
    Ok(Json(super::handoff::execute(hub, input).await?))
}

async fn handoff_pending(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(source): Query<super::handoff::Source>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::handoff::pending(&hub, source)?))
}

async fn handoff_retry(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<super::handoff::Retry>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::handoff::retry(hub, input).await?))
}

async fn handoff_skill(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<super::handoff::Request>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if input.brief.is_none() || input.history.is_some() {
        return Err(Error(StatusCode::BAD_REQUEST, "handoff brief required".into()));
    }
    Ok(Json(super::handoff::execute(hub, input).await?))
}

async fn delivery(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    // Reuse the participant visibility check, without changing the strict Message DTO.
    let Json(message) = message(State(hub.clone()), h, Path(id.clone())).await?;
    let local = message.target.node_id == hub.node_id();
    let record = if local {
        hub.store.delivery(&id)?
    } else {
        hub.store.delivery_mirror(&id)?
    };
    Ok(Json(
        json!({"delivery":record,"scope":if local {"execution_host"} else {"remote_mirror"},"execution_node":message.target.node_id}),
    ))
}
async fn observe_delivery(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<super::delivery::Observation>,
) -> Result<Json<super::delivery::Record>> {
    owner(&hub, &h, &input.session_id)?;
    Ok(Json(hub.observe_delivery(&id, input)?))
}
#[derive(Deserialize, Default)]
struct DeliveryCursor {
    #[serde(default)]
    after: String,
}
async fn pending_deliveries(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Query(cursor): Query<DeliveryCursor>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    let records = hub.store.pending_deliveries(&id, &cursor.after)?;
    let next = if records.len() == 200 {
        records.last().map(|r| r.message_id.clone())
    } else {
        None
    };
    Ok(Json(json!({"deliveries":records,"next":next})))
}

async fn cancellation(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let _ = message(State(hub.clone()), h, Path(id.clone())).await?;
    Ok(Json(json!({"cancellation":hub.cancellation(&id)?})))
}
async fn request_cancellation(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<super::cancellation::Record>> {
    let m = hub
        .store
        .get(&id)?
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown message".into()))?;
    owner(&hub, &h, &m.source.session_id)?;
    Ok(Json(hub.request_cancellation(&id)?))
}
async fn report_cancellation(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(report): Json<super::cancellation::Report>,
) -> Result<Json<super::cancellation::Record>> {
    owner(&hub, &h, &report.session_id)?;
    Ok(Json(hub.report_cancellation(&id, report)?))
}
async fn pending_cancellations(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Query(cursor): Query<DeliveryCursor>,
) -> Result<Json<serde_json::Value>> {
    owner(&hub, &h, &id)?;
    let records = hub.pending_cancellations(&id, &cursor.after)?;
    let next = if records.len() == 200 {
        records.last().map(|r| r.message_id.clone())
    } else {
        None
    };
    Ok(Json(json!({"cancellations":records,"next":next})))
}

use kode_memory::runtime_context::{AutoDigest, kode_locale, normalize_locale, save_kode_locale};

fn digest_config_view(hub: &Hub) -> serde_json::Value {
    let config = AutoDigest::load();
    let mut view = json!(config);
    view["pa_private_sessions"] = json!(super::pa_local::private_session_ids(hub));
    view["effective_content_locale"] = json!(config.content_locale());
    view["kode_locale"] = json!(kode_locale());
    view
}

async fn digest_config(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(digest_config_view(&hub)))
}

async fn save_digest(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(mut input): Json<serde_json::Value>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if let Some(fields) = input.as_object_mut() {
        fields.remove("pa_private_sessions");
        fields.remove("effective_content_locale");
        fields.remove("kode_locale");
    }
    let input: AutoDigest = serde_json::from_value(input)
        .map_err(|error| Error(StatusCode::UNPROCESSABLE_ENTITY, error.to_string()))?;
    tokio::task::spawn_blocking(move || input.save()).await.map_err(anyhow::Error::from)??;
    Ok(Json(digest_config_view(&hub)))
}

async fn save_memory_locale(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    input: std::result::Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    super::agent_authority::require_local_owner(&hub)?;
    let Json(input) = input.map_err(|error| Error(StatusCode::BAD_REQUEST, error.body_text()))?;
    let locale = match input.as_object().filter(|fields| fields.len() == 1).and_then(|fields| fields.get("locale")) {
        Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(locale)) => Some(
            normalize_locale(locale).ok_or_else(|| Error(StatusCode::BAD_REQUEST, "Invalid Kode locale".into()))?,
        ),
        _ => return Err(Error(StatusCode::BAD_REQUEST, "Invalid Kode locale".into())),
    };
    Ok(Json(tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        save_kode_locale(locale.as_deref())?;
        Ok(json!({
            "kode_locale": kode_locale(),
            "effective_content_locale": AutoDigest::load().content_locale(),
        }))
    }).await.map_err(anyhow::Error::from)??))
}

async fn run_digest(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::integrations::digest::Request>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::integrations::digest::run(&hub, input).await?))
}
