//! SQLite is authoritative; network sends and process submission never own durability.
use super::model::*;
use anyhow::{bail, Context, Result};
use fs2::FileExt;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    collections::HashMap,
    fs::{self, File},
    path::Path,
};

// UNION preserves both directions, including terminal receipts, and deduplicates
// self-addressed events. Each branch seeks its participant+cursor index.
const SESSION_EVENTS: &str = "SELECT seq,message FROM events WHERE json_extract(message,'$.source.node_id')=?3 AND json_extract(message,'$.source.session_id')=?2 AND seq>?1
    UNION SELECT seq,message FROM events WHERE json_extract(message,'$.target.node_id')=?3 AND json_extract(message,'$.target.session_id')=?2 AND seq>?1 ORDER BY seq LIMIT 200";
const HEARTBEAT_FLUSH_MS: u64 = 30_000;
const NATIVE_LEASE_RENEWAL_MS: u64 = LEASE_MS / 3;

struct NativeLease {
    // PTY polls also advance the directory's updated_at. GUI claims only
    // renew liveness; GUI publications still own their metadata.
    title: Option<String>,
    online: bool,
    seen: u64,
    persisted: u64,
}

mod documents;

struct StoreLock(File);

impl Drop for StoreLock {
    fn drop(&mut self) {
        // A concurrent process spawn can temporarily inherit a descriptor.
        // Release ownership explicitly instead of waiting for its copy to close.
        let _ = FileExt::unlock(&self.0);
    }
}

pub struct Store {
    documents: Mutex<HashMap<String,std::sync::Arc<serde_json::Value>>>,
    pub(super) workspace_revision: tokio::sync::watch::Sender<u64>,
    pub(super) lifecycle_wake: tokio::sync::watch::Sender<()>,
    pub(super) dispatch: std::sync::Arc<tokio::sync::Notify>,
    pub(super) db: Mutex<Connection>,
    pub node_id: String,
    _lock: Option<StoreLock>,
    // Acquired after db when both are needed. Track every poll in memory and
    // persist on a change or at the lease renewal interval.
    native_leases: Mutex<HashMap<String, NativeLease>>,
    /// Bumped after every message event commit: wakes long-polling readers
    /// and peer links instead of having them poll.
    pub(super) changed: tokio::sync::watch::Sender<u64>,
    /// Bumped after every session registration commit: wakes callers that wait
    /// for a new runtime session's agent/created hook to register its principal.
    registered: tokio::sync::watch::Sender<u64>,
}
impl Store {
    pub(crate) fn subscribe_workspace_revision(&self) -> tokio::sync::watch::Receiver<u64> {
        self.workspace_revision.subscribe()
    }

    pub(crate) fn has_session(&self, id: &str) -> Result<bool> {
        Ok(self
            .db
            .lock()
            .query_row("SELECT 1 FROM sessions WHERE id=?1", [id], |_| Ok(()))
            .optional()?
            .is_some())
    }

    /// Resolves to whether `id` is registered once `timeout` has passed at the
    /// latest. One event-backed wait per caller, never a poll of the session table.
    /// Subscribe before the first read so a registration landing between the two
    /// is still observed.
    pub(crate) async fn wait_for_session(
        &self,
        id: &str,
        timeout: std::time::Duration,
    ) -> Result<bool> {
        let mut registered = self.registered.subscribe();
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if self.has_session(id)? {
                return Ok(true);
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let woken = remaining > std::time::Duration::ZERO
                && matches!(
                    tokio::time::timeout(remaining, registered.changed()).await,
                    Ok(Ok(()))
                );
            if !woken {
                return self.has_session(id);
            }
        }
    }

    pub(super) fn document_revision(&self, key: &str) -> Result<u64> {
        let db = self.db.lock();
        if let Some(doc) = self.documents.lock().get(key) {
            return Ok(doc["revision"].as_u64().unwrap_or_default());
        }
        let revision = db.prepare_cached("SELECT revision FROM workbench_documents WHERE key=?1")?
            .query_row([key], |row| row.get(0)).optional()?.unwrap_or(0);
        Ok(revision)
    }

    pub fn save_document(&self, key: &str, expected: u64, value: serde_json::Value) -> Result<serde_json::Value> {
        Ok(self.save_documents([(key, expected, value)])?.remove(0))
    }

    pub fn open(path: &Path, node_id: &str) -> Result<Self> {
        if !valid_id(node_id) {
            bail!("invalid node_id")
        }
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let lock = File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(path.with_extension("lock"))?;
        lock.try_lock_exclusive()
            .context("messaging store already owned by another bridge")?;
        let lock = StoreLock(lock);
        let db = Connection::open(path)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        }
        Self::init(db, node_id, Some(lock))
    }
    fn init(mut db: Connection, node_id: &str, lock: Option<StoreLock>) -> Result<Self> {
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        // Receipts and cancellation records share this database with the
        // registry and must survive a power loss after acknowledgement.
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS identity (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, info TEXT NOT NULL, token TEXT NOT NULL, seen INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, source_node TEXT NOT NULL, source_session TEXT NOT NULL, target_node TEXT NOT NULL, target_session TEXT NOT NULL, idem TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(source_node,source_session,idem));
          CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS session_delegations (
            target_node TEXT NOT NULL, target_session TEXT NOT NULL, parent TEXT NOT NULL,
            assignment_id TEXT NOT NULL, archived_request TEXT,
            PRIMARY KEY(target_node,target_session)
          );
          CREATE INDEX IF NOT EXISTS session_delegations_parent ON session_delegations(parent);
          CREATE INDEX IF NOT EXISTS message_target ON messages(target_node,target_session);
          CREATE INDEX IF NOT EXISTS message_status ON messages(json_extract(body,'$.status'));
          CREATE INDEX IF NOT EXISTS message_inbox_status ON messages(target_node,target_session,json_extract(body,'$.status'));
          CREATE INDEX IF NOT EXISTS message_route ON messages(source_node,target_node,json_extract(body,'$.status'));
          CREATE INDEX IF NOT EXISTS event_source_cursor ON events(json_extract(message,'$.source.node_id'),json_extract(message,'$.source.session_id'),seq);
          CREATE INDEX IF NOT EXISTS event_target_cursor ON events(json_extract(message,'$.target.node_id'),json_extract(message,'$.target.session_id'),seq);
          CREATE TABLE IF NOT EXISTS cancellation_peers (peer TEXT PRIMARY KEY, supported INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS input_cancellations (message_id TEXT PRIMARY KEY, session TEXT NOT NULL, pending INTEGER NOT NULL CHECK(pending IN (0,1)), body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS input_cancellation_pending ON input_cancellations(session,pending,message_id);
          CREATE TABLE IF NOT EXISTS input_cancellation_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS runtime_deliveries (message_id TEXT PRIMARY KEY, session TEXT NOT NULL, phase INTEGER NOT NULL CHECK(phase BETWEEN 0 AND 2), body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS runtime_delivery_pending ON runtime_deliveries(session,phase,message_id);
          CREATE UNIQUE INDEX IF NOT EXISTS runtime_delivery_input ON runtime_deliveries(session,json_extract(body,'$.input_id'));
          CREATE TABLE IF NOT EXISTS delivery_peer_cursors (peer TEXT PRIMARY KEY, seq INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS delivery_mirrors (message_id TEXT PRIMARY KEY, body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS delivery_mirror_events (peer TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(peer,seq));
          CREATE TABLE IF NOT EXISTS runtime_delivery_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS session_cursors (node_id TEXT NOT NULL, session_id TEXT NOT NULL, seen_seq INTEGER NOT NULL DEFAULT 0, noted_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(node_id,session_id));
          CREATE TABLE IF NOT EXISTS workbench_documents (key TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL);")?;
        db.execute(
            "INSERT OR IGNORE INTO identity VALUES ('node_id',?1)",
            [node_id],
        )?;
        let stored: String =
            db.query_row("SELECT value FROM identity WHERE key='node_id'", [], |r| {
                r.get(0)
            })?;
        if stored != node_id {
            bail!("database belongs to a different node")
        }
        // Process loss after submission is ambiguous: never replay into an external runtime.
        documents::migrate(&mut db)?;
        super::directory_feed::install(&db, &[
            ("sessions", "WHEN json_remove(OLD.info, '$.updated_at') IS NOT json_remove(NEW.info, '$.updated_at')"),
            ("workbench_documents", "WHEN OLD.value IS NOT NEW.value"),
        ])?;
        let store = Self {
            documents: Default::default(),
            dispatch: Default::default(),
            db: Mutex::new(db),
            node_id: node_id.into(),
            _lock: lock,
            native_leases: Mutex::new(HashMap::new()),
            workspace_revision: tokio::sync::watch::channel(0).0,
            lifecycle_wake: tokio::sync::watch::channel(()).0,
            changed: tokio::sync::watch::channel(0).0,
            registered: tokio::sync::watch::channel(0).0,
        };
        for mut m in store.open_messages()? {
            if m.target.node_id == node_id {
                if let kode_protocol::TransitionOutcome::Changed { to, detail, .. } =
                    kode_protocol::transition_message(
                        &m.status,
                        kode_protocol::TransitionEvidence::BridgeRestarted,
                    )
                {
                    m.status = to;
                    m.detail = detail;
                    store.save(&m)?;
                }
            }
        }
        store.db.lock().execute("UPDATE sessions SET seen=0", [])?;
        Ok(store)
    }
    pub fn register(&self, req: RegisterRequest) -> Result<Registration> {
        if !valid_id(&req.session_id) || req.title.len() > 512 || req.runtime.len() > 64 {
            bail!("invalid session metadata")
        }
        let db = self.db.lock();
        let mut native = self.native_leases.lock();
        let previous: Option<(String, u64)> = db
            .query_row(
                "SELECT token,seen FROM sessions WHERE id=?1",
                [&req.session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let token = match previous {
            Some((token, seen)) => {
                let seen = native.get(&req.session_id).filter(|lease| lease.online)
                    .map_or(seen, |lease| seen.max(lease.seen));
                if req.owner_token.as_deref() != Some(&token)
                    && now().saturating_sub(seen) < LEASE_MS
                {
                    bail!("session already has an owner; supply its owner_token")
                }
                if req.runtime == "kode" {
                    token
                } else {
                    uuid::Uuid::new_v4().to_string()
                }
            }
            None => uuid::Uuid::new_v4().to_string(),
        };
        let info = SessionInfo {
            address: Address {
                node_id: self.node_id.clone(),
                session_id: req.session_id,
            },
            title: req.title,
            runtime: req.runtime,
            online: true,
            archived: false,
            updated_at: now(),
        };
        db.execute("INSERT INTO sessions VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET info=excluded.info,token=excluded.token,seen=excluded.seen", params![info.address.session_id, serde_json::to_string(&info)?, token, now()])?;
        native.remove(&info.address.session_id);
        self.registered.send_modify(|n| *n += 1);
        Ok(Registration {
            session: info,
            owner_token: token,
        })
    }

    pub(super) fn sync_native_session(&self, id: &str, title: &str, online: bool) -> Result<()> {
        if !valid_id(id) || title.len() > 512 {
            bail!("invalid session metadata")
        }
        let db = self.db.lock();
        let mut leases = self.native_leases.lock();
        let at = now();
        if let Some(lease) = leases.get_mut(id) {
            if lease.title.as_deref() == Some(title) && lease.online == online {
                if at.saturating_sub(lease.persisted) >= NATIVE_LEASE_RENEWAL_MS {
                    db.execute("UPDATE sessions SET info=json_set(info,'$.updated_at',?2),seen=?3 WHERE id=?1",
                        params![id, at, if online { at } else { 0 }])?;
                    lease.persisted = at;
                }
                lease.seen = at;
                return Ok(());
            }
        }
        let info = SessionInfo {
            address: Address { node_id: self.node_id.clone(), session_id: id.into() },
            title: title.into(),
            runtime: "kode".into(),
            online,
            archived: false,
            updated_at: at,
        };
        db.execute("INSERT INTO sessions VALUES (?1,?2,?3,?4)
                    ON CONFLICT(id) DO UPDATE SET info=excluded.info,seen=excluded.seen",
            params![id, serde_json::to_string(&info)?, uuid::Uuid::new_v4().to_string(), if online { at } else { 0 }])?;
        leases.insert(id.into(), NativeLease { title: Some(title.into()), online, seen: at, persisted: at });
        Ok(())
    }
    pub fn principal(&self, token: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .lock()
            .query_row("SELECT id FROM sessions WHERE token=?1", [token], |r| {
                r.get(0)
            })
            .optional()?)
    }
    pub(super) fn db_token(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .lock()
            .query_row("SELECT token FROM sessions WHERE id=?1", [id], |r| r.get(0))
            .optional()?)
    }
    /// Metadata refresh must not rotate the owner token or disturb claimed messages.
    pub fn update_title(&self, id: &str, title: &str) -> Result<()> {
        if title.trim().is_empty() || title.len() > 512 {
            bail!("invalid session title");
        }
        let db = self.db.lock();
        let text: String =
            db.query_row("SELECT info FROM sessions WHERE id=?1", [id], |r| r.get(0))?;
        let mut info: SessionInfo = serde_json::from_str(&text)?;
        info.title = title.into();
        info.updated_at = now();
        db.execute(
            "UPDATE sessions SET info=?2 WHERE id=?1",
            params![id, serde_json::to_string(&info)?],
        )?;
        if let Some(lease) = self.native_leases.lock().get_mut(id) {
            if let Some(cached_title) = &mut lease.title {
                *cached_title = title.into();
            }
        }
        Ok(())
    }
    pub fn heartbeat(&self, id: &str) -> Result<()> {
        self.renew_lease(id, HEARTBEAT_FLUSH_MS)
    }
    pub fn offline(&self, id: &str) -> Result<()> {
        let db = self.db.lock();
        let mut leases = self.native_leases.lock();
        if let Some(lease) = leases.get(id).filter(|lease| lease.title.is_some()) {
            db.execute("UPDATE sessions SET info=json_set(info,'$.updated_at',MAX(json_extract(info,'$.updated_at'),?2)),seen=0
                        WHERE id=?1 AND (seen<>0 OR ?2<>?3)",
                params![id, lease.seen, lease.persisted])?;
        } else {
            db.execute("UPDATE sessions SET seen=0 WHERE id=?1 AND seen<>0", [id])?;
        }
        leases.remove(id);
        Ok(())
    }

    pub(super) fn renew_native_lease_if_due(&self, id: &str) -> Result<()> {
        self.renew_lease(id, NATIVE_LEASE_RENEWAL_MS)
    }

    fn renew_lease(&self, id: &str, interval_ms: u64) -> Result<()> {
        let db = self.db.lock();
        let at = now();
        let mut leases = self.native_leases.lock();
        let lease = match leases.entry(id.into()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let seen = db.prepare_cached("SELECT seen FROM sessions WHERE id=?1")?
                    .query_row([id], |row| row.get(0)).optional()?.context("unknown session")?;
                entry.insert(NativeLease { title: None, online: true, seen, persisted: seen })
            }
        };
        if !lease.online || at.saturating_sub(lease.persisted) >= interval_ms {
            db.execute("UPDATE sessions SET seen=?2 WHERE id=?1", params![id, at])?;
            lease.persisted = at;
        }
        lease.online = true;
        lease.seen = at;
        Ok(())
    }

    pub fn sessions(&self) -> Result<Vec<SessionInfo>> {
        let db = self.db.lock();
        let leases = self.native_leases.lock();
        let mut q = db.prepare_cached("SELECT info,seen FROM sessions ORDER BY id")?;
        let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?;
        rows.map(|row| {
            let (text, mut seen) = row?;
            let mut s: SessionInfo = serde_json::from_str(&text)?;
            if let Some(lease) = leases.get(&s.address.session_id) {
                if lease.title.is_some() {
                    s.updated_at = s.updated_at.max(lease.seen);
                }
                if lease.online {
                    seen = seen.max(lease.seen);
                }
            }
            s.online = now().saturating_sub(seen) < LEASE_MS;
            Ok(s)
        })
        .collect()
    }
    #[cfg(test)]
    pub fn messages(&self) -> Result<Vec<Message>> {
        let db = self.db.lock();
        let mut q = db.prepare("SELECT body FROM messages ORDER BY rowid")?;
        let rows = q.query_map([], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }
    pub(super) fn has_open_messages(&self) -> Result<bool> {
        Ok(self.db.lock().prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE json_extract(body,'$.status') IN ('queued','received','delivering'))"
        )?.query_row([], |row| row.get(0))?)
    }

    pub(super) fn online(&self, id: &str) -> Result<bool> {
        let db = self.db.lock();
        let persisted: Option<u64> = db.prepare_cached("SELECT seen FROM sessions WHERE id=?1")?
            .query_row([id], |row| row.get(0)).optional()?;
        let Some(seen) = persisted else { return Ok(false) };
        let seen = self.native_leases.lock().get(id).filter(|lease| lease.online)
            .map_or(seen, |lease| seen.max(lease.seen));
        Ok(now().saturating_sub(seen) < LEASE_MS)
    }

    pub fn open_messages(&self) -> Result<Vec<Message>> {
        let db = self.db.lock();
        let mut q = db.prepare("SELECT body FROM messages WHERE json_extract(body,'$.status') IN ('queued','received','delivering') ORDER BY rowid")?;
        let rows = q.query_map([], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }
    pub fn inbox(&self, session: &str) -> Result<Vec<Message>> {
        let db = self.db.lock();
        let mut q = db.prepare("SELECT body FROM messages WHERE target_node=?1 AND target_session=?2 AND json_extract(body,'$.status')='received' ORDER BY rowid")?;
        let rows = q.query_map(params![self.node_id, session], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }
    pub fn peer_messages(&self, peer: &str) -> Result<Vec<Message>> {
        let db = self.db.lock();
        let mut q = db.prepare("SELECT body FROM messages WHERE (source_node=?1 AND target_node=?2 AND json_extract(body,'$.status') IN ('queued','received','delivering')) OR (source_node=?2 AND target_node=?1) ORDER BY rowid")?;
        let rows = q.query_map(params![self.node_id, peer], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }
    pub(super) fn last_completion_text(&self, sources: &[String]) -> Result<Option<String>> {
        if sources.is_empty() { return Ok(None); }
        let slots = vec!["?"; sources.len()].join(",");
        Ok(self.db.lock().query_row(&format!(
            "SELECT substr(json_extract(body,'$.content'),1,600) FROM messages
             WHERE source_node=? AND source_session IN ({slots})
             AND json_extract(body,'$.status') IN ('accepted','received')
             AND (trim(json_extract(body,'$.content')) LIKE '状态：完成%'
               OR trim(json_extract(body,'$.content')) LIKE '状态:完成%'
               OR trim(json_extract(body,'$.content')) LIKE 'Status: complete%')
             ORDER BY json_extract(body,'$.created_at') DESC LIMIT 1"),
            rusqlite::params_from_iter(std::iter::once(&self.node_id).chain(sources)), |row| row.get(0),
        ).optional()?)
    }

    /// When any of `sources` last wrote to any of `targets` *on its own*.
    /// Session principals are aliased across restarts, so a "did it report?"
    /// check has to look at the whole identity set without a query per pair.
    /// Kode's own notices (task board, helper conclusions, worktree reminders,
    /// watch runs) also travel from the session principal; they must not make
    /// a silent session look like it sent its own report.
    pub fn last_report_any(&self, sources: &[String], targets: &[String]) -> Result<Option<u64>> {
        if sources.is_empty() || targets.is_empty() {
            return Ok(None);
        }
        let placeholders = |n: usize| std::iter::repeat("?").take(n).collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT max(json_extract(body,'$.created_at')) FROM messages WHERE source_session IN ({}) AND target_session IN ({})
             AND COALESCE(json_extract(body,'$.idempotency_key'),'') NOT LIKE 'task.%'
             AND COALESCE(json_extract(body,'$.idempotency_key'),'') NOT LIKE 'helper.%'
             AND COALESCE(json_extract(body,'$.idempotency_key'),'') NOT LIKE 'worktree.%'
             AND COALESCE(json_extract(body,'$.idempotency_key'),'') NOT LIKE 'watch.%'",
            placeholders(sources.len()),
            placeholders(targets.len()),
        );
        Ok(self.db.lock().query_row(
            &sql,
            rusqlite::params_from_iter(sources.iter().chain(targets.iter())),
            |r| r.get::<_, Option<u64>>(0),
        )?)
    }
    /// Find a previously queued helper exit, including receipts from an old runtime ID.
    pub(super) fn has_helper_exit(&self, source: &str, assignment: &str) -> Result<bool> {
        let db = self.db.lock();
        let mut stmt = db.prepare(
            "SELECT idem FROM messages WHERE source_node=?1 AND source_session=?2
             AND idem GLOB 'helper.[0-9]*.exit*'
             AND json_extract(body,'$.in_reply_to')=?3",
        )?;
        let rows = stmt.query_map(params![self.node_id, source, assignment], |row| row.get::<_, String>(0))?;
        for key in rows {
            let key = key?;
            let Some((runtime, suffix)) = key.strip_prefix("helper.").and_then(|key| key.split_once('.')) else { continue };
            if runtime.parse::<u64>().is_ok()
                && (suffix == "exit" || suffix.strip_prefix("exit.").is_some_and(|seq| seq.parse::<u64>().is_ok()))
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn get(&self, id: &str) -> Result<Option<Message>> {
        let body: Option<String> = self
            .db
            .lock()
            .query_row("SELECT body FROM messages WHERE id=?1", [id], |r| r.get(0))
            .optional()?;
        body.map(|b| Ok(serde_json::from_str(&b)?)).transpose()
    }
    /// The first reply that names `id` as its request, if any.
    pub fn reply_to(&self, id: &str) -> Result<Option<Message>> {
        let body: Option<String> = self
            .db
            .lock()
            .query_row(
                "SELECT body FROM messages WHERE json_extract(body,'$.in_reply_to')=?1 ORDER BY rowid LIMIT 1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        body.map(|b| Ok(serde_json::from_str(&b)?)).transpose()
    }
    /// Insert or deduplicate under one database lock. Changed payloads never reuse an id/key.
    pub fn insert(&self, m: Message) -> Result<Message> {
        self.insert_message(m, false, false)
    }
    pub(super) fn insert_message(&self, m: Message, managed: bool, default_interrupt: bool) -> Result<Message> {
        let mut db = self.db.lock();
        let previous: Option<String> = db.query_row("SELECT body FROM messages WHERE id=?1 OR (source_node=?2 AND source_session=?3 AND idem=?4)", params![m.id,m.source.node_id,m.source.session_id,m.idempotency_key], |r| r.get(0)).optional()?;
        if let Some(body) = previous {
            let p: Message = serde_json::from_str(&body)?;
            // A peer reconnecting across a capability change may omit a title
            // on replay. Keep the original record (and its delivery status).
            let title_may_be_omitted = m.source.node_id != self.node_id
                && p.id == m.id
                && (p.title.is_none() || m.title.is_none());
            // A creation retried after upgrade now includes an automatic title.
            // Preserve the already delivered legacy assignment.
            let legacy_assignment = m.source.node_id == self.node_id
                && m.in_reply_to.is_none()
                && p.title.is_none()
                && m.idempotency_key.strip_prefix("create:").is_some_and(|hash| {
                    hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                });
            if p.source != m.source
                || p.target != m.target
                || p.content != m.content
                || (p.title != m.title && !title_may_be_omitted && !legacy_assignment)
                || p.images != m.images
                || p.idempotency_key != m.idempotency_key
                || p.in_reply_to != m.in_reply_to
                || (!default_interrupt && p.interrupt != m.interrupt)
                || (p.delegation_chain != m.delegation_chain
                    && !(m.source.node_id != self.node_id && p.id == m.id
                        && (p.delegation_chain.is_empty() || m.delegation_chain.is_empty())))
                || p.hop_count != m.hop_count
                || p.expires_at.saturating_sub(p.created_at)
                    != m.expires_at.saturating_sub(m.created_at)
            {
                bail!("idempotency conflict")
            }
            if managed {
                super::session_archive::remember(&db, &p)?;
            }
            return Ok(p);
        }
        let pending: usize = db.query_row("SELECT count(*) FROM messages WHERE target_node=?1 AND target_session=?2 AND json_extract(body,'$.status') IN ('queued','received','delivering')", params![m.target.node_id,m.target.session_id], |r| r.get(0))?;
        if pending >= MAX_PENDING {
            bail!("target inbox is full")
        }
        let text = serde_json::to_string(&m)?;
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO messages VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                m.id,
                m.source.node_id,
                m.source.session_id,
                m.target.node_id,
                m.target.session_id,
                m.idempotency_key,
                text
            ],
        )?;
        tx.execute("INSERT INTO events(message) VALUES (?1)", [&text])?;
        if managed {
            super::session_archive::remember(&tx, &m)?;
        }
        tx.commit()?;
        self.dispatch.notify_one();
        self.changed.send_modify(|n| *n += 1);
        Ok(m)
    }
    pub fn save(&self, m: &Message) -> Result<()> {
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        let text = serde_json::to_string(m)?;
        if tx.execute(
            "UPDATE messages SET body=?2 WHERE id=?1",
            params![m.id, text],
        )? != 1
        {
            bail!("unknown message")
        }
        tx.execute("INSERT INTO events(message) VALUES (?1)", [&text])?;
        tx.commit()?;
        self.dispatch.notify_one();
        self.changed.send_modify(|n| *n += 1);
        Ok(())
    }
    /// Read-only wakeup probe; unlike claim this never renews ownership or consumes work.
    pub fn pending_count(&self, session: &str) -> Result<u64> {
        self.pending_count_locked(&self.db.lock(), session)
    }

    fn pending_count_locked(&self, db: &Connection, session: &str) -> Result<u64> {
        Ok(db.query_row(
            "SELECT COUNT(*) FROM messages m WHERE target_node=?1 AND target_session=?2 AND (
                (json_extract(m.body,'$.status')='received' AND json_extract(m.body,'$.expires_at')>?3)
                OR EXISTS (SELECT 1 FROM runtime_deliveries d WHERE d.message_id=m.id AND d.session=?2 AND d.phase<2
                    AND NOT EXISTS (SELECT 1 FROM input_cancellations c WHERE c.message_id=m.id))
                OR EXISTS (SELECT 1 FROM input_cancellations c WHERE c.message_id=m.id AND c.session=?2 AND c.pending=1)
            )",
            params![self.node_id, session, now()],
            |r| r.get(0),
        )?)
    }
    pub fn events(&self, after: u64, session: Option<&str>) -> Result<Vec<Event>> {
        let db = self.db.lock();
        let mut q = db.prepare(if session.is_some() {
            SESSION_EVENTS
        } else {
            "SELECT seq,message FROM events WHERE seq>?1 ORDER BY seq LIMIT 200"
        })?;
        let mut rows = if let Some(session) = session {
            q.query(params![after, session, self.node_id])?
        } else {
            q.query([after])?
        };
        let mut events = Vec::new();
        let mut bytes = 0;
        while let Some(row) = rows.next()? {
            let (seq, text): (u64, String) = (row.get(0)?, row.get(1)?);
            // Keep full v1 DTOs, but cap aggregate bytes. A first event is always
            // returned so a large valid message cannot permanently stall cursors.
            if !events.is_empty() && bytes + text.len() > 256 * 1024 {
                break;
            }
            bytes += text.len();
            events.push(Event {
                seq,
                message: serde_json::from_str(&text)?,
            });
        }
        Ok(events)
    }

    pub fn latest_event_seq(&self) -> Result<u64> {
        Ok(self.db.lock().query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM events",
            [],
            |r| r.get(0),
        )?)
    }

    /// Reads the `news / seen / noted` three-cursor ledger for one session.
    /// `news` is the highest event sequence touching `(node_id, session_id)`.
    pub fn cursor_state(&self, node_id: &str, session_id: &str) -> Result<kode_protocol::CursorState> {
        let db = self.db.lock();
        let news: u64 = db.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM (
                SELECT MAX(seq) AS seq FROM events WHERE json_extract(message,'$.source.node_id')=?1 AND json_extract(message,'$.source.session_id')=?2
                UNION ALL
                SELECT MAX(seq) AS seq FROM events WHERE json_extract(message,'$.target.node_id')=?1 AND json_extract(message,'$.target.session_id')=?2
            )",
            params![node_id, session_id],
            |r| r.get(0),
        )?;
        let (seen, noted): (u64, u64) = db
            .query_row(
                "SELECT seen_seq, noted_seq FROM session_cursors WHERE node_id=?1 AND session_id=?2",
                params![node_id, session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .unwrap_or((0, 0));
        Ok(kode_protocol::CursorState::new(
            node_id, session_id, news, seen, noted,
        ))
    }

    /// Monotonically advances `seen` and/or `noted` cursors for `(node_id, session_id)`.
    pub fn advance_cursor(
        &self,
        node_id: &str,
        session_id: &str,
        seen: Option<u64>,
        noted: Option<u64>,
    ) -> Result<kode_protocol::CursorState> {
        if !valid_id(node_id) || !valid_id(session_id) {
            bail!("invalid cursor address")
        }
        {
            let db = self.db.lock();
            db.execute(
                "INSERT INTO session_cursors(node_id,session_id,seen_seq,noted_seq,updated_at)
                 VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(node_id,session_id) DO UPDATE SET
                   seen_seq = MAX(session_cursors.seen_seq, excluded.seen_seq),
                   noted_seq = MAX(session_cursors.noted_seq, excluded.noted_seq),
                   updated_at = excluded.updated_at",
                params![
                    node_id,
                    session_id,
                    seen.unwrap_or(0),
                    noted.unwrap_or(0),
                    now()
                ],
            )?;
        }
        self.cursor_state(node_id, session_id)
    }

    /// Safe retention floor computed across every tracked session cursor (`min(seen, noted)`).
    /// Returns `0` when any tracked session has unread/unnoted events at seq 0 or no cursors exist.
    pub fn retention_floor(&self) -> Result<u64> {
        let db = self.db.lock();
        let latest: u64 =
            db.query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |r| r.get(0))?;
        let mut q = db.prepare(
            "SELECT node_id, session_id, seen_seq, noted_seq FROM session_cursors",
        )?;
        let cursors: Vec<kode_protocol::CursorState> = q
            .query_map([], |r| {
                Ok(kode_protocol::CursorState::new(
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    latest,
                    r.get::<_, u64>(2)?,
                    r.get::<_, u64>(3)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(kode_protocol::retention_cutoff(&cursors, latest))
    }

    /// Deletes at most `limit` terminal-message event rows strictly below [`Self::retention_floor`].
    /// Unread or unnoted events are never deleted.
    pub fn compact_events(&self, limit: usize) -> Result<u64> {
        let floor = self.retention_floor()?;
        if floor == 0 || limit == 0 {
            return Ok(0);
        }
        let deleted = self.db.lock().execute(
            "DELETE FROM events WHERE seq IN (
                SELECT seq FROM events
                WHERE seq <= ?1
                  AND json_extract(message,'$.status') IN ('accepted','uncertain','rejected','expired')
                ORDER BY seq
                LIMIT ?2
            )",
            params![floor, limit as i64],
        )?;
        Ok(deleted as u64)
    }
}

#[cfg(test)]
mod query_tests {
    use super::*;

    #[test]
    fn heartbeat_coalesces_claims_and_merges_seen_on_read() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        assert_eq!(store.heartbeat("missing").unwrap_err().to_string(), "unknown session");
        store.sync_native_session("claim", "Title", true).unwrap();
        store.offline("claim").unwrap();
        let changes = || store.db.lock().query_row("SELECT total_changes()", [], |r| r.get::<_, u64>(0)).unwrap();
        let start = changes();
        for _ in 0..30 {
            store.heartbeat("claim").unwrap();
        }
        assert_eq!(changes(), start + 1);
        store.db.lock().execute("UPDATE sessions SET seen=0", []).unwrap();
        assert!(store.sessions().unwrap()[0].online);
        assert!(store.online("claim").unwrap());
        store.native_leases.lock().get_mut("claim").unwrap().persisted = now() - 25_000;
        let pending = changes();
        store.heartbeat("claim").unwrap();
        assert_eq!(changes(), pending);
        store.native_leases.lock().get_mut("claim").unwrap().persisted = now() - HEARTBEAT_FLUSH_MS;
        let before = changes();
        store.heartbeat("claim").unwrap();
        assert_eq!(changes(), before + 1);
        store.offline("claim").unwrap();
        assert!(!store.sessions().unwrap()[0].online);
    }

    #[test]
    fn native_registration_skips_unchanged_writes_and_preserves_ownership() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        let changes = || store.db.lock().query_row("SELECT total_changes()", [], |row| row.get::<_, u64>(0)).unwrap();
        store.sync_native_session("native", "Title", true).unwrap();
        let first = changes();
        let token = store.db_token("native").unwrap();
        store.sync_native_session("native", "Title", true).unwrap();
        store.renew_native_lease_if_due("native").unwrap();
        assert_eq!(changes(), first);
        assert!(store.sessions().unwrap()[0].online);

        store.native_leases.lock().get_mut("native").unwrap().persisted = now() - NATIVE_LEASE_RENEWAL_MS;
        store.sync_native_session("native", "Title", true).unwrap();
        assert_eq!(changes(), first + 1);
        store.sync_native_session("native", "Updated", false).unwrap();
        let session = store.sessions().unwrap().pop().unwrap();
        assert_eq!(session.title, "Updated");
        assert!(!session.online);
        assert_eq!(store.db_token("native").unwrap(), token);
        store.sync_native_session("native", "Updated", false).unwrap();
        assert_eq!(changes(), first + 3);

        store.sync_native_session("native", "Updated", true).unwrap();
        store.offline("native").unwrap();
        assert!(!store.sessions().unwrap()[0].online);
        store.sync_native_session("native", "Updated", true).unwrap();
        assert!(store.sessions().unwrap()[0].online);
        assert_eq!(store.db_token("native").unwrap(), token);
    }
    fn message(id: &str, source: &str, target: &str, session: &str, status: Status) -> Message {
        Message {
            relation: None,
            id: id.into(),
            source: Address {
                node_id: source.into(),
                session_id: "sender".into(),
            },
            target: Address {
                node_id: target.into(),
                session_id: session.into(),
            },
            content: "fixture".into(),
            images: vec![],
            title: None,
            idempotency_key: id.into(),
            in_reply_to: None,
            interrupt: true,
            hop_count: 0,
            delegation_chain: Vec::new(),
            created_at: now(),
            expires_at: now() + 60_000,
            status,
            detail: None,
        }
    }

    #[test]
    fn exit_report_uses_only_delivered_local_completions() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        for (id, node, status) in [("peer", "other", Status::Accepted), ("failed", "local", Status::Rejected),
            ("ok", "local", Status::Received)] {
            let mut m = message(id, node, "local", "parent", status);
            m.content = format!("状态：完成\n{id}");
            store.insert(m).unwrap();
            let text = store.last_completion_text(&["alias".into(), "sender".into()]).unwrap();
            assert_eq!(text, (id == "ok").then(|| "状态：完成\nok".to_string()));
        }
    }

    #[test]
    fn inbox_polling_excludes_history_but_peer_reconnect_keeps_terminal_receipts() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        for m in [
            message("old", "peer", "local", "worker", Status::Accepted),
            message("ready", "peer", "local", "worker", Status::Received),
            message("other-session", "peer", "local", "other", Status::Received),
            message(
                "other-peer",
                "elsewhere",
                "local",
                "worker",
                Status::Rejected,
            ),
            message("outgoing", "local", "peer", "remote", Status::Queued),
            message(
                "finished-outgoing",
                "local",
                "peer",
                "remote",
                Status::Accepted,
            ),
            message("uncertain", "peer", "local", "worker", Status::Uncertain),
        ] {
            store.insert(m).unwrap();
        }
        let ids = |messages: Vec<Message>| messages.into_iter().map(|m| m.id).collect::<Vec<_>>();
        assert_eq!(ids(store.inbox("worker").unwrap()), ["ready"]);
        assert_eq!(
            ids(store.open_messages().unwrap()),
            ["ready", "other-session", "outgoing"]
        );
        assert_eq!(
            ids(store.peer_messages("peer").unwrap()),
            ["old", "ready", "other-session", "outgoing", "uncertain"]
        );
        let mut ready = store.get("ready").unwrap().unwrap();
        ready.status = Status::Accepted;
        store.save(&ready).unwrap();
        assert!(store.inbox("worker").unwrap().is_empty());
        assert_eq!(
            ids(store.peer_messages("peer").unwrap()),
            ["old", "ready", "other-session", "outgoing", "uncertain"]
        );
        assert_eq!(
            store.messages().unwrap().len(),
            7,
            "polling must not delete history"
        );
    }

    #[test]
    fn peer_replay_after_negotiating_title_keeps_the_original_delivery() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        let legacy = message("from-peer", "peer", "local", "worker", Status::Accepted);
        store.insert(legacy.clone()).unwrap();
        let mut replay = legacy.clone();
        replay.title = Some("Review".into());
        replay.status = Status::Received;
        assert_eq!(store.insert(replay).unwrap(), legacy);
        assert_eq!(store.events(0, None).unwrap().len(), 1);

        let mut titled = message("titled-peer", "peer", "local", "worker", Status::Received);
        titled.title = Some("Original".into());
        store.insert(titled.clone()).unwrap();
        titled.title = Some("Different".into());
        assert!(store.insert(titled).is_err());
    }

    #[test]
    fn participant_event_indexes_keep_receipts_and_deduplicate_self_messages() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        for index in 0..500 {
            store
                .insert(message(
                    &format!("noise-{index}"),
                    "peer",
                    "local",
                    "other",
                    Status::Accepted,
                ))
                .unwrap();
        }
        let mut own = message("self", "local", "local", "sender", Status::Received);
        store.insert(own.clone()).unwrap();
        let first = store.events(0, Some("sender")).unwrap();
        assert_eq!(first.len(), 1, "self-addressed events occur once");
        own.status = Status::Accepted;
        store.save(&own).unwrap();
        store
            .insert(message(
                "reply",
                "peer",
                "local",
                "sender",
                Status::Rejected,
            ))
            .unwrap();
        let after = first[0].seq;
        let next = store.events(after, Some("sender")).unwrap();
        assert_eq!(next.len(), 2);
        assert_eq!(next[0].message.status, Status::Accepted);
        assert_eq!(next[1].message.status, Status::Rejected);
        assert!(next.iter().all(|row| row.seq > after));
        assert!(store
            .events(next[1].seq, Some("sender"))
            .unwrap()
            .is_empty());
        assert!(store.events(0, Some("foreign")).unwrap().is_empty());
        let db = store.db.lock();
        let details = db
            .prepare(&format!("EXPLAIN QUERY PLAN {SESSION_EVENTS}"))
            .unwrap()
            .query_map(params![after, "sender", "local"], |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .join("\n");
        for index in ["event_source_cursor", "event_target_cursor"] {
            assert!(details.contains(index), "{details}");
        }
        assert!(!details.contains("SCAN events"), "{details}");
    }

    #[test]
    fn sqlite_uses_inbox_and_route_indexes() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        let db = store.db.lock();
        for (query, expected) in [
            ("EXPLAIN QUERY PLAN SELECT body FROM messages WHERE target_node='local' AND target_session='worker' AND json_extract(body,'$.status')='received' ORDER BY rowid", "message_inbox_status"),
            ("EXPLAIN QUERY PLAN SELECT body FROM messages WHERE json_extract(body,'$.status') IN ('queued','received','delivering') ORDER BY rowid", "message_status"),
            ("EXPLAIN QUERY PLAN SELECT body FROM messages WHERE (source_node='local' AND target_node='peer' AND json_extract(body,'$.status') IN ('queued','received','delivering')) OR (source_node='peer' AND target_node='local') ORDER BY rowid", "message_route"),
        ] {
            let mut q = db.prepare(query).unwrap();
            let details = q.query_map([], |r| r.get::<_, String>(3)).unwrap().collect::<std::result::Result<Vec<_>, _>>().unwrap().join("\n");
            assert!(details.contains(expected), "expected {expected}: {details}");
            assert!(!details.contains("SCAN messages"), "unexpected full scan: {details}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn wait_for_session_is_woken_by_a_registration_or_the_deadline() {
        let store = Store::init(Connection::open_in_memory().unwrap(), "local", None).unwrap();
        let register = |id: &str| RegisterRequest {
            session_id: id.into(),
            title: "t".into(),
            runtime: "dsh".into(),
            owner_token: None,
        };
        let timeout = std::time::Duration::from_secs(4);
        // A registration that lands while the caller waits resolves it before the deadline.
        let start = tokio::time::Instant::now();
        let (early, ()) = tokio::join!(
            store.wait_for_session("early", timeout),
            async {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                store.register(register("early")).unwrap();
            }
        );
        assert_eq!(early.unwrap(), true);
        assert!(tokio::time::Instant::now() - start < timeout);
        assert_eq!(store.wait_for_session("early", timeout).await.unwrap(), true);
        // Another session registering does not end the wait early; only the deadline does.
        let start = tokio::time::Instant::now();
        let (late, ()) = tokio::join!(
            store.wait_for_session("late", timeout),
            async {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                store.register(register("other")).unwrap();
            }
        );
        assert_eq!(late.unwrap(), false);
        assert_eq!(tokio::time::Instant::now() - start, timeout);
    }
}
