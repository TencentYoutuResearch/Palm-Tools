//! Unified `/api/v1/sessions*` routing across local PTY/ACP sessions, desktop
//! `gui` runtime sessions, and `dsh` runtime sessions, with direct mode-aware
//! placement and transparent `tui <-> dsh` migration handoff.

use super::*;
use crate::runtime::ResolveTargetError;
use std::collections::HashSet;
use sha2::{Digest, Sha256};

#[derive(Debug)]
pub(crate) enum SessionTarget {
    Local(SessionId),
    Runtime { id: u64, history_ids: Vec<u64> },
}

/// Select the target runtime (`Some("dsh")`, `Some("gui")`, or `None` for local
/// in-process PTY/ACP) according to explicit caller preference, backend prefix,
/// `state.json` `session_view`, and live runtime availability.
pub(crate) fn select_target_runtime(
    ctx: &Ctx,
    requested_runtime: Option<&str>,
    backend_key: &str,
    headless: bool,
) -> Result<Option<&'static str>, ApiError> {
    if headless {
        return Ok(None);
    }
    let requested = requested_runtime
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    if let Some(mode) = requested.as_deref() {
        return match mode {
            "headless" | "local" => Ok(None),
            "dsh" | "view" => {
                if ctx.runtimes.available("dsh") {
                    Ok(Some("dsh"))
                } else {
                    Err(ApiError::ServiceUnavailable(
                        "DSH runtime is not currently online".into(),
                    ))
                }
            }
            "gui" | "tui" => {
                if ctx.runtimes.available("gui") {
                    Ok(Some("gui"))
                } else if !ctx.runtimes.is_open() {
                    Ok(None)
                } else {
                    Err(ApiError::ServiceUnavailable(
                        "GUI runtime is not currently online".into(),
                    ))
                }
            }
            "auto" => select_auto_runtime(ctx, backend_key),
            other => Err(ApiError::BadRequest(format!(
                "unsupported runtime '{other}' (expected auto, dsh, tui, or headless)"
            ))),
        };
    }

    select_auto_runtime(ctx, backend_key)
}

pub(crate) fn select_auto_runtime(
    ctx: &Ctx,
    backend_key: &str,
) -> Result<Option<&'static str>, ApiError> {
    if backend_key.starts_with("dsh:") {
        return if ctx.runtimes.available("dsh") {
            Ok(Some("dsh"))
        } else {
            Err(ApiError::ServiceUnavailable(
                "DSH runtime is not currently online".into(),
            ))
        };
    }
    if backend_key.starts_with("gui:") {
        return if ctx.runtimes.available("gui") {
            Ok(Some("gui"))
        } else if !ctx.runtimes.is_open() {
            Ok(None)
        } else {
            Err(ApiError::ServiceUnavailable(
                "GUI runtime is not currently online".into(),
            ))
        };
    }

    let preferred_view = host_discovery::preferred_session_view();
    let dsh_online = ctx.runtimes.available("dsh");
    let gui_online = ctx.runtimes.available("gui");

    if preferred_view == "view" && dsh_online {
        Ok(Some("dsh"))
    } else if gui_online {
        Ok(Some("gui"))
    } else if dsh_online {
        Ok(Some("dsh"))
    } else {
        Ok(None)
    }
}

fn archived_keys(ctx: &Ctx) -> HashSet<String> {
    let Some(store) = ctx.runtimes.workbench_store.lock().upgrade() else {
        return HashSet::new();
    };
    let Ok(doc) = store.shared_document("workspaces") else {
        return HashSet::new();
    };
    let mut keys = HashSet::new();
    if let Some(workspaces) = doc.pointer("/value/tables/workspaces").and_then(Value::as_object) {
        for ws in workspaces.values() {
            for field in ["archivedSessionIds", "deletedSessionIds"] {
                if let Some(arr) = ws[field].as_array() {
                    for id in arr.iter().filter_map(Value::as_str) {
                        keys.insert(id.to_owned());
                    }
                }
            }
        }
    }
    keys
}

fn runtime_snap_is_live(dto: &Value, archived: &HashSet<String>) -> bool {
    // L2 lifecycle normalization keeps runtime-specific aliases (`closed`,
    // `stopped`, `archived`) equivalent to the canonical `exited` state.
    if let Some(status) = dto["status"].as_str() {
        if kode_protocol::SessionLifecycle::normalize(status) == Some(kode_protocol::SessionLifecycle::Exited) {
            return false;
        }
    }
    if dto["runtime"] == "gui" && (dto["runtime_online"] != true || dto["owner_alive"] == false) {
        return false;
    }
    for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
        if dto[field].as_str().is_some_and(|id| archived.contains(id)) {
            return false;
        }
    }
    true
}

fn thread_identity(dto: &Value) -> Option<String> {
    dto["session_uuid"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| dto["native_thread_id"].as_str().filter(|s| !s.is_empty()))
        .map(str::to_owned)
}

pub(crate) fn live_unified_snapshots(ctx: &Ctx) -> Vec<Value> {
    let archived = archived_keys(ctx);
    let mut runtime_rows: Vec<Value> = ctx
        .runtimes
        .directory(None, true)
        .into_iter()
        .filter(|snap| runtime_snap_is_live(&snap["dto"], &archived))
        .collect();

    // Deduplicate runtime rows sharing the same native CLI thread (`session_uuid`
    // / `native_thread_id`), preferring the latest live owner (`dsh` or `gui`).
    let mut seen_threads = HashSet::new();
    let mut deduped_runtime = Vec::with_capacity(runtime_rows.len());
    for snap in runtime_rows.drain(..).rev() {
        if let Some(tid) = thread_identity(&snap["dto"]) {
            if !seen_threads.insert(tid) {
                continue;
            }
        }
        deduped_runtime.push(snap);
    }
    deduped_runtime.reverse();

    let mut snapshots: Vec<Value> = ctx
        .sessions
        .lock()
        .values()
        .filter(|s| {
            if let Some(uuid) = s.session_id.as_deref().filter(|u| !u.is_empty()) {
                if seen_threads.contains(uuid) || archived.contains(uuid) {
                    return false;
                }
            }
            true
        })
        .map(|s| {
            json!({
                "local_id": s.id,
                "dto": serde_json::to_value(session_to_dto(s)).unwrap_or_default(),
            })
        })
        .collect();

    snapshots.extend(deduped_runtime);
    messaging::project_ctx_sessions(ctx, &mut snapshots);
    snapshots.retain(|snapshot| snapshot["dto"]["archived"] != true);
    snapshots
}

pub(crate) fn active_session_count(ctx: &Ctx) -> usize {
    live_unified_snapshots(ctx)
        .into_iter()
        .filter(|snap| snap["dto"]["status"] != "exited")
        .count()
}

pub(crate) async fn list_sessions_route(Extension(ctx): Extension<Arc<Ctx>>) -> Json<Value> {
    let sessions: Vec<Value> = live_unified_snapshots(&ctx)
        .into_iter()
        .map(|mut s| s["dto"].take())
        .collect();
    Json(json!({ "sessions": sessions }))
}

fn linked_runtime_ids(ctx: &Ctx, target_id: u64, seed_id: Option<u64>) -> Vec<u64> {
    let mut ids = Vec::new();
    let snapshots = ctx.runtimes.shared_identities();
    let mut seeds = vec![format!("kode:runtime:gui:{target_id}")];
    if let Some(seed) = seed_id {
        seeds.push(format!("kode:runtime:gui:{seed}"));
    }
    for id in [Some(target_id), seed_id].into_iter().flatten() {
        if let Some(snap) = snapshots.iter().find(|s| s["local_id"].as_u64() == Some(id)) {
            for field in ["session_uuid", "native_thread_id", "runtime_session_id"] {
                if let Some(v) = snap["dto"][field].as_str().filter(|s| !s.is_empty()) {
                    seeds.push(v.to_owned());
                }
            }
        }
    }
    let primary = seeds.last().map(String::as_str).unwrap_or_default();
    let aliases = ctx.runtimes.expand_aliases(primary, &seeds);
    let alias_set: HashSet<&str> = aliases.iter().map(String::as_str).collect();
    for snap in snapshots.iter() {
        let Some(lid) = snap["local_id"].as_u64() else {
            continue;
        };
        let dto = &snap["dto"];
        let gui_key = format!("kode:runtime:gui:{lid}");
        let matched = alias_set.contains(gui_key.as_str())
            || ["runtime_session_id", "session_uuid", "native_thread_id"]
                .iter()
                .any(|f| dto[*f].as_str().is_some_and(|v| alias_set.contains(v)));
        if matched && !ids.contains(&lid) {
            ids.push(lid);
        }
    }
    if !ids.contains(&target_id) {
        ids.push(target_id);
    }
    ids
}

fn map_resolve_error(err: ResolveTargetError) -> ApiError {
    match err {
        ResolveTargetError::Migrating(msg) => ApiError::Conflict(msg),
        ResolveTargetError::NotFound(msg) | ResolveTargetError::Exited(msg) => {
            ApiError::NotFound(msg)
        }
    }
}

async fn resolve_runtime_seed(
    ctx: &Ctx,
    seed_id: u64,
    op_kind: Option<&str>,
) -> Result<SessionTarget, ApiError> {
    if let Some(kind) = op_kind {
        match ctx.runtimes.resolve_command_target(seed_id, kind).await {
            Ok(target_id) => Ok(SessionTarget::Runtime {
                id: target_id,
                history_ids: linked_runtime_ids(ctx, target_id, Some(seed_id)),
            }),
            Err(ResolveTargetError::Exited(_)) if kind == "delete" => Ok(SessionTarget::Runtime {
                id: seed_id,
                history_ids: vec![seed_id],
            }),
            Err(err) => Err(map_resolve_error(err)),
        }
    } else {
        let target_id = if let Some(dto) = ctx.runtimes.snapshot(seed_id) {
            if dto["status"] == "exited" {
                let mut seeds = vec![format!("kode:runtime:gui:{seed_id}")];
                for field in ["session_uuid", "native_thread_id", "runtime_session_id"] {
                    if let Some(v) = dto[field].as_str().filter(|s| !s.is_empty()) {
                        seeds.push(v.to_owned());
                    }
                }
                let primary = seeds.last().map(String::as_str).unwrap_or_default();
                let aliases = ctx.runtimes.expand_aliases(primary, &seeds);
                ctx.runtimes
                    .resolve_live("", primary, &aliases)
                    .unwrap_or(seed_id)
            } else {
                seed_id
            }
        } else {
            return Err(ApiError::NotFound(format!("session {seed_id}")));
        };
        Ok(SessionTarget::Runtime {
            id: target_id,
            history_ids: linked_runtime_ids(ctx, target_id, Some(seed_id)),
        })
    }
}

/// Resolve once here, then let the routes dispatch with `command_direct`: a
/// second `resolve_command_target` inside `command` would repeat the migration
/// wait and could pick a different owner than the one this route authorized.
pub(crate) async fn resolve_session_target(
    ctx: &Ctx,
    raw: &str,
    op_kind: Option<&str>,
) -> Result<SessionTarget, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::BadRequest("session id is required".into()));
    }

    if let Ok(num) = trimmed.parse::<u64>() {
        let local_state = {
            let guard = ctx.sessions.lock();
            guard
                .get(&num)
                .map(|s| (matches!(s.state.status, CoreStatus::Exited(_)), s.session_id.clone()))
        };
        if let Some((exited, ref local_uuid)) = local_state {
            if !exited {
                return Ok(SessionTarget::Local(num));
            }
            if let Some(uuid) = local_uuid.as_deref().filter(|u| !u.is_empty()) {
                let aliases = ctx.runtimes.expand_aliases(uuid, &[]);
                if let Some(seed_id) = ctx.runtimes.resolve_any("", uuid, &aliases) {
                    if let Ok(target) = resolve_runtime_seed(ctx, seed_id, op_kind).await {
                        return Ok(target);
                    }
                }
            }
            if matches!(op_kind, None | Some("delete" | "rename")) {
                return Ok(SessionTarget::Local(num));
            }
        }

        let runtime_seed = if ctx.runtimes.contains(num) {
            Some(num)
        } else {
            ctx.runtimes
                .shared_identities()
                .iter()
                .filter(|snap| snap["dto"]["native_runtime_id"].as_u64() == Some(num))
                .filter_map(|snap| snap["local_id"].as_u64())
                .last()
        };
        if let Some(seed_id) = runtime_seed {
            return resolve_runtime_seed(ctx, seed_id, op_kind).await;
        }
        if local_state.is_some() {
            return Ok(SessionTarget::Local(num));
        }
    }

    // String identifier (`session_uuid`, `native_thread_id`, `session-...`, or `kode:runtime:gui:<id>`).
    let local_by_uuid = {
        let guard = ctx.sessions.lock();
        guard
            .values()
            .filter(|s| s.session_id.as_deref() == Some(trimmed))
            .map(|s| (s.id, matches!(s.state.status, CoreStatus::Exited(_))))
            .collect::<Vec<_>>()
    };
    if let Some((id, _)) = local_by_uuid.iter().find(|(_, exited)| !*exited) {
        return Ok(SessionTarget::Local(*id));
    }

    let aliases = ctx.runtimes.expand_aliases(trimmed, &[]);
    if let Some(seed_id) = ctx.runtimes.resolve_any("", trimmed, &aliases) {
        return resolve_runtime_seed(ctx, seed_id, op_kind).await;
    }

    if let Some((id, _)) = local_by_uuid.last() {
        if matches!(op_kind, None | Some("delete" | "rename")) {
            return Ok(SessionTarget::Local(*id));
        }
    }

    Err(ApiError::NotFound(format!("session {trimmed}")))
}

// Keep DSH-only options out of the local PTY request types. Cross-node
// handoffs arrive here through the same HTTP route as normal hosted creates.
#[derive(Deserialize, Serialize)]
pub(crate) struct HostedRequest<T> {
    #[serde(flatten)]
    request: T,
    #[serde(flatten)]
    options: DshOptions,
    idempotency_key: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct DshOptions {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<kode_relay_protocol::PaAttachmentRef>,
    #[serde(skip)]
    create_request_id: Option<String>,
    fast: Option<bool>,
    model_config: Option<std::collections::BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bot_runtime: Option<crate::mobile_setup::BotRuntime>,
}

impl DshOptions {
    pub(crate) fn with_bot_runtime(mut self, runtime: Option<crate::mobile_setup::BotRuntime>) -> Self {
        self.bot_runtime = runtime;
        self
    }

    fn check_runtime(&self, dsh: bool) -> Result<(), ApiError> {
        if !dsh && (self.fast.is_some() || self.model_config.is_some()) {
            return Err(ApiError::BadRequest("Fast and model_config require the DSH runtime".into()));
        }
        Ok(())
    }

    fn apply(self, payload: &mut Value) {
        if let Some(runtime) = self.bot_runtime {
            payload["bot_runtime"] = json!(runtime);
        }
        if let Some(fast) = self.fast {
            payload["fast"] = json!(fast);
        }
        if let Some(config) = self.model_config {
            payload["model_config"] = json!(config);
        }
    }
}

pub(crate) async fn create_runtime_session(
    ctx: &Arc<Ctx>,
    runtime: &str,
    backend_key: &str,
    cwd: &std::path::Path,
    resume_session_uuid: Option<&str>,
    permission_mode: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    options: DshOptions,
    title: Option<&str>,
    prompt: Option<&str>,
    system_prompt: Option<&str>,
) -> Result<Value, ApiError> {
    options.check_runtime(runtime == "dsh")?;
    let stripped = backend_key
        .strip_prefix("dsh:")
        .or_else(|| backend_key.strip_prefix("gui:"))
        .unwrap_or(backend_key);
    let managed = ctx.agent_authority().map_err(|error| ApiError::Internal(error.to_string()))?.is_some();
    let canonical = if managed {
        // A worker's pre-pairing aliases may point at unrelated Agent IDs.
        stripped.to_owned()
    } else {
        ctx.agent_backends.read().as_ref()
            .map(|cat| cat.canonical_key(stripped).to_owned())
            .unwrap_or_else(|| stripped.to_owned())
    };
    let dispatched_key = if backend_key.starts_with("dsh:") || backend_key.starts_with("gui:") {
        backend_key.to_owned()
    } else if runtime == "gui" {
        format!("gui:{canonical}")
    } else {
        canonical.clone()
    };

    let mut payload = json!({
        "backend_key": dispatched_key,
        "cwd": cwd.to_string_lossy(),
    });
    if runtime == "dsh" {
        payload["publish_empty_session"] = json!(true);
    }
    if let Some(resume) = resume_session_uuid.filter(|s| !s.trim().is_empty()) {
        payload["resume_session_uuid"] = json!(resume);
        payload["resume_session_id"] = json!(resume);
    }
    if let Some(mode) = permission_mode.filter(|s| !s.trim().is_empty()) {
        payload["permission_mode"] = json!(mode);
    }
    if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
        payload["model"] = json!(m);
    }
    if let Some(effort) = reasoning_effort {
        payload["reasoning_effort"] = json!(effort);
    }
    let create_request_id = options.create_request_id.clone();
    let attachments = options.attachments.clone();
    crate::attachments::validate(&crate::attachments::root(), &attachments)?;
    options.apply(&mut payload);
    if let Some(t) = title.filter(|s| !s.trim().is_empty()) {
        payload["title"] = json!(t);
    }
    if let Some(sp) = system_prompt.filter(|s| !s.trim().is_empty()) {
        payload["system_prompt"] = json!(sp);
    }
    if runtime == "gui" {
        let mut prompt = prompt.map(str::to_owned);
        crate::attachments::append_paths(&mut prompt, &attachments);
        if let Some(p) = prompt.filter(|s| !s.trim().is_empty()) {
            payload["prompt"] = json!(p);
        }
    }

    let request_id = create_request_id.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let created = ctx
        .runtimes
        .request(runtime, None, "create_session", payload, &request_id)
        .await
        .map_err(|e| ApiError::BadRequest(e.to_string()))?;

    let public_id = created["id"]
        .as_u64()
        .or_else(|| created["publicId"].as_u64())
        .or_else(|| {
            created["runtime_session_id"]
                .as_str()
                .or_else(|| created["id"].as_str())
                .and_then(|sid| ctx.runtimes.find(runtime, sid))
        })
        .ok_or_else(|| {
            ApiError::Internal(format!(
                "{runtime} runtime did not return a valid session routing id"
            ))
        })?;

    let mut input_unconfirmed = false;
    let sent_initial_prompt = if runtime == "dsh" {
        if let Some(initial) = prompt.or_else(|| (!attachments.is_empty()).then_some("")).map(text_input_body).filter(|s| !s.is_empty() || !attachments.is_empty()) {
            let prompt_req_id = create_request_id.as_ref().map(|id| format!("{id}:input"))
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            // `create_runtime_session` already owns the new session's exact
            // identity; going through the migration resolver here can mistake
            // a blank DSH reservation for an in-flight mode switch.
            let mut input = input_payload(initial, None);
            if !attachments.is_empty() { input["attachments"] = json!(attachments); }
            match ctx.runtimes.command_direct(public_id, "input", input, &prompt_req_id).await {
                Ok(_) => true,
                Err(error) if create_request_id.is_some() => {
                    // Creation is confirmed. A failed or uncertain first input
                    // cannot suppress the receipt for the already-created child.
                    tracing::warn!(%error, session_id = public_id, "Initial dispatch input was not confirmed");
                    input_unconfirmed = true;
                    false
                }
                Err(error) => return Err(ApiError::BadRequest(error.to_string())),
            }
        } else {
            false
        }
    } else {
        prompt.is_some_and(|s| !s.trim().is_empty())
    };

    let mut dto = ctx.runtimes.snapshot(public_id).unwrap_or_else(|| {
        json!({
            "id": public_id,
            "transport_kind": "runtime",
            "runtime": runtime,
            "backend_key": canonical,
            "title": title.unwrap_or("New conversation"),
            "model": model,
            "reasoning_effort": reasoning_effort,
            "status": if sent_initial_prompt { "busy" } else { "idle" },
            "cwd": cwd.to_string_lossy(),
            "steering_available": false,
            "busy_send_mode": "queue",
            "queued_inputs": [],
            "tokens": { "total": 0, "input": 0, "output": 0, "cached": 0 },
        })
    });
    dto["id"] = json!(public_id);
    dto["runtime"] = json!(runtime);
    if created["system_prompt_applied"] == true { dto["system_prompt_applied"] = json!(true); }
    if input_unconfirmed {
        dto["initial_input"] = json!("unconfirmed");
    }
    if let Some(rsid) = created["runtime_session_id"].as_str() {
        dto["runtime_session_id"] = json!(rsid);
    }
    // Blank DSH reservations use status="exited" before Turn 1; surface "idle"
    // in the creation response so callers know the session is ready for input.
    if runtime == "dsh" && !sent_initial_prompt && dto["status"] == "exited" {
        dto["status"] = json!("idle");
    }

    let mut snapshots = [json!({ "local_id": public_id, "dto": dto })];
    messaging::project_ctx_sessions(ctx, &mut snapshots);
    Ok(snapshots[0]["dto"].take())
}

#[derive(Deserialize)]
pub(crate) struct CreateSessionRouteReq {
    #[serde(flatten)]
    hosted: HostedRequest<CreateSessionReq>,
    #[serde(default)]
    bot_id: Option<String>,
    #[serde(default)]
    bot_session_mode: Option<String>,
    #[serde(default)]
    role_id: Option<String>,
    #[serde(default)]
    caller_session_id: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    delegation_chain: Option<Vec<String>>,
    #[serde(default)]
    task_id: Option<String>,
}

fn map_ext_error(err: messaging::ext::Error) -> ApiError {
    match err.0 {
        StatusCode::UNAUTHORIZED => ApiError::Unauthorized,
        StatusCode::FORBIDDEN => ApiError::Forbidden(err.1),
        StatusCode::NOT_FOUND => ApiError::NotFound(err.1),
        StatusCode::CONFLICT => ApiError::Conflict(err.1),
        StatusCode::TOO_MANY_REQUESTS => ApiError::TooManyRequests(err.1),
        StatusCode::BAD_GATEWAY => ApiError::BadGateway(err.1),
        StatusCode::SERVICE_UNAVAILABLE => ApiError::ServiceUnavailable(err.1),
        StatusCode::INTERNAL_SERVER_ERROR => ApiError::Internal(err.1),
        _ => ApiError::BadRequest(err.1),
    }
}

pub(crate) async fn create_session_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    headers: axum::http::HeaderMap,
    Json(CreateSessionRouteReq {
        hosted: HostedRequest { request: mut req, options, idempotency_key: hosted_idem },
        bot_id,
        bot_session_mode,
        role_id,
        caller_session_id,
        idempotency_key,
        delegation_chain,
        task_id,
    }): Json<CreateSessionRouteReq>,
) -> Result<Json<Value>, ApiError> {
    let authority = ctx.agent_authority().map_err(|error| ApiError::Internal(error.to_string()))?;
    if req.agent_authority_node_id.as_ref().is_some_and(|expected| authority.as_ref() != Some(expected)) {
        return Err(ApiError::Conflict("This SSH backend is not paired to the controlling Kode backend".into()));
    }
    if req
        .runtime
        .as_deref()
        .is_some_and(|r| r.trim().eq_ignore_ascii_case("headless"))
    {
        req.headless = true;
    }

    let req_role_id = role_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let req_bot_id = bot_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let req_bot_mode = bot_session_mode.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);

    if req_role_id.is_some() || req_bot_id.is_some() || req_bot_mode.is_some() {
        let hub = ctx
            .node_hub
            .lock()
            .upgrade()
            .ok_or_else(|| ApiError::ServiceUnavailable("messaging hub is unavailable".into()))?;
        let header_caller = headers
            .get("x-kode-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let header_idem = headers
            .get("idempotency-key")
            .or_else(|| headers.get("x-idempotency-key"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let result = messaging::ext::session_tools::create_delegated_session_from_http(
            &hub,
            &ctx,
            messaging::ext::session_tools::HttpDelegationInput {
                caller_session_id: caller_session_id.or(header_caller),
                bot_id: req_bot_id,
                bot_session_mode: req_bot_mode,
                role_id: req_role_id,
                title: req.title,
                prompt: req.prompt,
                cwd: req.cwd,
                permission_mode: req.permission_mode,
                runtime: req.runtime,
                headless: req.headless,
                idempotency_key: idempotency_key.or(header_idem),
                delegation_chain,
                task_id,
                backend_key: (!req.backend_key.trim().is_empty()).then_some(req.backend_key),
                model: req.model,
                reasoning_effort: req.reasoning_effort,
            },
        )
        .await
        .map_err(map_ext_error)?;
        return Ok(Json(result));
    }

    // Keep the durable creation receipt for non-delegated hosted creates too:
    // #280's delegation fields stay additive, and a retry with the same key
    // reaches the same receipt owner as the dispatch worker.
    create_hosted_session(ctx, HostedRequest {
        request: req,
        options,
        idempotency_key: idempotency_key.or(hosted_idem),
    }).await.map(Json)
}

// The distinct method prevents a dispatch retry from reaching older peers
// whose POST endpoint would silently ignore the idempotency key.
pub(crate) async fn retryable_create_session_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(input): Json<HostedRequest<CreateSessionReq>>,
) -> Result<Json<Value>, ApiError> {
    if input.idempotency_key.is_none() {
        return Err(ApiError::BadRequest("idempotency_key is required".into()));
    }
    create_hosted_session(ctx, input).await.map(Json)
}

// Both hosted HTTP and Worker setup reach the same durable receipt owner.
pub(crate) async fn create_dispatched_session(ctx: Arc<Ctx>, payload: Value) -> Result<Value, ApiError> {
    let input = serde_json::from_value(payload).map_err(|error| ApiError::BadRequest(error.to_string()))?;
    create_hosted_session(ctx, input).await
}

async fn create_hosted_session(ctx: Arc<Ctx>, input: HostedRequest<CreateSessionReq>) -> Result<Value, ApiError> {
    if input.options.bot_runtime.as_ref().is_some_and(|runtime| !runtime.child) {
        return Err(ApiError::BadRequest("External session creation requires bot_runtime.child=true".into()));
    }
    let Some(key) = input.idempotency_key.as_deref() else {
        return create_hosted_inner(&ctx, input, None).await;
    };
    if !crate::messaging::model::valid_id(key) {
        return Err(ApiError::BadRequest("Invalid idempotency_key".into()));
    }
    let hash = format!("{:x}", Sha256::digest(key.as_bytes()));
    let state_key = format!("hosted-create:{hash}");
    let fingerprint = format!("{:x}", Sha256::digest(serde_json::to_vec(&input).map_err(create_internal)?));
    let hub = ctx.node_hub.lock().upgrade()
        .ok_or_else(|| ApiError::ServiceUnavailable("Durable session creation is unavailable".into()))?;
    tokio::spawn(async move {
        static LOCKS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
        let bucket = u8::from_str_radix(&hash[..2], 16).expect("hex digest") as usize % LOCKS.len();
        let _guard = LOCKS[bucket].lock().await;
        let prior = hub.hosted_create_state(&state_key).map_err(create_internal)?;
        let runtime = if let Some(prior) = prior {
            if prior["fingerprint"] != fingerprint {
                return Err(ApiError::Conflict("Session creation key already identifies a different request".into()));
            }
            if prior["receipt"].is_object() {
                return Ok(prior["receipt"].clone());
            }
            // In-process PTY/ACP sessions have no durable runtime reservation.
            // Replaying an unconfirmed launch could spawn a second native CLI.
            Some(prior["runtime"].as_str().ok_or_else(|| ApiError::Conflict(
                "Session creation outcome is unconfirmed; use the original key when checking the result".into()
            ))?.to_owned())
        } else {
            let target = hosted_target(&ctx, &input.request)?;
            validate_hosted_runtime(target, &input.options)?;
            hub.save_hosted_create_state(&state_key, &json!({
                "fingerprint": fingerprint, "runtime": target, "receipt": null,
            })).map_err(create_internal)?;
            target.map(str::to_owned)
        };
        let mut input = input;
        input.options.create_request_id = Some(format!("dispatch-runtime-{hash}"));
        let receipt = create_hosted_inner(&ctx, input, Some(runtime.as_deref())).await?;
        hub.save_hosted_create_state(&state_key, &json!({
            "fingerprint": fingerprint, "runtime": runtime, "receipt": receipt,
        })).map_err(create_internal)?;
        Ok(receipt)
    }).await.map_err(create_internal)?
}

fn create_internal(error: impl std::fmt::Display) -> ApiError {
    ApiError::Internal(error.to_string())
}

fn hosted_target(ctx: &Ctx, req: &CreateSessionReq) -> Result<Option<&'static str>, ApiError> {
    let authority = ctx.agent_authority().map_err(|error| ApiError::Internal(error.to_string()))?;
    if req.agent_authority_node_id.as_ref().is_some_and(|expected| authority.as_ref() != Some(expected)) {
        return Err(ApiError::Conflict("This SSH backend is not paired to the controlling Kode backend".into()));
    }
    if authority.is_some() && req.transport.as_deref() == Some("pty") {
        // SSH terminals need this process to own the PTY and its byte stream.
        Ok(None)
    } else { select_target_runtime(
        ctx,
        req.runtime.as_deref(),
        &req.backend_key,
        req.headless,
    ) }
}

fn validate_hosted_runtime(target: Option<&str>, options: &DshOptions) -> Result<(), ApiError> {
    if target.is_none() && options.bot_runtime.is_some() {
        return Err(ApiError::BadRequest("Hosted session creation with bot_runtime requires a frontend runtime".into()));
    }
    Ok(())
}

async fn create_hosted_inner(
    ctx: &Arc<Ctx>,
    HostedRequest { request: mut req, options, .. }: HostedRequest<CreateSessionReq>,
    pinned_runtime: Option<Option<&str>>,
) -> Result<Value, ApiError> {
    let target = match pinned_runtime {
        Some(runtime) => runtime,
        None => hosted_target(ctx, &req)?,
    };
    if req.runtime.as_deref().is_some_and(|runtime| runtime.trim().eq_ignore_ascii_case("headless")) {
        req.headless = true;
    }
    validate_hosted_runtime(target, &options)?;
    if let Some(runtime) = target {
        let cwd = req
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("/"));
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(ApiError::BadRequest(format!(
                "working directory does not exist: {}",
                cwd.display()
            )));
        }
        let dto = create_runtime_session(
            &ctx,
            runtime,
            &req.backend_key,
            &cwd,
            req.resume_session_uuid.as_deref(),
            req.permission_mode.as_deref(),
            req.model.as_deref(),
            req.reasoning_effort.as_deref(),
            options,
            req.title.as_deref(),
            req.prompt.as_deref(),
            req.system_prompt.as_deref(),
        )
        .await?;
        return Ok(dto);
    }

    options.check_runtime(false)?;
    if !options.attachments.is_empty() {
        crate::attachments::validate(&crate::attachments::root(), &options.attachments)?;
        crate::attachments::append_paths(&mut req.prompt, &options.attachments);
    }
    let Json(mut local_dto) = create_session(Extension(ctx.clone()), Json(req)).await?;
    let mut value =
        serde_json::to_value(&local_dto).map_err(|e| ApiError::Internal(e.to_string()))?;
    value["runtime"] = json!("headless");
    let mut snapshots = [json!({ "local_id": local_dto.id, "dto": value })];
    messaging::project_ctx_sessions(&ctx, &mut snapshots);
    let _ = &mut local_dto;
    Ok(snapshots[0]["dto"].take())
}

pub(crate) async fn get_session_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
) -> Result<Json<Value>, ApiError> {
    match resolve_session_target(&ctx, &target, None).await? {
        SessionTarget::Local(id) => get_session(Extension(ctx), Path(id)).await,
        SessionTarget::Runtime { id, .. } => {
            let mut dto = ctx
                .runtimes
                .snapshot(id)
                .ok_or_else(|| ApiError::NotFound(format!("session {target}")))?;
            let has_thread = thread_identity(&dto).is_some();
            if dto["runtime"] == "dsh"
                && dto["runtime_online"] == true
                && !has_thread
                && dto["status"] == "exited"
                && ctx
                    .runtimes
                    .history(id, 0, 1)
                    .map(|ev| ev.is_empty())
                    .unwrap_or(true)
            {
                dto["status"] = json!("idle");
            }
            let mut snapshots = [json!({ "local_id": id, "dto": dto })];
            messaging::project_ctx_sessions(&ctx, &mut snapshots);
            Ok(Json(snapshots[0]["dto"].take()))
        }
    }
}

pub(crate) async fn rename_session_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let title = input["title"].as_str().map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 200)
        .ok_or_else(|| ApiError::BadRequest("expected a 1–200 character title".into()))?;
    let payload = json!({"title":title});
    match resolve_session_target(&ctx, &target, Some("rename")).await? {
        SessionTarget::Local(id) => {
            cloud_sync::execute_local_command(&ctx, id, "rename", payload).await
                .map_err(ApiError::BadRequest)?;
        }
        SessionTarget::Runtime { id, .. } => {
            ctx.runtimes.command(id, "rename", payload, &uuid::Uuid::new_v4().to_string()).await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
        }
    }
    Ok(Json(json!({"title":title})))
}

pub(crate) async fn kill_session_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
) -> Result<StatusCode, ApiError> {
    match resolve_session_target(&ctx, &target, Some("delete")).await? {
        SessionTarget::Local(id) => kill_session(Extension(ctx), Path(id)).await,
        SessionTarget::Runtime { id, .. } => {
            let rid = uuid::Uuid::new_v4().to_string();
            ctx.runtimes
                .command_direct(id, "delete", json!({}), &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            Ok(StatusCode::NO_CONTENT)
        }
    }
}

pub(crate) async fn get_history_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Query(q): Query<HistoryQuery>,
) -> Result<Json<Value>, ApiError> {
    let from = q.from.unwrap_or(0);
    let limit = q.limit.unwrap_or(200).min(1000);
    let before = q.before;
    match resolve_session_target(&ctx, &target, None).await {
        Ok(SessionTarget::Local(id)) => Ok(get_history(Extension(ctx), Path(id), Query(q)).await),
        Ok(SessionTarget::Runtime { id, history_ids }) => {
            let mut events = ctx
                .runtimes
                .history_before(id, from, before, limit)
                .unwrap_or_default();
            if events.is_empty() && history_ids.len() > 1 {
                for prev_id in history_ids {
                    if prev_id != id {
                        let prev = ctx
                            .runtimes
                            .history_before(prev_id, from, before, limit)
                            .unwrap_or_default();
                        if !prev.is_empty() {
                            events = prev;
                        }
                    }
                }
            }
            let next_from = events.last().map(|e| e.ts + 1).unwrap_or(from);
            Ok(Json(json!({ "events": events, "next_from": next_from })))
        }
        Err(_) => {
            if let Ok(num) = target.trim().parse::<u64>() {
                Ok(get_history(Extension(ctx), Path(num), Query(q)).await)
            } else {
                Ok(Json(json!({ "events": [], "next_from": from })))
            }
        }
    }
}

fn backend_kind_from_dto(dto: &Value) -> Option<kode_core::session::jsonl_tail::Backend> {
    let raw = dto["backend_key"].as_str()?;
    let stripped = raw
        .strip_prefix("dsh:")
        .or_else(|| raw.strip_prefix("gui:"))
        .unwrap_or(raw);
    kode_core::session::jsonl_tail::Backend::from_backend_key(stripped).or_else(|| {
        stripped
            .strip_suffix("-code")
            .and_then(kode_core::session::jsonl_tail::Backend::from_backend_key)
    })
}

fn project_events_to_transcript(events: &[EventEnvelope]) -> Vec<Value> {
    project_transcript(events.iter().map(|ev| (ev.r#type.as_str(), &ev.payload)))
}

pub(crate) fn project_transcript<'a>(events: impl Iterator<Item = (&'a str, &'a Value)>) -> Vec<Value> {
    let mut out = Vec::new();
    for (kind, payload) in events {
        match kind {
            "message" => {
                let role = match payload["role"].as_str() {
                    Some("user") => "user",
                    _ => "agent",
                };
                if let Some(text) = payload["text"].as_str().map(str::trim) {
                    if !text.is_empty() {
                        out.push(json!({
                            "role": role,
                            "text": text,
                            "kind": "text",
                        }));
                    }
                }
            }
            "tool_use" => {
                let tool = payload["tool"]
                    .as_str()
                    .or_else(|| payload["name"].as_str())
                    .unwrap_or("tool");
                let call_id = payload["tool_call_id"]
                    .as_str()
                    .or_else(|| payload["id"].as_str())
                    .unwrap_or("");
                let summary = payload["summary"].as_str().unwrap_or(tool);
                out.push(json!({
                    "role": "agent",
                    "kind": "tool_use",
                    "tool": tool,
                    "tool_call_id": call_id,
                    "summary": summary,
                    "status": "running",
                }));
            }
            "tool_result" => {
                let tool = payload["tool"]
                    .as_str()
                    .or_else(|| payload["name"].as_str())
                    .unwrap_or("tool");
                let call_id = payload["tool_call_id"]
                    .as_str()
                    .or_else(|| payload["id"].as_str())
                    .unwrap_or("");
                let preview = payload["preview"]
                    .as_str()
                    .or_else(|| payload["output"].as_str())
                    .unwrap_or("");
                let status = payload["status"].as_str().unwrap_or("ok");
                out.push(json!({
                    "role": "agent",
                    "kind": "tool_result",
                    "tool": tool,
                    "tool_call_id": call_id,
                    "preview": preview,
                    "status": status,
                }));
            }
            _ => {}
        }
    }
    out
}

pub(crate) async fn get_transcript_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
) -> Json<Value> {
    let Ok(resolved) = resolve_session_target(&ctx, &target, None).await else {
        return Json(json!({ "messages": [] }));
    };
    match resolved {
        SessionTarget::Local(id) => {
            let Json(val) = get_transcript(Extension(ctx.clone()), Path(id)).await;
            if val["messages"].as_array().is_some_and(|m| !m.is_empty()) {
                return Json(val);
            }
            let events = ctx.bus.history_for(id, 0, 10_000, None);
            Json(json!({ "messages": project_events_to_transcript(&events) }))
        }
        SessionTarget::Runtime { id, history_ids } => {
            if let Some(dto) = ctx.runtimes.snapshot(id) {
                if let (Some(backend), Some(cwd_str), Some(uuid)) = (
                    backend_kind_from_dto(&dto),
                    dto["cwd"].as_str(),
                    thread_identity(&dto),
                ) {
                    let cwd = PathBuf::from(cwd_str);
                    if let Some(path) = kode_core::session::jsonl_tail::resolve_transcript_path(
                        backend, &cwd, &uuid,
                    ) {
                        if let Ok(file) = std::fs::File::open(&path) {
                            let reader = std::io::BufReader::new(file);
                            let messages =
                                parse_transcript_lines(reader.lines().map_while(Result::ok));
                            if !messages.is_empty() {
                                return Json(json!({ "messages": messages }));
                            }
                        }
                    }
                }
            }
            let mut events = ctx.runtimes.history(id, 0, 10_000).unwrap_or_default();
            if events.is_empty() {
                for prev in history_ids {
                    if prev != id {
                        let candidate = ctx.runtimes.history(prev, 0, 10_000).unwrap_or_default();
                        if !candidate.is_empty() {
                            events = candidate;
                        }
                    }
                }
            }
            Json(json!({ "messages": project_events_to_transcript(&events) }))
        }
    }
}

async fn queue_action(
    ctx: &Ctx,
    target: &str,
    item_id: &str,
    kind: &str,
    headers: &axum::http::HeaderMap,
    mut payload: Value,
) -> Result<Response, ApiError> {
    let SessionTarget::Runtime { id, .. } = resolve_session_target(ctx, target, Some(kind)).await? else {
        return Ok((StatusCode::CONFLICT, Json(json!({"error": "queue_unsupported"}))).into_response());
    };
    payload["item_id"] = json!(item_id);
    let request_id = headers.get("idempotency-key")
        .and_then(|key| key.to_str().ok())
        .map(|key| format!("{kind}:{id}:{item_id}:{key}"))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    match ctx.runtimes.command_direct(id, kind, payload, &request_id).await {
        Ok(value) => Ok(Json(value).into_response()),
        Err(error) => {
            let detail = error.to_string();
            for code in ["already_consumed", "steer_unsupported", "queue_unsupported"] {
                if detail == code || detail.ends_with(&format!(": {code}")) {
                    return Ok((StatusCode::CONFLICT, Json(json!({"error": code}))).into_response());
                }
            }
            Err(ApiError::BadRequest(detail))
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct QueueEditRequest {
    text: String,
}

pub(crate) async fn patch_queue_item_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path((target, item_id)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
    Json(payload): Json<QueueEditRequest>,
) -> Result<Response, ApiError> {
    queue_action(&ctx, &target, &item_id, "queue_edit", &headers, json!({"text": payload.text})).await
}

pub(crate) async fn post_queue_steer_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path((target, item_id)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    queue_action(&ctx, &target, &item_id, "queue_steer", &headers, json!({})).await
}

pub(crate) async fn delete_queue_item_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path((target, item_id)): Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    queue_action(&ctx, &target, &item_id, "queue_remove", &headers, json!({})).await
}

pub(crate) async fn post_input_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(req): Json<InputReq>,
) -> Result<Response, ApiError> {
    post_input_with_system(Extension(ctx),Path(target),Json(req),None).await
}

pub(crate) async fn post_input_with_system(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(req): Json<InputReq>,
    system: Option<Value>,
) -> Result<Response, ApiError> {
    let mode = kode_relay_protocol::InputMode::parse(req.mode.as_deref())
        .map_err(ApiError::BadRequest)?;
    match resolve_session_target(&ctx, &target, Some("input")).await? {
        SessionTarget::Local(id) => {
            let mut req = req;
            crate::attachments::append_paths(&mut req.text, &req.attachments);
            post_input(Extension(ctx), Path(id), Json(req)).await.map(IntoResponse::into_response)
        },
        SessionTarget::Runtime { id, .. } => {
            if req.bytes_b64.is_some() {
                return Err(ApiError::BadRequest(
                    "Runtime sessions accept structured text input only".into(),
                ));
            }
            crate::attachments::validate(&crate::attachments::root(), &req.attachments)?;
            let text = text_input_body(req.text.as_deref().unwrap_or_default());
            if text.is_empty() && req.attachments.is_empty() {
                return Err(ApiError::BadRequest("text is required".into()));
            }
            let rid = uuid::Uuid::new_v4().to_string();
            let mut payload = input_payload(text, mode);
            if let Some(info)=system {
                payload["source_kind"]=json!("pa-system");
                payload["meta"]=json!({"pa_system":info});
            }
            if !req.attachments.is_empty() { payload["attachments"] = json!(req.attachments); }
            let receipt = ctx.runtimes
                .command_direct(id, "input", payload, &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            Ok(Json(receipt).into_response())
        }
    }
}

pub(crate) fn input_payload(text: &str, mode: Option<kode_relay_protocol::InputMode>) -> Value {
    let mut payload = json!({ "text": text });
    if let Some(mode) = mode {
        payload["mode"] = json!(mode.as_str());
    }
    payload
}

pub(crate) async fn post_interrupt_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
) -> Result<StatusCode, ApiError> {
    match resolve_session_target(&ctx, &target, Some("interrupt")).await? {
        SessionTarget::Local(id) => post_interrupt(Extension(ctx), Path(id)).await,
        SessionTarget::Runtime { id, .. } => {
            let rid = uuid::Uuid::new_v4().to_string();
            ctx.runtimes
                .command_direct(id, "interrupt", json!({}), &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            Ok(StatusCode::NO_CONTENT)
        }
    }
}

fn find_latest_runtime_interaction(
    ctx: &Ctx,
    id: u64,
    event_kind: &str,
    id_field: &str,
) -> Option<String> {
    let events = ctx.runtimes.history(id, 0, 500).ok()?;
    for ev in events.iter().rev() {
        if matches!(
            ev.r#type.as_str(),
            "session.attention_cleared" | "interaction.resolved"
        ) {
            return None;
        }
        if ev.r#type == event_kind {
            return ev.payload[id_field]
                .as_str()
                .or_else(|| ev.payload["request_id"].as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
    }
    None
}

pub(crate) async fn post_answer_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(req): Json<AnswerReq>,
) -> Result<StatusCode, ApiError> {
    match resolve_session_target(&ctx, &target, Some("answer")).await? {
        SessionTarget::Local(id) => post_answer(Extension(ctx), Path(id), Json(req)).await,
        SessionTarget::Runtime { id, .. } => {
            if req.choice_index > 8 {
                return Err(ApiError::BadRequest(format!(
                    "choice_index out of range: {} (max 8)",
                    req.choice_index
                )));
            }
            let inferred_id = req
                .request_id
                .clone()
                .or_else(|| req.question_id.clone())
                .or_else(|| {
                    find_latest_runtime_interaction(&ctx, id, "ask_user_question", "question_id")
                });
            let mut payload = json!({
                "choice_index": req.choice_index,
                "submit": req.submit,
            });
            if let Some(qid) = &inferred_id {
                payload["request_id"] = json!(qid);
                payload["question_id"] = json!(qid);
            }
            if let Some(resp) = req.response {
                payload["response"] = resp;
            }
            if let Some(free) = req.free_text {
                payload["free_text"] = json!(free);
            }
            let rid = uuid::Uuid::new_v4().to_string();
            ctx.runtimes
                .command_direct(id, "answer", payload, &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            Ok(StatusCode::NO_CONTENT)
        }
    }
}

pub(crate) async fn post_plan_response_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(req): Json<PlanResponseReq>,
) -> Result<StatusCode, ApiError> {
    match resolve_session_target(&ctx, &target, Some("plan_response")).await? {
        SessionTarget::Local(id) => post_plan_response(Extension(ctx), Path(id), Json(req)).await,
        SessionTarget::Runtime { id, .. } => {
            let plan_id = req
                .plan_id
                .clone()
                .or_else(|| find_latest_runtime_interaction(&ctx, id, "plan_proposed", "plan_id"));
            let mut payload = json!({ "accept": req.accept });
            if let Some(pid) = plan_id {
                payload["plan_id"] = json!(pid);
                payload["request_id"] = json!(pid);
            }
            let rid = uuid::Uuid::new_v4().to_string();
            ctx.runtimes
                .command_direct(id, "plan_response", payload, &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            Ok(StatusCode::NO_CONTENT)
        }
    }
}

pub(crate) async fn post_mode_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(req): Json<ModeReq>,
) -> Result<Json<ModeResp>, ApiError> {
    match resolve_session_target(&ctx, &target, Some("mode")).await? {
        SessionTarget::Local(id) => post_mode(Extension(ctx), Path(id), Json(req)).await,
        SessionTarget::Runtime { id, .. } => {
            let rid = uuid::Uuid::new_v4().to_string();
            let result = ctx
                .runtimes
                .command_direct(id, "mode", json!({ "mode": req.mode }), &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            let mode = result["mode"].as_str().unwrap_or(&req.mode).to_owned();
            Ok(Json(ModeResp { mode, cycles: 0 }))
        }
    }
}

pub(crate) async fn post_model_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(HostedRequest { request: req, options, .. }): Json<HostedRequest<ModelReq>>,
) -> Result<Json<Value>, ApiError> {
    match resolve_session_target(&ctx, &target, Some("model")).await? {
        SessionTarget::Local(id) => {
            options.check_runtime(false)?;
            let model=req.model.clone();
            let result=post_model(Extension(ctx.clone()), Path(id), Json(req)).await?;
            crate::messaging::ext::pa_decision_journal::model_changed(&ctx,id,&model);
            Ok(result)
        }
        SessionTarget::Runtime { id, .. } => {
            options.check_runtime(ctx.runtimes.snapshot(id).is_some_and(|dto| dto["runtime"] == "dsh"))?;
            let mut payload = json!(req);
            options.apply(&mut payload);
            let rid = uuid::Uuid::new_v4().to_string();
            ctx.runtimes
                .command_direct(id, "model", payload.clone(), &rid)
                .await
                .map_err(|e| ApiError::BadRequest(e.to_string()))?;
            crate::messaging::ext::pa_decision_journal::model_changed(&ctx,id,&req.model);
            Ok(Json(payload))
        }
    }
}

pub(crate) async fn post_focus_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
) -> Result<StatusCode, ApiError> {
    match resolve_session_target(&ctx, &target, None).await? {
        SessionTarget::Local(id) => post_focus(Extension(ctx), Path(id)).await,
        SessionTarget::Runtime { id, .. } => {
            let dto = ctx
                .runtimes
                .snapshot(id)
                .ok_or_else(|| ApiError::NotFound(format!("session {target}")))?;
            ctx.bus
                .emit(EventEnvelope::new(id, "session.focus_requested", dto));
            Ok(StatusCode::NO_CONTENT)
        }
    }
}

pub(crate) async fn post_resize_route(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(target): Path<String>,
    Json(req): Json<ResizeReq>,
) -> Result<StatusCode, ApiError> {
    match resolve_session_target(&ctx, &target, None).await? {
        SessionTarget::Local(id) => post_resize(Extension(ctx), Path(id), Json(req)).await,
        SessionTarget::Runtime { .. } => Ok(StatusCode::NO_CONTENT),
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hosted_handoff_and_model_switch_preserve_config_and_explicit_fast_off() {
        let input = json!({"model":"grok", "fast":false, "model_config":{"context":"256k"}});
        let create: HostedRequest<CreateSessionReq> = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(create.request.model.as_deref(), Some("grok"));
        assert!(create.options.check_runtime(false).is_err());
        let switch: HostedRequest<ModelReq> = serde_json::from_value(input.clone()).unwrap();
        let mut payload = json!(switch.request);
        switch.options.apply(&mut payload);
        assert_eq!(payload, input);
        let mut payload = json!({"model":"grok"});
        create.options.apply(&mut payload);
        assert_eq!(payload, input);
    }

    #[test]
    fn runtime_snapshot_liveness_uses_normalized_lifecycle() {
        let archived = HashSet::new();
        for status in ["exited", "closed", "stopped", "archived", " Exited "] {
            assert!(
                !runtime_snap_is_live(&json!({"status": status}), &archived),
                "{status} must count as exited"
            );
        }
        for status in ["idle", "running", "waiting", "unknown"] {
            assert!(runtime_snap_is_live(&json!({"status": status}), &archived));
        }
        assert!(!runtime_snap_is_live(
            &json!({"status": "idle", "runtime": "gui", "runtime_online": false}),
            &archived
        ));
    }
}


#[cfg(test)]
#[test]
fn mobile_setup_dispatch_preserves_validated_child_context() {
    let input: HostedRequest<CreateSessionReq> = serde_json::from_value(json!({
        "idempotency_key":"dispatch-fixture",
        "backend_key":"gui:claude",
        "bot_runtime":{"bot_id":"partner","allowed_plugin_ids":[]}
    })).unwrap();
    let fingerprint_input = serde_json::to_value(&input).unwrap();
    let mut runtime_payload = json!({});
    input.options.apply(&mut runtime_payload);
    let expected = json!({"botId":"partner","child":true,"allowedPluginIds":[]});
    assert_eq!(fingerprint_input["bot_runtime"], expected);
    assert_eq!(runtime_payload["bot_runtime"], expected);
}


#[cfg(test)]
#[tokio::test]
async fn hosted_sessions_bot_context_requires_frontend_before_reservation() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(Default::default(), "hosted-test".into());
    let hub = crate::messaging::Hub::open(crate::messaging::Config {
        node_id: "hosted-regression".into(), database: dir.path().join("messages.sqlite"), peers: vec![],
    }, &ctx).unwrap();
    let key = "hosted-context-fixture";
    let state_key = format!("hosted-create:{:x}", Sha256::digest(key.as_bytes()));
    let payload = json!({"idempotency_key":key,"backend_key":"claude","headless":true,
        "bot_runtime":{"botId":"partner","child":true}});
    for _ in 0..2 {
        let input = serde_json::from_value(payload.clone()).unwrap();
        assert!(matches!(create_hosted_session(ctx.clone(), input).await,
            Err(ApiError::BadRequest(detail)) if detail.contains("requires a frontend runtime")));
        assert!(hub.hosted_create_state(&state_key).unwrap().is_none());
    }
}
