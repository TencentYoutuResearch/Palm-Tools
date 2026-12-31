//! Allowlisted desktop operations for mobile session setup. Reuse the bridge
//! handlers; never expose an arbitrary HTTP proxy or CLI arguments to the relay.
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MobileCreate {
    backend_key: String,
    cwd: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    #[serde(default)]
    strict_selection: bool,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    system_prompt: Option<String>,
    #[serde(default)]
    resume_session_uuid: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    runtime: Option<String>,
    #[serde(default)]
    #[serde(rename = "bot_runtime")]
    _bot_runtime: Option<BotRuntime>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct BotRuntime {
    #[serde(alias = "bot_id")]
    bot_id: String,
    #[serde(default = "default_child")]
    pub(crate) child: bool,
    #[serde(alias = "allowed_plugin_ids", skip_serializing_if = "Option::is_none")]
    allowed_plugin_ids: Option<Vec<String>>,
}

fn default_child() -> bool {
    true
}

/// Build arguments only from the configured protocol and the target CLI's own catalogue.
pub(crate) fn desktop_effort_args(protocol: &str, model: &model_discovery::DiscoveredModel, effort: &str) -> Result<Vec<String>, ApiError> {
    use kode_core::session::jsonl_tail::Backend;
    // A DSH route may ask for the model's own effort; a terminal session
    // simply launches without an effort flag.
    if model_discovery::is_model_default_effort(effort) {
        return Ok(vec![]);
    }
    if !model.reasoning_efforts.iter().any(|value| value == effort)
        || effort.is_empty() || !effort.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ApiError::BadRequest(format!("Model {} does not advertise reasoning effort {effort} on this desktop", model.id)));
    }
    match Backend::from_backend_key(protocol) {
        Some(Backend::Codex | Backend::Tcodex) => Ok(vec!["-c".into(), format!("model_reasoning_effort=\"{effort}\"")]),
        // tclaude and CodeBuddy accept the upstream `--effort` flag.
        Some(Backend::Claude | Backend::Tclaude | Backend::Codebuddy) => Ok(vec!["--effort".into(), effort.into()]),
        _ => Err(ApiError::BadRequest("This CLI cannot set reasoning effort in a terminal session; select the DSH runtime or use its default effort".into())),
    }
}

fn api_error_detail(error: ApiError) -> String {
    match error {
        ApiError::ServiceUnavailable(d)
        | ApiError::BadRequest(d)
        | ApiError::Forbidden(d)
        | ApiError::Conflict(d)
        | ApiError::TooManyRequests(d)
        | ApiError::BadGateway(d)
        | ApiError::NotFound(d)
        | ApiError::Internal(d) => d,
        ApiError::Unauthorized => "unauthorized".into(),
    }
}

/// One selectable backend on the phone. Runtime prefixes (`dsh:`, `gui:`),
/// DSH profile prefixes (`kode-`, `builtin-`) and Agent display names are
/// routing details: the phone shows a single canonical key and never picks a
/// runtime.
pub(crate) fn canonical_backend_key(key: &str) -> Option<String> {
    let raw = key.trim();
    if raw == "dsh:builtin-antigravity" {
        return Some("antigravity".into());
    }
    let bare = match raw.split_once(':') {
        Some(("dsh" | "gui", rest)) => rest.trim(),
        _ => raw,
    };
    // DSH built-in runtimes are not user-selectable CLI backends.
    if bare.is_empty() || bare.starts_with("builtin-") || bare == "dsh" {
        return None;
    }
    let canonical = bare.strip_prefix("kode-").unwrap_or(bare).to_ascii_lowercase();
    if canonical.is_empty()
        || !canonical
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(canonical)
}

#[derive(Clone, Debug)]
struct BackendRoute {
    /// None means the standalone bridge spawns the CLI itself (headless/TUI).
    runtime: Option<&'static str>,
    /// The runtime's own key, without its `dsh:`/`gui:` prefix.
    key: String,
    bypass_label: Option<String>,
    model_flag: Option<String>,
}

fn push_backend_route(
    routes: &mut std::collections::BTreeMap<String, Vec<BackendRoute>>,
    canonical: String,
    route: BackendRoute,
) {
    let entries = routes.entry(canonical).or_default();
    if !entries.iter().any(|entry| entry.runtime == route.runtime && entry.key == route.key) {
        entries.push(route);
    }
}

fn push_backend_rows(
    routes: &mut std::collections::BTreeMap<String, Vec<BackendRoute>>,
    runtime: Option<&'static str>,
    rows: &[Value],
) {
    for row in rows {
        let Some(key) = row["key"].as_str() else { continue };
        if row["enabled"] == false { continue };
        let Some(canonical) = canonical_backend_key(key) else { continue };
        // DSH advertises `dsh:kode-codebuddy`, Kode advertises `gui:codebuddy`.
        // `create_runtime_session` needs the runtime's own key, not ours.
        let bare = key.split_once(':').map(|(_, rest)| rest).unwrap_or(key);
        push_backend_route(routes, canonical, BackendRoute {
            runtime,
            key: bare.to_owned(),
            bypass_label: row["bypass_label"].as_str().map(str::to_owned),
            model_flag: row["model_flag"].as_str().map(str::to_owned),
        });
    }
}

/// Backends this standalone bridge (or a GUI runtime's own bridge) can spawn
/// directly. A runtime command handler must not ask the attached runtimes for
/// their catalogues here: the GUI answers `backends` by calling `execute`, so
/// asking it again would wait for a command the GUI cannot claim until this
/// reply is settled.
async fn local_backend_routes(
    ctx: &Arc<Ctx>,
) -> Result<std::collections::BTreeMap<String, Vec<BackendRoute>>, ApiError> {
    let Json(value) = list_backends(Extension(ctx.clone())).await?;
    let mut routes = std::collections::BTreeMap::new();
    push_backend_rows(&mut routes, None, value["backends"].as_array().map(Vec::as_slice).unwrap_or_default());
    Ok(routes)
}

/// Ask one attached frontend for its backends. A stale host (heartbeat without
/// a claim loop) must not block a healthy one or the phone's create path.
async fn runtime_backend_rows(ctx: &Arc<Ctx>, runtime: &'static str) -> Option<Vec<Value>> {
    if !ctx.runtimes.available(runtime) {
        return None;
    }
    match ctx.runtimes
        .request(runtime, None, "backends", json!({}), &uuid::Uuid::new_v4().to_string())
        .await
    {
        Ok(value) => Some(value["backends"].as_array().cloned().unwrap_or_default()),
        Err(error) => {
            tracing::debug!(runtime, %error, "runtime backends catalogue unavailable");
            None
        }
    }
}

/// Fold every attached frontend's catalogue into canonical backend routes.
/// Both requests run at once so one 30 s timeout cannot add to the other.
async fn backend_routes(
    ctx: &Arc<Ctx>,
) -> Result<std::collections::BTreeMap<String, Vec<BackendRoute>>, ApiError> {
    let (dsh, gui) = tokio::join!(
        runtime_backend_rows(ctx, "dsh"),
        runtime_backend_rows(ctx, "gui"),
    );
    if (ctx.runtimes.available("dsh") || ctx.runtimes.available("gui"))
        && dsh.is_none() && gui.is_none()
    {
        return Err(ApiError::ServiceUnavailable(
            "No attached frontend answered the backends request".into(),
        ));
    }
    let mut routes = std::collections::BTreeMap::new();
    if let Some(rows) = &dsh {
        push_backend_rows(&mut routes, Some("dsh"), rows);
    }
    if let Some(rows) = &gui {
        push_backend_rows(&mut routes, Some("gui"), rows);
    }
    Ok(routes)
}

// Setup may pick an installed built-in before a desktop alias exists.
// Keep these out of the generic mobile picker and require the live DSH row.
pub(crate) fn pa_builtin(key: &str) -> Option<&str> {
    let id = key.strip_prefix("dsh:")?;
    matches!(id.strip_prefix("builtin-")?, "claude" | "codex" | "cursor" | "codebuddy"
        | "gemini" | "opencode" | "kimi" | "antigravity").then_some(id)
}

pub(crate) async fn pa_backend(
    ctx: &Arc<Ctx>,
    requested: Option<&str>,
) -> Result<(String, Option<&'static str>, Option<String>), ApiError> {
    let Json(local) = list_backends(Extension(ctx.clone())).await?;
    let (dsh, gui) = tokio::join!(
        runtime_backend_rows(ctx, "dsh"),
        runtime_backend_rows(ctx, "gui"),
    );
    if let Some((key, id)) = requested.and_then(|key| pa_builtin(key).map(|id| (key, id))) {
        let row = dsh.as_deref().unwrap_or_default().iter()
            .find(|row| row["key"] == key && row["enabled"] != false)
            .ok_or_else(|| ApiError::ServiceUnavailable(format!("DSH does not provide {id}")))?;
        return Ok((id.to_owned(), Some("dsh"), row["default_model"].as_str().map(str::to_owned)));
    }
    let local_rows = local["backends"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut routes = std::collections::BTreeMap::new();
    push_backend_rows(&mut routes, None, local_rows);
    push_backend_rows(&mut routes, Some("dsh"), dsh.as_deref().unwrap_or_default());
    push_backend_rows(&mut routes, Some("gui"), gui.as_deref().unwrap_or_default());
    let key = match requested {
        Some(key) => canonical_backend_key(key.strip_prefix("headless:").unwrap_or(key))
            .ok_or_else(|| ApiError::BadRequest("Invalid PA backend".into()))?,
        None => local["default_backend_key"].as_str().and_then(canonical_backend_key)
            .filter(|key| routes.contains_key(key))
            .or_else(|| routes.keys().next().cloned())
            .ok_or_else(|| ApiError::ServiceUnavailable("No available PA backend".into()))?,
    };
    let runtime = requested.and_then(|key| key.split_once(':'))
        .map(|(runtime, _)| runtime);
    let route = requested.and_then(|requested| {
        let (runtime, backend) = requested.split_once(':')?;
        routes.get(&key)?.iter().find(|route| {
            route.runtime == Some(runtime) && route.key == backend
        }).cloned()
    }).map_or_else(|| resolve_backend_route(&routes, &key, runtime), Ok)?;
    if runtime == Some("gui") && route.runtime != Some("gui") {
        return Err(ApiError::ServiceUnavailable(format!(
            "The GUI runtime does not provide backend '{key}'"
        )));
    }
    let rows = match route.runtime {
        Some("dsh") => dsh.as_deref().unwrap_or_default(),
        Some("gui") => gui.as_deref().unwrap_or_default(),
        _ => local_rows,
    };
    let model = rows.iter().find(|row| {
        row["key"].as_str().is_some_and(|key| key.rsplit(':').next() == Some(&route.key))
    }).and_then(|row| row["default_model"].as_str()).map(str::to_owned);
    Ok((route.key, route.runtime, model))
}

pub(crate) async fn runtime_backend_catalog(ctx: &Arc<Ctx>) -> Result<Vec<Value>, ApiError> {
    Ok(backend_catalog(&backend_routes(ctx).await?))
}

/// Stable, prefix-free rows for `/api/v1/backends`. `routes` mirrors the
/// desktop's internal routing table for diagnostics; the phone ignores it.
fn backend_catalog(routes: &std::collections::BTreeMap<String, Vec<BackendRoute>>) -> Vec<Value> {
    routes
        .iter()
        .map(|(canonical, entries)| {
            json!({
                "key": canonical,
                "display_name": canonical,
                "enabled": true,
                "model_flag": entries.iter().find_map(|route| route.model_flag.clone()),
                "bypass_label": entries.iter().find_map(|route| route.bypass_label.clone()),
                "routes": entries
                    .iter()
                    .map(|route| json!({ "runtime": route.runtime, "key": route.key }))
                    .collect::<Vec<_>>(),
            })
        })
        .collect()
}

/// Pick the route that owns a canonical backend. A Kode desktop in dsh (view)
/// mode prefers dsh; a TUI desktop prefers its GUI runtime; an explicit request
/// can still target the standalone bridge's own local route when it exists.
fn resolve_backend_route(
    routes: &std::collections::BTreeMap<String, Vec<BackendRoute>>,
    canonical: &str,
    requested: Option<&str>,
) -> Result<BackendRoute, ApiError> {
    let Some(entries) = routes.get(canonical) else {
        return Err(ApiError::BadRequest(format!("Unknown backend '{canonical}'")));
    };
    let preferred = if crate::host_discovery::preferred_session_view() == "view" {
        "dsh"
    } else {
        "gui"
    };
    let order: Vec<Option<&str>> = match requested.map(str::trim).filter(|s| !s.is_empty()) {
        Some("headless" | "local") => vec![None],
        Some("dsh" | "view") => vec![Some("dsh")],
        Some("gui" | "tui") => vec![Some("gui"), None],
        Some("auto") | None => vec![Some(preferred), Some(if preferred == "dsh" { "gui" } else { "dsh" }), None],
        Some(other) => return Err(ApiError::BadRequest(format!("unsupported runtime '{other}'"))),
    };
    for runtime in order {
        if let Some(route) = entries.iter().find(|route| route.runtime == runtime) {
            return Ok(route.clone());
        }
    }
    Err(ApiError::ServiceUnavailable(format!(
        "No attached frontend provides backend '{canonical}'"
    )))
}

/// Internal GUI runtime command. External setup routes do not dispatch this kind.
#[doc(hidden)]
pub const PARTNER_CREATE_SESSION: &str = "partner_create_session";

pub async fn execute(ctx: Arc<Ctx>, kind: &str, payload: Value) -> (u16, Value) {
    if matches!(kind, "activity.list" | "activity.act") {
        return match crate::messaging::activity::run(ctx, kind == "activity.act", payload).await {
            Ok(v) => (200, v), Err(e) => (e.0.as_u16(), json!({"error":e.1})),
        };
    }
    execute_setup(ctx, kind, payload, false).await
}

#[doc(hidden)]
pub async fn execute_partner_create(ctx: Arc<Ctx>, payload: Value) -> (u16, Value) {
    execute_setup(ctx, "create_session", payload, true).await
}

// The dedicated router contains only the PA operations exposed to paired phones.
async fn pa_mobile(ctx: Arc<Ctx>, payload: Value) -> (u16, Value) {
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;

    let Some(method) = payload["method"].as_str() else {
        return (400, json!({"error":"invalid_method"}));
    };
    let Some(uri) = payload["uri"].as_str().and_then(|uri| uri.parse::<axum::http::Uri>().ok())
        .filter(|uri| uri.scheme().is_none() && uri.authority().is_none())
    else {
        return (400, json!({"error":"invalid_pa_path"}));
    };
    let Some(binding) = payload["binding_id"].as_str().filter(|id| !id.is_empty()) else {
        return (403, json!({"error":"binding_required"}));
    };
    if uri.path() == "/api/v1/pa/document-sync" {
        return match crate::messaging::pa_home::mobile_document_sync(&ctx, method, &payload["body"]) {
            Ok(value) => (200, value),
            Err(error) if error.0.is_server_error() => (503, json!({"error":"pa_unavailable"})),
            Err(error) => (error.0.as_u16(), json!({"error":error.1})),
        };
    }
    if uri.path() == "/api/v1/activity/act" && payload["body"]["action"] == "plugin_action" {
        return (403, json!({"error":"unsupported_mobile_activity_action"}));
    }
    // Direct desktop incognito sessions and sessions started by other bindings
    // are outside this binding's private conversation.
    static PRIVATE_BINDINGS: std::sync::LazyLock<parking_lot::Mutex<std::collections::HashMap<u64, String>>> =
        std::sync::LazyLock::new(Default::default);
    let create_private = method == "POST" && uri.path() == "/api/v1/pa/incognito";
    let private_id = if let Some(rest) = uri.path().strip_prefix("/api/v1/pa/incognito/") {
        let id = rest.split('/').next().and_then(|id| id.parse::<u64>().ok());
        if !id.is_some_and(|id| {
            PRIVATE_BINDINGS.lock().get(&id).is_some_and(|owner| owner == binding)
                && ctx.sessions.lock().contains_key(&id)
        }) {
            return (404, json!({"error":"private_session_not_found"}));
        }
        id
    } else {
        None
    };
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {}", ctx.token))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload["body"].to_string()));
    let Ok(request) = request else {
        return (400, json!({"error":"invalid_pa_request"}));
    };
    let router = crate::pa_mobile_routes().layer(Extension(ctx.clone()));
    let response = match router.oneshot(request).await {
        Ok(response) => response,
        Err(never) => match never {},
    };
    let status = response.status();
    if status.is_server_error() {
        return (503, json!({"error":"pa_unavailable"}));
    }
    let body = to_bytes(response.into_body(), 8 * 1024 * 1024).await.ok();
    let value: Value = match body.as_deref().and_then(|bytes| serde_json::from_slice(bytes).ok()) {
        Some(value) => value,
        None if status == StatusCode::NO_CONTENT => Value::Null,
        None if status.is_success() => return (502, json!({"error":"invalid_pa_response"})),
        None => json!({"error":"invalid_pa_request"}),
    };
    if status.is_success() {
        if create_private {
            if let Some(id) = value["incognito_session_id"].as_str().and_then(|id| id.parse().ok()) {
                let mut bindings = PRIVATE_BINDINGS.lock();
                let sessions = ctx.sessions.lock();
                bindings.retain(|id, _| sessions.contains_key(id));
                bindings.insert(id, binding.to_owned());
            }
        } else if method == "DELETE" {
            if let Some(id) = private_id {
                PRIVATE_BINDINGS.lock().remove(&id);
            }
        }
    }
    (status.as_u16(), value)
}

async fn execute_setup(ctx: Arc<Ctx>, kind: &str, payload: Value, trusted_partner: bool) -> (u16, Value) {
    if kind == kode_relay_protocol::SETUP_KIND_PA_MOBILE {
        return pa_mobile(ctx, payload).await;
    }
    if kind == "pa.documents" {
        return match crate::messaging::pa_home::request(
            ctx,
            payload["method"].as_str().unwrap_or_default(),
            payload["path"].as_str().unwrap_or_default(),
            payload["body"].clone(),
        )
        .await
        {
            Ok(v) => (200, v),
            Err(e) => (e.0.as_u16(), json!({"error":e.1})),
        };
    }
    if kind == "pa.threads.rotate" {
        use axum::response::IntoResponse;
        let input = match serde_json::from_value(payload) {
            Ok(input) => input,
            Err(error) => return (400, json!({"error":"bad_request", "detail":error.to_string()})),
        };
        return match crate::messaging::pa_local::rotate_local(
            &ctx, Some(axum::Json(input)), false,
        ).await {
            Ok(axum::Json(value)) => (200, value),
            Err(error) => {
                let response = error.into_response();
                let status = response.status().as_u16();
                let body = axum::body::to_bytes(response.into_body(), 4096).await.ok()
                    .and_then(|body| serde_json::from_slice(&body).ok()).unwrap_or(Value::Null);
                (status, body)
            }
        };
    }
    if matches!(kind, "pa.revisions.list" | "pa.revisions.revert") {
        let id = if kind == "pa.revisions.revert" {
            let Some(id) = payload["id"].as_str().filter(|id| crate::messaging::model::valid_id(id)) else {
                return (400, json!({"error":"Invalid PA revision ID"}));
            };
            Some(id)
        } else {
            None
        };
        return match crate::messaging::ext::pa_revision_view(&ctx, id, true) {
            Ok(value) => (200, value),
            Err(error) => (error.0.as_u16(), json!({"error":error.1})),
        };
    }
    if kind == "pa.team.proposals.list" || kind == "pa.team.proposals.review" {
        use crate::messaging::pa_local;
        let result = if kind == "pa.team.proposals.list" {
            pa_local::team_proposals(&ctx, payload["pending"].as_bool().unwrap_or(true))
        } else {
            let Some(id) = payload["id"].as_str().filter(|id| crate::messaging::model::valid_id(id)) else {
                return (400, json!({"error":"bad_request","detail":"Invalid team proposal ID"}));
            };
            let input = match serde_json::from_value(payload["review"].clone()) {
                Ok(input) => input,
                Err(error) => return (400, json!({"error":"bad_request","detail":error.to_string()})),
            };
            pa_local::review_local(&ctx, id, &input)
                .await.map(|axum::Json(value)| value)
        };
        return match result {
            Ok(value) => (200, value),
            Err(error) => (error.0.as_u16(), json!({"error":"team_proposal","detail":error.1})),
        };
    }
    if kind == kode_relay_protocol::SETUP_KIND_FILE_PREVIEW {
        return crate::file_preview::remote::file(&ctx, payload).await;
    }
    if kind == kode_relay_protocol::SETUP_KIND_ATTACHMENT {
        return crate::attachments::receive(payload).await;
    }
    if kind == kode_relay_protocol::SETUP_KIND_IMAGE {
        return crate::file_preview::remote::image(&ctx, payload).await;
    }
    match execute_inner(ctx, kind, payload, trusted_partner).await {
        Ok(value) => (200, value),
        Err(error) => {
            let response = error.into_response();
            let status = response.status().as_u16();
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap_or_default();
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(json!({"error":"internal"})),
            )
        }
    }
}

/// Cloud creation must go to an attached frontend runtime. A standalone Kode
/// service must not silently spawn a second CLI that neither frontend owns.
pub async fn execute_hosted(ctx:Arc<Ctx>,kind:&str,mut payload:Value)->(u16,Value){
    if kind == kode_relay_protocol::SETUP_KIND_HISTORY {
        return tokio::task::spawn_blocking(move || history(&ctx, &payload))
            .await
            .unwrap_or_else(|_| (500, json!({"error":"history_unavailable"})));
    }
    if kind=="backends"{
        let routes=match backend_routes(&ctx).await{
            Ok(routes)=>routes,
            Err(error)=>return (503,json!({"error":"runtime_unavailable","detail":api_error_detail(error)})),
        };
        return (200,json!({"backends":backend_catalog(&routes),"home":dirs::home_dir().map(|path|path.to_string_lossy().into_owned())}));
    }
    // Dispatch creates carry an execution-side receipt key and use the same
    // placement and fingerprint rules as hosted HTTP.
    if kind == "create_session" && dispatch_create(&payload) {
        return execute(ctx, kind, payload).await;
    }
    if matches!(kind,"models"|"create_session"){
        let key=payload["backend_key"].as_str().unwrap_or_default().to_owned();
        // Legacy prefixed keys keep working for older phones and direct callers.
        if !key.starts_with("dsh:") && !key.starts_with("gui:"){
            let canonical=match canonical_backend_key(&key){
                Some(canonical)=>canonical,
                None=>return (400,json!({"error":"bad_request","detail":format!("Unknown backend '{key}'")})),
            };
            let routes=match backend_routes(&ctx).await{
                Ok(routes)=>routes,
                Err(error)=>return (503,json!({"error":"runtime_unavailable","detail":api_error_detail(error)})),
            };
            match resolve_backend_route(&routes,&canonical,payload["runtime"].as_str()) {
                Ok(route)=>payload["backend_key"]=match route.runtime{
                    Some(runtime)=>json!(format!("{runtime}:{}",route.key)),
                    None=>json!(route.key),
                },
                Err(ApiError::BadRequest(detail))=>return (400,json!({"error":"bad_request","detail":detail})),
                Err(err)=>return (503,json!({"error":"runtime_unavailable","detail":api_error_detail(err)})),
            }
        }
    }
    execute(ctx,kind,payload).await
}

/// One history page for the account relay or self-hosted sync server.
/// `from == 0` asks for the newest window, as the sync server's history does.
/// Terminal frames and status projections never enter the mobile timeline.
fn history(ctx: &Ctx, payload: &Value) -> (u16, Value) {
    let Some(id) = payload["local_session_id"].as_u64() else {
        return (400, json!({"error":"bad_request","detail":"local_session_id is required"}));
    };
    let from = payload["from"].as_u64().unwrap_or(0);
    let before = payload["before"].as_u64();
    let limit = payload["limit"].as_u64().unwrap_or(1000).clamp(1, 2000) as usize;
    let events = if ctx.runtimes.contains(id) {
        let target_id = ctx
            .runtimes
            .snapshot(id)
            .filter(|dto| dto["status"] == "exited")
            .and_then(|dto| {
                let primary = dto["session_uuid"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| dto["native_thread_id"].as_str().filter(|s| !s.is_empty()))
                    .unwrap_or_default();
                if primary.is_empty() {
                    return None;
                }
                let aliases = ctx.runtimes.expand_aliases(primary, &[]);
                ctx.runtimes.resolve_live("", primary, &aliases)
            })
            .unwrap_or(id);
        match ctx.runtimes.mobile_history_before(target_id, from, before, limit) {
            Ok(events) => events,
            Err(error) => {
                return (503, json!({"error":"runtime_unavailable","detail":error.to_string()}))
            }
        }
    } else {
        ctx.bus.history_for(id, from, usize::MAX, payload["after_seq"].as_u64())
    };
    let mut events: Vec<EventEnvelope> = events
        .into_iter()
        .filter(|event| {
            !matches!(
                event.r#type.as_str(),
                "pty_bytes" | "shell.pty_bytes" | "session.status"
            )
        })
        .collect();
    if let Some(before) = before {
        events.retain(|event| event.ts < before);
        let keep_from = events.len().saturating_sub(limit);
        if keep_from > 0 {
            events.drain(..keep_from);
        }
    } else if from == 0 && events.len() > limit {
        events.drain(..events.len() - limit);
    } else {
        events.truncate(limit);
    }
    // A retired runtime alias still belongs to the requested conversation.
    for event in &mut events {
        event.session_id = id;
    }
    (200, json!({ "events": events }))
}

fn dispatch_create(payload: &Value) -> bool {
    payload["idempotency_key"].as_str().is_some_and(|key| key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX))
}

fn validate_bot_runtime(value: &Value, trusted_partner: bool) -> Result<BotRuntime, ApiError> {
    let runtime: BotRuntime = serde_json::from_value(value.clone())
        .map_err(|error| ApiError::BadRequest(error.to_string()))?;
    if !runtime.child && !trusted_partner {
        return Err(ApiError::BadRequest("External session creation requires bot_runtime.child=true".into()));
    }
    Ok(runtime)
}

async fn execute_inner(ctx: Arc<Ctx>, kind: &str, payload: Value, trusted_partner: bool) -> Result<Value, ApiError> {
    let bot_runtime = if kind == "create_session" {
        payload.get("bot_runtime").filter(|value| !value.is_null())
            .map(|value| validate_bot_runtime(value, trusted_partner)).transpose()?
    } else {
        None
    };
    if kind == "create_session" && dispatch_create(&payload) {
        // Cloud setup has a narrower contract than the admin hosted route.
        // Carry only the dispatch fields across this boundary.
        if payload["permission_mode"].as_str().is_some_and(|mode| {
            !matches!(mode, "default" | "acceptEdits" | "plan" | "bypass" | "bypassPermissions")
        }) {
            return Err(ApiError::BadRequest("Unsupported permission mode".into()));
        }
        let mut request = json!({});
        for field in ["idempotency_key", "backend_key", "cwd", "title", "prompt", "permission_mode", "bot_runtime"] {
            if let Some(value) = payload.get(field) {
                request[field] = value.clone();
            }
        }
        return crate::hosted_sessions::create_dispatched_session(ctx, request).await;
    }
    if matches!(kind,"models"|"create_session") {
        let runtime=payload["backend_key"].as_str().and_then(|key|key.split_once(':')).map(|(runtime,_)|runtime).filter(|runtime|matches!(*runtime,"dsh"|"gui"));
        if let Some(runtime)=runtime {
            if kind == "create_session" && payload["strict_selection"] == true {
                return Err(ApiError::BadRequest("Use the session tools endpoint for delegated runtime selection".into()));
            }
            if kind == "create_session" {
                let cwd = payload["cwd"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
                    .or_else(dirs::home_dir)
                    .ok_or_else(|| ApiError::BadRequest("cwd is required".into()))?;
                return crate::hosted_sessions::create_runtime_session(
                    &ctx,
                    runtime,
                    payload["backend_key"].as_str().unwrap_or_default(),
                    &cwd,
                    payload["resume_session_uuid"].as_str(),
                    payload["permission_mode"].as_str(),
                    payload["model"].as_str(),
                    payload["reasoning_effort"].as_str(),
                    crate::hosted_sessions::DshOptions::deserialize(&payload)
                        .map_err(|error| ApiError::BadRequest(error.to_string()))?
                        .with_bot_runtime(bot_runtime),
                    payload["title"].as_str(),
                    payload["prompt"].as_str(),
                    payload["system_prompt"].as_str(),
                )
                .await;
            }
            return ctx.runtimes.request(runtime,None,kind,payload.clone(),&uuid::Uuid::new_v4().to_string()).await.map_err(|e|ApiError::BadRequest(e.to_string()));
        }
    }
    let decode = |error: serde_json::Error| ApiError::BadRequest(error.to_string());
    match kind {
        kode_relay_protocol::SETUP_KIND_MODEL_QUOTA => {
            let query = serde_json::from_value(payload).map_err(decode)?;
            let Json(snapshot) = crate::get_model_quota(Query(query)).await;
            serde_json::to_value(snapshot).map_err(|error| ApiError::Internal(error.to_string()))
        }
        kode_relay_protocol::SETUP_KIND_MEMORY_PENDING => {
            memory_list_pending(Extension(ctx)).await.map(|Json(value)| value)
        }
        kode_relay_protocol::SETUP_KIND_MEMORY_REVIEW => {
            let id = payload["id"].as_str()
                .ok_or_else(|| ApiError::BadRequest("id is required".into()))?.to_owned();
            let req = serde_json::from_value(payload).map_err(decode)?;
            memory_review(Extension(ctx), Path(id), Json(req)).await.map(|Json(value)| value)
        }
        kode_relay_protocol::SETUP_KIND_MEMORY_SEARCH => {
            let query = serde_json::from_value(payload).map_err(decode)?;
            memory_search(Extension(ctx), Query(query)).await.map(|Json(value)| value)
        }
        kode_relay_protocol::SETUP_KIND_MEMORY_RECENT => {
            let query = serde_json::from_value(payload).map_err(decode)?;
            memory_recent(Extension(ctx), Query(query)).await.map(|Json(value)| value)
        }
        kode_relay_protocol::SETUP_KIND_BOT_ROSTER => {
            let hub = require_messaging_hub(&ctx)?;
            tokio::task::spawn_blocking(move || crate::messaging::mobile_bot_roster(&hub))
                .await
                .map_err(|e| ApiError::Internal(e.to_string()))?
                .map_err(|e| ApiError::Internal(e.to_string()))
        }
        kode_relay_protocol::SETUP_KIND_BOT_WATCHES => {
            let hub = require_messaging_hub(&ctx)?;
            let bot = explicit_bot_filter(&payload)?;
            crate::messaging::ext::watches::view(&hub, bot)
                .map_err(|e| ApiError::Internal(e.to_string()))
        }
        kode_relay_protocol::SETUP_KIND_BOT_TASKS_LIST => {
            let hub = require_messaging_hub(&ctx)?;
            let bot = explicit_bot_filter(&payload)?;
            let tasks = crate::messaging::ext::tasks::view(&hub, bot)
                .map_err(|e| ApiError::Internal(e.to_string()))?;
            Ok(json!({"tasks": tasks}))
        }
        kode_relay_protocol::SETUP_KIND_BOT_TASKS_CHANGE => {
            let hub = require_messaging_hub(&ctx)?;
            let change: crate::messaging::ext::tasks::Change =
                serde_json::from_value(payload).map_err(decode)?;
            tokio::task::spawn_blocking(move || crate::messaging::ext::tasks::apply_change(&hub, change))
                .await.map_err(|error| ApiError::Internal(error.to_string()))?.map_err(map_ext_error)
        }
        kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_GET => {
            let hub = require_messaging_hub(&ctx)?;
            let session_id = payload["session_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ApiError::BadRequest("session_id is required".into()))?;
            let state = hub
                .store
                .cursor_state(hub.node_id(), session_id)
                .map_err(|e| ApiError::Internal(e.to_string()))?;
            serde_json::to_value(state).map_err(|e| ApiError::Internal(e.to_string()))
        }
        kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_ADVANCE => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct AdvanceCursorBody {
                #[serde(default)]
                seen: Option<u64>,
                #[serde(default)]
                noted: Option<u64>,
            }
            let hub = require_messaging_hub(&ctx)?;
            let session_id = payload["session_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ApiError::BadRequest("session_id is required".into()))?;
            let req: AdvanceCursorBody =
                serde_json::from_value(payload["body"].clone()).map_err(decode)?;
            if req.seen.is_none() && req.noted.is_none() {
                return Err(ApiError::BadRequest(
                    "at least one of seen or noted is required".into(),
                ));
            }
            let state = hub
                .store
                .advance_cursor(hub.node_id(), session_id, req.seen, req.noted)
                .map_err(|e| ApiError::Internal(e.to_string()))?;
            serde_json::to_value(state).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "worker_inventory" => Ok(crate::worker_inventory::collect(ctx).await),
        "backends" => {
            let routes = local_backend_routes(&ctx).await?;
            Ok(json!({
                "backends": backend_catalog(&routes),
                "home": dirs::home_dir().map(|path| path.to_string_lossy().into_owned()),
            }))
        }
        "models" => {
            let key = payload["backend_key"]
                .as_str()
                .ok_or_else(|| ApiError::BadRequest("backend_key is required".into()))?;
            let Json(result) = list_backend_models(Extension(ctx), Path(key.to_owned())).await?;
            serde_json::to_value(result).map_err(|e| ApiError::Internal(e.to_string()))
        }
        "directories" => {
            let path = payload["path"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| dirs::home_dir().map(|p| p.to_string_lossy().into_owned()))
                .ok_or_else(|| ApiError::BadRequest("path is required".into()))?;
            let show_hidden = payload["show_hidden"].as_bool().unwrap_or(false);
            // Directory enumeration must not block the socket/runtime worker.
            tokio::task::spawn_blocking(move || {
                let rt = tokio::runtime::Handle::current();
                rt.block_on(fs_list(Query(FsListQuery {
                    path,
                    show_hidden,
                    files: false,
                })))
                .map(|Json(value)| value)
            })
            .await
            .map_err(|e| ApiError::Internal(e.to_string()))?
        }
        "create_session" => {
            let req: MobileCreate =
                serde_json::from_value(payload).map_err(|e| ApiError::BadRequest(e.to_string()))?;
            if req.permission_mode.as_deref().is_some_and(|mode| {
                !matches!(mode, "default" | "acceptEdits" | "plan" | "bypass" | "bypassPermissions")
            }) {
                return Err(ApiError::BadRequest("Unsupported permission mode".into()));
            }
            let resume_uuid = req
                .resume_session_uuid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let (backend, cfg, _, profile_id) = ctx.launch_backend(&req.backend_key, resume_uuid.as_deref()).await
                .map_err(|error| ApiError::BadRequest(format!("Backend is unavailable on this desktop: {error}")))?;
            if !cfg.is_enabled() || backend_probe::which(&cfg.command).is_none() {
                return Err(ApiError::BadRequest("Backend is unavailable on this desktop".into()));
            }
            if req.model.as_ref().is_some_and(|m| !m.trim().is_empty())
                && cfg.model_flag.is_none() && cfg.acp.is_none()
            {
                return Err(ApiError::BadRequest(
                    "Backend does not support model selection".into(),
                ));
            }
            if req.strict_selection {
                if let Some(model) = &req.model {
                    let advertised = model_discovery::discover_models_with_config_cached(&req.backend_key, &cfg, true)
                        .await.map_err(ApiError::BadRequest)?;
                    // DSH names effort-qualified CLIs (`gemini-4-carbon-medium`)
                    // by a base id plus the effort.
                    model_discovery::resolve_terminal_route(&advertised.models, model, req.reasoning_effort.as_deref())
                        .ok_or_else(|| ApiError::BadRequest(format!("Model {model} is not advertised by this Agent on this desktop")))?;
                }
            }
            let cwd = req
                .cwd
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .or_else(dirs::home_dir)
                .ok_or_else(|| ApiError::BadRequest("cwd is required".into()))?;
            if !cwd.is_absolute() || !cwd.is_dir() {
                return Err(ApiError::BadRequest(
                    "Working directory must be an existing absolute directory on the desktop"
                        .into(),
                ));
            }
            // Tell the caller whether it still has to send the persona itself.
            let persona = req.system_prompt.as_deref().map(|persona| {
                kode_core::session::inject_persona(&cfg.args, cfg.protocol_key(&req.backend_key), persona).is_some()
            });
            let requested_title = req
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.chars().count() <= 200)
                .map(str::to_owned);
            let extra_args = if let Some(runtime) = bot_runtime {
                let hub = require_messaging_hub(&ctx)?;
                Some(messaging::agents::bot_extension_args(
                    &hub, &backend, profile_id.as_deref(), &runtime.bot_id, runtime.child,
                    runtime.allowed_plugin_ids.as_deref(),
                ).await.map_err(|error| ApiError::BadRequest(error.to_string()))?)
            } else {
                None
            };
            let Json(mut dto) = create_session(
                Extension(ctx.clone()),
                Json(CreateSessionReq {
                    agent_authority_node_id: None,
                    naming_prompt: None,
                    transport: None,
                    backend_key: req.backend_key,
                    cols: None,
                    rows: None,
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    resume_session_uuid: resume_uuid,
                    permission_mode: req.permission_mode,
                    model: req.model,
                    memory_context: None,
                    extra_args,
                    reasoning_effort: req.reasoning_effort,
                    prompt: None,
                    headless: false,
                    runtime: req.runtime,
                    title: requested_title.clone(),
                    term_theme: None,
                    system_prompt: req.system_prompt,
                }),
            )
            .await?;
            if let Some(title) = requested_title {
                let mut updated_dto = None;
                if let Some(s) = ctx.sessions.lock().get_mut(&dto.id) {
                    s.state.title = title.clone();
                    s.state.title_pinned = true;
                    dto.title = title;
                    updated_dto = Some(session_to_dto(s));
                }
                if let Some(snap_dto) = updated_dto {
                    ctx.bus.emit(EventEnvelope::new(
                        dto.id,
                        "session.updated",
                        serde_json::to_value(snap_dto).unwrap_or_default(),
                    ));
                }
            }
            let mut value = serde_json::to_value(dto).map_err(|e| ApiError::Internal(e.to_string()))?;
            if let Some(applied) = persona {
                value["system_prompt"] = json!(if applied { "applied" } else { "unsupported" });
            }
            Ok(value)
        }
        _ => Err(ApiError::BadRequest(
            "Unsupported mobile setup operation".into(),
        )),
    }
}

fn explicit_bot_filter(payload: &Value) -> Result<Option<&str>, ApiError> {
    let bot = payload["bot"].as_str().filter(|s| !s.is_empty());
    if let Some(id) = bot {
        crate::messaging::bots::require_explicit_id(id).map_err(|e| ApiError::BadRequest(e.to_string()))?;
    }
    Ok(bot)
}

fn require_messaging_hub(ctx: &Ctx) -> Result<Arc<crate::messaging::Hub>, ApiError> {
    ctx.node_hub
        .lock()
        .upgrade()
        .ok_or_else(|| ApiError::ServiceUnavailable("Messaging hub is unavailable on this Host".into()))
}

fn map_ext_error(err: crate::messaging::ext::Error) -> ApiError {
    match err.0 {
        StatusCode::BAD_REQUEST => ApiError::BadRequest(err.1),
        StatusCode::NOT_FOUND => ApiError::NotFound(err.1),
        StatusCode::CONFLICT => ApiError::Conflict(err.1),
        StatusCode::SERVICE_UNAVAILABLE => ApiError::ServiceUnavailable(err.1),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => ApiError::Unauthorized,
        _ => ApiError::Internal(err.1),
    }
}

#[cfg(test)]
#[test]
fn mobile_setup_external_bot_runtime_cannot_request_main_scope() {
    let value = json!({"botId":"partner","child":false});
    assert!(validate_bot_runtime(&value, false).is_err());
    assert!(!validate_bot_runtime(&value, true).unwrap().child);
}

#[cfg(test)]
#[test]
fn mobile_setup_bot_runtime_defaults_to_child_and_preserves_explicit_allowlist() {
    let request: MobileCreate = serde_json::from_value(json!({
        "backend_key":"claude",
        "bot_runtime":{"botId":"partner","allowed_plugin_ids":[]}
    })).unwrap();
    let runtime = request._bot_runtime.unwrap();
    assert_eq!(runtime.bot_id, "partner");
    assert!(runtime.child);
    assert_eq!(runtime.allowed_plugin_ids, Some(Vec::new()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pa_mobile_router_disallows_unrelated_routes_and_unowned_private_sessions() {
        let ctx = build_test_ctx(Config::default(), "pa-proxy-test".into());
        for (method, uri, status) in [
            ("GET", "/api/v1/sessions", 404),
            ("PUT", "/api/v1/pa/state", 405),
            ("DELETE", "/api/v1/pa/incognito/100", 404),
        ] {
            let (actual, body) = execute_hosted(
                ctx.clone(), kode_relay_protocol::SETUP_KIND_PA_MOBILE,
                json!({"method":method,"uri":uri,"binding_id":"phone"}),
            ).await;
            assert_eq!(actual, status, "{uri}: {body}");
        }
    }

    #[test]
    fn pa_setup_only_accepts_known_dsh_cli_profiles() {
        for kind in ["claude", "codex", "cursor", "codebuddy", "gemini", "opencode", "kimi", "antigravity"] {
            let id = format!("builtin-{kind}");
            assert_eq!(pa_builtin(&format!("dsh:{id}")), Some(id.as_str()));
        }
        for key in ["gui:builtin-kimi", "dsh:builtin-dsh", "dsh:builtin-custom", "builtin-codebuddy"] {
            assert_eq!(pa_builtin(key), None);
        }
    }

    #[test]
    fn canonical_backend_key_folds_runtime_prefixes_and_hides_builtins() {
        assert_eq!(canonical_backend_key("codebuddy").as_deref(), Some("codebuddy"));
        assert_eq!(canonical_backend_key("gui:codebuddy").as_deref(), Some("codebuddy"));
        assert_eq!(canonical_backend_key("dsh:kode-codebuddy").as_deref(), Some("codebuddy"));
        assert_eq!(canonical_backend_key("dsh:kode-tclaude").as_deref(), Some("tclaude"));
        assert_eq!(canonical_backend_key("dsh:builtin-antigravity").as_deref(), Some("antigravity"));
        assert_eq!(canonical_backend_key("builtin-dsh"), None);
        assert_eq!(canonical_backend_key("dsh:builtin-claude"), None);
        assert_eq!(canonical_backend_key("gui:"), None);
        assert_eq!(canonical_backend_key("bad key/../x"), None);
    }

    #[test]
    fn backend_catalog_shows_one_row_per_backend_with_internal_routes() {
        let mut routes = std::collections::BTreeMap::new();
        for (canonical, route) in [
            ("codebuddy", BackendRoute { runtime: None, key: "codebuddy".into(), bypass_label: Some("Full access".into()), model_flag: None }),
            ("codebuddy", BackendRoute { runtime: Some("gui"), key: "codebuddy".into(), bypass_label: None, model_flag: Some("--model".into()) }),
            ("codebuddy", BackendRoute { runtime: Some("dsh"), key: "kode-codebuddy".into(), bypass_label: None, model_flag: Some("--model".into()) }),
            ("codex", BackendRoute { runtime: Some("gui"), key: "codex".into(), bypass_label: None, model_flag: None }),
            ("codex", BackendRoute { runtime: Some("dsh"), key: "kode-codex".into(), bypass_label: None, model_flag: None }),
        ] {
            push_backend_route(&mut routes, canonical.into(), route);
        }
        let rows = backend_catalog(&routes);
        assert_eq!(rows.len(), 2, "dsh, gui and headless entries collapse into one backend");
        assert_eq!(rows[0]["key"], "codebuddy");
        assert_eq!(rows[0]["display_name"], "codebuddy");
        assert_eq!(rows[0]["routes"].as_array().unwrap().len(), 3);
        assert_eq!(rows[0]["bypass_label"], "Full access");
        assert_eq!(rows[0]["model_flag"], "--model");
        assert_eq!(rows[1]["model_flag"], Value::Null, "backends without model support stay quiet");
        assert!(rows.iter().all(|row| !row["key"].as_str().unwrap().contains(':')));
        assert!(rows.iter().all(|row| !row["display_name"].as_str().unwrap().contains('·')));
    }

    #[test]
    fn runtime_rows_keep_their_own_key_and_launch_flags() {
        let mut routes = std::collections::BTreeMap::new();
        push_backend_rows(&mut routes, Some("dsh"), &[
            json!({"key":"dsh:kode-codebuddy","display_name":"CodeBuddy · dsh","enabled":true,"model_flag":"--model"}),
            json!({"key":"dsh:builtin-dsh","enabled":true,"model_flag":"--model"}),
        ]);
        push_backend_rows(&mut routes, Some("gui"), &[
            json!({"key":"gui:codebuddy","display_name":"CodeBuddy · Kode","enabled":true,"model_flag":"--model","bypass_label":"Bypass permissions"}),
        ]);
        assert_eq!(routes.len(), 1, "built-ins never reach the phone");
        let entries = &routes["codebuddy"];
        assert_eq!(entries.len(), 2);
        assert_eq!((entries[0].runtime, entries[0].key.as_str()), (Some("dsh"), "kode-codebuddy"));
        assert_eq!((entries[1].runtime, entries[1].key.as_str()), (Some("gui"), "codebuddy"));
        let row = &backend_catalog(&routes)[0];
        assert_eq!(row["bypass_label"], "Bypass permissions");
        assert_eq!(row["model_flag"], "--model");
        assert_eq!(row["routes"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn standalone_antigravity_routes_to_the_builtin_acp_profile() {
        let mut routes = std::collections::BTreeMap::new();
        push_backend_rows(&mut routes, Some("dsh"), &[
            json!({"key":"dsh:builtin-antigravity","enabled":true,"model_flag":"--model"}),
            json!({"key":"dsh:builtin-dsh","enabled":true}),
        ]);
        let rows = backend_catalog(&routes);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["key"], "antigravity");
        let route = resolve_backend_route(&routes, "antigravity", None).unwrap();
        assert_eq!(route.runtime, Some("dsh"));
        assert_eq!(route.key, "builtin-antigravity");
    }

    #[test]
    fn resolve_backend_route_follows_the_desktop_view_and_falls_back() {
        let mut routes = std::collections::BTreeMap::new();
        push_backend_route(&mut routes, "codebuddy".into(), BackendRoute { runtime: Some("dsh"), key: "kode-codebuddy".into(), bypass_label: None, model_flag: None });
        push_backend_route(&mut routes, "codebuddy".into(), BackendRoute { runtime: Some("gui"), key: "codebuddy".into(), bypass_label: None, model_flag: None });
        push_backend_route(&mut routes, "codex".into(), BackendRoute { runtime: Some("gui"), key: "codex".into(), bypass_label: None, model_flag: None });
        // Auto routing follows the desktop's own view setting, whatever the
        // test host happens to have saved.
        let preferred = if crate::host_discovery::preferred_session_view() == "view" {
            "dsh"
        } else {
            "gui"
        };
        assert_eq!(resolve_backend_route(&routes, "codebuddy", None).unwrap().runtime, Some(preferred));
        assert_eq!(resolve_backend_route(&routes, "codebuddy", Some("auto")).unwrap().runtime, Some(preferred));
        // A backend only one frontend advertises still resolves to that frontend.
        assert_eq!(resolve_backend_route(&routes, "codex", Some("auto")).unwrap().runtime, Some("gui"));
        assert_eq!(
            resolve_backend_route(&routes, "codebuddy", Some("dsh")).unwrap().key,
            "kode-codebuddy"
        );
        assert!(resolve_backend_route(&routes, "codex", Some("dsh")).is_err());
        assert!(resolve_backend_route(&routes, "builtin-dsh", None).is_err());
        assert!(resolve_backend_route(&routes, "unknown", None).is_err());
    }

    #[tokio::test]
    async fn runtime_backends_reply_never_requests_another_catalogue() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = build_test_ctx(Config::default(), "test-backends-recursion".into());
        ctx.runtimes.open(&dir.path().join("runtimes.db")).unwrap();
        ctx.runtimes
            .publish(
                &ctx,
                serde_json::from_value::<crate::runtime::Publication>(
                    json!({"runtime":"gui","boot_id":"gui-test","sessions":[]}),
                ).unwrap(),
            )
            .unwrap();
        assert!(ctx.runtimes.available("gui"));
        let (status, body) = tokio::time::timeout(
            Duration::from_secs(3),
            execute(ctx.clone(), "backends", json!({})),
        )
        .await
        .expect("a GUI backends reply must not wait for a runtime command it cannot claim");
        assert_eq!(status, 200, "{body}");
        assert!(body["backends"].as_array().unwrap().iter().all(|row| !row["key"].as_str().unwrap().contains(':')));
    }

    #[test]
    fn delegation_native_effort_uses_protocol_flags_and_only_advertised_levels() {
        let model = model_discovery::DiscoveredModel {
            id: "m".into(), label: "M".into(), description: None, is_default: true,
            default_reasoning_effort: None,
            reasoning_efforts: vec!["high".into()],
        };
        assert_eq!(desktop_effort_args("tcodex", &model, "high").unwrap(), ["-c", "model_reasoning_effort=\"high\""]);
        assert_eq!(desktop_effort_args("claude", &model, "high").unwrap(), ["--effort", "high"]);
        // tclaude and CodeBuddy accept the same flag once the model advertises the level.
        assert_eq!(desktop_effort_args("tclaude", &model, "high").unwrap(), ["--effort", "high"]);
        assert_eq!(desktop_effort_args("codebuddy", &model, "high").unwrap(), ["--effort", "high"]);
        // DSH's "leave it to the model" values launch without a flag.
        for protocol in ["codex", "tclaude", "antigravity"] {
            for effort in ["default", "enabled"] {
                assert!(desktop_effort_args(protocol, &model, effort).unwrap().is_empty());
            }
        }
        assert!(desktop_effort_args("codex", &model, "max").is_err());
        assert!(desktop_effort_args("antigravity", &model, "high").is_err());
        assert!(desktop_effort_args("codex", &model, "--help").is_err());
    }

    /// A shared-registry launch catalog: one Agent with a DSH default selection.
    fn catalog_with_default(backend_key: &str, config: &BackendConfig, profile_id: &str, selection: Value) -> crate::messaging::agents::Catalog {
        use std::collections::HashMap;
        crate::messaging::agents::Catalog {
            backends: HashMap::from([(backend_key.into(), config.clone())]),
            names: HashMap::from([(backend_key.into(), "Fixture".into())]),
            ids: HashMap::from([(profile_id.into(), backend_key.into())]),
            active_ids: [profile_id].into_iter().map(str::to_owned).collect(),
            bindings: json!({}),
            extension_args: HashMap::new(),
            read_only: Default::default(),
            aliases: HashMap::new(),
            default_profile_id: Some(profile_id.into()),
            model_defaults: json!({ (profile_id): selection }),
        }
    }

    async fn recorded_arguments(dir: &std::path::Path) -> String {
        let path = dir.join("arguments");
        for _ in 0..100 {
            if let Ok(value) = std::fs::read_to_string(&path) {
                return value;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the fixture CLI was never launched");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_sessions_follow_dsh_default_model_selections() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        // A tclaude stand-in that answers both model probes and records its launch arguments.
        let cli = dir.path().join("tclaude-fixture");
        std::fs::write(&cli, r#"#!/bin/sh
if [ "$1" = --model ] && [ "$2" = kode-model-discovery ]; then
  printf 'model "%s" is not available.\nAvailable models: claude-a[1m], claude-b[1m]\n' "$2"
  exit 1
fi
if [ "$1" = --print ]; then
  read -r request
  printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"kode-models","response":{"models":[{"value":"claude-a[1m]","displayName":"claude-a[1m]","supportsEffort":true,"supportedEffortLevels":["high"]},{"value":"claude-b[1m]","displayName":"claude-b[1m]","supportsEffort":true,"supportedEffortLevels":["low","high","max"]}]}}}'
  exit 0
fi
printf '%s\n' "$@" > "$(dirname "$0")/arguments"
while read -r line; do :; done
"#).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut config = Config::default();
        let mut cfg = config.backends.get_mut("tclaude").unwrap().clone();
        cfg.enabled = Some(true);
        cfg.command = cli.to_str().unwrap().into();
        cfg.args.clear();
        let launch = |command: &str, selection: &Value| {
            let mut cfg = cfg.clone();
            cfg.command = command.into();
            let base = config.clone();
            let ctx = build_test_ctx(base, "test-terminal-defaults".into());
            *ctx.agent_backends.write() = Some(catalog_with_default("tclaude", &cfg, "kode-tclaude", selection.clone()));
            ctx
        };
        let create = |ctx: Arc<Ctx>, input: Value| execute(ctx, "create_session", input);

        // DSH's "default" effort means the model's own effort: no flag is passed.
        let working = cli.to_str().unwrap();
        let ctx = launch(working, &json!({"model": "claude-a[1m]", "reasoningEffort": "default"}));
        let (status, dto) = create(ctx.clone(), json!({"backend_key":"tclaude","cwd":dir.path()})).await;
        assert_eq!(status, 200, "{dto}");
        let argv = recorded_arguments(dir.path()).await;
        std::fs::remove_file(dir.path().join("arguments")).unwrap();
        kill_session(Extension(ctx), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--model\nclaude-a[1m]\n"), "{argv}");
        assert!(!argv.contains("--effort"), "{argv}");
        assert_eq!(dto["model"], "claude-a[1m]");
        assert_eq!(dto["reasoning_effort"], "default");

        // A default effort this CLI cannot honor in a terminal is a preference,
        // not a reason to refuse the session.
        let ctx = launch(working, &json!({"model": "claude-b[1m]", "reasoningEffort": "medium"}));
        let (status, dto) = create(ctx.clone(), json!({"backend_key":"tclaude","cwd":dir.path()})).await;
        assert_eq!(status, 200, "{dto}");
        let argv = recorded_arguments(dir.path()).await;
        std::fs::remove_file(dir.path().join("arguments")).unwrap();
        kill_session(Extension(ctx), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--model\nclaude-b[1m]\n"), "{argv}");
        assert!(!argv.contains("--effort"), "{argv}");
        assert!(dto["reasoning_effort"].is_null(), "{dto}");

        // An inherited effort the model advertises reaches the CLI.
        let ctx = launch(working, &json!({"model": "claude-b[1m]", "reasoningEffort": "max"}));
        let (status, dto) = create(ctx.clone(), json!({"backend_key":"tclaude","cwd":dir.path()})).await;
        assert_eq!(status, 200, "{dto}");
        let argv = recorded_arguments(dir.path()).await;
        kill_session(Extension(ctx), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--effort\nmax\n"), "{argv}");
        assert_eq!(dto["reasoning_effort"], "max");
        std::fs::remove_file(dir.path().join("arguments")).unwrap();

        // A CLI whose catalogue cannot be read at all is no reason to refuse
        // the session either.
        let broken = dir.path().join("tclaude-broken-fixture");
        std::fs::write(&broken, r#"#!/bin/sh
case "$1" in --model| --print) exit 4 ;; esac
printf '%s\n' "$@" > "$(dirname "$0")/arguments"
while read -r line; do :; done
"#).unwrap();
        std::fs::set_permissions(&broken, std::fs::Permissions::from_mode(0o755)).unwrap();
        let ctx = launch(broken.to_str().unwrap(), &json!({"model": "claude-c[1m]", "reasoningEffort": "high"}));
        let (status, dto) = create(ctx.clone(), json!({"backend_key":"tclaude","cwd":dir.path()})).await;
        assert_eq!(status, 200, "{dto}");
        let argv = recorded_arguments(dir.path()).await;
        std::fs::remove_file(dir.path().join("arguments")).unwrap();
        kill_session(Extension(ctx), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--model\nclaude-c[1m]\n"), "{argv}");
        assert!(!argv.contains("--effort"), "{argv}");
        assert!(dto["reasoning_effort"].is_null(), "{dto}");
        // An explicit selection on the same CLI stays strict.
        let mut strict_config = Config::default();
        let broken_cfg = strict_config.backends.get_mut("tclaude").unwrap();
        broken_cfg.enabled = Some(true);
        broken_cfg.command = broken.to_str().unwrap().into();
        broken_cfg.args.clear();
        let ctx = build_test_ctx(strict_config, "test-terminal-defaults-strict".into());
        let (status, body) = execute(ctx, "create_session", json!({"backend_key":"tclaude","cwd":dir.path(),
            "model":"claude-c[1m]","reasoning_effort":"high"})).await;
        assert_eq!(status, 400, "{body}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delegated_terminal_selection_accepts_dsh_model_routes() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        // An Antigravity stand-in publishing one row per effort level.
        let cli = dir.path().join("agy-fixture");
        std::fs::write(&cli, r#"#!/bin/sh
if [ "$1" = models ]; then
  printf 'Fetching available models...\ngemini-4-carbon-medium\tGemini 4 Carbon (Medium)\ngemini-4-carbon-high\tGemini 4 Carbon (High)\ngemini-4-carbon-low\tGemini 4 Carbon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n'
  exit 0
fi
printf '%s\n' "$@" > "$(dirname "$0")/arguments"
while read -r line; do :; done
"#).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut config = Config::default();
        let cfg = config.backends.get_mut("antigravity").unwrap();
        cfg.enabled = Some(true);
        cfg.command = cli.to_str().unwrap().into();
        cfg.args.clear();
        cfg.acp = None;
        let ctx = build_test_ctx(config, "test-terminal-routes".into());
        let run = |input: Value| execute(ctx.clone(), "create_session", input);
        let cwd = dir.path().to_str().unwrap();
        // The DSH route `gemini-4-carbon` + `medium` launches the row that carries it.
        let (status, dto) = run(json!({"backend_key":"antigravity","cwd":cwd,"model":"gemini-4-carbon",
            "reasoning_effort":"medium","strict_selection":true})).await;
        assert_eq!(status, 200, "{dto}");
        let argv = recorded_arguments(dir.path()).await;
        kill_session(Extension(ctx.clone()), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--model\ngemini-4-carbon-medium\n"), "{argv}");
        assert!(!argv.contains("--effort"), "{argv}");
        assert_eq!(dto["reasoning_effort"], "medium");
        std::fs::remove_file(dir.path().join("arguments")).unwrap();
        // The base id alone is launched as addressed, for the CLI's default effort.
        let (status, dto) = run(json!({"backend_key":"antigravity","cwd":cwd,"model":"gemini-4-carbon",
            "strict_selection":true})).await;
        assert_eq!(status, 200, "{dto}");
        let argv = recorded_arguments(dir.path()).await;
        kill_session(Extension(ctx.clone()), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--model\ngemini-4-carbon\n"), "{argv}");
        let (status, dto) = run(json!({"backend_key":"antigravity","cwd":cwd,"model":"gemini-4-carbon",
            "reasoning_effort":"default","strict_selection":true})).await;
        assert_eq!(status, 200, "{dto}");
        kill_session(Extension(ctx.clone()), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        // An effort this CLI publishes no row for stays unadvertised.
        let (status, body) = run(json!({"backend_key":"antigravity","cwd":cwd,"model":"gemini-4-carbon",
            "reasoning_effort":"xhigh","strict_selection":true})).await;
        assert_eq!(status, 400, "{body}");
        assert!(body["detail"].as_str().unwrap().contains("not advertised"), "{body}");
        let (status, body) = run(json!({"backend_key":"antigravity","cwd":cwd,"model":"claude-opus-5-5",
            "strict_selection":true})).await;
        assert_eq!(status, 400, "{body}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delegation_native_spawn_receives_scanned_model_and_effort_arguments() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("codex-fixture");
        std::fs::write(&cli, r#"#!/bin/sh
if [ "$1" = --help ] || [ "$1" = --version ]; then exit 0; fi
if [ "$1" = app-server ]; then
  read -r initialize
  echo '{"id":1,"result":{}}'
  read -r initialized
  read -r list
  echo '{"id":2,"result":{"data":[{"id":"m","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}}'
else
  printf '%s\n' "$@" > "$(dirname "$0")/arguments"
  while read -r cmd; do :; done
fi
"#).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut config = Config::default();
        let cfg = config.backends.get_mut("codex").unwrap();
        cfg.enabled = Some(true);
        cfg.command = cli.to_str().unwrap().into();
        cfg.args.clear();
        let ctx = build_test_ctx(config, "test-delegation".into());
        let input = json!({"backend_key":"codex","cwd":dir.path(),"model":"m","strict_selection":true,"reasoning_effort":"high"});
        let (status, dto) = execute(ctx.clone(), "create_session", input).await;
        assert_eq!(status, 200, "{dto}");
        let mut argv = String::new();
        for _ in 0..50 {
            if let Ok(value) = std::fs::read_to_string(dir.path().join("arguments")) { argv = value; break }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        kill_session(Extension(ctx.clone()), Path(dto["id"].as_u64().unwrap())).await.unwrap();
        assert!(argv.contains("--model\nm\n"), "{argv}");
        assert!(argv.contains("-c\nmodel_reasoning_effort=\"high\"\n"), "{argv}");
        assert_eq!(dto["reasoning_effort"], "high");
        let bad = json!({"backend_key":"codex","cwd":dir.path(),"model":"m","strict_selection":true,"reasoning_effort":"max"});
        assert_eq!(execute(ctx, "create_session", bad).await.0, 400);
    }

    #[tokio::test]
    async fn relay_history_returns_the_newest_semantic_window() {
        let ctx = build_test_ctx(Config::default(), "test-history".into());
        for (index, kind) in ["message", "session.status", "message", "message"].iter().enumerate() {
            let mut event = EventEnvelope::new(7, *kind, json!({ "n": index }));
            event.ts = 100 + index as u64;
            ctx.bus.emit(event);
        }
        let (status, body) = execute_hosted(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_HISTORY,
            json!({"local_session_id": 7, "from": 0, "limit": 2}),
        )
        .await;
        assert_eq!(status, 200);
        let numbers: Vec<u64> = body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["payload"]["n"].as_u64().unwrap())
            .collect();
        assert_eq!(numbers, [2, 3], "newest window, chronological, without status");

        let (_, body) = execute_hosted(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_HISTORY,
            json!({"local_session_id": 7, "from": 101, "limit": 1}),
        )
        .await;
        assert_eq!(body["events"][0]["payload"]["n"], 2, "a cursor pages forward");
        let (_, body) = execute_hosted(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_HISTORY,
            json!({"local_session_id": 7, "from": 0, "limit": 2, "before": 103}),
        )
        .await;
        let older: Vec<u64> = body["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["payload"]["n"].as_u64().unwrap())
            .collect();
        assert_eq!(older, [0, 2], "before returns the newest page older than the cursor");
        let (status, _) =
            execute_hosted(ctx, kode_relay_protocol::SETUP_KIND_HISTORY, json!({})).await;
        assert_eq!(status, 400);
    }

    #[tokio::test]
    #[cfg(not(windows))]
    async fn setup_validates_paths_and_preserves_model_and_session_visibility() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("project")).unwrap();
        std::fs::create_dir(dir.path().join(".hidden")).unwrap();
        std::fs::write(dir.path().join("file.txt"), "test").unwrap();
        let mut config = Config::default();
        let mut backend = config.backends["codex"].clone();
        backend.command = "/bin/sh".into();
        backend.args = vec!["-c".into(), "sleep 10".into()];
        config.backends.clear();
        config.backends.insert("demo".into(), backend);
        let ctx = build_test_ctx(config, "test-setup".into());
        let (status, catalogue) = execute(ctx.clone(), "backends", json!({})).await;
        assert_eq!(status, 200);
        assert_eq!(catalogue["backends"][0]["key"], "demo");
        let (status, listing) =
            execute(ctx.clone(), "directories", json!({"path":dir.path()})).await;
        assert_eq!(status, 200);
        assert_eq!(listing["entries"].as_array().unwrap().len(), 1);
        assert_eq!(listing["entries"][0]["name"], "project");
        let (status, listing) = execute(
            ctx.clone(),
            "directories",
            json!({"path":dir.path(),"show_hidden":true}),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(listing["entries"].as_array().unwrap().len(), 2);
        for payload in [
            json!({"backend_key":"demo","cwd":"relative"}),
            json!({"backend_key":"demo","cwd":dir.path().join("file.txt")}),
            json!({"backend_key":"demo","cwd":dir.path().join("missing")}),
            json!({"backend_key":"missing","cwd":dir.path()}),
            json!({"backend_key":"demo","cwd":dir.path(),"permission_mode":"--yolo"}),
            json!({"backend_key":"demo","cwd":dir.path(),"extra_args":["--unsafe"]}),
        ] {
            assert_eq!(execute(ctx.clone(), "create_session", payload).await.0, 400);
        }
        assert!(ctx.sessions.lock().is_empty());
        let mut events = ctx.bus.subscribe();
        let (status, dto) = execute(
            ctx.clone(),
            "create_session",
            json!({"backend_key":"demo","cwd":dir.path(),"model":"test-model"}),
        )
        .await;
        assert_eq!(status, 200, "{dto}");
        assert_eq!(dto["model"], "test-model");
        assert_eq!(dto["cwd"], dir.path().to_string_lossy().as_ref());
        let id = dto["id"].as_u64().unwrap();
        assert!(ctx.sessions.lock().contains_key(&id));
        assert!(events.try_recv().is_ok());
        kill_session(Extension(ctx.clone()), Path(id)).await.unwrap();
        let (status, dto) = execute(
            ctx.clone(),
            "create_session",
            json!({"backend_key":"demo","cwd":dir.path(),"permission_mode":"bypassPermissions"}),
        )
        .await;
        assert_eq!(status, 200, "{dto}");
        let id = dto["id"].as_u64().unwrap();
        assert_eq!(
            ctx.sessions.lock()[&id].permission_mode.as_deref(),
            Some("bypassPermissions")
        );
        kill_session(Extension(ctx), Path(id)).await.unwrap();
    }

    #[tokio::test]
    async fn bot_roster_serves_avatar_without_a_session_or_desktop_private_fields() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = build_test_ctx(Config::default(), "test-bot-roster".into());
        let kind = kode_relay_protocol::SETUP_KIND_BOT_ROSTER;
        assert_eq!(execute(ctx.clone(), kind, json!({})).await.0, 503);
        let hub = crate::messaging::Hub::open(
            crate::messaging::Config {
                node_id: "test-node".into(),
                database: dir.path().join("roster.sqlite"),
                peers: vec![],
            },
            &ctx,
        ).unwrap();
        hub.store.save_document("bots", 0, json!({"bots":[
            {"id":"fox","name":"Fox","backend_key":"claude","persona":"private",
             "avatar":"data:image/png;base64,iVBORw0KGgo="},
            {"id":"kit","name":"Kit","backend_key":"claude"}
        ]})).unwrap();
        let (status, body) = execute(ctx, kind, json!({})).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["revision"], 1);
        let bot = &body["bots"][0];
        assert_eq!(bot["id"], "fox");
        assert!(bot.get("persona").is_none());
        assert!(bot["avatar"].is_null());
        assert_eq!(body["bots"][1].get("avatar_image"), Some(&Value::Null));
        let image = &bot["avatar_image"];
        assert_eq!(image["mime"], "image/png");
        let (status, chunk) = crate::session_images::read(json!({"id": image["id"]})).await;
        assert_eq!(status, 200);
        assert_eq!(chunk["data"], "iVBORw0KGgo=");
    }

    #[tokio::test]
    async fn bot_tasks_and_cursors_execute_against_messaging_hub() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = build_test_ctx(Config::default(), "test-bot-tasks".into());
        let hub = crate::messaging::Hub::open(
            crate::messaging::Config {
                node_id: "test-node".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let roster = crate::messaging::bots::change(
            &hub,
            serde_json::from_value(json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).unwrap(),
        )
        .unwrap();
        let bot_id = &roster.bots[0].id;

        for kind in [kode_relay_protocol::SETUP_KIND_BOT_WATCHES, kode_relay_protocol::SETUP_KIND_BOT_TASKS_LIST] {
            let (status, body) = execute(ctx.clone(), kind, json!({"bot":"default"})).await;
            assert_eq!(status, 400, "{body}");
        }
        let (status, board) = execute(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_BOT_WATCHES,
            json!({}),
        )
        .await;
        assert_eq!(status, 200, "{board}");
        assert!(board["tasks"].is_array());
        assert_eq!(board["protocol"], kode_protocol::PROTOCOL_NAME);

        let (status, created) = execute(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_BOT_TASKS_CHANGE,
            json!({
                "action": "upsert",
                "task": {
                    "bot": bot_id,
                    "kind": "plan",
                    "title": "Ship fix",
                    "detail": "Verify mobile bot tasks",
                    "status": "needs_user",
                    "payload": {"steps": [{"title": "Deploy relay"}]}
                }
            }),
        )
        .await;
        assert_eq!(status, 200, "{created}");
        let task_id = created["task"]["id"].as_str().unwrap().to_string();

        let (status, listed) = execute(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_BOT_TASKS_LIST,
            json!({"bot": bot_id}),
        )
        .await;
        assert_eq!(status, 200, "{listed}");
        assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(listed["tasks"][0]["id"], task_id);

        let (status, approved) = execute(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_BOT_TASKS_CHANGE,
            json!({"action": "approve", "id": task_id, "note": "LGTM"}),
        )
        .await;
        assert_eq!(status, 200, "{approved}");
        assert_eq!(approved["task"]["status"], "done");

        let (status, cursor) = execute(
            ctx.clone(),
            kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_ADVANCE,
            json!({"session_id": "sess-1", "body": {"seen": 12}}),
        )
        .await;
        assert_eq!(status, 200, "{cursor}");
        assert_eq!(cursor["seen"], 12);

        let (status, fetched) = execute(
            ctx,
            kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_GET,
            json!({"session_id": "sess-1"}),
        )
        .await;
        assert_eq!(status, 200, "{fetched}");
        assert_eq!(fetched["seen"], 12);
    }
}
