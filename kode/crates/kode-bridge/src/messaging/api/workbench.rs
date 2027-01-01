use super::*;

pub(super) async fn workbench_peers(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(json!({"peers":hub.peers()})))
}
pub(super) async fn add_peer(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(peer): Json<super::super::Peer>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let node_id = peer.node_id.clone();
    hub.add_peer(peer)?;
    Ok(Json(json!({"node_id":node_id})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PeerRemoval { node_id: String }
pub(super) async fn remove_peer(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PeerRemoval>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?; hub.remove_peer(&input.node_id)?;
    Ok(Json(json!({"removed":true})))
}
fn document_key(key: &str) -> Result<()> {
    if !matches!(
        key,
        "agents"
            | super::super::delegation_roles::KEY
            | "ssh-hosts"
            | "session-index"
            | "session-tree"
            | "session-lifecycle"
            | "workspaces"
            | "bot-connectors"
            | "bot-voice"
            | "wecom-bridge"
    ) {
        return Err(Error(StatusCode::BAD_REQUEST, "unknown workbench document".into()));
    }
    Ok(())
}
#[derive(Deserialize)]
pub(super) struct DocumentQuery {
    if_none_match_rev: Option<u64>,
}

fn document_response(h: &HeaderMap, query: Option<u64>, doc: &serde_json::Value) -> Response {
    let rev = doc["revision"].as_u64().unwrap_or_default();
    // Remote profiles and local bindings advance independently.
    let remote = doc.get("authority_node_id").is_some();
    let tag = if remote {
        use sha2::Digest;
        format!("\"{:x}\"", sha2::Sha256::digest(serde_json::to_vec(doc).unwrap()))
    } else {
        format!("\"{rev}\"")
    };
    let unchanged = (!remote && query == Some(rev)) || h.get_all("if-none-match").iter()
        .filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).map(str::trim)
        .any(|v| v == "*" || v.strip_prefix("W/").unwrap_or(v) == tag);
    let mut response = if unchanged {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        Json(doc).into_response()
    };
    response.headers_mut().insert("etag", tag.parse().unwrap());
    response.headers_mut().insert("x-kode-revision", rev.into());
    response
}

pub(super) async fn workbench_document(State(hub): State<Arc<Hub>>, h: HeaderMap, Path(key): Path<String>, Query(q): Query<DocumentQuery>) -> Result<Response> {
    admin(&hub, &h)?;
    document_key(&key)?;
    let respond = |doc: &serde_json::Value| document_response(&h, q.if_none_match_rev, doc);
    if key == super::super::delegation_roles::KEY {
        return Ok(respond(&super::super::delegation_roles::document(&hub).await?));
    }
    if key == "agents" && super::super::agent_authority::node(&hub)?.is_some() {
        return Ok(respond(&super::super::agent_authority::document(&hub).await?));
    }
    let doc = hub.store.shared_document(&key)?;
    if key == "workspaces" && doc["value"].is_null() {
        return Ok(respond(&tokio::task::spawn_blocking(move || { let _gate = hub.gate.lock(); super::super::workspaces::ensure(&hub) }).await.map_err(anyhow::Error::from)??));
    }
    if key == "agents" {
        let rev = doc["revision"].as_u64();
        let probe = respond(&json!({"revision":rev}));
        if probe.status() == StatusCode::NOT_MODIFIED { return Ok(probe); }
        return Ok(respond(&super::super::agents::local_execution_document(&hub)?));
    }
    Ok(respond(&doc))
}

#[test]
fn document_validators() {
    let mut headers = HeaderMap::new();
    let doc = json!({"revision":7,"value":{}});
    assert_eq!(document_response(&headers, Some(6), &doc).status(), StatusCode::OK);
    assert_eq!(document_response(&headers, Some(7), &doc).status(), StatusCode::NOT_MODIFIED);
    headers.insert("if-none-match", "\"6\", W/\"7\"".parse().unwrap());
    let response = document_response(&headers, None, &doc);
    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(response.headers()["etag"], "\"7\"");
    assert_eq!(response.headers()["x-kode-revision"], "7");
    // An authority can edit profiles without changing this host's binding revision.
    let mut remote = json!({"revision":7,"authority_node_id":"peer","value":{"profiles":[]}});
    let first = document_response(&headers, Some(7), &remote);
    assert_eq!(first.status(), StatusCode::OK);
    headers.insert("if-none-match", first.headers()["etag"].clone());
    assert_eq!(document_response(&headers, Some(7), &remote).status(), StatusCode::NOT_MODIFIED);
    remote["value"]["profiles"] = json!([{"id":"new"}]);
    assert_eq!(document_response(&headers, Some(7), &remote).status(), StatusCode::OK);
    remote["revision"] = json!(8);
    assert_eq!(document_response(&headers, Some(8), &remote).status(), StatusCode::OK);
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DocumentUpdate { expected_revision: u64, value: serde_json::Value }

/// `pa_identity::project_scene` derives the mobile wallpaper fields from this
/// one preference. Other session-index churn (tab/agent/workspace writes) must
/// not wake the relay document sync.
fn scene_mode(value: &serde_json::Value) -> Option<String> {
    value
        .pointer("/presentation/interface/avatarBackground")?
        .as_str()
        .map(str::to_owned)
}
fn shared_scene_mode(hub: &super::super::Hub) -> Option<String> {
    hub.store
        .shared_document("session-index")
        .ok()
        .and_then(|doc| scene_mode(&doc["value"]))
}

pub(super) async fn save_workbench_document(State(hub): State<Arc<Hub>>, h: HeaderMap, Path(key): Path<String>, Json(update): Json<DocumentUpdate>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?; document_key(&key)?;
    if key == super::super::delegation_roles::KEY {
        let _guard = hub.gate.lock();
        super::super::agent_authority::require_local_owner(&hub)?;
        let roles = super::super::delegation_roles::validate(&update.value)?;
        let (_, roster) = super::super::bots::roster(&hub)?;
        let previous = super::super::delegation_roles::all(&hub.store.document(&key)?)?;
        super::super::delegation_roles::validate_bot_references(&roles, &roster, None, Some(&previous))?;
        let normalized = json!({"version": 1, "roles": roles});
        return Ok(Json(hub.store.save_document(&key, update.expected_revision, normalized)?));
    }
    if key == "workspaces" {
        let worker = hub.clone();
        let (saved, added) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            super::super::workspaces::validate(&update.value)?;
            let old = worker.store.document("workspaces")?;
            let before = super::super::session_lifecycle::archive_ids(&old["value"]);
            let added = super::super::session_lifecycle::archive_ids(&update.value)
                .iter().any(|id| !before.contains(id));
            let saved = super::super::session_lifecycle::save_workspace_archive(&worker, update.expected_revision, update.value)?;
            Ok((saved, added))
        }).await.map_err(anyhow::Error::from)??;
        if added {
            super::super::session_lifecycle::settle_after_completion(&hub).await;
        }
        return Ok(Json(saved));
    }
    if key == "agents" {
        return Ok(Json(tokio::task::spawn_blocking(move || { let _gate=hub.gate.lock(); super::super::agents::save(&hub,update.expected_revision,update.value) }).await.map_err(anyhow::Error::from)??));
    }
    if key == "session-index" {
        // The wallpaper toggle is written here, not through PUT /pa/config.
        // Mirror its decorated PA config to the relay only when that mode
        // actually changed, so mobile sees name/avatar/wallpaper updates.
        let before = shared_scene_mode(&hub);
        let saved = hub.store.save_document(&key, update.expected_revision, update.value)?;
        if before != shared_scene_mode(&hub) {
            if let Some(ctx) = hub.ctx.upgrade() {
                tokio::spawn(async move { super::super::pa_home::sync(&ctx, &hub).await });
            }
        }
        return Ok(Json(saved));
    }
    Ok(Json(hub.store.save_document(&key, update.expected_revision, update.value)?))
}
pub(super) async fn agent_authority(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(json!({"node_id":super::super::agent_authority::node(&hub)?})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AgentAuthority { node_id: String }
pub(super) async fn set_agent_authority(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<AgentAuthority>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    super::super::agent_authority::enroll(&hub, &input.node_id)?;
    Ok(Json(json!({"node_id":input.node_id})))
}
pub(super) async fn agent_bindings(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::agent_authority::bindings(&hub)?))
}
pub(super) async fn save_agent_bindings(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<DocumentUpdate>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::agent_authority::save_bindings(&hub, input.expected_revision, input.value)?))
}
pub(super) async fn agent_catalog(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<super::super::agents::Catalog>> {
    admin(&hub,&h)?;
    Ok(Json(super::super::agents::execution_catalog(&hub).await?))
}
pub(super) async fn bot_roster(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    tokio::task::spawn_blocking(move || desktop_bot_roster(&hub))
        .await.map_err(|e| Error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

#[derive(Deserialize)]
pub(super) struct BotOwnerQuery {
    session_id: String,
}

pub(super) async fn bot_session_owner(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<BotOwnerQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let bot = super::super::ext::session_tools::session_owner(&hub, &query.session_id)?;
    Ok(Json(json!({"bot_id":bot.map(|bot| bot.id)})))
}

fn desktop_bot_roster(hub: &Hub) -> Result<Json<serde_json::Value>> {
    let (revision, roster) = super::super::bots::roster(hub)?;
    // Front ends that run a bot outside the GUI runtime (dsh) send this text
    // themselves; one formatter keeps every runtime's persona identical.
    let personas: serde_json::Map<String, serde_json::Value> = roster.bots.iter().map(|bot| (bot.id.clone(), json!(bot.persona_prompt()))).collect();
    let voices = hub.store.document("bot-voice").unwrap_or_default();
    let connectors = hub.store.document("bot-connectors").unwrap_or_default();
    let prompt_documents = json!({"voice":voices["value"].is_object(),"connectors":connectors["value"].is_object()});
    let effective_prompts: serde_json::Map<String, serde_json::Value> = roster.bots.iter()
        .map(|bot| (bot.id.clone(), json!(super::super::bot_prompt::effective_prompt_from_docs(bot, &voices, &connectors))))
        .collect();
    let index_doc = hub.store.shared_document("session-index").unwrap_or_default();
    let runtime_snaps = hub.ctx.upgrade().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let alias_graph = super::super::bot_prompt::build_session_aliases(&index_doc, &runtime_snaps);
    let (main_aliases, adopted_aliases) = super::super::bot_prompt::roster_session_maps(&roster, &alias_graph);
    let root = roster.root();
    let workspaces: serde_json::Map<String, serde_json::Value> = roster.bots.iter().map(|bot| (bot.id.clone(), json!(bot.workspace(&root)))).collect();
    let homes: serde_json::Map<String, serde_json::Value> = roster.bots.iter().map(|bot| (bot.id.clone(), json!(bot.home(&root)))).collect();
    let mut bots = bots_with_unread(hub, &roster)?;
    let avatars = super::super::session_visibility::AvatarImages::configured();
    for (row, bot) in bots.iter_mut().zip(&roster.bots) {
        row["avatar_image"] = json!(bot.avatar.as_deref().and_then(|a| avatars.resolve(a).1));
    }
    Ok(Json(json!({"revision":revision,"bots":bots,"persona_prompts":personas,"effective_prompts":effective_prompts,"orchestration_prompt":super::super::bot_prompt::orchestration_prompt(),"prompt_documents":prompt_documents,"main_aliases":main_aliases,"adopted_aliases":adopted_aliases,"workspaces":workspaces,"homes":homes,"adopted":roster.adopted,"quiet_hours":roster.quiet_hours,"root":root,"default_root":super::super::bots::default_root()})))
}
/// Only display fields cross the mobile setup channel, not desktop prompts,
/// workspace paths, policies or inline image bytes.
pub(crate) fn mobile_bot_roster(hub: &Hub) -> anyhow::Result<serde_json::Value> {
    let (revision, roster) = super::super::bots::roster(hub)?;
    let avatars = super::super::session_visibility::AvatarImages::configured();
    let bots: Vec<_> = roster.bots.iter().map(|bot| {
        let (avatar, image) = bot.avatar.as_deref().map(|a| avatars.resolve(a)).unwrap_or_default();
        json!({
            "id": bot.id, "name": bot.name, "tagline": bot.tagline, "banner": bot.banner,
            "backend_key": bot.backend_key, "avatar": avatar, "avatar_image": image,
        })
    }).collect();
    Ok(json!({"revision":revision,"bots":bots}))
}

fn bots_with_unread(hub: &Hub, roster: &super::super::bots::Roster) -> Result<Vec<serde_json::Value>> {
    let unread = super::super::ext::attention::unread(hub)?;
    let routing = super::super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
    Ok(roster.bots.iter().map(|bot| {
        let mut value = json!(bot);
        let workspaces = routing.inferred_workspaces(bot);
        let scopes: std::collections::BTreeSet<_> = workspaces.iter().filter_map(|row| row.project_scope.as_deref()).collect();
        value["inferred_workspaces"] = json!(workspaces);
        value["inferred_project_scopes"] = json!(scopes);
        value["notification_unread"] = json!(unread.get(&bot.id).copied().unwrap_or(0));
        value
    }).collect())
}
pub(super) async fn change_bots(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(body): Json<serde_json::Value>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    if matches!(body["action"].as_str(), Some("onboarding_status" | "apply_team")) {
        return Ok(Json(super::super::onboarding::run(&hub, body)?));
    }
    if body["action"] == "notify_main" {
        let id = body["id"].as_str().ok_or_else(|| Error(StatusCode::BAD_REQUEST, "partner ID required".into()))?;
        let (bot, _) = super::super::bots::resolve(&hub, id)?;
        let Some(main) = bot.main_session else { return Ok(Json(json!({"synced":false}))); };
        let Some(ctx) = hub.ctx.upgrade().filter(|_| main.runtime == "dsh") else {
            return Ok(Json(json!({"synced":false})));
        };
        let reply = ctx.runtimes.request(
            "dsh", Some(&main.session_id), "bot_config_sync",
            json!({"bot_id":id,"session_id":main.session_id}),
            &format!("bot-config-{}", uuid::Uuid::new_v4().simple()),
        ).await?;
        return Ok(Json(reply));
    }
    let change = super::super::bots::change_request(&hub, body).await?;
    let mut result = json!({"bots":bots_with_unread(&hub, &change.roster)?});
    if let Some(id) = change.saved_id {
        result["saved_id"] = json!(id);
        result["revision"] = json!(change.revision);
    }
    if !change.warnings.is_empty() {
        result["warnings"] = json!(change.warnings);
    }
    Ok(Json(result))
}
pub(super) async fn change_agent(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(command): Json<super::super::agents::Change>) -> Result<Json<super::super::agents::Catalog>> {
    admin(&hub,&h)?;
    Ok(Json(tokio::task::spawn_blocking(move || { let _gate=hub.gate.lock();super::super::agents::change(&hub,command) }).await.map_err(anyhow::Error::from)??))
}
#[derive(Deserialize)]
pub(super) struct WorkspaceNode { node_id: Option<String> }
pub(super) async fn workspaces(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<WorkspaceNode>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(hub.workspace(query.node_id.as_deref().unwrap_or(""), super::super::workspaces::Command::List).await?))
}
#[derive(Deserialize)]
pub(super) struct WorkspaceChange { node_id: Option<String>, #[serde(flatten)] command: super::super::workspaces::Command }
pub(super) async fn change_workspace(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<WorkspaceChange>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(hub.workspace(input.node_id.as_deref().unwrap_or(""),input.command).await?))
}
pub(super) async fn workspace_hosts(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(json!({"local_node_id":hub.node_id(),"hosts":hub.peers().iter().map(|peer| json!({"node_id":peer.node_id,"ssh_host":peer.ssh.as_ref().map(|ssh| &ssh.host),"ssh_port":peer.ssh.as_ref().map(|ssh| ssh.port)})).collect::<Vec<_>>()})))
}
pub(super) async fn workbench_sessions(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    Ok(Json(super::super::session_catalog::federated(hub).await?))
}
#[derive(Deserialize)]
pub(super) struct WorkbenchCatalogQuery {
    view: Option<String>,
}
pub(super) async fn workbench_catalog(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<WorkbenchCatalogQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let state_path = std::env::var_os("KODE_GUI_STATE_PATH").map(std::path::PathBuf::from)
        .or_else(|| dirs::config_dir().map(|path| path.join("kode/state.json")));
    let mut state = match state_path {
        Some(path) => match tokio::fs::read(path).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|error| Error(StatusCode::INTERNAL_SERVER_ERROR, format!("cannot read Kode saved state: {error}")))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
            Err(error) => return Err(Error(StatusCode::INTERNAL_SERVER_ERROR, format!("cannot read Kode saved state: {error}"))),
        }, None => serde_json::json!({}),
    };
    if query.view.as_deref() == Some("endpoints") {
        // GUI adds and removes endpoints in state.json before the open-tab
        // snapshot is replicated. Use that live list when present.
        let endpoints = match state.get("endpoints") {
            Some(rows) => rows.clone(),
            None => hub.store.shared_document("session-index")?
                .pointer("/value/gui/endpoints").cloned().unwrap_or_default(),
        };
        return Ok(Json(json!({"endpoints": endpoints.as_array().map(Vec::as_slice).unwrap_or_default()})));
    }
    let document = hub.store.shared_document("session-index")?;
    if let Some(gui) = document.pointer("/value/gui").and_then(|value| value.as_object()) {
        if let Some(state) = state.as_object_mut() { for (key, value) in gui { state.insert(key.clone(), value.clone()); } }
    }
    let mut tabs=state["tabs"].as_array().cloned().unwrap_or_default();
    // Local callers need the whole catalog. Rebuilding it for each 48 KiB
    // peer page repeatedly read the same database and held the global gate.
    let catalog_hub = hub.clone();
    let native_tabs = tokio::task::spawn_blocking(move || super::super::session_catalog::local_all(&catalog_hub)).await.map_err(anyhow::Error::from)??;
    fn identity(row: &serde_json::Value) -> (&serde_json::Value, &serde_json::Value) {
        (&row["backend_key"], &row["session_id"])
    }
    let mut local_tabs = std::collections::HashMap::new();
    for (index, row) in tabs.iter().enumerate().filter(|(_, row)| row["endpoint_id"].is_null() || row["endpoint_id"]["kind"] == "local") {
        let (backend, session) = identity(row);
        local_tabs.entry((backend.clone(), session.clone())).or_insert(index);
    }
    for tab in native_tabs {
        let (backend, session) = identity(&tab);
        if let Some(&index) = local_tabs.get(&(backend.clone(), session.clone())) {
            if let (Some(row),Some(native))=(tabs[index].as_object_mut(),tab.as_object()){row.extend(native.clone());}
        } else {tabs.push(tab);}
    }
    let workspace_document=hub.store.shared_document("workspaces")?;
    let mut archived = super::super::session_catalog::ArchiveLookup::new(&workspace_document);
    let mut native_sessions = std::collections::HashMap::new();
    for row in document.pointer("/value/native_sessions").and_then(serde_json::Value::as_array).into_iter().flatten() {
        native_sessions.entry(identity(row)).or_insert(row);
    }
    tabs.retain(|tab| {
        if !tab["endpoint_id"].is_null() && tab["endpoint_id"]["kind"]!="local" {return true}
        let native = native_sessions.get(&identity(tab));
        let id=tab["dsh_session_id"].as_str().or_else(||native.and_then(|row|row["dsh_session_id"].as_str()));
        !archived.contains_tab(tab) && !id.is_some_and(|id| archived.contains_id(id))
    });
    // This catalog is for saved tabs and their historic backend keys. Agent
    // selection has its own endpoint and requires the controlling node online.
    let agents = super::super::agents::catalog(&hub)?;
    let backends = serde_json::to_value(&agents.backends).map_err(anyhow::Error::from)?;
    Ok(Json(serde_json::json!({"node_id":hub.node_id(),"tabs":tabs,"endpoints":state.get("endpoints").cloned().unwrap_or(serde_json::json!([])),"session_titles":state.get("session_titles").cloned().unwrap_or(serde_json::json!({})),"backends":backends,"agent_ids":agents.ids})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SavedTranscript { backend_key: String, session_id: String, cwd: String, limit: Option<usize>, tail_bytes: Option<usize>, before: Option<i64> }
pub(super) async fn workbench_transcript(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<SavedTranscript>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_id(&input.session_id) || !std::path::Path::new(&input.cwd).is_absolute() { return Err(Error(StatusCode::BAD_REQUEST, "invalid saved session".into())); }
    let catalog = super::super::agents::catalog(&hub)?;
    let bound = super::super::agents::bound_backend(&catalog, &input.backend_key, &input.session_id).transpose()?;
    let mut config = bound.or_else(|| catalog.history_backend(&input.backend_key));
    if config.is_none() && kode_core::session::jsonl_tail::Backend::from_backend_key(&input.backend_key).is_none() {
        // An unbound CLI thread may have just been found through Agent discovery.
        config = super::super::agents::execution_catalog(&hub).await.ok()
            .and_then(|agents| agents.backends.get(agents.canonical_key(&input.backend_key)).cloned());
    }
    let protocol = config.as_ref().map(|config| config.protocol_key(&input.backend_key)).unwrap_or(&input.backend_key);
    let backend = kode_core::session::jsonl_tail::Backend::from_backend_key(protocol).ok_or_else(|| Error(StatusCode::BAD_REQUEST, "unsupported transcript format".into()))?;
    let messages = tokio::task::spawn_blocking(move || -> anyhow::Result<serde_json::Value> {
        let (limit,tail_bytes)=(input.limit.unwrap_or(80).clamp(1,1000),input.tail_bytes.unwrap_or(8*1024*1024).clamp(4096,64*1024*1024));
        if let Some(path) = kode_core::session::jsonl_tail::resolve_transcript_path(backend, std::path::Path::new(&input.cwd), &input.session_id) {
            return super::super::transcript::recent_before(&path,limit,tail_bytes,input.before);
        }
        let Some(path) = kode_core::session::jsonl_tail::find_compressed_codex_session(backend, &input.session_id) else { return Ok(json!({"messages":[],"available":false})); };
        super::super::transcript::recent_compressed_before(&path,limit,tail_bytes,input.before)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(messages))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TranscriptCheckItem {
    #[serde(default)]
    backend_key: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TranscriptCheckBatch {
    tabs: Vec<TranscriptCheckItem>,
    #[serde(default)]
    tail_bytes: Option<usize>,
}
/// Batch transcript availability check for sidebar directory projection:
/// loads the agent catalog once and probes files with `available_uncompressed` /
/// `available_compressed` so archived `.jsonl.zst` rollouts do not decompress to EOF.
pub(super) async fn workbench_transcripts_check(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<TranscriptCheckBatch>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if input.tabs.is_empty() {
        return Ok(Json(json!({"available": []})));
    }
    let catalog = super::super::agents::catalog(&hub)?;
    let mut execution = None;
    let mut resolved = Vec::with_capacity(input.tabs.len());
    for tab in input.tabs {
        let (Some(backend_key), Some(session_id), Some(cwd)) =
            (tab.backend_key, tab.session_id, tab.cwd)
        else {
            resolved.push(None);
            continue;
        };
        if backend_key.is_empty() || !valid_id(&session_id) || !std::path::Path::new(&cwd).is_absolute() {
            resolved.push(None);
            continue;
        }
        let bound = super::super::agents::bound_backend(&catalog, &backend_key, &session_id)
            .transpose()
            .ok()
            .flatten();
        let mut config = bound.or_else(|| catalog.history_backend(&backend_key));
        if config.is_none()
            && kode_core::session::jsonl_tail::Backend::from_backend_key(&backend_key).is_none()
        {
            if execution.is_none() {
                execution = Some(super::super::agents::execution_catalog(&hub).await.ok());
            }
            if let Some(Some(agents)) = execution.as_ref() {
                config = agents
                    .backends
                    .get(agents.canonical_key(&backend_key))
                    .cloned();
            }
        }
        let protocol = config
            .as_ref()
            .map(|cfg| cfg.protocol_key(&backend_key))
            .unwrap_or(&backend_key);
        let backend = kode_core::session::jsonl_tail::Backend::from_backend_key(protocol);
        resolved.push(backend.map(|b| (b, cwd, session_id)));
    }
    let tail_bytes = input.tail_bytes.unwrap_or(4096).clamp(4096, 64 * 1024 * 1024);
    let available = tokio::task::spawn_blocking(move || {
        super::super::transcript::check_batch(&resolved, tail_bytes)
    })
    .await
    .map_err(anyhow::Error::from)?;
    Ok(Json(json!({"available": available})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NativeTitle {
    backend_key: String,
    session_id: String,
    cwd: String,
    title: String,
}
pub(super) async fn workbench_native_title(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<NativeTitle>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_id(&input.session_id) || matches!(input.session_id.as_str(), "." | "..") || !std::path::Path::new(&input.cwd).is_absolute() {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid saved session".into()));
    }
    let title = input.title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 512 {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid session title".into()));
    }
    let catalog = super::super::agents::catalog(&hub)?;
    let key = catalog.canonical_key(&input.backend_key);
    let cwd = std::path::Path::new(&input.cwd);
    use kode_core::session::jsonl_tail::Backend;
    let updated = match super::super::agents::resolve(&catalog, key, Some(&input.session_id)) {
        Ok(config) if Backend::from_backend_key(config.protocol_key(key)).is_some() =>
            super::super::native_title::persist(&config, key, cwd, &input.session_id, &title).await?,
        Err(_) if !catalog.backends.contains_key(key) => {
            // Historical file-backed sessions can outlive their configured launch profile.
            let Some(backend) = Backend::from_backend_key(key).filter(|b| !b.is_codex_family()) else {
                return Ok(Json(json!({"supported":false})));
            };
            super::super::native_title::persist_metadata(backend, cwd, &input.session_id, &title).await?
        }
        Ok(_) => return Ok(Json(json!({"supported":false}))),
        Err(error) => return Err(error.into()),
    };
    Ok(Json(json!({"supported":true,"updated":updated})))
}

#[cfg(test)]
mod transcript_tests {
    use super::*;

    #[test]
    fn transcript_check_batch_accepts_null_and_missing_tab_fields() {
        let batch: TranscriptCheckBatch = serde_json::from_value(json!({
            "tabs": [
                {"backend_key": "codex", "session_id": null, "cwd": "/tmp"},
                {"backend_key": null, "cwd": null},
                {"backend_key": "tclaude", "session_id": "abc", "cwd": "/tmp"}
            ],
            "tail_bytes": 4096
        })).unwrap();
        assert_eq!(batch.tabs.len(), 3);
        assert!(batch.tabs[0].session_id.is_none());
        assert!(batch.tabs[1].backend_key.is_none());
        assert_eq!(batch.tabs[2].session_id.as_deref(), Some("abc"));
    }
}

#[cfg(test)]
mod scene_sync_tests {
    use super::*;
    use axum::routing::{get, post};
    use std::{path::Path, time::Duration};

    fn fixture(base: &Path) -> (Arc<crate::Ctx>, Arc<Hub>) {
        let ctx = crate::build_test_ctx(crate::Config::default(), "fixture".into());
        let hub = Hub::open(
            super::super::super::Config {
                node_id: "pa-scene-sync".into(),
                database: base.join("test.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        (ctx, hub)
    }

    fn headers() -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("authorization", "Bearer fixture".parse().unwrap());
        h
    }

    fn index(background: &str, native: bool) -> serde_json::Value {
        json!({
            "version": 1,
            "presentation": {"interface": {"avatarBackground": background}},
            "native_sessions": if native { json!([{"session_id": "other"}]) } else { json!([]) }
        })
    }

    async fn save(hub: &Arc<Hub>, revision: u64, value: serde_json::Value) {
        let result = save_workbench_document(
            State(hub.clone()),
            headers(),
            Path("session-index".to_owned()),
            Json(DocumentUpdate { expected_revision: revision, value }),
        )
        .await;
        assert!(result.is_ok(), "session-index write was rejected");
    }

    #[test]
    fn scene_mode_only_tracks_the_wallpaper_toggle() {
        assert_eq!(scene_mode(&index("off", false)).as_deref(), Some("off"));
        assert_eq!(scene_mode(&index("motion", true)).as_deref(), Some("motion"));
        assert_eq!(scene_mode(&json!({"version": 1})), None);
        assert_eq!(scene_mode(&json!({"presentation": {"interface": {}}})), None);
        assert_eq!(scene_mode(&json!({"presentation": {"interface": {"avatarBackground": 1}}})), None);
    }

    /// The DSH wallpaper toggle writes session-index, not /api/v1/pa/config.
    /// Its decorated PA config (name + gallery/custom avatar + wallpaper) must
    /// reach the relay's config document without waiting for a config edit.
    #[tokio::test]
    async fn wallpaper_toggle_mirrors_custom_identity_to_the_relay() {
        use crate::messaging::pa_home;
        let captured: Arc<parking_lot::Mutex<Vec<serde_json::Value>>> = Arc::new(Default::default());
        let captured_post = captured.clone();
        let app = axum::Router::new()
            .route(
                "/api/v1/pa/document-sync",
                get(|| async { Json(json!({})) }).post(move |Json(body): Json<serde_json::Value>| {
                    let captured_post = captured_post.clone();
                    async move {
                        captured_post.lock().push(body.clone());
                        Json(body)
                    }
                }),
            )
            .route("/api/v1/pa/rehydrate", post(|| async { Json(json!({"ok": true})) }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        let tmp = tempfile::tempdir().unwrap();
        let (ctx, hub) = fixture(tmp.path());
        let dir = pa_home::ensure_pa_home(&hub).unwrap();
        let mut c = pa_home::config(&dir).unwrap();
        c["name"] = json!("智姬");
        c["avatar"] = json!("gallery/Kode娘");
        pa_home::persist(&dir, &c).unwrap();
        hub.store.save_document("session-index", 0, index("still", false)).unwrap();

        let cloud_cfg = tmp.path().join("cloud.json");
        std::fs::write(
            &cloud_cfg,
            json!({
                "installation_id": "pa-scene-sync",
                "active_backend_id": "relay",
                "backends": [{
                    "id": "relay", "name": "test",
                    "server_url": format!("http://127.0.0.1:{port}"),
                    "kind": "account_relay",
                    "account": {
                        "issuer": "https://id.example.com", "user_id": "user",
                        "access_token": "pa-token", "refresh_token": "r",
                        "expires_at": crate::now_ms() + 3_600_000
                    }
                }]
            }).to_string(),
        ).unwrap();
        let _manager = crate::cloud_sync::CloudSyncManager::isolated_for_test(ctx, cloud_cfg);

        // A custom inline avatar also has to survive the projection.
        c["avatar"] = json!("data:image/png;base64,YQ==");
        pa_home::persist(&dir, &c).unwrap();
        save(&hub, 1, index("off", false)).await;
        for _ in 0..100 {
            if !captured.lock().is_empty() { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let payload = captured.lock().first().cloned().expect("wallpaper toggle must mirror config");
        let config = &payload["config"];
        assert_eq!(config["name"], "智姬");
        assert_eq!(config["avatar"], "data:image/png;base64,YQ==");
        assert_eq!(config["avatar_image"]["id"].as_str().unwrap().len(), 32);
        assert_eq!(config["background_display"], "off");
        assert!(config["background_image"].is_null());

        // Unrelated session-index churn must not wake the document sync.
        save(&hub, 2, index("off", true)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(captured.lock().len(), 1);
        server.abort();
    }
}
