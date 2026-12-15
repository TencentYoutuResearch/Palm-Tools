//! Transcript images for phones. Backends keep pasted screenshots and image
//! tool results inline (base64 / data URL) or as local blob files; events must
//! not carry those bytes, so the semantic tail stores each image once under a
//! content id in `<cache>/kode/session-images/<id>.<ext>` and the event only
//! names `{ id, mime, size }`. Phones read the file back in chunks through the
//! `image` setup request and keep their own copy.
//!
//! Files older than [`RETENTION`] are swept at most hourly when a new image is
//! stored. A semantic tail replays its transcript from the start, so images of
//! a live session come back after a sweep or a cache wipe.
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::Engine;
use kode_relay_protocol::{IMAGE_CHUNK_BYTES, MAX_ATTACHMENT_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const RETENTION: Duration = Duration::from_secs(7 * 24 * 3600);
const SWEEP_INTERVAL_SECS: u64 = 3600;
const ID_LEN: usize = 32;

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == ID_LEN && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

static LAST_SWEEP: AtomicU64 = AtomicU64::new(0);

pub fn root() -> PathBuf {
    if cfg!(test) {
        return std::env::temp_dir().join("kode-session-images-test");
    }
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("kode")
        .join("session-images")
}

fn extension(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

fn mime_of(ext: &str) -> &'static str {
    match ext {
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/png",
    }
}

fn content_id(seed: &[u8]) -> String {
    let digest = Sha256::digest(seed);
    digest
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()[..ID_LEN]
        .to_string()
}

fn image_ref(id: &str, mime: &str, size: u64) -> Value {
    json!({ "id": id, "mime": mime, "size": size })
}

/// In-memory projections can outlive a sweep of the on-disk image cache.
pub(crate) fn is_cached(image: &Value) -> bool {
    let Some(id) = image["id"].as_str() else { return false };
    let Some(ext) = image["mime"].as_str().and_then(extension) else { return false };
    id.len() == ID_LEN
        && id.bytes().all(|b| b.is_ascii_hexdigit())
        && root().join(format!("{id}.{ext}")).is_file()
}

/// `{ id, mime, size }` for a base64 image, storing it on first sight.
pub fn from_base64(mime: &str, data: &str) -> Option<Value> {
    store_base64(&root(), mime, data, SystemTime::now())
}

/// Same as [`from_base64`] for a `data:image/...;base64,...` URL.
pub fn from_data_url(url: &str) -> Option<Value> {
    let rest = url.strip_prefix("data:")?;
    let (mime, data) = rest.split_once(";base64,")?;
    from_base64(mime, data)
}

/// Copies a local image file (e.g. a CodeBuddy blob) into the cache.
pub fn from_file(path: &str, mime: Option<&str>) -> Option<Value> {
    store_file(&root(), Path::new(path), mime, SystemTime::now())
}

/// Resolves a local image reference in the publishing session's workspace.
pub fn from_reference(reference: &str, cwd: Option<&str>, mime: Option<&str>) -> Option<Value> {
    if reference.starts_with("data:") {
        return from_data_url(reference);
    }
    let path = if reference.starts_with("file://") {
        url::Url::parse(reference).ok()?.to_file_path().ok()?
    } else if reference.starts_with("~/") {
        crate::file_preview::SessionRoots::new(PathBuf::from(cwd.unwrap_or_default()))
            .resolve(reference).ok()?
    } else if reference.contains("://") {
        return None;
    } else {
        PathBuf::from(reference)
    };
    if crate::file_preview::sensitive(&path) || path.components().any(|part| part == std::path::Component::ParentDir) {
        return None;
    }
    let path = if path.is_absolute() {
        path
    } else {
        let root = Path::new(cwd?).canonicalize().ok()?;
        let path = root.join(path).canonicalize().ok()?;
        if !path.starts_with(root) {
            return None;
        }
        path
    };
    let path = path.canonicalize().ok()?;
    if crate::file_preview::sensitive(&path) {
        return None;
    }
    let ext = match mime {
        Some(mime) => extension(mime)?,
        None => extension(&format!("image/{}", path.extension()?.to_str()?))?,
    };
    let file = crate::file_preview::open_preview_file(&path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_ATTACHMENT_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_ATTACHMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let mime = mime_of(ext);
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES
        || !crate::remote_devices::valid_image(mime, &bytes)
    {
        return None;
    }
    let id = content_id(&bytes);
    store_peer_image(&id, mime, &bytes)?;
    Some(image_ref(&id, mime, bytes.len() as u64))
}

pub(crate) fn store_peer_image(id: &str, mime: &str, bytes: &[u8]) -> Option<()> {
    if content_id(bytes) != id
        || id.len() != ID_LEN
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || bytes.len() as u64 > MAX_ATTACHMENT_BYTES
        || !crate::remote_devices::valid_image(mime, bytes)
    {
        return None;
    }
    let root = root();
    let path = root.join(format!("{id}.{}", extension(mime)?));
    if !path.exists() {
        write(&root, &path, bytes, SystemTime::now())?;
    }
    Some(())
}

pub(crate) fn project_dsh_images(ctx: &crate::Ctx, publication: &mut crate::runtime::Publication) {
    for session in &mut publication.sessions {
        let remote = session.dto["node_id"].as_str()
            .is_some_and(|node| crate::file_preview::remote::is_remote(ctx, node));
        let cwd = session.dto["cwd"].as_str();
        for event in &mut session.events {
            if !matches!(event.kind.as_str(), "message" | "tool_use") {
                continue;
            }
            let Some(payload) = event.payload.as_object_mut() else {
                continue;
            };
            let mut images = payload
                .get("images")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if let Some(parts) = payload.get_mut("content").and_then(Value::as_array_mut) {
                parts.retain(|part| {
                    if !matches!(part["type"].as_str(), Some("image" | "input_image")) {
                        return true;
                    }
                    let mime = part["mimeType"]
                        .as_str()
                        .or_else(|| part["mediaType"].as_str());
                    // Never interpret a remote blob or markdown path on the
                    // intermediary, even when the same absolute path exists.
                    let image = (!remote || part["image"]["blob_path"].is_null())
                        .then(|| from_item(part)).flatten()
                        .or_else(|| from_base64(mime?, part["data"].as_str()?))
                        .or_else(|| {
                            let path = ["url", "path", "image_url"]
                                .iter()
                                .find_map(|field| part[*field].as_str())
                                .or_else(|| part["attachment"]["path"].as_str())?;
                            if remote { from_data_url(path) } else { from_reference(path, cwd, mime) }
                        });
                    if let Some(image) = image {
                        images.push(image);
                    }
                    false
                });
            }
            let mut seen = std::collections::HashSet::new();
            images.retain(|image| {
                seen.insert((
                    image["device_id"].as_str().map(str::to_owned),
                    image["id"].as_str().map(str::to_owned),
                ))
            });
            if !images.is_empty() {
                payload.insert("images".into(), Value::Array(images));
            }
            if !remote {
                attach_text_images(&event.kind, &mut event.payload, cwd);
            }
        }
    }
}

pub(crate) fn attach_text_images(kind: &str, payload: &mut Value, cwd: Option<&str>) {
    if kind == "message" && payload["role"] == "user" {
        if let Some(text) = payload["text"].as_str() {
            if text.starts_with("Kode session message ") || text.starts_with("[Session message ") {
                let images = text.lines().rev().find_map(|line| {
                    let refs = line
                        .strip_prefix("[Kode image attachments: ")?
                        .strip_suffix(']')?;
                    serde_json::from_str::<Vec<Value>>(refs).ok()
                });
                if let Some(images) = images {
                    payload["images"] = json!(images);
                }
            }
        }
    }
    let field = match kind {
        "message" if payload["role"] == "assistant" => "text",
        "tool_use" => "output",
        _ => return,
    };
    let Some(text) = payload[field]
        .as_str()
        .or_else(|| payload["output_preview"].as_str())
    else {
        return;
    };
    let candidates: Vec<_> = local_image_references(text)
        .filter_map(|path| from_reference(path, cwd, None))
        .collect();
    if candidates.is_empty() {
        return;
    }
    if !payload["images"].is_array() {
        payload["images"] = json!([]);
    }
    if let Some(images) = payload["images"].as_array_mut() {
        for image in candidates {
            if !images.iter().any(|existing| {
                existing["id"] == image["id"] && existing["device_id"] == image["device_id"]
            }) {
                images.push(image);
            }
        }
    }
}

fn local_image_references(text: &str) -> impl Iterator<Item = &str> {
    let markdown = text.split("![").skip(1).filter_map(|part| {
        let (_, target) = part.split_once("](")?;
        let (target, _) = target.split_once(')')?;
        Some(target.trim().trim_start_matches('<').trim_end_matches('>'))
    });
    let urls = text
        .split(|ch: char| ch.is_whitespace() || matches!(ch, '(' | ')' | '<' | '>' | '`' | '"'))
        .filter(|part| part.starts_with("file://"));
    markdown.chain(urls)
}

/// Images inside a transcript content array (Claude `image`, Codex and
/// CodeBuddy `input_image`), stored and returned as refs.
pub fn from_content(content: &Value) -> Vec<Value> {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(from_item)
        .collect()
}

/// One content item, if it is an image.
pub fn from_item(item: &Value) -> Option<Value> {
    match item.get("type")?.as_str()? {
        "image" => {
            let source = item.get("source")?;
            if source.get("type")?.as_str()? != "base64" {
                return None;
            }
            from_base64(
                source.get("media_type")?.as_str()?,
                source.get("data")?.as_str()?,
            )
        }
        "input_image" => {
            if let Some(url) = item.get("image_url").and_then(Value::as_str) {
                return from_data_url(url);
            }
            let image = item.get("image")?;
            from_file(
                image.get("blob_path")?.as_str()?,
                image.get("mime").and_then(Value::as_str),
            )
        }
        _ => None,
    }
}

fn store_base64(root: &Path, mime: &str, data: &str, now: SystemTime) -> Option<Value> {
    let ext = extension(mime)?;
    let data = data.trim();
    if data.is_empty() || data.len() as u64 > MAX_ATTACHMENT_BYTES / 3 * 4 + 4 {
        return None;
    }
    let id = content_id(data.as_bytes());
    let path = root.join(format!("{id}.{ext}"));
    let size = match fs::metadata(&path) {
        Ok(meta) => meta.len(),
        Err(_) => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data.as_bytes())
                .ok()?;
            write(root, &path, &bytes, now)?;
            bytes.len() as u64
        }
    };
    Some(image_ref(&id, mime_of(ext), size))
}

fn store_file(root: &Path, source: &Path, mime: Option<&str>, now: SystemTime) -> Option<Value> {
    let ext = match mime {
        Some(mime) => extension(mime)?,
        None => {
            let ext = source.extension()?.to_str()?.to_ascii_lowercase();
            extension(&format!("image/{ext}"))?
        }
    };
    let meta = fs::metadata(source).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_ATTACHMENT_BYTES {
        return None;
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let seed = format!("file:{}:{}:{modified}", source.display(), meta.len());
    let id = content_id(seed.as_bytes());
    let path = root.join(format!("{id}.{ext}"));
    if !path.exists() {
        let bytes = fs::read(source).ok()?;
        write(root, &path, &bytes, now)?;
    }
    Some(image_ref(&id, mime_of(ext), meta.len()))
}

/// Writes through a temp name so a concurrent reader never sees half a file.
fn write(root: &Path, path: &Path, bytes: &[u8], now: SystemTime) -> Option<()> {
    sweep(root, now);
    fs::create_dir_all(root).ok()?;
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    if fs::write(&tmp, bytes)
        .and_then(|_| fs::rename(&tmp, path))
        .is_err()
    {
        let _ = fs::remove_file(&tmp);
        return None;
    }
    Some(())
}

fn sweep(root: &Path, now: SystemTime) {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    let last = LAST_SWEEP.load(Ordering::Relaxed);
    if secs.saturating_sub(last) < SWEEP_INTERVAL_SECS
        || LAST_SWEEP
            .compare_exchange(last, secs, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > RETENTION);
        if stale {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    id: String,
    #[serde(default)]
    offset: u64,
}

/// One chunk of a cached image: `{ id, mime, size, offset, data, complete }`.
pub async fn read(payload: Value) -> (u16, Value) {
    let root = root();
    tokio::task::spawn_blocking(move || read_in(&root, payload))
        .await
        .unwrap_or_else(|error| (500, json!({"error":"internal","detail":error.to_string()})))
}

fn read_in(root: &Path, payload: Value) -> (u16, Value) {
    read_with_limit(root, payload, IMAGE_CHUNK_BYTES)
}

pub(crate) fn read_peer_chunk(id: String, offset: u64) -> (u16, Value) {
    read_with_limit(&root(), json!({"id": id, "offset": offset}), 64 * 1024)
}

fn read_with_limit(root: &Path, payload: Value, chunk_bytes: usize) -> (u16, Value) {
    let request: ReadRequest = match serde_json::from_value(payload) {
        Ok(request) => request,
        Err(error) => {
            return (
                400,
                json!({"error":"bad_request","detail":error.to_string()}),
            )
        }
    };
    if !valid_id(&request.id) {
        return (
            400,
            json!({"error":"bad_request","detail":"invalid image id"}),
        );
    }
    let found = ["png", "jpg", "gif", "webp"].into_iter().find_map(|ext| {
        let path = root.join(format!("{}.{ext}", request.id));
        fs::File::open(&path).ok().map(|file| (file, ext))
    });
    let Some((mut file, ext)) = found else {
        return (
            404,
            json!({"error":"not_found","detail":"This image is no longer cached on the desktop"}),
        );
    };
    let result = (|| -> std::io::Result<(u64, Vec<u8>)> {
        let size = file.metadata()?.len();
        let mut data = Vec::new();
        if request.offset < size {
            file.seek(SeekFrom::Start(request.offset))?;
            file.take(chunk_bytes as u64).read_to_end(&mut data)?;
        }
        Ok((size, data))
    })();
    match result {
        Ok((size, data)) if request.offset < size => {
            let end = request.offset + data.len() as u64;
            (
                200,
                json!({
                    "id": request.id,
                    "mime": mime_of(ext),
                    "size": size,
                    "offset": request.offset,
                    "data": base64::engine::general_purpose::STANDARD.encode(&data),
                    "complete": end >= size,
                }),
            )
        }
        Ok(_) => (
            400,
            json!({"error":"bad_request","detail":"offset is past the end"}),
        ),
        Err(error) => (500, json!({"error":"internal","detail":error.to_string()})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn base64_images_are_stored_once_and_read_in_chunks() {
        let root = tempfile::tempdir().unwrap();
        let bytes: Vec<u8> = (0..IMAGE_CHUNK_BYTES + 10).map(|i| i as u8).collect();
        let data = b64(&bytes);
        let now = SystemTime::now();
        let first = store_base64(root.path(), "image/png", &data, now).unwrap();
        let again = store_base64(root.path(), "image/png", &data, now).unwrap();
        assert_eq!(first, again);
        assert_eq!(first["mime"], "image/png");
        assert_eq!(first["size"], bytes.len() as u64);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);

        let id = first["id"].as_str().unwrap();
        let (status, head) = read_in(root.path(), json!({"id": id}));
        assert_eq!(status, 200);
        assert_eq!(head["complete"], false);
        let (status, tail) = read_in(root.path(), json!({"id": id, "offset": IMAGE_CHUNK_BYTES}));
        assert_eq!(status, 200);
        assert_eq!(tail["complete"], true);
        let mut joined = base64::engine::general_purpose::STANDARD
            .decode(head["data"].as_str().unwrap())
            .unwrap();
        joined.extend(
            base64::engine::general_purpose::STANDARD
                .decode(tail["data"].as_str().unwrap())
                .unwrap(),
        );
        assert_eq!(joined, bytes);
    }

    #[test]
    fn rejects_unknown_types_bad_ids_and_missing_images() {
        let root = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        assert!(store_base64(root.path(), "image/svg+xml", &b64(b"<svg/>"), now).is_none());
        assert!(store_base64(root.path(), "image/png", "not base64!", now).is_none());
        assert_eq!(read_in(root.path(), json!({"id": "../etc/passwd"})).0, 400);
        assert_eq!(
            read_in(root.path(), json!({"id": "a".repeat(ID_LEN)})).0,
            404
        );
        assert_eq!(
            read_in(root.path(), json!({"id": "a", "path": "/x"})).0,
            400
        );
    }

    #[test]
    fn local_files_are_copied_under_a_stable_id() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let blob = source.path().join("blob.PNG");
        fs::write(&blob, b"png bytes").unwrap();
        let now = SystemTime::now();
        let first = store_file(root.path(), &blob, None, now).unwrap();
        fs::remove_file(&blob).unwrap();
        assert!(store_file(root.path(), &blob, None, now).is_none());
        let (status, body) = read_in(root.path(), json!({"id": first["id"]}));
        assert_eq!(status, 200);
        assert_eq!(body["data"], b64(b"png bytes"));
        assert_eq!(body["mime"], "image/png");
    }

    fn png() -> String {
        b64(b"\x89PNG fake image")
    }

    #[test]
    fn claude_pasted_and_tool_result_images_become_refs() {
        use kode_core::session::jsonl_tail::Backend;
        let line = format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{}"}}}}]}}}}"#,
            png()
        );
        let evs = crate::semantic::parse_line(3, Backend::Claude, &line);
        assert_eq!(evs.len(), 1, "image-only prompt still yields a message");
        let message = &evs[0].payload;
        assert_eq!(message["text"], "");
        assert_eq!(message["images"][0]["mime"], "image/png");

        let line = format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"tu_1","content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{}"}}}}]}}]}}}}"#,
            png()
        );
        let evs = crate::semantic::parse_line(3, Backend::Claude, &line);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].r#type, "tool_use");
        assert_eq!(evs[0].payload["id"], "tu_1");
        assert_eq!(
            evs[0].payload["images"][0]["id"],
            message["images"][0]["id"]
        );
    }

    #[test]
    fn codex_image_wrappers_are_dropped_and_the_prompt_kept() {
        use kode_core::session::jsonl_tail::Backend;
        let line = format!(
            r#"{{"type":"response_item","payload":{{"type":"message","role":"user","content":[{{"type":"input_text","text":"<image name=[Image #1] path=\"/tmp/a.png\">"}},{{"type":"input_image","image_url":"data:image/png;base64,{}"}},{{"type":"input_text","text":"</image>"}},{{"type":"input_text","text":"[Image #1] why"}}]}}}}"#,
            png()
        );
        let evs = crate::semantic::parse_line(4, Backend::Codex, &line);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].payload["text"], "[Image #1] why");
        assert_eq!(evs[0].payload["images"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn codebuddy_blob_images_are_copied() {
        use kode_core::session::jsonl_tail::Backend;
        let dir = tempfile::tempdir().unwrap();
        let blob = dir.path().join("blob.png");
        fs::write(&blob, b"blob").unwrap();
        let line = json!({
            "type": "message",
            "role": "user",
            "content": [
                {"type": "input_text", "text": "look"},
                {"type": "input_image", "image": {"type": "image_blob_ref", "mime": "image/png", "blob_path": blob}},
            ],
        })
        .to_string();
        let evs = crate::semantic::parse_line(5, Backend::Codebuddy, &line);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].payload["images"][0]["size"], 4);
    }

    #[test]
    fn markdown_references_resolve_against_working_directory_and_deduplicate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("screenshot.png");
        fs::write(&path, b"\x89PNG\r\n\x1a\n").unwrap();
        let url = url::Url::from_file_path(&path).unwrap();
        let mut payload = json!({
            "role": "assistant",
            "text": format!("![relative](screenshot.png) {url} ![remote](https://example.com/screenshot.png)"),
        });
        attach_text_images("message", &mut payload, dir.path().to_str());
        assert_eq!(payload["images"].as_array().unwrap().len(), 1);
        assert_eq!(payload["images"][0]["mime"], "image/png");
        assert!(from_reference("../outside.png", dir.path().to_str(), None).is_none());
    }

    #[test]
    fn data_urls_need_a_base64_image() {
        assert!(from_data_url("https://example.com/a.png").is_none());
        assert!(from_data_url("data:text/plain;base64,aGk=").is_none());
    }
}
