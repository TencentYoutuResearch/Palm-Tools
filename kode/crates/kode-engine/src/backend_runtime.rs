//! The GUI publishes its existing bridge into the shared service. No CLI is
//! resumed or spawned while projecting a running session.
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};

pub async fn call(path: &str, body: Option<Value>) -> Result<Value, String> {
    let (client, document, token) = crate::workbench_state::connection()
        .await
        .map_err(|e| e.to_string())?;
    let url = format!(
        "{}{path}",
        if path.starts_with("/api/v1/") { document.trim_end_matches("/api/v1/messaging/workbench/documents/session-index") } else { document.trim_end_matches("/workbench/documents/session-index") }
    );
    let request = if let Some(body) = body {
        client.post(url).json(&body)
    } else {
        client.get(url)
    };
    let response = request
        .bearer_auth(token.trim())
        .timeout(Duration::from_secs(if path == "/workbench/agent-hub" { 600 } else if path == "/workbench/handoff" { 75 } else { 50 }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status();
    // A service from an older build answers routes it lacks with an empty 404.
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Err(if status == reqwest::StatusCode::NOT_FOUND {
            "The Kode background service is older than this app. Quit Kode, stop the running \
             `kode-gui --kode-workbench-server` process, then open Kode again."
                .into()
        } else {
            format!("Kode backend returned an unreadable response ({status})")
        });
    };
    if !status.is_success() {
        return Err(value["error"]
            .as_str()
            .unwrap_or("Kode backend request failed")
            .into());
    }
    Ok(value)
}

pub async fn integration_action(action: String, payload: Option<Value>) -> Result<Value, String> {
    match action.as_str() {
        "status" => Ok(
            json!({"settings":call("/integrations",None).await?,"cloud":call("/cloud/status",None).await?}),
        ),
        "activity" => call(if payload.as_ref().is_some_and(|v| v["status"] == "completed") { "/api/v1/activity?status=completed" } else { "/api/v1/activity?limit=100" }, None).await,
        "activity_discuss" => call("/api/v1/pa/messages", Some(payload.ok_or("Missing message")?)).await,
        "activity_act" => call("/api/v1/activity/act", Some(payload.ok_or("Missing activity action")?)).await,
        "bot_tasks" => call("/workbench/bot-tasks", payload).await,
        "auto_digest" => call("/memory/auto-digest", payload).await,
        "configure" => call("/integrations", Some(payload.ok_or("Missing settings")?)).await,
        // Shared lifecycle policy (GET = dry-run inventory/tree, POST = apply).
        "session_lifecycle" => call("/session-lifecycle", None).await,
        "session_lifecycle_prune" => {
            call("/session-lifecycle", Some(payload.ok_or("Missing prune request")?)).await
        }
        _ => Err("Unsupported integration action".into()),
    }
}

pub async fn list_bots() -> Result<Value, String> {
    call("/workbench/bots", None).await
}

pub async fn mutate_bots(change: Value) -> Result<Value, String> {
    call("/workbench/bots", Some(change)).await
}

/// Stable publication identity for a GUI tab. Restored tabs resume the same
/// CLI thread, so their backend + `session_uuid` is a durable native id; the
/// process-local key is kept as an alias to adopt an MCP reservation row.
fn publish_identity(dto: &Value, id: u64) -> (String, Vec<String>) {
    let legacy = format!("gui:{}:{id}", std::process::id());
    let stable = dto["session_uuid"]
        .as_str()
        .zip(dto["backend_key"].as_str())
        .and_then(|(uuid, backend)| kode_bridge::runtime::stable_gui_key(backend, uuid));
    match stable {
        Some(key) => (key, vec![legacy]),
        None => (legacy, Vec::new()),
    }
}

fn event_key(event: &kode_bridge::EventEnvelope) -> String {
    let bytes = serde_json::to_vec(event).unwrap_or_default();
    let hash = bytes.iter().fold(0xcbf29ce484222325u64, |hash, byte| {
        (hash ^ (*byte as u64)).wrapping_mul(0x100000001b3)
    });
    format!("native:{hash:x}")
}

async fn publish(
    ctx: &Arc<kode_bridge::Ctx>,
    boot: &str,
    native: &mut HashMap<String, u64>,
    seen: &mut std::collections::HashSet<String>,
) -> Result<HashMap<u64, Value>, String> {
    let mut mapped = HashMap::new();
    let snapshots = kode_bridge::cloud_sync::native_session_snapshots(ctx);
    let live: std::collections::HashSet<_> = snapshots
        .iter()
        .filter_map(|row| row["local_id"].as_u64())
        .collect();
    let saved = call("/runtime/sessions?runtime=gui&projection=publication", None).await?;
    let mut exited_sessions = Vec::new();
    let mut exited_keys = Vec::new();
    for row in saved["sessions"].as_array().into_iter().flatten() {
        if row["runtime"] != "gui" || row["status"] == "exited" {
            continue;
        }
        if row["native_process_id"].as_u64() != Some(std::process::id() as u64)
            && row["owner_alive"] != false
        {
            continue;
        }
        let id = row["native_runtime_id"].as_u64().unwrap_or(0);
        if live.contains(&id)
            || row["reserved_at"]
                .as_u64()
                .is_some_and(|at| kode_bridge::now_ms().saturating_sub(at) < 30000)
        {
            continue;
        }
        let mut dto = row.clone();
        dto["status"] = json!("exited");
        exited_sessions.push(json!({"session_id":row["runtime_session_id"],"dto":dto,"events":[]}));
        if let Some(key) = row["runtime_session_id"].as_str() {
            exited_keys.push(key.to_owned());
        }
    }
    if !exited_sessions.is_empty() {
        call(
            "/runtime/publish",
            Some(json!({"runtime":"gui","boot_id":boot,"sessions":exited_sessions})),
        )
        .await?;
        for key in exited_keys {
            native.remove(&key);
        }
    }
    if snapshots.is_empty() && exited_sessions.is_empty() {
        call(
            "/runtime/publish",
            Some(json!({"runtime":"gui","boot_id":boot,"sessions":[]})),
        )
        .await?;
    }
    for snapshot in snapshots {
        let id = snapshot["local_id"]
            .as_u64()
            .ok_or("Missing GUI session identity")?;
        let mut dto = snapshot["dto"].clone();
        dto["runtime_backend_key"] = json!(format!(
            "gui:{}",
            dto["backend_key"].as_str().unwrap_or_default()
        ));
        dto["native_runtime_id"] = json!(id);
        dto["native_process_id"] = json!(std::process::id());
        let (key, aliases) = publish_identity(&dto, id);
        native.insert(key.clone(), id);
        let events: Vec<_> = ctx
            .bus
            .history_for(id, 0, 1000, None)
            .into_iter()
            .filter(|event| kode_bridge::runtime::EVENT_KINDS.contains(&event.r#type.as_str()))
            .filter_map(|event| {
                let key = event_key(&event);
                (!seen.contains(&key))
                    .then(|| json!({"key":key,"kind":event.r#type,"payload":event.payload}))
            })
            .collect();
        for offset in (0..events.len().max(1)).step_by(128) {
            let chunk = &events[offset..events.len().min(offset + 128)];
            let value=call("/runtime/publish",Some(json!({"runtime":"gui","boot_id":boot,"sessions":[{"session_id":key,"aliases":aliases,"dto":dto,"events":chunk}]}))).await?;
            for event in chunk {
                seen.insert(event["key"].as_str().unwrap_or_default().into());
            }
            let public_id = value["sessions"][0]["id"]
                .as_u64()
                .ok_or("Missing shared session identity")?;
            let mut public = dto.clone();
            public["id"] = json!(public_id);
            mapped.insert(id, public);
        }
    }
    Ok(mapped)
}

async fn execute_setup_command(
    ctx: &Arc<kode_bridge::Ctx>, kind: &str, payload: Value,
) -> (u16, Value) {
    if kind == kode_bridge::mobile_setup::PARTNER_CREATE_SESSION {
        kode_bridge::mobile_setup::execute_partner_create(ctx.clone(), payload).await
    } else {
        kode_bridge::mobile_setup::execute(ctx.clone(), kind, payload).await
    }
}

async fn execute(
    ctx: &Arc<kode_bridge::Ctx>,
    boot: &str,
    native: &mut HashMap<String, u64>,
    seen: &mut std::collections::HashSet<String>,
    command: &Value,
) -> Result<Value, String> {
    let kind = command["kind"].as_str().ok_or("Missing operation")?;
    let mut payload = command["payload"].clone();
    let creating = matches!(kind, "create_session" | kode_bridge::mobile_setup::PARTNER_CREATE_SESSION);
    if creating || matches!(kind, "backends" | "models" | "directories") {
        let catalog: kode_bridge::messaging::agents::Catalog =
            serde_json::from_value(call("/workbench/agents", None).await?)
                .map_err(|e| e.to_string())?;
        *ctx.agent_backends.write() = Some(catalog);
        if let Some(key) = payload["backend_key"]
            .as_str()
            .and_then(|key| key.strip_prefix("gui:"))
        {
            payload["backend_key"] = json!(key);
        }
        let (status, mut body) =
            execute_setup_command(ctx, kind, payload).await;
        if status >= 400 {
            return Err(body["detail"]
                .as_str()
                .or_else(|| body["error"].as_str())
                .unwrap_or("GUI setup failed")
                .into());
        }
        if kind == "backends" {
            if let Some(rows) = body["backends"].as_array_mut() {
                for row in rows {
                    row["key"] = json!(format!("gui:{}", row["key"].as_str().unwrap_or_default()));
                    row["display_name"] = json!(format!(
                        "{} · Kode",
                        row["display_name"].as_str().unwrap_or("Agent")
                    ));
                }
            }
        }
        if creating {
            let id = body["id"]
                .as_u64()
                .ok_or("GUI creation did not return a session")?;
            body = publish(ctx, boot, native, seen)
                .await?
                .remove(&id)
                .ok_or("Created GUI session was not published")?;
        }
        return Ok(body);
    }
    let key = command["session_id"].as_str().ok_or("Missing session")?;
    let Some(id) = native.get(key).copied() else {
        if kind == "delete" || kind == "release" {
            return Ok(json!({"accepted":true,"already_exited":true}));
        }
        return Err("GUI session is no longer running".into());
    };
    if kind == "focus" {
        kode_bridge::focus_local_session(ctx, id)?;
        return Ok(json!({"accepted":true}));
    }
    let native_session_id = key
        .rsplit_once(':')
        .and_then(|(_, id)| id.parse::<u64>().ok());
    if let Some(native_id) = native_session_id.filter(|id| ctx.sessions.lock().contains_key(id)) {
        kode_bridge::cloud_sync::execute_local_command(ctx, native_id, kind, payload).await?;
        return Ok(json!({"accepted":true}));
    }
    if let Some(result) = execute_via_gui_bridge(
        native_session_id.unwrap_or(id),
        kind,
        &payload,
        &command["id"],
    )
    .await
    {
        return result;
    }
    kode_bridge::cloud_sync::execute_local_command(
        ctx,
        native_session_id.unwrap_or(id),
        kind,
        payload,
    )
    .await?;
    Ok(json!({"accepted":true}))
}

async fn execute_via_gui_bridge(
    id: u64,
    kind: &str,
    payload: &Value,
    request_id: &Value,
) -> Option<Result<Value, String>> {
    let port = std::env::var("KODE_BRIDGE_PORT").unwrap_or_else(|_| "47870".into());
    let token = crate::persistence::load().bridge_token?;
    let base = format!("http://127.0.0.1:{port}/api/v1/sessions/{id}");
    let request_id = request_id.as_str().unwrap_or_default();
    let client = reqwest::Client::new();
    let request = match kind {
        "input" | "interrupt" | "answer" | "plan_response" | "model" => {
            let path = match kind {
                "input" => "input",
                "interrupt" => "interrupt",
                "answer" => "answer",
                "plan_response" => "plan_response",
                "model" => "model",
                _ => unreachable!(),
            };
            client
                .post(format!("{base}/{path}"))
                .json(payload)
        }
        "archive_terminal_session" => client.post(format!("{base}/archive-idle")).json(payload),
        "delete" | "release" => client.delete(&base),
        "rename" => client.patch(&base).json(payload),
        _ => return None,
    };
    Some(
        match request
            .bearer_auth(token)
            .header("Idempotency-Key", request_id)
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => Ok(json!({"accepted":true})),
            Ok(response) => Err(format!(
                "GUI bridge rejected {kind}: {}",
                response.status()
            )),
            Err(error) => Err(format!("GUI bridge unavailable: {error}")),
        },
    )
}

/// Session projections and native identities shared by the publisher and the
/// command loop.
#[derive(Default)]
struct Mirror {
    native: HashMap<String, u64>,
    seen: std::collections::HashSet<String>,
}

/// Coalesces bursts of session events into one publication.
const PUBLISH_MIN: Duration = Duration::from_millis(200);
/// Refresh projections (tokens, titles) even when no event arrives.
const PUBLISH_IDLE: Duration = Duration::from_secs(5);
/// Each claim is held open by the backend until a command is queued.
const CLAIM_WAIT_MS: u64 = 20_000;

pub fn start(ctx: Arc<kode_bridge::Ctx>) {
    crate::runtime::spawn(async move {
        loop {
            if let Err(error)=call("/runtime/publish",Some(json!({"runtime":"gui","boot_id":format!("gui-{}",std::process::id()),"sessions":[]}))).await {tracing::debug!(%error,"GUI runtime heartbeat unavailable");}
            tokio::time::sleep(Duration::from_secs(4)).await;
        }
    });
    let boot = format!("gui-{}", std::process::id());
    let mirror = Arc::new(tokio::sync::Mutex::new(Mirror::default()));
    {
        // Publish when sessions change instead of on a fixed tick.
        let (ctx, boot, mirror) = (ctx.clone(), boot.clone(), mirror.clone());
        crate::runtime::spawn(async move {
            let mut bus = ctx.bus.subscribe();
            loop {
                {
                    let mut mirror = mirror.lock().await;
                    let Mirror { native, seen } = &mut *mirror;
                    if let Err(error) = publish(&ctx, &boot, native, seen).await {
                        tracing::warn!(%error, "GUI runtime publication unavailable");
                    }
                }
                let changed = async {
                    loop {
                        match bus.recv().await {
                            Ok(event) if !event.r#type.ends_with("pty_bytes") => return,
                            Ok(_) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => std::future::pending::<()>().await,
                        }
                    }
                };
                tokio::select! {
                    _ = changed => {}
                    _ = tokio::time::sleep(PUBLISH_IDLE) => {}
                }
                tokio::time::sleep(PUBLISH_MIN).await;
            }
        });
    }
    crate::runtime::spawn(async move {
        let mut receipts = HashMap::<String, Value>::new();
        // A backend older than the long poll rejects `wait_ms`; poll it instead.
        let mut long_poll = true;
        loop {
            let tick = async {
                let completed: Vec<_> = receipts
                    .iter()
                    .map(|(id, result)| (id.clone(), result.clone()))
                    .collect();
                for (id, result) in completed {
                    call(
                        "/runtime/settle",
                        Some(json!({"runtime":"gui","boot_id":boot,"id":id,"result":result})),
                    )
                    .await?;
                    receipts.remove(&id);
                }
                let mut claim = json!({"runtime":"gui","boot_id":boot});
                if long_poll {
                    claim["wait_ms"] = json!(CLAIM_WAIT_MS);
                }
                let batch = match call("/runtime/claim", Some(claim)).await {
                    Err(error) if long_poll && error.contains("wait_ms") => {
                        long_poll = false;
                        return Err(error);
                    }
                    other => other?,
                };
                if !long_poll && batch["commands"].as_array().is_none_or(|c| c.is_empty()) {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                let commands = batch["commands"].as_array().cloned().unwrap_or_default();
                if commands.is_empty() {
                    return Ok(());
                }
                let mut mirror = mirror.lock().await;
                let Mirror { native, seen } = &mut *mirror;
                // Commands may name a session the publisher has not mapped yet.
                publish(&ctx, &boot, native, seen).await?;
                for command in &commands {
                    let result = match execute(&ctx, &boot, native, seen, command).await {
                        Ok(value) => json!({"value":value}),
                        Err(error) => json!({"error":error}),
                    };
                    receipts.insert(
                        command["id"]
                            .as_str()
                            .ok_or("Missing command identity")?
                            .into(),
                        result,
                    );
                }
                Ok::<_, String>(())
            };
            if let Err(error) = tick.await {
                tracing::warn!(%error,"GUI runtime synchronization unavailable");
                // An older backend answers the claim at once; never spin.
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    });
}

/// Probe host availability without loading the session directory or workspaces.
pub async fn shared_runtime_runtimes() -> Result<Value, String> {
    call("/runtime/sessions?runtimes_only=1", None).await
}

pub async fn shared_runtime_sessions(live_only: bool, recovery_id: Option<&str>) -> Result<Value, String> {
    if let Some(id) = recovery_id {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("projection", "desktop")
            .append_pair("recovery_id", id)
            .finish();
        return call(&format!("/runtime/sessions?{query}"), None).await;
    }
    let path = if live_only {
        "/runtime/sessions?projection=desktop&live_only=1"
    } else {
        "/runtime/sessions?projection=desktop"
    };
    let mut result = call(path, None).await?;
    // Older standalone services ignore the projection query. Keep the
    // compatibility read only when the service did not certify filtering.
    if result.as_object_mut().and_then(|map| map.remove("archive_filtered")) != Some(Value::Bool(true)) {
        let workspaces = call("/workbench/documents/workspaces", None).await?;
        kode_bridge::messaging::filter_visible_runtime_sessions(&mut result, &workspaces);
    }
    Ok(result)
}
/// Whether a native CLI has written a transcript for this session. One that
/// was opened but never prompted has none: a structured view has nothing to
/// show and the CLI nothing to resume. Unreadable formats count as present.
pub async fn native_transcript_available(backend_key: String, session_id: String, cwd: String) -> Result<bool, String> {
    let result = call(
        "/workbench/transcript",
        Some(json!({"backend_key":backend_key,"session_id":session_id,"cwd":cwd,"limit":1,"tail_bytes":4096})),
    )
    .await;
    Ok(result.map_or(true, |value| value["available"] != false))
}
pub async fn shared_command(id: u64, kind: &str, mut payload: Value) -> Result<Value, String> {
    let request_id = payload
        .as_object_mut()
        .and_then(|value| value.remove("_client_request_id"))
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    call(
        "/runtime/command",
        Some(json!({"session_id":id,"kind":kind,"payload":payload,"request_id":request_id})),
    )
    .await
}

/// Ask a runtime host (dsh) to take over a native session the GUI has just
/// stopped. The host imports the CLI transcript and resumes the same native
/// thread on its next turn.
pub async fn shared_runtime_request(runtime: String, kind: String, payload: Value) -> Result<Value, String> {
    call(
        "/runtime/request",
        Some(json!({"runtime":runtime,"kind":kind,"payload":payload,"request_id":uuid::Uuid::new_v4().to_string()})),
    )
    .await
}

/// Archive a runtime-hosted session so its host stops driving the native
/// thread before the GUI resumes it in a PTY.
pub async fn shared_runtime_archive(id: u64) -> Result<Value, String> {
    shared_command(id, "delete", json!({})).await
}

/// Shared service controls: the GUI owns no plugin filesystem or handoff state.
pub async fn agent_hub_action(payload: Option<Value>) -> Result<Value, String> {
    call("/workbench/agent-hub", payload).await
}
pub async fn shared_session_handoff(payload: Value) -> Result<Value, String> {
    call("/workbench/handoff", Some(payload)).await
}


#[cfg(test)]
#[tokio::test]
async fn backend_runtime_partner_main_uses_trusted_setup_only() {
    let ctx = kode_bridge::build_runtime_ctx(Default::default(), "backend-runtime-test".into());
    let payload = json!({"backend_key":"missing-fixture","bot_runtime":{"botId":"partner","child":false}});
    let (status, external) = execute_setup_command(&ctx, "create_session", payload.clone()).await;
    assert_eq!(status, 400);
    assert_eq!(external["detail"], "External session creation requires bot_runtime.child=true");
    let (_, internal) = execute_setup_command(&ctx, kode_bridge::mobile_setup::PARTNER_CREATE_SESSION, payload).await;
    assert!(internal["detail"].as_str().unwrap_or_default().contains("Backend is unavailable on this desktop"), "{internal}");
}
