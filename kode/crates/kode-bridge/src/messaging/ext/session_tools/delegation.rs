use super::*;

/// First associated project that is a real git checkout. Workspaces are the
/// owner-approved association list, so this never widens a partner's access.
pub(super) fn authorized_git_workspace(bot: &bots::Bot) -> Option<PathBuf> {
    bot.authorized_workspaces()
        .map(PathBuf::from)
        .find(|path| {
            path.is_dir() && worktrees::repository_common_dir(path).is_ok()
        })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn exec_bot_delegation(
    hub: &Arc<Hub>,
    bridge_ctx: &Arc<crate::Ctx>,
    caller: &CallerCtx,
    caller_bot: Option<&bots::Bot>,
    args: &Value,
    policy_ceiling: Option<&str>,
    title: String,
    task_text: &str,
    state_key: &str,
    fingerprint: &str,
    role_id: Option<&str>,
    role_limits: Option<delegation_roles::Role>,
    target_bot_id: &str,
    bot_session_mode: delegation_roles::BotSessionMode,
    saved_route: Option<&Value>,
    peer_assignment: Option<&crate::messaging::Message>,
) -> Result<Value> {
    if let Some(node) = args["node_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !hub.is_local_node(Some(s)))
    {
        return Err(bad(format!(
            "Cross-device node_id '{node}' does not support partner (bot) delegation yet"
        )));
    }

    // Serialize concurrent main-mode lookups/bootstraps per target bot (Level 2 lock after CALLER_LOCKS).
    let _target_bot_guard = if bot_session_mode == delegation_roles::BotSessionMode::Main {
        let target_digest = store::digest(target_bot_id);
        let target_bucket = u8::from_str_radix(&target_digest[..2], 16).expect("hex digest")
            as usize
            % TARGET_BOT_LOCKS.len();
        Some(TARGET_BOT_LOCKS[target_bucket].lock().await)
    } else {
        None
    };

    let (_, roster) = bots::roster(hub)?;
    let target_bot = roster
        .bots
        .iter()
        .find(|candidate| candidate.id == target_bot_id)
        .cloned()
        .ok_or_else(|| {
            bad(format!(
                "target partner '{target_bot_id}' is deleted or unavailable (ERR_BOT_UNAVAILABLE)"
            ))
        })?;

    let lineage = if let Some(message) = peer_assignment {
        DelegationLineage {
            chain: message.delegation_chain.clone(),
            depth: usize::from(message.hop_count.saturating_sub(1)).max(message.delegation_chain.len().saturating_sub(1)),
            remaining_depth: None,
        }
    } else {
        read_delegation_lineage(hub, caller, caller_bot, args)?
    };
    let (next_chain, next_depth, next_remaining) = check_delegation_guard(
        &lineage,
        caller_bot,
        Some(&target_bot.id),
        role_limits.as_ref(),
    )?;

    // maxChildren only applies to child sessions; main mode reuses/queues into the partner's main session.
    if bot_session_mode == delegation_roles::BotSessionMode::Child {
        if let Some(role) = &role_limits {
            use crate::messaging::session_tree;
            if let Some(max) = role.max_children {
                let tree = hub.store.document(session_tree::DOCUMENT)?;
                let links = &tree["value"]["links"];
                let parent_keys = session_keys(hub, &caller.session_id);
                let resume = saved_route.and_then(|row| row["target_session_id"].as_str());
                if session_tree::active_role_children(hub, links, &parent_keys, &role.id, resume)?
                    >= usize::from(max)
                {
                    return Err(Error(
                        StatusCode::TOO_MANY_REQUESTS,
                        format!("delegation role {} reached maxChildren ({max})", role.id),
                    ));
                }
            }
        }
    }

    let task_id = resolve_linked_task(hub, caller_bot, args)?;

    let combined_bot_ceiling = match (
        caller_bot.map(|b| b.permission_ceiling.as_str()),
        Some(target_bot.permission_ceiling.as_str()),
    ) {
        (Some(a), Some(b)) => Some(if permission_rank(a) <= permission_rank(b) { a } else { b }),
        (a, b) => a.or(b),
    };
    let role_read_only = role_limits
        .as_ref()
        .is_some_and(|role| role.read_only == Some(true));
    let pa_dispatch = policy_ceiling.is_some() && (is_pa(bridge_ctx, caller) || peer_assignment.is_some());
    let default_mode = caller.permission_mode.as_deref()
        .or_else(|| pa_dispatch.then_some(target_bot.permission_ceiling.as_str()));
    let permission_mode = resolve_permission_mode(
        default_mode,
        combined_bot_ceiling,
        args["permission_mode"].as_str(),
        policy_ceiling,
        role_limits
            .as_ref()
            .map(|role| (role_read_only, role.permission_ceiling.as_deref())),
    )?;

    let mut imposed_bounds: Vec<&str> =
        vec![normalize_permission_alias(&target_bot.permission_ceiling)];
    if let Some(cb) = caller_bot {
        imposed_bounds.push(normalize_permission_alias(&cb.permission_ceiling));
    }
    if let Some(cm) = caller
        .permission_mode
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        imposed_bounds.push(normalize_permission_alias(cm));
    }
    if let Some(pm) = args["permission_mode"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        imposed_bounds.push(normalize_permission_alias(pm));
    }
    if let Some(pc) = policy_ceiling.filter(|s| !s.trim().is_empty()) {
        imposed_bounds.push(normalize_permission_alias(pc));
    }
    if role_read_only {
        imposed_bounds.push("plan");
    }
    if let Some(rc) = role_limits
        .as_ref()
        .and_then(|r| r.permission_ceiling.as_deref())
    {
        imposed_bounds.push(normalize_permission_alias(rc));
    }
    let required_main_ceiling = imposed_bounds
        .into_iter()
        .min_by_key(|m| permission_rank(m))
        .unwrap_or("plan");

    let saved_runtime = saved_route.and_then(|saved| saved["runtime"].as_str());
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
        Some(other) => {
            return Err(bad(format!(
                "unsupported runtime '{other}' (expected 'tui' or 'dsh')"
            )))
        }
    };

    let task_body_base = if let Some(short_id) = task_id.as_deref().map(tasks::short_id) {
        format!(
            "{task_text}\n\n——\n这是任务 {short_id} 的一部分。做完后用 kode_sessions_send 回复派你来的会话（in_reply_to 上面的消息），第一行写「状态：完成」「状态：需要决定」或「状态：受阻」，再写结论和需要的决定。"
        )
    } else {
        task_text.to_owned()
    };
    let chain_line = if next_chain.is_empty() {
        String::new()
    } else {
        format!("Delegation chain: {}\n", next_chain.join(" -> "))
    };
    let msg_key = format!("create-{}", &store::digest(state_key)[..32]);

    // Mode 1: Deliver directly to the partner's main session (queued, non-interrupting).
    if bot_session_mode == delegation_roles::BotSessionMode::Main {
        if let Some((main_sid, main_rt)) =
            resolve_main_session_principal(hub, bridge_ctx, &target_bot)?
        {
            let actual_main_mode =
                existing_main_permission_mode(hub, bridge_ctx, &target_bot, &main_sid);
            if permission_rank(&actual_main_mode) > permission_rank(required_main_ceiling) {
                if role_read_only {
                    return Err(forbidden(format!(
                        "cannot deliver read-only delegation role to existing partner main session running with higher permission '{actual_main_mode}' (requires 'plan'); use bot_session_mode='child' instead"
                    )));
                }
                return Err(forbidden(format!(
                    "cannot deliver to existing partner main session running with higher permission '{actual_main_mode}' exceeding required ceiling '{required_main_ceiling}'; use bot_session_mode='child' instead"
                )));
            }
            if task_text.is_empty() {
                return Err(bad(
                    "prompt/task is required when delivering to an existing partner main session",
                ));
            }
            let assignment = format!(
                "Task assigned by `{}` on node `{}`.\nTitle: {}\nPartner: {} ({})\n{}\n{}\n\nWhen you have questions, progress updates, or your final summary, report back with `kode_sessions_send` to `node_id=\"{}\"`, `session_id=\"{}\"`.",
                caller.session_id,
                hub.node_id(),
                title,
                target_bot.name,
                target_bot.id,
                chain_line,
                task_body_base,
                hub.node_id(),
                caller.session_id,
            );
            let message = hub.send(
                &caller.session_id,
                SendRequest {
                    relation: None,
                    source: Some(caller.session_id.clone()),
                    target: Address {
                        node_id: hub.node_id().to_owned(),
                        session_id: main_sid.clone(),
                    },
                    content: assignment,
                    title: Some(title.clone()),
                    idempotency_key: msg_key,
                    in_reply_to: None,
                    interrupt: false,
                    ttl_seconds: 86_400,
                },
            )?;
            let mut main_aliases = session_keys(hub, &main_sid);
            if !main_aliases.iter().any(|k| k == &main_sid) {
                main_aliases.push(main_sid.clone());
            }
            if let Some(main) = target_bot.main_session.as_ref() {
                if !main_aliases.iter().any(|k| k == &main.session_id) {
                    main_aliases.push(main.session_id.clone());
                }
            }
            record_main_delegation_lineage(
                hub,
                &main_aliases,
                &message.id,
                &caller.session_id,
                &next_chain,
                next_depth,
                next_remaining,
            )?;
            let mut response = json!({
                "created": false,
                "delivered_to_main": true,
                "runtime": main_rt,
                "target": {
                    "node_id": hub.node_id(),
                    "session_id": main_sid,
                },
                "title": title,
                "agent": target_bot.backend_key,
                "permission_mode": actual_main_mode,
                "task_id": task_id,
                "message_id": message.id,
                "delivery_status": message.status,
                "target_kind": "bot",
                "bot_id": target_bot.id,
                "bot_name": target_bot.name,
                "bot_session_mode": "main",
                "delegation_chain": next_chain,
            });
            if let Some(model) = &target_bot.model {
                response["model"] = json!(model);
            }
            if let Some(id) = role_id {
                response["role_id"] = json!(id);
                if role_read_only {
                    response["roleReadOnly"] = json!(true);
                }
            }
            hub.ext.store.set_state(
                state_key,
                &json!({
                    "fingerprint": fingerprint,
                    "status": "completed",
                    "result": response,
                }),
            )?;
            return Ok(response);
        }
        // If target_bot has no registered main session yet, bootstrap one below.
    }

    // A partner's own home is deliberately not a git repository. A worktree
    // delegation without an explicit project must anchor to one of the
    // partner's authorized git workspaces instead, or the checkout creation fails
    // with "fatal: not a git repository" and the dispatch returns 400.
    let worktree_options = worktree_option(&args["worktree"])?;
    let explicit_cwd = args["workspace"]
        .as_str()
        .or_else(|| args["cwd"].as_str())
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let cwd = if explicit_cwd {
        resolve_target_cwd(hub, caller, Some(&target_bot), args)?
    } else {
        let home = target_bot
            .ensure_workspace(&roster.root())
            .map_err(|e| bad(format!("cannot prepare partner workspace: {e}")))?;
        if worktree_options.is_some()
            && worktrees::repository_common_dir(&home).is_err()
        {
            authorized_git_workspace(&target_bot).unwrap_or(home)
        } else {
            home
        }
    };
    let _ = bot_prompt::repair_bot_skill_links(&target_bot.home(&roster.root()), &target_bot.skills);
    let cwd_str = cwd.to_string_lossy().into_owned();
    let worktree = match &worktree_options {
        Some(options) => {
            let text = |name: &str| {
                options[name]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            };
            let input = worktrees::CreateInput {
                repo_path: cwd_str.clone(),
                branch: text("branch"),
                base_ref: text("base_branch"),
                merge_policy: text("merge_policy"),
                owner_session_id: None,
                task_id: task_id.clone(),
                purpose: text("purpose").or_else(|| Some(title.clone())),
                request_id: Some(format!("sc.{}", &store::digest(state_key)[..40])),
                parent_path: match text("parent").as_deref() {
                    Some("none") => Some("none".into()),
                    _ => caller
                        .cwd
                        .as_deref()
                        .and_then(|cwd| worktrees::managed_parent(hub, Path::new(cwd))),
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
    let cwd_str = worktree
        .as_ref()
        .and_then(|w| w["path"].as_str())
        .map(str::to_owned)
        .unwrap_or(cwd_str);

    let backend_key = if requested_runtime == "dsh" {
        let agents_doc = crate::messaging::agent_authority::document(hub)
            .await
            .ok()
            .map(|doc| doc["value"].clone())
            .unwrap_or(Value::Null);
        agents_doc["profiles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["id"].as_str())
            .find(|id| {
                *id == target_bot.backend_key
                    || agents_doc["desktop_ids"][id] == target_bot.backend_key
            })
            .map(|id| format!("dsh:{id}"))
            .unwrap_or_else(|| target_bot.backend_key.clone())
    } else {
        resolve_backend_key(
            hub,
            bridge_ctx,
            caller,
            Some(&target_bot),
            Some(&target_bot.backend_key),
        )
        .await?
    };
    let mut model = target_bot.model.clone();
    let persona = bot_prompt::effective_prompt(hub, &target_bot);
    let is_main_bootstrap = bot_session_mode == delegation_roles::BotSessionMode::Main;
    let mut create_payload = json!({
        "backend_key": backend_key,
        "cwd": cwd_str,
        "permission_mode": permission_mode,
        "title": if is_main_bootstrap { target_bot.name.clone() } else { title.clone() },
        "system_prompt": persona,
        "bot_runtime": {
            "botId": target_bot.id,
            "child": !is_main_bootstrap,
        },
    });
    if let Some(effort) = &target_bot.reasoning_effort {
        create_payload["reasoning_effort"] = json!(effort);
    }
    if !is_main_bootstrap {
        create_payload["bot_runtime"]["parent"] = json!(caller.session_id);
        create_payload["bot_runtime"]["allowedPluginIds"] =
            json!(crate::messaging::extensions::child_plugin_ids(hub, &target_bot.id)?);
    }
    if role_limits.is_some() {
        create_payload["rolePermissionCeiling"] = json!(permission_mode);
        if role_read_only {
            create_payload["roleReadOnly"] = json!(true);
        }
    }
    if let Some(m) = &model {
        create_payload["model"] = json!(m);
    }

    let rid = format!("st.{}", &store::digest(state_key)[..40]);
    let (target_session_id, adopt_key, runtime_public_id, actual_runtime, dto) =
        if requested_runtime == "dsh" {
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
            if model.is_none() {
                model = dto["model"].as_str().map(str::to_owned);
            }
            let dsh_sid = dto["runtime_session_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    Error(
                        StatusCode::BAD_GATEWAY,
                        "DSH did not return runtime_session_id".into(),
                    )
                })?
                .to_owned();
            let pub_id = dto["id"].as_u64();
            await_dsh_registration(hub, &dsh_sid).await?;
            (dsh_sid.clone(), dsh_sid, pub_id, "dsh", dto)
        } else if requested_runtime != "local" && bridge_ctx.runtimes.available("gui") {
            let kind = if is_main_bootstrap {
                crate::mobile_setup::PARTNER_CREATE_SESSION
            } else {
                "create_session"
            };
            let dto = bridge_ctx
                .runtimes
                .request("gui", None, kind, create_payload, &rid)
                .await
                .map_err(|e| Error(StatusCode::BAD_GATEWAY, e.to_string()))?;
            if model.is_none() {
                model = dto["model"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned);
            }
            let pub_id = dto["id"].as_u64().ok_or_else(|| {
                Error(
                    StatusCode::BAD_GATEWAY,
                    "GUI runtime did not return session id".into(),
                )
            })?;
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
            let (status, dto) =
                crate::mobile_setup::execute_partner_create(bridge_ctx.clone(), create_payload).await;
            if status >= 400 {
                let msg = dto["detail"]
                    .as_str()
                    .or_else(|| dto["error"].as_str())
                    .unwrap_or("failed to create local session");
                return Err(Error(StatusCode::BAD_REQUEST, msg.to_owned()));
            }
            if model.is_none() {
                model = dto["model"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned);
            }
            let local_id = dto["id"].as_u64().ok_or_else(|| {
                Error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "missing local session id".into(),
                )
            })?;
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

    if is_main_bootstrap {
        bots::change(
            hub,
            bots::Change::SetMainSession {
                id: target_bot.id.clone(),
                session: Some(bots::MainSession {
                    runtime: actual_runtime.to_owned(),
                    session_id: adopt_key.clone(),
                }),
            },
        )
        .map_err(|e| {
            Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!(
                    "failed to persist partner main session for '{}': {e}",
                    target_bot.id
                ),
            )
        })?;
        // Persist permission ceiling if bootstrapped under a stricter ceiling/readOnly role
        // so subsequent main-mode deliveries accurately observe this session's ceiling.
        if role_limits.is_some()
            || permission_rank(&permission_mode)
                < permission_rank(&target_bot.permission_ceiling)
        {
            let mut main_meta = json!({
                "roleReadOnly": role_read_only,
                "permissionCeiling": permission_mode,
                "targetKind": "bot",
                "targetBotId": target_bot.id,
                "botSessionMode": "main",
            });
            if let Some(id) = role_id {
                main_meta["roleId"] = json!(id);
            }
            for alias in [&target_session_id, &adopt_key] {
                hub.ext
                    .store
                    .set_state(&format!("role_session:{alias}"), &main_meta)?;
            }
            if let Some(id) = runtime_public_id.or_else(|| dto["id"].as_u64()) {
                hub.ext
                    .store
                    .set_state(&format!("role_session:{id}"), &main_meta)?;
            }
        }
    } else {
        // Persist delegation metadata (chain, depth, permission ceiling) on the child session.
        let mut metadata = json!({
            "roleReadOnly": role_read_only,
            "permissionCeiling": permission_mode,
            "targetKind": "bot",
            "targetBotId": target_bot.id,
            "botSessionMode": "child",
            "delegationChain": next_chain,
            "delegationDepth": next_depth,
        });
        if let Some(id) = role_id {
            metadata["roleId"] = json!(id);
        }
        if let Some(rem) = next_remaining {
            metadata["remainingDepth"] = json!(rem);
            metadata["maxDepth"] = json!(next_depth.saturating_add(rem));
        } else if let Some(max) = role_limits.as_ref().and_then(|r| r.max_depth) {
            metadata["maxDepth"] = json!(usize::from(max));
        }
        for alias in [&target_session_id, &adopt_key] {
            hub.ext
                .store
                .set_state(&format!("role_session:{alias}"), &metadata)?;
        }
        if let Some(id) = runtime_public_id.or_else(|| dto["id"].as_u64()) {
            hub.ext
                .store
                .set_state(&format!("role_session:{id}"), &metadata)?;
        }
    }

    let canonical_child = if !is_main_bootstrap {
        crate::messaging::session_tree::register_child_session(
            hub,
            crate::messaging::session_tree::Link {
                child: dto["runtime_session_id"]
                    .as_str()
                    .filter(|key| valid_id(key))
                    .unwrap_or(&adopt_key),
                child_id: runtime_public_id,
                child_node_id: None,
                parent: &caller.session_id,
                parent_id: caller.runtime_id,
                kind: if task_id.is_some() { "subtask" } else { "helper" },
                title: &title,
                agent: dto["agent"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| dto["backend_key"].as_str())
                    .or(Some(backend_key.as_str())),
                model: dto["model"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or(model.as_deref()),
            },
            Some(target_bot.id.as_str()),
        )?
    } else {
        adopt_key.clone()
    };

    if let Some(tid) = task_id.as_deref() {
        let _ = tasks::upsert(
            hub,
            tasks::Input {
                id: Some(tid.to_owned()),
                session: Some(tasks::SessionRef {
                    runtime: actual_runtime.to_owned(),
                    session_id: canonical_child,
                    node_id: None,
                    relation_registered: !is_main_bootstrap,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )?;
    }

    let task_body = match &worktree {
        Some(w) => {
            format!(
                "{task_body_base}\n\nYou work in a dedicated git worktree on branch `{}` (base `{}`). Commit your work there; when done, merge it back into `{}` per the worktree's merge policy (`{}`) so the primary checkout can be synced and the worktree cleaned up.",
                w["branch"].as_str().unwrap_or_default(),
                w["base_branch"].as_str().unwrap_or_default(),
                w["base_branch"].as_str().unwrap_or_default(),
                w["worktree"]["merge_policy"]
                    .as_str()
                    .unwrap_or("sync_primary"),
            ) + " After finishing a stage, update its checkpoint with `kode_worktree_set` (comment/status)."
        }
        None => task_body_base,
    };
    let (report_node, report_session) = peer_assignment
        .map(|message| (message.source.node_id.as_str(), message.source.session_id.as_str()))
        .unwrap_or_else(|| (hub.node_id(), caller.session_id.as_str()));
    let core_assignment = format!(
        "Task assigned by `{}` on node `{}`.\nTitle: {}\nWorking directory: {}\nPartner: {} ({})\n{}\n{}\n\nWhen you have questions, progress updates, or your final summary, report back with `kode_sessions_send` to `node_id=\"{}\"`, `session_id=\"{}\"`.",
        report_session,
        report_node,
        title,
        cwd_str,
        target_bot.name,
        target_bot.id,
        chain_line,
        task_body,
        report_node,
        report_session,
    );
    let core_assignment = if let Some(request) = peer_assignment {
        format!("{core_assignment} Reply with in_reply_to=\"{}\".", request.id)
    } else {
        core_assignment
    };
    let assignment = if (pa_dispatch && is_main_bootstrap) || dto["system_prompt"] == "applied" || persona.trim().is_empty() {
        core_assignment
    } else {
        format!("{core_assignment}\n\n{persona}")
    };

    let message = if task_text.is_empty() {
        None
    } else {
        let send_req = SendRequest {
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
            interrupt: !is_main_bootstrap,
            ttl_seconds: 86_400,
        };
        Some(if is_main_bootstrap {
            hub.send(&caller.session_id, send_req)?
        } else {
            hub.send_assignment(&caller.session_id, send_req)?
        })
    };

    if is_main_bootstrap {
        let mut main_aliases = session_keys(hub, &target_session_id);
        for extra in [&target_session_id, &adopt_key] {
            if !main_aliases.iter().any(|k| k == extra) {
                main_aliases.push(extra.clone());
            }
        }
        if let Some(id) = runtime_public_id.or_else(|| dto["id"].as_u64()) {
            main_aliases.push(id.to_string());
            main_aliases.push(format!("kode:runtime:gui:{id}"));
        }
        let edge_id = message
            .as_ref()
            .map(|m| m.id.clone())
            .unwrap_or_else(|| format!("bootstrap-{}", &store::digest(state_key)[..24]));
        record_main_delegation_lineage(
            hub,
            &main_aliases,
            &edge_id,
            &caller.session_id,
            &next_chain,
            next_depth,
            next_remaining,
        )?;
    }

    if !is_main_bootstrap && caller_bot.is_some() {
        if let Some(ref message) = message {
            super::super::relay::remember_helper(
                hub,
                &target_session_id,
                &caller.session_id,
                &message.id,
                &title,
                runtime_public_id,
            );
        }
    }

    let worktree_summary = match &worktree {
        Some(w) => {
            let path = PathBuf::from(w["path"].as_str().unwrap_or_default());
            let primary =
                PathBuf::from(w["repository"]["primary_path"].as_str().unwrap_or_default());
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
        "target_kind": "bot",
        "bot_id": target_bot.id,
        "bot_name": target_bot.name,
        "bot_session_mode": bot_session_mode.as_str(),
        "delegation_chain": next_chain,
    });
    if is_main_bootstrap {
        response["delivered_to_main"] = json!(true);
    }
    if let Some(id) = role_id {
        response["role_id"] = json!(id);
        if role_read_only {
            response["roleReadOnly"] = json!(true);
        }
    }
    if let Some(m) = model {
        response["model"] = json!(m);
    }
    if !worktree_summary.is_null() {
        response["worktree"] = worktree_summary;
    }

    hub.ext.store.set_state(
        state_key,
        &json!({
            "fingerprint": fingerprint,
            "status": "completed",
            "result": response,
        }),
    )?;

    Ok(response)
}

/// Location keys are forwarded verbatim so `exec_bot_delegation` can resolve
/// them (workspace id, absolute path or cwd) on the node that owns the partner.
pub(super) fn pa_child_args(
    key: &str,
    bot_id: &str,
    name: &str,
    content: &str,
    chain: &[String],
    worktree: &Value,
    location: Option<&Value>,
) -> Value {
    let mut args = json!({
        "idempotency_key": key, "bot_id": bot_id, "bot_session_mode": "child",
        "delegation_chain": chain, "title": pa_child_title(content, name), "task": content,
        "worktree": worktree,
    });
    if let Some(location) = location {
        for name in ["workspace", "cwd"] {
            if let Some(value) = location.get(name).filter(|value| value.is_string()) {
                args[name] = value.clone();
            }
        }
    }
    args
}

pub(super) fn pa_child_title(content: &str, partner: &str) -> String {
    let partner: String = partner.chars().filter(|ch| !ch.is_control()).take(24).collect();
    let budget = kode_protocol::MAX_TITLE_CHARS - partner.chars().count() - 3;
    let short_title: String = content.lines().find(|line| !line.trim().is_empty())
        .unwrap_or("任务").trim().chars().filter(|ch| !ch.is_control()).take(budget).collect();
    format!("{short_title} · {partner}")
}

pub(super) fn check_pa_workspace(
    hub: &Hub, caller: &CallerCtx, args: &Value,
    target: &kode_relay_protocol::PaPartnerSummary, board: &Value,
) -> Result<Option<Value>> {
    let cwd = if let Some(workspace) = args["workspace"].as_str() {
        if Path::new(workspace).is_absolute() {
            PathBuf::from(workspace)
        } else {
            resolve_target_cwd(hub, caller, None, args)?
        }
    } else if let Some(cwd) = args["cwd"].as_str() {
        PathBuf::from(cwd)
    } else {
        return Ok(None);
    };
    super::super::pa_dispatch::workspace_approval(hub, args, target, board, &cwd.to_string_lossy())
}

pub(super) fn format_main_assignment(content: &str, args: &Value, board: &Value) -> String {
    format!("{content}\n\n任务板任务：{}。请在执行时更新这张任务卡。\n工作目录和执行要求：{}",
        board["short_id"].as_str().unwrap_or_default(),
        json!({"cwd":args["cwd"], "workspace":args["workspace"], "worktree":args["worktree"]}))
}

pub(super) fn set_main_contact_runtime(
    hub: &Hub, ctx: &crate::Ctx, contact: &mut kode_relay_protocol::PaPartnerContact,
    session: &str, local: bool, online: bool,
) {
    contact.status = if !online { "queued_offline" } else if contact.mode == "task" { "in_progress" } else { "contacting" }.into();
    if local {
        let caller = inspect_session(hub, ctx, session.to_owned());
        contact.target_session_id = caller.runtime_id.map(|id| id.to_string());
        contact.target_session_uuid = caller.runtime_id.and_then(|id| ctx.runtimes.snapshot(id))
            .and_then(|dto| dto["session_uuid"].as_str().map(str::to_owned));
    }
}

pub(super) fn main_session_binding(
    hub: &Hub, ctx: &crate::Ctx, sent: &crate::messaging::Message,
    contact: &kode_relay_protocol::PaPartnerContact,
) -> Value {
    let id = contact.target_session_id.as_deref().and_then(|id| id.parse::<u64>().ok());
    let dto = id.and_then(|id| ctx.runtimes.snapshot(id)).unwrap_or_default();
    let worktree = dto["cwd"].as_str().and_then(|cwd| worktrees::managed_parent(hub, Path::new(cwd)));
    json!({"message_id":sent.id, "target":sent.target, "runtime_session_id":id,
        "runtime":dto["runtime"], "session_uuid":contact.target_session_uuid,
        "title":dto["title"].as_str().unwrap_or(&contact.bot_name), "worktree":{"path":worktree}})
}

pub(super) fn main_dispatch_response(
    hub: &Hub, sent: crate::messaging::Message, contact: &kode_relay_protocol::PaPartnerContact,
    board: Option<&Value>, source: Option<&str>,
) -> Result<Value> {
    let mut response = json!(sent);
    if let Some(board) = board {
        response["message_id"] = json!(sent.id);
        response["task_id"] = board["task_id"].clone();
        response["short_id"] = board["short_id"].clone();
        response["runtime_session_id"] = json!(contact.target_session_id.as_deref().and_then(|id| id.parse::<u64>().ok()));
        response["session_uuid"] = json!(contact.target_session_uuid);
        if let (Some(task), Some(source)) = (board["task_id"].as_str(), source) {
            response["receipt_id"] = json!(super::super::pa_proxy::relay_receipt(hub, task, source)?);
        }
    }
    Ok(response)
}

pub(super) fn pa_board_dispatch_args(hub: &Hub, args: &Value) -> Result<Value> {
    let input = args["task_id"].as_str().ok_or_else(|| bad("PA 派单需要任务板 task_id"))?;
    let task_id = tasks::resolve_id(hub, input, None)?;
    let task = hub.ext.store.task(&task_id)?.filter(|row| row.kind == "task" && row.closed.is_none())
        .ok_or_else(|| bad("伙伴任务不可用"))?;
    let key = args["idempotency_key"].as_str().map(str::to_owned).unwrap_or_else(|| format!("pa-board-{task_id}"));
    let message = args["task"].as_str().filter(|text| !text.trim().is_empty())
        .unwrap_or_else(|| if task.detail.trim().is_empty() { &task.title } else { &task.detail });
    Ok(json!({"bot_id":task.bot, "mode":"task", "board_task_id":task_id, "message":message,
        "workspace":args["workspace"], "cwd":args["cwd"], "worktree":args["worktree"],
        "device_id":args["preferred_node"], "idempotency_key":key}))
}

pub(super) fn check_remote_pa_workspace(args: &Value, target: &kode_relay_protocol::PaPartnerSummary) -> Result<()> {
    if let Some(path) = args["workspace"].as_str().or_else(|| args["cwd"].as_str()) {
        if !target.workspaces.iter().any(|workspace| workspace == path) {
            return Err(forbidden(format!("请先在目标设备授权伙伴「{}」访问工作目录 {path}", target.name)));
        }
    }
    Ok(())
}
