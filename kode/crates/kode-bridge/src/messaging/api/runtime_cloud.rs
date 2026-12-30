use super::*;

pub(super) async fn runtime_publish(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(mut input): Json<crate::runtime::Publication>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    let result = tokio::task::spawn_blocking(move || -> Result<serde_json::Value> {
        let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
        let archives = hub.reconcile_archive_visibility()?;
        enforce_archive_visibility(&mut input, &archives.ids);
        if input.runtime == "dsh" && !input.sessions.is_empty() { crate::session_images::project_dsh_images(&ctx, &mut input); }
        let mut gui = Vec::new();
        let result = ctx.runtimes.publish_with_titles(&ctx, input, &mut gui)?;
        drop(archives);
        if !gui.is_empty() { hub.store.dispatch.notify_one(); }
        for (id, title) in gui {
            let sid = format!("kode:runtime:gui:{id}");
            hub.store.sync_native_session(&sid, &title, true)?;
            hub.native.lock().insert(sid, id);
        }
        Ok(result)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(result))
}

fn enforce_archive_visibility(input: &mut crate::runtime::Publication, archived: &std::collections::HashSet<String>) {
    for session in &mut input.sessions {
        if archived.contains(session.session_id.as_str())
            || session.dto["session_uuid"].as_str().is_some_and(|id| archived.contains(id))
        {
            session.events.clear();
        }
    }
}

#[cfg(test)]
mod archive_visibility_tests {
    use super::*;

    #[test]
    fn archived_publications_preserve_process_state_and_suppress_history() {
        let mut input: crate::runtime::Publication = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot","sessions":[
                {"session_id":"archived","dto":{"status":"idle"},"events":[{"key":"late","kind":"session.status","payload":{"status":"idle"}}]},
                {"session_id":"alias","dto":{"status":"busy","session_uuid":"archived"},"events":[]},
                {"session_id":"active","dto":{"status":"idle"},"events":[]}
            ]
        })).unwrap();
        enforce_archive_visibility(&mut input, &["archived".to_owned()].into());
        assert_eq!(input.sessions[0].dto["status"], "idle");
        assert!(input.sessions[0].events.is_empty());
        assert_eq!(input.sessions[1].dto["status"], "busy");
        assert_eq!(input.sessions[2].dto["status"], "idle");
        enforce_archive_visibility(&mut input, &Default::default());
        assert_eq!(input.sessions[2].dto["status"], "idle");
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuntimeClaim { runtime:String, boot_id:String, #[serde(default)] wait_ms:u64 }
/// With `wait_ms` the claim is held open until a command arrives (long poll).
pub(super) async fn runtime_claim(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeClaim>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(ctx.runtimes.claim_wait(&input.runtime,&input.boot_id,std::time::Duration::from_millis(input.wait_ms)).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuntimeSettlement { runtime:String, boot_id:String, id:String, result:serde_json::Value }
pub(super) async fn runtime_settle(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeSettlement>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    ctx.runtimes.settle(&input.runtime,&input.boot_id,&input.id,input.result)?; Ok(Json(json!({"ok":true})))
}
/// A Host could not continue a session that a restart had interrupted.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuntimeResumeFailure { runtime:String, session_id:String, error:String, boot:u64 }
#[derive(Default, Deserialize)]
pub(super) struct RuntimeResumeQuery { #[serde(default)] attempt: u64 }
pub(super) async fn runtime_resume_failed(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<RuntimeResumeQuery>,
    Json(input): Json<RuntimeResumeFailure>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let Some(id) = ctx.runtimes.find(&input.runtime,&input.session_id) else { return Err(Error(StatusCode::NOT_FOUND,"unknown session".into())) };
    super::super::ext::relay::resume_failed(&hub, id, &input.error, input.boot, query.attempt)?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuntimeRecoveryCheck { runtime: String, session_ids: Vec<String> }

/// Tell a Host which restart candidates belong to terminal tasks or lifecycle
/// records. The Host drops these scheduling entries before reading transcripts.
pub(super) async fn runtime_recovery_check(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<RuntimeRecoveryCheck>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let ctx = hub.ctx.upgrade().ok_or_else(|| Error(StatusCode::SERVICE_UNAVAILABLE, "backend stopping".into()))?;
    if input.runtime.is_empty() || input.runtime.len() > 64 || input.session_ids.len() > 2000 {
        return Err(Error(StatusCode::BAD_REQUEST, "invalid recovery check".into()));
    }
    let mut blocked = Vec::new();
    for id in input.session_ids.iter().filter(|id| !id.is_empty() && id.len() <= 160) {
        let aliases = ctx.runtimes.expand_aliases(id, &[]);
        let local = ctx.runtimes.resolve_any(&input.runtime, id, &aliases);
        let mut keys = vec![id.clone()];
        keys.extend(aliases);
        if let Some(local) = local {
            keys.push(format!("kode:runtime:gui:{local}"));
            if let Some(dto) = ctx.runtimes.snapshot(local) {
                for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                    if let Some(value) = dto[field].as_str().filter(|value| !value.is_empty()) {
                        keys.push(value.to_owned());
                    }
                }
            }
        }
        keys.sort();
        keys.dedup();
        let open = hub.ext.store.has_open_session_task_matching(local, &keys).unwrap_or(false);
        let closed = (!open && hub.ext.store.has_closed_session_task_matching(local, &keys).unwrap_or(false))
            .then_some("task_closed");
        let lifecycle = super::super::session_lifecycle::terminal_recovery_reason(&hub, &keys)
            .ok()
            .flatten();
        let reason = match lifecycle {
            Some(reason @ ("lifecycle_purged" | "lifecycle_archived")) => Some(reason),
            _ if closed.is_some() => closed,
            other => other,
        };
        if let Some(reason) = reason {
            blocked.push(json!({"session_id": id, "reason": reason}));
        }
    }
    Ok(Json(json!({"blocked": blocked})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuntimeCommand { session_id:u64, kind:String, payload:serde_json::Value, request_id:String }
pub(super) async fn runtime_command(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeCommand>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    if input.kind == crate::mobile_setup::PARTNER_CREATE_SESSION {
        return Err(Error(StatusCode::BAD_REQUEST, "unsupported runtime command".into()));
    }
    if input.kind == "interrupt" && ctx.sessions.lock().contains_key(&input.session_id) {
        crate::interrupt_session(&ctx, input.session_id).map_err(|_| Error(StatusCode::CONFLICT, "Session unavailable".into()))?;
        return Ok(Json(json!({"status":"interrupted"})));
    }
    let reactivate_input = input.kind == "input" && input.payload["only_if_blank"] != true;
    let result = ctx.runtimes.command(input.session_id,&input.kind,input.payload,&input.request_id).await?;
    if reactivate_input {
        let sid = format!("kode:runtime:gui:{}", input.session_id);
        if let Err(error) = super::super::session_lifecycle::reactivate(&hub, &sid) {
            tracing::debug!(%error, session_id = %sid, "session lifecycle reactivate after runtime input skipped");
        }
    }
    Ok(Json(result))
}
/// Runtime-level operations not addressed to an existing session.
const RUNTIME_REQUESTS: &[&str] = &["import_session"];
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuntimeRequest { runtime:String, kind:String, payload:serde_json::Value, request_id:String }
/// Ask a runtime host to take over a native session (for example dsh
/// resuming a conversation the GUI just stopped running in its PTY).
pub(super) async fn runtime_request(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<RuntimeRequest>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    if !RUNTIME_REQUESTS.contains(&input.kind.as_str()) { return Err(Error(StatusCode::BAD_REQUEST,"unsupported runtime request".into())) }
    if !ctx.runtimes.available(&input.runtime) { return Err(Error(StatusCode::SERVICE_UNAVAILABLE,format!("runtime {} is not running",input.runtime))) }
    Ok(Json(ctx.runtimes.request(&input.runtime,None,&input.kind,input.payload,&input.request_id).await?))
}
#[derive(Deserialize, Default)]
pub(super) struct RuntimeSessionsQuery {
    #[serde(default)]
    runtimes_only: Option<String>,
    live_only: Option<String>,
    runtime: Option<String>,
    projection: Option<String>,
    recovery_id: Option<String>,
}
pub(super) async fn runtime_sessions(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<RuntimeSessionsQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let runtimes = json!({"gui":ctx.runtimes.available("gui"),"dsh":ctx.runtimes.available("dsh")});
    if matches!(query.runtimes_only.as_deref(), Some("1" | "true")) {
        return Ok(Json(json!({"sessions": [], "runtimes": runtimes})));
    }
    tokio::task::spawn_blocking(move || {
        let publisher = query.runtime.as_deref() == Some("gui") && query.projection.as_deref() == Some("publication");
        let mut snapshots = if publisher {
            ctx.runtimes.gui_publications()
        } else {
            let live_only = matches!(query.live_only.as_deref(), Some("1" | "true"));
            let mut rows = ctx.runtimes.directory(query.runtime.as_deref(), live_only);
            super::super::project_ctx_sessions(&ctx, &mut rows);
            rows
        };
        let mut result = json!({"runtimes":runtimes});
        result["sessions"] = serde_json::Value::Array(snapshots.iter_mut().map(|s| s["dto"].take()).collect());
        if !publisher {
            let archives = hub.reconcile_archive_visibility()?.ids.clone();
            if let Some(key) = query.recovery_id.as_deref() {
                if let Some(rows) = result["sessions"].as_array_mut() {
                    rows.retain_mut(|row| {
                        let matched = row["runtime"] == "dsh"
                            && ["runtime_session_id", "native_thread_id", "session_uuid"].iter()
                                .any(|field| row[*field].as_str() == Some(key));
                        if matched && (row["archived"] == true || row["runtime_session_id"].as_str().is_some_and(|id| archives.contains(id))) {
                            row["status"] = json!("exited");
                        }
                        matched
                    });
                }
            } else {
                super::super::session_visibility::filter_archived(&mut result, &archives);
            }
            if query.projection.as_deref() == Some("desktop") {
                result["archive_filtered"] = json!(true);
            }
        }
        Ok(Json(result))
    }).await.map_err(anyhow::Error::from)?
}

pub(super) async fn cloud_status(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).status()))
}
/// Pushes the status on connect and again on each change it makes.
pub(super) async fn cloud_status_ws(State(hub): State<Arc<Hub>>, h: HeaderMap, ws: WebSocketUpgrade) -> Result<Response> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let manager=crate::cloud_sync::CloudSyncManager::new(ctx);
    Ok(ws.on_upgrade(move |socket| stream_cloud_status(manager, socket)))
}
async fn stream_cloud_status(manager: crate::cloud_sync::CloudSyncManager, mut socket: WebSocket) {
    let mut changes=manager.subscribe_status();
    let mut sent=String::new();
    loop {
        let status=serde_json::to_string(&manager.status()).unwrap_or_default();
        if status!=sent {
            if socket.send(WsMessage::Text(status.clone())).await.is_err() { return }
            sent=status;
        }
        tokio::select! {
            changed=changes.changed() => if changed.is_err() { return },
            message=socket.recv() => match message { Some(Ok(WsMessage::Close(_)))|Some(Err(_))|None => return, _ => {} },
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudPair { server_url:String }
pub(super) async fn cloud_pair(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudPair>) -> Result<Json<crate::cloud_sync::CloudPairingPayload>> {
    admin(&hub,&h)?; let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).configure_and_create_pairing(input.server_url).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}

#[derive(Deserialize)]
pub(super) struct RuntimeHistory { after_seq: Option<u64>, id:u64, from:Option<u64>, limit:Option<usize>, wait_ms:Option<u64> }
pub(super) async fn runtime_history(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<RuntimeHistory>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(query.wait_ms.unwrap_or(0).min(10_000));
    // Subscribe before the durable read; broadcast is only a wake-up hint.
    // A lagged subscriber rereads the cursor rather than dropping messages.
    let mut wake = ctx.bus.subscribe();
    loop {
        let native = ctx.sessions.lock().contains_key(&query.id);
        let from = query.from.unwrap_or(0);
        let limit = query.limit.unwrap_or(10000);
        let events = if native {
            json!(ctx.bus.history_for(query.id, from, limit, query.after_seq))
        } else {
            json!(ctx.runtimes.history(query.id, from, limit)?)
        };
        if events.as_array().is_some_and(|rows| !rows.is_empty()) || tokio::time::Instant::now() >= deadline {
            let mut result = json!({"events":events});
            if let Some(dto) = ctx.runtimes.snapshot(query.id) {
                result["queued_inputs"] = dto["queued_inputs"].clone();
            }
            if let Some(status) = super::super::pa_local::compact_status(&hub, query.id) {
                result["compact_status"] = status;
            }
            return Ok(Json(result));
        }
        loop {
            match tokio::time::timeout_at(deadline, wake.recv()).await {
                Ok(Ok(event)) if event.session_id != query.id => continue,
                _ => break,
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudActivation { backend_id:String }
pub(super) async fn cloud_activate(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudActivation>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).activate_backend(&input.backend_id).map_err(|e|Error(StatusCode::BAD_REQUEST,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudRemoveWorker { worker_id:String }
pub(super) async fn cloud_remove_worker(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudRemoveWorker>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).remove_worker(&input.worker_id).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudBackend {name:String,server_url:String,ssh_host:String,ssh_port:u16,remote_port:u16,deployment_kind:String,remote_deploy_dir:Option<String>}
pub(super) async fn cloud_backend(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudBackend>) -> Result<Json<crate::cloud_sync::CloudBackendSummary>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).upsert_managed_backend(input.name,input.server_url,input.ssh_host,input.ssh_port,input.remote_port,input.deployment_kind,input.remote_deploy_dir).map_err(|e|Error(StatusCode::BAD_REQUEST,e))?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudAccountCode { server_url:String, email:String }
pub(super) async fn cloud_account_code(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudAccountCode>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let expires_in=crate::cloud_sync::CloudSyncManager::new(ctx).account_send_code(input.server_url,input.email).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"expires_in":expires_in})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudAccountSignIn { code:String }
pub(super) async fn cloud_account_sign_in(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudAccountSignIn>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_sign_in(input.code).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
pub(super) async fn cloud_account_sign_out(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudActivation>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_sign_out(&input.backend_id).map_err(|e|Error(StatusCode::BAD_REQUEST,e))?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloudServer { server_url:String }
pub(super) async fn cloud_account_methods(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<CloudServer>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let methods=crate::cloud_sync::CloudSyncManager::new(ctx).account_login_methods(input.server_url).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"methods":methods})))
}
pub(super) async fn cloud_account_default_relay(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;
    let url = std::env::var("KODE_RELAY_URL")
        .ok()
        .or_else(|| kode_core::config::Config::load().account.relay_url)
        .map(|u| u.trim().to_string())
        .unwrap_or_default();
    Ok(Json(json!({"server_url": url})))
}
pub(super) async fn cloud_account_linked(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    let linked=crate::cloud_sync::CloudSyncManager::new(ctx).account_linked_methods().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"linked":linked})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PalmxStart { server_url:Option<String>, purpose:crate::cloud_sync::PalmxPurpose }
pub(super) async fn cloud_palmx_start(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PalmxStart>) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palmx_start(input.server_url,input.purpose).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
pub(super) async fn cloud_palmx_poll(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palmx_poll().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
pub(super) async fn cloud_palmx_cancel(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    crate::cloud_sync::CloudSyncManager::new(ctx).palmx_cancel().await;
    Ok(Json(json!({})))
}
pub(super) async fn cloud_palmx_unbind(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    crate::cloud_sync::CloudSyncManager::new(ctx).palmx_unbind().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?;
    Ok(Json(json!({"linked":[]})))
}
pub(super) async fn cloud_account_profile(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_profile().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
pub(super) async fn cloud_account_devices(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<crate::remote_devices::Request>) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::remote_devices::call(&crate::cloud_sync::CloudSyncManager::new(ctx),input).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AccountName { name:String }
pub(super) async fn cloud_account_name(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<AccountName>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).account_set_name(input.name).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PalmSignIn { server_url:String, session_id:String }
pub(super) async fn cloud_palm_sign_in(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PalmSignIn>) -> Result<Json<crate::cloud_sync::CloudSyncStatus>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palm_sign_in(input.server_url,input.session_id).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PalmStart { server_url:String }
pub(super) async fn cloud_palm_start(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<PalmStart>) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palm_handoff_start(input.server_url).await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
pub(super) async fn cloud_palm_poll(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<crate::cloud_sync::PalmxProgress>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    Ok(Json(crate::cloud_sync::CloudSyncManager::new(ctx).palm_handoff_poll().await.map_err(|e|Error(StatusCode::BAD_GATEWAY,e))?))
}
pub(super) async fn cloud_palm_cancel(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    crate::cloud_sync::CloudSyncManager::new(ctx).palm_handoff_cancel().await;
    Ok(Json(json!({})))
}

pub(super) async fn runtime_release(State(hub):State<Arc<Hub>>,h:HeaderMap,Json(input):Json<RuntimeClaim>)->Result<Json<serde_json::Value>> {
    admin(&hub,&h)?;let ctx=hub.ctx.upgrade().ok_or_else(||Error(StatusCode::SERVICE_UNAVAILABLE,"backend stopping".into()))?;
    ctx.runtimes.release(&input.runtime,&input.boot_id)?;Ok(Json(json!({"ok":true})))
}
