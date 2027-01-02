use super::*;

use parking_lot::RwLock;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

pub(super) static INCOGNITO_SESSIONS: LazyLock<RwLock<HashSet<String>>> =
    LazyLock::new(Default::default);
static PRIVATE_DIRS: LazyLock<RwLock<HashMap<u64, tempfile::TempDir>>> =
    LazyLock::new(Default::default);
static OWNERS: LazyLock<RwLock<HashMap<u64, HashSet<String>>>> = LazyLock::new(Default::default);

pub(in crate::messaging) fn delivery_experience(
    hub: &Hub, sessions: &[&str], task: &str, verdict: &str, rounds: &Value, evidence: &str,
) -> std::result::Result<(), super::super::ext::Error> {
    let routing = super::super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
    let dirs = PRIVATE_DIRS.read();
    if sessions.iter().any(|id| {
        let cwd = routing.session_workspace(id).unwrap_or("");
        private_host_session(hub, &routing.session_aliases(id), cwd)
            || dirs.values().any(|dir| std::path::Path::new(cwd).starts_with(dir.path()))
    }) {
        return Ok(());
    }
    let round = rounds["rework_round"].as_u64().unwrap_or_default();
    let (event, reason, rule) = match verdict {
        "return" if round >= 2 => (
            "repeated-rework", "Two or more returns on the same task",
            "同一任务第二次返修后，定位设计边界并补上能复现问题的回归测试，再安排下一轮修改。",
        ),
        "pass" if round > 0 => {
            let returned = rounds["experience_category"].as_str().unwrap_or("delivery");
            if returned == "test" && evidence_category(evidence) == "test" {
                ("accepted-rework", "Acceptance restored after missing test evidence",
                 "交付前核对验收所需的回归测试，并附测试命令与结果。")
            } else {
                ("accepted-rework", "Acceptance restored after a delivery return",
                 "交付前按验收条件逐项核对，并为此前退回的缺项附上可复查证据。")
            }
        }
        _ => return Ok(()),
    };
    super::super::pa_home::mind::revise(
        hub, "SOP.md", &format!("{event}-{task}"), reason, rule, None, None, None,
    )
}

pub(in crate::messaging) fn evidence_category(evidence: &str) -> &'static str {
    let evidence = evidence.to_lowercase();
    if ["test", "测试"].iter().any(|term| evidence.contains(term)) {
        "test"
    } else {
        "delivery"
    }
}

pub(crate) fn register_incognito(id: u64, uuid: Option<&str>) {
    let mut owners = OWNERS.write();
    let keys = owners.entry(id).or_default();
    keys.extend([id.to_string(), format!("kode:runtime:gui:{id}")]);
    keys.extend(uuid.filter(|s| !s.is_empty()).map(str::to_owned));
    INCOGNITO_SESSIONS.write().extend(keys.iter().cloned());
}
pub(crate) fn is_incognito(id: &str) -> bool {
    INCOGNITO_SESSIONS.read().contains(id)
}

pub(crate) async fn incognito(
    Extension(ctx): Extension<Arc<Ctx>>,
) -> Result<Json<Value>, ApiError> {
    // Never use the durable dispatch reservation or PA system prompt here.
    let local = LocalStore::open(&ctx)?;
    let (_, state) = load(&local.store)?;
    let requested = state
        .default_backend_key
        .as_deref()
        .and_then(|s| s.split(':').next_back());
    let (key, _, model) = crate::mobile_setup::pa_backend(&ctx, requested).await?;
    let dir = tempfile::Builder::new()
        .prefix("kode-private-")
        .tempdir()
        .map_err(fail)?;
    let req=serde_json::from_value(json!({
        "cwd":dir.path(),
        "backend_key":key,"headless":true,"runtime":"headless","transport":"pty",
        "model":state.default_model.or(model),"reasoning_effort":state.default_reasoning_effort,
        "title":"Incognito","system_prompt":"Answer the current conversation only. Do not retrieve or retain personal preferences, memories, or prior conversations.",
        "incognito":true,"memory_disabled":true
    })).map_err(fail)?;
    let Json(dto) = crate::launch_session(ctx, req, true).await?;
    PRIVATE_DIRS.write().insert(dto.id, dir);
    Ok(Json(
        json!({"incognito_session_id":dto.id.to_string(),"backend_key":dto.backend_key,
        "pa_incognito":true, "incognito_runtime_session_id":format!("kode:runtime:gui:{}", dto.id),
        "model":dto.model,"reasoning_effort":dto.reasoning_effort}),
    ))
}

#[derive(Deserialize)]
pub(crate) struct PrivateInput {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<kode_relay_protocol::PaAttachmentRef>,
    #[serde(default)]
    text: String,
    mode: Option<String>,
}
pub(crate) async fn incognito_message(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u64>,
    Json(input): Json<PrivateInput>,
) -> Result<Json<Value>, ApiError> {
    if !OWNERS.read().contains_key(&id) || !ctx.sessions.lock().contains_key(&id) {
        return Err(ApiError::NotFound("Unknown private session".into()));
    }
    if (input.text.trim().is_empty() && input.attachments.is_empty()) || input.text.len() > 65536 {
        return Err(ApiError::BadRequest("Invalid text".into()));
    }
    if !input.attachments.is_empty() {
        with_private_root(id, |root| crate::attachments::validate(root, &input.attachments))??;
    }
    crate::hosted_sessions::post_input_route(
        Extension(ctx),
        Path(id.to_string()),
        Json(crate::InputReq {
            attachments: input.attachments,
            text: Some(input.text),
            bytes_b64: None,
            mode: input.mode,
        }),
    )
    .await?;
    Ok(Json(
        json!({"session_id":id.to_string(),"status":"dispatched"}),
    ))
}
pub(crate) async fn close_incognito(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u64>,
) -> Result<Json<Value>, ApiError> {
    let keys = OWNERS
        .write()
        .remove(&id)
        .ok_or_else(|| ApiError::NotFound("Unknown private session".into()))?;
    let _ = crate::delete_session(&ctx, id);
    ctx.bus.history.lock().remove(&id);
    PRIVATE_DIRS.write().remove(&id);
    INCOGNITO_SESSIONS.write().retain(|key| !keys.contains(key));
    Ok(Json(json!({"closed":true})))
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct PaCompactStatusPayload {
    compact_id: String,
    phase: String,
    seq: u64,
    at_ms: u64,
    summary: String,
}
pub(super) fn reconcile_tasks(ctx: &Ctx, hub: &Hub) -> String {
    let device = device_summary(ctx, hub.node_id());
    let active = |s: &str| {
        !matches!(
            s,
            "done" | "completed" | "cancelled" | "failed" | "closed" | "rejected"
        )
    };
    let mut rows: Vec<_> = device
        .active_contacts
        .iter()
        .filter(|c| active(&c.status))
        .map(|c| format!("{}: {} ({})", c.bot_name, c.summary, c.status))
        .collect();
    rows.extend(
        device
            .partner_tasks
            .iter()
            .filter(|t| !t.idle && active(t.status.as_deref().unwrap_or("")))
            .map(|t| format!("{}: {}", t.bot_name.as_deref().unwrap_or(""), t.label)),
    );
    rows.sort();
    rows.dedup();
    let count = super::super::ext::pa_proposals(hub, true).map_or(0, |p| p.len());
    format!("pending_proposals_count={count}\n{}", rows.join("\n"))
        .replace('<', "&lt;")
        .chars()
        .take(850)
        .collect()
}
pub(super) fn full_prompt(slice: &PaProfilePromptSlice, version: i64, tasks: &str) -> String {
    let data = json!(slice).to_string().replace('<', "\\u003c");
    format!("<pa-profile-full version=\"{version}\">{data}</pa-profile-full>\n<pa-task-reconcile>{tasks}</pa-task-reconcile>\n")
}
pub(super) fn publish_status(ctx: &Ctx, id: u64, state: &mut LocalState, phase: &str) {
    if let Some(status) = state.last_compact_summary.as_mut() {
        status.phase = phase.into();
        status.at_ms = crate::now_ms();
        ctx.bus.emit(crate::EventEnvelope::new(
            id,
            "pa.compact_status",
            json!(status),
        ));
    }
}
pub(super) async fn compact(
    ctx: &Arc<Ctx>,
    hub: &Hub,
    event: &crate::EventEnvelope,
) -> Result<(), ApiError> {
    let _dispatch = DISPATCH.lock().await;
    let id = event.session_id;
    let key = id.to_string();
    if is_incognito(&key) || active_session_id(ctx).as_deref() != Some(&key) {
        return Ok(());
    }
    let routing = super::super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
    let aliases = routing.session_aliases(&key);
    let cwd = routing
        .session_workspace(&key)
        .map(str::to_owned)
        .unwrap_or_default();
    if private_host_session(hub, &aliases, &cwd) {
        return Ok(());
    }
    let seq = event.seq.unwrap_or(event.ts);
    let compact_id = event.payload["compact_id"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{key}-{seq}"));
    let summary = reconcile_tasks(ctx, hub);
    {
        let _write = WRITES.lock().await;
        let (revision, mut state) = load(&hub.store)?;
        if state.pa_main_session_id.as_deref() != Some(&key)
            || state
                .last_compact_summary
                .as_ref()
                .is_some_and(|s| s.compact_id == compact_id)
        {
            return Ok(());
        }
        state.last_compact_seq = seq;
        state.last_compact_summary = Some(PaCompactStatusPayload {
            compact_id,
            seq,
            summary,
            ..Default::default()
        });
        state.pending_full_reinject = true;
        state.injected_profile_snapshot = None;
        state.injected_profile_version = 0;
        publish_status(ctx, id, &mut state, "compacting");
        save(&hub.store, revision, &state)?;
    }
    Ok(())
}
pub(crate) async fn reconcile(
    Extension(ctx): Extension<Arc<Ctx>>,
) -> Result<Json<Value>, ApiError> {
    let _dispatch = DISPATCH.lock().await;
    let local = LocalStore::open(&ctx)?;
    let hub = local.hub.ok_or_else(|| fail("Missing PA host"))?;
    let (_, state) = load(&hub.store)?;
    if !state.pending_full_reinject {
        return Ok(Json(json!(state.last_compact_summary)));
    }
    let key = state
        .pa_main_session_id
        .ok_or_else(|| fail("Missing PA conversation"))?;
    let id = key.parse().map_err(fail)?;
    let routing = super::super::memory_routing::Routing::new(&hub, &crate::resolve_memory_root());
    let cwd = routing
        .session_workspace(&key)
        .map(str::to_owned)
        .unwrap_or_default();
    if private_host_session(&hub, &routing.session_aliases(&key), &cwd) {
        return Err(ApiError::Conflict("Private conversation".into()));
    }
    let mut slice = PaProfilePromptSlice::capture(&state.profile, &hub.store);
    slice.documents = super::super::pa_home::prompt(&hub);
    let prompt = full_prompt(&slice, state.profile.version, &reconcile_tasks(&ctx, &hub));
    let result = crate::hosted_sessions::post_input_route(
        Extension(ctx.clone()),
        Path(key),
        Json(crate::InputReq {
            attachments: vec![],
            text: Some(prompt),
            bytes_b64: None,
            mode: Some("queue".into()),
        }),
    )
    .await;
    let _write = WRITES.lock().await;
    let (revision, mut state) = load(&hub.store)?;
    if result.is_ok() {
        state.pending_full_reinject = false;
        state.injected_profile_snapshot = Some(slice);
        state.injected_profile_version = state.profile.version;
        publish_status(&ctx, id, &mut state, "reinjected");
    } else {
        publish_status(&ctx, id, &mut state, "degraded");
    }
    save(&hub.store, revision, &state)?;
    result?;
    Ok(Json(json!(state.last_compact_summary)))
}

// Keep the read guard throughout I/O so a late chunk cannot recreate a closed TempDir.
fn with_private_root<T>(id: u64, f: impl FnOnce(&std::path::Path) -> T) -> Result<T, ApiError> {
    let dirs = PRIVATE_DIRS.read();
    let dir = dirs
        .get(&id)
        .ok_or_else(|| ApiError::NotFound("Unknown private session".into()))?;
    Ok(f(&dir.path().join("attachments")))
}

pub(crate) async fn private_upload(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u64>,
    headers: axum::http::HeaderMap,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if !crate::owner_request(&ctx, &headers) {
        return Err(ApiError::Forbidden("owner required".into()));
    }
    let (status, body) = tokio::task::spawn_blocking(move || {
        with_private_root(id, |root| {
            crate::attachments::receive_in(root, payload, std::time::SystemTime::now())
        })
    })
    .await
    .map_err(fail)??;
    Ok((StatusCode::from_u16(status).unwrap(), Json(body)))
}

pub(crate) async fn private_preview(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<u64>,
    headers: axum::http::HeaderMap,
    Json(file): Json<kode_relay_protocol::PaAttachmentRef>,
) -> Result<Json<Value>, ApiError> {
    use base64::Engine;
    if !crate::owner_request(&ctx, &headers) {
        return Err(ApiError::Forbidden("owner required".into()));
    }
    tokio::task::spawn_blocking(move || {
        with_private_root(id, |root| {
            crate::attachments::validate(root, std::slice::from_ref(&file))?;
            let data = std::fs::read(file.path).map_err(fail)?;
            Ok(Json(
                json!({"data":base64::engine::general_purpose::STANDARD.encode(data)}),
            ))
        })
    })
    .await
    .map_err(fail)??
}

#[tokio::test]
async fn private_attachment_lifetime() {
    let id = u64::MAX - 9;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("attachments/abcdefgh/a.png");
    PRIVATE_DIRS.write().insert(id, dir);
    let upload = || {
        with_private_root(id, |root| {
            crate::attachments::receive_in(
                root,
                json!({"upload_id":"abcdefgh","name":"a.png","size":1,"offset":0,"data":"YQ=="}),
                std::time::SystemTime::now(),
            )
        })
    };
    assert_eq!(upload().unwrap().0, 200);
    assert_eq!(std::fs::read(&path).unwrap(), b"a");
    let _privacy_guard = INCOGNITO_TEST_LOCK.lock().await;
    register_incognito(id, None);
    let ctx = crate::build_test_ctx(Default::default(), "test".into());
    let _ = close_incognito(Extension(ctx), Path(id)).await.unwrap();
    assert!(upload().is_err());
    assert!(!path.exists());
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn private_and_compact_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            crate::messaging::Config {
                node_id: "test".into(),
                database: dir.path().join("db"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let id = 99887766;
        let mut state = LocalState::default();
        state.pa_main_session_id = Some(id.to_string());
        state.injected_profile_snapshot = Some(Default::default());
        save(&hub.store, 0, &state).unwrap();
        let _privacy_guard = INCOGNITO_TEST_LOCK.lock().await;
        register_incognito(id, Some("incog-uuid"));
        assert!(is_incognito(&format!("kode:runtime:gui:{id}")));
        assert!(private_host_session(&hub, &["incog-uuid".into()], ""));
        observe(&hub, &ctx);
        for kind in ["message", "session.turn_finished"] {
            ctx.bus.emit(crate::EventEnvelope::new(
                id,
                kind,
                json!({"session_uuid":"incog-late","role":"user","text":"private test"}),
            ));
        }
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !is_incognito("incog-late") {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let (_, observed) = load(&hub.store).unwrap();
        assert!(observed.ledger.is_empty() && observed.profile.episodes.is_empty());
        assert!(observed.inbox.is_empty() && observed.receipts.is_empty());
        let event = crate::EventEnvelope::new(
            id,
            "compact_boundary",
            json!({"compact_id":"a","settled":true}),
        );
        compact(&ctx, &hub, &event).await.unwrap();
        assert!(!load(&hub.store).unwrap().1.pending_full_reinject);
        let req = serde_json::from_value(
            json!({"session":"incog-uuid","backend":"test","norm_flush":"idle"}),
        )
        .unwrap();
        assert_eq!(
            crate::messaging::integrations::digest::run(&hub, req)
                .await
                .unwrap()["reason"],
            "pa_private"
        );
        let _ = close_incognito(Extension(ctx.clone()), Path(id))
            .await
            .unwrap();
        compact(&ctx, &hub, &event).await.unwrap();
        let (rev, state) = load(&hub.store).unwrap();
        assert!(state.pending_full_reinject && state.injected_profile_snapshot.is_none());
        compact(&ctx, &hub, &event).await.unwrap();
        assert_eq!(rev, load(&hub.store).unwrap().0);
        let prompt = full_prompt(&Default::default(), 3, &reconcile_tasks(&ctx, &hub));
        assert!(prompt.contains("<pa-profile-full") && prompt.contains("<pa-task-reconcile>"));
        for mode in ["queue", "steer"] {
            let msg: PaInboxMessage = serde_json::from_value(
                json!({"mode":mode,"message_id":"test","client_msg_id":"test","text":"hello"}),
            )
            .unwrap();
            assert_eq!(msg.mode.as_deref(), Some(mode));
        }
    }
}
