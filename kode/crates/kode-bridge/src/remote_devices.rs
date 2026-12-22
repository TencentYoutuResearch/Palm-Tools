//! Desktop view of the account's other devices.
//!
//! A signed-in desktop is also a viewer: it calls the relay's phone API
//! (`account-relay-protocol.md` § Phone API) with the account token, exactly
//! like the mobile app, including session lifecycle operations.
//!
//! Every session call extends that desktop's viewing lease, so a remote
//! desktop streams only while this one is looking at it.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::cloud_sync::CloudSyncManager;

const DEVICE_HEADER: &str = "X-Kode-Device";

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    /// The account's devices; `self_device_id` names this desktop.
    Devices,
    Image {
        device_id: Option<String>,
        id: String,
    },
    FilePreview {
        device_id: String,
        session_id: i64,
        path: String,
        offset: u64,
    },
    Sessions {
        device_id: String,
    },
    History {
        device_id: String,
        session_id: i64,
        from: Option<u64>,
        limit: Option<u32>,
        /// Exclusive timestamp cursor for loading older pages.
        #[serde(default)]
        before: Option<u64>,
        /// Exclusive semantic sequence cursor (preferred over the legacy `from`
        /// millisecond watermark). Optional so older callers keep the old path.
        #[serde(default)]
        after_seq: Option<u64>,
    },
    CreateSession {
        device_id: String,
        body: Value,
    },
    DeleteSession {
        device_id: String,
        session_id: i64,
    },
    Command {
        device_id: String,
        session_id: i64,
        op: String,
        body: Value,
    },
}

const COMMAND_OPS: [&str; 6] = [
    "input",
    "interrupt",
    "answer",
    "plan_response",
    "mode",
    "model",
];

/// Relay method, path, target device and body for `request`.
///
/// Public so node-level consumers and integration tests can assert the exact
/// wire path without standing up a relay.
pub fn route(
    request: Request,
) -> Result<(reqwest::Method, String, Option<String>, Option<Value>), String> {
    use reqwest::Method;
    Ok(match request {
        Request::Image { .. } => return Err("image requests use the chunk reader".into()),
        Request::FilePreview {
            device_id,
            session_id,
            path,
            offset,
        } => {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("path", &path)
                .append_pair("offset", &offset.to_string())
                .finish();
            (
                Method::GET,
                format!("/api/v1/sessions/{session_id}/file-preview?{query}"),
                Some(device_id),
                None,
            )
        }
        Request::Devices => (Method::GET, "/api/v1/account/devices".into(), None, None),
        Request::CreateSession { device_id, body } => (
            Method::POST,
            "/api/v1/sessions".into(),
            Some(device_id),
            Some(body),
        ),
        Request::DeleteSession {
            device_id,
            session_id,
        } => (
            Method::DELETE,
            format!("/api/v1/sessions/{session_id}"),
            Some(device_id),
            None,
        ),
        Request::Sessions { device_id } => (
            Method::GET,
            "/api/v1/sessions".into(),
            Some(device_id),
            None,
        ),
        Request::History {
            device_id,
            session_id,
            from,
            limit,
            before,
            after_seq,
        } => {
            let mut path = format!(
                "/api/v1/sessions/{session_id}/history?from={}&limit={}",
                from.unwrap_or(0),
                limit.unwrap_or(1000).clamp(1, 2000)
            );
            // Append-only: without `after_seq` the path stays byte-for-byte the
            // same as before the sequence cursor was introduced.
            if let Some(before) = before {
                path.push_str(&format!("&before={before}"));
            }
            if let Some(seq) = after_seq {
                path.push_str(&format!("&after_seq={seq}"));
            }
            (Method::GET, path, Some(device_id), None)
        }
        Request::Command {
            device_id,
            session_id,
            op,
            body,
        } => {
            if !COMMAND_OPS.contains(&op.as_str()) {
                return Err(format!("unsupported device command: {op}"));
            }
            (
                Method::POST,
                format!("/api/v1/sessions/{session_id}/{op}"),
                Some(device_id),
                Some(body),
            )
        }
    })
}

pub async fn call(manager: &CloudSyncManager, request: Request) -> Result<Value, String> {
    let request = match request {
        Request::Image { device_id, id } => return image(manager, device_id, id).await,
        request => request,
    };
    let devices = matches!(request, Request::Devices);
    let (method, path, device, body) = route(request)?;
    let (server_url, token, self_device_id) = manager.account_viewer().await?;
    let response = relay_request(&server_url, &token, method, &path, device, body)
        .send()
        .await
        .map_err(|error| format!("cannot reach the account relay: {error}"))?;
    let status = response.status();
    if devices && status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(format!("account relay returned {status}"));
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    let mut value = relay_value(status, &bytes)?;
    if devices && value.is_object() {
        value["self_device_id"] = json!(self_device_id);
    }
    Ok(value)
}

fn relay_value(status: reqwest::StatusCode, bytes: &[u8]) -> Result<Value, String> {
    if !status.is_success() {
        let value: Value = serde_json::from_slice(bytes).unwrap_or_default();
        return Err(value["detail"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| format!("account relay returned {status}")));
    }
    if bytes.is_empty() {
        Ok(json!({"ok": true}))
    } else {
        serde_json::from_slice(bytes).map_err(|e| e.to_string())
    }
}

fn relay_request(
    server_url: &str,
    token: &str,
    method: reqwest::Method,
    path: &str,
    device: Option<String>,
    body: Option<Value>,
) -> reqwest::RequestBuilder {
    let mut builder = http()
        .request(method.clone(), format!("{server_url}{path}"))
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30));
    if let Some(device) = device {
        builder = builder
            .header(kode_relay_protocol::NODE_HEADER, &device)
            .header(DEVICE_HEADER, device);
    }
    if matches!(method, reqwest::Method::POST | reqwest::Method::DELETE) {
        let key = body
            .as_ref()
            .and_then(|b| b["idempotency_key"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        builder = builder.header("Idempotency-Key", key);
    }
    if let Some(body) = body {
        builder = builder.json(&body);
    }
    builder
}

async fn image(
    manager: &CloudSyncManager,
    device: Option<String>,
    id: String,
) -> Result<Value, String> {
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("invalid image id".into());
    }
    let local_id = manager.installation_id();
    let local_root = crate::session_images::root();
    if let Some(value) = cached_image(&local_root, &id).await {
        return Ok(value);
    }
    let device = device
        .filter(|value| !value.is_empty() && value != &local_id)
        .ok_or("image is missing or invalid")?;
    if device.len() > 128
        || !device
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("invalid device id".into());
    }
    let root = local_root
        .with_file_name("remote-device-images")
        .join(&device);
    let (server, token, _) = manager.account_viewer().await?;
    if let Some(value) = cached_image(&root, &id).await {
        return Ok(value);
    }
    let (mime, bytes) = read_image_chunks(&id, |offset| {
        let (id, server, token, device) = (&id, &server, &token, &device);
        async move {
            http()
                .get(format!("{server}/api/v1/images/{id}?offset={offset}"))
                .bearer_auth(token)
                .header(DEVICE_HEADER, device)
                .timeout(std::time::Duration::from_secs(30))
                .send()
                .await
                .map_err(|e| e.to_string())?
                .error_for_status()
                .map_err(|e| e.to_string())?
                .json()
                .await
                .map_err(|e| e.to_string())
        }
    })
    .await?;
    let path = image_path(&root, &id, &mime)?;
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|e| e.to_string())?;
    let temporary = root.join(uuid::Uuid::new_v4().to_string());
    let result = async {
        tokio::fs::write(&temporary, &bytes).await?;
        tokio::fs::rename(&temporary, &path).await
    }
    .await;
    if let Err(error) = result {
        let _ = tokio::fs::remove_file(&temporary).await;
        return Err(error.to_string());
    }
    Ok(image_response(&id, &mime, &bytes, &path))
}

async fn cached_image(root: &std::path::Path, id: &str) -> Option<Value> {
    use kode_relay_protocol::MAX_ATTACHMENT_BYTES;
    for mime in ["image/png", "image/jpeg", "image/gif", "image/webp"] {
        let path = image_path(root, id, mime).ok()?;
        if let Ok(meta) = tokio::fs::metadata(&path).await {
            if meta.is_file() && meta.len() <= MAX_ATTACHMENT_BYTES {
                if let Ok(bytes) = tokio::fs::read(&path).await {
                    if bytes.len() as u64 <= MAX_ATTACHMENT_BYTES && valid_image(mime, &bytes) {
                        return Some(image_response(id, mime, &bytes, &path));
                    }
                }
            }
        }
    }
    None
}

pub(crate) async fn read_image_chunks<F, Fut>(
    id: &str,
    mut fetch: F,
) -> Result<(String, Vec<u8>), String>
where
    F: FnMut(u64) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    use kode_relay_protocol::{IMAGE_CHUNK_BYTES, MAX_ATTACHMENT_BYTES};
    let mut bytes = Vec::new();
    let mut expected = None;
    let mime = loop {
        let offset = bytes.len() as u64;
        let chunk = fetch(offset).await?;
        let size = chunk["size"]
            .as_u64()
            .filter(|size| *size > 0 && *size <= MAX_ATTACHMENT_BYTES)
            .ok_or("invalid image size")?;
        let mime = chunk["mime"].as_str().ok_or("missing image MIME type")?;
        if chunk["id"] != id
            || chunk["offset"].as_u64() != Some(offset)
            || expected
                .as_ref()
                .is_some_and(|previous| previous != &(size, mime.to_owned()))
        {
            return Err("inconsistent image chunk metadata".into());
        }
        let encoded = chunk["data"]
            .as_str()
            .filter(|data| data.len() <= IMAGE_CHUNK_BYTES.div_ceil(3) * 4)
            .ok_or("invalid image chunk length")?;
        let data = STANDARD.decode(encoded).map_err(|e| e.to_string())?;
        let end = offset + data.len() as u64;
        if data.is_empty()
            || data.len() > IMAGE_CHUNK_BYTES
            || end > size
            || chunk["complete"].as_bool() != Some(end == size)
        {
            return Err("invalid image chunk boundaries".into());
        }
        bytes.extend(data);
        if end == size {
            break mime.to_owned();
        }
        expected = Some((size, mime.to_owned()));
    };
    if !valid_image(&mime, &bytes) {
        return Err("image bytes do not match the reported MIME type".into());
    }
    Ok((mime, bytes))
}

fn image_path(root: &std::path::Path, id: &str, mime: &str) -> Result<std::path::PathBuf, String> {
    let ext = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => return Err("unsupported image MIME type".into()),
    };
    Ok(root.join(format!("{id}.{ext}")))
}

pub(crate) fn valid_image(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

fn image_response(id: &str, mime: &str, bytes: &[u8], path: &std::path::Path) -> Value {
    json!({"id": id, "mime": mime, "size": bytes.len(), "data_base64": STANDARD.encode(bytes), "cached_path": path})
}

fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(value: Value) -> Result<Request, serde_json::Error> {
        serde_json::from_value(value)
    }

    #[tokio::test]
    async fn image_chunks_are_reassembled_and_wrong_offsets_are_rejected() {
        let id = "a".repeat(32);
        let mut offsets = Vec::new();
        let (mime, bytes) = read_image_chunks(&id, |offset| {
            offsets.push(offset);
            let (data, complete) = if offset == 0 {
                (b"GIF89a".as_slice(), false)
            } else {
                (b"pixels".as_slice(), true)
            };
            std::future::ready(Ok(json!({
                "id": id, "mime": "image/gif", "size": 12,
                "offset": offset, "data": STANDARD.encode(data), "complete": complete,
            })))
        })
        .await
        .unwrap();
        assert_eq!(offsets, [0, 6]);
        assert_eq!(mime, "image/gif");
        assert_eq!(bytes, b"GIF89apixels");
        assert!(read_image_chunks(&id, |_| std::future::ready(Ok(json!({
            "id": id, "mime": "image/gif", "size": 6, "offset": 1,
            "data": STANDARD.encode(b"GIF89a"), "complete": true,
        }))))
        .await
        .is_err());
    }

    #[test]
    fn empty_success_is_acknowledged_but_errors_are_not() {
        use reqwest::StatusCode;
        assert_eq!(relay_value(StatusCode::NO_CONTENT, b"").unwrap(), json!({"ok":true}));
        assert!(relay_value(StatusCode::NOT_FOUND, b"").is_err());
        assert!(relay_value(StatusCode::OK, b"not-json").is_err());
    }

    #[test]
    fn session_lifecycle_routes_and_headers() {
        let (_, path, device, _) =
            route(parse(json!({"action":"history","device_id":"d","session_id":7})).unwrap())
                .unwrap();
        assert_eq!(path, "/api/v1/sessions/7/history?from=0&limit=1000");
        assert_eq!(device.as_deref(), Some("d"));
        // The new cursor is optional in both the enum and its tagged JSON form.
        let (_, path, _, _) = route(
            parse(json!({
                "action": "history", "device_id": "d", "session_id": 7,
                "from": 2, "limit": 5
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(path, "/api/v1/sessions/7/history?from=2&limit=5");
        let (_, path, _, _) = route(
            parse(json!({
                "action": "history", "device_id": "d", "session_id": 7,
                "from": 2, "limit": 5, "after_seq": 41
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            path,
            "/api/v1/sessions/7/history?from=2&limit=5&after_seq=41"
        );
        let (_, path, _, _) = route(
            parse(json!({
                "action": "history", "device_id": "d", "session_id": 7,
                "from": 0, "limit": 100, "before": 900
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            path,
            "/api/v1/sessions/7/history?from=0&limit=100&before=900"
        );
        let (_, path, _, _) = route(Request::History {
            device_id: "d".into(),
            session_id: 7,
            from: None,
            limit: None,
            before: None,
            after_seq: Some(0),
        })
        .unwrap();
        assert_eq!(
            path,
            "/api/v1/sessions/7/history?from=0&limit=1000&after_seq=0"
        );
        let (method, path, _, _) = route(parse(json!({"action":"command","device_id":"d","session_id":7,"op":"input","body":{"text":"hi"}})).unwrap()).unwrap();
        assert_eq!(
            (method, path.as_str()),
            (reqwest::Method::POST, "/api/v1/sessions/7/input")
        );
        for (request, method, path) in [
            (
                json!({"action":"create_session","device_id":"d","body":{}}),
                "POST",
                "/api/v1/sessions",
            ),
            (
                json!({"action":"delete_session","device_id":"d","session_id":7}),
                "DELETE",
                "/api/v1/sessions/7",
            ),
            (
                json!({"action":"command","device_id":"d","session_id":7,"op":"mode","body":{}}),
                "POST",
                "/api/v1/sessions/7/mode",
            ),
            (
                json!({"action":"command","device_id":"d","session_id":7,"op":"model","body":{}}),
                "POST",
                "/api/v1/sessions/7/model",
            ),
        ] {
            let (m, p, d, b) = route(parse(request).unwrap()).unwrap();
            let req = relay_request("https://relay.example", "token", m, &p, d, b)
                .build()
                .unwrap();
            assert_eq!(req.url().path(), path);
            assert_eq!(req.method().as_str(), method);
            assert_eq!(req.headers()["X-Kode-Node-Id"], "d");
            assert!(req.headers().contains_key("Idempotency-Key"));
        }
        for op in ["../../bindings/current", ""] {
            let request =
                parse(json!({"action":"command","device_id":"d","session_id":7,"op":op,"body":{}}))
                    .unwrap();
            assert!(route(request).is_err(), "{op}");
        }
        assert!(parse(json!({"action":"delete","device_id":"d","session_id":7})).is_err());
        assert!(parse(json!({"action":"sessions","device_id":"d","path":"/api/v1/x"})).is_err());
    }
}
