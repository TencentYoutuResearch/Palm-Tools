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
}

/// Build arguments only from the configured protocol and the target CLI's own catalogue.
pub(crate) fn desktop_effort_args(protocol: &str, model: &model_discovery::DiscoveredModel, effort: &str) -> Result<Vec<String>, ApiError> {
    use kode_core::session::jsonl_tail::Backend;
    if !model.reasoning_efforts.iter().any(|value| value == effort)
        || effort.is_empty() || !effort.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ApiError::BadRequest(format!("Model {} does not advertise reasoning effort {effort} on this desktop", model.id)));
    }
    match Backend::from_backend_key(protocol) {
        Some(Backend::Codex | Backend::Tcodex) => Ok(vec!["-c".into(), format!("model_reasoning_effort=\"{effort}\"")]),
        Some(Backend::Claude) => Ok(vec!["--effort".into(), effort.into()]),
        _ => Err(ApiError::BadRequest("This CLI cannot set reasoning effort in a terminal session; select the DSH runtime or use its default effort".into())),
    }
}

pub async fn execute(ctx: Arc<Ctx>, kind: &str, payload: Value) -> (u16, Value) {
    if kind == kode_relay_protocol::SETUP_KIND_FILE_PREVIEW {
        return crate::file_preview::read(&ctx, payload).await;
    }
    if kind == kode_relay_protocol::SETUP_KIND_ATTACHMENT {
        return crate::attachments::receive(payload).await;
    }
    if kind == kode_relay_protocol::SETUP_KIND_IMAGE {
        return crate::session_images::read(payload).await;
    }
    match execute_inner(ctx, kind, payload).await {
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
    if kind==kode_relay_protocol::SETUP_KIND_HISTORY{
        return history(&ctx,&payload);
    }
    if kind=="backends"{
        let mut rows=vec![];
        for runtime in ["dsh","gui"].into_iter().filter(|runtime|ctx.runtimes.available(runtime)){
            match ctx.runtimes.request(runtime,None,"backends",json!({}),&uuid::Uuid::new_v4().to_string()).await{
                Ok(value)=>rows.extend(value["backends"].as_array().into_iter().flatten().cloned()),
                Err(error)=>return (503,json!({"error":"runtime_unavailable","detail":error.to_string()})),
            }
        }
        return (200,json!({"backends":rows,"home":dirs::home_dir().map(|path|path.to_string_lossy().into_owned())}));
    }
    if matches!(kind,"models"|"create_session"){
        let key=payload["backend_key"].as_str().unwrap_or_default().to_owned();
        if !key.starts_with("dsh:") && !key.starts_with("gui:"){
            let requested = payload["runtime"].as_str();
            match crate::hosted_sessions::select_target_runtime(&ctx, requested, &key, false) {
                Ok(Some(runtime)) => {
                    payload["backend_key"] = json!(format!("{runtime}:{key}"));
                }
                Ok(None) => {
                    return (503,json!({"error":"runtime_unavailable","detail":"Open Kode GUI or dsh on this Host before creating a session."}));
                }
                Err(err) => {
                    let detail = match err {
                        ApiError::ServiceUnavailable(d) | ApiError::BadRequest(d) | ApiError::Conflict(d) | ApiError::NotFound(d) | ApiError::Internal(d) => d,
                        ApiError::Unauthorized => "unauthorized".into(),
                    };
                    return (503,json!({"error":"runtime_unavailable","detail":detail}));
                }
            }
        }
    }
    execute(ctx,kind,payload).await
}

/// One history page for the account relay, which keeps no timeline of its own.
/// `from == 0` asks for the newest window, as the sync server's history does.
/// Terminal frames and status projections never enter the mobile timeline.
fn history(ctx: &Ctx, payload: &Value) -> (u16, Value) {
    let Some(id) = payload["local_session_id"].as_u64() else {
        return (400, json!({"error":"bad_request","detail":"local_session_id is required"}));
    };
    let from = payload["from"].as_u64().unwrap_or(0);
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
        match ctx.runtimes.history(target_id, from, 10000) {
            Ok(events) => events,
            Err(error) => {
                return (503, json!({"error":"runtime_unavailable","detail":error.to_string()}))
            }
        }
    } else {
        ctx.bus.history_for(id, from, usize::MAX, None)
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
    if from == 0 && events.len() > limit {
        events.drain(..events.len() - limit);
    } else {
        events.truncate(limit);
    }
    (200, json!({ "events": events }))
}

async fn execute_inner(ctx: Arc<Ctx>, kind: &str, payload: Value) -> Result<Value, ApiError> {
    if matches!(kind,"models"|"create_session") {
        let runtime=payload["backend_key"].as_str().and_then(|key|key.split_once(':')).map(|(runtime,_)|runtime).filter(|runtime|matches!(*runtime,"dsh"|"gui"));
        if let Some(runtime)=runtime {
            if kind == "create_session" && (payload.get("reasoning_effort").is_some() || payload["strict_selection"] == true) {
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
            crate::messaging::ext::tasks::apply_change(&hub, change).map_err(map_ext_error)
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
            let Json(mut value) = list_backends(Extension(ctx.clone())).await?;
            value["home"] = json!(dirs::home_dir().map(|path| path.to_string_lossy().into_owned()));
            for runtime in ["dsh","gui"].into_iter().filter(|runtime|ctx.runtimes.available(runtime)) {
                let external=ctx.runtimes.request(runtime,None,"backends",json!({}),&uuid::Uuid::new_v4().to_string()).await.map_err(|e|ApiError::BadRequest(e.to_string()))?;
                if let (Some(current),Some(extra))=(value["backends"].as_array_mut(),external["backends"].as_array()) {current.extend(extra.iter().cloned());}
            }
            Ok(value)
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
            let (_, cfg, _, _) = ctx.launch_backend(&req.backend_key, resume_uuid.as_deref()).await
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
            let mut extra_args = None;
            if req.strict_selection || req.reasoning_effort.is_some() {
                if let Some(model) = &req.model {
                    let advertised = model_discovery::discover_models_with_config_cached(&req.backend_key, &cfg, true)
                        .await.map_err(ApiError::BadRequest)?;
                    let selected = advertised.models.iter().find(|row| row.id == *model)
                        .ok_or_else(|| ApiError::BadRequest(format!("Model {model} is not advertised by this Agent on this desktop")))?;
                    if let Some(effort) = &req.reasoning_effort {
                        extra_args = Some(desktop_effort_args(cfg.protocol_key(&req.backend_key), selected, effort)?);
                    }
                } else if req.reasoning_effort.is_some() {
                    return Err(ApiError::BadRequest("reasoning_effort requires a model".into()));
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
mod tests {
    use super::*;

    #[test]
    fn delegation_native_effort_uses_protocol_flags_and_only_advertised_levels() {
        let model = model_discovery::DiscoveredModel {
            id: "m".into(), label: "M".into(), description: None, is_default: true,
            reasoning_efforts: vec!["high".into()],
        };
        assert_eq!(desktop_effort_args("tcodex", &model, "high").unwrap(), ["-c", "model_reasoning_effort=\"high\""]);
        assert_eq!(desktop_effort_args("claude", &model, "high").unwrap(), ["--effort", "high"]);
        assert!(desktop_effort_args("codex", &model, "max").is_err());
        assert!(desktop_effort_args("codebuddy", &model, "high").is_err());
        assert!(desktop_effort_args("codex", &model, "--help").is_err());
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
