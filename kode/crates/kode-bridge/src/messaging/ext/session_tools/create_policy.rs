use super::*;

/// `kode_sessions_link`: front ends that create sessions themselves (dsh's
/// `kode_sessions_create`) write the parent/child relation into the same
/// `session-tree` document as the Rust session tool. The child is identified by
/// `node_id` + `session_id` so a later cross-device branch needs no protocol
/// change. Links are metadata: no existence check, so "link first, register
/// later" cannot race with creation.
pub(super) fn exec_sessions_link(hub: &Hub, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let required = |key: &str| {
        args[key].as_str().map(str::trim).filter(|v| !v.is_empty())
            .ok_or_else(|| bad(format!("{key} must be a non-empty string")))
    };
    let session_id = required("session_id")?;
    let node_id = args["node_id"].as_str().map(str::trim)
        .filter(|v| !v.is_empty()).unwrap_or("local");
    if !valid_id(node_id) || !valid_id(session_id) {
        return Err(bad("invalid node or session id"));
    }
    let kind = args["kind"].as_str()
        .filter(|k| crate::messaging::session_tree::KINDS.contains(k))
        .unwrap_or("helper");
    let title = args["title"].as_str().unwrap_or_default();
    let owner = session_owner(hub, &caller.session_id)?;
    let child = crate::messaging::session_tree::register_child_session(hub, crate::messaging::session_tree::Link {
        child: session_id,
        child_id: None,
        child_node_id: Some(node_id),
        parent: &caller.session_id,
        parent_id: caller.runtime_id,
        kind,
        title,
        agent: args["agent"].as_str(),
        model: args["model"].as_str(),
    }, owner.as_ref().map(|bot| bot.id.as_str()))?;
    let tree = hub.store.document(crate::messaging::session_tree::DOCUMENT)?;
    Ok(json!({
        "linked": true,
        "child": child,
        "parent": caller.session_id,
        "kind": kind,
        "revision": tree["revision"],
    }))
}

pub(super) fn resolve_target_cwd(
    hub: &Hub,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    args: &Value,
) -> Result<PathBuf> {
    let workspaces = workspace_catalog(hub);
    if let Some(ws) = args["workspace"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = workspaces.iter().find(|row| {
            row["id"].as_str() == Some(ws)
                || row["path"].as_str() == Some(ws)
                || row["title"]
                    .as_str()
                    .is_some_and(|t| t.eq_ignore_ascii_case(ws))
        }) {
            if let Some(p) = found["path"].as_str() {
                let path = PathBuf::from(p);
                if path.is_dir() {
                    return Ok(path);
                }
            }
        }
        let direct = PathBuf::from(ws);
        if direct.is_absolute() && direct.is_dir() {
            return Ok(direct);
        }
        return Err(bad(format!(
            "unknown or unavailable workspace '{ws}'; call kode_sessions_list to inspect valid workspaces"
        )));
    }

    if let Some(raw_cwd) = args["cwd"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(raw_cwd);
        if !path.is_absolute() || !path.is_dir() {
            return Err(bad(format!(
                "cwd '{raw_cwd}' must be an existing absolute directory"
            )));
        }
        return Ok(path);
    }

    if let Some(caller_cwd) = caller.cwd.as_deref().filter(|s| !s.is_empty()) {
        let path = PathBuf::from(caller_cwd);
        if path.is_dir() {
            return Ok(path);
        }
    }

    if let Some(bot) = bot {
        let root = bots::roster(hub)
            .map(|(_, r)| r.root())
            .unwrap_or_else(|_| bots::default_root());
        let home = bot.home(&root);
        std::fs::create_dir_all(&home).map_err(anyhow::Error::from)?;
        return Ok(home);
    }

    dirs::home_dir().ok_or_else(|| bad("unable to determine working directory"))
}

pub(super) async fn resolve_backend_key(
    hub: &Arc<Hub>,
    bridge_ctx: &crate::Ctx,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    requested: Option<&str>,
) -> Result<String> {
    let catalog = agents::execution_catalog(hub).await?;
    let managed = hub.agent_authority()?.is_some();
    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let stripped = req
            .strip_prefix("gui:")
            .or_else(|| req.strip_prefix("dsh:"))
            .unwrap_or(req);
        let canonical = catalog.canonical_key(catalog.ids.get(stripped).map(String::as_str).unwrap_or(stripped));
        if let Some((found_key, _)) = catalog.backends.iter().find(|(key, cfg)| {
            cfg.is_enabled()
                && (*key == canonical
                    || key.eq_ignore_ascii_case(stripped)
                    || catalog
                        .names
                        .get(*key)
                        .is_some_and(|n| n.eq_ignore_ascii_case(stripped)))
        }) {
            return Ok(found_key.clone());
        }
        if !managed && bridge_ctx.config.backends.contains_key(stripped) {
            return Ok(stripped.to_owned());
        }
        return Err(bad(format!("agent backend '{req}' is not enabled or available")));
    }

    if let Some(key) = catalog.default_key().filter(|_| bot.is_none()) {
        return Ok(catalog.canonical_key(key).to_owned());
    }
    if let Some(bk) = bot
        .map(|b| b.backend_key.as_str())
        .filter(|s| !s.is_empty())
        .or(caller.backend_key.as_deref().filter(|s| !s.is_empty()))
    {
        let key = catalog.canonical_key(bk);
        if !managed || catalog.backends.contains_key(key) { return Ok(key.to_owned()); }
    }

    let mut keys: Vec<String> = catalog
        .backends
        .into_iter()
        .filter(|(_, cfg)| cfg.is_enabled())
        .map(|(k, _)| k)
        .collect();
    keys.sort();
    keys.into_iter()
        .next()
        .ok_or_else(|| bad("no enabled agent backend configured"))
}

/// `worktree: true | {branch?, base_branch?, merge_policy?, purpose?}`, as
/// an options object; `None` when the session runs in the directory itself.
pub(super) fn worktree_option(raw: &Value) -> Result<Option<Value>> {
    let options = match raw {
        Value::Null | Value::Bool(false) => return Ok(None),
        Value::Bool(true) => return Ok(Some(json!({}))),
        Value::Object(options) => options,
        _ => return Err(bad("worktree must be true or an object")),
    };
    for (name, value) in options {
        if !matches!(name.as_str(), "branch" | "base_branch" | "merge_policy" | "purpose" | "parent") {
            return Err(bad(format!("unknown worktree option '{name}'")));
        }
        if !value.is_string() && !value.is_null() {
            return Err(bad(format!("worktree.{name} must be a string")));
        }
    }
    if let Some(policy) = options.get("merge_policy").and_then(Value::as_str) {
        if !worktrees::MERGE_POLICIES.contains(&policy) {
            return Err(bad("worktree.merge_policy must be sync_primary or mr_only"));
        }
    }
    if let Some(parent) = options.get("parent").and_then(Value::as_str) {
        if !matches!(parent, "current" | "none") {
            return Err(bad("worktree.parent must be 'current' or 'none'"));
        }
    }
    Ok(Some(raw.clone()))
}

pub(in crate::messaging::ext) fn check_role_mode(hub: &Hub, sessions: &[&str], mode: &str) -> Result<()> {
    for session in sessions {
        let Some(role) = hub.ext.store.state(&format!("role_session:{session}"))? else { continue };
        let ceiling = role["permissionCeiling"].as_str().unwrap_or("plan");
        let normalized = normalize_permission_alias(mode);
        if !bots::PERMISSION_MODES.contains(&normalized) || permission_rank(normalized) > permission_rank(ceiling) {
            return Err(forbidden(format!("delegation role permission ceiling is {ceiling}")));
        }
    }
    Ok(())
}

pub(super) fn resolve_permission_mode(
    caller_mode: Option<&str>,
    bot_ceiling: Option<&str>,
    explicit: Option<&str>,
    policy_ceiling: Option<&str>,
    role: Option<(bool, Option<&str>)>,
) -> Result<String> {
    let explicit = explicit.map(str::trim).filter(|mode| !mode.is_empty())
        .map(normalize_permission_alias);
    let ceiling = [
        bot_ceiling.unwrap_or("bypassPermissions"),
        caller_mode.unwrap_or("bypassPermissions"),
        policy_ceiling.unwrap_or("bypassPermissions"),
    ].into_iter().map(normalize_permission_alias)
        .min_by_key(|mode| permission_rank(mode))
        .unwrap_or("plan");
    let requested = explicit.unwrap_or_else(|| {
        normalize_permission_alias(caller_mode.unwrap_or("default"))
    });

    if let Some((read_only, role_ceiling)) = role {
        if read_only && explicit.is_some_and(|mode| mode != "plan") {
            return Err(forbidden("read-only delegation role requires permission_mode plan"));
        }
        if explicit.is_some_and(|mode| !bots::PERMISSION_MODES.contains(&mode)) {
            return Err(bad("invalid permission_mode"));
        }
        return Ok([requested, ceiling, if read_only { Some("plan") } else { role_ceiling }
            .map(normalize_permission_alias).unwrap_or("bypassPermissions")]
            .into_iter().min_by_key(|mode| permission_rank(mode))
            .unwrap_or("plan").to_owned());
    }

    if let (Some(mode), Some(policy)) = (explicit, policy_ceiling) {
        if permission_rank(mode) > permission_rank(policy) {
            return Err(forbidden(format!("permission escalation refused: requested {mode} exceeds policy ceiling {policy}")));
        }
    }
    let requested = if explicit.is_none() && permission_rank(requested) > permission_rank(ceiling) {
        ceiling
    } else {
        requested
    };
    bots::effective_permission(Some(requested), ceiling)
        .map_err(|e| forbidden(format!("permission escalation refused: {e}")))
}

pub(super) fn cached_create(hub: &Hub, state_key: &str, fingerprint: &str) -> Result<Option<Value>> {
    if let Some(saved) = hub.ext.store.state(state_key)? {
        if saved["fingerprint"].as_str() != Some(fingerprint) {
            return Err(Error(
                StatusCode::CONFLICT,
                "Idempotency key reused with different parameters".into(),
            ));
        }
        if matches!(saved["status"].as_str(), Some("completed" | "starting" | "failed")) {
            return Ok(Some(saved["result"].clone()));
        }
    }

    Ok(None)
}

pub(super) const MAX_DELEGATION_DEPTH: usize = crate::messaging::MAX_MESSAGE_HOPS as usize;
pub(super) const MAIN_LINEAGE_PREFIX: &str = "main_lineage:";
pub(super) const MAIN_LINEAGE_TTL_MS: u64 = 86_400_000;
pub(super) const MAIN_LINEAGE_MAX_PER_KEY: usize = 64;

/// Lock hierarchy:
/// - Level 1: `CALLER_LOCKS` (acquired in `exec_sessions_create_inner`)
/// - Level 2: `TARGET_BOT_LOCKS` (only acquired inside `exec_bot_delegation` for `main` mode)
/// Never acquire `CALLER_LOCKS` while holding `TARGET_BOT_LOCKS`.
pub(super) static CALLER_LOCKS: [tokio::sync::Mutex<()>; 64] =
    [const { tokio::sync::Mutex::const_new(()) }; 64];
pub(super) static TARGET_BOT_LOCKS: [tokio::sync::Mutex<()>; 64] =
    [const { tokio::sync::Mutex::const_new(()) }; 64];

#[derive(Clone, Debug, Default)]
pub(super) struct DelegationLineage {
    pub(super) chain: Vec<String>,
    pub(super) depth: usize,
    pub(super) remaining_depth: Option<usize>,
}

pub(super) fn record_main_delegation_lineage(
    hub: &Hub,
    session_aliases: &[String],
    message_id: &str,
    source_session: &str,
    next_chain: &[String],
    next_depth: usize,
    next_remaining: Option<usize>,
) -> Result<()> {
    let now = crate::now_ms();
    let mut edge = json!({
        "messageId": message_id,
        "sourceSession": source_session,
        "delegationChain": next_chain,
        "delegationDepth": next_depth,
        "createdAt": now,
    });
    if let Some(rem) = next_remaining {
        edge["remainingDepth"] = json!(rem);
        edge["maxDepth"] = json!(next_depth.saturating_add(rem));
    }

    let mut unique_aliases: Vec<String> = Vec::new();
    for alias in session_aliases {
        let trimmed = alias.trim();
        if !trimmed.is_empty() && !unique_aliases.iter().any(|existing| existing == trimmed) {
            unique_aliases.push(trimmed.to_owned());
        }
    }

    for alias in unique_aliases {
        let prefix = format!("{MAIN_LINEAGE_PREFIX}{alias}:");
        let edge_key = format!("{prefix}{message_id}");
        hub.ext.store.set_state(&edge_key, &edge)?;

        let mut entries = hub.ext.store.states_with_prefix(&prefix)?;
        let mut stale_keys: Vec<String> = Vec::new();
        let mut active: Vec<(u64, String)> = Vec::new();
        for (k, val) in entries.drain(..) {
            let created = val["createdAt"].as_u64().unwrap_or(0);
            if created > 0 && now.saturating_sub(created) > MAIN_LINEAGE_TTL_MS {
                stale_keys.push(k);
            } else {
                active.push((created, k));
            }
        }
        if active.len() > MAIN_LINEAGE_MAX_PER_KEY {
            active.sort_by_key(|(created, _)| *created);
            let excess = active.len() - MAIN_LINEAGE_MAX_PER_KEY;
            for (_, k) in active.into_iter().take(excess) {
                stale_keys.push(k);
            }
        }
        for k in stale_keys {
            let _ = hub.ext.store.delete_state(&k);
        }
    }
    Ok(())
}

pub(super) fn read_delegation_lineage(
    hub: &Hub,
    caller: &CallerCtx,
    caller_bot: Option<&bots::Bot>,
    args: &Value,
) -> Result<DelegationLineage> {
    use crate::messaging::session_tree;

    let mut chain: Vec<String> = Vec::new();
    let mut stored_depth: Option<usize> = None;
    let mut remaining_depth: Option<usize> = None;

    let mut caller_keys = session_keys(hub, &caller.session_id);
    if let Some(id) = caller.runtime_id {
        let id_str = id.to_string();
        if !caller_keys.contains(&id_str) {
            caller_keys.push(id_str);
        }
        let gui_key = format!("kode:runtime:gui:{id}");
        if !caller_keys.contains(&gui_key) {
            caller_keys.push(gui_key);
        }
        if let Some(bridge_ctx) = hub.ctx.upgrade() {
            if let Some(dto) = bridge_ctx.runtimes.snapshot(id) {
                for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                    if let Some(v) = dto[field].as_str().filter(|s| !s.is_empty()) {
                        if !caller_keys.iter().any(|existing| existing == v) {
                            caller_keys.push(v.to_owned());
                        }
                    }
                }
            }
        }
    }

    let merge_edge = |meta: &Value,
                      chain: &mut Vec<String>,
                      stored_depth: &mut Option<usize>,
                      remaining_depth: &mut Option<usize>| {
        let mut edge_len = 0usize;
        if let Some(items) = meta["delegationChain"].as_array() {
            for item in items.iter().filter_map(Value::as_str) {
                if valid_id(item) {
                    edge_len += 1;
                    if !chain.iter().any(|existing| existing == item) {
                        chain.push(item.to_owned());
                    }
                }
            }
        }
        let edge_depth = meta["delegationDepth"]
            .as_u64()
            .map(|d| d as usize)
            .unwrap_or_else(|| edge_len.saturating_sub(1));
        if edge_depth > 0 || meta["delegationDepth"].is_u64() {
            *stored_depth = Some(stored_depth.map_or(edge_depth, |cur| cur.max(edge_depth)));
        }
        if let Some(rem) = meta["remainingDepth"].as_u64() {
            let r = rem as usize;
            *remaining_depth = Some(remaining_depth.map_or(r, |cur| cur.min(r)));
        }
    };

    let now = crate::now_ms();
    for key in &caller_keys {
        if let Some(meta) = hub.ext.store.state(&format!("role_session:{key}"))? {
            merge_edge(&meta, &mut chain, &mut stored_depth, &mut remaining_depth);
        }
        for (_, edge) in hub
            .ext
            .store
            .states_with_prefix(&format!("{MAIN_LINEAGE_PREFIX}{key}:"))?
        {
            let created = edge["createdAt"].as_u64().unwrap_or(0);
            if created == 0 || now.saturating_sub(created) <= MAIN_LINEAGE_TTL_MS {
                merge_edge(&edge, &mut chain, &mut stored_depth, &mut remaining_depth);
            }
        }
    }

    let mut explicit_chain: Vec<String> = Vec::new();
    if let Some(raw_chain) = args.get("delegation_chain").filter(|v| !v.is_null()) {
        let items = raw_chain
            .as_array()
            .ok_or_else(|| bad("delegation_chain must be an array of IDs"))?;
        if items.len() > 16 {
            return Err(bad("delegation_chain exceeds maximum length"));
        }
        for item in items {
            let id = item
                .as_str()
                .map(str::trim)
                .filter(|s| valid_id(s))
                .ok_or_else(|| bad("delegation_chain contains an invalid ID"))?;
            if explicit_chain.iter().any(|existing| existing == id) {
                return Err(bad("delegation_chain contains a cycle"));
            }
            explicit_chain.push(id.to_owned());
            if !chain.iter().any(|existing| existing == id) {
                chain.push(id.to_owned());
            }
        }
    }

    if let Some(owner) = caller_bot {
        if !explicit_chain.is_empty() && !explicit_chain.iter().any(|existing| existing == &owner.id)
        {
            explicit_chain.push(owner.id.clone());
        }
        if !chain.iter().any(|existing| existing == &owner.id) {
            chain.push(owner.id.clone());
        }
    }

    let tree = hub.store.document(session_tree::DOCUMENT)?;
    let links = &tree["value"]["links"];
    let tree_depth = caller_keys
        .iter()
        .map(|key| session_tree::depth(links, key))
        .max()
        .unwrap_or(0);
    let explicit_depth = explicit_chain.len().saturating_sub(1);
    let depth = stored_depth.unwrap_or(0).max(tree_depth).max(explicit_depth);

    Ok(DelegationLineage {
        chain,
        depth,
        remaining_depth,
    })
}

pub(super) fn check_delegation_guard(
    lineage: &DelegationLineage,
    caller_bot: Option<&bots::Bot>,
    target_bot_id: Option<&str>,
    role: Option<&delegation_roles::Role>,
) -> Result<(Vec<String>, usize, Option<usize>)> {
    if let Some(target_id) = target_bot_id {
        if caller_bot.is_some_and(|owner| owner.id == target_id) {
            return Err(bad(format!(
                "cannot delegate to partner itself '{target_id}' (ERR_SELF_DELEGATION)"
            )));
        }
        if lineage.chain.iter().any(|id| id == target_id) {
            return Err(bad(format!(
                "delegation cycle detected: {} -> {target_id} (ERR_DELEGATION_CYCLE)",
                lineage.chain.join(" -> ")
            )));
        }
    }

    if lineage.remaining_depth == Some(0) {
        return Err(forbidden("delegation exceeds maxDepth (ERR_MAX_DEPTH_EXCEEDED)"));
    }
    if let Some(role) = role {
        if let Some(max) = role.max_depth {
            if lineage.depth >= usize::from(max) {
                return Err(forbidden(format!(
                    "delegation role {} exceeds maxDepth ({max}) (ERR_MAX_DEPTH_EXCEEDED)",
                    role.id
                )));
            }
        }
    }
    if lineage.depth >= MAX_DELEGATION_DEPTH {
        return Err(forbidden(format!(
            "delegation exceeds maximum depth ({MAX_DELEGATION_DEPTH}) (ERR_MAX_DEPTH_EXCEEDED)"
        )));
    }

    let next_depth = lineage.depth.saturating_add(1);
    let from_parent = lineage.remaining_depth.map(|rem| rem.saturating_sub(1));
    let from_role = role
        .and_then(|r| r.max_depth)
        .map(|max| usize::from(max).saturating_sub(next_depth));
    let next_remaining = match (from_parent, from_role) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    let mut next_chain = lineage.chain.clone();
    if let Some(target_id) = target_bot_id {
        if !next_chain.iter().any(|existing| existing == target_id) {
            next_chain.push(target_id.to_owned());
        }
    }

    Ok((next_chain, next_depth, next_remaining))
}

pub(super) fn resolve_main_session_principal(
    hub: &Hub,
    bridge_ctx: &crate::Ctx,
    target_bot: &bots::Bot,
) -> Result<Option<(String, &'static str)>> {
    if let Some(sid) = super::super::relay::main_principal(hub, target_bot) {
        let rt = target_bot
            .main_session
            .as_ref()
            .map(|main| if main.runtime == "gui" { "tui" } else { "dsh" })
            .unwrap_or("dsh");
        return Ok(Some((sid, rt)));
    }
    let Some(main) = target_bot.main_session.as_ref() else {
        return Ok(None);
    };
    let sessions = hub.store.sessions()?;
    if sessions
        .iter()
        .any(|session| session.address.session_id == main.session_id)
    {
        let rt = if main.runtime == "gui" { "tui" } else { "dsh" };
        return Ok(Some((main.session_id.clone(), rt)));
    }
    let live = bridge_ctx.runtimes.directory(None, true);
    let aliases = session_keys(hub, &main.session_id);
    if let Some(row) = bots::live_main(&live, main, &aliases) {
        if let Some(id) = row["local_id"].as_u64() {
            let dto = &row["dto"];
            if dto["runtime"] == "gui" {
                let sid = format!("kode:runtime:gui:{id}");
                hub.store.register(RegisterRequest {
                    session_id: sid.clone(),
                    title: target_bot.name.clone(),
                    runtime: "kode".into(),
                    owner_token: hub.store.db_token(&sid)?,
                })?;
                hub.native.lock().insert(sid.clone(), id);
                return Ok(Some((sid, "tui")));
            }
            if let Some(rsid) = dto["runtime_session_id"].as_str().filter(|s| !s.is_empty()) {
                return Ok(Some((rsid.to_owned(), "dsh")));
            }
        }
    }
    Ok(None)
}

pub(super) fn existing_main_permission_mode(
    hub: &Hub,
    bridge_ctx: &crate::Ctx,
    target_bot: &bots::Bot,
    main_sid: &str,
) -> String {
    let inspected_mode = inspect_session(hub, bridge_ctx, main_sid.to_owned())
        .permission_mode
        .filter(|s| !s.trim().is_empty())
        .map(|s| normalize_permission_alias(&s).to_owned());
    let live_mode = target_bot.main_session.as_ref().and_then(|main| {
        let live = bridge_ctx.runtimes.directory(None, true);
        let aliases = session_keys(hub, &main.session_id);
        bots::live_main(&live, main, &aliases)
            .and_then(|row| row["dto"]["permission_mode"].as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| normalize_permission_alias(s).to_owned())
    });
    let mut persisted_ceilings: Vec<String> = Vec::new();
    let mut keys = session_keys(hub, main_sid);
    if let Some(main) = target_bot.main_session.as_ref() {
        if !keys.iter().any(|k| k == &main.session_id) {
            keys.push(main.session_id.clone());
        }
    }
    for key in &keys {
        if let Ok(Some(meta)) = hub.ext.store.state(&format!("role_session:{key}")) {
            if let Some(c) = meta["permissionCeiling"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            {
                persisted_ceilings.push(normalize_permission_alias(c).to_owned());
            }
        }
    }
    let runtime_mode = inspected_mode.as_deref().or(live_mode.as_deref());
    let persisted_min = persisted_ceilings
        .iter()
        .map(String::as_str)
        .min_by_key(|m| permission_rank(m));
    match (runtime_mode, persisted_min) {
        (Some(rt), Some(p)) => {
            if permission_rank(rt) <= permission_rank(p) {
                rt
            } else {
                p
            }
            .to_owned()
        }
        (Some(rt), None) => rt.to_owned(),
        (None, Some(p)) => p.to_owned(),
        (None, None) => normalize_permission_alias(&target_bot.permission_ceiling).to_owned(),
    }
}

/// DSH answers `create_session` before its agent/created hook registers the
/// messaging principal. Wait for that registration by event, bounded by a
/// deadline, so a slow hook holds the caller without anyone polling the session table.
pub(super) async fn await_dsh_registration(hub: &Arc<Hub>, dsh_sid: &str) -> Result<()> {
    if !hub.store.wait_for_session(dsh_sid, Duration::from_secs(4)).await? {
        tracing::debug!(session = dsh_sid, "DSH did not register the session principal before the deadline");
    }
    Ok(())
}
