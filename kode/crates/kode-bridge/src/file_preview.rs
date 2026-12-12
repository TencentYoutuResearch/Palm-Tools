//! Read a bounded preview inside the selected session workspace or upload cache.
use base64::Engine;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

fn resolve(cwd: &Path, raw: &str) -> Result<PathBuf, (u16, &'static str)> {
    let root = cwd
        .canonicalize()
        .map_err(|_| (404, "workspace unavailable"))?;
    let path = root
        .join(raw)
        .canonicalize()
        .map_err(|_| (404, "file unavailable"))?;
    let uploads = super::attachments::root().canonicalize().ok();
    if !path.starts_with(&root) && !uploads.as_ref().is_some_and(|dir| path.starts_with(dir)) {
        return Err((403, "file is outside this workspace"));
    }
    Ok(path)
}

fn chunk(cwd: &Path, raw: &str, offset: u64, media: bool) -> Result<Value, (u16, &'static str)> {
    let path = resolve(cwd, raw)?;
    let mime = kode_relay_protocol::media::mime(&path);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
<<<<<<< HEAD
    let media = matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "heic"
            | "heif"
            | "mp4"
            | "m4v"
            | "mov"
            | "webm"
            | "avi"
            | "mkv"
            | "3gp"
    );
    if !media
        && !matches!(
            ext.as_str(),
            "html"
                | "htm"
                | "md"
                | "markdown"
                | "txt"
                | "log"
                | "rs"
                | "dart"
                | "ts"
                | "tsx"
                | "js"
                | "jsx"
                | "mjs"
                | "cjs"
                | "py"
                | "rb"
                | "go"
                | "java"
                | "kt"
                | "swift"
                | "c"
                | "h"
                | "cpp"
                | "hpp"
                | "cs"
                | "sh"
                | "bash"
                | "zsh"
                | "ps1"
                | "sql"
                | "css"
                | "scss"
                | "xml"
                | "json"
                | "jsonl"
                | "yaml"
                | "yml"
                | "toml"
                | "ini"
                | "cfg"
                | "conf"
                | "csv"
                | "tsv"
                | "properties"
                | "svelte"
                | "vue"
        )
        && !matches!(
            path.file_name().and_then(|name| name.to_str()),
            Some("Makefile" | "Dockerfile")
        )
=======
    if (media && mime.is_none())
        || (!media
            && !matches!(
                ext.as_str(),
                "html"
                    | "htm"
                    | "md"
                    | "markdown"
                    | "png"
                    | "jpg"
                    | "jpeg"
                    | "gif"
                    | "webp"
                    | "bmp"
                    | "heic"
                    | "heif"
                    | "mp4"
                    | "m4v"
                    | "mov"
                    | "webm"
                    | "avi"
                    | "mkv"
                    | "3gp"
            ))
>>>>>>> kode/feat-video-stream-preview-28f531
    {
        return Err((415, "unsupported preview format"));
    }
    if !path.is_file() {
        return Err((404, "not a regular file"));
    }
    let mut file = fs::File::open(path).map_err(|_| (404, "file unavailable"))?;
    let size = file
        .metadata()
        .map_err(|_| (404, "file unavailable"))?
        .len();
    if !media && size > kode_relay_protocol::MAX_ATTACHMENT_BYTES {
        return Err((413, "file exceeds preview limit"));
    }
    if offset > size {
        return Err((400, "invalid offset"));
    }
    if !media {
        const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
        if size > MAX_TEXT_BYTES {
            return Err((413, "document exceeds the 4 MB preview limit"));
        }
        let mut document = vec![0; size as usize];
        file.read_exact(&mut document)
            .map_err(|_| (409, "file changed during preview"))?;
        if document.contains(&0) || std::str::from_utf8(&document).is_err() {
            return Err((415, "preview requires a UTF-8 text file"));
        }
        let end = (offset as usize + kode_relay_protocol::IMAGE_CHUNK_BYTES).min(document.len());
        return Ok(json!({
            "offset": offset,
            "size": size,
            "data": base64::engine::general_purpose::STANDARD.encode(&document[offset as usize..end]),
            "complete": end == document.len(),
        }));
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| (400, "invalid offset"))?;
    let mut bytes =
        vec![0; (size - offset).min(kode_relay_protocol::IMAGE_CHUNK_BYTES as u64) as usize];
    file.read_exact(&mut bytes)
        .map_err(|_| (409, "file changed during preview"))?;
    Ok(
        json!({"mime":mime,"offset":offset,"size":size,"data":base64::engine::general_purpose::STANDARD.encode(&bytes),"complete":offset+bytes.len() as u64==size}),
    )
}

pub(crate) async fn read(ctx: &super::Ctx, payload: Value) -> (u16, Value) {
    let Some(id) = payload["local_session_id"].as_u64() else {
        return (400, json!({"detail":"missing session"}));
    };
    let cwd = session_cwd(ctx, id);
    let Some(cwd) = cwd else {
        return (404, json!({"detail":"session unavailable"}));
    };
    let path = payload["path"].as_str().unwrap_or("").to_owned();
    let offset = payload["offset"].as_u64().unwrap_or(0);
    let media = payload["media"].as_bool().unwrap_or(false);
    match tokio::task::spawn_blocking(move || chunk(&cwd, &path, offset, media)).await {
        Ok(Ok(body)) => (200, body),
        Ok(Err((status, detail))) => (status, json!({"detail":detail})),
        Err(_) => (500, json!({"detail":"file read failed"})),
    }
}

fn session_cwd(ctx: &super::Ctx, id: u64) -> Option<PathBuf> {
    ctx.sessions
        .lock()
        .get(&id)
        .map(|session| session.cwd.clone())
        .or_else(|| {
            ctx.runtimes
                .snapshot(id)?
                .get("cwd")?
                .as_str()
                .map(PathBuf::from)
        })
}

use axum::{
    body::Body,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

pub(crate) async fn media(ctx: &super::Ctx, id: u64, raw: String, headers: HeaderMap) -> Response {
    let Some(cwd) = session_cwd(ctx, id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let opened = tokio::task::spawn_blocking(move || {
        let path = resolve(&cwd, &raw)?;
        let mime = kode_relay_protocol::media::mime(&path).ok_or((415, "unsupported media"))?;
        if !path.is_file() {
            return Err((404, "not a regular file"));
        }
        let file = fs::File::open(path).map_err(|_| (404, "file unavailable"))?;
        let size = file
            .metadata()
            .map_err(|_| (404, "file unavailable"))?
            .len();
        Ok((file, size, mime))
    })
    .await;
    let (file, size, mime) = match opened {
        Ok(Ok(opened)) => opened,
        Ok(Err((status, detail))) => {
            return (StatusCode::from_u16(status).unwrap(), detail).into_response()
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let mut response = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, no-store")
        .header("x-content-type-options", "nosniff");
    let (start, end) = if let Some(value) = headers.get(header::RANGE) {
        match value
            .to_str()
            .ok()
            .and_then(|value| kode_relay_protocol::media::range(value, size))
        {
            Some((start, end)) => {
                response = response.status(206).header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{}/{size}", end - 1),
                );
                (start, end)
            }
            None => {
                return response
                    .status(416)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                    .body(Body::empty())
                    .unwrap()
            }
        }
    } else {
        (0, size)
    };
    let mut file = tokio::fs::File::from_std(file);
    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let stream = futures_util::stream::try_unfold(file.take(end - start), |mut file| async move {
        let mut bytes = vec![0; 64 * 1024];
        let count = file.read(&mut bytes).await?;
        if count == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        bytes.truncate(count);
        Ok(Some((bytes, file)))
    });
    response
        .header(header::CONTENT_LENGTH, end - start)
        .body(Body::from_stream(stream))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_utf8_documents_and_rejects_binary() {
        let tmp = tempfile::tempdir().unwrap();
        for name in ["main.rs", "settings.json", "config.yaml", "output.log"] {
            fs::write(tmp.path().join(name), "你好\n").unwrap();
            let result = chunk(tmp.path(), name, 0).unwrap();
            assert_eq!(result["data"], "5L2g5aW9Cg==");
        }
        for (name, bytes) in [("nul.txt", [0]), ("invalid.rs", [255]), ("blob.bin", [1])] {
            fs::write(tmp.path().join(name), bytes).unwrap();
            assert_eq!(chunk(tmp.path(), name, 0).unwrap_err().0, 415);
        }
    }

    #[test]
    fn workspace_preview_returns_requested_chunk_and_rejects_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join("report.md"), b"# Report").unwrap();
        let chunk = super::chunk(&workspace, "report.md", 2, false).unwrap();
        assert_eq!(chunk["size"], 8);
        assert_eq!(chunk["offset"], 2);
        assert_eq!(chunk["complete"], true);
        assert_eq!(chunk["data"], "UmVwb3J0");
        assert_eq!(
            super::chunk(&workspace, "report.md", 9, false)
                .unwrap_err()
                .0,
            400
        );
        fs::write(tmp.path().join("outside.md"), b"private").unwrap();
        assert_eq!(
            super::chunk(&workspace, "../outside.md", 0, false)
                .unwrap_err()
                .0,
            403
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.path().join("outside.md"), workspace.join("link.md"))
                .unwrap();
            assert_eq!(
                super::chunk(&workspace, "link.md", 0, false).unwrap_err().0,
                403
            );
        }
    }
    #[tokio::test]
    async fn authenticated_media_supports_large_file_ranges_and_rejects_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let size = kode_relay_protocol::MAX_ATTACHMENT_BYTES + 16;
        let mut video = fs::File::create(workspace.join("clip.mp4")).unwrap();
        use std::io::Write;
        video.seek(SeekFrom::Start(size - 4)).unwrap();
        video.write_all(b"tail").unwrap();
        fs::write(tmp.path().join("private.mp4"), b"secret").unwrap();

        let ctx = crate::build_test_ctx(Default::default(), "test-token".into());
        ctx.runtimes
            .open(&tmp.path().join("runtime.sqlite"))
            .unwrap();
        let result = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime":"dsh", "boot_id":"boot", "sessions":[
                {"session_id":"video-test","dto":{"cwd":workspace,"status":"idle","backend_key":"codex"}}
            ]
        })).unwrap()).unwrap();
        let id = result["sessions"][0]["id"].as_u64().unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!(
            "http://{}/api/v1/sessions/{id}/media",
            listener.local_addr().unwrap()
        );
        let router = crate::build_router(ctx);
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let http = reqwest::Client::new();
        let request = |path: &str| http.get(&url).query(&[("path", path)]);
        assert_eq!(request("clip.mp4").send().await.unwrap().status(), 401);
        assert_eq!(
            request("../private.mp4")
                .bearer_auth("test-token")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let result = request("clip.mp4")
            .bearer_auth("test-token")
            .header(header::RANGE, "bytes=-4")
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), 206);
        assert_eq!(result.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(result.headers()[header::ACCEPT_RANGES], "bytes");
        assert_eq!(
            result.headers()[header::CONTENT_RANGE],
            format!("bytes {}-{}/{size}", size - 4, size - 1)
        );
        assert_eq!(result.bytes().await.unwrap(), &b"tail"[..]);
        let result = request("clip.mp4")
            .bearer_auth("test-token")
            .header(header::RANGE, format!("bytes={size}-"))
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), 416);
        assert_eq!(
            result.headers()[header::CONTENT_RANGE],
            format!("bytes */{size}")
        );
        task.abort();
    }
}
