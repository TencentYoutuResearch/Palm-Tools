use super::*;

pub(super) async fn exec_progress_snapshot(
    hub: &Hub,
    bot: Option<&bots::Bot>,
    args: &Value,
) -> Result<Value> {
    let hours = args["since_hours"]
        .as_f64()
        .or_else(|| args["hours"].as_f64())
        .unwrap_or(DAY_HOURS)
        .clamp(0.25, 14.0 * DAY_HOURS);
    let since = crate::now_ms().saturating_sub((hours * 3_600_000.0) as u64);
    let workspace = args["workspace"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    Ok(progress::snapshot(hub, since, workspace, bot.map(|b| b.id.as_str())).await?)
}

pub(super) fn exec_bot_tasks_list(hub: &Hub, bot: &bots::Bot, args: &Value) -> Result<Value> {
    let include_closed = args["include_closed"].as_bool().unwrap_or(false);
    let status_filter = args["status"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let items: Vec<_> = tasks::view(hub, Some(&bot.id))?
        .into_iter()
        .filter(|t| include_closed || status_filter.is_some() || t.closed.is_none())
        .filter(|t| status_filter.map_or(true, |st| t.status == st))
        .map(tasks::tool_task)
        .collect();
    Ok(json!({
        "bot": bot.name,
        "bot_id": bot.id,
        "tasks": items,
    }))
}

pub(super) fn parse_due_arg(args: &Value) -> Result<Option<u64>> {
    use chrono::TimeZone as _;
    if let Some(hours) = args["due_hours"].as_f64() {
        return Ok(Some(if hours <= 0.0 {
            0
        } else {
            crate::now_ms().saturating_add((hours * 3_600_000.0) as u64)
        }));
    }
    let raw = args["due"]
        .as_str()
        .or_else(|| args["due_at"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(s) = raw else {
        return Ok(None);
    };
    if s == "0" || s.eq_ignore_ascii_case("none") {
        return Ok(Some(0));
    }
    if s.len() == 10 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-' {
        let date = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .map_err(|e| bad(format!("invalid due date '{s}': {e}")))?;
        let dt = date
            .and_hms_opt(18, 0, 0)
            .and_then(|ndt| chrono::Local.from_local_datetime(&ndt).earliest())
            .ok_or_else(|| bad(format!("invalid local due date '{s}'")))?;
        return Ok(Some(dt.timestamp_millis().max(0) as u64));
    }
    let parsed = chrono::DateTime::parse_from_rfc3339(s)
        .map_err(|e| bad(format!("due must be YYYY-MM-DD, RFC3339 timestamp, or 'none': {e}")))?;
    Ok(Some(parsed.timestamp_millis().max(0) as u64))
}

pub(in crate::messaging::ext) fn exec_bot_task_update(hub: &Hub, caller: &CallerCtx, bot: &bots::Bot, args: &Value) -> Result<Value> {
    let due = parse_due_arg(args)?;
    let id = args["task_id"]
        .as_str()
        .or_else(|| args["id"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|id| tasks::resolve_id(hub, id, Some(&bot.id)))
        .transpose()?;
    // Serialize creation and registration for concurrent no-id retries.
    static CREATION: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _creation = (id.is_none() && pa_audit::pr_enabled(hub)).then(|| CREATION.lock());
    let association = pa_audit::association(hub, caller, &bot.id, args,
        args["title"].as_str().or(id.as_deref()).unwrap_or_default())?;
    let id = id.or_else(|| association.as_ref()?.1.clone());
    let review = match &association {
        Some((key, _)) => pa_audit::inspect(hub, caller, &bot.id, id.as_deref(), key, args)?,
        _ => None,
    };
    if let Some(review) = &review {
        if review["missing"].as_array().is_some_and(|items| !items.is_empty()) {
            return Ok(with_task_short_id(json!({"task_id":id,"updated":false,"action":"supply_evidence","missing":review["missing"]})));
        }
    }
    let session = args["link_session"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|sid| {
            let rt = if sid.starts_with("session-") || sid.starts_with("mobile-") {
                "dsh"
            } else {
                "gui"
            };
            tasks::SessionRef {
                runtime: rt.to_owned(),
                session_id: sid.to_owned(),
                node_id: args["link_node_id"].as_str().map(str::to_owned).filter(|s| !s.is_empty()),
                ..Default::default()
            }
        });
    let record = tasks::upsert(
        hub,
        tasks::Input {
            id,
            bot: Some(bot.id.clone()),
            kind: Some("task".into()),
            decision_origin: Some((caller.session_id.clone(), caller.cwd.clone())),
            title: args["title"].as_str().map(str::to_owned),
            detail: args["detail"].as_str().map(str::to_owned),
            status: args["status"].as_str().map(str::to_owned),
            reason: args["reason"].as_str().map(str::to_owned),
            due,
            session,
            unlink: args["unlink_session"].as_bool().unwrap_or(false),
            depends_on: args["depends_on"].as_array().map(|items| {
                items.iter().filter_map(|v| v.as_str().map(str::to_owned)).take(32).collect()
            }),
            trace_id: args["trace_id"].as_str().map(str::to_owned),
            parent_task_id: args["parent_task_id"].as_str().map(str::to_owned),
            ..Default::default()
        },
    )?;
    if record.bot != bot.id {
        return Err(forbidden("cannot modify a task belonging to another bot"));
    }
    if let Some((key, _)) = association.filter(|_| pa_audit::visible_task(hub, caller, &record)) {
        hub.ext.store.set_state(&key, &json!({"id":record.id,"source":caller.session_id,"workspace":caller.cwd}))?;
    }
    if matches!(record.status.as_str(), "done" | "needs_user") {
        if let Some(key) = review.as_ref().and_then(|r| r["key"].as_str()) {
            hub.ext.store.confirm_pr(key)?;
        }
    }
    Ok(with_task_short_id(json!({
        "task_id": record.id,
        "task": tasks::tool_task(record),
    })))
}

pub(in crate::messaging::ext) fn propose_workspaces(hub: &Hub, bot: &bots::Bot, args: &Value) -> Result<Value> {
    let action = args["action"].as_str().ok_or_else(|| bad("workspace action is required"))?;
    let values = args["workspaces"].as_array().filter(|rows| rows.len() <= 32)
        .ok_or_else(|| bad("workspaces must contain at most 32 entries"))?;
    for key in ["git_url", "name"] {
        if args.get(key).is_some_and(|value| !value.is_string()) {
            return Err(bad(format!("{key} must be a string")));
        }
    }
    if args.get("register_workspace").is_some_and(|value| !value.is_boolean()) {
        return Err(bad("register_workspace must be a boolean"));
    }
    let git_url = args["git_url"].as_str();
    if git_url.is_some() && (action != "add" || values.len() != 1) {
        return Err(bad("git_url requires add with one checkout destination"));
    }
    let display_name = args["name"].as_str().map(crate::messaging::workspaces::title)
        .transpose().map_err(|err| bad(err.to_string()))?;
    let register_workspace = action != "remove" && args["register_workspace"].as_bool().unwrap_or(true);
    let catalog = workspace_catalog(hub);
    let mut requested = Vec::new();
    for value in values {
        let name = value.as_str().map(str::trim).filter(|name| !name.is_empty())
            .ok_or_else(|| bad("workspace must be a nonempty name or absolute path"))?;
        let expanded;
        let name = if name == "~" || name.starts_with("~/") {
            expanded = dirs::home_dir().ok_or_else(|| bad("home directory unavailable"))?
                .join(name.strip_prefix("~/").unwrap_or("")).to_string_lossy().into_owned();
            expanded.as_str()
        } else {
            name
        };
        let path = if Path::new(name).is_absolute() {
            name
        } else {
            let mut matches = catalog.iter().filter(|row| {
                row["id"].as_str() == Some(name)
                    || row["title"].as_str().is_some_and(|title| title.eq_ignore_ascii_case(name))
                    || row["path"].as_str().and_then(|path| Path::new(path).file_name()).is_some_and(|base| base == name)
            });
            let path = matches.next().and_then(|row| row["path"].as_str())
                .ok_or_else(|| bad(format!("unknown workspace: {name}")))?;
            if matches.next().is_some() {
                return Err(bad(format!("ambiguous workspace: {name}")));
            }
            path
        };
        let destination = Path::new(path);
        if !destination.is_absolute() || destination.parent().is_none() {
            return Err(bad("workspace must be an absolute non-root path"));
        }
        if let Some(url) = git_url {
            super::super::workspace_clone::validate(url, destination).map_err(|err| bad(err.to_string()))?;
        } else if action != "remove" && !destination.is_dir() {
            return Err(bad(format!("workspace is not an available directory: {path}")));
        }
        requested.push(path.to_owned());
    }
    let requested = bots::normalize_workspaces(requested).map_err(|err| bad(err.to_string()))?;
    let next = bots::workspace_change(&bot.workspaces, action, &requested).map_err(|err| bad(err.to_string()))?;
    if next == bot.workspaces && !register_workspace {
        return Err(bad("workspace request has no changes"));
    }
    let reason = args["reason"].as_str().unwrap_or_default().trim();
    let title = format!("工作区权限申请 · {action} · {}", requested.join(", ").chars().take(90).collect::<String>());
    let name = display_name.as_deref().or_else(|| {
        requested.first().and_then(|path| Path::new(path).file_name()).and_then(|name| name.to_str())
    }).unwrap_or_default();
    let detail = format!("{action} · {name}\n{}\n{}\n{reason}", requested.join("\n"), git_url.unwrap_or_default());
    let task = tasks::save_task_input(hub, tasks::Input {
        bot: Some(bot.id.clone()),
        kind: Some("plan".into()),
        title: Some(title.clone()),
        detail: Some(detail),
        status: Some("needs_user".into()),
        payload: Some(json!({"workspace_access": {
            "action": action, "requested": requested, "prev": bot.workspaces, "next": next, "reason": reason,
            "git_url": git_url, "name": display_name, "register_workspace": register_workspace
        }})),
        ..Default::default()
    })?;
    Ok(json!({"task": task, "status": "waiting_for_user"}))
}

pub(super) fn exec_bot_plan_propose(hub: &Hub, bot: &bots::Bot, args: &Value, source:&CallerCtx) -> Result<Value> {
    let title = args["title"].as_str().unwrap_or_default().trim();
    if title.is_empty() {
        return Err(bad("plan title is required"));
    }
    let steps = args["steps"]
        .as_array()
        .filter(|s| !s.is_empty() && s.len() <= 20)
        .ok_or_else(|| bad("steps must contain 1 to 20 items"))?;
    let clean_steps: Vec<Value> = steps
        .iter()
        .filter_map(|s| {
            let t = s["title"].as_str()?.trim();
            if t.is_empty() {
                return None;
            }
            Some(json!({
                "title": t,
                "detail": s["detail"].as_str().unwrap_or_default().trim(),
                "depends_on": s["depends_on"].as_array().cloned().unwrap_or_default(),
            }))
        })
        .collect();
    if clean_steps.is_empty() {
        return Err(bad("steps must contain at least one titled step"));
    }
    let record = tasks::upsert(
        hub,
        tasks::Input {
            bot: Some(bot.id.clone()),
            kind: Some("plan".into()),
            title: Some(title.to_owned()),
            detail: Some(args["summary"].as_str().unwrap_or_default().to_owned()),
            status: Some("needs_user".into()),
            payload: Some(json!({ "steps": clean_steps,"source_session_id":source.session_id,"source_workspace":source.cwd })),
            ..Default::default()
        },
    )?;
    Ok(json!({
        "plan_id": record.id,
        "status": "waiting_for_user",
        "plan": record,
        "note": "计划已交给用户批准。批准后你会收到一条「计划已批准」的消息，那时再开始派发。",
    }))
}

pub(super) fn exec_bot_schedules_list(hub: &Hub, bot: &bots::Bot) -> Result<Value> {
    let schedules: Vec<Value> = hub
        .ext
        .store
        .watches()?
        .into_iter()
        .filter(|w| w.bot == bot.id && w.spec["on"]["topic"] == "schedule")
        .map(|w| {
            let cron = w.spec["on"]["match"]["cron"].as_str().unwrap_or_default();
            let desc = super::super::schedule::describe(cron);
            json!({
                "schedule_id": w.id,
                "id": w.id,
                "name": w.spec["name"],
                "cron": cron,
                "description": desc,
                "instructions": w.spec["do"],
                "do": w.spec["do"],
                "workspace": w.spec["policy"]["workspace"],
                "wecom_chat_id": w.spec["policy"]["post_to_wecom"],
                "enabled": w.enabled,
                "updated": w.updated,
            })
        })
        .collect();
    Ok(json!({
        "bot": bot.id,
        "schedules": schedules,
    }))
}

pub(super) fn exec_bot_schedule_upsert(hub: &Hub, bot: &bots::Bot, args: &Value) -> Result<Value> {
    let name = args["name"].as_str().unwrap_or_default().trim();
    let cron = args["cron"].as_str().unwrap_or_default().trim();
    let do_text = args["instructions"]
        .as_str()
        .or_else(|| args["do"].as_str())
        .unwrap_or_default()
        .trim();
    if name.is_empty() || cron.is_empty() || do_text.is_empty() {
        return Err(bad("name, cron, and instructions are required"));
    }
    let _parsed_cron = super::super::schedule::Cron::parse(cron).map_err(|e| bad(e.to_string()))?;
    let requested_perm = args["permission"].as_str().unwrap_or("plan");
    let effective_perm = bots::effective_permission(Some(requested_perm), &bot.permission_ceiling)
        .unwrap_or_else(|_| bot.permission_ceiling.clone());
    let mut policy = json!({
        "evolution": args["evolution"].as_bool().unwrap_or(false),
        "coalesce_secs": 0,
        "max_runs_per_hour": 2,
        "permission": effective_perm,
        "carry_last_summary": true,
        "notify": args["notify"].as_str().unwrap_or("attention"),
        "report_to_main": true,
    });
    if let Some(ws) = args["workspace"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        policy["workspace"] = json!(ws);
    }
    if let Some(wecom) = args["wecom_chat_id"]
        .as_str()
        .or_else(|| args["post_to_wecom"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        policy["post_to_wecom"] = json!(wecom);
    }
    let spec = json!({
        "name": name,
        "on": {
            "topic": "schedule",
            "match": { "cron": cron },
        },
        "do": do_text,
        "policy": policy,
    });
    let enabled = args["enabled"].as_bool().unwrap_or(true);
    let schedule_id = args["schedule_id"]
        .as_str()
        .or_else(|| args["id"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(ref sid) = schedule_id {
        let existing = hub
            .ext
            .store
            .watches()?
            .into_iter()
            .find(|w| &w.id == sid)
            .ok_or_else(|| Error(StatusCode::NOT_FOUND, "schedule not found".into()))?;
        if existing.bot != bot.id || existing.spec["on"]["topic"] != "schedule" {
            return Err(forbidden("cannot modify a schedule not owned by this bot"));
        }
    }
    let view = watches::apply_change(
        hub,
        watches::Change::Upsert {
            id: schedule_id.clone(),
            bot: bot.id.clone(),
            spec,
            enabled,
        },
    )?;
    let saved = view["saved"].as_str().map(str::to_owned).or(schedule_id);
    Ok(json!({
        "schedule_id": saved,
        "id": saved,
        "name": name,
        "cron": cron,
        "description": super::super::schedule::describe(cron),
        "enabled": enabled,
    }))
}

pub(super) fn exec_bot_schedule_delete(hub: &Hub, bot: &bots::Bot, args: &Value) -> Result<Value> {
    let id = args["schedule_id"]
        .as_str()
        .or_else(|| args["id"].as_str())
        .unwrap_or_default()
        .trim();
    if id.is_empty() {
        return Err(bad("schedule_id is required"));
    }
    let existing = hub
        .ext
        .store
        .watches()?
        .into_iter()
        .find(|w| w.id == id)
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, "schedule not found".into()))?;
    if existing.bot != bot.id || existing.spec["on"]["topic"] != "schedule" {
        return Err(forbidden("cannot delete a watch not owned as a schedule by this bot"));
    }
    watches::apply_change(
        hub,
        watches::Change::Delete {
            id: id.to_owned(),
        },
    )?;
    Ok(json!({ "deleted": id }))
}

// ---- worktree tools --------------------------------------------------------

/// Git runs synchronously; keep every worktree tool off the async executor.
pub(super) async fn worktree_block<T: Send + 'static>(hub: &Arc<Hub>, call: impl FnOnce(&Hub) -> anyhow::Result<T> + Send + 'static) -> Result<T> {
    let hub = hub.clone();
    tokio::task::spawn_blocking(move || call(&hub))
        .await
        .map_err(|e| Error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| bad(e.to_string()))
}

pub(super) fn worktree_repo(args: &Value, caller: &CallerCtx) -> Result<String> {
    let text = args["repo"].as_str().or(caller.cwd.as_deref()).map(str::trim).unwrap_or_default().to_owned();
    if !Path::new(&text).is_absolute() {
        return Err(bad("repo must be an absolute path (the caller has no usable cwd)"));
    }
    Ok(text)
}

pub(super) fn worktree_path(args: &Value, caller: &CallerCtx) -> Result<String> {
    let text = args["worktree"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("current");
    if text == "current" {
        let cwd = caller.cwd.as_deref().ok_or_else(|| bad("the caller has no cwd; pass an absolute worktree"))?;
        return worktrees::linked_root(Path::new(cwd))
            .map(|p| p.to_string_lossy().into_owned())
            .ok_or_else(|| bad("the caller's cwd is not inside a linked worktree"));
    }
    if !Path::new(text).is_absolute() {
        return Err(bad("worktree must be 'current' or an absolute path"));
    }
    Ok(text.to_owned())
}

pub(super) fn brief(worktree: &Value) -> Value {
    let mut out = json!({});
    for key in ["path", "branch", "head", "lifecycle", "merge_evidence", "is_kode_managed", "instance_id", "source", "parent_path", "children", "comment", "status", "cleanable", "dirty", "removal"] {
        out[key] = worktree[key].clone();
    }
    out
}

pub(super) async fn exec_worktrees_list(hub: &Arc<Hub>, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let repo = worktree_repo(args, caller)?;
    let scanned = worktree_block(hub, move |hub| worktrees::scan(hub, &worktrees::ScanQuery { repo: Some(repo), session_id: None })).await?;
    let worktrees: Vec<Value> = scanned["repositories"].as_array().into_iter().flatten().flat_map(|r| r["worktrees"].as_array().into_iter().flatten()).map(brief).collect();
    Ok(json!({"effective_root_dir": scanned["effective_root_dir"], "worktrees": worktrees}))
}

pub(super) async fn exec_worktree_show(hub: &Arc<Hub>, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let path = worktree_path(args, caller)?;
    let repo = worktree_repo(args, caller)?;
    let scanned = worktree_block(hub, {
        let path = path.clone();
        move |hub| worktrees::scan(hub, &worktrees::ScanQuery { repo: Some(path), session_id: None })
    }).await?;
    let key = worktrees::normalize_worktree_key(&path);
    let found = scanned["repositories"].as_array().into_iter().flatten().find_map(|r| {
        r["worktrees"].as_array().into_iter().flatten().find(|w| w["path"] == key.as_str())
    });
    let Some(found) = found else { return Err(Error(StatusCode::NOT_FOUND, format!("worktree '{repo}'/'{path}' not found"))) };
    Ok(json!({"worktree": found, "repository": scanned["repositories"][0]["primary_path"]}))
}

pub(super) async fn exec_worktree_set(hub: &Arc<Hub>, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let worktree_path = worktree_path(args, caller)?;
    let input = worktrees::SetInput {
        worktree_path,
        comment: args["comment"].as_str().map(str::to_owned),
        status: args["status"].as_str().map(str::to_owned),
        parent_path: None,
    };
    worktree_block(hub, move |hub| worktrees::set(hub, input)).await
}

pub(super) async fn exec_worktree_cleanup(hub: &Arc<Hub>, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let single = args["worktree"].as_str().map(str::trim).filter(|s| !s.is_empty()).is_some().then(|| worktree_path(args, caller)).transpose()?;
    let confirmed = args["confirm_discard"] == Value::Bool(true);
    if confirmed && single.is_none() {
        return Err(bad("confirm_discard needs a single worktree"));
    }
    let repo_path = args["repo"].as_str().map(str::to_owned);
    let input = worktrees::CleanupInput {
        repo_path,
        worktree_path: single,
        confirm_discard: confirmed,
        discard_ignored: args["discard_ignored"] == Value::Bool(true),
        include_descendants: args["include_descendants"] == Value::Bool(true),
        prune_only: args["prune_only"] == Value::Bool(true),
    };
    worktree_block(hub, move |hub| worktrees::cleanup(hub, input)).await
}

pub(super) fn exec_pa_task_update(hub: &Hub, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let bot_id = args["bot_id"].as_str().ok_or_else(|| bad("bot_id is required"))?;
    let partner = bots::resolve(&hub, bot_id)?.0;
    let task_id = args["task_id"].as_str().ok_or_else(|| bad("task_id is required"))?;
    let status = args["status"].as_str().filter(|status| matches!(*status, "done" | "cancelled"))
        .ok_or_else(|| bad("status must be done or cancelled"))?;
    let reason = args["reason"].as_str().filter(|reason| !reason.trim().is_empty())
        .ok_or_else(|| bad("reason is required"))?;
    let task_id = tasks::resolve_id(&hub, task_id, Some(&partner.id))?;
    if !hub.ext.store.task(&task_id)?.is_some_and(|task| task.bot == partner.id && task.kind == "task") {
        return Err(bad("task does not belong to partner"));
    }
    let update = json!({"task_id":task_id,"status":status,"reason":reason});
    exec_bot_task_update(hub, caller, &partner, &update)
}

pub(super) fn exec_pa_tasks_list(hub: &Hub, args: &Value) -> Result<Value> {
    if let Some(id) = args["bot_id"].as_str() {
        return exec_bot_tasks_list(hub, &bots::resolve(hub, id)?.0, args);
    }
    let include_closed = args["include_closed"].as_bool().unwrap_or(false);
    let status = args["status"].as_str();
    let rows: Vec<_> = tasks::view(hub, None)?.into_iter()
        .filter(|task| include_closed || status.is_some() || task.closed.is_none())
        .filter(|task| status.is_none_or(|status| status == task.status))
        .map(tasks::tool_task).collect();
    Ok(json!({"tasks":rows}))
}

pub(super) fn task_update_bot(hub: &Hub, own: Option<bots::Bot>, pa: bool, args: &Value) -> Result<bots::Bot> {
    if pa {
        if let Some(id) = args["bot_id"].as_str() {
            return Ok(bots::resolve(hub, id)?.0);
        }
    }
    own.ok_or_else(|| forbidden("bot_task_update requires a partner or an explicit PA bot_id"))
}

pub(super) fn pa_handoff_bot(hub: &Hub, args: &Value) -> Result<bots::Bot> {
    let input = args["task_id"].as_str().ok_or_else(|| bad("PA 交接需要任务板 task_id"))?;
    let task = hub.ext.store.task(&tasks::resolve_id(hub, input, None)?)?
        .filter(|task| task.kind == "task" && task.closed.is_none())
        .ok_or_else(|| bad("伙伴任务不可用"))?;
    if args["bot_id"].as_str().is_some_and(|id| id != task.bot) {
        return Err(forbidden("task does not belong to partner"));
    }
    Ok(bots::resolve(hub, &task.bot)?.0)
}
