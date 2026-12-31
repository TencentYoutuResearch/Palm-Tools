use super::*;

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ProfileInput {
    #[serde(default)]
    pub(super) replace_dod: bool,
    #[serde(default, alias = "version")]
    pub(super) expected_version: Option<i64>,
    pub(super) taste_meta: Option<kode_relay_protocol::PaTasteMeta>,
    pub(super) taste_slots: Option<PaTasteProfile>,
    pub(super) dod_rules: Option<Vec<PaDodRule>>,
    pub(super) private_scopes: Option<Vec<PaPrivateScope>>,
}

pub(crate) async fn profile(
    Extension(ctx): Extension<Arc<Ctx>>,
) -> Result<Json<PaCognitiveProfile>, ApiError> {
    let local = LocalStore::open(&ctx)?;
    let mut profile = sync_profile(&ctx, &local.store).await?;
    profile.auto_audit_on_delivery = local.hub.as_deref().is_some_and(delivery_audit::enabled);
    Ok(Json(profile))
}

#[cfg(test)]
pub(crate) fn read_cached_profile(ctx: &Ctx) -> PaCognitiveProfile {
    let local = LocalStore::open(ctx).unwrap();
    load(&local.store).unwrap().1.profile
}

/// Session ids the owner marked private in the PA cognitive profile. The host
/// publishes these to the DSH digest catalog so private turns never leave the
/// client; the host re-checks the full scope list before admitting anything.
pub(in crate::messaging) fn private_session_ids(hub: &Hub) -> Vec<String> {
    use kode_relay_protocol::PaPrivateScopeKind;
    let mut ids: Vec<_> = INCOGNITO_SESSIONS.read().iter().cloned().collect();
    if let Ok((_, state)) = load(&hub.store) {
        if !state.profile.private_scopes.is_empty() {
            let routing = super::super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
            for scope in state.profile.private_scopes {
                if scope.pa_private && scope.scope_kind == PaPrivateScopeKind::Session {
                    ids.extend(routing.session_aliases(&scope.scope_id));
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    ids
}

/// Last-resort gate for host-side memory pipelines (auto digest, user norms).
/// Unlike the catalog list this also covers private workspaces.
pub(in crate::messaging) fn private_host_session(
    hub: &Hub,
    aliases: &[String],
    workspace: &str,
) -> bool {
    if aliases.iter().any(|id| is_incognito(id)) { return true; }
    let Ok((_, state)) = load(&hub.store) else {
        return false;
    };
    aliases.iter().any(|id| private(&state.profile, id, id, workspace))
}

pub(super) async fn sync_profile(ctx: &Ctx, store: &super::super::store::Store) -> Result<PaCognitiveProfile, ApiError> {
    use crate::cloud_sync::CloudSyncManager;
    let _write = WRITES.lock().await;
    let (mut revision, mut state) = load(store)?;
    let account = CloudSyncManager::pa_profile_account(ctx);
    if account.is_some() && state.relay_profile_account.as_ref().is_some_and(|bound| Some(bound) != account.as_ref()) {
        return Err(ApiError::Conflict("PA profile belongs to another relay account".into()));
    }
    let Some((device, cloud)) = CloudSyncManager::pa_view::<PaCognitiveProfile>(ctx, "profile").await else {
        return Ok(state.profile);
    };
    let Some(account) = account.filter(|account| Some(account) == CloudSyncManager::pa_profile_account(ctx).as_ref()) else {
        return Ok(state.profile);
    };
    let newly_bound = state.relay_profile_account.is_none();
    state.relay_profile_account = Some(account.clone());
    if cloud.version == 0 && state.relay_profile_version.is_none() && state.dirty_profile_ops.is_empty()
        && !state.profile.private_scopes.is_empty()
    {
        state.dirty_profile_ops.push_back(ProfileInput {
            replace_dod: false,
            expected_version: Some(0),
            taste_meta: None,
            taste_slots: None,
            dod_rules: None,
            private_scopes: Some(state.profile.private_scopes.clone()),
        });
        save(store, revision, &state)?;
        revision += 1;
    }
    let mut cloud = cloud;
    while let Some(op) = state.dirty_profile_ops.front() {
        if op.expected_version != Some(cloud.version) {
            tracing::warn!(expected = ?op.expected_version, actual = cloud.version, "PA profile update needs conflict resolution");
            break;
        }
        match CloudSyncManager::pa_profile_put(ctx, op, &account).await {
            Some((_, Ok(saved))) => {
                cloud = saved;
                state.dirty_profile_ops.pop_front();
                save(store, revision, &state)?;
                revision += 1;
            }
            _ => break,
        }
    }
    let before = state.profile.clone();
    let old_version = state.relay_profile_version;
    let can_apply_remote = state.dirty_profile_ops.front()
        .is_none_or(|op| op.expected_version != Some(cloud.version));
    if can_apply_remote && old_version.is_none_or(|version| cloud.version >= version) {
        state.relay_profile_version = Some(cloud.version);
        state.profile.version = cloud.version;
        state.profile.private_scopes = cloud.private_scopes.clone();
    }
    merge_profile(&mut state.profile, cloud, &device, &store.node_id);
    if newly_bound || state.profile != before || old_version != state.relay_profile_version {
        save(store, revision, &state)?;
        if let Some(hub) = ctx.node_hub.lock().upgrade() {
            if before.private_scopes != state.profile.private_scopes || before.episode_tombstones != state.profile.episode_tombstones {
                super::super::pa_home::refresh_rules(&hub);
                super::super::pa_git_sync::changed(&hub);
            }
        }
    }
    Ok(state.profile)
}

pub(super) fn merge_profile(
    local: &mut PaCognitiveProfile,
    cloud: PaCognitiveProfile,
    own_device: &str,
    local_node: &str,
) {
    let cutoff = (crate::now_ms() as i64)
        .saturating_sub(kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS);
    local.episode_tombstones.retain(|entry| entry.deleted_at_ms >= cutoff);
    for entry in cloud.episode_tombstones {
        if entry.deleted_at_ms < cutoff {
            continue;
        }
        let alias = serde_json::from_str::<(String, String, [u64; 2])>(&entry.episode_id)
            .ok()
            .filter(|(device, _, _)| device == own_device && device != local_node)
            .and_then(|(_, session, range)| serde_json::to_string(&(local_node, session, range)).ok())
            .map(|episode_id| kode_relay_protocol::PaEpisodeTombstone {
                episode_id,
                deleted_at_ms: entry.deleted_at_ms,
            });
        for entry in std::iter::once(entry).chain(alias) {
            if let Some(existing) = local.episode_tombstones.iter_mut()
                .find(|existing| existing.episode_id == entry.episode_id)
            {
                existing.deleted_at_ms = existing.deleted_at_ms.max(entry.deleted_at_ms);
            } else {
                local.episode_tombstones.push(entry);
            }
        }
    }
    local.episodes_cleared_before_ms =
        local.episodes_cleared_before_ms.max(cloud.episodes_cleared_before_ms);
}

pub(crate) async fn update_profile(
    Extension(ctx): Extension<Arc<Ctx>>,
    Json(input): Json<ProfileInput>,
) -> Result<Json<PaCognitiveProfile>, ApiError> {
    let local = LocalStore::open(&ctx)?;
    sync_profile(&ctx, &local.store).await?;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&local.store)?;
    let account = crate::cloud_sync::CloudSyncManager::pa_profile_account(&ctx);
    if let Some(account) = account {
        if state.relay_profile_account.as_ref().is_some_and(|bound| bound != &account) {
            return Err(ApiError::Conflict("PA profile belongs to another relay account".into()));
        }
        state.relay_profile_account = Some(account);
    }
    if input
        .expected_version
        .is_some_and(|expected| expected != state.profile.version)
    {
        return Err(ApiError::Conflict("PA profile version changed".into()));
    }
    if state.dirty_profile_ops.front().is_some_and(|op| {
        state.relay_profile_version.is_some_and(|version| op.expected_version != Some(version))
    }) {
        return Err(ApiError::Conflict("An offline PA profile edit conflicts with the relay".into()));
    }
    let mut op = input.clone();
    let relay_version = state.dirty_profile_ops.back().and_then(|op| op.expected_version)
        .map(|version| version + 1).or(state.relay_profile_version).unwrap_or(0);
    op.expected_version = Some(relay_version);
    // Legacy clients can still submit explicit rules. Never rebuild the retired profile.
    op.taste_meta=None;
    op.taste_slots=None;
    op.dod_rules=None;
    let rules = input.dod_rules.unwrap_or_default();
    if rules.iter().any(|r| {
        r.id.trim().is_empty() || r.task_type.trim().is_empty() || r.rule.trim().is_empty()
    })
    {
        return Err(ApiError::BadRequest(
            "PA rule text and identifiers are required".into(),
        ));
    }
    for scope in input.private_scopes.unwrap_or_default() {
        if scope.scope_id.trim().is_empty() {
            return Err(ApiError::BadRequest("private scope id is required".into()));
        }
        state.profile.private_scopes.retain(|existing| {
            existing.scope_kind != scope.scope_kind || existing.scope_id != scope.scope_id
        });
        state.profile.private_scopes.push(scope);
    }
    if let Some(hub)=local.hub.as_deref(){
        super::super::ext::pa_proxy::import_owner(hub,&rules,input.replace_dod,input.taste_slots.unwrap_or_default()).map_err(|e|fail(e.1))?;
    }
    state.dirty_profile_ops.push_back(op);
    state.profile.version += 1;
    save(&local.store,revision,&state)?;
    drop(_write);
    let hub = ctx.node_hub.lock().upgrade();
    if let Some(hub) = hub {
        let _ = super::super::pa_home::resource(&hub,"config",None);
        super::super::pa_home::refresh_rules(&hub);
        super::super::pa_git_sync::changed(&hub);
    }
    let mut profile = sync_profile(&ctx, &local.store).await?;
    profile.auto_audit_on_delivery = local.hub.as_deref().is_some_and(delivery_audit::enabled);
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
    Ok(Json(profile))
}

pub(crate) async fn delete_episode(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    delete_for(&ctx, Some(&id)).await
}

pub(crate) async fn delete_episodes(
    Extension(ctx): Extension<Arc<Ctx>>,
) -> Result<Json<Value>, ApiError> {
    delete_for(&ctx, None).await
}

pub(super) async fn delete_for(ctx: &Ctx, id: Option<&str>) -> Result<Json<Value>, ApiError> {
    let local = LocalStore::open(ctx)?;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&local.store)?;
    let now = crate::now_ms() as i64;
    if let Some(id) = id {
        let canonical_id: Option<String> = None;
        state.profile.episode_tombstones.retain(|entry| {
            entry.deleted_at_ms >= now.saturating_sub(kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS)
                && entry.episode_id != id
                && Some(&entry.episode_id) != canonical_id.as_ref()
        });
        for episode_id in std::iter::once(id.to_owned()).chain(canonical_id) {
            state.profile.episode_tombstones.push(kode_relay_protocol::PaEpisodeTombstone {
                episode_id,
                deleted_at_ms: now,
            });
        }
    } else {
        state.profile.episodes_cleared_before_ms =
            state.profile.episodes_cleared_before_ms.max(Some(now));
    }
    let deleted = 0;
    state.profile.version += 1;
    save(&local.store, revision, &state)?;
    if let Some(hub) = local.hub {
        super::super::pa_git_sync::changed(&hub);
    }
    Ok(Json(json!({"deleted": deleted})))
}

pub(in crate::messaging) fn private(
    profile: &PaCognitiveProfile,
    session: &str,
    runtime: &str,
    workspace: &str,
) -> bool {
    use kode_relay_protocol::PaPrivateScopeKind;
    profile.private_scopes.iter().any(|scope| {
        scope.pa_private
            && match scope.scope_kind {
                PaPrivateScopeKind::Session => {
                    scope.scope_id == session || scope.scope_id == runtime
                }
                PaPrivateScopeKind::Workspace if workspace.trim().is_empty() => false,
                PaPrivateScopeKind::Workspace => {
                    let root = std::path::Path::new(&scope.scope_id);
                    // An unresolved workspace identifier cannot prove that
                    // the current path lies outside the private workspace.
                    if !root.is_absolute() {
                        return true;
                    }
                    let cwd = std::path::Path::new(workspace);
                    cwd.starts_with(root)
                        || match (cwd.canonicalize(), root.canonicalize()) {
                            (Ok(cwd), Ok(root)) => cwd.starts_with(root),
                            _ => true,
                        }
                }
            }
    })
}
