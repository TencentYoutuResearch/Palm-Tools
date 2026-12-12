//! Read a bounded preview inside the selected session workspace or upload cache.
use base64::Engine;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub(crate) fn chunk(cwd: &Path, raw: &str, offset: u64) -> Result<Value, (u16, &'static str)> {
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
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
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
    if size > kode_relay_protocol::MAX_ATTACHMENT_BYTES {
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
        json!({"offset":offset,"size":size,"data":base64::engine::general_purpose::STANDARD.encode(&bytes),"complete":offset+bytes.len() as u64==size}),
    )
}

pub(crate) async fn read(ctx: &super::Ctx, payload: Value) -> (u16, Value) {
    let Some(id) = payload["local_session_id"].as_u64() else {
        return (400, json!({"detail":"missing session"}));
    };
    let cwd = ctx
        .sessions
        .lock()
        .get(&id)
        .map(|session| session.cwd.clone())
        .or_else(|| {
            ctx.runtimes
                .snapshot(id)?
                .get("cwd")?
                .as_str()
                .map(PathBuf::from)
        });
    let Some(cwd) = cwd else {
        return (404, json!({"detail":"session unavailable"}));
    };
    let path = payload["path"].as_str().unwrap_or("").to_owned();
    let offset = payload["offset"].as_u64().unwrap_or(0);
    match tokio::task::spawn_blocking(move || chunk(&cwd, &path, offset)).await {
        Ok(Ok(body)) => (200, body),
        Ok(Err((status, detail))) => (status, json!({"detail":detail})),
        Err(_) => (500, json!({"detail":"file read failed"})),
    }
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
        let chunk = super::chunk(&workspace, "report.md", 2).unwrap();
        assert_eq!(chunk["size"], 8);
        assert_eq!(chunk["offset"], 2);
        assert_eq!(chunk["complete"], true);
        assert_eq!(chunk["data"], "UmVwb3J0");
        assert_eq!(super::chunk(&workspace, "report.md", 9).unwrap_err().0, 400);
        fs::write(tmp.path().join("outside.md"), b"private").unwrap();
        assert_eq!(
            super::chunk(&workspace, "../outside.md", 0).unwrap_err().0,
            403
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.path().join("outside.md"), workspace.join("link.md"))
                .unwrap();
            assert_eq!(super::chunk(&workspace, "link.md", 0).unwrap_err().0, 403);
        }
    }
}
