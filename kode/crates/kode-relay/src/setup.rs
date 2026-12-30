//! Requests answered by the online desktop: backend/model/directory pickers,
//! session creation, and history. The relay stores no history; every page is
//! read from the desktop and merged with recent command receipts, which the
//! phone waits on through `/history`.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use kode_relay_protocol::{
    ServerFrame, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_REQUEST_BYTES, SETUP_KIND_ATTACHMENT,
    SETUP_KIND_HISTORY, SETUP_KIND_IMAGE,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{
    device_from_headers, idempotency_key,
    mobile::touch,
    now_ms,
    tenant::{CreateReceipt, Device, Reply},
    ApiError, Caller, RelayState,
};

pub(crate) async fn backends(
    State(state): State<RelayState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device_id) = open(&state, &headers).await?;
    Ok(response(
        request(&state, &caller, &device_id, "backends", json!({})).await?,
    ))
}

#[derive(Deserialize)]
pub(crate) struct ModelHintQuery {
    model_hint: Option<String>,
}

pub(crate) async fn models(
    State(state): State<RelayState>,
    Path(key): Path<String>,
    Query(query): Query<ModelHintQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device_id) = open(&state, &headers).await?;
    let mut payload = json!({"backend_key": key});
    if let Some(hint) = query.model_hint {
        payload["model_hint"] = json!(hint);
    }
    Ok(response(
        request(&state, &caller, &device_id, "models", payload).await?,
    ))
}

#[derive(Deserialize)]
pub(crate) struct DirectoryQuery {
    path: Option<String>,
    #[serde(default)]
    show_hidden: bool,
}

pub(crate) async fn directories(
    State(state): State<RelayState>,
    Query(query): Query<DirectoryQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device_id) = open(&state, &headers).await?;
    let payload = json!({ "path": query.path, "show_hidden": query.show_hidden });
    Ok(response(
        request(&state, &caller, &device_id, "directories", payload).await?,
    ))
}

#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    from: Option<u64>,
    before: Option<u64>,
    limit: Option<usize>,
}

pub(crate) async fn file_preview(
    State(state): State<RelayState>,
    Path(session_id): Path<i64>,
    Query(query): Query<kode_relay_protocol::FilePreviewQuery>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri, headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device_id) = open(&state, &headers).await?;
    let local_session_id = {
        let tenant = caller.tenant.lock();
        tenant
            .devices
            .get(&device_id)
            .and_then(|device| device.sessions.live(session_id))
            .map(|entry| entry.local_id)
            .ok_or_else(|| ApiError::NotFound(format!("session {session_id}")))?
    };
    let payload = query.setup_payload(local_session_id, uri.path());
    Ok(response(request(&state,&caller,&device_id,kode_relay_protocol::SETUP_KIND_FILE_PREVIEW,payload).await?))
}

/// Stream bounded desktop replies to the HTTP client as it consumes them.
pub(crate) async fn media(
    State(state): State<RelayState>,
    Path(session_id): Path<i64>,
    Query(query): Query<kode_relay_protocol::FilePreviewQuery>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if query.chunk {
        return file_preview(State(state), Path(session_id), Query(query), axum::extract::OriginalUri(uri), headers).await;
    }
    let (caller, device_id) = open(&state, &headers).await?;
    let local_session_id = {
        let tenant = caller.tenant.lock();
        tenant
            .devices
            .get(&device_id)
            .and_then(|device| device.sessions.live(session_id))
            .map(|entry| entry.local_id)
            .ok_or_else(|| ApiError::NotFound(format!("session {session_id}")))?
    };
    let archive = uri.path().ends_with("/fs-archive");
    let download = uri.path().ends_with("/fs-download") || archive;
    let operation = if archive { Some("archive") } else { download.then_some("download") };
    let archive_id = archive.then(|| uuid::Uuid::new_v4().to_string());
    let payload = json!({"local_session_id":local_session_id,"path":query.path,"offset":0,"media":true,"operation":operation,"archive_id":archive_id});
    let (status, first) = request(&state, &caller, &device_id,
        kode_relay_protocol::SETUP_KIND_FILE_PREVIEW, payload.clone()).await?;
    if status != 200 { return Ok(response((status, first))); }
    let read = move |offset| {
        let mut payload = payload.clone();
        payload["offset"] = json!(offset);
        let (state, caller, device_id) = (state.clone(), caller.clone(), device_id.clone());
        async move {
            request(&state, &caller, &device_id, kode_relay_protocol::SETUP_KIND_FILE_PREVIEW, payload)
                .await.map_err(|_| std::io::Error::other("desktop media request failed"))
        }
    };
    let path = if archive {
        let name = query.path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|name| !matches!(*name, "" | "." | "..")).unwrap_or("workspace");
        format!("{name}.zip")
    } else {
        query.path
    };
    let headers = if archive { HeaderMap::new() } else { headers };
    Ok(kode_relay_protocol::media::stream(&headers, &path, first, read, download))
}


pub(crate) async fn history(
    State(state): State<RelayState>,
    Path(session_id): Path<i64>,
    Query(query): Query<HistoryQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device_id) = open(&state, &headers).await?;
    let local_session_id = {
        let tenant = caller.tenant.lock();
        tenant
            .devices
            .get(&device_id)
            .and_then(|device| device.sessions.live(session_id))
            .map(|entry| entry.local_id)
            .ok_or_else(|| ApiError::NotFound(format!("session {session_id}")))?
    };
    let from = query.from.unwrap_or(0);
    let limit = query.limit.unwrap_or(1000).clamp(1, 2000);
    let mut payload = json!({ "local_session_id": local_session_id, "from": from, "limit": limit });
    if let Some(before) = query.before {
        payload["before"] = json!(before);
    }
    let (status, body) = request(&state, &caller, &device_id, SETUP_KIND_HISTORY, payload).await?;
    if !(200..300).contains(&status) {
        return Ok(response((status, body)));
    }
    let raw = body["events"].as_array().cloned().unwrap_or_default();
    let tenant = caller.tenant.lock();
    let device = tenant
        .devices
        .get(&device_id)
        .ok_or_else(|| ApiError::NotFound("device".into()))?;
    let mut events = device.sessions.translate_history(device.boot_id.as_deref().unwrap_or_default(), session_id, &raw);
    events.extend(
        device
            .commands
            .values()
            .filter(|receipt| {
                receipt.cloud_session_id == session_id
                    && receipt.envelope.ts >= from
                    && query
                        .before
                        .map_or(true, |before| receipt.envelope.ts < before)
            })
            .map(|receipt| receipt.envelope.clone()),
    );
    if let Some(before) = query.before {
        events.retain(|event| event.ts < before);
    }
    events.sort_by_key(|event| event.ts);
    Ok(Json(json!({ "events": events })).into_response())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AttachmentChunk {
    upload_id: String,
    name: String,
    size: u64,
    offset: u64,
    data: String,
}

/// One ordered chunk of a phone attachment, written by the desktop into its
/// temp directory. The relay keeps no copy; it only bounds the request.
pub(crate) async fn attachment(
    State(state): State<RelayState>,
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
    let (caller, device_id) = open(&state, &headers).await?;
    let payload = serde_json::to_value(&chunk).unwrap_or(Value::Null);
    Ok(response(
        request(&state, &caller, &device_id, SETUP_KIND_ATTACHMENT, payload).await?,
    ))
}

/// One chunk of a transcript image the desktop cached for phones.
pub(crate) async fn image(
    State(state): State<RelayState>,
    Path(id): Path<String>,
    Query(query): Query<kode_relay_protocol::ImageQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if id.is_empty() || id.len() > 64 {
        return Err(ApiError::BadRequest("Invalid image id".into()));
    }
    let (caller, device_id) = open(&state, &headers).await?;
    let payload = query.setup_payload(id);
    Ok(response(
        request(&state, &caller, &device_id, SETUP_KIND_IMAGE, payload).await?,
    ))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateRequest {
    backend_key: String,
    cwd: Option<String>,
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permission_mode: Option<String>,
}

pub(crate) async fn create(
    State(state): State<RelayState>,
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
            !matches!(
                v,
                "default" | "acceptEdits" | "plan" | "bypass" | "bypassPermissions"
            )
        })
    {
        return Err(ApiError::BadRequest(
            "Invalid backend, path, model or permission mode".into(),
        ));
    }
    let key = idempotency_key(&headers)
        .ok_or_else(|| ApiError::BadRequest("Idempotency-Key is required".into()))?;
    if durable && !key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX) {
        return Err(ApiError::BadRequest("Dispatch creation requires a dispatch idempotency key".into()));
    }
    let (caller, device_id) = open(&state, &headers).await?;
    let mut payload = serde_json::to_value(&req).unwrap_or(Value::Null);
    if durable {
        payload["idempotency_key"] = json!(key);
        payload.as_object_mut().expect("serialized create request is an object").extend(dispatch_fields);
    }
    let payload_text = payload.to_string();
    let request_id;
    {
        let mut tenant = caller.tenant.lock();
        let device = tenant
            .devices
            .get_mut(&device_id)
            .ok_or_else(|| ApiError::NotFound("device".into()))?;
        if durable && !device.capabilities.iter().any(|feature| feature == kode_relay_protocol::FEATURE_DISPATCH_CREATE) {
            return Err(ApiError::Conflict("Desktop does not support durable dispatch creation".into()));
        }
        if let Some(existing) = device.creates.get(&key) {
            if existing.payload != payload_text {
                return Err(ApiError::Conflict(
                    "A creation request cannot be changed when checking its result".into(),
                ));
            }
            if let Some(reply) = &existing.result {
                return Ok(response(reply.clone()));
            }
            if !durable || device.setup_pending.contains_key(&existing.request_id) {
                return Ok(response((202, json!({"error":"creation_unconfirmed","detail":"Creation is still pending or its result is unknown. Check again using the same request."}))));
            }
            request_id = existing.request_id.clone();
        } else {
            if device.agent.is_none() {
                return Err(ApiError::Conflict(
                    "Desktop is offline; session was not created".into(),
                ));
            }
            request_id = format!("setup_{}", Uuid::new_v4().simple());
            device.creates.insert(
                key.clone(),
                CreateReceipt {
                    request_id: request_id.clone(),
                    payload: payload_text,
                    result: None,
                    created_ms: now_ms(),
                },
            );
        }
    }
    let reply = send(
        &state,
        &caller,
        &device_id,
        &request_id,
        "create_session",
        payload,
    )
    .await?;
    let reply = match reply {
        Some(reply) => reply,
        None => (
            504,
            json!({"error":"creation_unconfirmed","detail":"Creation result is unknown. Check again using the same request; do not create another session."}),
        ),
    };
    Ok(response(reply))
}

async fn open(state: &RelayState, headers: &HeaderMap) -> Result<(Caller, String), ApiError> {
    let caller = state.authenticate(headers).await?;
    let device_id = device_from_headers(headers)?;
    touch(state, &caller, &device_id).await?;
    Ok((caller, device_id))
}

/// Read-only desktop request; a missing reply becomes 504.
pub(crate) async fn request(
    state: &RelayState,
    caller: &Caller,
    device_id: &str,
    kind: &str,
    payload: Value,
) -> Result<Reply, ApiError> {
    let request_id = format!("setup_{}", Uuid::new_v4().simple());
    Ok(send(state, caller, device_id, &request_id, kind, payload)
        .await?
        .unwrap_or_else(|| {
            (
                504,
                json!({"error":"desktop_timeout","detail":"Desktop did not respond. Update the desktop app, then retry."}),
            )
        }))
}

async fn send(
    state: &RelayState,
    caller: &Caller,
    device_id: &str,
    request_id: &str,
    kind: &str,
    payload: Value,
) -> Result<Option<Reply>, ApiError> {
    let (tx, rx) = oneshot::channel();
    {
        let mut tenant = caller.tenant.lock();
        let device = tenant
            .devices
            .get_mut(device_id)
            .ok_or_else(|| ApiError::NotFound("device".into()))?;
        let agent = device
            .agent
            .clone()
            .ok_or_else(|| ApiError::Conflict("Desktop is offline; connect it and retry".into()))?;
        if device.setup_pending.contains_key(request_id) {
            return Ok(Some((202, json!({"error":"creation_unconfirmed","detail":"Creation is still pending."}))));
        }
        device.setup_pending.insert(request_id.to_string(), tx);
        let frame = ServerFrame::SetupRequest {
            request_id: request_id.to_string(),
            kind: kind.into(),
            payload,
            expires_at: now_ms() + state.timings().command_ttl.as_millis() as u64,
        };
        if agent.tx.send(frame).is_err() {
            device.setup_pending.remove(request_id);
            return Ok(Some((
                409,
                json!({"error":"desktop_offline","detail":"Desktop disconnected; request was not sent"}),
            )));
        }
    }
    struct Pending<'a>(&'a Caller, &'a str, &'a str);
    impl Drop for Pending<'_> {
        fn drop(&mut self) {
            if let Some(device) = self.0.tenant.lock().devices.get_mut(self.1) {
                device.setup_pending.remove(self.2);
            }
        }
    }
    let _pending = Pending(caller, device_id, request_id);
    let result = tokio::time::timeout(state.timings().setup_timeout, rx).await;
    Ok(match result {
        Ok(Ok(reply)) => Some(reply),
        _ => None,
    })
}

/// Applies a desktop's setup reply. Created sessions join the index under the
/// replying boot so later events and commands resolve to the same phone id.
pub(crate) fn complete(
    device: &mut Device,
    request_id: &str,
    boot_id: &str,
    status: u16,
    mut body: Value,
    now: u64,
) {
    let create_key = device
        .creates
        .iter()
        .find(|(_, receipt)| receipt.request_id == request_id && receipt.result.is_none())
        .map(|(key, _)| key.clone());
    if let Some(key) = &create_key {
        if (200..300).contains(&status) {
            if let Some(local_id) = body["id"].as_u64() {
                let (cloud_id, created) = device.sessions.upsert(boot_id, local_id, body);
                body = device
                    .sessions
                    .live(cloud_id)
                    .map(|entry| entry.dto.clone())
                    .unwrap_or(Value::Null);
                let kind = if created {
                    "session.created"
                } else {
                    "session.updated"
                };
                device.publish(kode_relay_protocol::CloudEnvelope::new(
                    cloud_id,
                    kind,
                    body.clone(),
                    now,
                ));
            }
        }
        if let Some(receipt) = device.creates.get_mut(key) {
            if !key.starts_with(kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX) || (200..300).contains(&status) {
                receipt.result = Some((status, body.clone()));
            }
        }
    }
    if let Some(tx) = device.setup_pending.remove(request_id) {
        let _ = tx.send((status, body));
    }
}

pub(crate) fn response((status, body): Reply) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
        Json(body),
    )
        .into_response()
}

pub(crate) async fn model_quota(
    axum::extract::State(state): axum::extract::State<RelayState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<kode_relay_protocol::ModelQuotaQuery>,
) -> Result<Response, ApiError> {
    let kind = kode_relay_protocol::SETUP_KIND_MODEL_QUOTA;
    let (caller, device) = open(&state, &headers).await?;
    let (status, body) = request(&state, &caller, &device, kind, json!(query)).await?;
    Ok(response(kode_relay_protocol::model_quota_reply(status, body)))
}

pub(crate) async fn memory_pending(
    axum::extract::State(state): axum::extract::State<RelayState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(request(&state, &caller, &device, kode_relay_protocol::SETUP_KIND_MEMORY_PENDING, json!({})).await?))
}

pub(crate) async fn memory_review(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<MemoryReview>,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(request(&state, &caller, &device, kode_relay_protocol::SETUP_KIND_MEMORY_REVIEW, json!({"id":id,"verdict":body.verdict})).await?))
}

pub(crate) async fn memory_search(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Query(query): Query<MemorySearch>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(request(&state, &caller, &device, kode_relay_protocol::SETUP_KIND_MEMORY_SEARCH, json!(query)).await?))
}

pub(crate) async fn memory_recent(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Query(query): Query<MemoryRecent>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(request(&state, &caller, &device, kode_relay_protocol::SETUP_KIND_MEMORY_RECENT, json!(query)).await?))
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
    State(state): State<RelayState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(
        request(
            &state,
            &caller,
            &device,
            kode_relay_protocol::SETUP_KIND_BOT_ROSTER,
            json!({}),
        )
        .await?,
    ))
}

pub(crate) async fn bot_watches(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Query(query): Query<BotFilterQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(
        request(
            &state,
            &caller,
            &device,
            kode_relay_protocol::SETUP_KIND_BOT_WATCHES,
            json!(query),
        )
        .await?,
    ))
}

pub(crate) async fn bot_tasks_list(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Query(query): Query<BotFilterQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(
        request(
            &state,
            &caller,
            &device,
            kode_relay_protocol::SETUP_KIND_BOT_TASKS_LIST,
            json!(query),
        )
        .await?,
    ))
}

pub(crate) async fn bot_tasks_change(
    axum::extract::State(state): axum::extract::State<RelayState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(
        request(
            &state,
            &caller,
            &device,
            kode_relay_protocol::SETUP_KIND_BOT_TASKS_CHANGE,
            body,
        )
        .await?,
    ))
}

pub(crate) async fn session_cursor_get(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(
        request(
            &state,
            &caller,
            &device,
            kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_GET,
            json!({"session_id": id}),
        )
        .await?,
    ))
}

pub(crate) async fn session_cursor_advance(
    axum::extract::State(state): axum::extract::State<RelayState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(
        request(
            &state,
            &caller,
            &device,
            kode_relay_protocol::SETUP_KIND_SESSION_CURSOR_ADVANCE,
            json!({"session_id": id, "body": body}),
        )
        .await?,
    ))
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

pub(crate) async fn activity(
    State(state): State<RelayState>, headers: HeaderMap, Query(query): Query<Value>,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(request(&state, &caller, &device, "activity.list", query).await?))
}

pub(crate) async fn activity_act(
    State(state): State<RelayState>, headers: HeaderMap, Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let (caller, device) = open(&state, &headers).await?;
    Ok(response(request(&state, &caller, &device, "activity.act", body).await?))
}
