//! Write a session name using the metadata owned by its native CLI.
use anyhow::Context;
use serde_json::json;
use std::{
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};

use kode_core::session::jsonl_tail::{resolve_session_path, Backend};
use kode_core::BackendConfig;

type Sessions =
    std::sync::Arc<parking_lot::Mutex<std::collections::HashMap<u64, kode_core::session::Session>>>;

pub fn pin(ctx: &crate::Ctx, id: u64, title: &str) -> anyhow::Result<Option<String>> {
    publish_title(ctx, id, title, None).map(|(_, sid)| sid)
}

pub(crate) fn pin_if_automatic(ctx: &crate::Ctx, id: u64, native_id: &str, title: &str) -> anyhow::Result<bool> {
    publish_title(ctx, id, title, Some(native_id)).map(|(applied, _)| applied)
}

fn publish_title(
    ctx: &crate::Ctx,
    id: u64,
    title: &str,
    automatic_thread: Option<&str>,
) -> anyhow::Result<(bool, Option<String>)> {
    let mut sessions = ctx.sessions.lock();
    let session = sessions.get_mut(&id).context("session not found")?;
    let automatic = automatic_thread.is_some();
    if automatic && (session.session_id.as_deref() != automatic_thread
        || session.state.title_pinned
        || !matches!(session.task_naming, Some(kode_core::session::TaskNaming::Sampling))) {
        return Ok((false, None));
    }
    session.task_naming = None;
    session.state.title = title.to_owned();
    session.state.title_pinned = true;
    session.state.title_is_automatic = automatic;
    let sid = session.session_id.clone();
    session.state.pending_native_title = session
        .backend_kind()
        .map(|_| (sid.clone(), title.to_owned()));
    drop(sessions);
    ctx.bus.emit(crate::EventEnvelope::new(
        id,
        "meta",
        json!({"title":title,"title_pinned":true}),
    ));
    Ok((true, sid))
}

pub async fn flush(sessions: &Sessions, id: u64) -> anyhow::Result<()> {
    let lock = sessions
        .lock()
        .get(&id)
        .map(|s| s.state.native_title_lock.clone());
    let Some(lock) = lock else { return Ok(()) };
    flush_locked(sessions, id, lock.lock_owned().await).await
}

async fn flush_locked(
    sessions: &Sessions,
    id: u64,
    _writer: tokio::sync::OwnedMutexGuard<()>,
) -> anyhow::Result<()> {
    let target = {
        let mut entries = sessions.lock();
        let Some(s) = entries.get_mut(&id) else {
            return Ok(());
        };
        let Some(sid) = s.session_id.as_deref() else {
            return Ok(());
        };
        let Some((bound, title)) = &mut s.state.pending_native_title else {
            return Ok(());
        };
        if bound.get_or_insert_with(|| sid.to_owned()) != sid {
            s.state.pending_native_title = None;
            return Ok(());
        }
        (
            s.launch_config.clone(),
            s.backend_key.clone(),
            s.cwd.clone(),
            sid.to_owned(),
            title.clone(),
        )
    };
    let (config, key, cwd, sid, title) = target;
    if persist(&config, &key, &cwd, &sid, &title).await? {
        if let Some(s) = sessions.lock().get_mut(&id) {
            if s.state.pending_native_title.as_ref() == Some(&(Some(sid), title)) {
                s.state.pending_native_title = None;
            }
        }
    }
    Ok(())
}

/// Called when metadata confirms the CLI has created/bound a native session.
pub fn retry_pending(sessions: &Sessions, id: u64) {
    let writer = sessions
        .lock()
        .get(&id)
        .filter(|s| s.state.pending_native_title.is_some() && s.session_id.is_some())
        .and_then(|s| s.state.native_title_lock.clone().try_lock_owned().ok());
    let Some(writer) = writer else { return };
    let sessions = sessions.clone();
    tokio::spawn(async move {
        if let Err(error) = flush_locked(&sessions, id, writer).await {
            tracing::warn!(%error, id, "could not persist native session title");
        }
    });
}

/// A missing native record can occur before a new conversation's first turn.
/// Never manufacture a CLI session while renaming it.
pub async fn persist(
    config: &BackendConfig,
    key: &str,
    cwd: &Path,
    id: &str,
    title: &str,
) -> anyhow::Result<bool> {
    anyhow::ensure!(
        super::model::valid_id(id) && id != "." && id != "..",
        "invalid native session id"
    );
    let Some(backend) = Backend::from_backend_key(config.protocol_key(key)) else {
        return Ok(false);
    };
    if backend.is_codex_family() {
        crate::model_discovery::rename_codex(config, cwd, id, title)
            .await
            .map_err(anyhow::Error::msg)?;
        return Ok(true);
    }
    persist_metadata(backend, cwd, id, title).await
}

pub(super) async fn persist_metadata(
    backend: Backend,
    cwd: &Path,
    id: &str,
    title: &str,
) -> anyhow::Result<bool> {
    let (cwd, id, title) = (cwd.to_owned(), id.to_owned(), title.to_owned());
    tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
        match backend {
            Backend::Kimi => {
                let session = kode_core::session::kimi_tail::kimi_home()
                    .and_then(|home| kode_core::session::kimi_tail::find_session(&home, &cwd, &id));
                let Some(session) = session.filter(|s| s.session_id == id) else {
                    return Ok(false);
                };
                write_json_title(&session.dir.join("state.json"), &title)?;
            }
            Backend::Opencode => {
                let Some(db) = kode_core::session::opencode_tail::db_path().filter(|p| p.is_file())
                else {
                    return Ok(false);
                };
                let connection = rusqlite::Connection::open_with_flags(
                    db,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
                )?;
                return Ok(connection
                    .execute("UPDATE session SET title=?1 WHERE id=?2", [&title, &id])?
                    == 1);
            }
            _ => {
                let Some(path) = resolve_session_path(backend, &cwd, &id) else {
                    return Ok(false);
                };
                match backend {
                    Backend::Cursor => write_json_title(&path, &title)?,
                    Backend::Codebuddy => {
                        append_title_records(
                            &path,
                            &[json!({"type":"custom-title","customTitle":title,"sessionId":id})],
                            true,
                        )?;
                    }
                    Backend::Claude | Backend::Tclaude => write_claude_title(&path, &id, &title)?,
                    _ => unreachable!(),
                }
            }
        }
        Ok(true)
    })
    .await?
}

fn write_json_title(path: &Path, title: &str) -> anyhow::Result<()> {
    // These providers own the file and may replace it during a turn. Re-read
    // a changed version before committing so its other metadata is carried on.
    for _ in 0..3 {
        let mut file = std::fs::File::open(path)?;
        let mut original = Vec::new();
        file.read_to_end(&mut original)?;
        let mut state: serde_json::Value = serde_json::from_slice(&original)?;
        let object = state
            .as_object_mut()
            .context("invalid native session metadata")?;
        if object.get("title").and_then(|v| v.as_str()) == Some(title) {
            return Ok(());
        }
        object.insert("title".into(), json!(title));
        let mut temp = tempfile::NamedTempFile::new_in(
            path.parent().context("missing native session directory")?,
        )?;
        temp.as_file()
            .set_permissions(file.metadata()?.permissions())?;
        serde_json::to_writer(&mut temp, &state)?;
        temp.as_file().sync_all()?;
        if std::fs::read(path)? != original {
            continue;
        }
        temp.persist(path)?;
        return Ok(());
    }
    anyhow::bail!("native session metadata is changing; please retry the rename")
}

fn write_claude_title(path: &Path, session_id: &str, title: &str) -> anyhow::Result<()> {
    append_title_records(
        path,
        &[
            json!({"type":"custom-title","customTitle":title,"sessionId":session_id}),
            json!({"type":"agent-name","agentName":title,"sessionId":session_id}),
        ],
        false,
    )?;
    let directory = path.with_extension("");
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&directory)?;
    let mut sidecar = tempfile::NamedTempFile::new_in(&directory)?;
    serde_json::to_writer(&mut sidecar, &json!({"customTitle":title}))?;
    sidecar.as_file().sync_all()?;
    sidecar
        .persist(directory.join("custom-title.json"))
        .map_err(|error| error.error)
        .context("persist native session title")?;
    Ok(())
}

fn append_title_records(
    path: &Path,
    records: &[serde_json::Value],
    assign_id: bool,
) -> anyhow::Result<()> {
    // Open the existing history only. Renaming never creates an empty transcript.
    let mut transcript = OpenOptions::new().read(true).append(true).open(path)?;
    let size = transcript.metadata()?.len();
    transcript.seek(SeekFrom::Start(size.saturating_sub(64 * 1024)))?;
    // A bounded tail may begin inside a UTF-8 character.
    let mut bytes = Vec::new();
    transcript.read_to_end(&mut bytes)?;
    let tail = String::from_utf8_lossy(&bytes);
    if tail.lines().count() >= records.len()
        && tail
            .lines()
            .rev()
            .zip(records.iter().rev())
            .all(|(line, expected)| {
                serde_json::from_str::<serde_json::Value>(line).is_ok_and(|mut actual| {
                    if assign_id {
                        if let Some(row) = actual.as_object_mut() {
                            row.remove("id");
                        }
                    }
                    actual == *expected
                })
            })
    {
        return Ok(());
    }
    let mut batch = Vec::new();
    if size > 0 && !tail.ends_with('\n') {
        batch.push(b'\n');
    }
    for record in records {
        let mut record = record.clone();
        if assign_id {
            record["id"] = json!(uuid::Uuid::new_v4().to_string());
        }
        serde_json::to_writer(&mut batch, &record)?;
        batch.push(b'\n');
    }
    transcript.write_all(&batch)?;
    transcript.sync_data()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rename_preserves_history_and_updates_native_title_idempotently() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("thread.jsonl");
        let original = "{\"type\":\"user\",\"message\":{\"content\":\"Original request\"}}";
        std::fs::write(&path, original).unwrap();
        write_claude_title(&path, "thread", "网关迁移").unwrap();
        let first = std::fs::read_to_string(&path).unwrap();
        assert!(first.starts_with(original));
        let rows: Vec<serde_json::Value> = first
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows[1]["customTitle"], "网关迁移");
        assert_eq!(rows[2]["agentName"], "网关迁移");
        write_claude_title(&path, "thread", "网关迁移").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), first);
        write_claude_title(&path, "thread", "Updated title").unwrap();
        let sidecar: serde_json::Value = serde_json::from_slice(
            &std::fs::read(root.path().join("thread/custom-title.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(sidecar["customTitle"], "Updated title");
        assert!(
            write_claude_title(&root.path().join("missing.jsonl"), "missing", "title").is_err()
        );
        assert!(!root.path().join("missing.jsonl").exists());
    }
}
