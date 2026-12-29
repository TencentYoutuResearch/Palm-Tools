//! Read bounded previews on the session's execution host.
mod artifacts;
pub(crate) mod remote;
pub(crate) use artifacts::sensitive;
use base64::Engine;
use kode_relay_protocol::media::{self as media_protocol, ReadOptions};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub(crate) struct SessionRoots {
    cwd: PathBuf,
    allowed: Vec<PathBuf>,
    unrestricted: bool,
    artifacts: artifacts::ArtifactRoots,
}

impl SessionRoots {
    pub(crate) fn new(cwd: PathBuf) -> Self {
        let mut roots = Self {
            cwd,
            allowed: Vec::new(),
            unrestricted: false,
            artifacts: artifacts::ArtifactRoots::new(),
        };
        roots.add(&roots.cwd.clone());
        roots.add(&super::attachments::root());
        roots
    }

    fn add(&mut self, path: &Path) {
        if let Some(root) = path
            .is_absolute()
            .then(|| path.canonicalize().ok())
            .flatten()
        {
            if root.is_dir() && !self.allowed.contains(&root) {
                self.allowed.push(root);
            }
        }
    }

    pub(crate) fn resolve(&self, raw: &str) -> Result<PathBuf, (u16, &'static str)> {
        if raw.chars().any(char::is_control)
            || raw.starts_with("//") || raw.starts_with("\\\\")
            || raw.split(['/', '\\']).any(|part| part == "..")
            || sensitive(Path::new(raw))
        {
            return Err((403, "file path is not allowed"));
        }
        let absolute =
            if let Some(relative) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
                Some(
                    dirs::home_dir()
                        .ok_or((404, "home unavailable"))?
                        .join(relative),
                )
            } else {
                Path::new(raw).is_absolute().then(|| PathBuf::from(raw))
            };
        if raw.trim().is_empty() {
            return Err((404, "file unavailable"));
        }
        let candidates = absolute.iter().cloned().chain(
            std::iter::once(&self.cwd)
                .chain(&self.allowed)
                .filter(|root| absolute.is_none() && root.is_absolute())
                .map(|root| root.join(raw)),
        );
        for input in candidates {
            match input.canonicalize() {
                Ok(path) if sensitive(&path) || sensitive(&input) => {
                    return Err((403, "file path is not allowed"));
                }
                Ok(path) if self.unrestricted
                    || self.allowed.iter().any(|root| path.starts_with(root))
                    || (absolute.is_some() && self.artifacts.permits(&input, &path)) => {
                    if fs::metadata(&path).is_ok_and(|info| info.is_file() || info.is_dir()) {
                        return Ok(path);
                    }
                    if absolute.is_some() { return Err((404, "file unavailable")); }
                }
                Ok(_) => return Err((403, "file is outside this workspace")),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err((404, "file unavailable")),
            }
        }
        Err((404, "file unavailable"))
    }
}

pub(crate) fn open_preview_file(path: &Path) -> Result<fs::File, (u16, &'static str)> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|_| (404, "file unavailable"))?;
    if !file.metadata().is_ok_and(|info| info.is_file()) {
        return Err((404, "not a regular file"));
    }
    Ok(file)
}

fn chunk(
    roots: &SessionRoots,
    raw: &str,
    offset: u64,
    media: bool,
    download: bool,
    options: ReadOptions,
) -> Result<Value, (u16, &'static str)> {
    let path = roots.resolve(raw)?;
    let mime = if download {
        Some("application/octet-stream")
    } else {
        kode_relay_protocol::media::mime(&path)
    };
    let media = media
        || download
        || mime.is_some_and(|mime| mime.starts_with("image/") || mime.starts_with("video/"));
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if (media && mime.is_none())
        || (!media
            && !roots.unrestricted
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
            ))
    {
        return Err((415, "unsupported preview format"));
    }
    if !path.is_file() {
        return Err((404, "not a regular file"));
    }
    let mut file = open_preview_file(&path)?;
    let metadata = file.metadata().map_err(|_| (404, "file unavailable"))?;
    let size = metadata.len();
    if !media && size > kode_relay_protocol::MAX_ATTACHMENT_BYTES {
        return Err((413, "file exceeds preview limit"));
    }
    if media && (options.stat_only == Some(true) || (offset > size && options.chunk_limit.is_some())) {
        return Ok(json!({"mime":mime,"offset":offset,"size":size,"mtime":media_protocol::modified_stamp(&metadata)}));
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
    let limit = options.chunk_limit.unwrap_or(u64::MAX).min(kode_relay_protocol::IMAGE_CHUNK_BYTES as u64);
    let mut bytes = vec![0; (size - offset).min(limit) as usize];
    file.read_exact(&mut bytes)
        .map_err(|_| (409, "file changed during preview"))?;
    Ok(
        json!({"mime":mime,"offset":offset,"size":size,"mtime":media_protocol::modified_stamp(&metadata),"data":base64::engine::general_purpose::STANDARD.encode(&bytes),"complete":offset+bytes.len() as u64==size}),
    )
}

pub(crate) async fn read(ctx: &super::Ctx, payload: Value, owner: bool) -> (u16, Value) {
    let Some(id) = payload["local_session_id"].as_u64() else {
        return (400, json!({"detail":"missing session"}));
    };
    if payload["node_id"].as_str().is_some_and(|node| remote::is_remote(ctx, node)) {
        return (409, json!({"detail":"remote file request reached a local reader"}));
    }
    let Some(roots) = load_roots(ctx, id, owner).await else {
        return (404, json!({"detail":"session unavailable"}));
    };
    let path = payload["path"].as_str().unwrap_or("").to_owned();
    if let Some(operation @ ("stat" | "list")) = payload["operation"].as_str() {
        return inspect_path(roots, path, operation == "list", owner).await;
    }
    if payload["operation"].as_str() == Some("archive") {
        return crate::workspace_archive::relay_chunk(roots, id, path, payload).await;
    }
    let offset = payload["offset"].as_u64().unwrap_or(0);
    let media = payload["media"].as_bool().unwrap_or(false);
    let download = payload["operation"].as_str() == Some("download");
    let Ok(options) = serde_json::from_value(payload) else {
        return (400, json!({"detail":"invalid media read options"}));
    };
    match tokio::task::spawn_blocking(move || chunk(&roots, &path, offset, media, download, options)).await {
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
            let row = ctx.runtimes.snapshot(id)?;
            if row["node_id"].as_str().is_some_and(|node| remote::is_remote(ctx, node)) {
                return None;
            }
            row["cwd"].as_str().map(PathBuf::from)
        })
}

pub(crate) async fn load_roots(ctx: &super::Ctx, id: u64, owner: bool) -> Option<SessionRoots> {
    let ctx = ctx.clone();
    tokio::task::spawn_blocking(move || session_roots(&ctx, id, owner))
        .await
        .ok()
        .flatten()
}

fn session_roots(ctx: &super::Ctx, id: u64, owner: bool) -> Option<SessionRoots> {
    let mut roots = SessionRoots::new(session_cwd(ctx, id)?);
    let hub = ctx.node_hub.lock().upgrade();
    if let Some(hub) = hub {
        extend_session_roots(&mut roots, ctx, &hub, id, owner);
        for path in crate::messaging::worktrees::preview_linked_roots(&hub, &roots.allowed) {
            roots.add(&path);
        }
    }
    Some(roots)
}

fn extend_session_roots(
    roots: &mut SessionRoots,
    ctx: &super::Ctx,
    hub: &crate::messaging::Hub,
    id: u64,
    owner: bool,
) {
    use crate::messaging::{bot_prompt, bots};

    let tree = hub.store.document("session-tree").unwrap_or_default();
    let roster = bots::roster(hub)
        .map(|(_, roster)| roster)
        .unwrap_or_default();
    let links = tree["value"]["links"].as_object();
    if links.is_none_or(|links| links.is_empty()) && roster.bots.is_empty() {
        if owner {
            add_registered_roots(roots, hub, roster.root());
        }
        return;
    }
    let mut snapshots = ctx.runtimes.identity_snapshots();
    snapshots.retain(|row| !row["dto"]["node_id"].as_str().is_some_and(|node| remote::is_remote(ctx, node)));
    snapshots.extend(ctx.sessions.lock().iter().map(|(id, session)| json!({
        "local_id": id,
        "dto": {"cwd": session.cwd, "session_uuid": session.session_id, "backend_key": session.backend_key}
    })));
    let index = hub.store.document("session-index").unwrap_or_default();
    let aliases = bot_prompt::build_session_aliases(&index, &snapshots);
    let by_id: HashMap<_, _> = snapshots
        .iter()
        .filter_map(|row| Some((row["local_id"].as_u64()?, &row["dto"])))
        .collect();
    let resolve_link = |key: &str, fallback: &Value| {
        let explicit = fallback.as_u64().filter(|id| by_id.contains_key(id));
        bot_prompt::expand_session_key(key, &aliases)
            .iter()
            .filter_map(|key| {
                key.strip_prefix("kode:runtime:gui:")
                    .unwrap_or(key)
                    .parse::<u64>()
                    .ok()
            })
            .filter(|id| by_id.contains_key(id))
            .max_by_key(|id| (Some(*id) == explicit, *id))
            .or(explicit)
    };
    let mut parents = std::collections::BTreeMap::new();
    let mut children: HashMap<u64, Vec<u64>> = HashMap::new();
    for (key, link) in links.into_iter().flatten() {
        if link["child_node_id"]
            .as_str()
            .is_some_and(|node| node != hub.node_id())
            || link["parent_node_id"]
                .as_str()
                .is_some_and(|node| node != hub.node_id())
        {
            continue;
        }
        if let (Some(child), Some(parent)) = (
            resolve_link(key, &link["child_id"]),
            resolve_link(
                link["parent"].as_str().unwrap_or_default(),
                &link["parent_id"],
            ),
        ) {
            parents.insert(child, parent);
        }
    }
    for (&child, &parent) in &parents {
        children.entry(parent).or_default().push(child);
    }
    // Traverse ancestors and descendants independently so sibling sessions
    // cannot grant access to their working directories.
    let mut related = HashSet::from([id]);
    let mut lineage = vec![id];
    while let Some(parent) = parents.get(lineage.last().unwrap()).copied() {
        if !related.insert(parent) {
            break;
        }
        lineage.push(parent);
    }
    let mut descendants = vec![id];
    let mut position = 0;
    while let Some(current) = descendants.get(position) {
        descendants.extend(
            children
                .get(current)
                .into_iter()
                .flatten()
                .copied()
                .filter(|child| related.insert(*child)),
        );
        position += 1;
    }
    let (main_aliases, adopted) = bot_prompt::roster_session_maps(&roster, &aliases);
    // Prefer the nearest owning session. A sibling or remote link cannot grant access.
    let bot = lineage.iter().find_map(|session| {
        let principal = format!("kode:runtime:gui:{session}");
        roster.bots.iter().find(|bot| {
            main_aliases.get(&bot.id).and_then(Value::as_array)
                .is_some_and(|keys| keys.iter().any(|key| key.as_str() == Some(&principal)))
                || adopted.get(&principal).is_some_and(|id| *id == bot.id)
        }).or_else(|| {
            let cwd = by_id.get(session)?.get("cwd")?.as_str()?;
            let cwd = Path::new(cwd).canonicalize().ok()?;
            roster.bots.iter().find(|bot| {
                [bot.home(&roster.root()), bot.home(&bots::default_root())].into_iter()
                    .filter_map(|home| home.canonicalize().ok())
                    .any(|home| cwd.starts_with(home))
            })
        })
    });
    if let Some(bot) = bot {
        roots.unrestricted = owner;
        if owner {
            roots.allowed.clear();
            roots.add(&roots.cwd.clone());
        }
        for path in bot.default_cwd.iter().chain(&bot.workspaces) {
            roots.add(Path::new(path));
        }
    }
    for session in lineage
        .iter()
        .chain(descendants.iter())
        .copied()
        .filter(|session| *session != id)
    {
        if let Some(path) = by_id[&session]["cwd"].as_str() {
            roots.add(Path::new(path));
        }
    }
    if owner || bot.is_some() {
        add_registered_roots(roots, hub, roster.root());
    }
    if roots.unrestricted {
        if let Some(home) = dirs::home_dir() {
            let projects = home.join("Projects");
            roots.add(&projects);
            if let Ok(entries) = fs::read_dir(projects) {
                let mut subprojects: Vec<_> = entries.flatten().filter_map(|entry| {
                    entry.file_type().ok()?.is_dir().then(|| entry.path())
                }).collect();
                subprojects.sort();
                for project in subprojects { roots.add(&project); }
            }
        }
    }
}

fn add_registered_roots(roots: &mut SessionRoots, hub: &crate::messaging::Hub, bot_root: PathBuf) {
    let catalog = hub.store.document("workspaces").unwrap_or_default();
    let value = &catalog["value"];
    let worktrees = crate::messaging::worktrees::preview_worktree_roots(hub);
    roots.artifacts.set_worktree(&worktrees[0]);
    let managed = worktrees.into_iter()
        .chain([bot_root, crate::messaging::bots::default_root()])
        .map(|root| root.canonicalize().unwrap_or(root))
        .collect::<Vec<_>>();
    for key in value["global"]["workspaceIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let row = &value["tables"]["workspaces"][key];
        if row["node_id"].as_str().is_some_and(|node| node != "local" && node != hub.node_id()) {
            continue;
        }
        if let Some(path) = row["path"].as_str()
            .map(Path::new)
            .filter(|path| path.is_absolute() && !sensitive(path))
            .and_then(|path| path.canonicalize().ok())
            .filter(|path| roots.unrestricted || (!roots.artifacts.is_broad_root(path)
                && !managed.iter().any(|root| path.starts_with(root))))
        {
            roots.add(&path);
        }
    }
}

use axum::{
    body::Body,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

fn describe(path: &Path, metadata: &fs::Metadata) -> Value {
    let mime = (!metadata.is_dir())
        .then(|| kode_relay_protocol::media::mime(path))
        .flatten();
    let kind = if metadata.is_dir() {
        "directory"
    } else {
        match mime
            .and_then(|value| value.split_once('/'))
            .map(|(kind, _)| kind)
        {
            Some("image") => "image",
            Some("video") => "video",
            _ => "file",
        }
    };
    let mut description = json!({
        "name": path.file_name().map(|name| name.to_string_lossy()),
        "mime": mime,
        "kind": kind,
        "size": metadata.len(),
    });
    if metadata.is_file() {
        if let Some(mtime) = media_protocol::modified_time(metadata)
            .and_then(|time| u64::try_from(time.as_millis()).ok())
        {
            description["mtimeMs"] = json!(mtime);
        }
        if let Some(etag) = media_protocol::modified_stamp(metadata)
            .and_then(|stamp| media_protocol::weak_etag(metadata.len(), &stamp))
        {
            description["etag"] = json!(etag);
        }
    }
    description
}

pub(crate) async fn inspect(ctx: &super::Ctx, id: u64, raw: String, list: bool, owner: bool) -> Response {
    let Some(roots) = load_roots(ctx, id, owner).await else {
        return (StatusCode::NOT_FOUND, axum::Json(json!({"detail": "session unavailable"}))).into_response();
    };
    let (status, value) = inspect_path(roots, raw, list, owner).await;
    (StatusCode::from_u16(status).unwrap(), axum::Json(value)).into_response()
}

async fn inspect_path(roots: SessionRoots, raw: String, list: bool, owner: bool) -> (u16, Value) {
    let result = tokio::task::spawn_blocking(move || {
        let path = roots.resolve(&raw)?;
        let info = path.metadata().map_err(|_| (404, "file unavailable"))?;
        if !info.is_dir() && !info.is_file() {
            return Err((404, "file unavailable"));
        }
        if !list {
            let mut description = describe(&path, &info);
            if owner {
                description["absolutePath"] = json!(path.to_string_lossy());
            }
            return Ok(description);
        }
        let mut entries = Vec::new();
        for (index, entry) in fs::read_dir(&path)
            .map_err(|_| (404, "directory unavailable"))?
            .enumerate()
        {
            if index >= 2000 {
                return Err((413, "directory has too many entries"));
            }
            let Ok(entry) = entry else { continue };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if sensitive(&entry.path()) || (!kind.is_dir() && !kind.is_file()) {
                continue;
            }
            if let Ok(metadata) = entry.metadata() {
                entries.push(describe(&entry.path(), &metadata));
            }
        }
        let at_root = path.parent().is_none() || (!roots.unrestricted && roots.allowed.contains(&path));
        Ok(json!({"entries":entries,"atRoot":at_root}))
    })
    .await;
    match result {
        Ok(Ok(value)) => (200, value),
        Ok(Err((status, detail))) => (status, json!({"detail": detail})),
        Err(_) => (500, json!({"detail":"file inspection failed"})),
    }
}

pub(crate) async fn media(
    ctx: &super::Ctx,
    id: u64,
    raw: String,
    headers: HeaderMap,
    head: bool,
    download: bool,
    owner: bool,
) -> Response {
    let Some(roots) = load_roots(ctx, id, owner).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let opened = tokio::task::spawn_blocking(move || {
        let path = roots.resolve(&raw)?;
        let mime = if download {
            "application/octet-stream"
        } else {
            kode_relay_protocol::media::mime(&path).ok_or((415, "unsupported media"))?
        };
        let filename = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        if !path.is_file() {
            return Err((404, "not a regular file"));
        }
        let file = open_preview_file(&path)?;
        let metadata = file.metadata().map_err(|_| (404, "file unavailable"))?;
        let size = metadata.len();
        let etag = media_protocol::modified_stamp(&metadata)
            .and_then(|mtime| media_protocol::weak_etag(size, &mtime));
        Ok((file, size, mime, filename, etag))
    })
    .await;
    let (file, size, mime, filename, etag) = match opened {
        Ok(Ok(opened)) => opened,
        Ok(Err((status, detail))) => {
            return (StatusCode::from_u16(status).unwrap(), detail).into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let mut response = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, mime)
        .header(header::VARY, media_protocol::VARY)
        .header("x-content-type-options", "nosniff");
    if let Some(etag) = etag {
        response = response.header(header::ETAG, &etag).header(header::CACHE_CONTROL, media_protocol::REVALIDATE);
        if headers.get_all(header::IF_NONE_MATCH).iter()
            .any(|value| value.to_str().is_ok_and(|value| media_protocol::etag_matches(value, &etag)))
        {
            return response.status(304).body(Body::empty()).unwrap();
        }
    } else {
        response = response.header(header::CACHE_CONTROL, media_protocol::NO_STORE);
    }
    if download {
        response = response.header(
            header::CONTENT_DISPOSITION,
            kode_relay_protocol::media::download_disposition(&filename),
        );
    }
    let mut ranges = headers.get_all(header::RANGE).iter();
    let requested = ranges.next().filter(|_| ranges.next().is_none())
        .and_then(|value| media_protocol::ByteRange::parse(value.to_str().ok()?));
    let (start, end) = if let Some(requested) = requested {
        match requested.resolve(size) {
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
                    .unwrap();
            }
        }
    } else {
        (0, size)
    };
    let response = response.header(header::CONTENT_LENGTH, end - start);
    if head {
        return response.body(Body::empty()).unwrap();
    }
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
            let result = chunk(
                &SessionRoots::new(tmp.path().to_path_buf()),
                name,
                0,
                false,
                false,
                ReadOptions::default(),
            )
            .unwrap();
            assert_eq!(result["data"], "5L2g5aW9Cg==");
        }
        for (name, bytes) in [("nul.txt", [0]), ("invalid.rs", [255]), ("blob.bin", [1])] {
            fs::write(tmp.path().join(name), bytes).unwrap();
            assert_eq!(
                chunk(
                    &SessionRoots::new(tmp.path().to_path_buf()),
                    name,
                    0,
                    false,
                    false,
                    ReadOptions::default(),
                )
                .unwrap_err()
                .0,
                415
            );
        }
    }

    #[test]
    fn workspace_preview_returns_requested_chunk_and_rejects_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join("report.md"), b"# Report").unwrap();
        let roots = SessionRoots::new(workspace.clone());
        let chunk = super::chunk(&roots, "report.md", 2, false, false, ReadOptions::default()).unwrap();
        assert_eq!(chunk["size"], 8);
        assert_eq!(chunk["offset"], 2);
        assert_eq!(chunk["complete"], true);
        assert_eq!(chunk["data"], "UmVwb3J0");
        assert_eq!(
            super::chunk(&roots, "report.md", 9, false, false, ReadOptions::default())
                .unwrap_err()
                .0,
            400
        );
        fs::write(tmp.path().join("outside.md"), b"private").unwrap();
        assert_eq!(
            super::chunk(&roots, "../outside.md", 0, false, false, ReadOptions::default())
                .unwrap_err()
                .0,
            403
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.path().join("outside.md"), workspace.join("link.md"))
                .unwrap();
            assert_eq!(
                super::chunk(&roots, "link.md", 0, false, false, ReadOptions::default())
                    .unwrap_err()
                    .0,
                403
            );
        }
    }
    #[test]
    fn media_rpc_reads_only_the_requested_bytes_and_reports_metadata() {
        let workspace = tempfile::tempdir().unwrap();
        fs::write(workspace.path().join("clip.mp4"), b"abcdefgh").unwrap();
        let roots = SessionRoots::new(workspace.path().to_owned());
        let head = chunk(&roots, "clip.mp4", 0, true, false, ReadOptions {
            stat_only: Some(true),
            ..ReadOptions::default()
        }).unwrap();
        assert_eq!(head["size"], 8);
        assert_eq!(head["mime"], "video/mp4");
        assert!(head.get("data").is_none());
        for (offset, expected) in [(0, "YWI="), (6, "Z2g=")] {
            let part = chunk(&roots, "clip.mp4", offset, true, false, ReadOptions {
                chunk_limit: Some(2),
                ..ReadOptions::default()
            }).unwrap();
            assert_eq!(part["offset"], offset);
            assert_eq!(part["data"], expected);
            assert_eq!(part["mtime"], head["mtime"]);
        }
        let legacy = chunk(&roots, "clip.mp4", 0, true, false, ReadOptions::default()).unwrap();
        assert_eq!(legacy["data"], "YWJjZGVmZ2g=");
    }

    #[tokio::test]
    async fn mobile_preview_authorizes_bot_and_local_session_tree_workspaces() {
        use crate::messaging::{session_tree, Config, Hub};
        let tmp = tempfile::tempdir().unwrap();
        let workspace = |name| {
            let path = tmp.path().join(name);
            fs::create_dir(&path).unwrap();
            path
        };
        let parent = workspace("parent");
        let child = workspace("child-worktree");
        let peer = workspace("remote-collision");
        let linked = workspace("bot-workspace");
        let default = workspace("bot-default");
        let registered = workspace("registered");
        let outside = workspace("outside");
        for (dir, name) in [
            (&parent, "priority.md"),
            (&child, "child.md"),
            (&peer, "remote.md"),
            (&linked, "bot.md"),
            (&linked, "priority.md"),
            (&linked, "clip.mp4"),
            (&default, "default.md"),
            // Not a temporary artifact extension: only the catalog grants this file.
            (&registered, "registered.rs"),
            (&outside, "external.js"),
            (&outside, "external.png"),
            (&default, "precedence.md"),
            (&linked, "precedence.md"),
            (&child, "precedence.md"),
        ] {
            fs::write(dir.join(name), dir.file_name().unwrap().as_encoded_bytes()).unwrap();
        }

        let ctx = crate::build_test_ctx(Default::default(), "test-token".into());
        let hub = Hub::open(
            Config {
                node_id: "mobile-preview".into(),
                database: tmp.path().join("hub.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test",
            "sessions": [
                {"session_id": "parent", "dto": {"cwd": parent, "native_thread_id": "bot-main", "status": "idle"}},
                {"session_id": "child", "dto": {"cwd": child, "status": "idle"}},
                {"session_id": "unrelated", "dto": {"cwd": peer, "status": "idle"}}
            ]
        })).unwrap()).unwrap();
        let id = |i: usize| published["sessions"][i]["id"].as_u64().unwrap();
        crate::messaging::bots::change(
            &hub,
            serde_json::from_value(json!({
                "action": "upsert", "bot": {
                    "name": "Worker", "backend_key": "codex",
                    "main_session": {"runtime": "dsh", "session_id": "bot-main"},
                    "workspaces": [linked]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        // Saves can no longer set a project `default_cwd`; seed it as old data.
        let mut bots_doc = hub.store.document("bots").unwrap();
        bots_doc["value"]["bots"][0]["default_cwd"] = json!(default);
        hub.store.save_document("bots", bots_doc["revision"].as_u64().unwrap(), bots_doc["value"].take()).unwrap();
        hub.store
            .save_document(
                "workspaces",
                0,
                json!({
                    "version": 2, "tables": {"workspaces": {"registered": {"path": registered}}},
                    "global": {"initialized": true, "workspaceIds": ["registered"]}
                }),
            )
            .unwrap();
        for (key, index, node) in [("child", 1, None), ("remote-child", 2, Some("remote"))] {
            session_tree::link(
                &hub.store,
                session_tree::Link {
                    child: key,
                    child_id: Some(id(index)),
                    child_node_id: node,
                    parent: "bot-main",
                    parent_id: Some(id(0)),
                    kind: "helper",
                    title: "Helper",
                    agent: None,
                    model: None,
                },
            );
        }

        let preview =
            |index, path: PathBuf| read(&ctx, json!({"local_session_id": id(index), "path": path}), true);
        for path in [
            linked.join("bot.md"),
            default.join("default.md"),
            registered.join("registered.rs"),
            child.join("child.md"),
        ] {
            assert_eq!(preview(0, path).await.0, 200);
        }
        assert_eq!(preview(1, PathBuf::from("bot.md")).await.0, 200);
        assert_eq!(
            preview(0, PathBuf::from("priority.md")).await.1["data"],
            "cGFyZW50"
        );
        assert_eq!(preview(2, registered.join("registered.rs")).await.0, 200);
        assert_eq!(read(&ctx, json!({
            "local_session_id": id(2), "path": registered.join("registered.rs")
        }), false).await.0, 403);
        assert_eq!(preview(0, outside.join("external.js")).await.0, 200);
        assert_eq!(preview(1, outside.join("external.png")).await.0, 200);
        assert_eq!(preview(0, PathBuf::from("remote.md")).await.0, 404);
        for operation in [None, Some("stat"), Some("download")] {
            let (status, _) = remote::file(&ctx, json!({
                "local_session_id": id(0), "path": outside.join("external.js"),
                "media": true, "operation": operation,
            })).await;
            assert_eq!(status, 403, "{operation:?}");
        }
        for operation in ["list", "archive"] {
            let (status, _) = remote::file(&ctx, json!({
                "local_session_id": id(0), "path": outside, "operation": operation,
                "archive_id": uuid::Uuid::new_v4().to_string(),
            })).await;
            assert_eq!(status, 403, "{operation}");
        }
        let attachment_root = crate::attachments::root();
        fs::create_dir_all(&attachment_root).unwrap();
        let attachment = tempfile::Builder::new().suffix(".mp4").tempfile_in(attachment_root).unwrap();
        fs::write(attachment.path(), b"abc").unwrap();
        let (status, part) = remote::file(&ctx, json!({
            "local_session_id": id(0), "path": attachment.path(), "media": true,
        })).await;
        assert_eq!(status, 200, "{part}");
        assert_eq!(part["data"], "YWJj");
        let (status, restricted_stat) = remote::file(&ctx, json!({
            "local_session_id": id(0), "path": "precedence.md", "operation": "stat",
        })).await;
        assert_eq!(status, 200);
        assert!(restricted_stat.get("absolutePath").is_none());
        let (_, precedence) = read(&ctx, json!({
            "local_session_id": id(0), "path": "precedence.md", "operation": "stat"
        }), true).await;
        assert_eq!(precedence["absolutePath"], json!(default.join("precedence.md").canonicalize().unwrap()));
        for (path, operation) in [(outside.clone(), "list"), (outside.clone(), "archive"), (outside.join("external.js"), "download")] {
            assert_eq!(read(&ctx, json!({
                "local_session_id": id(0), "path": path, "operation": operation,
                "archive_id": uuid::Uuid::new_v4().to_string()
            }), true).await.0, 200, "{operation}");
        }
        assert_eq!(remote::file(&ctx, json!({
            "local_session_id": id(0), "node_id": "remote", "path": outside.join("external.js")
        })).await.0, 404);
        assert_eq!(read(&ctx, json!({
            "local_session_id": id(0), "path": outside.join("external.js")
        }), false).await.0, 403);
        #[cfg(unix)]
        {
            assert_eq!(preview(0, PathBuf::from("/dev/null")).await.0, 404);
            assert_eq!(read(&ctx, json!({
                "local_session_id": id(0), "path": "/", "operation": "archive",
                "archive_id": uuid::Uuid::new_v4().to_string()
            }), true).await.0, 403);
        }

        let response = media(&ctx, id(1), "clip.mp4".into(), HeaderMap::new(), false, false, true).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 1024)
                .await
                .unwrap(),
            &b"bot-workspace"[..]
        );
        let (status, _) = read(
            &ctx,
            json!({
                "local_session_id": id(0), "path": child, "operation": "archive",
                "archive_id": uuid::Uuid::new_v4().to_string()
            }),
            true,
        )
        .await;
        assert_eq!(status, 200);

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = format!(
            "http://{}/api/v1/sessions/{}/file-preview",
            listener.local_addr().unwrap(), id(1)
        );
        let router = crate::build_router(ctx.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let http = reqwest::Client::new();
        let target = outside.join("external.js");
        let request = || http.get(&endpoint).query(&[("path", target.to_str().unwrap())]);
        assert_eq!(request().send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(request().bearer_auth("test-token").send().await.unwrap().status(), StatusCode::OK);
        task.abort();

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
        let base = format!("http://{}", listener.local_addr().unwrap());
        let url = format!("{base}/api/v1/sessions/{id}/media");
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
        let etag = result.headers()[header::ETAG].clone();
        assert_eq!(result.headers()[header::CACHE_CONTROL], media_protocol::REVALIDATE);
        assert_eq!(result.bytes().await.unwrap(), &b"tail"[..]);
        let result = request("clip.mp4")
            .bearer_auth("test-token")
            .header(header::IF_NONE_MATCH, etag.clone())
            .header(header::RANGE, "bytes=0-1")
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), 304);
        assert_eq!(result.headers()[header::ETAG], etag);
        assert!(result.bytes().await.unwrap().is_empty());
        let head = http.head(&url)
            .query(&[("path", "clip.mp4")])
            .bearer_auth("test-token")
            .header(header::RANGE, "bytes=0-1")
            .send()
            .await
            .unwrap();
        assert_eq!(head.status(), 206);
        assert_eq!(head.headers()[header::CONTENT_LENGTH], "2");
        assert_eq!(head.headers()[header::ETAG], etag);
        assert!(head.bytes().await.unwrap().is_empty());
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
        let workspace_api = |operation: &str, path: &str| {
            http.get(format!("{}/fs-{operation}", url.trim_end_matches("/media")))
                .query(&[("path", path)])
                .bearer_auth("test-token")
        };
        let unavailable = http
            .get(format!("{base}/api/v1/sessions/{}/fs-stat", u64::MAX))
            .query(&[("path", "clip.mp4")])
            .bearer_auth("test-token")
            .send()
            .await
            .unwrap();
        assert_eq!(unavailable.status(), StatusCode::NOT_FOUND);
        assert_eq!(unavailable.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(
            unavailable.json::<Value>().await.unwrap(),
            json!({"detail": "session unavailable"})
        );
        let info: Value = workspace_api("stat", "clip.mp4")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(info["kind"], "video");
        assert_eq!(info["size"], size);
        assert_eq!(
            info["absolutePath"],
            workspace
                .join("clip.mp4")
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .as_ref()
        );
        let listing: Value = workspace_api("list", ".")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(listing["entries"][0]["name"], "clip.mp4");
        assert_eq!(listing["atRoot"], true);
        let download = workspace_api("download", "clip.mp4")
            .header(header::RANGE, "bytes=-4")
            .send()
            .await
            .unwrap();
        assert_eq!(download.status(), 206);
        assert_eq!(
            download.headers()[header::CONTENT_DISPOSITION],
            "attachment; filename*=UTF-8''clip.mp4"
        );
        assert_eq!(download.bytes().await.unwrap(), &b"tail"[..]);
        assert_eq!(info["etag"], etag.to_str().unwrap());
        let previous_mtime = info["mtimeMs"].as_u64().unwrap();
        video.seek(SeekFrom::Start(size - 4)).unwrap();
        video.write_all(b"next").unwrap();
        video.set_modified(
            std::time::UNIX_EPOCH + std::time::Duration::from_millis(previous_mtime + 2000),
        ).unwrap();
        let updated: Value = workspace_api("stat", "clip.mp4")
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(updated["size"], size);
        assert!(updated["mtimeMs"].as_u64().unwrap() > previous_mtime);
        assert_ne!(updated["etag"], info["etag"]);
        let replaced = request("clip.mp4")
            .bearer_auth("test-token")
            .header(header::IF_NONE_MATCH, etag)
            .header(header::RANGE, "bytes=-4")
            .send().await.unwrap();
        assert_eq!(replaced.status(), 206);
        assert_eq!(replaced.headers()[header::ETAG], updated["etag"].as_str().unwrap());
        assert_eq!(replaced.bytes().await.unwrap(), &b"next"[..]);
        task.abort();
    }
}
