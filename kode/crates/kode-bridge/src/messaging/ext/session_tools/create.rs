use super::*;

pub(super) fn resolve_linked_task(hub: &Hub, bot: Option<&bots::Bot>, args: &Value) -> Result<Option<String>> {
    let Some(id) = args["task_id"].as_str().map(str::trim).filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    let bot = bot.ok_or_else(|| forbidden("task_id can only be linked from a bot session"))?;
    let id = tasks::resolve_id(hub, id, Some(&bot.id))?;
    if !hub.ext.store.task(&id)?.is_some_and(|task| task.bot == bot.id) {
        return Err(forbidden("cannot link a task belonging to another bot"));
    }
    Ok(Some(id))
}

pub(in crate::messaging::ext) async fn exec_sessions_create(
    hub: &Arc<Hub>,
    bridge_ctx: &Arc<crate::Ctx>,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    args: &Value,
    policy_ceiling: Option<&str>,
) -> Result<Value> {
    let result = exec_sessions_create_inner(hub, bridge_ctx, caller, bot, args, policy_ceiling, false, None, false).await?;
    Ok(with_task_short_id(result))
}

pub(super) async fn exec_sessions_create_spawned(
    hub: &Arc<Hub>,
    bridge_ctx: &Arc<crate::Ctx>,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    args: Value,
    policy_ceiling: Option<&str>,
) -> Result<Value> {
    let hub = hub.clone();
    let ctx = bridge_ctx.clone();
    let caller = caller.clone();
    let bot = bot.cloned();
    let policy_ceiling = policy_ceiling.map(str::to_owned);
    tokio::spawn(async move {
        exec_sessions_create_inner(&hub, &ctx, &caller, bot.as_ref(), &args, policy_ceiling.as_deref(), false, None, true)
            .await.map(with_task_short_id)
    }).await.map_err(anyhow::Error::from)?
}

pub(super) fn with_task_short_id(mut result: Value) -> Value {
    if let Some(id) = result["task_id"].as_str() {
        result["short_id"] = json!(tasks::short_id(id));
    }
    result
}

pub(super) async fn exec_sessions_create_inner(
    hub: &Arc<Hub>,
    bridge_ctx: &Arc<crate::Ctx>,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    args: &Value,
    policy_ceiling: Option<&str>,
    allow_empty_task: bool,
    peer_assignment: Option<&crate::messaging::Message>,
    background_dsh: bool,
) -> Result<Value> {
    if is_pa(bridge_ctx, caller) {
        require_pa_partner(args)?;
    }
    let title = validate_session_title(args["title"].as_str().unwrap_or_default(), args["intent"].as_str())?;
    let task_text = args["task"].as_str().unwrap_or_default().trim();
    if task_text.is_empty() && !allow_empty_task {
        return Err(bad("task must be a non-empty string"));
    }
    let idempotency_key = args["idempotency_key"].as_str().unwrap_or_default().trim();
    if !valid_id(idempotency_key) {
        return Err(bad(
            "idempotency_key must be 1-128 ASCII letters, digits, '.', '_', ':', or '-'",
        ));
    }

    let digest = store::digest(&format!("{}\n{idempotency_key}", caller.session_id));
    let state_key = format!("session_create:{}", &digest[..48]);
    // Keep an initial creation and its concurrent retries in order (Level 1 lock).
    let parent_digest = store::digest(&caller.session_id);
    let bucket = u8::from_str_radix(&parent_digest[..2], 16).expect("hex digest") as usize
        % CALLER_LOCKS.len();
    let mut request = args.clone();
    request.sort_all_objects();
    let request_fingerprint = store::digest(&request.to_string());
    if background_dsh {
        if let Some(result) = cached_reservation(hub, &state_key, &request_fingerprint)? {
            return Ok(result);
        }
    }
    let guard = CALLER_LOCKS[bucket].lock().await;
    if background_dsh {
        if let Some(result) = cached_reservation(hub, &state_key, &request_fingerprint)? {
            return Ok(result);
        }
    }

    let canonical_args;
    let args = if args["task_id"].as_str().is_some_and(tasks::is_short_id) {
        canonical_args = {
            let mut canonical = args.clone();
            canonical["task_id"] = json!(resolve_linked_task(hub, bot, args)?);
            canonical
        };
        &canonical_args
    } else {
        args
    };

    let explicit_bot_mode = if let Some(raw) = args.get("bot_session_mode").filter(|v| !v.is_null()) {
        let mode_str = raw
            .as_str()
            .ok_or_else(|| bad("bot_session_mode must be 'child' or 'main'"))?;
        let parsed = delegation_roles::BotSessionMode::parse(mode_str)
            .ok_or_else(|| bad("bot_session_mode must be 'child' or 'main'"))?;
        Some(parsed)
    } else {
        None
    };

    if args.get("role_id").is_some() && args.get("bot_id").is_some() {
        return Err(bad("role_id cannot be combined with bot_id"));
    }

    if let Some(raw_bot_id) = args.get("bot_id") {
        let bot_id = raw_bot_id
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or_else(|| bad("invalid bot_id"))?;
        if ["agent", "model", "reasoning_effort", "fast", "model_config"]
            .iter()
            .any(|key| args.get(key).is_some())
        {
            return Err(bad(
                "bot_id cannot be combined with agent, model or model options",
            ));
        }
        let mut request = args.clone();
        request.sort_all_objects();
        let fingerprint = store::digest(&request.to_string());
        if let Some(result) = cached_create(hub, &state_key, &fingerprint)? {
            return Ok(result);
        }
        let saved = hub.ext.store.state(&state_key)?;
        return exec_bot_delegation(
            hub,
            bridge_ctx,
            caller,
            bot,
            args,
            policy_ceiling,
            title,
            task_text,
            &state_key,
            &fingerprint,
            None,
            None,
            bot_id,
            explicit_bot_mode.unwrap_or(delegation_roles::BotSessionMode::Child),
            saved.as_ref(),
            peer_assignment,
        )
        .await;
    }

    let role_request = if let Some(raw) = args.get("role_id") {
        let id = raw.as_str().filter(|id| valid_id(id)).ok_or_else(|| bad("invalid role_id"))?;
        if ["agent", "model", "reasoning_effort", "fast", "model_config"].iter().any(|key| args.get(key).is_some()) {
            return Err(bad("role_id cannot be combined with agent, model or model options"));
        }
        // The owner's route can change or disappear between a success and a retry.
        // Compare the caller's original request before resolving any mutable catalog.
        let mut request = args.clone();
        request.sort_all_objects();
        let fingerprint = store::digest(&request.to_string());
        if let Some(result) = cached_create(hub, &state_key, &fingerprint)? {
            return Ok(result);
        }
        Some((id, fingerprint))
    } else {
        if explicit_bot_mode.is_some() {
            return Err(bad("bot_session_mode requires bot_id or a bot delegation role_id"));
        }
        None
    };

    if let Some((id, fingerprint)) = &role_request {
        let saved = hub.ext.store.state(&state_key)?;
        let pinned = saved.as_ref().and_then(|record| record.get("route"));
        let resolved_role = if let Some(snapshot) = pinned {
            serde_json::from_value::<delegation_roles::Role>(snapshot.clone())
                .map_err(anyhow::Error::from)?
        } else {
            delegation_roles::enabled(hub, bot)
                .await?
                .into_iter()
                .find(|role| role.id == *id)
                .ok_or_else(|| bad("delegation role is disabled or no longer exists"))?
        };
        if resolved_role.effective_target_kind() == delegation_roles::TargetKind::Bot {
            let target_bot_id = resolved_role
                .bot_id
                .as_deref()
                .filter(|id| valid_id(id))
                .ok_or_else(|| {
                    bad("target partner is missing or unavailable (ERR_BOT_UNAVAILABLE)")
                })?
                .to_owned();
            let mode = explicit_bot_mode.unwrap_or_else(|| resolved_role.effective_bot_session_mode());
            return exec_bot_delegation(
                hub,
                bridge_ctx,
                caller,
                bot,
                args,
                policy_ceiling,
                title,
                task_text,
                &state_key,
                fingerprint,
                Some(id),
                Some(resolved_role),
                &target_bot_id,
                mode,
                saved.as_ref(),
                None,
            )
            .await;
        }
        if explicit_bot_mode.is_some() {
            return Err(bad("bot_session_mode is only valid for bot delegation targets"));
        }
    }
    let explicit_effort = if let Some(value) = args.get("reasoning_effort") {
        let effort = value.as_str().filter(|s| !s.trim().is_empty() && s.chars().count() <= 64
            && !s.chars().any(char::is_control)).ok_or_else(|| bad("invalid reasoning_effort"))?;
        if args["model"].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err(bad("reasoning_effort requires a model"));
        }
        Some(effort.trim())
    } else {
        None
    };
    if let Some(node) = args["node_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !hub.is_local_node(Some(s)))
    {
        if role_request.is_some() || explicit_effort.is_some() {
            return Err(bad("Cross-device node_id does not support role_id or reasoning_effort yet. In DSH, select a configured SSH Host with host to create a delegated session there."));
        }
        let text = |key: &str| args[key].as_str().map(str::trim).filter(|s| !s.is_empty());
        let backend = resolve_backend_key(hub, bridge_ctx, caller, bot, text("agent")).await?;
        let mut payload = json!({"backend_key":backend,"title":title,"prompt":task_text,"idempotency_key":idempotency_key});
        payload["permission_mode"] = json!(resolve_permission_mode(
            caller.permission_mode.as_deref(),
            bot.map(|bot| bot.permission_ceiling.as_str()),
            text("permission_mode"),
            policy_ceiling,
            None,
        )?);
        // A workspace name/id is resolved against the *target node's* registry
        // so a cross-device session always starts in an absolute remote cwd.
        let workspace = text("workspace").or_else(|| text("cwd"));
        let remote_cwd = match workspace {
            Some(name) if !std::path::Path::new(name).is_absolute() => {
                match crate::node_directory::list_node_workspaces(bridge_ctx, Some(hub), node).await {
                    Ok((_, value)) => super::super::orchestration_tools::resolve_remote_cwd(&value, name),
                    Err(e) => {
                        tracing::debug!(error = %e, legacy_fallback = "remote_workspace.unavailable", "workspace catalog unavailable on target node");
                        None
                    }
                }
            }
            other => other.map(str::to_owned),
        };
        if let Some(cwd) = remote_cwd {
            payload["cwd"] = json!(cwd);
        }
        if let Some(model) = text("model") {
            payload["model"] = json!(model);
        }
        let trace_id = args["trace_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(tasks::new_trace_id);
        // Only opt-in calls carry the trace on the wire: legacy remote create
        // responses stay byte-for-byte identical for old consumers.
        let traced = args["task_id"].as_str().is_some() || args["trace_id"].as_str().is_some();
        if traced {
            payload["trace_id"] = json!(trace_id);
        }
        // A fresh trace id is minted per attempt, so it must not participate in
        // the idempotency fingerprint (retries would otherwise 409).
        let mut fingerprint_payload = payload.clone();
        if let Some(obj) = fingerprint_payload.as_object_mut() {
            obj.remove("trace_id");
        }
        let fingerprint = store::digest(
            &json!({"node_id":node,"parameters":fingerprint_payload,"cwd":text("cwd"),"workspace":text("workspace")}).to_string(),
        );
        let task_id = resolve_linked_task(hub, bot, args)?;
        if let Some(result) = cached_create(hub, &state_key, &fingerprint)? {
            if result["task_id"].as_str() != task_id.as_deref() {
                return Err(Error(StatusCode::CONFLICT, "Idempotency key reused with a different task binding".into()));
            }
            return Ok(result);
        }
        let (node, created) =
            crate::node_directory::create_remote_session(bridge_ctx, Some(hub), node, payload)
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e))?;
        let child = created["runtime_session_id"]
            .as_str()
            .filter(|key| valid_id(key))
            .map(str::to_owned)
            .or_else(|| super::super::orchestration_tools::session_id_from_created(&created))
            .ok_or_else(|| Error(StatusCode::BAD_GATEWAY, "remote node did not return a session identity".into()))?;
        crate::messaging::session_tree::register_child_session(
            hub,
            crate::messaging::session_tree::Link {
                child: &child,
                child_id: created["id"].as_u64(),
                child_node_id: Some(&node.node_id),
                parent: &caller.session_id,
                parent_id: caller.runtime_id,
                kind: if task_id.is_some() { "subtask" } else { "helper" },
                title: text("title").unwrap_or_default(),
                agent: created["agent"].as_str().or_else(|| created["backend_key"].as_str()),
                model: created["model"].as_str(),
            },
            None,
        )?;
        let mut response = json!({"ok":true,"remote":true,"node_id":node.node_id,"transport":node.preferred_transport,"session":created});
        if traced {
            let bound_task = super::super::orchestration_tools::bind_remote_task(
                hub,
                task_id.as_deref(),
                args["runtime"].as_str().unwrap_or("gui"),
                &node.node_id,
                &node.preferred_transport,
                &response["session"],
                &trace_id,
            );
            response["trace_id"] = json!(trace_id);
            response["task_id"] = json!(bound_task);
            if bound_task.is_some() {
                response["session_node_id"] = json!(node.node_id);
            }
        }
        hub.ext.store.set_state(
            &state_key,
            &json!({"fingerprint":fingerprint,"status":"completed","result":response}),
        )?;
        return Ok(response);
    }

    let saved_role_route = if role_request.is_some() { hub.ext.store.state(&state_key)? } else { None };
    let saved_runtime = saved_role_route.as_ref().and_then(|saved| saved["runtime"].as_str());
    let requested_runtime = match saved_runtime.or_else(|| args["runtime"].as_str()).map(str::trim) {
        Some("tui" | "gui") => "gui",
        Some("dsh" | "view") => "dsh",
        Some("headless" | "local") => "local",
        Some("") | None => {
            if caller.runtime == "dsh" && bridge_ctx.runtimes.available("dsh") {
                "dsh"
            } else if bridge_ctx.runtimes.available("gui") {
                "gui"
            } else if bridge_ctx.runtimes.available("dsh") {
                "dsh"
            } else {
                "gui"
            }
        }
        Some(other) => return Err(bad(format!("unsupported runtime '{other}' (expected 'tui' or 'dsh')"))),
    };

    let cwd = resolve_target_cwd(hub, caller, bot, args)?;
    let cwd_str = cwd.to_string_lossy().into_owned();
    let worktree_options = worktree_option(&args["worktree"])?;
    let mut profile_id = None;
    let mut route_to_pin = None;
    let mut role_limits = None;
    let (mut backend_key, mut model, mut effort, fast, model_config) = if let Some((id, _)) = &role_request {
        // Persist the route before issuing a runtime request. A lost reply or
        // an interrupted assignment may need the same payload after an edit.
        let pinned = saved_role_route.as_ref().and_then(|record| record.get("route"));
        let role = if let Some(snapshot) = pinned {
            serde_json::from_value::<delegation_roles::Role>(snapshot.clone()).map_err(anyhow::Error::from)?
        } else {
            delegation_roles::enabled(hub, bot).await?.into_iter().find(|role| role.id == *id)
                .ok_or_else(|| bad("delegation role is disabled or no longer exists"))?
        };
        role_limits = Some(role.clone());
        let mut model = role.model.clone();
        let mut effort = role.reasoning_effort.clone();
        let key = if let Some(key) = saved_role_route.as_ref().and_then(|s| s["backend_key"].as_str()) {
            key.to_owned()
        } else if requested_runtime == "dsh" {
            format!("dsh:{}", role.profile_id)
        } else {
            let agents = crate::messaging::agent_authority::document(hub).await?;
            let key = agents::desktop_profile_key(&agents["value"], &role.profile_id)?;
            if model.is_none() {
                let selection = &agents["value"]["modelDefaults"][&role.profile_id];
                model = selection["model"].as_str()
                    .or_else(|| agents["value"]["desktop_backends"][&key]["default_model"].as_str())
                    .map(str::to_owned);
                effort = selection["reasoningEffort"].as_str().map(str::to_owned);
            }
            key
        };
        if pinned.is_none() {
            let mut snapshot = json!(role);
            if let Some(model) = &model { snapshot["model"] = json!(model); }
            if let Some(effort) = &effort { snapshot["reasoningEffort"] = json!(effort); }
            route_to_pin = Some(json!({"status":"pending","runtime":requested_runtime,"backend_key":key,"route":snapshot}));
        }
        profile_id = Some(role.profile_id);
        let (fast, model_config) = if requested_runtime == "dsh" {
            (role.fast, role.model_config)
        } else {
            (None, None)
        };
        (key, model, effort, fast, model_config)
    } else {
        let key = resolve_backend_key(hub, bridge_ctx, caller, bot, args["agent"].as_str()).await?;
        (key, args["model"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned),
            explicit_effort.map(str::to_owned), None, None)
    };
    if requested_runtime == "dsh" && (role_request.is_some() || explicit_effort.is_some()) {
        let runtime = &bridge_ctx.runtimes;
        if !runtime.available("dsh") {
            return Err(Error(StatusCode::SERVICE_UNAVAILABLE, "DSH runtime is not currently online".into()));
        }
        let capabilities = runtime.request("dsh", None, "backends", json!({}), &uuid::Uuid::new_v4().to_string())
            .await.map_err(|e| Error(StatusCode::BAD_GATEWAY, e.to_string()))?;
        if capabilities["capabilities"]["delegationSelection"] != true {
            return Err(bad("Update the DSH runtime on the target Host to use delegation roles or reasoning effort"));
        }
        if profile_id.is_none() {
            let agents = crate::messaging::agent_authority::document(hub).await?;
            let id = agents["value"]["profiles"].as_array().into_iter().flatten()
                .filter_map(|p| p["id"].as_str()).find(|id| agents["value"]["desktop_ids"][id] == backend_key)
                .ok_or_else(|| bad("The requested Agent has no matching DSH profile ID"))?;
            backend_key = format!("dsh:{id}");
            profile_id = Some(id.to_owned());
        }
    }
    let role_read_only = role_limits.as_ref().is_some_and(|role| role.read_only == Some(true));
    let permission_mode = resolve_permission_mode(
        caller.permission_mode.as_deref(),
        bot.map(|bot| bot.permission_ceiling.as_str()),
        args["permission_mode"].as_str(),
        policy_ceiling,
        role_limits.as_ref().map(|role| (
            role_read_only,
            role.permission_ceiling.as_deref(),
        )),
    )?;
    let lineage = read_delegation_lineage(hub, caller, bot, args)?;
    let (next_chain, next_depth, next_remaining) =
        check_delegation_guard(&lineage, bot, None, role_limits.as_ref())?;
    let starting: Vec<_> = hub.ext.store.states_with_prefix("session_create:")?.into_iter()
        .map(|(_, row)| row)
        .filter(|row| row["status"] == "starting" && row["boot"] == hub.boot
            && row["parent"] == caller.session_id)
        .collect();
    if let Some(role) = &role_limits {
        use crate::messaging::session_tree;
        let tree = hub.store.document(session_tree::DOCUMENT)?;
        let links = &tree["value"]["links"];
        let parent_keys = session_keys(hub, &caller.session_id);
        if role.max_depth.is_some_and(|max| parent_keys.iter().any(|key| session_tree::depth(links, key) >= usize::from(max))) {
            return Err(forbidden(format!("delegation role {} exceeds maxDepth (ERR_MAX_DEPTH_EXCEEDED)", role.id)));
        }
        if let Some(max) = role.max_children {
            let resume = saved_role_route.as_ref().and_then(|row| row["target_session_id"].as_str());
            let pending = starting.iter().filter(|row| row["role_id"] == role.id).count();
            if session_tree::active_role_children(hub, links, &parent_keys, &role.id, resume)? + pending >= usize::from(max) {
                return Err(Error(StatusCode::TOO_MANY_REQUESTS, format!("delegation role {} reached maxChildren ({max})", role.id)));
            }
        }
    }
    let task_id = resolve_linked_task(hub, bot, args)?;

    // Per-parent (or bot) concurrency cap. The queued envelope has exactly the
    // shape `kode_dispatch_task` writes, so the existing bot task board and
    // `scheduler::tick` retry it — no second scheduler is introduced.
    let (policy, admission) = crate::messaging::session_lifecycle::admission_with_starting(hub, &caller.session_id, starting.len());
    if admission == crate::messaging::session_lifecycle::Admission::Queue && (role_limits.is_some() || task_id.is_some()) {
        return Err(Error(StatusCode::TOO_MANY_REQUESTS, "parent session reached its child concurrency limit".into()));
    }
    if admission == crate::messaging::session_lifecycle::Admission::Queue {
        let trace_id = tasks::new_trace_id();
        let request = json!({
            "title": title,
            "task": task_text,
            "backend": backend_key,
            "workspace": cwd_str,
            "permission_mode": permission_mode,
            "idempotency_key": idempotency_key,
            "trace_id": trace_id,
        });
        let envelope = json!({
            "state": "queued",
            "reason": "session_lifecycle_max_children",
            "attempts": 1,
            "next_retry_at": crate::now_ms().saturating_add(60_000),
            "constraints": {},
            "request": request,
            "decision": {"reasons": ["父会话在线子会话已达并发上限"]},
            "trace_id": trace_id,
            "parent_session_id": caller.session_id,
            "max_children": policy.max_children,
        });
        let mut result = json!({
            "status": "queued",
            "reason": "session_lifecycle_max_children",
            "dispatch": envelope,
            "retry_via": "kode_dispatch_task",
            "max_children": policy.max_children,
        });
        if let Some(bot_owner) = bot {
            let record = super::super::tasks::upsert(hub, super::super::tasks::Input {
                bot: Some(bot_owner.id.clone()),
                title: Some(title.clone()),
                detail: Some(task_text.into()),
                status: Some("waiting".into()),
                reason: Some("父会话并发上限，等待现有调度队列".into()),
                payload: Some(json!({"dispatch": envelope, "trace_id": trace_id})),
                trace_id: Some(trace_id),
                ..Default::default()
            })?;
            result["task_id"] = json!(record.id);
        }
        return Ok(result);
    }

    let mut identity = json!({
        "title": title,
        "task": task_text,
        "cwd": cwd_str,
        "backend_key": backend_key,
        "model": model,
        "permission_mode": permission_mode,
        "runtime": requested_runtime,
        "task_id": task_id,
        "worktree": worktree_options,
    });
    let mut options = serde_json::Map::new();
    if let Some(effort) = &effort { options.insert("reasoning_effort".into(), json!(effort)); }
    if let Some(fast) = fast { options.insert("fast".into(), json!(fast)); }
    if let Some(config) = &model_config { options.insert("model_config".into(), json!(config)); }
    identity.as_object_mut().unwrap().extend(options.clone());
    // Compare retries by the caller's request before consulting the mutable
    // catalog, and fence the resolved runtime payload separately.
    let route_fingerprint = store::digest(&identity.to_string());
    let fingerprint = role_request.as_ref().map(|(_, fp)| fp).unwrap_or(&route_fingerprint);
    if let Some(result) = cached_create(hub, &state_key, fingerprint)? { return Ok(result); }
    if let Some(mut route) = route_to_pin {
        route["fingerprint"] = json!(fingerprint);
        route["route_fingerprint"] = json!(route_fingerprint);
        hub.ext.store.set_state(&state_key, &route)?;
    } else if let Some(saved) = &saved_role_route {
        if saved.get("route_fingerprint").is_some_and(|fp| fp != &route_fingerprint) {
            return Err(Error(StatusCode::CONFLICT, "Pinned delegation route changed".into()));
        }
    }
    let rid = format!("st.{}", &store::digest(&state_key)[..40]);
    let background = background_dsh && requested_runtime == "dsh";
    if requested_runtime == "dsh" && !bridge_ctx.runtimes.available("dsh") {
        return Err(Error(StatusCode::SERVICE_UNAVAILABLE, "DSH runtime is not currently online".into()));
    }
    let mut create_payload = json!({
        "backend_key": backend_key,
        "permission_mode": permission_mode,
        "title": title,
    });
    if role_limits.is_some() {
        create_payload["rolePermissionCeiling"] = json!(permission_mode);
        if role_read_only {
            create_payload["roleReadOnly"] = json!(true);
        }
    }
    if let Some(m) = &model {
        create_payload["model"] = json!(m);
    }

    if role_request.is_some() || effort.is_some() {
        create_payload["strict_selection"] = json!(true);
    }
    if let Some(bot) = bot {
        let allowed = crate::messaging::extensions::child_plugin_ids(hub, &bot.id)?;
        create_payload["bot_runtime"] = json!({
            "botId": bot.id,
            "child": true,
            "parent": caller.session_id,
            "allowedPluginIds": allowed,
        });
    }
    create_payload.as_object_mut().unwrap().extend(options);

    let started = std::time::Instant::now();
    // The worktree is created first (idempotently, keyed like the session)
    // so the session starts inside it; its owner is bound once it exists.
    let worktree = match &worktree_options {
        Some(options) => {
            let text = |name: &str| options[name].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let input = worktrees::CreateInput {
                repo_path: cwd_str.clone(),
                branch: text("branch"),
                base_ref: text("base_branch"),
                merge_policy: text("merge_policy"),
                owner_session_id: (requested_runtime == "dsh").then(|| format!("mobile-{}", store::digest(&rid))),
                task_id: task_id.clone(),
                purpose: text("purpose").or_else(|| Some(title.clone())),
                request_id: Some(format!("sc.{}", &store::digest(&state_key)[..40])),
                parent_path: match text("parent").as_deref() {
                    Some("none") => Some("none".into()),
                    _ => caller.cwd.as_deref().and_then(|cwd| worktrees::managed_parent(&hub, Path::new(cwd))),
                },
                source: Some("mcp".into()),
            };
            let owner = hub.clone();
            let created = tokio::task::spawn_blocking(move || worktrees::create(&owner, input))
                .await
                .map_err(anyhow::Error::from)?
                .map_err(|e| bad(format!("cannot create worktree: {e}")))?;
            Some(created)
        }
        None => None,
    };
    let worktree_ms = started.elapsed().as_millis() as u64;
    let cwd_str = worktree
        .as_ref()
        .and_then(|w| w["path"].as_str())
        .map(str::to_owned)
        .unwrap_or(cwd_str);
    create_payload["cwd"] = json!(cwd_str);
    let fingerprint = fingerprint.to_owned();
    let spawn_started = std::time::Instant::now();
    let result = if background {
        let session_id = format!("mobile-{}", store::digest(&rid));
        let mut response = json!({
            "created": true, "runtime": "dsh", "status": "starting",
            "target": {"node_id":hub.node_id(),"session_id":session_id},
            "session_uuid": session_id, "title":title,"cwd":cwd_str,
            "agent":backend_key,"permission_mode":permission_mode,"task_id":task_id,
            "delivery_status":"pending",
        });
        if let Some(id) = &role_limits {
            response["role_id"] = json!(id.id);
            if role_read_only { response["roleReadOnly"] = json!(true); }
        }
        if let Some(id) = &profile_id { response["profile_id"] = json!(id); }
        if let Some(m) = &model { response["model"] = json!(m); }
        if let Some(e) = &effort { response["reasoning_effort"] = json!(e); }
        for key in ["fast", "model_config"] {
            if let Some(value) = identity.get(key) {
                response[key] = value.clone();
            }
        }
        if let Some(w) = &worktree {
            response["worktree"] = json!({
                "path":w["path"],"branch":w["branch"],"base_branch":w["base_branch"],
                "merge_policy":w["worktree"]["merge_policy"],
            });
        }
        let persist_started = std::time::Instant::now();
        let mut starting = json!({
            "fingerprint":fingerprint,"request_fingerprint":request_fingerprint,"status":"starting","result":response,
            "boot":hub.boot,"parent":caller.session_id,"role_id":role_limits.as_ref().map(|role| &role.id),
        });
        preserve_pinned_route(&mut starting, hub.ext.store.state(&state_key)?.as_ref());
        if let Err(error) = hub.ext.store.set_state(&state_key, &starting) {
            rollback_worktree(hub, worktree.as_ref()).await;
            return Err(error.into());
        }
        tracing::info!(session_id, worktree_ms, persist_ms = persist_started.elapsed().as_millis() as u64, "delegated session reserved");
        Some(response)
    } else {
        None
    };

    let (hub, bridge_ctx, caller, bot) = (hub.clone(), bridge_ctx.clone(), caller.clone(), bot.cloned());
    let task_text = task_text.to_owned();
    let permission_mode = permission_mode.to_owned();
    let role_id = role_request.as_ref().map(|(id, _)| (*id).to_owned());
    let failure_worktree = worktree.clone();
    let failure_response = result.clone();
    let failure_owner = hub.clone();
    let failure_parent = caller.session_id.clone();
    let failure_key = state_key.clone();
    let failure_fingerprint = fingerprint.clone();
    let failure_request = request_fingerprint.clone();
    let failure_ctx = bridge_ctx.clone();
    let failure_rid = rid.clone();
    let expected_dsh_id = format!("mobile-{}", store::digest(&rid));
    let cleanup_id = Arc::new(parking_lot::Mutex::new(expected_dsh_id));
    let observed_id = cleanup_id.clone();
    let finish = async move {
        let hub = &hub;
        let bot = bot.as_ref();
        let (target_session_id, adopt_key, runtime_public_id, actual_runtime, dto) = if requested_runtime == "dsh" {
            if !bridge_ctx.runtimes.available("dsh") {
                return Err(Error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "DSH runtime is not currently online".into(),
                ));
            }
            let dto = bridge_ctx
                .runtimes
                .request("dsh", None, "create_session", create_payload, &rid)
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e.to_string()))?;
            if let Some(session_id) = dto["runtime_session_id"].as_str().filter(|id| valid_id(id)) {
                *observed_id.lock() = session_id.to_owned();
            }
            if profile_id.is_some() {
                model = dto["model"].as_str().map(str::to_owned);
                effort = dto["reasoning_effort"].as_str().map(str::to_owned);
            }
            if role_limits.as_ref().is_some_and(|role| role.read_only == Some(true) || role.permission_ceiling.is_some())
                && dto["rolePermissionCeiling"] != permission_mode
            {
                return Err(forbidden("target DSH runtime did not enforce the delegation role permission; update DSH"));
            }
            let dsh_sid = dto["runtime_session_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| Error(StatusCode::BAD_GATEWAY, "DSH did not return runtime_session_id".into()))?
                .to_owned();
            let pub_id = dto["id"].as_u64();
            await_dsh_registration(hub, &dsh_sid).await?;
            (dsh_sid.clone(), dsh_sid, pub_id, "dsh", dto)
        } else if requested_runtime != "local" && bridge_ctx.runtimes.available("gui") {
            let dto = bridge_ctx
                .runtimes
                .request("gui", None, "create_session", create_payload, &rid)
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e.to_string()))?;
            if profile_id.is_some() && model.is_none() {
                model = dto["model"].as_str().filter(|id| !id.is_empty()).map(str::to_owned);
            }
            let pub_id = dto["id"]
                .as_u64()
                .ok_or_else(|| Error(StatusCode::BAD_GATEWAY, "GUI runtime did not return session id".into()))?;
            let sid = format!("kode:runtime:gui:{pub_id}");
            hub.store.register(RegisterRequest {
                session_id: sid.clone(),
                title: title.clone(),
                runtime: "kode".into(),
                owner_token: hub.store.db_token(&sid)?,
            })?;
            hub.native.lock().insert(sid.clone(), pub_id);
            let adopt_id = dto["session_uuid"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| sid.clone());
            (sid, adopt_id, Some(pub_id), "gui", dto)
        } else {
            // Standalone headless kode-bridge fallback (no external GUI/DSH lease).
            let (status, dto) =
                crate::mobile_setup::execute(bridge_ctx.clone(), "create_session", create_payload).await;
            if status >= 400 {
                let msg = dto["detail"].as_str().or_else(|| dto["error"].as_str())
                    .unwrap_or("failed to create local session");
                return Err(Error(StatusCode::BAD_REQUEST, msg.to_owned()));
            }
            if profile_id.is_some() && model.is_none() {
                model = dto["model"].as_str().filter(|id| !id.is_empty()).map(str::to_owned);
            }
            let local_id = dto["id"]
                .as_u64()
                .ok_or_else(|| Error(StatusCode::INTERNAL_SERVER_ERROR, "missing local session id".into()))?;
            let uuid = dto["session_uuid"].as_str().filter(|s| !s.is_empty());
            let sid = uuid
                .map(|u| format!("kode:{backend_key}:{u}"))
                .filter(|s| valid_id(s))
                .unwrap_or_else(|| format!("kode:{}:{local_id}", hub.boot));
            hub.store.register(RegisterRequest {
                session_id: sid.clone(),
                title: title.clone(),
                runtime: "kode".into(),
                owner_token: hub.store.db_token(&sid)?,
            })?;
            hub.native.lock().insert(sid.clone(), local_id);
            let adopt_id = uuid.map(str::to_owned).unwrap_or_else(|| sid.clone());
            (sid, adopt_id, None, "gui", dto)
        };

        tracing::info!(session_id = target_session_id, spawn_ms = spawn_started.elapsed().as_millis() as u64, "delegated runtime ready");

        if role_limits.is_some() || !next_chain.is_empty() || next_remaining.is_some() {
            let mut metadata = json!({
                "roleReadOnly": role_read_only,
                "permissionCeiling": permission_mode,
                "delegationChain": next_chain,
                "delegationDepth": next_depth,
            });
            if let Some(role) = &role_limits {
                metadata["roleId"] = json!(role.id);
            }
            if let Some(rem) = next_remaining {
                metadata["remainingDepth"] = json!(rem);
                metadata["maxDepth"] = json!(next_depth.saturating_add(rem));
            } else if let Some(max) = role_limits.as_ref().and_then(|r| r.max_depth) {
                metadata["maxDepth"] = json!(usize::from(max));
            }
            for alias in [&target_session_id, &adopt_key] {
                hub.ext.store.set_state(&format!("role_session:{alias}"), &metadata)?;
            }
            if let Some(id) = runtime_public_id.or_else(|| dto["id"].as_u64()) {
                hub.ext.store.set_state(&format!("role_session:{id}"), &metadata)?;
            }
            if let Some(mut pending) = hub.ext.store.state(&state_key)? {
                pending["target_session_id"] = json!(target_session_id);
                hub.ext.store.set_state(&state_key, &pending)?;
            }
        }

        let canonical_child = crate::messaging::session_tree::register_child_session(
            hub,
            crate::messaging::session_tree::Link {
                child: dto["runtime_session_id"].as_str().filter(|key| valid_id(key)).unwrap_or(&adopt_key),
                child_id: runtime_public_id,
                child_node_id: None,
                parent: &caller.session_id,
                parent_id: caller.runtime_id,
                kind: if task_id.is_some() { "subtask" } else { "helper" },
                title: &title,
                agent: dto["agent"].as_str().filter(|s| !s.is_empty()).or_else(|| dto["backend_key"].as_str()).or(Some(backend_key.as_str())),
                model: dto["model"].as_str().filter(|s| !s.is_empty()).or(model.as_deref()),
            },
            bot.map(|owner| owner.id.as_str()),
        )?;

        if let Some(tid) = task_id.as_deref() {
            let _ = tasks::upsert(
                hub,
                tasks::Input {
                    id: Some(tid.to_owned()),
                    session: Some(tasks::SessionRef {
                        runtime: actual_runtime.to_owned(),
                        session_id: canonical_child,
                        node_id: None,
                        relation_registered: true,
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            )?;
        }

        let task_body = if let Some(short_id) = task_id.as_deref().map(tasks::short_id) {
            format!(
                "{task_text}\n\n——\n这是任务 {short_id} 的一部分。做完后用 kode_sessions_send 回复派你来的会话（in_reply_to 上面的消息），第一行写「状态：完成」「状态：需要决定」或「状态：受阻」，再写结论和需要的决定。"
            )
        } else {
            task_text.to_owned()
        };
        let task_body = match &worktree {
            Some(w) => format!(
                "{task_body}\n\nYou work in a dedicated git worktree on branch `{}` (base `{}`). Commit your work there; when done, merge it back into `{}` per the worktree's merge policy (`{}`) so the primary checkout can be synced and the worktree cleaned up.",
                w["branch"].as_str().unwrap_or_default(),
                w["base_branch"].as_str().unwrap_or_default(),
                w["base_branch"].as_str().unwrap_or_default(),
                w["worktree"]["merge_policy"].as_str().unwrap_or("sync_primary"),
            ) + " After finishing a stage, update its checkpoint with `kode_worktree_set` (comment/status).",
            None => task_body,
        };
        let assignment = format!(
            "Task assigned by `{}` on node `{}`.\nTitle: {}\nWorking directory: {}\n\n{}\n\nWhen you have questions, progress updates, or your final summary, report back with `kode_sessions_send` to `node_id=\"{}\"`, `session_id=\"{}\"`.",
            caller.session_id,
            hub.node_id(),
            title,
            cwd_str,
            task_body,
            hub.node_id(),
            caller.session_id,
        );
        let msg_key = format!("create-{}", &store::digest(&state_key)[..32]);
        let worktree_summary = match &worktree {
            Some(w) => {
                let path = PathBuf::from(w["path"].as_str().unwrap_or_default());
                let primary = PathBuf::from(w["repository"]["primary_path"].as_str().unwrap_or_default());
                let (owner, session) = (hub.clone(), target_session_id.clone());
                let _ = tokio::task::spawn_blocking(move || {
                    if let Err(e) = worktrees::bind_owner(&owner, &path, &session) {
                        tracing::warn!(error=%e, "worktree not bound to its session");
                    }
                    if let Err(e) = worktrees::link_workspace_parent(&owner, &primary, &path) {
                        tracing::debug!(error=%e, "worktree parent workspace not recorded");
                    }
                })
                .await;
                json!({
                    "path": w["path"],
                    "branch": w["branch"],
                    "base_branch": w["base_branch"],
                    "merge_policy": w["worktree"]["merge_policy"],
                })
            }
            None => Value::Null,
        };

        let dispatch_started = std::time::Instant::now();
        let message = if task_text.is_empty() {
            None
        } else {
            Some(hub.send_assignment(
                &caller.session_id,
                SendRequest {
                    relation: None,
                    source: Some(caller.session_id.clone()),
                    target: Address {
                        node_id: hub.node_id().to_owned(),
                        session_id: target_session_id.clone(),
                    },
                    content: assignment,
                    title: Some(title.clone()),
                    idempotency_key: msg_key,
                    in_reply_to: None,
                    interrupt: true,
                    ttl_seconds: 86_400,
                },
            )?)
        };

        tracing::info!(session_id = target_session_id, dispatch_ms = dispatch_started.elapsed().as_millis() as u64, "delegated assignment persisted");

        // A bot hears back from its helper when the helper's turn ends, whether or
        // not it remembers to reply.
        if bot.is_some() {
            if let Some(ref message) = message {
                super::super::relay::remember_helper(hub, &target_session_id, &caller.session_id, &message.id, &title, runtime_public_id);
            }
        }

        let mut response = json!({
            "created": true,
            "runtime": if actual_runtime == "gui" { "tui" } else { "dsh" },
            "target": {
                "node_id": hub.node_id(),
                "session_id": target_session_id,
            },
            "runtime_session_id": runtime_public_id,
            "session_uuid": adopt_key,
            "title": title,
            "cwd": cwd_str,
            "agent": backend_key,
            "permission_mode": permission_mode,
            "task_id": task_id,
            "message_id": message.as_ref().map(|m| m.id.as_str()),
            "delivery_status": message.as_ref().map(|m| json!(m.status)).unwrap_or_else(|| json!("idle")),
        });
        if let Some(id) = &role_id {
            response["role_id"] = json!(id);
            if role_read_only { response["roleReadOnly"] = json!(true); }
        }
        if let Some(id) = profile_id { response["profile_id"] = json!(id); }
        if let Some(model) = model { response["model"] = json!(model); }
        if let Some(effort) = effort { response["reasoning_effort"] = json!(effort); }
        for key in ["fast", "model_config"] {
            if let Some(value) = dto.get(key).or_else(|| identity.get(key)) {
                response[key] = value.clone();
            }
        }
        if !worktree_summary.is_null() {
            response["worktree"] = worktree_summary;
        }

        let mut completed = json!({
            "fingerprint": fingerprint,
            "status": "completed",
            "request_fingerprint": background.then_some(request_fingerprint),
            "result": response,
        });
        preserve_pinned_route(&mut completed, hub.ext.store.state(&state_key)?.as_ref());
        hub.ext.store.set_state(&state_key, &completed)?;

        Ok::<Value, Error>(response)
    };
    if let Some(result) = result {
        drop(guard);
        tokio::spawn(async move {
            if let Err(error) = finish.await {
                let record = json!({
                    "fingerprint":failure_fingerprint,"request_fingerprint":failure_request,
                    "result":failure_response,"parent":failure_parent,
                });
                let session_id = cleanup_id.lock().clone();
                let reason = settle_dsh_create_failure(&failure_owner, &failure_ctx, &failure_rid,
                    &session_id, failure_worktree.as_ref(), error.1).await;
                record_create_failure(&failure_owner, &failure_key, record, reason);
            }
        });
        Ok(result)
    } else {
        let result = finish.await;
        match result {
            Err(Error(status, reason)) if requested_runtime == "dsh" => {
                let session_id = cleanup_id.lock().clone();
                let reason = settle_dsh_create_failure(&failure_owner, &failure_ctx, &failure_rid,
                    &session_id, failure_worktree.as_ref(), reason).await;
                Err(Error(status, reason))
            }
            Err(error) => {
                rollback_worktree(&failure_owner, failure_worktree.as_ref()).await;
                Err(error)
            }
            Ok(value) => Ok(value),
        }
    }
}

fn preserve_pinned_route(record: &mut Value, previous: Option<&Value>) {
    let Some(previous) = previous else { return; };
    for key in ["route", "route_fingerprint", "runtime", "backend_key"] {
        if record.get(key).is_none() {
            if let Some(value) = previous.get(key) {
                record[key] = value.clone();
            }
        }
    }
}

fn record_create_failure(hub: &Hub, key: &str, mut record: Value, reason: String) {
    preserve_pinned_route(&mut record, hub.ext.store.state(key).ok().flatten().as_ref());
    record["status"] = json!("failed");
    let response = &mut record["result"];
    response["status"] = json!("failed");
    response["delivery_status"] = json!("failed");
    response["last_turn_error"] = json!(reason);
    if let Err(error) = hub.ext.store.set_state(key, &record) {
        tracing::warn!(%error, "could not persist delegated creation failure");
    }
    if let Some(parent) = record["parent"].as_str() {
        super::super::relay::notify_create_failure(hub, parent, key, &record["result"]);
    }
}

pub(in crate::messaging) async fn recover_starting_sessions(hub: &Arc<Hub>) {
    let rows = match hub.ext.store.states_with_prefix("session_create:") {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "could not recover delegated session reservations");
            return;
        }
    };
    for (key, row) in rows {
        if row["status"] != "starting" || row["boot"] == hub.boot {
            continue;
        }
        let worktree = row["result"].get("worktree").cloned();
        let mut reason = "Kode restarted during delegated session startup".to_owned();
        if let (Some(ctx), Some(session_id)) = (hub.ctx.upgrade(), row["result"]["session_uuid"].as_str()) {
            let rid = format!("st.{}", &store::digest(&key)[..40]);
            reason = settle_dsh_create_failure(hub, &ctx, &rid, session_id, worktree.as_ref(), reason).await;
        }
        record_create_failure(hub, &key, row, reason);
    }
}

const CLEANUP_UNCONFIRMED: &str = "dsh_create_cleanup_pending:";

pub(in crate::messaging) fn protected_startup_worktrees(hub: &Hub) -> anyhow::Result<std::collections::HashSet<String>> {
    let mut paths: std::collections::HashSet<_> = hub.ext.store.states_with_prefix(CLEANUP_UNCONFIRMED)?
        .into_iter().filter_map(|(_, path)| path.as_str().map(str::to_owned)).collect();
    paths.extend(hub.ext.store.states_with_prefix("session_create:")?.into_iter()
        .filter(|(_, row)| row["status"] == "starting")
        .filter_map(|(_, row)| row["result"]["worktree"]["path"].as_str().map(str::to_owned)));
    Ok(paths)
}

async fn settle_dsh_create_failure(
    hub: &Arc<Hub>, ctx: &crate::Ctx, rid: &str, session_id: &str, worktree: Option<&Value>, reason: String,
) -> String {
    let registry = &ctx.runtimes;
    let pending = format!("{CLEANUP_UNCONFIRMED}{rid}");
    if let Some(path) = worktree.and_then(|row| row["path"].as_str()) {
        if let Err(error) = hub.ext.store.set_state(&pending, &json!(path)) {
            tracing::warn!(%error, "could not persist delegated cleanup protection");
        }
    }
    let safe = matches!(registry.cancel_unclaimed_dsh_create(rid), Ok(true))
        || registry.request("dsh", Some(session_id), "delete", json!({}), &format!("{rid}.rollback")).await
            .is_ok_and(|receipt| receipt["accepted"] == true);
    if safe {
        if let Err(error) = hub.ext.store.delete_state(&pending) {
            tracing::warn!(%error, "could not clear delegated cleanup protection");
        }
        rollback_worktree(hub, worktree).await;
        reason
    } else {
        format!("{reason}。DSH 会话 {session_id} 的归档和关闭尚未确认，保留其工作目录。")
    }
}

fn cached_reservation(hub: &Hub, key: &str, fingerprint: &str) -> Result<Option<Value>> {
    let Some(saved) = hub.ext.store.state(key)?.filter(|row| row["request_fingerprint"].is_string()) else {
        return Ok(None);
    };
    if saved["request_fingerprint"] != fingerprint {
        return Err(Error(StatusCode::CONFLICT, "Idempotency key reused with different parameters".into()));
    }
    Ok(Some(saved["result"].clone()))
}

async fn rollback_worktree(hub: &Arc<Hub>, worktree: Option<&Value>) {
    let Some(path) = worktree.and_then(|w| w["path"].as_str()).map(str::to_owned) else { return };
    let owner = hub.clone();
    let result = tokio::task::spawn_blocking(move || worktrees::cleanup(&owner, worktrees::CleanupInput {
        worktree_path: Some(path),
        discard_ignored: true,
        ..Default::default()
    })).await;
    match result {
        Ok(Ok(report)) if report["removed"].as_array().is_some_and(|rows| !rows.is_empty()) => {}
        report => tracing::warn!(?report, "delegated worktree rollback incomplete"),
    }
}

pub(crate) struct HttpDelegationInput {
    pub caller_session_id: Option<String>,
    pub bot_id: Option<String>,
    pub bot_session_mode: Option<String>,
    pub role_id: Option<String>,
    pub title: Option<String>,
    pub prompt: Option<String>,
    pub cwd: Option<String>,
    pub permission_mode: Option<String>,
    pub runtime: Option<String>,
    pub headless: bool,
    pub idempotency_key: Option<String>,
    pub delegation_chain: Option<Vec<String>>,
    pub task_id: Option<String>,
    pub backend_key: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

pub(super) fn resolve_http_caller(
    hub: &Hub,
    bridge_ctx: &crate::Ctx,
    raw_caller_session_id: Option<&str>,
    fallback_cwd: Option<&str>,
) -> Result<CallerCtx> {
    if let Some(raw_sid) = raw_caller_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let resolved_sid = if raw_sid.bytes().all(|b| b.is_ascii_digit()) {
            let id = raw_sid
                .parse::<u64>()
                .map_err(|_| bad(format!("invalid caller_session_id '{raw_sid}'")))?;
            if let Some(principal) = super::super::relay::session_principal(hub, id) {
                principal
            } else if let Some(dto) = bridge_ctx.runtimes.snapshot(id) {
                let sid = dto["runtime_session_id"]
                    .as_str()
                    .filter(|s| valid_id(s))
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("kode:runtime:gui:{id}"));
                let registered = hub
                    .store
                    .sessions()?
                    .iter()
                    .any(|s| s.address.session_id == sid);
                if !registered {
                    hub.store.register(RegisterRequest {
                        session_id: sid.clone(),
                        title: dto["title"].as_str().unwrap_or("Session").to_owned(),
                        runtime: dto["runtime"].as_str().unwrap_or("kode").to_owned(),
                        owner_token: hub.store.db_token(&sid)?,
                    })?;
                }
                sid
            } else {
                return Err(bad(format!("unknown caller_session_id '{raw_sid}'")));
            }
        } else {
            if !valid_id(raw_sid) {
                return Err(bad(format!("invalid caller_session_id '{raw_sid}'")));
            }
            let sessions = hub.store.sessions()?;
            let aliases = session_keys(hub, raw_sid);
            if let Some(found) = sessions.iter().find(|s| {
                s.address.session_id == raw_sid
                    || aliases.iter().any(|alias| alias == &s.address.session_id)
            }) {
                found.address.session_id.clone()
            } else if let Some(id) = bridge_ctx
                .runtimes
                .resolve_any("dsh", raw_sid, &aliases)
                .or_else(|| bridge_ctx.runtimes.resolve_any("gui", raw_sid, &aliases))
            {
                let sid = raw_sid.to_owned();
                let title = bridge_ctx
                    .runtimes
                    .snapshot(id)
                    .and_then(|dto| dto["title"].as_str().map(str::to_owned))
                    .unwrap_or_else(|| sid.clone());
                hub.store.register(RegisterRequest {
                    session_id: sid.clone(),
                    title,
                    runtime: "kode".into(),
                    owner_token: hub.store.db_token(&sid)?,
                })?;
                sid
            } else {
                return Err(bad(format!("unknown caller_session_id '{raw_sid}'")));
            }
        };

        let mut caller = inspect_session(hub, bridge_ctx, resolved_sid);
        let mut clamp_keys = session_keys(hub, &caller.session_id);
        if let Some(id) = caller.runtime_id {
            clamp_keys.push(id.to_string());
            clamp_keys.push(format!("kode:runtime:gui:{id}"));
        }
        for key in &clamp_keys {
            if let Some(role) = hub.ext.store.state(&format!("role_session:{key}"))? {
                if let Some(ceiling) = role["permissionCeiling"].as_str() {
                    if caller
                        .permission_mode
                        .as_deref()
                        .is_none_or(|mode| permission_rank(mode) > permission_rank(ceiling))
                    {
                        caller.permission_mode = Some(ceiling.to_owned());
                    }
                }
            }
        }
        Ok(caller)
    } else {
        const OPERATOR_SESSION: &str = "kode:cli:operator";
        let sessions = hub.store.sessions()?;
        if !sessions
            .iter()
            .any(|s| s.address.session_id == OPERATOR_SESSION)
        {
            hub.store.register(RegisterRequest {
                session_id: OPERATOR_SESSION.into(),
                title: "Kode CLI".into(),
                runtime: "cli".into(),
                owner_token: hub.store.db_token(OPERATOR_SESSION)?,
            })?;
        }
        Ok(CallerCtx {
            session_id: OPERATOR_SESSION.into(),
            runtime: if bridge_ctx.runtimes.available("dsh") {
                "dsh".into()
            } else {
                "gui".into()
            },
            runtime_id: None,
            cwd: fallback_cwd.map(str::to_owned),
            backend_key: None,
            permission_mode: None,
        })
    }
}

/// Shared entrypoint for HTTP `/api/v1/sessions` when `bot_id` or `role_id` is supplied.
/// Enforces the exact same delegation guards, lineage, role scoping, permission ceilings,
/// idempotency, target-bot bootstrap locking, and message-queue delivery as MCP `kode_sessions_create`.
pub(crate) async fn create_delegated_session_from_http(
    hub: &Arc<Hub>,
    bridge_ctx: &Arc<crate::Ctx>,
    input: HttpDelegationInput,
) -> Result<Value> {
    if !integrations::settings(hub)?.messaging_enabled {
        return Err(forbidden("Session messaging is disabled in Kode settings"));
    }

    let caller = resolve_http_caller(
        hub,
        bridge_ctx,
        input.caller_session_id.as_deref(),
        input.cwd.as_deref(),
    )?;
    let caller_bot = owner_bot(hub, bridge_ctx, &caller)?;
    if !delegation_enabled(caller_bot.as_ref()) {
        return Err(forbidden("Session delegation is disabled for this bot"));
    }

    let role_id = input
        .role_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let bot_id = input
        .bot_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let default_title = if let Some(explicit) = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        explicit.to_owned()
    } else if let Some(bid) = bot_id {
        let candidate = bots::roster(hub)
            .ok()
            .and_then(|(_, roster)| {
                roster
                    .bots
                    .into_iter()
                    .find(|b| b.id == bid)
                    .map(|b| b.name)
            })
            .unwrap_or_else(|| "Partner-Task".into());
        if validate_session_title(&candidate, None).is_ok() {
            candidate
        } else {
            "Partner-Task".into()
        }
    } else if let Some(rid) = role_id {
        let candidate = delegation_roles::enabled(hub, caller_bot.as_ref())
            .await
            .ok()
            .and_then(|roles| roles.into_iter().find(|r| r.id == rid).map(|r| r.name))
            .unwrap_or_else(|| "Delegated-Task".into());
        if validate_session_title(&candidate, None).is_ok() {
            candidate
        } else {
            "Delegated-Task".into()
        }
    } else {
        "Delegated-Task".into()
    };

    let idempotency_key = match input
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(key) => key.to_owned(),
        None => format!("http-{}", uuid::Uuid::new_v4()),
    };

    let mut args = json!({
        "title": default_title,
        "task": input.prompt.unwrap_or_default(),
        "idempotency_key": idempotency_key,
    });
    if let Some(bid) = bot_id {
        args["bot_id"] = json!(bid);
    }
    if let Some(rid) = role_id {
        args["role_id"] = json!(rid);
    }
    if let Some(mode) = input
        .bot_session_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["bot_session_mode"] = json!(mode);
    }
    if let Some(cwd) = input
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["cwd"] = json!(cwd);
    }
    if let Some(perm) = input
        .permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["permission_mode"] = json!(perm);
    }
    if let Some(chain) = input.delegation_chain {
        args["delegation_chain"] = json!(chain);
    }
    if let Some(tid) = input
        .task_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["task_id"] = json!(tid);
    }
    if let Some(bk) = input
        .backend_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["agent"] = json!(bk);
    }
    if let Some(m) = input
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["model"] = json!(m);
    }
    if let Some(eff) = input
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args["reasoning_effort"] = json!(eff);
    }
    if input.headless {
        args["runtime"] = json!("headless");
    } else if let Some(rt) = input
        .runtime
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
    {
        args["runtime"] = json!(rt);
    }

    if args["permission_mode"]
        .as_str()
        .is_some_and(|mode| !mode.trim().is_empty() && normalize_permission_alias(mode) != "plan")
    {
        if let Some(id) = role_id {
            if delegation_roles::enabled(hub, caller_bot.as_ref())
                .await?
                .iter()
                .any(|role| role.id == id && role.read_only == Some(true))
            {
                return Err(forbidden(
                    "read-only delegation role requires permission_mode plan",
                ));
            }
        }
    }

    let mut policy_ceiling = None;
    let workspace = args["cwd"].as_str().unwrap_or_default();
    match super::super::orchestration_tools::gate(
        hub,
        caller_bot.as_ref(),
        "local",
        workspace,
        "kode_sessions_create",
        args["permission_mode"].as_str(),
        args.clone(),
    )? {
        super::super::orchestration_tools::GateOutcome::Ticket(ticket) => return Ok(ticket),
        super::super::orchestration_tools::GateOutcome::Allow {
            effective_permission: Some(eff),
        } => {
            policy_ceiling = Some(eff);
        }
        super::super::orchestration_tools::GateOutcome::Allow { .. } => {}
    }

    let mut response = exec_sessions_create_inner(
        hub,
        bridge_ctx,
        &caller,
        caller_bot.as_ref(),
        &args,
        policy_ceiling.as_deref(),
        true,
        None,
        false,
    )
    .await?;

    if response.get("id").is_none() {
        if let Some(pub_id) = response["runtime_session_id"].as_u64() {
            response["id"] = json!(pub_id);
        }
    }
    Ok(response)
}
