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

mod memory;
mod runtime_cloud;
mod workbench;

use memory::*;
use runtime_cloud::*;
use workbench::*;
pub(crate) use workbench::mobile_bot_roster;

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
        .route(super::mcp_auth_broker::BROKER_API_PATH, post(mcp_broker))
        .route(super::mcp_auth_broker::CALLBACK_PATH, get(mcp_broker_oauth_callback))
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
async fn mcp_broker(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(
        super::mcp_auth_broker::execute_admin_action(&hub, &h, body).await?,
    ))
}
async fn mcp_broker_oauth_callback(
    State(hub): State<Arc<Hub>>,
    Query(query): Query<super::mcp_auth_broker::OAuthCallbackQuery>,
) -> Response {
    super::mcp_auth_broker::oauth_callback_response(&hub, query).await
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
    #[serde(default)]
    include_archived: bool,
}

async fn directory(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<DirectoryQuery>,
) -> Result<Json<serde_json::Value>> {
    auth(&hub, &h)?;
    let sessions = hub.directory()?;
    let metadata = if query.workspace_metadata {
        Some((
            super::memory_routing::Routing::new(&hub, &crate::resolve_memory_root()),
            hub.store.shared_document("workspaces")?,
        ))
    } else {
        None
    };
    let rows: Vec<_> = sessions.into_iter().filter(|row| query.include_archived || !row.archived).map(|session| {
        let mut row = json!(session);
        row["archived"] = json!(session.archived);
        if let Some((routing, workspaces)) = metadata.as_ref() {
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
    let messages=hub.claim_for_runtime(&id,options.queued_messages)?.into_iter()
        .map(|m|super::pa_local::system_input::delivery(&hub,&m,json!(m))).collect::<Vec<_>>();
    Ok(Json(json!({"messages":messages})))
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
