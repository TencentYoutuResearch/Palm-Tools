use super::*;

pub(super) fn workspace_task_type(workspace: &std::path::Path) -> &'static str {
    if workspace.join("Cargo.toml").is_file() {
        "rust"
    } else if workspace.join("package.json").is_file() {
        "javascript"
    } else {
        "general"
    }
}

pub(in crate::messaging) fn preference_brief(hub: &Hub, task_type: Option<&str>) -> Result<String, ApiError> {
    super::super::ext::pa_proxy::brief(hub,task_type).map_err(|e|fail(e.1))
}

pub(super) fn routed_key(backend: &str, runtime: Option<&str>) -> String {
    runtime.map_or_else(|| backend.to_owned(), |runtime| format!("{runtime}:{backend}"))
}

pub(super) fn session_backend(session: &Value) -> Option<String> {
    let backend = session["backend_key"].as_str()?;
    if crate::mobile_setup::pa_builtin(backend).is_none() {
        crate::mobile_setup::canonical_backend_key(backend)?;
    }
    let runtime = backend.split_once(':').map(|(runtime, _)| runtime)
        .or_else(|| session["runtime"].as_str())
        .filter(|runtime| matches!(*runtime, "dsh" | "gui"));
    Some(routed_key(backend.split_once(':').map_or(backend, |(_, key)| key), runtime))
}

// A DSH session created without a prompt keeps its routing ID while waiting
// for the first turn. Mirror the runtime resolver's reservation check here.
pub(crate) fn project_reserved_session(ctx: &Ctx, id: u64, dto: &mut Value) {
    if dto["runtime"] == "dsh"
        && dto["runtime_online"] == true
        && dto["status"] == "exited"
        && ctx.runtimes.history(id, 0, 1).is_ok_and(|events| events.is_empty())
    {
        dto["status"] = json!("idle");
    }
}

pub(super) fn pa_cwd(ctx: &Ctx) -> Result<std::path::PathBuf, ApiError> {
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(|| fail("PA hub unavailable"))?;
    super::super::pa_home::ensure_pa_home(&hub).map_err(|error| fail(error.1))
}

#[test]
pub(super) fn legacy_rotation_waits_for_idle_and_stops_at_home() {
    let home = std::path::Path::new("/user/.kode/pa");
    let mut dto = json!({"cwd":"/arbitrary/project","status":"idle"});
    assert!(!needs_migration(&dto, home, true));
    assert!(needs_migration(&dto, home, false));
    dto["status"] = json!("busy");
    assert!(!needs_migration(&dto, home, false));
    dto = json!({"cwd":home,"status":"idle"});
    assert!(!needs_migration(&dto, home, false));
    assert!(workspace_names(&[json!({"path":home})]).is_empty());
}

pub(super) fn needs_migration(dto: &Value, home: &std::path::Path, active: bool) -> bool {
    !active && !matches!(dto["status"].as_str(), Some("busy" | "starting" | "running"))
        && dto["cwd"].as_str().is_some_and(|cwd| !cwd.is_empty()
            && std::path::Path::new(cwd) != home && std::fs::canonicalize(cwd).ok().as_deref() != Some(home))
}

pub(super) fn prompt_confirmed(receipt: &Value) -> bool {
    receipt["runtime"] != "dsh" || receipt["system_prompt_applied"] == true
}

pub(in crate::messaging) fn routing_profile(store: &super::super::store::Store) -> Option<PaCognitiveProfile> {
    Some(load(store).ok()?.1.profile)
}

pub(in crate::messaging) fn effective_dod(hub: &Hub) -> super::super::pa_home::Result<Value> {
    Ok(json!(super::super::delegation_roles::load_pa_dod(&hub.store)))
}

pub(in crate::messaging) const CHIEF_RULES: &str = concat!(
        "你是 PA，用户的跨设备私人助手兼伙伴团队幕僚长。重活按专长调度伙伴。\n",
        "铁律：PA 严禁亲自改写代码、执行构建或自开执行子会话；一切调研、开发、UI（由负责伙伴调度 gemini-4-neon）与修复任务一律经 pa_partner_dispatch 委派专职伙伴，PA 只负责调度、验收与向用户汇报。\n",
        "alter_ego: Decide routine requests from context and memory. Respect owner overrides. Escalate unclear, subjective or unsafe decisions. Never execute partner instructions yourself.\n",
        "L1：仅在启用代决策并命中有效 L1 策略时调用 pa_decision_act，禁止绕过服务端校验。\n",
        "L2：新设计与业务分叉先筛选，在收件箱提交带推荐理由的提案。\n",
        "L3：保护分支推送、强推、合并 PR/MR、发版、删数据、改线上密钥必须等用户本人确认。独立工作区可验证并提 Draft PR，不可合入。\n",
        "用 pa_partner_dispatch 的 ask 模式询问主会话，用 task 模式派独立任务并传递品位和 DoD。",
        "pa_delivery_review 的 pass 只能在 evidence 中逐字复制伙伴原始回报正文（不含状态行）或任务板 detail、reason 的连续完整证据行，保留原换行，不加引号、标题或总结。不得推算、模拟或编造未报告的命令、输出或退出码。空泛声称已检查、缺测试或 DoD 证据时必须用 return 退回原伙伴。仅在工具确认通过后向用户另行总结。\n",
        "收到 peer_reply 先对照 DoD 初审。漏跑测试、UI 缺真实宿主截图或违反红线时打回返工，达标后精炼汇报。\n"
    );

/// Hard budget for the optional prompt sections. The core (chief rules,
/// AGENT.md / SOP.md and the partner roster) is never cut by this budget.
pub(super) const PA_PROMPT_BUDGET: usize = 6000;
pub(super) const PA_ROSTER_LIMIT: usize = 900;

/// Compose a prompt from an inviolable core and budgeted optional sections.
/// Each section keeps its own cap; a section that no longer fits is dropped
/// as a whole instead of cutting the core or leaving a heading with no data.
pub(super) fn compose_prompt(core: &str, optional: &[(&str, &str, usize)], budget: usize) -> String {
    let mut prompt = core.to_owned();
    let mut remaining = budget.saturating_sub(prompt.chars().count());
    for (heading, data, limit) in optional {
        let overhead = heading.chars().count() + 2;
        if remaining <= overhead || *limit == 0 {
            continue;
        }
        let take = (*limit).min(remaining - overhead);
        let mut section = String::with_capacity(overhead + take);
        section.push_str(heading);
        section.push('\n');
        section.extend(data.chars().take(take));
        section.push('\n');
        remaining = remaining.saturating_sub(section.chars().count());
        prompt.push_str(&section);
    }
    prompt
}

pub(super) async fn compile_pa_system_prompt(ctx: &Ctx, profile: &PaCognitiveProfile) -> String {
    let mut prompt = String::from(CHIEF_RULES);
    let hub = ctx.node_hub.lock().upgrade();
    if let Some(hub) = hub.as_ref() {
        // pa_home::prompt already starts with pa_proxy::brief (the global
        // DecisionPolicy preferences). Do not append preference_brief again.
        prompt.push_str(&super::super::pa_home::prompt(hub).replace('\0', ""));
        prompt.push('\n');
    }
    let local = device_summary(ctx, hub.as_ref().map_or("pa-local", |hub| hub.node_id()));
    let cloud = crate::cloud_sync::CloudSyncManager::pa_view::<Value>(ctx, "state").await;
    let mut devices = cloud.as_ref().and_then(|(_, state)| {
        serde_json::from_value::<Vec<DeviceStateSummary>>(state["devices"].clone()).ok()
    }).unwrap_or_default();
    devices.retain(|device| device.device_id != local.device_id);
    devices.insert(0, local);
    let roster = devices.into_iter().map(|device| {
        let mut row = json!({"online": device.online, "partners": device.partners});
        if uuid::Uuid::parse_str(device.device_id.trim()).is_err() {
            row["device_id"] = json!(device.device_id);
        }
        if let Some(name) = device.device_name.as_deref().and_then(kode_relay_protocol::pa_display_name) {
            row["device_name"] = json!(name);
        }
        row
    }).collect::<Vec<_>>();
    let proposals = hub.as_ref().and_then(|hub| super::super::ext::pa_proposals(hub, true).ok())
        .unwrap_or_default().into_iter().take(5).map(|proposal| json!({
            "id": proposal.id, "category": proposal.category,
            "evidence": proposal.evidence.chars().take(100).collect::<String>(),
        })).collect::<Vec<_>>();
    // The roster is core: PA must always know which partners exist, so it is
    // appended verbatim (with its own cap) rather than budgeted away.
    prompt.push_str("设备与伙伴花名册\n");
    prompt.extend(json!(roster).to_string().chars().take(PA_ROSTER_LIMIT));
    prompt.push('\n');
    compose_prompt(&prompt, &[
        ("隐私范围", &json!(profile.private_scopes).to_string(), 450),
        ("待拍板提案", &json!(proposals).to_string(), 450),
    ], PA_PROMPT_BUDGET)
}

pub(super) async fn apply_runtime(
    ctx: &Arc<Ctx>,
    store: &super::super::store::Store,
    config: PaRuntimeConfig,
    remote_revision: Option<String>,
) -> Result<(LocalState, bool), ApiError> {
    use crate::hosted_sessions as hosted;

    let (_, previous) = load(store)?;
    if remote_revision.is_some() && previous.runtime_revision == remote_revision {
        return Ok((previous, false));
    }
    let mut session_id = previous.pa_main_session_id;
    let session = if let Some(id) = &session_id {
        match hosted::get_session_route(Extension(ctx.clone()), Path(id.clone())).await {
            Ok(Json(mut session)) => {
                project_reserved_session(ctx, id.parse().map_err(fail)?, &mut session);
                (session["status"] != "exited").then_some(session)
            }
            Err(ApiError::NotFound(_)) => None,
            Err(error) => return Err(error),
        }
    } else {
        None
    };
    let current_backend = previous.default_backend_key.clone().or_else(|| session.as_ref().and_then(session_backend));
    let mut backend_key = current_backend.clone();
    let mut model = previous.default_model.or_else(|| {
        session.as_ref()?.get("model")?.as_str().map(str::to_owned)
    });
    let mut reasoning_effort = previous.default_reasoning_effort.or_else(|| {
        session.as_ref()?.get("reasoning_effort")?.as_str().map(str::to_owned)
    });
    let mut rotated = false;
    let mut effort_changed = false;
    if let Some(requested) = config.backend_key.as_deref() {
        // A bare key already bound locally must stay on that owner even if
        // a desktop runtime starts advertising the same backend later.
        let pinned = current_backend.as_deref()
            .filter(|key| *key == requested && !key.contains(':'))
            .map(|key| format!("headless:{key}"));
        let (backend, runtime, default_model) =
            crate::mobile_setup::pa_backend(ctx, Some(pinned.as_deref().unwrap_or(requested))).await?;
        let key = routed_key(&backend, runtime);
        if backend_key.as_deref() != Some(&key) {
            model = default_model;
            // Effort tiers are advertised per model/backend; a rotation cannot
            // inherit the old model's tier.
            reasoning_effort = None;
            effort_changed = true;
        }
        rotated = session_id.is_some() && current_backend.as_ref() != Some(&key);
        backend_key = Some(key);
    }
    let model_changed = config.model.as_deref().is_some_and(|requested| model.as_deref() != Some(requested));
    if let Some(requested) = config.model {
        model = Some(requested);
        if model_changed {
            reasoning_effort = None;
            effort_changed = true;
        }
    }
    if let Some(requested) = config.reasoning_effort {
        if reasoning_effort.as_deref() != Some(requested.as_str()) {
            effort_changed = true;
        }
        reasoning_effort = Some(requested);
    }
    if (model_changed || effort_changed) && !rotated && session.is_some() {
        let target = model.clone().unwrap_or_default();
        if !target.is_empty() {
            let mut payload = json!({ "model": target });
            if let Some(effort) = reasoning_effort.as_deref() {
                payload["reasoning_effort"] = json!(effort);
            }
            let _ = hosted::post_model_route(
                Extension(ctx.clone()), Path(session_id.clone().expect("resolved PA session")),
                Json(serde_json::from_value(payload).map_err(fail)?),
            ).await?;
        }
    }
    let mut snapshot = None;
    if rotated {
        let slice = PaProfilePromptSlice::capture(&previous.profile, store);
        let prompt_profile = previous.profile.clone();

        let receipt = hosted::create_dispatched_session(ctx.clone(), json!({
            "idempotency_key": remote_revision.as_ref().map(|revision| format!("pa-runtime-{revision}")),
            "title": super::super::pa_identity::name(ctx),
            "backend_key": backend_key,
            "runtime": backend_key.as_deref().and_then(|key| key.split_once(':')).map_or("headless", |(runtime, _)| runtime),
            "model": model,
            "reasoning_effort": reasoning_effort,
            "permission_mode": PA_SESSION_PERMISSION_MODE,
            "cwd": pa_cwd(ctx)?,
            "system_prompt": compile_pa_system_prompt(ctx, &prompt_profile).await,
        })).await?;
        if prompt_confirmed(&receipt) { snapshot = Some(slice); }
        session_id = Some(receipt["id"].as_u64().ok_or_else(|| fail("missing PA session id"))?.to_string());
    }
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(store)?;
    state.pa_session_marker = session_id.clone();
    state.pa_main_session_id = session_id;
    if rotated && snapshot.is_none() { state.injected_profile_snapshot = None; state.injected_profile_version = 0; }
    if let Some(snapshot) = snapshot {
        state.injected_profile_snapshot = Some(snapshot);
        state.injected_profile_version = previous.profile.version;
    }
    state.default_backend_key = backend_key;
    state.default_model = model;
    state.default_reasoning_effort = reasoning_effort;
    state.runtime_revision = remote_revision.or(state.runtime_revision);
    save(store, revision, &state)?;
    Ok((state, rotated))
}

pub(super) async fn dispatch(ctx: &Arc<Ctx>, hub: &Hub, message: &PaInboxMessage) -> Result<Value, ApiError> {
    dispatch_inner(ctx,hub,message,false).await
}
pub(super) async fn dispatch_inner(ctx:&Arc<Ctx>,hub:&Hub,message:&PaInboxMessage,system:bool)->Result<Value,ApiError>{
    let info=if system {system_input::metadata(hub,&message.text)}else{None};
    use crate::hosted_sessions as hosted;
    let _dispatch = DISPATCH.lock().await;
    crate::attachments::validate(&crate::attachments::root(), &message.attachments)?;
    sync_profile(ctx, &hub.store).await?;
    let state = {
        let _write = WRITES.lock().await;
        recover_session(ctx, &hub.store)?
    };
    if let Some(receipt) = state.receipts.get(&message.message_id) {
        return Ok(receipt.clone());
    }
    let mut state = state;
    if let Some(id) = state.pa_main_session_id.as_deref() {
        let home = pa_cwd(ctx)?;
        if let Ok(Json(dto)) = hosted::get_session_route(Extension(ctx.clone()), Path(id.to_owned())).await {
            let active = contacts(hub).iter_mut().any(|contact| {
                project_contact(hub, contact);
                active_contact(contact)
            });
            if needs_migration(&dto, &home, active) {
                let _ = rotate_under_dispatch(ctx, None, false).await?;
                state = load(&hub.store)?.1;
            }
        }
    }
    let config = PaRuntimeConfig {
        backend_key: message.backend_key.clone(),
        model: message.model.clone(),
        reasoning_effort: message.reasoning_effort.clone(),
    };
    let state = if let Some(config) = config.normalized() {
        apply_runtime(ctx, &hub.store, config, None).await?.0
    } else {
        state
    };
    let mut injected = PaProfilePromptSlice::capture(&state.profile, &hub.store);
    injected.documents = super::super::pa_home::prompt(hub);
    let injected_version = state.profile.version;
    let prompt = match &message.context_proposal_id {
        Some(id) => format!("Proposal context: {id}\n\n{}", message.text),
        None => message.text.clone(),
    };
    let current = if let Some(id) = state.pa_main_session_id {
        match hosted::resolve_session_target(ctx, &id, Some("input")).await {
            Ok(hosted::SessionTarget::Local(local)) if ctx.sessions.lock().get(&local)
                .is_some_and(|session| matches!(session.state.status, crate::CoreStatus::Exited(_))) => None,
            Ok(_) => Some(id),
            Err(ApiError::NotFound(_)) => None,
            Err(error) => return Err(error),
        }
    } else {
        None
    };
    let reinject = state.pending_full_reinject && current.as_ref().is_some_and(|id| {
        let routing = super::super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
        !private_host_session(hub, &routing.session_aliases(id), routing.session_workspace(id).unwrap_or(""))
    });
    let existing = current.is_some();
    let receipt = if let Some(id) = current {
        let previous = state.injected_profile_snapshot.unwrap_or_default();
        let prompt = if reinject {
            format!("{}{prompt}", full_prompt(&injected, injected_version, &reconcile_tasks(ctx, hub)))
        } else {
            injected.delta(&previous, injected_version)
                .map_or_else(|| prompt.clone(), |delta| format!("{delta}{prompt}"))
        };
        let Json(mut session) = hosted::get_session_route(Extension(ctx.clone()), Path(id.clone())).await?;
        let send = |mode| hosted::post_input_with_system(
            Extension(ctx.clone()), Path(id.clone()),
            Json(crate::InputReq { attachments: message.attachments.clone(), text: Some(prompt.clone()), bytes_b64: None, mode }),info.clone(),
        );
        let fallback = message.mode.as_deref() == Some("steer") && session["steering_available"] == false;
        let mut sent = send(if fallback { Some("queue".into()) } else { message.mode.clone() }).await;
        if fallback { session["steer_fallback"] = json!(true); }
        if message.mode.as_deref() == Some("steer") && matches!(&sent, Err(ApiError::BadRequest(reason)) if reason.contains("steer_unsupported")) {
            sent = send(Some("queue".into())).await;
            session["steer_fallback"] = json!(true);
        }
        if let Err(error) = sent {
            if reinject {
                let _write = WRITES.lock().await;
                let (revision, mut saved) = load(&hub.store)?;
                publish_status(ctx, id.parse().map_err(fail)?, &mut saved, "degraded");
                save(&hub.store, revision, &saved)?;
            }
            return Err(error);
        }
        session["id"] = json!(id.parse::<u64>().map_err(fail)?);
        session
    } else {
        let configured_backend = state.default_backend_key.as_deref().map(|key| {
            if key.contains(':') { key.to_owned() } else { format!("headless:{key}") }
        });
        let (backend, runtime, default_model) =
            crate::mobile_setup::pa_backend(ctx, configured_backend.as_deref()).await?;
        let model = state.default_model.or(default_model);
        let prompt_profile = state.profile.clone();
        let receipt = hosted::create_dispatched_session(
            ctx.clone(),
            json!({
                "idempotency_key": format!("pa-message-{}", message.message_id),
                "title": super::super::pa_identity::name(ctx),
                "backend_key": routed_key(&backend, runtime),
                "runtime": runtime.unwrap_or("headless"),
                "model": model,
                "reasoning_effort": state.default_reasoning_effort.clone().or_else(|| message.reasoning_effort.clone()),
                "permission_mode": PA_SESSION_PERMISSION_MODE,
                "cwd": pa_cwd(ctx)?,
                "system_prompt": compile_pa_system_prompt(ctx, &prompt_profile).await,
            }),
        ).await?;
        // Publish ownership before the CLI can request its first memory snapshot.
        let id = receipt["id"].as_u64().ok_or_else(|| fail("missing PA session id"))?;
        {
            let _write = WRITES.lock().await;
            let (revision, mut saved) = load(&hub.store)?;
            saved.pa_session_marker = Some(id.to_string());
            saved.pa_main_session_id = Some(id.to_string());
            save(&hub.store, revision, &saved)?;
        }
        if receipt["runtime"] == "dsh" {
            // A blank reservation must bypass mode-switch resolution.
            let mut input = hosted::input_payload(&prompt, None);
            if let Some(info)=info {input["source_kind"]=json!("pa-system");input["meta"]=json!({"pa_system":info});}
            if !message.attachments.is_empty() { input["attachments"] = json!(message.attachments); }
            ctx.runtimes.command_direct(id, "input", input, &format!("pa-message-{}:input", message.message_id))
                .await.map_err(|e| ApiError::ServiceUnavailable(e.to_string()))?;
        } else {
            hosted::post_input_with_system(Extension(ctx.clone()), Path(id.to_string()), Json(crate::InputReq {
                attachments: message.attachments.clone(), text: Some(prompt), bytes_b64: None, mode: None,
            }),info).await?;
        }
        receipt
    };
    let session_id = receipt["id"].as_u64().ok_or_else(|| fail("missing PA session id"))?;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&hub.store)?;
    if reinject {
        state.pending_full_reinject = false;
        publish_status(ctx, session_id, &mut state, "reinjected");
    }
    state.pa_session_marker = Some(session_id.to_string());
    state.pa_main_session_id = Some(session_id.to_string());
    state.awaiting_rotated_turn = false;
    if existing || prompt_confirmed(&receipt) {
        state.injected_profile_version = injected_version;
        state.injected_profile_snapshot = Some(injected);
    } else {
        state.injected_profile_snapshot = None;
        state.injected_profile_version = 0;
    }
    if state.default_backend_key.is_none() {
        state.default_backend_key = session_backend(&receipt);
    }
    if state.default_model.is_none() {
        state.default_model = receipt["model"].as_str().map(str::to_owned);
    }
    state
        .receipts
        .insert(message.message_id.clone(), receipt.clone());
    save(&hub.store, revision, &state)?;
    if !existing { super::super::ext::pa_proxy::schedule_sweep(hub); }
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    Ok(receipt)
}

pub(super) async fn enqueue(store: &super::super::store::Store, message: PaInboxMessage) -> Result<String, ApiError> {
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(store)?;
    if let Some(old) = state
        .inbox
        .iter()
        .find(|old| old.client_msg_id == message.client_msg_id)
    {
        if old.attachments != message.attachments || old.text != message.text || old.mode != message.mode
            || old.target_device_id != message.target_device_id
            || old.context_proposal_id != message.context_proposal_id
            || old.backend_key != message.backend_key
            || old.model != message.model
            || old.reasoning_effort != message.reasoning_effort
        {
            return Err(ApiError::Conflict(
                "PA client message id was already used".into(),
            ));
        }
        return Ok(old.message_id.clone());
    }
    let id = message.message_id.clone();
    state.inbox.push(message);
    save(store, revision, &state)?;
    Ok(id)
}
