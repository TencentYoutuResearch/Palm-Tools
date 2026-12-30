//! Extension API `kode.api/v1` (`/api/ext/v1`). Extensions call it with a
//! scoped token minted by their host; the admin token never leaves Kode.
//! Sessions run in the GUI runtime and are reached through the existing
//! runtime mailbox. Turn events are derived from the durable runtime log and
//! pushed over SSE, so no extension polls.
mod projector;
pub(super) mod pa_audit;
mod store;
pub(super) mod pa_decision_journal;
mod tools;
mod fswatch;
mod ui;
pub(super) mod attention;
mod progress;
pub(super) mod relay;
mod role_eval;
pub(super) mod schedule;
mod scheduler;
mod remote_watch;
mod policy;
mod orchestration_tools;
pub(crate) mod session_tools;
mod proposals;
pub(crate) mod tasks;
mod watch_spec;
pub(crate) mod watches;
#[cfg(test)]
mod tests;

use super::{model::valid_id, Hub};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event as SseEvent, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, post},
    Json, Router,
};
use futures_util::Stream;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    convert::Infallible,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

pub const API_VERSION: u32 = 1;

/// Capabilities an extension manifest may request for this API. Hosts reject
/// unknown names so a typo never silently grants nothing.
pub const CAPABILITIES: &[&str] = &[
    "sessions.read",
    "sessions.create",
    "sessions.input",
    "sessions.interrupt",
    "events.subscribe",
    "bots.read",
    "ui.notify",
    "tools.provide",
    "events.publish",
];

const FEATURES: &[&str] = &[
    "sessions",
    "initial_input",
    "turn_lifecycle",
    "events.stream",
    "bots",
    "ui.notify",
    "agent_tools",
    "events.publish",
    "bot_watches",
    "bot_tasks",
    "bot_schedules",
    kode_protocol::FEATURE_PROTOCOL_SCHEMA,
    kode_protocol::FEATURE_STREAM_HEARTBEAT,
    kode_protocol::FEATURE_STREAM_MISSED,
    kode_protocol::FEATURE_SEQ_HISTORY,
];
const MAX_LABELS: usize = 16;
const MAX_META_BYTES: usize = 16 * 1024;
const FINAL_MESSAGE_CHARS: usize = 16_000;
const INITIAL_INPUT_TIMEOUT: Duration = Duration::from_secs(90);

impl Hub {
    pub(crate) fn hosted_create_state(&self, key: &str) -> anyhow::Result<Option<Value>> {
        self.ext.store.state(key)
    }

    pub(crate) fn save_hosted_create_state(&self, key: &str, state: &Value) -> anyhow::Result<()> {
        self.ext.store.set_state(key, state)
    }
}

pub struct Gateway {
    pub(super) store: store::Store,
    notification_gate: parking_lot::Mutex<()>,
    latest: tokio::sync::watch::Sender<u64>,
    pub(super) approval_gate: parking_lot::Mutex<()>,
    stop_tx: tokio::sync::watch::Sender<bool>,
    stopped: AtomicBool,
    wake: tokio::sync::Notify,
    grace: Duration,
    ui: ui::Feed,
    tools: tools::Tools,
    watches: watches::Signals,
}

impl Gateway {
    pub fn open(path: &std::path::Path) -> anyhow::Result<Self> {
        Ok(Self::with_store(
            store::Store::open(path)?,
            projector::COMPLETION_GRACE,
        ))
    }

    fn with_store(store: store::Store, grace: Duration) -> Self {
        let (latest, _) = tokio::sync::watch::channel(store.latest_seq());
        let (stop_tx, _) = tokio::sync::watch::channel(false);
        let tools = tools::Tools::default();
        for (key, value) in store.states_with_prefix("tools:").unwrap_or_default() {
            if let Ok(defs) = serde_json::from_value(value) {
                tools.set(&key["tools:".len()..], defs);
            }
        }
        Self {
            store,
            notification_gate: Default::default(),
            latest,
            approval_gate: Default::default(),
            stop_tx,
            stopped: AtomicBool::new(false),
            wake: Default::default(),
            grace,
            ui: Default::default(),
            tools,
            watches: Default::default(),
        }
    }

    pub(super) fn stop_signal(&self) -> tokio::sync::watch::Receiver<bool> {
        self.stop_tx.subscribe()
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.stop_tx.send(true);
        self.wake.notify_waiters();
        self.watches.wake.notify_waiters();
    }

    fn append(&self, session: u64, kind: &str, payload: Value) -> anyhow::Result<store::Event> {
        let event = self.store.append(session, kind, &payload)?;
        self.latest.send_replace(event.seq);
        Ok(event)
    }
}

#[derive(Debug)]
pub(crate) struct Error(pub(crate) StatusCode, pub(crate) String);
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for Error {
    fn from(e: anyhow::Error) -> Self {
        Self(StatusCode::BAD_REQUEST, e.to_string())
    }
}
type Result<T> = std::result::Result<T, Error>;

fn bearer(headers: &HeaderMap) -> Result<&str> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| Error(StatusCode::UNAUTHORIZED, "unauthorized".into()))
}

fn ctx(hub: &Hub) -> Result<Arc<crate::Ctx>> {
    hub.ctx
        .upgrade()
        .ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "backend stopping".into()))
}

fn admin(hub: &Hub, headers: &HeaderMap) -> Result<()> {
    let token = bearer(headers)?;
    if crate::constant_eq(token, &ctx(hub)?.token) {
        Ok(())
    } else {
        Err(Error(
            StatusCode::FORBIDDEN,
            "administrator required".into(),
        ))
    }
}

struct Caller {
    extension: String,
    capabilities: Vec<String>,
}
impl Caller {
    fn require(&self, capability: &str) -> Result<()> {
        if self.capabilities.iter().any(|c| c == capability) {
            Ok(())
        } else {
            Err(Error(
                StatusCode::FORBIDDEN,
                format!("capability {capability} not granted"),
            ))
        }
    }
}

fn caller(hub: &Hub, headers: &HeaderMap) -> Result<Caller> {
    let grant = hub
        .ext
        .store
        .principal(bearer(headers)?)?
        .ok_or_else(|| Error(StatusCode::UNAUTHORIZED, "unauthorized".into()))?;
    Ok(Caller {
        extension: grant.extension,
        capabilities: grant.capabilities,
    })
}

/// The caller's own session, or 404 so foreign ids reveal nothing.
fn owned(hub: &Hub, caller: &Caller, id: u64) -> Result<store::Owned> {
    hub.ext
        .store
        .owner(id)?
        .filter(|o| o.extension == caller.extension)
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown session".into()))
}

fn request_id(extension: &str, key: &str, suffix: &str) -> String {
    format!(
        "ext.{}{suffix}",
        &store::digest(&format!("{extension}\n{key}"))[..48]
    )
}

pub(super) fn router(hub: Arc<Hub>) -> Router {
    Router::new()
        .route("/api/v1/messaging/extensions/grants", post(grant))
        .route(
            "/api/v1/messaging/extensions/grants/:extension",
            delete(revoke),
        )
        .route("/api/ext/v1/hello", get(hello))
        .route("/api/ext/v1/schema", get(schema))
        .route("/api/ext/v1/sessions", get(list).post(create))
        .route("/api/ext/v1/sessions/:id", get(read))
        .route("/api/ext/v1/sessions/:id/input", post(input))
        .route("/api/ext/v1/sessions/:id/interrupt", post(interrupt))
        .route("/api/ext/v1/sessions/:id/meta", post(update_meta))
        .route("/api/ext/v1/bots", get(list_bots))
        .route("/api/ext/v1/ui/badge", post(ui::badge))
        .route("/api/ext/v1/ui/notify", post(ui::notify))
        .route("/api/v1/messaging/extensions/ui/stream", get(ui::stream))
        .route("/api/v1/messaging/extensions/tools", get(tools::list))
        .route("/api/v1/messaging/extensions/tools/call", post(tools::call))
        .route("/api/v1/messaging/session-tools", get(session_tools::list))
        .route("/api/v1/messaging/session-tools/catalog", get(session_tools::catalog))
        .route("/api/v1/messaging/session-tools/call", post(session_tools::call))
        .route("/api/ext/v1/tools/next", get(tools::next))
        .route("/api/ext/v1/tools/:id/result", post(tools::result))
        .route("/api/ext/v1/events", get(events))
        .route("/api/ext/v1/events/stream", get(stream))
        .route("/api/ext/v1/events/publish", post(watches::publish))
        .route("/api/v1/messaging/workbench/watches", get(watches::list).post(watches::change))
        .route("/api/v1/messaging/workbench/bot-tasks", get(tasks::list).post(tasks::change))
        .route("/api/v1/messaging/workbench/notify-main", post(tasks::notify_main))
        .route("/api/v1/messaging/evolution/roles", get(role_eval::list))
        .route("/api/v1/messaging/workbench/progress", get(progress::progress))
        .route("/api/v1/messaging/workbench/events", post(watches::workbench_publish))
        .with_state(hub)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrantRequest {
    extension_id: String,
    capabilities: Vec<String>,
    /// Agent tools from the manifest (`contributes.agentTools`).
    #[serde(default)]
    agent_tools: Vec<tools::ToolDef>,
}
async fn grant(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(req): Json<GrantRequest>,
) -> Result<Json<Value>> {
    admin(&hub, &h)?;
    // `kode` names Kode's own notices on the UI feed.
    if !valid_id(&req.extension_id) || req.extension_id == "kode" {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "invalid extension id".into(),
        ));
    }
    if let Some(unknown) = req
        .capabilities
        .iter()
        .find(|c| !CAPABILITIES.contains(&c.as_str()))
    {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            format!("unknown capability {unknown}"),
        ));
    }
    tools::validate(&req.agent_tools)?;
    if !req.agent_tools.is_empty() && !req.capabilities.iter().any(|c| c == "tools.provide") {
        return Err(Error(StatusCode::BAD_REQUEST, "agent tools need the tools.provide capability".into()));
    }
    let token = hub.ext.store.grant(&req.extension_id, &req.capabilities)?;
    // Kept with the grant so a backend restart still knows them.
    hub.ext.store.set_state(&format!("tools:{}", req.extension_id), &serde_json::to_value(&req.agent_tools).map_err(anyhow::Error::from)?)?;
    hub.ext.tools.set(&req.extension_id, req.agent_tools);
    Ok(Json(json!({"token":token,"api_version":API_VERSION})))
}
async fn revoke(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(extension): Path<String>,
) -> Result<Json<Value>> {
    admin(&hub, &h)?;
    hub.ext.store.revoke(&extension)?;
    hub.ext.store.set_state(&format!("tools:{extension}"), &json!([]))?;
    hub.ext.tools.clear(&extension);
    Ok(Json(json!({"revoked":true})))
}

async fn hello(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    let hello = kode_protocol::ProtocolHello::new(API_VERSION)
        .with_node_id(hub.node_id())
        .with_server("rust-bridge", env!("CARGO_PKG_VERSION"))
        .with_features(FEATURES.iter().copied())
        .with_capabilities(caller.capabilities.clone())
        // Pass as `after` to follow events from here without a race.
        .with_event_cursor(hub.ext.store.latest_seq());
    Ok(Json(hello.into_value_with(json!({
        "api_version": API_VERSION,
        "extension_id": caller.extension,
        "runtimes": {"gui": ctx(&hub)?.runtimes.available("gui")},
    }))))
}

async fn schema(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<Value>> {
    let _caller = caller(&hub, &h)?;
    Ok(Json(kode_protocol::schema::protocol_schema()))
}

/// The user's bots as extensions see them: identity and limits, no persona.
async fn list_bots(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("bots.read")?;
    let (_, roster) = super::bots::roster(&hub)?;
    let bots: Vec<Value> = roster
        .bots
        .iter()
        .map(super::bots::Bot::public)
        .collect();
    Ok(Json(json!({"bots":bots})))
}

fn describe(dto: Value, owner: Option<&store::Owned>) -> Value {
    let mut dto = dto;
    dto["ext"] = owner.map(store::Owned::describe).unwrap_or(Value::Null);
    dto
}

#[derive(Deserialize)]
struct ListQuery {
    live_only: Option<u8>,
    owner: Option<String>,
    label: Option<String>,
}
async fn list(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    let ctx = ctx(&hub)?;
    let sessions: Vec<Value> = match q.owner.as_deref().unwrap_or("self") {
        "self" => hub
            .ext
            .store
            .owned_by(&caller.extension)?
            .into_iter()
            .filter(|(_, o)| q.label.as_ref().is_none_or(|l| o.labels.contains(l)))
            .filter_map(|(id, o)| ctx.runtimes.snapshot(id)
                .filter(|dto| q.live_only != Some(1) || dto["status"] != "exited")
                .map(|dto| describe(dto, Some(&o))))
            .collect(),
        "any" => {
            caller.require("sessions.read")?;
            // Explicit all-history inventory remains the default for extensions.
            let snapshots = if q.live_only == Some(1) { ctx.runtimes.directory(None, true) } else { ctx.runtimes.snapshots() };
            let mut result = json!({});
            result["sessions"] = Value::Array(snapshots.into_iter().map(|mut s|s["dto"].take()).collect());
            super::session_visibility::filter_archived(&mut result, &hub.reconcile_archive_visibility()?.ids);
            let Value::Array(rows) = result["sessions"].take() else { return Ok(Json(json!({"sessions":[]}))); };
            let mut sessions = vec![];
            for dto in rows {
                let owner = dto["id"]
                    .as_u64()
                    .map(|id| hub.ext.store.owner(id))
                    .transpose()?
                    .flatten();
                if q.label
                    .as_ref()
                    .is_some_and(|l| !owner.as_ref().is_some_and(|o| o.labels.contains(l)))
                {
                    continue;
                }
                sessions.push(describe(dto, owner.as_ref()));
            }
            sessions
        }
        _ => {
            return Err(Error(
                StatusCode::BAD_REQUEST,
                "owner must be self or any".into(),
            ))
        }
    };
    Ok(Json(json!({"sessions":sessions})))
}

async fn read(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<u64>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    let owner = hub.ext.store.owner(id)?;
    let mine = owner
        .as_ref()
        .is_some_and(|o| o.extension == caller.extension);
    if !mine {
        caller
            .require("sessions.read")
            .map_err(|_| Error(StatusCode::NOT_FOUND, "unknown session".into()))?;
    }
    let dto = ctx(&hub)?
        .runtimes
        .snapshot(id)
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "unknown session".into()))?;
    Ok(Json(describe(dto, owner.as_ref())))
}

fn validate_labels(labels: &[String]) -> Result<()> {
    if labels.len() > MAX_LABELS || labels.iter().any(|l| l.len() > 64 || !valid_id(l)) {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            format!("at most {MAX_LABELS} labels of [A-Za-z0-9-_.:], 64 bytes each"),
        ));
    }
    Ok(())
}
fn validate_meta(meta: &Value) -> Result<()> {
    if serde_json::to_vec(meta).map_or(true, |b| b.len() > MAX_META_BYTES) {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            format!("meta must stay under {MAX_META_BYTES} bytes"),
        ));
    }
    Ok(())
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct CreateRequest {
    /// Run as a bot identified by its id. The bot
    /// decides the Agent, persona, memory scope and permission ceiling.
    #[serde(default)]
    bot: Option<String>,
    #[serde(default)]
    backend_key: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    initial_input: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    meta: Value,
    #[serde(default)]
    parent: Option<u64>,
    idempotency_key: String,
}

/// What the runtime is asked to start, after a bot (if any) is applied.
struct Launch {
    backend_key: String,
    cwd: String,
    model: Option<String>,
    permission_mode: Option<String>,
    persona: Option<String>,
    labels: Vec<String>,
}

fn launch(hub: &Hub, caller: &Caller, req: &CreateRequest) -> Result<Launch> {
    let mut labels = req.labels.clone();
    let Some(bot) = req.bot.as_deref() else {
        let backend_key = req.backend_key.clone().ok_or_else(|| Error(StatusCode::BAD_REQUEST, "backend_key or bot is required".into()))?;
        let cwd = req.cwd.clone().ok_or_else(|| Error(StatusCode::BAD_REQUEST, "cwd is required".into()))?;
        return Ok(Launch { backend_key, cwd, model: req.model.clone(), permission_mode: req.permission_mode.clone(), persona: None, labels });
    };
    caller.require("bots.read")?;
    let (bot, root) = super::bots::resolve(hub, bot).map_err(|e| Error(StatusCode::NOT_FOUND, e.to_string()))?;
    if req.backend_key.as_ref().is_some_and(|key| *key != bot.backend_key) {
        return Err(Error(StatusCode::BAD_REQUEST, "a bot runs its own Agent; omit backend_key".into()));
    }
    let permission = super::bots::effective_permission(req.permission_mode.as_deref(), &bot.permission_ceiling)
        .map_err(|e| Error(StatusCode::FORBIDDEN, e.to_string()))?;
    let cwd = match req.cwd.clone() {
        Some(cwd) => cwd,
        None => super::bot_prompt::prepare_bot_home(hub, &bot, &root)?.to_string_lossy().into_owned(),
    };
    let label = format!("bot:{}", bot.id);
    if !labels.contains(&label) {
        labels.push(label);
        validate_labels(&labels)?;
    }
    Ok(Launch {
        persona: Some(bot.persona_prompt()),
        backend_key: bot.backend_key,
        cwd,
        model: req.model.clone().or(bot.model),
        permission_mode: Some(permission),
        labels,
    })
}

async fn create(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(req): Json<CreateRequest>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("sessions.create")?;
    if !valid_id(&req.idempotency_key) {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid idempotency_key".into()));
    }
    validate_labels(&req.labels)?;
    validate_meta(&req.meta)?;
    if req
        .initial_input
        .as_ref()
        .is_some_and(|t| t.trim().is_empty() || t.len() > super::model::MAX_CONTENT_BYTES)
    {
        return Err(Error(StatusCode::BAD_REQUEST, "initial_input must be non-empty and under 64 KiB".into()));
    }
    if let Some(parent) = req.parent {
        owned(&hub, &caller, parent)?;
    }
    let ctx = ctx(&hub)?;
    let fingerprint = store::digest(&serde_json::to_string(&req).map_err(anyhow::Error::from)?);
    if let Some(prior) = hub
        .ext
        .store
        .begin_request(&caller.extension, &req.idempotency_key, &fingerprint)
        .map_err(|e| Error(StatusCode::CONFLICT, e.to_string()))?
    {
        return Ok(Json(prior));
    }
    let launch = launch(&hub, &caller, &req)?;
    if !ctx.runtimes.available("gui") {
        return Err(Error(StatusCode::SERVICE_UNAVAILABLE, "Open Kode on this computer before creating a session".into()));
    }
    let rid = request_id(&caller.extension, &req.idempotency_key, "");
    let payload = json!({"backend_key":launch.backend_key,"cwd":launch.cwd,"model":launch.model,"permission_mode":launch.permission_mode,"system_prompt":launch.persona});
    let dto = ctx.runtimes.request("gui", None, "create_session", payload, &rid).await?;
    let id = dto["id"]
        .as_u64()
        .ok_or_else(|| Error(StatusCode::BAD_GATEWAY, "runtime did not return a session".into()))?;
    // A backend without a system prompt flag (or an older Kode) gets the
    // persona as the first message instead.
    let persona_message = launch.persona.filter(|_| dto["system_prompt"] != "applied");
    let first_input = match (persona_message, req.initial_input) {
        (Some(persona), Some(text)) => Some(format!("{persona}\n\n{text}")),
        (persona, text) => persona.or(text),
    };
    let owner = store::Owned { extension: caller.extension.clone(), labels: launch.labels, meta: req.meta, parent: req.parent };
    hub.ext.store.own(id, &owner)?;
    let pending = first_input.is_some();
    let result = json!({"session":describe(dto, Some(&owner)),"initial_input":if pending {json!("pending")} else {Value::Null}});
    hub.ext.store.finish_request(&caller.extension, &req.idempotency_key, &result)?;
    hub.ext.append(id, "session.created", json!({"labels":owner.labels,"parent":owner.parent}))?;
    if let Some(text) = first_input {
        tokio::spawn(deliver_initial(hub.clone(), ctx, id, text, format!("{rid}.in")));
    }
    Ok(Json(result))
}

/// A new CLI takes input only once it settles at its prompt; typing earlier
/// can land in its startup screen. Wait for the first idle, driven by the
/// runtime's own updates.
async fn deliver_initial(hub: Arc<Hub>, ctx: Arc<crate::Ctx>, id: u64, text: String, rid: String) {
    let mut bus = ctx.bus.subscribe();
    let deadline = tokio::time::Instant::now() + INITIAL_INPUT_TIMEOUT;
    let outcome = loop {
        match ctx
            .runtimes
            .snapshot(id)
            .as_ref()
            .and_then(|dto| dto["status"].as_str().map(str::to_owned))
            .as_deref()
        {
            Some("idle") => {
                break ctx
                    .runtimes
                    .command(id, "input", json!({"text":text}), &rid)
                    .await
                    .map(|_| ())
            }
            Some("exited") | None => {
                break Err(anyhow::anyhow!("session exited before it was ready"))
            }
            _ => {}
        }
        tokio::select! {
            _ = bus.recv() => {}
            // Safety net for a missed broadcast; the bus is the normal wake-up.
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = tokio::time::sleep_until(deadline) => break Err(anyhow::anyhow!("session was not ready within 90 seconds")),
        }
        if hub.ext.stopped.load(Ordering::Relaxed) {
            return;
        }
    };
    let payload = match outcome {
        Ok(()) => json!({"status":"delivered"}),
        Err(e) => json!({"status":"failed","error":e.to_string()}),
    };
    if let Err(e) = hub.ext.append(id, "session.input_result", payload) {
        tracing::warn!(error=%e, "extension initial input result not recorded");
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InputRequest {
    text: String,
    idempotency_key: String,
}
async fn input(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<u64>,
    Json(req): Json<InputRequest>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("sessions.input")?;
    owned(&hub, &caller, id)?;
    if !valid_id(&req.idempotency_key)
        || req.text.trim().is_empty()
        || req.text.len() > super::model::MAX_CONTENT_BYTES
    {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "text must be non-empty and under 64 KiB, with a valid idempotency_key".into(),
        ));
    }
    let rid = request_id(&caller.extension, &req.idempotency_key, ".input");
    ctx(&hub)?
        .runtimes
        .command(id, "input", json!({"text":req.text}), &rid)
        .await?;
    Ok(Json(json!({"accepted":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InterruptRequest {
    idempotency_key: String,
}
async fn interrupt(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<u64>,
    Json(req): Json<InterruptRequest>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("sessions.interrupt")?;
    owned(&hub, &caller, id)?;
    if !valid_id(&req.idempotency_key) {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "invalid idempotency_key".into(),
        ));
    }
    let rid = request_id(&caller.extension, &req.idempotency_key, ".interrupt");
    ctx(&hub)?
        .runtimes
        .command(id, "interrupt", json!({}), &rid)
        .await?;
    Ok(Json(json!({"accepted":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MetaRequest {
    #[serde(default)]
    labels: Option<Vec<String>>,
    #[serde(default)]
    meta: Option<Value>,
}
async fn update_meta(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<u64>,
    Json(req): Json<MetaRequest>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    owned(&hub, &caller, id)?;
    if let Some(labels) = &req.labels {
        validate_labels(labels)?;
    }
    if let Some(meta) = &req.meta {
        validate_meta(meta)?;
    }
    hub.ext
        .store
        .update_meta(id, req.labels.as_deref(), req.meta.as_ref())?;
    let owner = owned(&hub, &caller, id)?;
    Ok(Json(owner.describe()))
}

#[derive(Deserialize, Clone)]
struct EventQuery {
    #[serde(default)]
    after: Option<u64>,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    session: Option<u64>,
    /// Comma-separated event kinds; empty means all.
    #[serde(default)]
    kinds: Option<String>,
}
struct Filter {
    owner: Option<String>,
    session: Option<u64>,
    kinds: Vec<String>,
}
fn filter(hub: &Hub, caller: &Caller, q: &EventQuery) -> Result<Filter> {
    caller.require("events.subscribe")?;
    let owner = match q.owner.as_deref().unwrap_or("self") {
        "self" => Some(caller.extension.clone()),
        "any" => {
            caller.require("sessions.read")?;
            None
        }
        _ => {
            return Err(Error(
                StatusCode::BAD_REQUEST,
                "owner must be self or any".into(),
            ))
        }
    };
    if let (Some(session), Some(_)) = (q.session, owner.as_ref()) {
        owned(hub, caller, session)?;
    }
    let kinds = q
        .kinds
        .as_deref()
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(str::to_owned)
        .collect();
    Ok(Filter {
        owner,
        session: q.session,
        kinds,
    })
}
impl Filter {
    fn page(&self, gateway: &Gateway, after: u64) -> anyhow::Result<(Vec<store::Event>, u64)> {
        let rows = gateway
            .store
            .events(after, self.owner.as_deref(), self.session, 200)?;
        let cursor = rows.last().map_or(after, |e| e.seq);
        Ok((
            rows.into_iter()
                .filter(|e| self.kinds.is_empty() || self.kinds.contains(&e.kind))
                .collect(),
            cursor,
        ))
    }
}

/// One page, for clients without SSE.
async fn events(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(q): Query<EventQuery>,
) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    let filter = filter(&hub, &caller, &q)?;
    let after = q.after.unwrap_or(0);
    let (events, cursor) = filter.page(&hub.ext, after)?;
    Ok(Json(json!({"events":events,"cursor":cursor})))
}

/// Builds the `stream.missed` control payload when a reconnect cursor points
/// below the retained `ext_events` floor (events already pruned by retention).
/// `snapshot_seq` is the exclusive floor still available for replay.
fn retention_missed(after: u64, min_retained_seq: u64) -> Option<kode_protocol::MissedPayload> {
    let snapshot_seq = min_retained_seq.saturating_sub(1);
    (after > 0 && after < snapshot_seq).then(|| kode_protocol::MissedPayload {
        missed_count: snapshot_seq - after,
        snapshot_seq,
        reason: "retention_pruned".into(),
        active_sessions: None,
        snapshot: None,
    })
}

/// Replays from `after` (or `Last-Event-ID`) and then follows new events.
/// Each event's SSE id is its cursor, so a reconnect resumes losslessly.
async fn stream(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(q): Query<EventQuery>,
) -> Result<Sse<impl Stream<Item = std::result::Result<SseEvent, Infallible>>>> {
    let caller = caller(&hub, &h)?;
    let filter = filter(&hub, &caller, &q)?;
    let resume = h
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    let mut after = resume
        .or(q.after)
        .unwrap_or_else(|| hub.ext.store.latest_seq());
    let min_retained_seq = hub.ext.store.min_retained_seq();
    let mut pending = VecDeque::<SseEvent>::new();
    if let Some(missed) = retention_missed(after, min_retained_seq) {
        after = missed.snapshot_seq;
        let seq = missed.snapshot_seq;
        pending.push_back(
            SseEvent::default()
                .id(seq.to_string())
                .event(kode_protocol::STREAM_MISSED_EVENT)
                .json_data(&missed)
                .unwrap_or_else(|_| SseEvent::default().comment(kode_protocol::STREAM_MISSED_EVENT)),
        );
    }
    let rx = hub.ext.latest.subscribe();
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.tick().await;
    let state = (
        hub,
        filter,
        after,
        rx,
        VecDeque::<store::Event>::new(),
        pending,
        heartbeat,
    );
    let stream = futures_util::stream::unfold(
        state,
        |(hub, filter, mut after, mut rx, mut buffer, mut pending, mut heartbeat)| async move {
            loop {
                if let Some(sse) = pending.pop_front() {
                    return Some((Ok(sse), (hub, filter, after, rx, buffer, pending, heartbeat)));
                }
                if let Some(event) = buffer.pop_front() {
                    let sse = SseEvent::default()
                        .id(event.seq.to_string())
                        .event(event.kind.clone())
                        .json_data(&event)
                        .unwrap_or_else(|_| SseEvent::default().comment("unserializable event"));
                    return Some((Ok(sse), (hub, filter, after, rx, buffer, pending, heartbeat)));
                }
                let mut stop = hub.ext.stop_signal();
                if hub.ext.stopped.load(Ordering::Acquire) || *stop.borrow() {
                    return None;
                }
                rx.borrow_and_update();
                match filter.page(&hub.ext, after) {
                    Ok((rows, cursor)) => {
                        let advanced = cursor != after;
                        after = cursor;
                        buffer.extend(rows);
                        if advanced {
                            continue;
                        }
                    }
                    Err(e) => {
                        tracing::warn!(error=%e, "extension event stream read failed");
                        return None;
                    }
                }
                tokio::select! {
                    _ = stop.changed() => return None,
                    changed = rx.changed() => if changed.is_err() { return None },
                    _ = hub.ext.wake.notified() => {},
                    _ = heartbeat.tick() => {
                        let seq = hub.ext.store.latest_seq();
                        let hb = kode_protocol::HeartbeatPayload {
                            seq,
                            ts: crate::now_ms(),
                        };
                        let sse = SseEvent::default()
                            .id(seq.to_string())
                            .event(kode_protocol::STREAM_HEARTBEAT_EVENT)
                            .json_data(&hb)
                            .unwrap_or_else(|_| SseEvent::default().comment("heartbeat"));
                        return Some((Ok(sse), (hub, filter, after, rx, buffer, pending, heartbeat)));
                    }
                }
            }
        },
    );
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

/// Follow the durable runtime log and append derived turn events. The cursor
/// is persisted, so a restart neither replays old turns nor skips new ones.
pub(super) use watches::spawn as spawn_watches;

pub(super) fn spawn_projector(hub: Arc<Hub>) {
    tokio::spawn(async move {
        let Some(ctx) = hub.ctx.upgrade() else { return };
        let mut bus = ctx.bus.subscribe();
        let gateway = &hub.ext;
        let mut cursor = match gateway.store.state("runtime_cursor") {
            Ok(Some(value)) => value.as_u64().unwrap_or(0),
            _ => ctx.runtimes.latest_event(),
        };
        let mut machine = projector::Projector::new(gateway.grace);
        let mut stop = gateway.stop_signal();
        drop(ctx);
        while !gateway.stopped.load(Ordering::Acquire) && !*stop.borrow() {
            let Some(ctx) = hub.ctx.upgrade() else { return };
            match project(gateway, &ctx, &mut machine, &mut cursor) {
                Ok(completed) if !completed.is_empty() => {
                    hub.store.lifecycle_wake.send_replace(());
                    let hub = hub.clone();
                    tokio::spawn(async move {
                        for (id, cursor) in completed {
                            if let Err(error) = super::session_archive::after_terminal_turn(&hub, id, cursor).await {
                                tracing::debug!(%error, "terminal session cleanup unavailable");
                            }
                        }
                    });
                }
                Ok(_) => {}
                Err(error) => tracing::warn!(%error, "extension event projection failed"),
            }
            let wait = machine
                .next_deadline()
                .map_or(Duration::from_secs(30), |at| {
                    at.saturating_duration_since(Instant::now())
                });
            drop(ctx);
            tokio::select! {
                _ = stop.changed() => return,
                received = bus.recv() => match received {
                    Ok(event) if event.r#type == "session.exited" && event.payload["reason"] == "lifecycle" => {
                        machine.suppress_exit(event.session_id);
                    }
                    Ok(event) if event.r#type == "session.updated" && event.payload["status"] == "exited" => {
                        for (id, kind, payload) in machine.exit(event.session_id) {
                            if let Err(e) = gateway.append(id, kind, payload) {
                                tracing::warn!(error=%e, "extension exit event not recorded");
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    // Lag only means "something changed": the log is read next.
                    _ => {}
                },
                _ = tokio::time::sleep(wait) => {}
                _ = gateway.wake.notified() => {}
            }
        }
    });
}

fn project(
    gateway: &Gateway,
    ctx: &crate::Ctx,
    machine: &mut projector::Projector,
    cursor: &mut u64,
) -> anyhow::Result<Vec<(u64, u64)>> {
    let start = *cursor;
    loop {
        let batch = ctx.runtimes.events_after(*cursor, 500)?;
        let now = Instant::now();
        for event in &batch {
            for (id, kind, payload) in machine.feed(event, now) {
                gateway.append(id, kind, payload)?;
            }
            *cursor = event.ts;
        }
        if batch.len() < 500 {
            break;
        }
    }
    if *cursor != start {
        gateway.store.set_state("runtime_cursor", &json!(*cursor))?;
    }
    let mut completed = Vec::new();
    for (id, turn) in machine.due(Instant::now()) {
        let history = ctx.runtimes.history(id, 0, 200)?;
        let message = projector::final_message(&history, FINAL_MESSAGE_CHARS);
        gateway.append(
            id,
            "session.turn_completed",
            json!({"turn_id":turn,"outcome":"idle","final_message":message}),
        )?;
        completed.push((id, *cursor));
    }
    Ok(completed)
}

mod workspace_clone;

pub(super) fn pa_open_tasks(hub: &Hub) -> Vec<store::TaskRecord> {
    hub.ext.store.tasks(None, u64::MAX).unwrap_or_default()
        .into_iter()
        .filter(|task| task.kind != "proposal" && matches!(task.status.as_str(), "in_progress" | "needs_user"))
        .collect()
}

pub(super) fn pa_proposals(
    hub: &Hub,
    pending: bool,
) -> Result<Vec<kode_relay_protocol::PaGlobalProposal>> {
    Ok(hub.ext.store.proposals(pending)?.into_iter()
        .map(pa_proposal)
        .collect())
}

pub(super) fn evaluate_pa_revisions(hub: &Hub) {
    if let Err(error) = role_eval::evaluate_trial_revisions(hub, crate::now_ms() as i64) {
        tracing::warn!(?error, "Could not evaluate PA revisions");
    }
}

pub(crate) fn pa_revision_view(ctx: &crate::Ctx, revert_id: Option<&str>, relay: bool) -> Result<Value> {
    let hub = ctx.node_hub.lock().upgrade()
        .ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "PA host unavailable".into()))?;
    let account = if relay {
        Some(crate::cloud_sync::CloudSyncManager::pa_profile_account(ctx)
            .ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "PA account unavailable".into()))?)
    } else {
        None
    };
    let visible = |id: &str| -> Result<bool> {
        Ok(match account.as_ref() {
            Some(account) => proposals::revision_account(&hub, id)?.as_ref() == Some(account),
            None => true,
        })
    };
    let summarize = |mut revision: kode_relay_protocol::PaRevisionRecord| {
        revision.prior_value = None;
        revision.payload = revision.public_payload();
        revision
    };
    if let Some(id) = revert_id {
        if !visible(id)? {
            return Err(Error(StatusCode::NOT_FOUND, "PA revision not found".into()));
        }
        return Ok(json!({"revision": summarize(proposals::revert_revision(&hub, id)?)}));
    }
    let mut revisions = Vec::new();
    for record in proposals::revisions(&hub)? {
        if visible(&record.revision_id)? {
            revisions.push(summarize(record));
        }
    }
    Ok(json!({"revisions": revisions}))
}

pub(crate) async fn pa_revisions(
    axum::Extension(ctx): axum::Extension<Arc<crate::Ctx>>,
) -> Result<Json<Value>> {
    let mut local = pa_revision_view(&ctx, None, false)?;
    if let Some((_, remote)) = crate::cloud_sync::CloudSyncManager::pa_view::<Value>(
        &ctx, "revisions",
    ).await {
        let revisions = local["revisions"].as_array_mut().expect("local revisions array");
        for record in remote["revisions"].as_array().into_iter().flatten() {
            if !revisions.iter().any(|row| row["revision_id"] == record["revision_id"]
                || record["proposal_id"].as_str().is_some_and(|id| row["revision_id"] == id))
            {
                revisions.push(record.clone());
            }
        }
        revisions.sort_by_key(|row| (row["created_at_ms"].as_i64(), row["version"].as_i64()));
    }
    Ok(Json(local))
}

pub(crate) async fn pa_revert_revision(
    axum::Extension(ctx): axum::Extension<Arc<crate::Ctx>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    match pa_revision_view(&ctx, Some(&id), false) {
        Ok(result) => {
            flush_pa_proposals(&ctx).await;
            Ok(Json(result))
        }
        Err(error) if error.0 == StatusCode::NOT_FOUND && super::valid_id(&id) => {
            match crate::cloud_sync::CloudSyncManager::revert_pa_revision(&ctx, &id).await {
                Some(Ok(result)) => Ok(Json(result)),
                Some(Err(status)) if status != StatusCode::NOT_FOUND => {
                    Err(Error(status, "Relay could not revert the PA revision".into()))
                }
                _ => Err(error),
            }
        }
        Err(error) => Err(error),
    }
}

pub(super) fn queue_reviewed_pa_proposal(
    ctx: &crate::Ctx, hub: &Hub, proposal: &kode_relay_protocol::PaGlobalProposal,
) -> Result<()> {
    if let Some(account) = crate::cloud_sync::CloudSyncManager::pa_profile_account(ctx) {
        hub.ext.store.queue_pa_proposal(&account, proposal)?;
    }
    Ok(())
}

pub(crate) async fn flush_pa_proposals(ctx: &crate::Ctx) {
    let Some(account) = crate::cloud_sync::CloudSyncManager::pa_profile_account(ctx) else {
        return;
    };
    let Some(hub) = ctx.node_hub.lock().upgrade() else {
        return;
    };
    let result = async {
        for proposal in hub.ext.store.pending_pa_proposals(&account)? {
            if !crate::cloud_sync::CloudSyncManager::sync_pa_proposal(ctx, &account, &proposal).await {
                break;
            }
            hub.ext.store.ack_pa_proposal(&account, &proposal.id)?;
        }
        anyhow::Ok(())
    }.await;
    if let Err(error) = result {
        tracing::warn!(%error, "Could not drain PA proposal outbox");
    }
}

fn pa_proposal(task: store::TaskRecord) -> kode_relay_protocol::PaGlobalProposal {
    let payload = task.payload["proposal"].clone();
    kode_relay_protocol::PaGlobalProposal {
        id: task.id,
        category: payload["category"].as_str().unwrap_or_default().into(),
        status: if task.status == "needs_user" { "pending".into() } else { task.status },
        version: task.updated as i64,
        target_device_id: None,
        evidence: task.detail,
        payload,
    }
}

pub(super) fn pa_review(
    hub: &Hub,
    id: &str,
    action: &str,
    expected: Option<i64>,
) -> Result<kode_relay_protocol::PaGlobalProposal> {
    let task = hub.ext.store.task(id)?.filter(|row| row.kind == "proposal")
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Proposal not found".into()))?;
    if expected.is_some_and(|version| version != task.updated as i64) {
        return Err(Error(StatusCode::CONFLICT, "PA proposal changed".into()));
    }
    let action = match action {
        "discuss_with_pa" => return Ok(pa_proposal(task)),
        "approve_once" => proposals::Review::Approve,
        "draft_worktree" => proposals::Review::Draft,
        "trust_category_l3" | "trust_kind" => proposals::Review::Trust,
        "ignore_demote" => proposals::Review::Ignore,
        _ => return Err(Error(StatusCode::BAD_REQUEST, "Unknown PA review action".into())),
    };
    proposals::review_at_version(hub, id, action, expected, true).map(pa_proposal)
}

pub(super) fn pa_reflect(hub: &Hub, session: &str, evidence: &[String; 2]) -> Result<()> {
    let Some(bot) = session_tools::session_owner(hub, session)? else {
        return Ok(());
    };
    let task_type = super::pa_local::reflection_task_type(hub, evidence);
    let evidence = evidence.iter().map(|id| json!({
        "kind": "pa_episode", "ref": id, "summary": "Token audit: repeated correction consumed additional model turns. Check for missing acceptance criteria or verification evidence."
    })).collect::<Vec<_>>();
    proposals::create(hub, &bot, json!({
        "title": "Review verification after repeated corrections",
        "proposal": {
            "category": "verification_dod",
            "config_mode": "merge",
            "config": [{
                "id": format!("pa-verification-{task_type}"),
                "task_type": task_type,
                "rule": "Record acceptance criteria before delegating. Before reporting completion, verify each criterion and include the corresponding test or review evidence."
            }],
            "evidence": evidence,
            "impact": "Repeated corrections indicate a missing verification step",
            "plan": [{"title": "Put the missing verification in the task brief and require evidence before reporting completion"}],
            "risk": "low",
            "cost": {"tokens_est": 800, "duration_min": 5, "needs_worktree": false},
            "dedup_key": format!("pa-verification-{session}")
        }
    }))?;
    Ok(())
}

pub(super) fn pa_reflect_rework(hub: &Hub, session: &str, seq: u64, now: u64) -> Result<()> {
    let tree = hub.store.document(super::session_tree::DOCUMENT)?;
    let Some((task, rework)) = role_eval::pa_task_rework(&tree, session, now) else {
        return Ok(());
    };
    if rework < 2 {
        return Ok(());
    }
    let Some(bot) = session_tools::session_owner(hub, session)? else {
        return Ok(());
    };
    let current = &tree["value"]["links"][session];
    let role_id = current["role_id"].as_str().or_else(|| current["role_key"].as_str());
    let document = hub.store.document(super::delegation_roles::KEY)?;
    let roles = super::delegation_roles::all(&document)
        .map_err(|err| Error(StatusCode::BAD_REQUEST, err.to_string()))?;
    let Some(mut role) = roles.into_iter().find(|role| {
        role.enabled && role_id.map_or_else(
            || role.bot_id.as_deref() == Some(bot.id.as_str()),
            |id| role.id == id,
        )
    }) else {
        return Ok(());
    };
    role.enabled = false;
    proposals::create(hub, &bot, json!({
        "title": "Review delegation routing after repeated rework",
        "proposal": {
            "category": "delegation_route_revision",
            "config": [role],
            "evidence": [{
                "kind": "role_eval",
                "ref": format!("{session}:{seq}"),
                "summary": format!("Token audit: role evaluation counted {rework} rework attempts. Check role and model fit and inspect omitted verification."),
            }],
            "impact": "Repeated rework warrants reviewing the assigned role and verification brief",
            "plan": [{"title": "Disable the repeatedly reworked route and select a better suited role for the next assignment"}],
            "risk": "medium",
            "cost": {"tokens_est": 800, "duration_min": 5, "needs_worktree": false},
            "dedup_key": format!("pa-route-{task}")
        }
    }))?;
    Ok(())
}

pub(super) fn file_revision(hub: &Hub, name: &str, prior: Value, text: &str) -> Result<()> {
    let mut record = proposals::trial(
        hub,
        &uuid::Uuid::new_v4().to_string(),
        "pa-file",
        "*",
        prior,
    )?;
    record.proposal_id = None;
    record.payload = json!({"name":name,"sha256":super::pa_home::hash(text)});
    proposals::save_revision(hub, &record)
}

pub(super) fn architecture_proposal(
    hub: &Hub,
    key: &str,
    detail: &str,
    payload: Value,
) -> Result<bool> {
    let id = format!("task-pa-{}", &store::digest(key)[..40]);
    let _gate = hub.ext.approval_gate.lock();
    if let Some(mut task) = hub.ext.store.task(&id)? {
        if task.status == "needs_user" && task.payload["proposal"] != payload {
            task.title = payload["title"].as_str().unwrap_or("架构重构提案").into();
            task.detail = detail.to_owned();
            task.payload["proposal"] = payload;
            task.updated = crate::now_ms();
            hub.ext.store.save_task(&task)?;
            if let Some(ctx) = hub.ctx.upgrade() {
                queue_reviewed_pa_proposal(&ctx, hub, &pa_proposal(task))?;
            }
        }
        return Ok(false);
    }
    let now = crate::now_ms();
    let task = store::TaskRecord {
        id,
        bot: "pa".into(),
        kind: "proposal".into(),
        title: payload["title"].as_str().unwrap_or("架构重构提案").into(),
        detail: detail.into(),
        status: "needs_user".into(),
        reason: String::new(),
        payload: json!({"proposal":payload}),
        session_id: None,
        session_uuid: None,
        due: None,
        nudged: 0,
        last_activity: now,
        created: now,
        updated: now,
        closed: None,
    };
    hub.ext.store.save_task(&task)?;
    if let Some(ctx) = hub.ctx.upgrade() {
        queue_reviewed_pa_proposal(&ctx, hub, &pa_proposal(task))?;
    }
    Ok(true)
}

pub(super) fn git_records(hub: &Hub) -> Result<(Value, Value)> {
    let tasks = hub
        .ext
        .store
        .proposals(false)?
        .into_iter()
        .map(|task| {
            let mut value = json!(pa_proposal(task.clone()));
            value["task"] = json!(task);
            value
        })
        .collect::<Vec<_>>();
    Ok((json!(tasks), json!(proposals::revisions(hub)?)))
}
pub(super) fn restore_git_records(hub: &Hub, tasks: Value, records: Value) -> Result<()> {
    let invalid = |_| Error(StatusCode::BAD_REQUEST, "invalid PA Git records".into());
    let tasks = tasks
        .as_array()
        .ok_or_else(|| Error(StatusCode::BAD_REQUEST, "invalid proposals".into()))?
        .iter()
        .map(|v| serde_json::from_value::<store::TaskRecord>(v["task"].clone()))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(invalid)?;
    let records: Vec<kode_relay_protocol::PaRevisionRecord> =
        serde_json::from_value(records).map_err(invalid)?;
    for task in tasks {
        if task.kind == "proposal"
            && task.id.starts_with("task-")
            && kode_protocol::valid_id(&task.id)
            && hub
                .ext
                .store
                .task(&task.id)?
                .is_none_or(|old| old.kind == "proposal" && old.updated < task.updated)
        {
            hub.ext.store.save_task(&task)?;
        }
    }
    let local = proposals::revisions(hub)?;
    for record in records {
        if local
            .iter()
            .find(|r| r.revision_id == record.revision_id)
            .is_none_or(|old| old != &record && old.version <= record.version)
        {
            proposals::save_revision(hub, &record)?;
        }
    }
    Ok(())
}
