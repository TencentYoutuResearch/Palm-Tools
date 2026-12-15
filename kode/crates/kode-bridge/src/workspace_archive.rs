use axum::{
    body::Body,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
};
use base64::Engine;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};
use tokio::sync::{Semaphore, SemaphorePermit};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, ZipWriter};

use crate::file_preview::{load_roots, SessionRoots};

const MAX_ENTRIES: usize = 1000;
const MAX_BYTES: u64 = 32 * 1024 * 1024;

static ARCHIVE_SLOTS: Semaphore = Semaphore::const_new(2);
type ArchiveKey = (u64, PathBuf, Uuid);
type CachedArchive = (Vec<u8>, SemaphorePermit<'static>);
static RELAY_ARCHIVES: LazyLock<parking_lot::Mutex<HashMap<ArchiveKey, CachedArchive>>> =
    LazyLock::new(|| parking_lot::Mutex::new(HashMap::new()));

pub(crate) async fn relay_chunk(
    roots: SessionRoots,
    session: u64,
    raw: String,
    payload: Value,
) -> (u16, Value) {
    let Some(id) = payload["archive_id"]
        .as_str()
        .and_then(|value| Uuid::parse_str(value).ok())
    else {
        return (400, json!({"detail":"invalid archive id"}));
    };
    let offset = payload["offset"].as_u64().unwrap_or(0);
    // Resolve every chunk against the current authorization and bind the cache
    // to the actual directory, including when a relative path resolves elsewhere.
    let path = match tokio::task::spawn_blocking(move || roots.resolve(&raw)).await {
        Ok(Ok(path)) => path,
        Ok(Err((status, detail))) => return (status, json!({"detail":detail})),
        Err(_) => return (500, json!({"detail":"file resolution failed"})),
    };
    let key = (session, path.clone(), id);
    if offset == 0 && !RELAY_ARCHIVES.lock().contains_key(&key) {
        let Ok(permit) = ARCHIVE_SLOTS.try_acquire() else {
            return (429, json!({"detail":"too many active archives"}));
        };
        let created = tokio::task::spawn_blocking(move || prepare(&path)).await;
        let bytes = match created {
            Ok(Ok((_, bytes))) => bytes,
            Ok(Err(status)) => return (status.as_u16(), json!({"detail":"archive unavailable"})),
            Err(_) => return (500, json!({"detail":"archive failed"})),
        };
        RELAY_ARCHIVES
            .lock()
            .entry(key.clone())
            .or_insert((bytes, permit));
        let expiry = key.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(120)).await;
            RELAY_ARCHIVES.lock().remove(&expiry);
        });
    }
    let mut cache = RELAY_ARCHIVES.lock();
    let Some((bytes, _)) = cache.get(&key) else {
        return (404, json!({"detail":"archive expired"}));
    };
    let Ok(start) = usize::try_from(offset) else {
        return (400, json!({"detail":"invalid archive offset"}));
    };
    if start > bytes.len() {
        return (400, json!({"detail":"invalid archive offset"}));
    }
    let end = (start + kode_relay_protocol::IMAGE_CHUNK_BYTES).min(bytes.len());
    let complete = end == bytes.len();
    let response = json!({
        "offset":offset, "size":bytes.len(), "complete":complete, "mime":"application/octet-stream",
        "data":base64::engine::general_purpose::STANDARD.encode(&bytes[start..end]),
    });
    if complete {
        cache.remove(&key);
    }
    (200, response)
}

fn archive(root: &Path) -> anyhow::Result<Option<Vec<u8>>> {
    let mut zip = ZipWriter::new(io::Cursor::new(Vec::new()));
    let mut pending = vec![(root.to_owned(), String::new())];
    let mut remaining = MAX_BYTES;
    let mut count = 0;
    while let Some((directory, prefix)) = pending.pop() {
        if directory.canonicalize()? != directory {
            anyhow::bail!("directory changed");
        }
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            count += 1;
            if count > MAX_ENTRIES {
                return Ok(None);
            }
            let filename = entry.file_name();
            let Some(filename) = filename.to_str() else {
                continue;
            };
            if filename.contains(['\\', ':']) || crate::file_preview::sensitive(Path::new(filename)) {
                continue;
            }
            let kind = entry.file_type()?;
            let path = entry.path();
            let name = format!("{prefix}{filename}");
            let options =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            if kind.is_dir() {
                let prefix = name + "/";
                zip.add_directory(&prefix, options)?;
                pending.push((path, prefix));
            } else if kind.is_file() && path.canonicalize()? == path && path.starts_with(root) {
                let mut open = fs::OpenOptions::new();
                open.read(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
                }
                let file = open.open(path)?;
                let info = file.metadata()?;
                if !info.is_file() {
                    continue;
                }
                if info.len() > remaining {
                    return Ok(None);
                }
                zip.start_file(name, options)?;
                let copied = io::copy(&mut io::Read::take(file, remaining + 1), &mut zip)?;
                if copied > remaining {
                    return Ok(None);
                }
                remaining -= copied;
            }
        }
    }
    Ok(Some(zip.finish()?.into_inner()))
}

pub(crate) async fn download(ctx: &crate::Ctx, id: u64, raw: String, owner: bool) -> Response {
    let Some(roots) = load_roots(ctx, id, owner).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(permit) = ARCHIVE_SLOTS.try_acquire() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let result = tokio::task::spawn_blocking(move || {
        let result = roots
            .resolve(&raw)
            .map_err(|(code, _)| StatusCode::from_u16(code).unwrap())
            .and_then(|path| prepare(&path));
        (result, permit)
    })
    .await;
    match result {
        Ok((Ok((name, bytes)), permit)) => {
            let length = bytes.len();
            let stream = futures_util::stream::once(async move {
                let _permit = permit;
                Ok::<_, io::Error>(bytes)
            });
            Response::builder()
                .header(header::CONTENT_TYPE, "application/zip")
                .header(header::CONTENT_LENGTH, length)
                .header(
                    header::CONTENT_DISPOSITION,
                    kode_relay_protocol::media::download_disposition(&name),
                )
                .header(header::CACHE_CONTROL, "private, no-store")
                .header("x-content-type-options", "nosniff")
                .body(Body::from_stream(stream))
                .unwrap()
        }
        Ok((Err(status), _permit)) => status.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn prepare(path: &Path) -> Result<(String, Vec<u8>), StatusCode> {
    if path.parent().is_none() { return Err(StatusCode::FORBIDDEN); }
    if !path.is_dir() {
        return Err(StatusCode::NOT_FOUND);
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("workspace");
    let bytes = archive(path)
        .map_err(|_| StatusCode::NOT_FOUND)?
        .ok_or(StatusCode::PAYLOAD_TOO_LARGE)?;
    Ok((format!("{name}.zip"), bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[tokio::test]
    async fn archive_uses_bounded_workspace_entries_and_relay_chunks() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().canonicalize().unwrap();
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        let content = vec![b'x'; kode_relay_protocol::IMAGE_CHUNK_BYTES + 32];
        fs::write(folder.join("clip.mp4"), &content).unwrap();
        fs::create_dir(folder.join(".ssh")).unwrap();
        fs::write(folder.join(".ssh/key"), "private").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/dev/null", folder.join("escape")).unwrap();

        let (_, direct) = prepare(&folder).unwrap();
        let mut zip = zip::ZipArchive::new(io::Cursor::new(direct)).unwrap();
        assert_eq!(zip.len(), 1);
        let mut extracted = Vec::new();
        zip.by_name("clip.mp4")
            .unwrap()
            .read_to_end(&mut extracted)
            .unwrap();
        assert_eq!(extracted, content);

        let archive_id = Uuid::new_v4().to_string();
        let (status, first) = relay_chunk(
            SessionRoots::new(root.clone()),
            1,
            "folder".into(),
            json!({"archive_id":archive_id,"offset":0}),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(first["complete"], false);
        let (status, last) = relay_chunk(
            SessionRoots::new(root.clone()),
            1,
            "folder".into(),
            json!({"archive_id":archive_id,"offset":kode_relay_protocol::IMAGE_CHUNK_BYTES}),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(last["complete"], true);

        fs::File::options()
            .write(true)
            .open(folder.join("clip.mp4"))
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert_eq!(prepare(&folder).unwrap_err(), StatusCode::PAYLOAD_TOO_LARGE);
    }
}
