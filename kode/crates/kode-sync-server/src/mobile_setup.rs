//! Online desktop setup requests. Reads are ephemeral; creates keep a durable
//! idempotency receipt. Durable dispatch requests can recheck an uncertain
//! result on a desktop that honors the original creation key.
use super::*;
use tokio::sync::oneshot;

type Reply = (u16, Value);
pub(super) type Pending = HashMap<(String, String), oneshot::Sender<(String, Reply)>>;

pub(super) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS session_creates(
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    device_id TEXT NOT NULL REFERENCES devices(id),
    idempotency_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status_code INTEGER,
    response_json TEXT,
    created_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE(binding_id, idempotency_key)
);";

/// The scope a setup request needs before it is sent to a desktop. A request
/// that changes anything on the desktop, such as a session, an attachment,
/// a memory verdict, a task board or a read cursor, needs `sessions.send`; a
/// binding that may only read must never be able to make the desktop write.
///
/// Reads are named one by one. Anything else, including a kind added later,
/// needs the write scope: an unclassified request fails closed.
pub(super) fn setup_scope(kind: &str) -> &'static str {
    const READ: &str = "sessions.content.read";
    match kind {
        "backends" | "models" | "directories"
        | kode_relay_protocol::SETUP_KIND_IMAGE
        | kode_relay_protocol::SETUP_KIND_HISTORY
        | kode_relay_protocol::SETUP_KIND_FILE_PREVIEW
        | kode_relay_protocol::SETUP_KIND_MODEL_QUOTA
        | kode_relay_protocol::SETUP_KIND_MEMORY_PENDING
        | kode_relay_protocol::SETUP_KIND_MEMORY_SEARCH
        | kode_relay_protocol::SETUP_KIND_MEMORY_RECENT
        | kode_relay_protocol::SETUP_KIND_BOT_ROSTER
        | kode_relay_protocol::SETUP_KIND_BOT_WATCHES
        | kode_relay_protocol::SETUP_KIND_BOT_TASKS_LIST
        | kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_GET => READ,
        _ => "sessions.send",
    }
}

pub(super) async fn backends(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, "backends", json!({})).await
}

#[derive(Deserialize)]
pub(crate) struct ModelHintQuery {
    model_hint: Option<String>,
}

pub(super) async fn models(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(key): Path<String>,
    Query(query): Query<ModelHintQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let mut payload = json!({"backend_key": key});
    if let Some(hint) = query.model_hint {
        payload["model_hint"] = json!(hint);
    }
    dispatch(&state, &headers, "models", payload).await
}

#[derive(Deserialize)]
pub(super) struct DirectoryQuery {
    path: Option<String>,
    #[serde(default)]
    show_hidden: bool,
}

pub(super) async fn directories(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Query(query): Query<DirectoryQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        "directories",
        json!({"path":query.path,"show_hidden":query.show_hidden}),
    )
    .await
}

/// Mirrors `kode-relay-protocol`'s attachment limits; the desktop enforces
/// the same bounds when it writes the file.
const ATTACHMENT_KIND: &str = "attachment";
const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;
pub(super) const MAX_ATTACHMENT_REQUEST_BYTES: usize = 2 * 1024 * 1024 / 3 * 4 + 64 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AttachmentChunk {
    upload_id: String,
    name: String,
    size: u64,
    offset: u64,
    data: String,
}

/// One ordered chunk of a phone attachment for the desktop's temp directory.
pub(super) async fn attachment(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    Json(chunk): Json<AttachmentChunk>,
) -> Result<Response, ApiError> {
    if chunk.upload_id.is_empty()
        || chunk.upload_id.len() > 64
        || chunk.name.len() > 1024
        || chunk.size == 0
        || chunk.size > MAX_ATTACHMENT_BYTES
        || chunk.offset >= chunk.size
        || chunk.data.is_empty()
        || chunk.data.len() > MAX_ATTACHMENT_REQUEST_BYTES
    {
        return Err(ApiError::BadRequest(format!(
            "Attachments are limited to {} MB, sent in ordered chunks",
            MAX_ATTACHMENT_BYTES / 1024 / 1024
        )));
    }
    dispatch(
        &state,
        &headers,
        ATTACHMENT_KIND,
        serde_json::to_value(chunk).unwrap(),
    )
    .await
}

pub(super) async fn file_preview(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(id): Path<i64>, Query(query): Query<kode_relay_protocol::FilePreviewQuery>, axum::extract::OriginalUri(uri): axum::extract::OriginalUri, headers: HeaderMap,
) -> Result<Response, ApiError> {
    let auth = worker_auth_from_headers(&state, &headers, "sessions.content.read")?;
    let local_id: u64 = state.inner.db.lock().query_row(
        "SELECT local_id FROM sessions WHERE id=?1 AND device_id=?2",
        params![id, auth.worker_id], |row| row.get(0)
    ).optional()?.ok_or_else(|| ApiError::NotFound(format!("session {id}")))?;
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_FILE_PREVIEW, query.setup_payload(local_id, uri.path())).await
}

pub(super) async fn media(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(id): Path<i64>,
    Query(query): Query<kode_relay_protocol::FilePreviewQuery>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    method: axum::http::Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if query.chunk {
        return file_preview(axum::extract::State(state), Path(id), Query(query), axum::extract::OriginalUri(uri), headers).await;
    }
    let auth = worker_auth_from_headers(&state, &headers, "sessions.content.read")?;
    let local_id: i64 = state.inner.db.lock().query_row(
        "SELECT local_id FROM sessions WHERE id=?1 AND device_id=?2",
        params![id, auth.worker_id], |row| row.get(0)
    ).optional()?.ok_or_else(|| ApiError::NotFound(format!("session {id}")))?;
    let kind = kode_relay_protocol::SETUP_KIND_FILE_PREVIEW;
    let archive = uri.path().ends_with("/fs-archive");
    let download = uri.path().ends_with("/fs-download") || archive;
    let operation = if archive { Some("archive") } else { download.then_some("download") };
    let archive_id = archive.then(|| uuid::Uuid::new_v4().to_string());
    let payload = json!({"local_session_id":local_id,"path":query.path,"offset":0,"media":true,"operation":operation,"archive_id":archive_id});
    let request_headers = headers.clone();
    let read = move |payload| {
        let (state, headers) = (state.clone(), request_headers.clone());
        async move { dispatch_reply(&state, &headers, kind, payload).await }
    };
    let path = if archive {
        let name = query.path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|name| !matches!(*name, "" | "." | "..")).unwrap_or("workspace");
        format!("{name}.zip")
    } else {
        query.path
    };
    kode_relay_protocol::media::serve(&headers, method, &path, payload, read, download).await
}

/// One chunk of a transcript image the desktop cached for phones. The center
/// keeps no copy; the id is the content id named by a session event.
pub(super) async fn image(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(id): Path<String>,
    Query(query): Query<kode_relay_protocol::ImageQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if id.is_empty() || id.len() > 64 {
        return Err(ApiError::BadRequest("Invalid image id".into()));
    }
    dispatch(
        &state,
        &headers,
        "image",
        query.setup_payload(id),
    )
    .await
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateRequest {
    backend_key: String,
    cwd: Option<String>,
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    /// Omitted when unset so desktops that predate the field still accept it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permission_mode: Option<String>,
}

pub(super) async fn create(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    method: axum::http::Method,
    Json(mut body): Json<Value>,
) -> Result<Response, ApiError> {
    let durable = method == axum::http::Method::PUT;
    let mut dispatch_fields = serde_json::Map::new();
    if durable {
        if let Some(body) = body.as_object_mut() {
            body.remove("idempotency_key"); // The authenticated HTTP header owns the key.
            for key in ["title", "prompt"] {
                if let Some(value) = body.remove(key) {
                    if !value.is_string() {
                        return Err(ApiError::BadRequest(format!("Invalid dispatch {key}")));
                    }
                    dispatch_fields.insert(key.to_owned(), value);
                }
            }
        }
    }
    let Json(req) = match Json::<CreateRequest>::from_bytes(body.to_string().as_bytes()) {
        Ok(body) => body,
        Err(error) => return Ok(error.into_response()),
    };
    if (!durable && req.backend_key.trim().is_empty())
        || req.backend_key.len() > 256
        || req.cwd.as_ref().is_some_and(|v| v.len() > 4096)
        || req.reasoning_effort.as_ref().is_some_and(|v| v.len() > 64)
        || req.model.as_ref().is_some_and(|v| v.len() > 256)
        || req.permission_mode.as_deref().is_some_and(|v| {
            !matches!(v, "default" | "acceptEdits" | "plan" | "bypass" | "bypassPermissions")
        })
    {
        return Err(ApiError::BadRequest(
            "Invalid backend, path, model or permission mode".into(),
        ));
    }
    let mut payload = serde_json::to_value(req).unwrap();
    if durable {
        let key = headers.get("Idempotency-Key").and_then(|value| value.to_str().ok())
            .filter(|key| key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX))
            .ok_or_else(|| ApiError::BadRequest("Dispatch creation requires a dispatch idempotency key".into()))?;
        payload["idempotency_key"] = json!(key);
        payload.as_object_mut().expect("serialized create request is an object").extend(dispatch_fields);
    }
    dispatch(&state, &headers, "create_session", payload).await
}

fn response((status, body): Reply) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
        Json(body),
    )
        .into_response()
}

async fn dispatch(
    state: &ServerState,
    headers: &HeaderMap,
    kind: &str,
    payload: Value,
) -> Result<Response, ApiError> {
    dispatch_reply(state, headers, kind, payload).await.map(response)
}

async fn dispatch_reply(
    state: &ServerState,
    headers: &HeaderMap,
    kind: &str,
    payload: Value,
) -> Result<Reply, ApiError> {
    dispatch_for_boot(state, headers, kind, payload, None).await
}

pub(super) async fn dispatch_for_boot(
    state: &ServerState,
    headers: &HeaderMap,
    kind: &str,
    mut payload: Value,
    expected_boot: Option<&str>,
) -> Result<Reply, ApiError> {
    let creating = kind == "create_session";
    let auth = worker_auth_from_headers(state, headers, setup_scope(kind))?;
    if kind == kode_relay_protocol::SETUP_KIND_PA_MOBILE {
        // PA addresses the paired desktop's personal data, even when the
        // caller can monitor other Workers.
        if auth.bound_device_id != auth.worker_id || auth.binding_id.starts_with("desktop-monitor-") {
            return Err(ApiError::Forbidden("PA requires a binding to this desktop".into()));
        }
        if let Some(detail) = payload["uri"].as_str()
            .and_then(|uri| uri.split('?').next())
            .and_then(kode_relay_protocol::self_hosted_pa_unsupported)
        {
            return Ok((501, json!({"error":"pa_unsupported","detail":detail})));
        }
        payload["binding_id"] = json!(auth.binding_id);
    }
    let mut id = format!("setup_{}", Uuid::new_v4().simple());
    // A desktop monitor token can inspect and control a sibling Worker without
    // a mobile pairing. Wake that Worker before sending the setup frame so its
    // agent does not reject the request while sync_enabled is still false.
    if auth.binding_id.starts_with("desktop-monitor-") {
        state.refresh_monitor_target(&auth.worker_id)?;
    }
    // Keep the desktop connection stable through insertion and dispatch.
    let agent = state.inner.agents.lock().get(&auth.worker_id).cloned();
    let history = kind == kode_relay_protocol::SETUP_KIND_HISTORY;
    if history && !agent.as_ref().is_some_and(|agent| {
        agent.capabilities.iter().any(|c| c == kode_relay_protocol::FEATURE_SETUP_HISTORY)
    }) {
        // Offline and legacy desktops serve history from the SQLite mirror.
        return Ok((204, Value::Null));
    }
    let durable = creating && payload["idempotency_key"].as_str()
        .is_some_and(|key| key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX));
    if creating {
        let key = headers
            .get("Idempotency-Key")
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.trim().is_empty() && v.len() <= 128)
            .ok_or_else(|| ApiError::BadRequest("Idempotency-Key is required".into()))?;
        let db = state.inner.db.lock();
        let existing = db.query_row(
            "SELECT payload_json, status_code, response_json, id FROM session_creates WHERE binding_id=?1 AND idempotency_key=?2",
            params![auth.binding_id, key], |row| Ok((row.get::<_,String>(0)?, row.get::<_,Option<u16>>(1)?, row.get::<_,Option<String>>(2)?, row.get::<_,String>(3)?)),
        ).optional()?;
        if let Some((original, status, body, existing_id)) = existing {
            if original != payload.to_string() {
                return Err(ApiError::Conflict(
                    "A creation request cannot be changed when checking its result".into(),
                ));
            }
            if let (Some(status), Some(body)) = (status, body) {
                return Ok((status, serde_json::from_str(&body).unwrap_or(Value::Null)));
            }
            if !durable {
                return Ok((202, json!({"error":"creation_unconfirmed","detail":"Creation is still pending or its result is unknown. Check again using the same request."})));
            }
            id = existing_id;
        } else {
            if agent.is_none() {
                return Err(ApiError::Conflict(
                    "Desktop is offline; session was not created".into(),
                ));
            }
            db.execute("INSERT INTO session_creates(id,binding_id,device_id,idempotency_key,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
                params![id, auth.binding_id, auth.worker_id, key, payload.to_string(), now_ms() as i64])?;
        }
    }
    if durable && !agent.as_ref().is_some_and(|agent| {
        agent.capabilities.iter().any(|feature| feature == kode_relay_protocol::FEATURE_DISPATCH_CREATE)
    }) {
        return Err(ApiError::Conflict("Desktop does not support durable dispatch creation".into()));
    }
    let agent = agent
        .ok_or_else(|| ApiError::Conflict("Desktop is offline; connect it and retry".into()))?;
    if kind == kode_relay_protocol::SETUP_KIND_PA_MOBILE
        && !agent.capabilities.iter().any(|feature| feature == kode_relay_protocol::FEATURE_PA_MOBILE_PROXY)
    {
        return Ok((501, json!({"error":"pa_unsupported","detail":"Update the paired desktop to enable PA"})));
    }
    let (tx, rx) = oneshot::channel();
    let pending_key = (auth.worker_id.clone(), id.clone());
    {
        let mut pending = state.inner.setup_pending.lock();
        if pending.contains_key(&pending_key) {
            return Ok((202, json!({"error":"creation_unconfirmed","detail":"Creation is still pending."})));
        }
        pending.insert(pending_key.clone(), tx);
    }
    let guard = PendingGuard {
        state: state.clone(),
        key: pending_key,
    };
    let pa_uri = payload["uri"].as_str().map(str::to_owned);
    let frame = ServerFrame::SetupRequest {
        request_id: id.clone(),
        kind: kind.into(),
        payload,
        expires_at: now_ms() + COMMAND_TTL_MS,
    };
    if agent.tx.send(frame).is_err() {
        let reply = (
            409,
            json!({"error":"desktop_offline","detail":"Desktop disconnected; request was not sent"}),
        );
        if creating && !durable {
            store_result(state, &auth.worker_id, &id, &reply)?;
        }
        return Ok(reply);
    }
    let timeout = Duration::from_secs(if history { 5 } else { 50 });
    let result = tokio::time::timeout(timeout, rx).await;
    drop(guard);
    // Recheck revocation after the desktop read has completed.
    worker_auth_from_headers(state, headers, setup_scope(kind))?;
    Ok(match result {
        // A restarted desktop may have reused the same local session number.
        Ok(Ok((boot, _))) if expected_boot.is_some_and(|expected| expected != boot) => {
            (409, json!({"error":"desktop_restarted"}))
        }
        Ok(Ok((boot, (status, mut body)))) if kind == kode_relay_protocol::SETUP_KIND_PA_MOBILE => {
            if (200..300).contains(&status) {
                remap_pa_session_ids(state, &auth.worker_id, &boot, pa_uri.as_deref(), &mut body)?;
            }
            (status, body)
        }
        Ok(Ok((_, reply))) => reply,
        _ => (
            504,
            json!({"error": if creating {"creation_unconfirmed"} else {"desktop_timeout"},
            "detail": if creating {"Creation result is unknown. Check again using the same request; do not create another session."}
                else {"Desktop did not respond. Update the desktop and sync server, then retry."}}),
        ),
    })
}

/// Read-only inventory is safe to retry and never gets a durable creation
/// receipt. Authentication and Worker ownership are checked by the caller.
pub(super) async fn dispatch_worker_inventory(
    state: &ServerState,
    device_id: &str,
) -> Result<Response, ApiError> {
    let id = format!("inventory_{}", Uuid::new_v4().simple());
    let agent = state
        .inner
        .agents
        .lock()
        .get(device_id)
        .cloned()
        .ok_or_else(|| ApiError::Conflict("Worker is offline".into()))?;
    let (tx, rx) = oneshot::channel();
    let pending_key = (device_id.to_string(), id.clone());
    state
        .inner
        .setup_pending
        .lock()
        .insert(pending_key.clone(), tx);
    let guard = PendingGuard {
        state: state.clone(),
        key: pending_key,
    };
    let frame = ServerFrame::SetupRequest {
        request_id: id,
        kind: "worker_inventory".into(),
        payload: json!({}),
        expires_at: now_ms() + COMMAND_TTL_MS,
    };
    if agent.tx.send(frame).is_err() {
        return Ok(response((
            409,
            json!({"error":"worker_offline","detail":"Worker disconnected; inventory was not requested"}),
        )));
    }
    let result = tokio::time::timeout(Duration::from_secs(20), rx).await;
    drop(guard);
    Ok(response(match result {
        Ok(Ok((_, reply))) => reply,
        _ => (
            504,
            json!({
                "error": "inventory_timeout",
                "detail": "Worker did not return inventory before the timeout; refresh and retry."
            }),
        ),
    }))
}

struct PendingGuard {
    state: ServerState,
    key: (String, String),
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.state.inner.setup_pending.lock().remove(&self.key);
    }
}

fn store_result(
    state: &ServerState,
    device_id: &str,
    id: &str,
    reply: &Reply,
) -> Result<(), ApiError> {
    state.inner.db.lock().execute(
        "UPDATE session_creates SET status_code=?1,response_json=?2
         WHERE id=?3 AND device_id=?4 AND status_code IS NULL
         AND (json_extract(payload_json, '$.idempotency_key') IS NULL OR (?1 >= 200 AND ?1 < 300))",
        params![reply.0, reply.1.to_string(), id, device_id])?;
    Ok(())
}

pub(super) fn complete(
    state: &ServerState,
    device_id: &str,
    id: &str,
    boot_id: &str,
    status: u16,
    mut body: Value,
) -> Result<(), ApiError> {
    let is_create = state
        .inner
        .db
        .lock()
        .query_row(
            "SELECT 1 FROM session_creates WHERE id=?1 AND device_id=?2 AND status_code IS NULL",
            params![id, device_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if is_create && (200..300).contains(&status) {
        let local_id = body["id"]
            .as_u64()
            .ok_or_else(|| ApiError::BadRequest("Created session has no id".into()))?;
        let (cloud_id, created, dto) = {
            let mut db = state.inner.db.lock();
            let tx = db.transaction()?;
            let mut result = upsert_session_tx(&tx, device_id, boot_id, local_id, body)?;
            remap_snapshot(&tx, device_id, boot_id, result.0, &mut result.2)?;
            tx.commit()?;
            result
        };
        body = dto;
        state.publish(
            device_id,
            cloud_event(
                cloud_id,
                if created {
                    "session.created"
                } else {
                    "session.updated"
                },
                body.clone(),
            ),
        );
    }
    let reply = (status, body);
    if is_create {
        store_result(state, device_id, id, &reply)?;
    }
    if let Some(tx) = state
        .inner
        .setup_pending
        .lock()
        .remove(&(device_id.into(), id.into()))
    {
        let _ = tx.send((boot_id.to_owned(), reply));
    }
    Ok(())
}

pub(crate) async fn model_quota(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<kode_relay_protocol::ModelQuotaQuery>,
) -> Result<Response, ApiError> {
    let kind = kode_relay_protocol::SETUP_KIND_MODEL_QUOTA;
    let (status, body) = dispatch_reply(&state, &headers, kind, json!(query)).await?;
    Ok(response(kode_relay_protocol::model_quota_reply(status, body)))
}

pub(crate) async fn memory_pending(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_MEMORY_PENDING, json!({})).await
}

pub(crate) async fn memory_review(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<MemoryReview>,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_MEMORY_REVIEW, json!({"id":id,"verdict":body.verdict})).await
}

pub(crate) async fn memory_search(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Query(query): Query<MemorySearch>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_MEMORY_SEARCH, json!(query)).await
}

pub(crate) async fn memory_recent(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Query(query): Query<MemoryRecent>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_MEMORY_RECENT, json!(query)).await
}

#[derive(Deserialize, serde::Serialize)]
pub(crate) struct MemorySearch {
    q: String,
    scope: Option<String>,
    top_k: Option<usize>,
}

#[derive(Deserialize, serde::Serialize)]
pub(crate) struct MemoryRecent {
    scope: Option<String>,
    since_hours: Option<u64>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
pub(crate) struct MemoryReview {
    verdict: Value,
}

#[derive(Deserialize, serde::Serialize)]
pub(crate) struct BotFilterQuery {
    bot: Option<String>,
}

pub(crate) async fn bot_roster(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_BOT_ROSTER, json!({})).await
}

pub(crate) async fn bot_watches(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Query(query): Query<BotFilterQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        kode_relay_protocol::SETUP_KIND_BOT_WATCHES,
        json!(query),
    )
    .await
}

pub(crate) async fn bot_tasks_list(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Query(query): Query<BotFilterQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        kode_relay_protocol::SETUP_KIND_BOT_TASKS_LIST,
        json!(query),
    )
    .await
}

pub(crate) async fn bot_tasks_change(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        kode_relay_protocol::SETUP_KIND_BOT_TASKS_CHANGE,
        body,
    )
    .await
}

pub(crate) async fn session_cursor_get(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_GET,
        json!({"session_id": id}),
    )
    .await
}

pub(crate) async fn session_cursor_advance(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_ADVANCE,
        json!({"session_id": id, "body": body}),
    )
    .await
}


#[cfg(test)]
mod effort_tests {
    use super::*;

    #[test]
    fn create_forwards_optional_reasoning_effort() {
        let mut payload = json!({"backend_key":"dsh:agent","model":"m"});
        let old = serde_json::from_value::<CreateRequest>(payload.clone()).unwrap();
        assert!(serde_json::to_value(old).unwrap().get("reasoning_effort").is_none());
        payload["reasoning_effort"] = json!("high");
        let new = serde_json::from_value::<CreateRequest>(payload).unwrap();
        assert_eq!(serde_json::to_value(new).unwrap()["reasoning_effort"], "high");
    }
}

pub(crate) async fn pa_documents(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    method: axum::http::Method,
    body: Option<Json<Value>>,
) -> Result<Response, ApiError> {
    dispatch(
        &state,
        &headers,
        "pa.documents",
        json!({
            "path":uri.path().trim_start_matches("/api/v1/pa/"),
            "method":method.as_str(),"body":body.map_or(json!({}),|v|v.0)
        }),
    )
    .await
}


// RETIRE-BY: v0.4 once mobile clients require stable UUIDs.
// PA chat feeds these bridge-local IDs into the sync server's ordinary
// session and history APIs. Resolve them only within the answering desktop.
fn remap_pa_session_ids(
    state: &ServerState,
    device: &str,
    boot: &str,
    uri: Option<&str>,
    body: &mut Value,
) -> Result<(), ApiError> {
    let path = uri.and_then(|uri| uri.split('?').next()).unwrap_or_default();
    let fields: &[&str] = match path {
        "/api/v1/pa/state" => &["/pa_state/active_session_cursor"],
        "/api/v1/pa/messages" => &["/session_id", "/session/id"],
        "/api/v1/pa/runtime" => &["/session_id"],
        "/api/v1/pa/threads/rotate" => &["/previous_session_id", "/active_session_cursor"],
        "/api/v1/activity" => &[],
        path if path.starts_with("/api/v1/pa/messages/") => &["/session/id"],
        path if path.starts_with("/api/v1/pa/proposals/") && path.ends_with("/review") => {
            &["/session_id"]
        }
        _ => return Ok(()),
    };
    let db = state.inner.db.lock();
    let mut query = db.prepare_cached(
        "SELECT id FROM sessions WHERE device_id=?1 AND local_id=?3
         AND (boot_id=?2 OR local_id>=1099511627776)
         ORDER BY (boot_id=?2) DESC,id DESC LIMIT 1"
    )?;
    let mut remap = |value: &mut Value| -> Result<(), ApiError> {
        if let Some(local) = value.as_i64().or_else(|| value.as_str()?.parse().ok()) {
            let id: Option<i64> = query.query_row(params![device, boot, local], |row| row.get(0)).optional()?;
            *value = match id {
                Some(id) if value.is_string() => json!(id.to_string()),
                id => json!(id),
            };
        }
        Ok(())
    };
    for field in fields {
        if let Some(value) = body.pointer_mut(field) {
            remap(value)?;
        }
    }
    let node = body.as_object_mut().and_then(|o| o.remove("_sync_local_messaging_node"));
    let primary = body["pa_state"]["primary_device_id"].as_str().map(str::to_owned);
    let owned = |row: &Value| {
        ["/device_id", "/session_node_id", "/payload/session_node_id"]
            .iter().filter_map(|key| row.pointer(key)).filter(|v| !v.is_null())
            .all(|v| v.as_str().is_some_and(|s| {
                let s = s.trim();
                matches!(s, "" | "local" | "self") || s == device
                    || Some(s) == primary.as_deref() || Some(s) == node.as_ref().and_then(Value::as_str)
            }))
    };
    // A timeline is repeated across the top level and both device lists.
    // Cache UUID hits and misses for this response while holding the DB lock.
    let mut resolved = std::collections::HashMap::new();
    let mut by_uuid = db.prepare_cached(
        "SELECT id FROM sessions WHERE device_id=?1 AND json_extract(dto_json,'$.session_uuid')=?3
         ORDER BY (boot_id=?2) DESC,id DESC LIMIT 1"
    )?;
    let mut by_id = db.prepare_cached(
        "SELECT json_extract(dto_json,'$.session_uuid') FROM sessions WHERE id=?1"
    )?;
    let mut link = |row: &mut Value, key: &str, stable: &str| -> Result<(), ApiError> {
        let uuid = row[stable].as_str().filter(|s| !s.trim().is_empty()).map(str::to_owned);
        if let Some(uuid) = uuid {
            let id: Option<i64> = match resolved.entry(uuid) {
                std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let id = by_uuid.query_row(params![device, boot, entry.key()], |r| r.get(0)).optional()?;
                    *entry.insert(id)
                }
            };
            row[key] = if row[key].is_number() { json!(id) } else { json!(id.map(|n| n.to_string())) };
        } else if let Some(value) = row.get_mut(key) {
            remap(value)?;
            if let Some(id) = value.as_i64().or_else(|| value.as_str()?.parse().ok()) {
                let uuid: Option<String> = by_id.query_row([id], |r| r.get(0))?;
                if let Some(uuid) = uuid.filter(|s| !s.trim().is_empty()) {
                    row[stable] = json!(uuid);
                }
            }
        }
        Ok(())
    };
    let mut links = |row: &mut Value| -> Result<(), ApiError> {
        if owned(row) {
            link(row, "session_id", "session_uuid")?;
            link(row, "target_session_id", "target_session_uuid")?;
        }
        Ok(())
    };
    if path == "/api/v1/pa/state" {
        for list in ["/devices", "/snapshot/devices"] {
            for row in body.pointer_mut(list).and_then(Value::as_array_mut).into_iter().flatten() {
                if primary.as_deref().is_none_or(str::is_empty) || row["device_id"].as_str() != primary.as_deref() {
                    continue;
                }
                for collection in ["active_contacts", "partner_tasks", "recent_collabs", "collab"] {
                    for item in row.get_mut(collection).and_then(Value::as_array_mut).into_iter().flatten() {
                        links(item)?;
                    }
                }
            }
        }
        for collection in ["recent_collabs", "collab"] {
            for item in body.get_mut(collection).and_then(Value::as_array_mut).into_iter().flatten() {
                links(item)?;
            }
        }
    } else if path == "/api/v1/activity" {
        fn visit(row: &mut Value, owned: &impl Fn(&Value) -> bool,
            links: &mut impl FnMut(&mut Value) -> Result<(), ApiError>) -> Result<(), ApiError> {
            if !owned(row) { return Ok(()); }
            match row {
                Value::Object(_) => {
                    links(row)?;
                    for child in row.as_object_mut().unwrap().values_mut() {
                        visit(child, owned, links)?;
                    }
                }
                Value::Array(rows) => for child in rows { visit(child, owned, links)?; },
                _ => {}
            }
            Ok(())
        }
        for item in body.get_mut("items").and_then(Value::as_array_mut).into_iter().flatten() {
            if !owned(item) || !owned(&item["data"]) { continue; }
            if item["kind"] != "blocking" {
                links(item)?;
            }
            if let Some(data) = item.get_mut("data") { visit(data, &owned, &mut links)?; }
        }
        for item in body.get_mut("items").and_then(Value::as_array_mut).into_iter().flatten() {
            if item["kind"] == "blocking" && owned(item) && owned(&item["data"]) {
                if let Some(uuid) = item.pointer("/data/session_uuid").cloned() {
                    item["session_uuid"] = uuid;
                }
                link(item, "id", "session_uuid")?;
            }
        }
    }
    Ok(())
}

pub(super) async fn pa_mobile(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    method: axum::http::Method,
    body: Option<Json<Value>>,
) -> Result<Response, ApiError> {
    dispatch(&state, &headers, kode_relay_protocol::SETUP_KIND_PA_MOBILE, json!({
        "uri": uri.path_and_query().map(|value| value.as_str()),
        "method": method.as_str(),
        "body": body.map(|Json(value)| value),
    })).await
}
