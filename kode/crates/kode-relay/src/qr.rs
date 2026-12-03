use super::*;
use axum::extract::{Path, Query, State};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Handoffs {
    entries: HashMap<String, Handoff>,
    creations: std::collections::VecDeque<u64>,
}

struct Handoff {
    device_id: String,
    device_name: String,
    secret: String,
    code: String,
    expires_at: u64,
    approving: bool,
    tokens: Option<session::Issued>,
}

#[derive(Deserialize)]
pub(super) struct Device {
    device_id: Option<String>,
    device_name: Option<String>,
}

fn header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers.get(key)?.to_str().ok()
}

fn no_store(body: Value) -> impl IntoResponse {
    ([(header::CACHE_CONTROL, "no-store")], Json(body))
}

pub(super) async fn create(
    State(state): State<RelayState>,
    headers: HeaderMap,
    body: Option<Json<Device>>,
) -> Result<impl IntoResponse, ApiError> {
    state.sessions().ok_or(ApiError::Unavailable)?;
    let device_id = header(&headers, "x-kode-device-id")
        .map(str::to_owned)
        .or_else(|| body.as_ref()?.device_id.clone())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    if !valid_device_id(&device_id) {
        return Err(ApiError::BadRequest("invalid device id".into()));
    }
    let device_name = body
        .and_then(|Json(body)| body.device_name)
        .or_else(|| header(&headers, "x-kode-device-name").map(str::to_owned))
        .unwrap_or_else(|| "Kode host".into());
    if device_name.len() > 128 || device_name.chars().any(char::is_control) {
        return Err(ApiError::BadRequest("invalid device name".into()));
    }

    let host =
        header(&headers, "host").ok_or_else(|| ApiError::BadRequest("host required".into()))?;
    let scheme = match header(&headers, "x-forwarded-proto") {
        Some("http") => "http",
        _ if host.starts_with("localhost:") || host.starts_with("127.0.0.1:") => "http",
        _ => "https",
    };
    let relay = format!("{scheme}://{host}");
    let id = Uuid::new_v4().simple().to_string();
    let secret = Uuid::new_v4().simple().to_string();
    let code = Uuid::new_v4().simple().to_string();
    let now = now_ms() / 1000;
    let expires_at = now + 300;
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("relay", &relay)
        .append_pair("id", &id)
        .append_pair("code", &code)
        .append_pair("name", &device_name)
        .finish();
    let mut handoffs = state.inner.qr.lock();
    handoffs.entries.retain(|_, item| item.expires_at > now);
    handoffs.creations.retain(|time| time + 60 > now);
    if handoffs.creations.len() >= 120 || handoffs.entries.len() >= 512 {
        return Err(ApiError::TooManyRequests);
    }
    handoffs.creations.push_back(now);
    handoffs.entries.insert(
        id.clone(),
        Handoff {
            device_id,
            device_name,
            secret: secret.clone(),
            code: code.clone(),
            expires_at,
            approving: false,
            tokens: None,
        },
    );
    Ok(no_store(
        json!({"handoff_id":id,"secret":secret,"code":code,
        "qr_payload":format!("kode://qr-login?{query}"),"expires_at":expires_at}),
    ))
}

#[derive(Deserialize)]
pub(super) struct Approval {
    code: String,
}

fn expired() -> ApiError {
    ApiError::Conflict("QR handoff is expired or already used".into())
}

pub(super) async fn approve(
    State(state): State<RelayState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Approval>,
) -> Result<impl IntoResponse, ApiError> {
    let caller = state.authenticate(&headers).await?;
    let sessions = state.sessions().ok_or(ApiError::Unavailable)?;
    let (device_id, device_name) = {
        let mut handoffs = state.inner.qr.lock();
        let item = handoffs
            .entries
            .get_mut(&id)
            .filter(|item| {
                item.expires_at > now_ms() / 1000 && !item.approving && item.tokens.is_none()
            })
            .ok_or_else(expired)?;
        if !bool::from(item.code.as_bytes().ct_eq(body.code.as_bytes())) {
            return Err(ApiError::Unauthorized);
        }
        item.approving = true;
        (item.device_id.clone(), item.device_name.clone())
    };
    let issued = sessions
        .start(&caller.user_id, &device_id, &device_name, "qr")
        .await;
    let mut handoffs = state.inner.qr.lock();
    let item = handoffs.entries.get_mut(&id).ok_or_else(expired)?;
    item.approving = false;
    item.tokens = Some(issued?);
    Ok(no_store(
        json!({"ok":true,"device_id":device_id,"device_name":device_name}),
    ))
}

#[derive(Deserialize)]
pub(super) struct Poll {
    secret: String,
}

pub(super) async fn poll(
    State(state): State<RelayState>,
    Path(id): Path<String>,
    Query(query): Query<Poll>,
) -> Result<impl IntoResponse, ApiError> {
    let mut handoffs = state.inner.qr.lock();
    let item = handoffs
        .entries
        .get_mut(&id)
        .filter(|item| item.expires_at > now_ms() / 1000)
        .ok_or_else(expired)?;
    if !bool::from(item.secret.as_bytes().ct_eq(query.secret.as_bytes())) {
        return Err(ApiError::Unauthorized);
    }
    if let Some(tokens) = item.tokens.take() {
        handoffs.entries.remove(&id);
        return Ok(no_store(
            json!({"status":"approved","access_token":tokens.access_token,
            "refresh_token":tokens.refresh_token,"expires_in":tokens.expires_in,
            "user_id":tokens.session.user_id,"session":"relay","provider":"qr"}),
        ));
    }
    Ok(no_store(
        json!({"status":"pending","expires_at":item.expires_at}),
    ))
}
