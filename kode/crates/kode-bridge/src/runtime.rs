//! Runtime-neutral session projection and command mailbox. The runtime owns
//! execution; Kode owns stable public identities, replay and durable receipts.
use crate::{Ctx, EventEnvelope};
use anyhow::{bail, Context, Result};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

#[derive(Clone, Copy, Debug, serde::Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionLiveness {
    Live,
    Parked,
    Cold,
    Backfill,
}

impl SessionLiveness {
    pub fn holds_checkout(&self) -> bool {
        matches!(self, Self::Live | Self::Parked)
    }

    fn decode(encoded: &str) -> serde_json::Result<Value> {
        let mut dto: Value = serde_json::from_str(encoded)?;
        if dto.is_object() {
            dto["liveness"] = json!(Self::classify(&dto, dto["liveness"] == "backfill"));
        }
        Ok(dto)
    }

    fn classify(dto: &Value, backfill: bool) -> Self {
        let status = dto["status"].as_str();
        if status == Some("exited") {
            Self::Cold
        } else if dto["runtime"] != "dsh" || !matches!(status, Some("idle" | "failed" | "error")) {
            Self::Live
        } else if backfill {
            Self::Backfill
        } else if dto["cold_stamp"].is_string() {
            Self::Cold
        } else {
            Self::Parked
        }
    }
}

const FIRST_RUNTIME_ID: u64 = 1 << 40;

pub(crate) fn usable_session_title(title: &str) -> bool {
    !matches!(title.trim(), "" | "未命名会话")
}

/// Native identity for a GUI tab that survives a GUI restart: the backend plus
/// the CLI thread uuid used by `--resume`. Returns `None` for tabs whose CLI
/// has not reported a thread yet (they keep their process-local reservation).
pub fn stable_gui_key(backend_key: &str, session_uuid: &str) -> Option<String> {
    let backend = backend_key.trim();
    let uuid = session_uuid.trim();
    if backend.is_empty() || uuid.is_empty() {
        return None;
    }
    let key = format!("gui:{backend}:{uuid}");
    crate::messaging::model::valid_id(&key).then_some(key)
}

/// Event kinds a runtime may publish. Publishers filter with this list: one
/// unknown kind rejects the whole publication, which also stalls the
/// runtime's command mailbox.
pub const EVENT_KINDS: &[&str] = &[
    "message",
    "tool_use",
    "tool_result",
    "meta",
    "ask_user_question",
    "plan_proposed",
    "session.attention_cleared",
    "interaction.resolved",
    "session.status",
    "session.mode_changed",
];

/// Descending user-message timestamps → start of the previous turn.
///
/// A turn begins with a user message, so those timestamps are the conversation's
/// own turn boundaries and need no inference. Status flips inside one turn are
/// not turns. Without two boundaries the dock stays conservative and shows all.
pub fn recent_turn_floor(user_messages: &[u64]) -> Option<u64> {
    let mut accepted: Vec<u64> = Vec::new();
    for ts in user_messages {
        if accepted.last().is_none_or(|last| *last != *ts) {
            accepted.push(*ts);
            if accepted.len() == 2 {
                return Some(*ts);
            }
        }
    }
    None
}

/// Reliable activity bounds for the child-session pills. Directory mtimes and
/// link creation times are not activity; the durable runtime event log is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Activity {
    /// First event of this session (ms).
    pub started_at: u64,
    /// Last event of this session (ms).
    pub last_active_at: u64,
    /// Start of the previous turn: children older than this are outside the
    /// "current + previous turn" dock window. `None` means no boundary known.
    pub recent_turn_floor: Option<u64>,
}

#[derive(Clone, Default)]
pub(crate) struct DispatchIndex {
    pub live: std::collections::HashSet<u64>,
    pub idle_gui: Vec<u64>,
}

type SessionRows = Arc<Vec<(u64, Arc<Value>)>>;
const HOST_FLUSH_MS: u64 = 30_000;

#[derive(Default)]
pub struct Registry {
    db: Mutex<Option<Connection>>,
    // Serialized with the DB guard. Open, release and boot replacement reset leases.
    host_seen: Mutex<HashMap<String, u64>>,
    /// Shared directory rows, patched after successful commits.
    /// Always acquired after `db` to preserve lock ordering.
    session_cache: Mutex<Option<SessionRows>>,
    dispatch_cache: Mutex<Option<Arc<DispatchIndex>>>,
    /// Bumped with every `session_cache` invalidation so alias caches can be
    /// checked without rescanning thousands of cold runtime rows.
    generation: AtomicU64,
    identity_key: std::sync::OnceLock<u64>,
    pub(crate) workbench_store: Mutex<std::sync::Weak<crate::messaging::Store>>,
    extra_admin_tokens: parking_lot::RwLock<Vec<String>>,
    lazy_memory: Mutex<Option<Arc<crate::MemoryHandle>>>,
    /// Wakes hosts long-polling `claim_wait` when a command is queued.
    queued: tokio::sync::Notify,
    /// Wakes requesters waiting for a host's receipt.
    settled: tokio::sync::Notify,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveTargetError {
    NotFound(String),
    Migrating(String),
    Exited(String),
}

impl std::fmt::Display for ResolveTargetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(msg) | Self::Migrating(msg) | Self::Exited(msg) => f.write_str(msg),
        }
    }
}

/// Longest a host may hold one claim open.
pub const MAX_CLAIM_WAIT: Duration = Duration::from_secs(25);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Receipt of a command that changed Host with its outcome unknown.
const CLAIMED_UNCONFIRMED: &str = "Runtime restarted before it reported a receipt; operation outcome unconfirmed";
const MAX_QUEUED: usize = 256;
const CLAIM_BATCH: usize = 16;

fn validate_launch_paths(kind: &str, payload: &Value) -> Result<()> {
    // Only local absolute paths are meaningful to the bridge. A Host may
    // resolve a bare executable on a different PATH or use a remote cwd.
    if kind != "create_session" || payload["node_id"].is_string() || payload["endpoint_id"]["kind"] == "remote" {
        return Ok(());
    }
    for field in ["cwd", "executable"] {
        let Some(path) = payload[field].as_str().map(Path::new).filter(|p| p.is_absolute()) else { continue };
        match path.metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                bail!("create_session: {field} not found (ENOENT): {}", path.display());
            }
            Err(error) => bail!("create_session: cannot access {field} '{}': {error}", path.display()),
            Ok(meta) if field == "cwd" && !meta.is_dir() => bail!("create_session: cwd is not a directory: {}", path.display()),
            Ok(meta) if field == "executable" && !meta.is_file() => bail!("create_session: executable is not a file: {}", path.display()),
            _ => {}
        }
    }
    Ok(())
}

fn expire_queued(db: &Connection, runtime: &str, boot: &str) -> Result<usize> {
    Ok(db.execute(
        "UPDATE runtime_commands SET status='done',result=?4
         WHERE runtime=?1 AND boot=?2 AND status='queued'
         AND COALESCE(json_extract(body,'$.expires_at'),0)<=?3",
        params![runtime, boot, crate::now_ms(), json!({"error":"Runtime request expired before dispatch"}).to_string()],
    )?)
}

fn check_capacity(db: &Connection, runtime: &str, boot: &str) -> Result<()> {
    let queued = || db.query_row(
        "SELECT COUNT(*) FROM runtime_commands WHERE runtime=?1 AND boot=?2 AND status='queued'",
        params![runtime, boot], |r| r.get::<_, usize>(0),
    );
    if queued()? >= MAX_QUEUED {
        expire_queued(db, runtime, boot)?;
        if queued()? >= MAX_QUEUED {
            bail!("runtime command queue is full ({MAX_QUEUED}); retry later");
        }
    }
    Ok(())
}
/// Streaming fragments and unbounded tool output made `runtime_events` the
/// dominant startup cost (a 1.1GB DB on one Host). Keep live delivery intact,
/// but bound what is persisted for replay.
const RUNTIME_OUTPUT_LIMIT: usize = 64 * 1024;
const ACTIVITY_TURNS_SQL: &str = "SELECT DISTINCT ts FROM runtime_events
    WHERE session_id=?1 AND origin='live' AND kind='message' AND json_extract(payload,'$.role')='user'
    AND COALESCE(json_extract(payload,'$.source_kind'),'user')='user'
    ORDER BY ts DESC LIMIT 2";
const RECENT_HISTORY_SQL: &str = "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events
    WHERE session_id=?1 AND COALESCE(history_ts,ts)>=?2 ORDER BY COALESCE(history_ts,ts) DESC LIMIT ?3";
const INCREMENTAL_HISTORY_SQL: &str = "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events
    WHERE session_id=?1 AND COALESCE(history_ts,ts)>=?2 ORDER BY COALESCE(history_ts,ts) LIMIT ?3";
const BEFORE_HISTORY_SQL: &str = "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events
    WHERE session_id=?1 AND COALESCE(history_ts,ts)>=?2 AND COALESCE(history_ts,ts)<?3 ORDER BY COALESCE(history_ts,ts) DESC LIMIT ?4";

fn bounded_runtime_payload(payload: &mut Value, tool: bool) {
    let Some(fields) = payload.as_object_mut() else { return };
    for (key, value) in fields {
        if !tool && !matches!(key.as_str(), "input" | "output" | "content" | "tool_use" | "arguments") {
            continue;
        }
        let encoded;
        let text = if let Some(s) = value.as_str() { s } else {
            encoded = value.to_string();
            &encoded
        };
        if text.len() <= RUNTIME_OUTPUT_LIMIT { continue }
        let mut end = RUNTIME_OUTPUT_LIMIT;
        while !text.is_char_boundary(end) { end -= 1 }
        let summary = format!("{}… [truncated {} bytes]", &text[..end], text.len() - end);
        *value = if value.is_object() { json!({"_truncated": summary}) }
            else if value.is_array() { json!([{"type":"text","text":summary}]) }
            else { json!(summary) };
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Publication {
    pub runtime: String,
    pub boot_id: String,
    pub sessions: Vec<Projection>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Projection {
    /// Stable native identity. A GUI tab uses its backend + CLI thread uuid so
    /// restoring the tab in a new process reuses the same public session id.
    pub session_id: String,
    /// Legacy/transient native identities that already own a `runtime_sessions`
    /// row (for example the `gui:<pid>:<id>` MCP reservation). The first match
    /// is re-keyed to `session_id` instead of allocating another row.
    #[serde(default)]
    pub aliases: Vec<String>,
    pub dto: Value,
    #[serde(default)]
    pub events: Vec<ProjectedEvent>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectedEvent {
    pub key: String,
    pub kind: String,
    pub payload: Value,
}

/// Which of `pids` are running. `snapshots` asks for every GUI session at once,
/// often on hot paths and under the store lock, so this must stay cheap: a
/// signal-0 probe per pid on Unix, one batched process refresh elsewhere.
fn alive_pids(pids: &[u64]) -> std::collections::HashSet<u64> {
    let valid = pids.iter().copied().filter(|pid| *pid > 0 && *pid <= i32::MAX as u64);
    #[cfg(unix)]
    {
        valid
            .filter(|pid| unsafe {
                libc::kill(*pid as i32, 0) == 0
                    || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
            })
            .collect()
    }
    #[cfg(not(unix))]
    {
        use sysinfo::{Pid, ProcessesToUpdate, System};
        let wanted: Vec<Pid> = valid.map(|pid| Pid::from_u32(pid as u32)).collect();
        if wanted.is_empty() {
            return Default::default();
        }
        let mut system = System::new();
        system.refresh_processes(ProcessesToUpdate::Some(&wanted), false);
        wanted
            .into_iter()
            .filter(|pid| system.process(*pid).is_some())
            .map(|pid| pid.as_u32() as u64)
            .collect()
    }
}

impl Registry {
    pub fn open(&self, path: &Path) -> Result<()> {
        let mut guard = self.db.lock();
        if guard.is_some() {
            return Ok(());
        }
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            PRAGMA cache_size=-32000;
            PRAGMA mmap_size=67108864;
            PRAGMA journal_size_limit=16777216;
            PRAGMA temp_store=MEMORY;
            CREATE TABLE IF NOT EXISTS runtime_hosts(runtime TEXT PRIMARY KEY, boot TEXT NOT NULL, seen INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS runtime_sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, runtime TEXT NOT NULL, native_id TEXT NOT NULL, dto TEXT NOT NULL, UNIQUE(runtime,native_id));
            CREATE TABLE IF NOT EXISTS runtime_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(session_id,event_key));
            CREATE INDEX IF NOT EXISTS runtime_events_ts ON runtime_events(ts);
            CREATE INDEX IF NOT EXISTS runtime_events_session_ts ON runtime_events(session_id,ts);
            DROP INDEX IF EXISTS runtime_events_session_cursor;
            CREATE INDEX IF NOT EXISTS runtime_events_session_kind_ts ON runtime_events(session_id,kind,ts);
            CREATE TABLE IF NOT EXISTS runtime_image_sources(
                image_id TEXT PRIMARY KEY, session_id INTEGER NOT NULL, node_id TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_dsh_replay_clock(
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), ts INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_dsh_replay_state(
                session_id INTEGER PRIMARY KEY, replay_id TEXT NOT NULL, finished INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_dsh_cold_replay(
                session_id INTEGER PRIMARY KEY
            );
            CREATE TABLE IF NOT EXISTS runtime_dsh_replay_window(
                session_id INTEGER PRIMARY KEY, tail_start INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_dsh_replay(
                session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL,
                payload TEXT NOT NULL, PRIMARY KEY(session_id,event_key)
            );
            CREATE TABLE IF NOT EXISTS runtime_commands(id TEXT PRIMARY KEY, runtime TEXT NOT NULL, boot TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, result TEXT);
            CREATE INDEX IF NOT EXISTS runtime_queued ON runtime_commands(runtime,boot) WHERE status='queued';")?;
        // Serialize schema discovery with other Bridge processes opening the same store.
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for (name, definition) in [
            ("origin", "TEXT NOT NULL DEFAULT 'live' CHECK(origin IN ('live','backfill'))"),
            ("history_ts", "INTEGER"),
        ] {
            if !tx.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('runtime_events') WHERE name=?1)",
                [name], |row| row.get::<_, bool>(0))? {
                tx.execute_batch(&format!("ALTER TABLE runtime_events ADD COLUMN {name} {definition}"))?;
            }
        }
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_dsh_history_only')",
            [], |row| row.get::<_, bool>(0))? {
            tx.execute_batch("UPDATE runtime_events SET origin='backfill'
                WHERE cursor IN (SELECT cursor FROM runtime_dsh_history_only);
                DROP TRIGGER IF EXISTS runtime_dsh_history_only_delete;
                DROP TABLE runtime_dsh_history_only;")?;
        }
        tx.execute_batch("CREATE INDEX IF NOT EXISTS runtime_events_history
            ON runtime_events(session_id,COALESCE(history_ts,ts));")?;
        tx.commit()?;
        crate::messaging::directory_feed::install(&db, &[("runtime_sessions",
            "WHEN OLD.dto IS NOT NEW.dto")])?;
        db.execute("INSERT OR IGNORE INTO runtime_sessions(id,runtime,native_id,dto) VALUES(?1,'_reserved','_reserved','null')", [FIRST_RUNTIME_ID])?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
        db.execute("UPDATE runtime_hosts SET seen=0", [])?;
        *guard = Some(db);
        self.host_seen.lock().clear();
        self.invalidate_session_cache();
        Ok(())
    }

    pub fn snapshots(&self) -> Vec<Value> {
        self.snapshots_for(None)
    }

    /// Invalidate the cached rows and let alias readers see new publications.
    fn invalidate_session_cache(&self) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        *self.session_cache.lock() = None;
        *self.dispatch_cache.lock() = None;
    }

    // Called under the DB guard after commit. Readers holding old snapshots
    // keep their original rows without forcing a deep copy of the directory.
    fn patch_sessions(&self, events: &[EventEnvelope], updates: &[usize]) {
        if updates.is_empty() { return; }
        let mut rows = self.session_cache.lock();
        let mut dispatch = self.dispatch_cache.lock();
        for &position in updates {
            let event = &events[position];
            let (id, dto) = (&event.session_id, &event.payload);
            if let Some(rows) = rows.as_mut() {
                let rows = Arc::make_mut(rows);
                let row = (*id, Arc::new(dto.clone()));
                match rows.binary_search_by_key(id, |r| r.0) {
                    Ok(i) => rows[i] = row,
                    Err(i) => rows.insert(i, row),
                }
            }
            if let Some(index) = dispatch.as_mut() {
                let index = Arc::make_mut(index);
                let live = dto["status"] != "exited";
                if live { index.live.insert(*id); } else { index.live.remove(id); }
                let idle = live && dto["runtime"] == "gui" && dto["status"] == "idle";
                match (index.idle_gui.binary_search(id), idle) {
                    (Ok(i), false) => { index.idle_gui.remove(i); }
                    (Err(i), true) => index.idle_gui.insert(i, *id),
                    _ => {}
                }
            }
        }
        self.generation.fetch_add(1, Ordering::Relaxed);
    }

    fn effective_seen(&self, runtime: &str, persisted: u64) -> u64 {
        if persisted == 0 { return 0; }
        self.host_seen.lock().get(runtime).copied().unwrap_or(persisted)
    }

    /// The dispatcher needs neither DTOs nor process probes. Keep the index
    /// independent of the full directory so a cold tick never loads it.
    pub(crate) fn dispatch_index(&self) -> Result<Arc<DispatchIndex>> {
        if let Some(index) = self.dispatch_cache.lock().as_ref() {
            return Ok(index.clone());
        }
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else { return Ok(Arc::default()) };
        let mut cache = self.dispatch_cache.lock();
        if let Some(index) = cache.as_ref() {
            return Ok(index.clone());
        }
        let mut index = DispatchIndex::default();
        let mut stmt = db.prepare_cached(
            "SELECT id,runtime='gui' AND json_extract(dto,'$.status') IS 'idle'
             FROM runtime_sessions WHERE runtime!='_reserved' AND json_extract(dto,'$.status') IS NOT 'exited' ORDER BY id"
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id = row.get(0)?;
            index.live.insert(id);
            if row.get::<_, bool>(1)? {
                index.idle_gui.push(id);
            }
        }
        Ok(cache.insert(Arc::new(index)).clone())
    }

    /// Cheap stamp for caches built from the runtime's identity rows.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    /// Process-unique identity for per-registry caches. A raw pointer can be
    /// reused after a registry is dropped (tests create many short-lived ones).
    pub fn identity_key(&self) -> u64 {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        *self
            .identity_key
            .get_or_init(|| NEXT.fetch_add(1, Ordering::Relaxed))
    }

    /// All published rows (cold and live) as snapshots for alias expansion.
    /// Unlike [`Registry::snapshots`] this skips liveness probes and online
    /// decoration: the alias graph only needs identity fields, and older rows
    /// are the bridge between a stale bot main pointer and its live successor.
    pub fn identity_snapshots(&self) -> Vec<Value> {
        self.published_rows().iter().map(|(id, dto)| {
            let mut row = json!({"local_id":id});
            row["dto"] = dto.as_ref().clone();
            row
        }).collect()
    }

    pub(crate) fn published_rows(&self) -> SessionRows {
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else { return Arc::default() };
        self.load_rows(db, None, false).unwrap_or_else(|error| {
            tracing::debug!(%error, "runtime identity rows unavailable");
            Arc::default()
        })
    }

    fn load_rows(&self, db: &Connection, runtime: Option<&str>, live_only: bool) -> Result<SessionRows> {
        let mut cache = self.session_cache.lock();
        if let Some(cached) = cache.as_ref() {
            return Ok(cached.clone());
        }
        // A cold DSH or GUI publisher needs only its own prior publication.
        let sql = match (runtime, live_only) {
            (Some(_), true) => "SELECT id,dto FROM runtime_sessions WHERE runtime=?1 AND json_extract(dto,'$.status') IS NOT 'exited' ORDER BY id",
            (Some(_), false) => "SELECT id,dto FROM runtime_sessions WHERE runtime=?1 AND runtime!='_reserved' ORDER BY id",
            (None, _) => "SELECT id,dto FROM runtime_sessions WHERE runtime!='_reserved' ORDER BY id",
        };
        let mut stmt = db.prepare_cached(sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(runtime), |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)))?
            .map(|row| {
                let (id, dto) = row?;
                let dto = SessionLiveness::decode(&dto)?;
                Ok((id, Arc::new(dto)))
            })
            .collect::<Result<Vec<_>>>()?;
        let rows = Arc::new(rows);
        if runtime.is_none() {
            *cache = Some(rows.clone());
        }
        Ok(rows)
    }

    pub fn snapshots_for(&self, runtime: Option<&str>) -> Vec<Value> {
        self.directory(runtime, false)
    }

    /// A publisher needs the original DTO for retirement, not presentation
    /// fields (which must never be written back to the canonical row).
    pub(crate) fn gui_publications(&self) -> Vec<Value> {
        self.directory(Some("gui"), true)
    }

    pub(crate) fn directory(&self, runtime: Option<&str>, live_only: bool) -> Vec<Value> {
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else {
            return vec![];
        };
        let load = || -> Result<(HashMap<String, u64>, SessionRows)> {
            let hosts: std::collections::HashMap<String, u64> = {
                let mut statement = db.prepare("SELECT runtime,seen FROM runtime_hosts")?;
                let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                rows.collect::<std::result::Result<_, _>>()?
            };
            let rows = self.load_rows(db, runtime, live_only)?;
            Ok((hosts, rows))
        };
        let Ok((mut hosts, rows)) = load() else { return vec![] };
        for (runtime, seen) in &mut hosts {
            *seen = self.effective_seen(runtime, *seen);
        }
        // Process liveness checks and JSON projection do not need the DB lock.
        // Keep publishes and other readers moving while a large directory is decorated.
        drop(guard);
        let selected = |dto: &Value| runtime.is_none_or(|name| dto["runtime"] == name)
            && (!live_only || dto["status"] != "exited");
        let mut gui_pids: Vec<u64> = rows
            .iter()
            .filter(|(_, dto)| selected(dto) && dto["runtime"] == "gui" && dto["status"] != "exited")
            .filter_map(|(_, dto)| dto["native_process_id"].as_u64())
            .collect();
        gui_pids.sort_unstable();
        gui_pids.dedup();
        let alive_owners = alive_pids(&gui_pids);
        let now = crate::now_ms();
        let decorate = |(id, mut dto): (u64, Value)| {
            let online = dto["runtime"]
                .as_str()
                .and_then(|runtime| hosts.get(runtime))
                .is_some_and(|seen| now.saturating_sub(*seen) < 15000);
            dto["runtime_online"] = json!(online);
            let mut alive = online;
            if dto["runtime"] == "gui" {
                alive = online
                    && dto["status"] != "exited"
                    && dto["native_process_id"]
                    .as_u64()
                    .is_some_and(|pid| alive_owners.contains(&pid));
            }
            dto["owner_alive"] = json!(alive);
            let mut snapshot = json!({"local_id":id});
            snapshot["dto"] = dto;
            snapshot
        };
        match Arc::try_unwrap(rows) {
            Ok(rows) => rows.into_iter().filter(|(_, dto)| selected(dto)).map(|(id, dto)| decorate((id, Arc::unwrap_or_clone(dto)))).collect(),
            Err(rows) => rows.iter().filter(|(_, dto)| selected(dto)).map(|(id, dto)| decorate((*id, (**dto).clone()))).collect(),
        }
    }

    pub fn available(&self, runtime: &str) -> bool {
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else {
            return false;
        };
        db.query_row(
            "SELECT seen FROM runtime_hosts WHERE runtime=?1",
            [runtime],
            |r| r.get::<_, u64>(0),
        )
        .optional()
        .ok()
        .flatten()
        .is_some_and(|seen| crate::now_ms().saturating_sub(self.effective_seen(runtime, seen)) < 15000)
    }

    pub fn contains(&self, id: u64) -> bool {
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else {
            return false;
        };
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_sessions WHERE id=?1 AND runtime!='_reserved')",
            [id],
            |row| row.get(0),
        )
        .unwrap_or(false)
    }

    /// Load the most recent page at `from == 0`, or page forward from an inclusive `ts`.
    pub fn history(&self, id: u64, from: u64, limit: usize) -> Result<Vec<EventEnvelope>> {
        self.history_before(id, from, None, limit)
    }

    /// Load the newest `limit` events older than `before`, in chronological
    /// order. `from` is an optional inclusive lower bound; without `before`
    /// this keeps the existing recent/forward behavior.
    pub fn history_before(
        &self,
        id: u64,
        from: u64,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Vec<EventEnvelope>> {
        let sql = if before.is_some() {
            BEFORE_HISTORY_SQL
        } else if from == 0 {
            RECENT_HISTORY_SQL
        } else {
            INCREMENTAL_HISTORY_SQL
        };
        self.history_page(id, from, before, limit, sql)
    }

    /// Filter before LIMIT so status churn cannot crowd messages out of a
    /// phone's page, or force us to materialize 10,000 rows for a short read.
    pub(crate) fn mobile_history_before(
        &self,
        id: u64,
        from: u64,
        before: Option<u64>,
        limit: usize,
    ) -> Result<Vec<EventEnvelope>> {
        let sql = if before.is_some() {
            "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events WHERE session_id=?1 AND COALESCE(history_ts,ts)>=?2
             AND COALESCE(history_ts,ts)<?3 AND kind NOT IN ('pty_bytes','shell.pty_bytes','session.status')
             ORDER BY COALESCE(history_ts,ts) DESC LIMIT ?4"
        } else if from == 0 {
            "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events WHERE session_id=?1 AND COALESCE(history_ts,ts)>=?2
             AND kind NOT IN ('pty_bytes','shell.pty_bytes','session.status') ORDER BY COALESCE(history_ts,ts) DESC LIMIT ?3"
        } else {
            "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events WHERE session_id=?1 AND COALESCE(history_ts,ts)>=?2
             AND kind NOT IN ('pty_bytes','shell.pty_bytes','session.status') ORDER BY COALESCE(history_ts,ts) LIMIT ?3"
        };
        self.history_page(id, from, before, limit, sql)
    }

    fn history_page(
        &self,
        id: u64,
        from: u64,
        before: Option<u64>,
        limit: usize,
        sql: &str,
    ) -> Result<Vec<EventEnvelope>> {
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else {
            return Ok(vec![]);
        };
        let mut stmt = db.prepare_cached(sql)?;
        let cap = limit.min(10000);
        let rows = if let Some(before) = before {
            stmt.query_map(params![id, from, before, cap], |r| {
                Ok((
                    r.get::<_, u64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            stmt.query_map(params![id, from, cap], |r| {
                Ok((
                    r.get::<_, u64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut events = Vec::new();
        for row in rows {
            let (ts, kind, payload) = row;
            let mut event = EventEnvelope::new(id, kind, serde_json::from_str(&payload)?);
            event.ts = ts;
            // Events stored before annotations existed get them on read.
            if event.payload["relay"].is_null() {
                crate::session_relay::annotate(&mut event);
            }
            crate::session_subagents::annotate_report(&mut event);
            events.push(event);
        }
        if before.is_some() || from == 0 {
            events.reverse();
        }
        Ok(events)
    }

    /// Durable events of every session after `after` (the `ts` cursor), oldest
    /// first. Readers that must not miss an event follow this cursor instead of
    /// the lossy broadcast bus.
    pub fn events_after(&self, after: u64, limit: usize) -> Result<Vec<EventEnvelope>> {
        let guard = self.db.lock();
        let Some(db) = guard.as_ref() else {
            return Ok(vec![]);
        };
        let mut stmt = db.prepare(
            "SELECT session_id,ts,kind,payload FROM runtime_events WHERE ts>?1
             AND origin='live'
             ORDER BY ts LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![after, limit.min(10000)], |r| {
            Ok((
                r.get::<_, u64>(0)?,
                r.get::<_, u64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        rows.map(|row| {
            let (id, ts, kind, payload) = row?;
            let mut event = EventEnvelope::new(id, kind, serde_json::from_str(&payload)?);
            event.ts = ts;
            Ok(event)
        })
        .collect()
    }

/// One bounded read of the runtime log for the given public session ids.
/// `recent_turn_floor` uses the conversation's own turn boundaries: the user
/// messages, which every runtime records in the same log. Only human turns
/// count — an agent relayed report also arrives as `role: user` with
/// `source_kind: agent-message` and must not move the window.
pub fn activity(&self, ids: &[u64]) -> HashMap<u64, Activity> {
    let mut out: HashMap<u64, Activity> = HashMap::new();
    let guard = self.db.lock();
    let Some(db) = guard.as_ref() else { return out };
    let Ok(mut session) = db.prepare("SELECT runtime, dto FROM runtime_sessions WHERE id=?1") else { return out };
    let Ok(mut bounds) = db.prepare("SELECT MIN(ts), MAX(ts) FROM runtime_events WHERE session_id=?1 AND origin='live'") else { return out };
    let Ok(mut turns) = db.prepare_cached(ACTIVITY_TURNS_SQL) else { return out };
    let mut seen = std::collections::HashSet::new();
    for &id in ids.iter().filter(|&&id| seen.insert(id)) {
        let projected = session.query_row([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }).optional();
        if let Ok(Some((runtime, dto))) = projected {
            if runtime == "dsh" {
                let Ok(dto) = serde_json::from_str::<Value>(&dto) else { continue };
                let source = &dto["dsh_activity"];
                let positive = |key: &str| source[key].as_u64().filter(|&value| value > 0);
                if let (Some(started_at), Some(last_active_at)) =
                    (positive("started_at"), positive("last_active_at"))
                {
                    out.insert(id, Activity { started_at, last_active_at, recent_turn_floor: positive("recent_turn_floor") });
                }
                continue;
            }
        }
        let Ok((Some(started_at), Some(last_active_at))) = bounds.query_row([id], |r| {
            Ok((r.get::<_, Option<u64>>(0)?, r.get::<_, Option<u64>>(1)?))
        }) else { continue };
        let messages: Vec<u64> = turns.query_map([id], |r| r.get(0))
            .map(|rows| rows.flatten().collect()).unwrap_or_default();
        let recent_turn_floor = recent_turn_floor(&messages).or_else(|| messages.first().copied());
        out.insert(id, Activity { started_at, last_active_at, recent_turn_floor });
    }
    out
}

    /// Newest event cursor, so a new follower can start at "now".
    pub fn latest_event(&self) -> u64 {
        let guard = self.db.lock();
        guard
            .as_ref()
            .and_then(|db| {
                db.query_row("SELECT COALESCE(MAX(ts),0) FROM runtime_events WHERE origin='live'", [], |r| r.get(0))
                    .ok()
            })
            .unwrap_or(0)
    }

    /// Mobile image requests carry a content id but no session id. Only
    /// route to a host that still owns the publishing session.
    pub(crate) fn image_node(&self, image: &str) -> Option<String> {
        self.db.lock().as_ref()?.query_row(
            "SELECT i.node_id FROM runtime_image_sources i JOIN runtime_sessions s
             ON s.id=i.session_id AND json_extract(s.dto,'$.node_id')=i.node_id
             WHERE i.image_id=?1",
            [image], |row| row.get(0),
        ).ok()
    }

    /// One published session DTO, without scanning the whole directory.
    pub fn snapshot(&self, id: u64) -> Option<Value> {
        self.snapshot_at(id, crate::now_ms())
    }

    pub(crate) fn snapshot_at(&self, id: u64, now: u64) -> Option<Value> {
        let guard = self.db.lock();
        let db = guard.as_ref()?;
        let encoded: String = db
            .query_row(
                "SELECT dto FROM runtime_sessions WHERE id=?1 AND runtime!='_reserved'",
                [id],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        let mut dto = SessionLiveness::decode(&encoded).ok()?;
        let seen: Option<u64> = dto["runtime"].as_str().and_then(|runtime| {
            db.query_row("SELECT seen FROM runtime_hosts WHERE runtime=?1", [runtime], |r| r.get(0))
                .optional()
                .ok()
                .flatten()
                .map(|seen| self.effective_seen(runtime, seen))
        });
        let online = seen.is_some_and(|seen| now.saturating_sub(seen) < 15000);
        let mut alive = online;
        if dto["runtime"] == "gui" {
            alive = online
                && dto["native_process_id"]
                    .as_u64()
                    .is_some_and(|pid| alive_pids(&[pid]).contains(&pid));
        }
        dto["runtime_online"] = json!(online);
        dto["owner_alive"] = json!(alive);
        if alive && matches!(dto["status"].as_str(), Some("busy" | "running" | "waiting_for_someone")) {
            if let Some(tool) = Self::running_tool(db, id, now) {
                dto["running_tool"] = tool;
            }
        }
        Some(dto)
    }

    pub(crate) fn owner_generation(&self, id: u64) -> Option<String> {
        self.db.lock().as_ref()?.query_row(
            "SELECT h.boot FROM runtime_sessions s JOIN runtime_hosts h ON h.runtime=s.runtime WHERE s.id=?1",
            [id], |row| row.get(0),
        ).ok()
    }

    fn running_tool(db: &Connection, id: u64, now: u64) -> Option<Value> {
        let mut query = db.prepare(
            "SELECT COALESCE(history_ts,ts),kind,payload FROM runtime_events
             WHERE session_id=?1 AND kind IN ('tool_use','tool_result','session.status')
             AND COALESCE(json_extract(payload,'$.status'),'') != 'progress'
             ORDER BY ts DESC,cursor DESC LIMIT 128"
        ).ok()?;
        let rows = query.query_map([id], |row| Ok((
            row.get::<_, u64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?
        ))).ok()?;
        let mut settled = std::collections::HashSet::new();
        for row in rows.flatten() {
            let (started, kind, payload) = row;
            let payload: Value = serde_json::from_str(&payload).ok()?;
            if kind == "session.status" {
                if matches!(payload["status"].as_str(), Some("idle" | "exited" | "failed" | "aborted")) {
                    break;
                }
                continue;
            }
            let Some(call) = payload["id"].as_str().or(payload["call_id"].as_str()) else { continue };
            if !settled.insert(call.to_owned()) || kind != "tool_use" || payload["status"] != "running" {
                continue;
            }
            let Some(name) = payload["name"].as_str() else { continue };
            let input = payload["input"].as_str().and_then(|text| serde_json::from_str::<Value>(text).ok());
            let input = input.as_ref().unwrap_or(&payload["input"]);
            let summary: String = input["cmd"].as_str().or(input["command"].as_str())
                .or(input["title"].as_str()).unwrap_or(name)
                .split_whitespace().collect::<Vec<_>>().join(" ").chars().take(180).collect();
            let progress: Option<u64> = db.query_row(
                "SELECT MAX(COALESCE(history_ts,ts)) FROM runtime_events
                 WHERE session_id=?1 AND kind='tool_use' AND COALESCE(history_ts,ts)>=?2
                 AND json_extract(payload,'$.status')='progress' AND json_extract(payload,'$.id')=?3",
                rusqlite::params![id, started, call], |row| row.get(0),
            ).ok().flatten();
            return Some(json!({"name":name,"summary":summary,"started_at_ms":started,
                "elapsed_secs": now.saturating_sub(started) / 1000, "call_id":call,
                "last_progress_ms":progress.unwrap_or(started)}));
        }
        None
    }

    fn last_event_ts(db: &Connection) -> rusqlite::Result<u64> {
        db.query_row(
            "SELECT MAX(COALESCE((SELECT MAX(ts) FROM runtime_events),0),
                        COALESCE((SELECT ts FROM runtime_dsh_replay_clock WHERE singleton=1),0))",
            [], |row| row.get(0),
        )
    }

    fn dsh_log_seq(key: &str) -> Option<u64> {
        let digits = key.strip_prefix("log:")?.split(':').next()?;
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        digits.parse().ok()
    }

    /// Commit a DSH projection in source order. Full replays preserve the
    /// matching prefix from the beginning; tail replays preserve every older
    /// row before `tail_start` and replace only the overlapping tail.
    fn finish_dsh_replay(
        db: &Connection,
        id: u64,
        last_ts: &mut Option<u64>,
        emitted: &mut Vec<EventEnvelope>,
        tail_start: Option<u64>,
        cold: bool,
        explicit_cold: bool,
    ) -> Result<()> {
        let mut old_stmt = db.prepare(
            "SELECT cursor,event_key,kind,payload,COALESCE(history_ts,ts),origin FROM runtime_events
             WHERE session_id=?1 AND event_key GLOB 'log:*' ORDER BY COALESCE(history_ts,ts),cursor",
        )?;
        let old = old_stmt.query_map([id], |row| {
            Ok((row.get::<_, u64>(0)?, row.get::<_, String>(1)?,
                row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, u64>(4)?, row.get::<_, String>(5)?))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut replay_stmt = db.prepare(
            "SELECT event_key,kind,payload FROM runtime_dsh_replay
             WHERE session_id=?1 ORDER BY rowid",
        )?;
        let replay = replay_stmt.query_map([id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        if let Some(start) = tail_start {
            for (key, _, _) in &replay {
                if Self::dsh_log_seq(key).context("invalid DSH replay event key")? < start {
                    bail!("DSH tail replay starts before its window");
                }
            }
        }

        let mut ts = match *last_ts {
            Some(ts) => ts,
            None => Self::last_event_ts(db)?,
        };
        let old_by_key: HashMap<_, _> = old.iter()
            .map(|row| (row.1.as_str(), row))
            .collect();
        let desired: Vec<_> = old.iter()
            .filter(|(_, key, _, _, _, _)| tail_start.is_some_and(|start| {
                Self::dsh_log_seq(key).is_some_and(|seq| seq < start)
            }))
            .map(|(_, key, kind, payload, _, _)| (key.as_str(), kind, payload))
            .chain(replay.iter().map(|(key, kind, payload)| (key.as_str(), kind, payload)))
            .collect();

        // Delivery timestamps are immutable. A separate forward-only history
        // cursor keeps reordered logs pageable even with no gap between anchors.
        let anchor = desired.iter().rposition(|row| old_by_key.contains_key(row.0));
        let desired_keys: std::collections::HashSet<_> = desired.iter().map(|row| row.0).collect();
        for (cursor, key, ..) in &old {
            if !desired_keys.contains(key.as_str()) {
                db.execute("DELETE FROM runtime_events WHERE cursor=?1", [cursor])?;
            }
        }
        let now = crate::now_ms();
        let mut history = 0u64;
        for (index, (key, kind, payload)) in desired.into_iter().enumerate() {
            let prior = old_by_key.get(key);
            let backfill = prior.map_or_else(|| explicit_cold || anchor.map_or(cold, |last| index < last),
                |row| row.5 == "backfill");
            let changed = prior.is_some_and(|row| &row.2 != kind || &row.3 != payload);
            let event_ts = if let Some(row) = prior {
                row.4
            } else if backfill {
                now
            } else {
                now.max(ts + 1)
            };
            history = event_ts.max(history + 1);
            ts = ts.max(history);
            if let Some(row) = prior {
                if changed || row.4 != history {
                    db.execute("UPDATE runtime_events SET kind=?2,payload=?3,history_ts=?4 WHERE cursor=?1",
                        params![row.0, kind, payload, history])?;
                }
            } else {
                let origin = if backfill { "backfill" } else { "live" };
                db.execute("INSERT INTO runtime_events(session_id,event_key,kind,payload,ts,origin,history_ts)
                    VALUES(?1,?2,?3,?4,?5,?6,?7)",
                    params![id, key, kind, payload, event_ts, origin, history])?;
            }
            if !backfill && (changed || prior.is_none()) {
                let mut event = EventEnvelope::new(id, kind, serde_json::from_str(payload)?);
                event.ts = history;
                emitted.push(event);
            }
        }
        if !old.is_empty() || cold || explicit_cold {
            db.execute(
                "INSERT INTO runtime_dsh_replay_clock VALUES(1,?1)
                 ON CONFLICT(singleton) DO UPDATE SET ts=excluded.ts",
                [ts],
            )?;
        }
        *last_ts = Some(ts);
        db.execute("DELETE FROM runtime_dsh_replay WHERE session_id=?1", [id])?;
        Ok(())
    }

    pub fn publish(&self, ctx: &Ctx, input: Publication) -> Result<Value> {
        self.publish_with_titles(ctx, input, &mut Vec::new())
    }

    pub(crate) fn publish_with_titles(&self, ctx: &Ctx, input: Publication, gui: &mut Vec<(u64, String)>) -> Result<Value> {
        if !crate::messaging::model::valid_id(&input.runtime)
            || input.boot_id.is_empty()
            || input.boot_id.len() > 128
            || input.sessions.len() > 10000
        {
            bail!("invalid runtime publication")
        }
        // Resolve PA ownership before taking the runtime database lock.
        let pa_id = (input.runtime == "dsh" && input.sessions.iter().any(|s| {
            s.dto["queued_inputs"].as_array().is_some_and(|rows| !rows.is_empty())
                || s.events.iter().any(|e| e.kind == "message" && e.payload["role"] == "user")
        })).then(|| crate::messaging::pa_local::active_session_id(ctx))
            .flatten().and_then(|id| id.parse::<u64>().ok());
        let projector_checkpoint = if input.runtime == "dsh" {
            ctx.node_hub.lock().upgrade()
                .map(|hub| hub.runtime_projector_checkpoint())
                .transpose()?
                .flatten()
        } else {
            None
        };
        let mut emitted = vec![];
        let mut mapped = vec![];
        let mut updates = Vec::new();
        let mut identities = Vec::new();
        {
            let mut guard = self.db.lock();
            let db = guard.as_mut().context("runtime store unavailable")?;
            let tx = db.transaction()?;
            let previous: Option<(String, u64)> = tx
                .query_row(
                    "SELECT boot,seen FROM runtime_hosts WHERE runtime=?1",
                    [&input.runtime],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let now = crate::now_ms();
            let mut unconfirmed = 0usize;
            let flush = previous.as_ref().is_none_or(|(boot, seen)| {
                boot != &input.boot_id || *seen == 0 || now.saturating_sub(*seen) >= HOST_FLUSH_MS
            });
            if let Some((boot, seen)) = previous {
                if boot != input.boot_id {
                    let age = now.saturating_sub(self.effective_seen(&input.runtime, seen));
                    if age < 15000 {
                        tracing::debug!(runtime = %input.runtime, owner_age_ms = age, retry_after_ms = 15000 - age, "runtime publication rejected while the owner lease is live");
                        bail!("Another Host already owns this runtime; stop it before reconnecting")
                    }
                    tx.execute("UPDATE runtime_commands SET status='done',result=?2 WHERE runtime=?1 AND status='queued'",params![input.runtime,json!({"error":"Runtime disconnected before dispatch; operation was not replayed"}).to_string()])?;
                    // A command the previous Host had taken never gets its receipt. Its outcome is unknown - the operation may have run - so it is settled as unconfirmed instead of being left claimed for good.
                    unconfirmed = tx.execute("UPDATE runtime_commands SET status='done',result=?2 WHERE runtime=?1 AND status='claimed'",params![input.runtime,json!({"error":CLAIMED_UNCONFIRMED}).to_string()])?;
                }
            }
            if flush {
                tx.execute("INSERT INTO runtime_hosts VALUES(?1,?2,?3) ON CONFLICT(runtime) DO UPDATE SET boot=excluded.boot,seen=excluded.seen",params![input.runtime,input.boot_id,now])?;
            }
            let mut last_event_ts = projector_checkpoint
                .map(|checkpoint| Self::last_event_ts(&tx).map(|ts| ts.max(checkpoint)))
                .transpose()?;
            for session in input.sessions {
                if !crate::messaging::model::valid_id(&session.session_id)
                    || session.aliases.len() > 16
                    || session.aliases.iter().any(|alias| !crate::messaging::model::valid_id(alias))
                    || !session.dto.is_object()
                    || session.events.len() > 10000
                {
                    bail!("invalid session projection")
                }
                // Prefer the canonical key, then adopt one previous identity.
                // Re-keying keeps the public id and its event history stable
                // when a runtime restarts or a CLI thread becomes known.
                let mut candidates = vec![session.session_id.clone()];
                for alias in &session.aliases {
                    if !candidates.contains(alias) {
                        candidates.push(alias.clone());
                    }
                }
                let mut prior: Option<(u64, String, String)> = None;
                for candidate in &candidates {
                    prior = tx
                        .query_row(
                            "SELECT id,native_id,dto FROM runtime_sessions WHERE runtime=?1 AND native_id=?2",
                            params![input.runtime, candidate],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()?;
                    if prior.is_some() {
                        break;
                    }
                }
                let id = match &prior {
                    Some((id, native_id, _)) => {
                        if *native_id != session.session_id {
                            tx.execute("UPDATE runtime_sessions SET native_id=?2 WHERE id=?1",params![id,session.session_id])?;
                        }
                        *id
                    }
                    None => {
                        tx.execute("INSERT INTO runtime_sessions(runtime,native_id,dto) VALUES(?1,?2,'{}')",params![input.runtime,session.session_id])?;
                        tx.last_insert_rowid() as u64
                    }
                };
                let mut dto = session.dto;
                if pa_id == Some(id) {
                    if let Some(rows) = dto["queued_inputs"].as_array_mut() {
                        for row in rows {
                            crate::messaging::pa_local::system_input::annotate(row);
                        }
                    }
                }
                let replay = dto.as_object_mut().and_then(|dto| dto.remove("dsh_history_replay"));
                let replay = replay.as_ref().filter(|_| input.runtime == "dsh");
                let mut replay_pending = false;
                let mut replay_window: Option<u64> = None;
                if let Some(replay) = replay {
                    let replay_id = replay["id"].as_str().filter(|id| uuid::Uuid::parse_str(id).is_ok())
                        .context("invalid DSH replay id")?;
                    let requested_window = replay.get("tail_start")
                        .map(|value| value.as_u64().context("invalid DSH replay tail_start"))
                        .transpose()?;
                    let prior_session_dto = prior.as_ref().map(|(_, _, dto)| dto.as_str());
                    let prior: Option<(String, bool)> = tx.query_row(
                        "SELECT replay_id,finished FROM runtime_dsh_replay_state WHERE session_id=?1",
                        [id], |row| Ok((row.get(0)?, row.get(1)?)),
                    ).optional()?;
                    let had_replay = prior.is_some();
                    match prior {
                        Some((prior_id, finished)) if prior_id == replay_id => {
                            replay_pending = !finished;
                            replay_window = tx.query_row(
                                "SELECT tail_start FROM runtime_dsh_replay_window WHERE session_id=?1",
                                [id], |row| row.get(0),
                            ).optional()?;
                            if let (Some(stored), Some(requested)) = (replay_window, requested_window) {
                                if stored != requested {
                                    bail!("DSH replay tail_start changed");
                                }
                            } else if replay_window.is_none() && requested_window.is_some() {
                                bail!("DSH replay tail_start changed");
                            }
                        }
                        _ if replay["start"] == true => {
                            tx.execute("DELETE FROM runtime_dsh_replay WHERE session_id=?1", [id])?;
                            tx.execute(
                                "INSERT INTO runtime_dsh_replay_state VALUES(?1,?2,0)
                                 ON CONFLICT(session_id) DO UPDATE SET replay_id=excluded.replay_id,finished=0",
                                params![id, replay_id],
                            )?;
                            tx.execute("DELETE FROM runtime_dsh_cold_replay WHERE session_id=?1", [id])?;
                            let prior_activity = prior_session_dto
                                .and_then(|dto| serde_json::from_str::<Value>(dto).ok())
                                .is_some_and(|dto| dto["dsh_activity"]["last_active_at"].as_u64().unwrap_or(0) > 0
                                    || dto["cold_cursor"].as_u64().is_some());
                            if replay["cold"] == true || (replay.get("cold").is_none()
                                && (prior_activity || had_replay || requested_window.is_some()))
                            {
                                tx.execute("INSERT INTO runtime_dsh_cold_replay VALUES(?1)", [id])?;
                            }
                            if let Some(start) = requested_window {
                                tx.execute(
                                    "INSERT INTO runtime_dsh_replay_window(session_id,tail_start) VALUES(?1,?2)
                                     ON CONFLICT(session_id) DO UPDATE SET tail_start=excluded.tail_start",
                                    params![id, start],
                                )?;
                            } else {
                                tx.execute("DELETE FROM runtime_dsh_replay_window WHERE session_id=?1", [id])?;
                            }
                            replay_window = requested_window;
                            replay_pending = true;
                        }
                        _ => bail!("DSH history replay did not start"),
                    }
                }
                dto["id"] = json!(id);
                dto["runtime"] = json!(input.runtime);
                dto["runtime_session_id"] = json!(session.session_id);
                dto["transport_kind"] = json!("runtime");
                let missing_title = !dto["title"].as_str().is_some_and(usable_session_title);
                let previous = if missing_title || dto["status"] == "exited" {
                    prior.as_ref().and_then(|(_, _, raw)| serde_json::from_str::<Value>(raw).ok())
                } else {
                    None
                };
                if missing_title {
                    // A cold directory miss is not a rename. Never certify a
                    // placeholder as a complete history, even on older Hosts.
                    if input.runtime == "dsh" {
                        if let Some(fields) = dto.as_object_mut() {
                            fields.remove("cold_stamp");
                        }
                    }
                    if let Some(title) = previous
                        .as_ref()
                        .filter(|prev| {
                            match (prev["session_uuid"].as_str(), dto["session_uuid"].as_str()) {
                                (Some(old), Some(current)) if !old.is_empty() && !current.is_empty() => {
                                    old == current
                                }
                                _ => true,
                            }
                        })
                        .and_then(|prev| prev["title"].as_str())
                        .filter(|title| usable_session_title(title))
                    {
                        dto["title"] = json!(title);
                    }
                }
                if dto["status"] == "exited" {
                    let prev_exited = previous.as_ref().and_then(|prev| prev["exited_at"].as_u64());
                    dto["exited_at"] = json!(prev_exited.unwrap_or_else(crate::now_ms));
                } else if let Some(obj) = dto.as_object_mut() {
                    obj.remove("exited_at");
                }
                let backfill = replay_pending && replay.is_some_and(|r| r["finish"] != true)
                    && tx.query_row("SELECT EXISTS(SELECT 1 FROM runtime_dsh_cold_replay WHERE session_id=?1)",
                        [id], |row| row.get::<_, bool>(0))?;
                dto["liveness"] = json!(SessionLiveness::classify(&dto, backfill));
                let encoded = serde_json::to_string(&dto)?;
                if input.runtime == "gui" {
                    gui.push((id, dto["title"].as_str().unwrap_or("Kode session").to_owned()));
                }
                let image_node = dto["node_id"].as_str().map(str::to_owned);
                if prior.as_ref().map(|(_, _, s)| s) != Some(&encoded) {
                    tx.execute(
                        "UPDATE runtime_sessions SET dto=?2 WHERE id=?1",
                        params![id, encoded],
                    )?;
                    let mut aliases = candidates;
                    aliases.extend(prior.as_ref().map(|(_, old, _)| old.clone()));
                    aliases.push(format!("kode:runtime:gui:{id}"));
                    aliases.push(id.to_string());
                    identities.push((id, session.session_id.clone(), aliases));
                    updates.push(emitted.len());
                    emitted.push(EventEnvelope::new(
                        id,
                        if prior.is_some() {
                            "session.updated"
                        } else {
                            "session.created"
                        },
                        dto,
                    ));
                }
                for mut event in session.events {
                    if pa_id == Some(id) && event.kind == "message" && event.payload["role"] == "user" {
                        crate::messaging::pa_local::system_input::annotate(&mut event.payload);
                    }
                    if event.key.len() > 256
                        || event.key.is_empty()
                        || !EVENT_KINDS.contains(&event.kind.as_str())
                    {
                        bail!("invalid runtime event")
                    }
                    if let (Some(node), Some(images)) = (&image_node, event.payload["images"].as_array()) {
                        for image in images {
                            if let Some(image_id) = image["id"].as_str().filter(|id| crate::session_images::valid_id(id)) {
                                tx.execute(
                                    "INSERT OR REPLACE INTO runtime_image_sources(image_id,session_id,node_id) VALUES(?1,?2,?3)",
                                    params![image_id, id, node],
                                )?;
                            }
                        }
                    }
                    // Runtimes publish plain chat; clients read the same
                    // relay/report annotations as on transcript sessions.
                    let mut env = EventEnvelope::new(id, event.kind, event.payload);
                    crate::session_relay::annotate(&mut env);
                    crate::session_subagents::annotate_report(&mut env);
                    let streaming = env.r#type == "message" && env.payload.get("streaming").and_then(Value::as_bool) == Some(true);
                    let mut stored = serde_json::to_string(&env.payload)?;
                    if stored.len() > RUNTIME_OUTPUT_LIMIT && (env.r#type == "tool_use"
                        || ["input", "output", "content", "tool_use", "arguments"].iter().any(|k| env.payload.get(*k).is_some())) {
                        let mut bounded = env.payload.clone();
                        bounded_runtime_payload(&mut bounded, env.r#type == "tool_use");
                        stored = serde_json::to_string(&bounded)?;
                        // A tool may split a large payload across many small keys.
                        if env.r#type == "tool_use" && stored.len() > 2 * RUNTIME_OUTPUT_LIMIT {
                            let mut summary = json!({"output": stored});
                            bounded_runtime_payload(&mut summary, false);
                            for key in ["id", "name", "tool_use_id", "status"] {
                                if let Some(value) = bounded.get(key).filter(|v| v.to_string().len() <= 1024) {
                                    summary[key] = value.clone();
                                }
                            }
                            stored = serde_json::to_string(&summary)?;
                        }
                    }
                    if replay.is_some() && !streaming && event.key.starts_with("log:") {
                        if replay_pending {
                            tx.execute(
                                "INSERT INTO runtime_dsh_replay(session_id,event_key,kind,payload) VALUES(?1,?2,?3,?4)
                                 ON CONFLICT(session_id,event_key) DO UPDATE SET kind=excluded.kind,payload=excluded.payload",
                                params![id, event.key, env.r#type, stored],
                            )?;
                        }
                        continue;
                    }
                    let last = match last_event_ts {
                        Some(ts) => ts,
                        None => Self::last_event_ts(&tx)?,
                    };
                    let timestamp = crate::now_ms().max(last + 1);
                    // A streaming fragment is live-only: replaying it later
                    // duplicates a message that already has a final event.
                    let changed = if streaming { 0 } else {
                        tx.execute("INSERT OR IGNORE INTO runtime_events(session_id,event_key,kind,payload,ts) VALUES(?1,?2,?3,?4,?5)",params![id,event.key,env.r#type,stored,timestamp])?
                    };
                    if streaming || changed > 0 {
                        last_event_ts = Some(timestamp);
                        env.ts = timestamp;
                        emitted.push(env);
                    }
                }
                if replay_pending && replay.is_some_and(|replay| replay["finish"] == true) {
                    let cold: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM runtime_dsh_cold_replay WHERE session_id=?1)",
                        [id], |row| row.get(0),
                    )?;
                    Self::finish_dsh_replay(&tx, id, &mut last_event_ts, &mut emitted, replay_window,
                        cold, replay.is_some_and(|r| r["cold"] == true))?;
                    tx.execute("UPDATE runtime_dsh_replay_state SET finished=1 WHERE session_id=?1", [id])?;
                }
                mapped.push(json!({"session_id":session.session_id,"id":id}));
            }
            tx.commit()?;
            if unconfirmed > 0 {
                self.settled.notify_waiters();
            }
            self.host_seen.lock().insert(input.runtime, now);
            self.patch_sessions(&emitted, &updates);
        }
        if !identities.is_empty() {
            let hub = ctx.node_hub.lock().upgrade();
            if let Some(hub) = hub {
                if let Err(error) = crate::messaging::session_tree::publish_child_identities(&hub, &identities) {
                    tracing::warn!(%error, "could not publish child session identities");
                }
            }
        }
        for event in emitted {
            ctx.bus.emit(event);
        }
        Ok(json!({"sessions":mapped}))
    }

    pub async fn request(
        &self,
        runtime: &str,
        session: Option<&str>,
        kind: &str,
        payload: Value,
        request_id: &str,
    ) -> Result<Value> {
        if !crate::messaging::model::valid_id(request_id) || kind.len() > 80 {
            bail!("Invalid runtime request identity or operation")
        }
        // Do filesystem I/O outside the DB lock. Existing receipts still win
        // if the workspace was removed after the original command succeeded.
        let launch = validate_launch_paths(kind, &payload);
        let mut body = json!({"runtime":runtime,"id":request_id,"session_id":session,"kind":kind,"payload":payload});
        let fingerprint = serde_json::to_string(&body)?;
        let dsh_creation = runtime == "dsh" && kind == "create_session";
        let timeout = if dsh_creation { Duration::from_secs(60) } else { REQUEST_TIMEOUT };
        let deadline = tokio::time::Instant::now() + timeout;
        body["expires_at"] = json!(crate::now_ms() + timeout.as_millis() as u64);
        let recover_creation = dsh_creation && (request_id.starts_with("dispatch-runtime-")
            || request_id.starts_with("handoff:") && request_id.ends_with(":create"));
        {
            let guard = self.db.lock();
            let db = guard.as_ref().context("runtime unavailable")?;
            let prior: Option<(String, String, Option<String>, String)> = db
                .query_row(
                    "SELECT fingerprint,status,result,boot FROM runtime_commands WHERE id=?1",
                    [request_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            if let Some((prior, status, result, prior_boot)) = prior {
                if prior != fingerprint {
                    bail!("request identity conflicts with another operation")
                };
                if recover_creation && status == "claimed" && request_id.starts_with("dispatch-runtime-") {
                    if let Some(recovered) = recover_dsh_creation(db, request_id, &payload, &json!({}))? {
                        return Ok(recovered);
                    }
                }
                if status == "done" {
                    let raw = result.as_deref().context("missing runtime result")?;
                    let receipt: Value = serde_json::from_str(raw)?;
                    if dsh_creation && (receipt["error"].is_string() || incomplete_creation(&receipt["value"])) {
                        if recover_creation {
                            if let Some(recovered) = recover_dsh_creation(db, request_id, &payload, &receipt)? {
                                return Ok(recovered);
                            }
                        }
                        // Creation submits no task and dsh derives its session ID from
                        // this request ID. Without a published reservation, only a new
                        // Host boot may finish the incomplete creation.
                        let (boot, seen): (String, u64) = db.query_row("SELECT boot,seen FROM runtime_hosts WHERE runtime=?1", [runtime], |r| Ok((r.get(0)?, r.get(1)?)))?;
                        if boot == prior_boot || crate::now_ms().saturating_sub(self.effective_seen(runtime, seen)) > 15000 {
                            return decode_result(receipt, dsh_creation);
                        }
                        launch?;
                        check_capacity(db, runtime, &boot)?;
                        db.execute("UPDATE runtime_commands SET boot=?2,body=?3,status='queued',result=NULL WHERE id=?1", params![request_id, boot, serde_json::to_string(&body)?])?;
                    } else {
                        return decode_result(receipt, dsh_creation);
                    }
                }
            } else {
                launch?;
                let host: Option<(String, u64)> = db
                    .query_row(
                        "SELECT boot,seen FROM runtime_hosts WHERE runtime=?1",
                        [runtime],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let (boot, seen) = host.context("runtime is not connected")?;
                if crate::now_ms().saturating_sub(self.effective_seen(runtime, seen)) > 15000 {
                    bail!("runtime is offline")
                }
                check_capacity(db, runtime, &boot)?;
                db.execute(
                    "INSERT INTO runtime_commands VALUES(?1,?2,?3,?4,?5,'queued',NULL)",
                    params![
                        request_id,
                        runtime,
                        boot,
                        fingerprint,
                        serde_json::to_string(&body)?
                    ],
                )?;
            }
        }
        self.queued.notify_waiters();
        loop {
            // Register before reading so a receipt between the read and the
            // wait still wakes us.
            let settled = self.settled.notified();
            tokio::pin!(settled);
            settled.as_mut().enable();
            {
                let guard = self.db.lock();
                let db = guard.as_ref().context("runtime unavailable")?;
                let result: Option<String> = db.query_row(
                    "SELECT result FROM runtime_commands WHERE id=?1",
                    [request_id],
                    |r| r.get(0),
                )?;
                if result.is_none() && recover_creation && request_id.starts_with("dispatch-runtime-") {
                    if let Some(recovered) = recover_dsh_creation(db, request_id, &payload, &json!({}))? {
                        return Ok(recovered);
                    }
                }
                if let Some(result) = result {
                    let receipt = serde_json::from_str(&result)?;
                    if recover_creation {
                        if let Some(recovered) = recover_dsh_creation(db, request_id, &payload, &receipt)? {
                            return Ok(recovered);
                        }
                    }
                    return decode_result(receipt, dsh_creation);
                }
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                bail!("runtime operation outcome unconfirmed; do not replay with a new request id")
            }
            // Receipts written by another process sharing this database never
            // notify; the bounded wait still observes them.
            let _ = tokio::time::timeout((deadline - now).min(Duration::from_secs(1)), settled).await;
        }
    }

    /// Fence a queued delegated create before rolling back its working directory.
    /// Once claimed, an error receipt cannot prove that no DSH session was written.
    pub(crate) fn cancel_unclaimed_dsh_create(&self, id: &str) -> Result<bool> {
        let guard = self.db.lock();
        let db = guard.as_ref().context("runtime unavailable")?;
        let cancelled = db.execute(
            "UPDATE runtime_commands SET status='done',result=?2
             WHERE id=?1 AND runtime='dsh' AND status='queued'",
            params![id, json!({"error":"Delegated startup cancelled before dispatch"}).to_string()],
        )?;
        Ok(cancelled > 0 || !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_commands WHERE id=?1)",
            [id], |row| row.get::<_, bool>(0),
        )?)
    }

    /// The routing id of a runtime's own session id (a dsh session id).
    pub fn find(&self, runtime: &str, native: &str) -> Option<u64> {
        let guard = self.db.lock();
        guard.as_ref()?.query_row("SELECT id FROM runtime_sessions WHERE runtime=?1 AND native_id=?2", [runtime, native], |r| r.get(0)).optional().ok().flatten()
    }

    /// Whether a recovered target has activity unrelated to its first input.
    pub(crate) fn recovered_handoff_in_use(&self, id: u64, input_id: &str) -> Result<bool> {
        let guard = self.db.lock();
        let db = guard.as_ref().context("runtime unavailable")?;
        // An already queued handoff resumes through its original input receipt.
        // Other activity belongs to the person who opened the recovered target.
        Ok(db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM runtime_commands WHERE id=?2)
                AND (EXISTS(SELECT 1 FROM runtime_sessions WHERE id=?1 AND json_extract(dto, '$.status')='busy')
                  OR EXISTS(SELECT 1 FROM runtime_events WHERE session_id=?1 AND kind IN ('message','tool_use')))",
            params![id, input_id],
            |row| row.get(0),
        )?)
    }

    /// Resolve a session across TUI (`gui`) and `dsh` by native id, CLI
    /// `session_uuid`, `native_thread_id`, `kode:runtime:gui:<id>`, or known
    /// aliases, preferring a currently live (non-exited, owner_alive) session.
    pub fn resolve_live(&self, preferred_runtime: &str, session_id: &str, aliases: &[String]) -> Option<u64> {
        let mut keys: std::collections::HashSet<&str> = std::collections::HashSet::new();
        if !session_id.is_empty() {
            keys.insert(session_id);
        }
        for alias in aliases {
            if !alias.is_empty() {
                keys.insert(alias.as_str());
            }
        }
        if keys.is_empty() {
            return None;
        }
        let snaps = self.snapshots();
        let matches = |snap: &Value| -> bool {
            let Some(local_id) = snap["local_id"].as_u64() else {
                return false;
            };
            let gui_key = format!("kode:runtime:gui:{local_id}");
            if keys.contains(gui_key.as_str()) {
                return true;
            }
            let dto = &snap["dto"];
            for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                if dto[field].as_str().is_some_and(|v| keys.contains(v)) {
                    return true;
                }
            }
            false
        };
        let is_live = |snap: &Value| -> bool {
            let dto = &snap["dto"];
            dto["status"] != "exited"
                && dto["runtime_online"] == true
                && (dto["native_process_id"].is_null() || dto["owner_alive"] == true)
        };
        // 1. Live session in preferred runtime.
        if let Some(id) = snaps
            .iter()
            .filter(|s| is_live(s) && s["dto"]["runtime"].as_str() == Some(preferred_runtime) && matches(s))
            .filter_map(|s| s["local_id"].as_u64())
            .last()
        {
            return Some(id);
        }
        // 2. Live session in any attached runtime (seamless TUI <-> DSH handoff).
        if let Some(id) = snaps
            .iter()
            .filter(|s| is_live(s) && matches(s))
            .filter_map(|s| s["local_id"].as_u64())
            .last()
        {
            return Some(id);
        }
        None
    }

    /// Resolve a live session first, falling back to any historical published row.
    pub fn resolve_any(&self, runtime: &str, session_id: &str, aliases: &[String]) -> Option<u64> {
        if let Some(id) = self.resolve_live(runtime, session_id, aliases) {
            return Some(id);
        }
        if let Some(id) = session_id
            .strip_prefix("kode:runtime:gui:")
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|id| self.contains(*id))
        {
            return Some(id);
        }
        if let Some(id) = self.find(runtime, session_id) {
            return Some(id);
        }
        let snaps = self.snapshots();
        snaps
            .iter()
            .filter(|s| {
                let dto = &s["dto"];
                ["runtime_session_id", "session_uuid", "native_thread_id"]
                    .iter()
                    .any(|f| dto[*f].as_str().is_some_and(|v| v == session_id || aliases.iter().any(|a| a == v)))
            })
            .filter_map(|s| s["local_id"].as_u64())
            .last()
    }

    pub fn is_open(&self) -> bool {
        self.db.lock().is_some()
    }

    pub fn add_admin_token(&self, token: String) {
        if token.trim().is_empty() {
            return;
        }
        let mut guard = self.extra_admin_tokens.write();
        if !guard.iter().any(|existing| existing == &token) {
            guard.push(token);
        }
    }

    pub fn matches_extra_admin_token(&self, candidate: &str) -> bool {
        self.extra_admin_tokens
            .read()
            .iter()
            .any(|token| crate::constant_eq(candidate, token))
    }

    pub fn opened_memory(&self) -> Option<Arc<crate::MemoryHandle>> {
        self.lazy_memory.lock().clone()
    }

    pub fn memory_or_open(&self) -> Option<Arc<crate::MemoryHandle>> {
        let mut guard = self.lazy_memory.lock();
        if guard.is_none() {
            *guard = crate::MemoryHandle::open();
        }
        guard.clone()
    }

    /// Expand a session identifier through `dsh-session-index` and published
    /// runtime snapshots (`session_uuid`, `native_thread_id`, `runtime_session_id`,
    /// `kode:runtime:gui:<id>`).
    pub fn expand_aliases(&self, seed: &str, extra: &[String]) -> Vec<String> {
        let snapshots = self.snapshots();
        let index = self
            .workbench_store
            .lock()
            .upgrade()
            .and_then(|store| store.document("dsh-session-index").ok())
            .map(|doc| doc["value"].clone())
            .unwrap_or_default();
        let graph = crate::messaging::bot_prompt::build_session_aliases(&index, &snapshots);
        let mut merged = crate::messaging::bot_prompt::expand_session_key(seed, &graph);
        for item in extra {
            for expanded in crate::messaging::bot_prompt::expand_session_key(item, &graph) {
                if !merged.contains(&expanded) {
                    merged.push(expanded);
                }
            }
        }
        merged
    }

    fn is_live_dto(dto: &Value) -> bool {
        dto["status"] != "exited"
            && dto["runtime_online"] == true
            && (dto["native_process_id"].is_null() || dto["owner_alive"] == true)
    }

    /// Resolve a runtime session `id` to its currently live owner (`id` itself
    /// or its migrated `tui <-> dsh` successor), waiting briefly when a mode
    /// switch is actively in flight.
    pub async fn resolve_command_target(
        &self,
        id: u64,
        kind: &str,
    ) -> std::result::Result<u64, ResolveTargetError> {
        let Some(dto) = self.snapshot(id) else {
            return Err(ResolveTargetError::NotFound(format!("session {id}")));
        };
        if Self::is_live_dto(&dto) {
            return Ok(id);
        }

        let mut seeds = vec![format!("kode:runtime:gui:{id}")];
        for field in ["session_uuid", "native_thread_id", "runtime_session_id"] {
            if let Some(val) = dto[field].as_str().filter(|s| !s.is_empty()) {
                seeds.push(val.to_owned());
            }
        }
        let primary = dto["session_uuid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| dto["native_thread_id"].as_str().filter(|s| !s.is_empty()))
            .or_else(|| dto["runtime_session_id"].as_str().filter(|s| !s.is_empty()))
            .unwrap_or_default();
        let preferred = match dto["runtime"].as_str() {
            Some("gui") => "dsh",
            Some("dsh") => "gui",
            _ => "",
        };
        let aliases = self.expand_aliases(primary, &seeds);
        if let Some(live_id) = self.resolve_live(preferred, primary, &aliases) {
            return Ok(live_id);
        }

        let has_native_thread = dto["session_uuid"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
            || dto["native_thread_id"]
                .as_str()
                .is_some_and(|s| !s.is_empty());

        // Blank DSH sessions created via `create_session` reserve their routing
        // id with `status = "exited"` until the first prompt revives them. They
        // still carry the runtime's own `session_uuid` / `native_thread_id`,
        // but have no published transcript yet: there is no successor runtime
        // to wait for, and the first `input` is exactly what revives them.
        // A real TUI <-> DSH mode switch leaves published events behind, so it
        // stays on the migration path below.
        if dto["runtime"] == "dsh"
            && dto["runtime_online"] == true
            && self.history(id, 0, 1).unwrap_or_default().is_empty()
        {
            return Ok(id);
        }

        let recently_exited = dto["exited_at"]
            .as_u64()
            .is_some_and(|ts| crate::now_ms().saturating_sub(ts) <= 15_000);
        let peer_runtime_online = !preferred.is_empty() && self.available(preferred);

        if kind != "delete" && has_native_thread && recently_exited && peer_runtime_online {
            for _ in 0..25 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let aliases = self.expand_aliases(primary, &seeds);
                if let Some(live_id) = self.resolve_live(preferred, primary, &aliases) {
                    return Ok(live_id);
                }
            }
            return Err(ResolveTargetError::Migrating(
                "session is migrating between runtimes; retry shortly".into(),
            ));
        }

        if dto["status"] != "exited"
            || (dto["runtime"] == "dsh" && dto["runtime_online"] == true)
        {
            return Ok(id);
        }

        Err(ResolveTargetError::Exited(format!(
            "session {id} is no longer running"
        )))
    }

    pub async fn command(
        &self,
        id: u64,
        kind: &str,
        payload: Value,
        request_id: &str,
    ) -> Result<Value> {
        let target_id = match self.resolve_command_target(id, kind).await {
            Ok(target) => target,
            Err(ResolveTargetError::Exited(_)) if kind == "delete" => {
                return Ok(json!({ "accepted": true, "already_exited": true }));
            }
            Err(err) => bail!("{err}"),
        };
        self.command_direct(target_id, kind, payload, request_id).await
    }

    /// Dispatch to a session whose published identity is already authoritative
    /// (for example the `create_session` receipt a handoff or a mobile creation
    /// just received). Unlike `command`, this does not follow a `tui <-> dsh`
    /// migration: a freshly reserved blank session has no successor to wait
    /// for, and its first `input` is what revives it.
    pub async fn command_direct(
        &self,
        id: u64,
        kind: &str,
        payload: Value,
        request_id: &str,
    ) -> Result<Value> {
        let (runtime, native) = {
            let guard = self.db.lock();
            let db = guard.as_ref().context("runtime unavailable")?;
            db.query_row(
                "SELECT runtime,native_id FROM runtime_sessions WHERE id=?1",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )?
        };
        self.request(&runtime, Some(&native), kind, payload, request_id)
            .await
    }

    pub fn release(&self, runtime: &str, boot: &str) -> Result<()> {
        let guard = self.db.lock();
        let db = guard.as_ref().context("Runtime unavailable")?;
        let released = db.execute(
            "UPDATE runtime_hosts SET seen=0 WHERE runtime=?1 AND boot=?2",
            params![runtime, boot],
        )?;
        if released != 0 { self.host_seen.lock().remove(runtime); }
        Ok(())
    }

    pub fn claim(&self, runtime: &str, boot: &str) -> Result<Value> {
        let mut guard = self.db.lock();
        let db = guard.as_mut().context("runtime unavailable")?;
        let tx = db.transaction()?;
        let now = crate::now_ms();
        let persisted: Option<u64> = tx.query_row(
            "SELECT seen FROM runtime_hosts WHERE runtime=?1 AND boot=?2",
            params![runtime, boot], |row| row.get(0),
        ).optional()?;
        let Some(persisted) = persisted else {
            tracing::debug!(%runtime, "runtime claim rejected because the caller no longer owns the lease");
            bail!("runtime ownership changed; publish before claiming")
        };
        if persisted == 0 || now.saturating_sub(persisted) >= HOST_FLUSH_MS {
            tx.execute("UPDATE runtime_hosts SET seen=?2 WHERE runtime=?1", params![runtime, now])?;
        }
        // Expired rows must not consume a batch and leave live commands
        // sleeping for another entire long poll.
        let expired = expire_queued(&tx, runtime, boot)?;
        let bodies: Vec<String> = {
            let mut stmt=tx.prepare("SELECT body FROM runtime_commands WHERE runtime=?1 AND boot=?2 AND status='queued' ORDER BY rowid LIMIT ?3")?;
            let rows = stmt.query_map(params![runtime, boot, CLAIM_BATCH], |r| r.get(0))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let commands: Vec<Value> = bodies
            .iter()
            .map(|b| serde_json::from_str(b))
            .collect::<std::result::Result<_, _>>()?;
        for command in &commands {
            tx.execute(
                "UPDATE runtime_commands SET status='claimed' WHERE id=?1",
                [command["id"].as_str().unwrap_or_default()],
            )?;
        }
        tx.commit()?;
        self.host_seen.lock().insert(runtime.into(), now);
        if expired > 0 {
            self.settled.notify_waiters();
        }
        Ok(json!({"commands":commands}))
    }

    pub fn settle(&self, runtime: &str, boot: &str, id: &str, result: Value) -> Result<()> {
        let guard = self.db.lock();
        let db = guard.as_ref().context("runtime unavailable")?;
        let prior:Option<String>=db.query_row("SELECT result FROM runtime_commands WHERE id=?1 AND runtime=?2 AND boot=?3 AND status IN ('claimed','done')",params![id,runtime,boot],|r|r.get(0)).optional()?.flatten();
        let encoded = serde_json::to_string(&result)?;
        if let Some(prior) = prior {
            if prior != encoded {
                bail!("runtime receipt conflicts with settled result")
            };
            return Ok(());
        }
        if db.execute("UPDATE runtime_commands SET status='done',result=?4 WHERE id=?1 AND runtime=?2 AND boot=?3 AND status='claimed'",params![id,runtime,boot,encoded])?!=1 {bail!("unknown or unclaimed runtime command")};
        self.settled.notify_waiters();
        Ok(())
    }

    /// `claim`, held open up to `wait` until a command is queued. Hosts use
    /// this instead of polling; an empty wait behaves exactly like `claim`.
    pub async fn claim_wait(&self, runtime: &str, boot: &str, wait: Duration) -> Result<Value> {
        let deadline = tokio::time::Instant::now() + wait.min(MAX_CLAIM_WAIT);
        loop {
            let queued = self.queued.notified();
            tokio::pin!(queued);
            queued.as_mut().enable();
            let batch = self.claim(runtime, boot)?;
            let now = tokio::time::Instant::now();
            if batch["commands"].as_array().is_some_and(|c| !c.is_empty()) || now >= deadline {
                return Ok(batch);
            }
            let _ = tokio::time::timeout(deadline - now, queued).await;
        }
    }
}
fn incomplete_creation(value: &Value) -> bool {
    value["id"].as_u64().is_none_or(|id| id == 0)
        || value["runtime_session_id"].as_str().is_none_or(str::is_empty)
}

fn recover_dsh_creation(
    db: &Connection,
    request_id: &str,
    payload: &Value,
    receipt: &Value,
) -> Result<Option<Value>> {
    let value = &receipt["value"];
    if let Some(error) = receipt["error"].as_str() {
        // Older Hosts could settle with a 413 from a full publish after the
        // target was configured and flushed, and a Host that restarted after
        // publishing the target settles as unconfirmed. Earlier creation
        // errors still fail.
        if error != "Kode backend returned invalid JSON (HTTP 413, /api/v1/messaging/runtime/publish)"
            && error != "Backend did not allocate the created session routing identity"
            && error != "Partial session already has activity; inspect it before retrying creation"
            && error != CLAIMED_UNCONFIRMED
        {
            return Ok(None);
        }
    } else if !incomplete_creation(value) {
        return Ok(None);
    }
    let prefix = if payload["publish_empty_session"] == true { "mobile-open" } else { "mobile" };
    let native = format!("{prefix}-{:x}", Sha256::digest(request_id.as_bytes()));
    if value["runtime_session_id"].as_str().is_some_and(|id| !id.is_empty() && id != native) {
        return Ok(None);
    }
    let published: Option<(u64, String)> = db
        .query_row(
            "SELECT id,dto FROM runtime_sessions WHERE runtime='dsh' AND native_id=?1",
            [&native],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((id, dto)) = published else { return Ok(None) };
    let dto: Value = serde_json::from_str(&dto)?;
    if value["id"].as_u64().is_some_and(|prior| prior != 0 && prior != id) {
        return Ok(None);
    }
    if payload["cwd"].as_str().is_none_or(|cwd| dto["cwd"] != cwd)
        || (!request_id.starts_with("dispatch-runtime-")
            && payload["backend_key"].as_str().is_none_or(|key| dto["runtime_backend_key"] != key))
    {
        bail!("The recovered DSH session no longer matches the requested workspace or Agent");
    }
    Ok(Some(json!({"id":id,"runtime_session_id":native,"recovered":true})))
}

fn decode_result(receipt: Value, dsh_creation: bool) -> Result<Value> {
    if let Some(error) = receipt["error"].as_str() {
        bail!("{error}")
    }
    let value = receipt["value"].clone();
    if dsh_creation && incomplete_creation(&value) {
        bail!("Incomplete dsh creation receipt; reconnect the Host and retry the same request identity")
    }
    Ok(value)
}

pub async fn command(
    ctx: &Arc<Ctx>,
    id: u64,
    kind: &str,
    payload: Value,
    request_id: &str,
) -> Result<Value> {
    ctx.runtimes.command(id, kind, payload, request_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cold_publication_preserves_real_title_but_accepts_renames() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let publish = |dto: Value| {
            let batch = serde_json::from_value(json!({
                "runtime":"dsh","boot_id":"boot","sessions":[{"session_id":"cold","dto":dto,"events":[]}]
            })).unwrap();
            let result = ctx.runtimes.publish(&ctx, batch).unwrap();
            ctx.runtimes.snapshot(result["sessions"][0]["id"].as_u64().unwrap()).unwrap()
        };
        publish(json!({"title":"Original","status":"idle"}));
        for title in [Value::Null, json!(""), json!("  "), json!(" 未命名会话 ")] {
            let dto = publish(json!({"title":title,"status":"busy","cold_stamp":"bad"}));
            assert_eq!(dto["title"], "Original");
            assert_eq!(dto["status"], "busy");
            assert!(dto.get("cold_stamp").is_none());
        }
        let dto = publish(json!({"title":"New","cold_stamp":"good","status":"idle"}));
        assert_eq!(dto["title"], "New");
        assert_eq!(dto["cold_stamp"], "good");
        let exited = publish(json!({"status":"exited"}));
        assert_eq!(exited["title"], "New");
        assert_eq!(publish(json!({"status":"exited"}))["exited_at"], exited["exited_at"]);
    }

    #[tokio::test]
    async fn alias_publication_does_not_inherit_title_from_different_session_uuid() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let publish = |session_id: &str, aliases: &[&str], dto: Value| {
            let batch = serde_json::from_value(json!({
                "runtime":"dsh","boot_id":"boot","sessions":[{"session_id":session_id,"aliases":aliases,"dto":dto,"events":[]}]
            })).unwrap();
            let result = ctx.runtimes.publish(&ctx, batch).unwrap();
            ctx.runtimes.snapshot(result["sessions"][0]["id"].as_u64().unwrap()).unwrap()
        };
        let old = publish("old", &[], json!({"title":"Old","session_uuid":"session-old"}));
        let renamed = publish("renamed", &["old"], json!({"session_uuid":"session-old"}));
        assert_eq!(renamed["id"], old["id"]);
        assert_eq!(renamed["title"], "Old");
        let other = publish("other", &["renamed"], json!({"session_uuid":"session-other"}));
        assert!(other["title"].is_null());
    }

    #[test]
    fn process_liveness_uses_a_real_pid_on_every_platform() {
        let me = std::process::id() as u64;
        assert_eq!(alive_pids(&[me, 0, u32::MAX as u64 + 1]), [me].into());
    }

    /// A GUI restart used to allocate a fresh public id for every restored tab
    /// because its native key contained the pid. Stable keys plus alias adoption
    /// must keep one row, one public id and its transcript history.
    #[tokio::test]
    async fn stable_gui_identity_survives_restart_and_adopts_reservation() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let dto = |status: &str| json!({"status":status,"backend_key":"codex","session_uuid":"uuid-1","native_runtime_id":1,"native_process_id":111,"cwd":"/tmp"});
        // First boot: an MCP reservation uses the process-local key.
        let reserved: Publication = serde_json::from_value(json!({
            "runtime":"gui","boot_id":"gui-111",
            "sessions":[{"session_id":"gui:111:1","dto":dto("starting"),"events":[]}]
        })).unwrap();
        let first = ctx.runtimes.publish(&ctx, reserved).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let key = stable_gui_key("codex", "uuid-1").unwrap();
        let published: Publication = serde_json::from_value(json!({
            "runtime":"gui","boot_id":"gui-111",
            "sessions":[{"session_id":key,"aliases":["gui:111:1"],"dto":dto("idle"),
                "events":[{"key":"one","kind":"message","payload":{"text":"hello"}}]}]
        })).unwrap();
        let second = ctx.runtimes.publish(&ctx, published).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        assert_eq!(second, first, "a reservation must be re-keyed, not duplicated");
        // Restart: a new pid and a new process-local id reuse the stable row.
        // The boot lease is 15s, so tests keep the same boot id while changing
        // the process-scoped identities that used to cause the duplication.
        let restarted: Publication = serde_json::from_value(json!({
            "runtime":"gui","boot_id":"gui-111",
            "sessions":[{"session_id":key,"aliases":["gui:222:2"],"dto":dto("idle"),"events":[]}]
        })).unwrap();
        let third = ctx.runtimes.publish(&ctx, restarted).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        assert_eq!(third, first);
        let snapshots = ctx.runtimes.snapshots();
        assert_eq!(snapshots.len(), 1, "no duplicate runtime row after a restart");
        assert_eq!(snapshots[0]["dto"]["runtime_session_id"], key);
        assert_eq!(ctx.runtimes.history(first, 0, 10).unwrap().len(), 1, "transcript is retained");
        assert_eq!(stable_gui_key("codex", ""), None);
        assert_eq!(stable_gui_key("codex", "bad uuid"), None);
    }

    #[tokio::test]
    async fn hot_index_and_directory_patch_only_changed_rows() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let registry = &ctx.runtimes;
        registry.open(&dir.path().join("runtime.sqlite")).unwrap();
        {
            let guard = registry.db.lock();
            guard.as_ref().unwrap().execute(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3398)
                 INSERT INTO runtime_sessions(runtime,native_id,dto)
                 SELECT 'dsh','cold-'||i,json_object('runtime','dsh','status','exited','title',hex(zeroblob(800))) FROM n",
                [],
            ).unwrap();
        }
        let id = registry.publish(&ctx, publication("boot")).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let before = registry.published_rows();
        assert_eq!(before.len(), 3399);
        let first = registry.dispatch_index().unwrap();
        assert_eq!(first.live.len(), 1);
        assert!(first.live.contains(&id));
        let mut input = publication("boot");
        input.sessions[0].dto["status"] = json!("exited");
        registry.publish(&ctx, input).unwrap();
        let after = registry.published_rows();
        assert_eq!(before.iter().zip(after.iter()).filter(|(a,b)| Arc::ptr_eq(&a.1, &b.1)).count(), 3398);
        assert_eq!(before.last().unwrap().1["status"], "idle");
        assert_eq!(after.last().unwrap().1["status"], "exited");
        assert!(registry.dispatch_index().unwrap().live.is_empty());
        assert!(first.live.contains(&id));
    }

    #[tokio::test]
    async fn host_heartbeats_share_a_flush_window_and_preserve_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let registry = &ctx.runtimes;
        registry.open(&dir.path().join("runtime.sqlite")).unwrap();
        let beat = || {
            let mut input = publication("boot");
            input.sessions.clear();
            registry.publish(&ctx, input).unwrap();
        };
        beat();
        let changes = || registry.db.lock().as_ref().unwrap().query_row("SELECT total_changes()", [], |r| r.get::<_, u64>(0)).unwrap();
        let age = |ms: u64| {
            registry.db.lock().as_ref().unwrap().execute(
                "UPDATE runtime_hosts SET seen=?1", [crate::now_ms() - ms],
            ).unwrap();
        };
        age(20_000);
        let initial = changes();
        for _ in 0..8 {
            beat();
            registry.claim("dsh", "boot").unwrap();
        }
        assert_eq!(changes(), initial);
        assert!(registry.available("dsh"));
        assert!(registry.publish(&ctx, publication("other")).is_err());
        age(HOST_FLUSH_MS);
        let due = changes();
        registry.claim("dsh", "boot").unwrap();
        beat();
        assert_eq!(changes(), due + 1);
        registry.release("dsh", "boot").unwrap();
        assert!(!registry.available("dsh"));
        registry.publish(&ctx, publication("other")).unwrap();
        assert!(registry.claim("dsh", "boot").is_err());
    }

    #[tokio::test]
    async fn dispatch_index_reuses_unchanged_publications_and_invalidates_after_exit() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let registry = &ctx.runtimes;
        registry.open(&dir.path().join("runtime.sqlite")).unwrap();
        let publish = |status: &str| {
            let mut input = publication("boot");
            input.runtime = "gui".into();
            input.sessions[0].dto["status"] = json!(status);
            registry.publish(&ctx, input).unwrap()["sessions"][0]["id"].as_u64().unwrap()
        };
        let id = publish("idle");
        let first = registry.dispatch_index().unwrap();
        assert_eq!(first.idle_gui, [id]);
        assert!(first.live.contains(&id));
        assert!(registry.session_cache.lock().is_none());
        let mut rows = registry.snapshots();
        rows[0]["dto"]["title"] = json!("projected");
        let generation = registry.generation();
        publish("idle");
        assert_eq!(generation, registry.generation());
        assert!(Arc::ptr_eq(&first, &registry.dispatch_index().unwrap()));
        assert_eq!(registry.snapshots()[0]["dto"]["title"], "Shared conversation");
        publish("busy");
        let busy = registry.dispatch_index().unwrap();
        assert!(busy.idle_gui.is_empty() && busy.live.contains(&id));
        publish("exited");
        assert!(registry.dispatch_index().unwrap().live.is_empty());
        assert!(registry.gui_publications().is_empty());
    }

    #[tokio::test]
    async fn missing_local_launch_paths_fail_before_enqueue_and_do_not_mask_receipts() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let registry = &ctx.runtimes;
        registry.open(&root.path().join("runtime.sqlite")).unwrap();
        registry.publish(&ctx, publication("boot")).unwrap();
        let missing = root.path().join("gone");
        for field in ["cwd", "executable"] {
            let payload = json!({(field): missing});
            let error = registry.request("dsh", None, "create_session", payload, "missing").await.unwrap_err().to_string();
            assert!(error.contains("ENOENT") && error.contains(field), "{error}");
        }
        assert!(registry.claim("dsh", "boot").unwrap()["commands"].as_array().unwrap().is_empty());
        validate_launch_paths("create_session", &json!({"cwd":missing,"node_id":"remote"})).unwrap();
        let payload = json!({"cwd":missing});
        let body = json!({"runtime":"dsh","id":"created","session_id":null,"kind":"create_session","payload":payload});
        registry.db.lock().as_ref().unwrap().execute(
            "INSERT INTO runtime_commands VALUES('created','dsh','boot',?1,?1,'done',?2)",
            params![body.to_string(), json!({"value":{"id":1,"runtime_session_id":"ok"}}).to_string()],
        ).unwrap();
        assert_eq!(registry.request("dsh", None, "create_session", payload, "created").await.unwrap()["id"], 1);
    }

    #[tokio::test]
    async fn expired_backlog_does_not_starve_current_claim_or_exceed_queue_limit() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let registry = &ctx.runtimes;
        registry.open(&root.path().join("runtime.sqlite")).unwrap();
        registry.publish(&ctx, publication("boot")).unwrap();
        {
            let mut db = registry.db.lock();
            let tx = db.as_mut().unwrap().transaction().unwrap();
            for n in 0..MAX_QUEUED {
                let body = json!({"id":n.to_string(),"expires_at":crate::now_ms()+60000});
                tx.execute("INSERT INTO runtime_commands VALUES(?1,'dsh','boot','',?2,'queued',NULL)",
                    params![n.to_string(), body.to_string()]).unwrap();
            }
            assert!(check_capacity(&tx, "dsh", "boot").is_err());
            tx.execute("UPDATE runtime_commands SET body=json_set(body,'$.expires_at',0) WHERE rowid<=?1", [CLAIM_BATCH]).unwrap();
            tx.commit().unwrap();
        }
        let result = registry.claim("dsh", "boot").unwrap();
        assert_eq!(result["commands"].as_array().unwrap().len(), CLAIM_BATCH);
        assert_eq!(result["commands"][0]["id"], CLAIM_BATCH.to_string());
    }

    #[tokio::test]
    async fn live_directory_skips_retired_rows_without_truncating_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::default();
        registry.open(&dir.path().join("runtime.sqlite")).unwrap();
        let rows = (0..3404).map(|id| {
            let status = if id < 126 { "idle" } else { "exited" };
            (id, Arc::new(json!({"runtime":"dsh","status":status})))
        }).collect();
        *registry.session_cache.lock() = Some(Arc::new(rows));
        let live = registry.directory(None, true);
        assert_eq!(live.len(), 126);
        assert!(live.iter().all(|row| row["dto"]["status"] == "idle"));
        assert_eq!(registry.snapshots().len(), 3404);
    }

    #[tokio::test]
    async fn filtered_snapshot_reads_only_requested_runtime_before_and_after_cache() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        ctx.runtimes.publish(&ctx, publication("boot")).unwrap();
        let mut gui = publication("gui-boot");
        gui.runtime = "gui".into();
        ctx.runtimes.publish(&ctx, gui).unwrap();
        let assert_dsh = || {
            let rows = ctx.runtimes.snapshots_for(Some("dsh"));
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["dto"]["runtime"], "dsh");
        };
        assert_dsh(); // cold selective SQL read
        assert_eq!(ctx.runtimes.snapshots().len(), 2);
        assert_dsh(); // populated full cache
    }

    #[tokio::test]
    async fn requests_wake_a_long_polling_host_and_receipts_wake_the_requester() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        ctx.runtimes.publish(&ctx, publication("boot")).unwrap();
        let started = std::time::Instant::now();
        let idle = ctx.runtimes.claim_wait("dsh", "boot", Duration::from_millis(300)).await.unwrap();
        assert!(idle["commands"].as_array().unwrap().is_empty());
        assert!(started.elapsed() >= Duration::from_millis(250), "an idle claim is held open");
        let host = {
            let ctx = ctx.clone();
            tokio::spawn(async move {
                let batch = ctx.runtimes.claim_wait("dsh", "boot", Duration::from_secs(10)).await.unwrap();
                let id = batch["commands"][0]["id"].as_str().unwrap().to_owned();
                ctx.runtimes.settle("dsh", "boot", &id, json!({"value":{"ok":true}})).unwrap();
            })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        let asked = std::time::Instant::now();
        let value = ctx.runtimes.request("dsh", None, "models", json!({}), "wake-1").await.unwrap();
        assert_eq!(value["ok"], true);
        assert!(asked.elapsed() < Duration::from_millis(500), "no 100 ms polling on either side");
        host.await.unwrap();
    }

    fn publication(boot: &str) -> Publication {
        serde_json::from_value(json!({"runtime":"dsh","boot_id":boot,"sessions":[{"session_id":"session-1","dto":{"title":"Shared conversation","status":"idle","backend_key":"codex"},"events":[{"key":"log:1","kind":"message","payload":{"id":"message-1","role":"assistant","text":"hello"}}]}]})).unwrap()
    }

    #[test]
    fn recent_turn_floor_is_the_previous_user_message() {
        assert_eq!(recent_turn_floor(&[90_000, 80_000, 10_000]), Some(80_000));
        assert_eq!(recent_turn_floor(&[90_000]), None, "only one turn boundary known");
        assert_eq!(recent_turn_floor(&[]), None);
        // One user message seen twice is still a single boundary.
        assert_eq!(recent_turn_floor(&[90_000, 90_000]), None);
    }

    #[test]
    fn bounded_runtime_payload_keeps_small_output_intact() {
        let mut nested = json!({"input":{"args":"中".repeat(100000)}, "content":["x".repeat(100000)], "tool_use":"a".repeat(100000)});
        bounded_runtime_payload(&mut nested, false);
        for key in ["input", "content", "tool_use"] {
            assert!(nested[key].to_string().contains("truncated"));
            assert!(nested[key].to_string().len() < RUNTIME_OUTPUT_LIMIT + 128);
        }
        let mut small = json!({"id":"t1","output":"short"});
        bounded_runtime_payload(&mut small, true);
        assert_eq!(small["output"], "short");
        let big = "x".repeat(100_000);
        let mut large = json!({"id":"t2","output":big});
        bounded_runtime_payload(&mut large, true);
        let stored = large["output"].as_str().unwrap();
        assert!(stored.len() < RUNTIME_OUTPUT_LIMIT + 80, "{}", stored.len());
        assert!(stored.ends_with("bytes]"));
    }

    #[tokio::test]
    async fn dsh_replay_restores_reused_sequences_in_order_without_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let publish = |events, replay: Option<Value>| {
            let mut dto = json!({"status":"idle"});
            if let Some(replay) = replay {
                dto["dsh_history_replay"] = replay;
            }
            ctx.runtimes.publish(&ctx, projection("dsh", "dsh-boot", "session-1", dto, events))
                .unwrap()["sessions"][0]["id"].as_u64().unwrap()
        };
        let message = |seq, id, role, text| json!({
            "key":format!("log:{seq}"),"kind":"message",
            "payload":{"id":id,"role":role,"text":text,"streaming":false},
        });
        let first = message(2, "u1", "user", "First question");
        let second = message(8, "u2", "user", "Second question");
        let old_early = message(5, "old-1", "assistant", "");
        let old_last = message(12, "old-2", "assistant", "");
        let early = message(5, "a1", "assistant", "First answer");
        let last = message(12, "a2", "assistant", "Last answer");
        let id = publish(vec![first.clone(), old_early, second.clone(), old_last], None);
        let before = ctx.runtimes.history(id, 0, 10).unwrap();
        let mut live = ctx.bus.subscribe();
        let replay_id = uuid::Uuid::new_v4().to_string();
        let start = json!({"id":replay_id,"start":true,"finish":false});
        let finish = json!({"id":replay_id,"start":false,"finish":true});
        publish(vec![first, early], Some(start));
        let staged = ctx.runtimes.history(id, 0, 10).unwrap();
        assert_eq!(staged[1].payload["text"], "");
        publish(vec![second.clone(), last.clone()], Some(finish.clone()));
        publish(vec![second, last], Some(finish));
        let history = ctx.runtimes.history(id, 0, 10).unwrap();
        assert_eq!(history[0].ts, before[0].ts);
        assert_eq!(
            crate::hosted_sessions::project_transcript(
                history.iter().map(|event| (event.r#type.as_str(), &event.payload))
            ).iter().map(|row| row["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["First question", "First answer", "Second question", "Last answer"],
        );
        let live_replies: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(live_replies, ["First answer", "Last answer"]);
    }

    #[tokio::test]
    async fn dsh_replay_metadata_upgrade_keeps_old_turns_behind_the_projector_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let publish = |dto, events| {
            ctx.runtimes.publish(&ctx, projection("dsh", "boot", "child", dto, events))
                .unwrap()["sessions"][0]["id"].as_u64().unwrap()
        };
        let status = |seq, status| json!({
            "key": format!("log:{seq}"), "kind": "session.status", "payload": {"status": status},
        });
        let mut events = vec![json!({
            "key":"log:0","kind":"message","payload":{"id":"assignment","role":"user","text":"Do work"},
        }), status(1, "busy"), status(2, "idle"), status(3, "busy"), status(4, "idle")];
        let id = publish(json!({"status":"idle"}), events.clone());
        let before = ctx.runtimes.events_after(0, 20).unwrap();
        let projector_cursor = before.last().unwrap().ts;

        events[0]["payload"]["source_form"] = json!("relay");
        events.extend([status(5, "busy"), status(6, "idle")]);
        let replay = json!({"id":uuid::Uuid::new_v4().to_string(),"start":true,"finish":true});
        publish(json!({"status":"idle","dsh_history_replay":replay}), events);
        let history = ctx.runtimes.events_after(0, 20).unwrap();
        assert_eq!(history[0].payload["source_form"], "relay");
        for (old, updated) in before.iter().zip(&history) {
            assert_eq!(updated.session_id, id);
            assert_eq!(updated.ts, old.ts);
        }
        let new = ctx.runtimes.events_after(projector_cursor, 20).unwrap();
        assert_eq!(new.len(), 2);
        assert_eq!(new[0].payload["status"], "busy");
        assert_eq!(new[1].payload["status"], "idle");
        assert!(projector_cursor < new[0].ts && new[0].ts < new[1].ts);
    }

    #[tokio::test]
    async fn dsh_replay_orders_missing_history_and_reordered_keys_before_the_live_tail() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let status = |seq, status| json!({
            "key": format!("log:{seq}"), "kind": "session.status", "payload": {"status": status, "seq":seq},
        });
        let old = vec![status(0, "busy"), status(1, "idle"), status(3, "busy"), status(4, "idle")];
        let publish = |dto, events| {
            ctx.runtimes.publish(&ctx, projection("dsh", "boot", "child", dto, events))
                .unwrap()["sessions"][0]["id"].as_u64().unwrap()
        };
        let id = publish(json!({"status":"idle"}), old.clone());
        let before = ctx.runtimes.events_after(0, 20).unwrap();
        let cursor = before.last().unwrap().ts;
        {
            let guard = ctx.runtimes.db.lock();
            let db = guard.as_ref().unwrap();
            db.execute("DELETE FROM runtime_events WHERE session_id=?1 AND ts<?2", params![id, before[2].ts]).unwrap();
        }
        let replay = |events| {
            let marker = json!({"id":uuid::Uuid::new_v4().to_string(),"start":true,"finish":true});
            publish(json!({"status":"idle","dsh_history_replay":marker}), events);
        };
        let missing_middle = status(2, "busy");
        replay(vec![old[0].clone(), old[1].clone(), old[2].clone(), missing_middle.clone(), old[3].clone()]);
        let backfilled = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(backfilled.iter().map(|event| event.payload["seq"].as_u64().unwrap()).collect::<Vec<_>>(), [0, 1, 3, 2, 4]);
        assert!(backfilled.windows(2).all(|pair| pair[0].ts < pair[1].ts));
        assert_eq!(ctx.runtimes.events_after(0, 20).unwrap().len(), 2);
        assert!(ctx.runtimes.events_after(cursor, 20).unwrap().is_empty());

        let reordered = vec![old[0].clone(), old[1].clone(), old[3].clone(), missing_middle, old[2].clone(), status(5, "idle")];
        replay(reordered.clone());
        let history = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(history.iter().map(|event| event.payload["seq"].as_u64().unwrap()).collect::<Vec<_>>(), [0, 1, 4, 2, 3, 5]);
        assert!(history.windows(2).all(|pair| pair[0].ts < pair[1].ts));
        let tail = ctx.runtimes.events_after(cursor, 20).unwrap();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].payload["seq"], 5);
        replay(reordered);
        assert!(ctx.runtimes.events_after(tail[0].ts, 20).unwrap().is_empty());
    }

    #[tokio::test]
    async fn dsh_replay_with_adjacent_anchors_keeps_delivery_cursors() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let message = |seq| json!({
            "key":format!("log:{seq}"), "kind":"message", "payload":{"id":seq,"role":"assistant","text":"Old"},
        });
        let initial = projection("dsh", "boot", "child", json!({"title":"Before","status":"idle"}),
            vec![message(0), message(2)]);
        let id = ctx.runtimes.publish(&ctx, initial).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        {
            let guard = ctx.runtimes.db.lock();
            guard.as_ref().unwrap().execute(
                "UPDATE runtime_events SET ts=CASE event_key WHEN 'log:0' THEN 1 ELSE 2 END WHERE session_id=?1",
                [id],
            ).unwrap();
        }
        let mut live = ctx.bus.subscribe();
        let marker = json!({"id":uuid::Uuid::new_v4().to_string(),"start":true,"finish":true});
        let result = ctx.runtimes.publish(&ctx, projection("dsh", "boot", "child",
            json!({"title":"After","status":"busy","dsh_history_replay":marker}),
            vec![message(0), message(1), message(2)]));
        result.unwrap();
        let history = ctx.runtimes.history(id, 0, 10).unwrap();
        assert_eq!(history.iter().map(|event| event.payload["id"].as_u64().unwrap()).collect::<Vec<_>>(), [0,1,2]);
        assert_eq!(ctx.runtimes.events_after(0, 10).unwrap().iter().map(|e| e.ts).collect::<Vec<_>>(), [1,2]);
        assert!(std::iter::from_fn(|| live.try_recv().ok()).all(|e| e.r#type != "message"));
    }

    #[tokio::test]
    async fn dsh_tail_replay_preserves_history_and_emits_only_new_events() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let message = |seq: u64, text: &str| json!({
            "key": format!("log:{seq}"), "kind": "message",
            "payload": {"id": format!("m-{seq}"), "role": "user", "text": text, "streaming": false},
        });
        let publish = |events: Vec<Value>, replay_window: Option<u64>| {
            let mut dto = json!({"status":"idle"});
            if let Some(tail_start) = replay_window {
                dto["dsh_history_replay"] = json!({
                    "id": uuid::Uuid::new_v4().to_string(),
                    "start": true, "finish": true, "tail_start": tail_start,
                });
            }
            ctx.runtimes.publish(&ctx, projection("dsh", "boot", "session-1", dto, events)).unwrap()
        };
        let id = publish(vec![
            message(0, "a"), message(1, "b"), message(2, "c"),
        ], None)["sessions"][0]["id"].as_u64().unwrap();
        let before = ctx.runtimes.history(id, 0, 20).unwrap();
        let mut live = ctx.bus.subscribe();

        publish(vec![
            message(1, "b"), message(2, "c"), message(3, "d"),
        ], Some(1));
        let after_first = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(
            after_first.iter().map(|event| event.payload["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["a", "b", "c", "d"],
        );
        for index in 0..3 {
            assert_eq!(after_first[index].ts, before[index].ts, "matching rows must keep their timestamps");
        }
        let first_live: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(first_live, ["d"], "overlapping tail rows must not be broadcast again");

        publish(vec![message(3, "d"), message(4, "e")], Some(3));
        let after_second = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(
            after_second.iter().map(|event| event.payload["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["a", "b", "c", "d", "e"],
        );
        let second_live: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(second_live, ["e"], "subsequent incremental tails emit only their new row");

        publish(vec![message(10, "f"), message(11, "g")], Some(10));
        let after_gap = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(
            after_gap.iter().map(|event| event.payload["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["a", "b", "c", "d", "e", "f", "g"],
            "a disjoint tail window must keep all older rows and re-enter the engine",
        );
        let gap_live: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(gap_live, ["f", "g"]);
    }

    #[tokio::test]
    async fn dsh_tail_replay_replaces_a_changed_suffix_without_deleting_prefix_rows() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let message = |seq: u64, text: &str| json!({
            "key": format!("log:{seq}"), "kind": "message",
            "payload": {"id": format!("m-{seq}"), "role": "user", "text": text, "streaming": false},
        });
        let initial = projection("dsh", "boot", "session-1", json!({"status":"idle"}), vec![
            message(0, "a"), message(1, "b"), message(2, "c"), message(3, "d"),
        ]);
        let id = ctx.runtimes.publish(&ctx, initial).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let before = ctx.runtimes.history(id, 0, 20).unwrap();
        let mut live = ctx.bus.subscribe();

        let replay_id = uuid::Uuid::new_v4().to_string();
        let dto = json!({
            "status": "idle",
            "dsh_history_replay": {
                "id": replay_id, "start": true, "finish": true, "tail_start": 1,
            },
        });
        ctx.runtimes.publish(&ctx, projection("dsh", "boot", "session-1", dto, vec![
            message(1, "B"), message(2, "c"),
        ])).unwrap();
        let history = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(
            history.iter().map(|event| event.payload["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["a", "B", "c"],
            "the changed suffix is replaced while the older prefix remains",
        );
        assert_eq!(history[0].ts, before[0].ts);
        let live_replies: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(live_replies, ["B"], "an unchanged moved row is not re-broadcast");
    }

    #[tokio::test]
    async fn dsh_tail_replay_refuses_rows_before_its_declared_window() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let dto = json!({
            "status": "idle",
            "dsh_history_replay": {
                "id": uuid::Uuid::new_v4().to_string(),
                "start": true, "finish": true, "tail_start": 5,
            },
        });
        let error = ctx.runtimes.publish(&ctx, projection("dsh", "boot", "session-1", dto, vec![
            json!({"key":"log:4","kind":"message","payload":{"id":"old","role":"user","text":"too old"}}),
        ])).unwrap_err().to_string();
        assert!(error.contains("starts before its window"), "{error}");
    }

    #[tokio::test]
    async fn dsh_tail_replay_keeps_derived_events_live_and_strips_replay_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let message = |seq: u64, text: &str| json!({
            "key": format!("log:{seq}"), "kind": "message",
            "payload": {"id": format!("m-{seq}"), "role": "user", "text": text, "streaming": false},
        });
        let initial = projection("dsh", "boot", "session-1", json!({"status":"idle"}), vec![
            message(0, "anchor"),
        ]);
        let id = ctx.runtimes.publish(&ctx, initial).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let mut live = ctx.bus.subscribe();

        let derived = vec![
            message(10, "tail-10"),
            json!({"key":"recovered:req-1","kind":"interaction.resolved","payload":{"request_id":"req-1"}}),
            json!({"key":"continued-open:call-1","kind":"ask_user_question","payload":{"request_id":"q-1","question_id":"q-1","source":"acp_form","message":"Still running","requested_schema":{}}}),
            message(11, "tail-11"),
        ];
        let publish_tail = |events: Vec<Value>| {
            let dto = json!({
                "status": "idle",
                "title": "Tail Session",
                "dsh_history_replay": {
                    "id": uuid::Uuid::new_v4().to_string(),
                    "start": true,
                    "finish": true,
                    "tail_start": 10,
                },
            });
            ctx.runtimes.publish(&ctx, projection("dsh", "boot", "session-1", dto, events))
        };
        publish_tail(derived.clone()).unwrap();

        let history = ctx.runtimes.history(id, 0, 20).unwrap();
        let message_texts: Vec<_> = history.iter()
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap())
            .collect();
        assert_eq!(message_texts, ["anchor", "tail-10", "tail-11"]);
        assert!(history.iter().any(|event| event.r#type == "interaction.resolved"));
        assert!(history.iter().any(|event| event.r#type == "ask_user_question"));

        let live_events: Vec<_> = std::iter::from_fn(|| live.try_recv().ok()).collect();
        let live_messages: Vec<_> = live_events.iter()
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap())
            .collect();
        assert_eq!(live_messages, ["tail-10", "tail-11"]);
        assert_eq!(live_events.iter().filter(|event| event.r#type == "interaction.resolved").count(), 1);
        assert_eq!(live_events.iter().filter(|event| event.r#type == "ask_user_question").count(), 1);
        assert!(live_events.iter().all(|event| event.payload.get("dsh_history_replay").is_none()));
        assert!(live_events.iter().any(|event| event.r#type == "session.updated"), "title change publishes the stripped DTO");

        let guard = ctx.runtimes.db.lock();
        let db = guard.as_ref().unwrap();
        let stored: String = db.query_row(
            "SELECT dto FROM runtime_sessions WHERE id=?1", [id], |row| row.get(0),
        ).unwrap();
        let stored: Value = serde_json::from_str(&stored).unwrap();
        assert!(stored.get("dsh_history_replay").is_none(), "replay metadata must not enter runtime_sessions DTO");
        let staged: i64 = db.query_row(
            "SELECT COUNT(*) FROM runtime_dsh_replay WHERE session_id=?1", [id], |row| row.get(0),
        ).unwrap();
        assert_eq!(staged, 0);
        for key in ["log:0", "log:10", "log:11", "recovered:req-1", "continued-open:call-1"] {
            let count: i64 = db.query_row(
                "SELECT COUNT(*) FROM runtime_events WHERE session_id=?1 AND event_key=?2",
                params![id, key], |row| row.get(0),
            ).unwrap();
            assert_eq!(count, 1, "{key} must be stored exactly once");
        }
        drop(guard);

        publish_tail(derived).unwrap();
        assert!(live.try_recv().is_err(), "an unchanged repeated tail must not re-broadcast non-log or log events");
    }

    #[tokio::test]
    async fn dsh_chunked_tail_replay_tracks_window_and_restarts_with_a_new_id() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let message = |seq: u64, text: &str| json!({
            "key": format!("log:{seq}"), "kind": "message",
            "payload": {"id": format!("m-{seq}"), "role": "user", "text": text, "streaming": false},
        });
        let initial = projection("dsh", "boot", "session-1", json!({"status":"idle"}), vec![
            message(0, "anchor"),
        ]);
        let id = ctx.runtimes.publish(&ctx, initial).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let mut live = ctx.bus.subscribe();
        let publish = |replay_id: String, start: bool, finish: bool, tail_start: u64, events: Vec<Value>| {
            let dto = json!({
                "status": "idle",
                "dsh_history_replay": {
                    "id": replay_id, "start": start, "finish": finish, "tail_start": tail_start,
                },
            });
            ctx.runtimes.publish(&ctx, projection("dsh", "boot", "session-1", dto, events))
        };

        let abandoned = uuid::Uuid::new_v4().to_string();
        publish(abandoned.clone(), true, false, 5, vec![message(5, "stale")]).unwrap();
        assert_eq!(ctx.runtimes.history(id, 0, 20).unwrap().len(), 1, "a partial replay stays staged");

        let restarted = uuid::Uuid::new_v4().to_string();
        publish(restarted, true, true, 5, vec![
            message(5, "current"), message(6, "six"),
        ]).unwrap();
        let after_restart = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(
            after_restart.iter().filter(|event| event.r#type == "message")
                .map(|event| event.payload["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["anchor", "current", "six"],
        );
        let restart_live: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(restart_live, ["current", "six"], "starting a new replay id discards the abandoned staging");

        let chunked = uuid::Uuid::new_v4().to_string();
        publish(chunked.clone(), true, false, 7, vec![message(7, "seven")]).unwrap();
        let mismatch = publish(chunked.clone(), false, true, 8, vec![message(8, "eight")])
            .unwrap_err().to_string();
        assert!(mismatch.contains("tail_start changed"), "{mismatch}");
        publish(chunked.clone(), false, true, 7, vec![message(8, "eight")]).unwrap();
        let after_chunks = ctx.runtimes.history(id, 0, 20).unwrap();
        assert_eq!(
            after_chunks.iter().filter(|event| event.r#type == "message")
                .map(|event| event.payload["text"].as_str().unwrap()).collect::<Vec<_>>(),
            ["anchor", "current", "six", "seven", "eight"],
        );
        let chunk_live: Vec<_> = std::iter::from_fn(|| live.try_recv().ok())
            .filter(|event| event.r#type == "message")
            .map(|event| event.payload["text"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(chunk_live, ["seven", "eight"]);

        publish(chunked, false, true, 7, vec![message(8, "eight")]).unwrap();
        assert!(live.try_recv().is_err(), "a repeated final chunk is idempotent");
    }

    #[tokio::test]
    async fn streaming_fragments_are_live_only_and_tool_output_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let published = projection("dsh", "dsh-boot", "session-1", json!({"status":"idle","backend_key":"codex"}), vec![
            json!({"key":"stream:1","kind":"message","payload":{"id":"m1","role":"assistant","streaming":true,"text":"partial"}}),
            json!({"key":"log:1","kind":"tool_use","payload":{"id":"t1","output":"x".repeat(100_000)}}),
            json!({"key":"log:2","kind":"message","payload":{"id":"m1","role":"assistant","text":"final"}}),
        ]);
        ctx.runtimes.publish(&ctx, published).unwrap();
        let guard = ctx.runtimes.db.lock();
        let db = guard.as_ref().unwrap();
        let kinds: Vec<String> = db.prepare("SELECT kind FROM runtime_events ORDER BY cursor").unwrap()
            .query_map([], |r| r.get(0)).unwrap().map(|v| v.unwrap()).collect();
        assert_eq!(kinds, vec!["tool_use", "message"], "streaming fragments are not persisted");
        let raw: String = db.query_row("SELECT payload FROM runtime_events WHERE kind='tool_use'", [], |r| r.get(0)).unwrap();
        let output = serde_json::from_str::<Value>(&raw).unwrap();
        let output = output["output"].as_str().unwrap();
        assert!(output.len() < RUNTIME_OUTPUT_LIMIT + 80, "{}", output.len());
    }

    #[tokio::test]
    async fn activity_uses_first_and_last_runtime_events() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let events = vec![
            json!({"key":"s1","kind":"session.status","payload":{"status":"busy"}}),
            json!({"key":"m1","kind":"message","payload":{"id":"m1","role":"user","text":"hello","source_kind":"user"}}),
        ];
        let id = ctx.runtimes.publish(&ctx, projection("gui", "gui-boot", "gui:1:1", json!({"status":"busy"}), events))
            .unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let act = ctx.runtimes.activity(&[id])[&id];
        assert!(act.started_at > 0 && act.last_active_at >= act.started_at, "{act:?}");
        assert_eq!(act.recent_turn_floor, Some(act.last_active_at), "the only human turn supplies the floor");
        assert!(ctx.runtimes.activity(&[id + 999]).is_empty());
    }

    #[tokio::test]
    async fn dsh_activity_uses_source_history_across_replay() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let dto = json!({"status":"idle","dsh_activity":{
            "started_at":900,"last_active_at":3500,"recent_turn_floor":2000
        }});
        let id = ctx.runtimes.publish(&ctx, projection(
            "dsh", "first-boot", "parent", dto.clone(),
            vec![json!({"key":"m3","kind":"message","payload":{"role":"user","text":"replayed"}})],
        )).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        ctx.runtimes.db.lock().as_ref().unwrap()
            .execute("UPDATE runtime_hosts SET seen=0 WHERE runtime='dsh'", []).unwrap();
        ctx.runtimes.publish(&ctx, projection("dsh", "second-boot", "parent", dto, vec![])).unwrap();
        let activity = ctx.runtimes.activity(&[id])[&id];
        assert_eq!(activity.started_at, 900);
        assert_eq!(activity.last_active_at, 3500);
        assert_eq!(activity.recent_turn_floor, Some(2000));
    }

    #[test]
    fn runtime_event_indexes_upgrade_existing_db_and_avoid_sql_sorts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runtime.sqlite");
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch("CREATE TABLE runtime_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL,
                payload TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(session_id,event_key));
                CREATE INDEX runtime_events_ts ON runtime_events(ts);").unwrap();
            for (session, key, kind, ts) in [
                (1, "one", "message", 101), (2, "other", "message", 102),
                (1, "two", "message", 103), (1, "three", "tool_use", 104),
            ] {
                db.execute("INSERT INTO runtime_events(session_id,event_key,kind,payload,ts) VALUES(?1,?2,?3,'{}',?4)",
                    params![session, key, kind, ts]).unwrap();
            }
        }
        let registry = Registry::default();
        registry.open(&path).unwrap();
        let events = registry.history(1, 102, 2).unwrap();
        assert_eq!(events.iter().map(|event| event.ts).collect::<Vec<_>>(), vec![103, 104]);
        assert_eq!(registry.history(1, 0, 1).unwrap()[0].ts, 104);
        assert_eq!(
            registry
                .history_before(1, 0, Some(104), 2)
                .unwrap()
                .iter()
                .map(|event| event.ts)
                .collect::<Vec<_>>(),
            vec![101, 103]
        );
        let guard = registry.db.lock();
        let db = guard.as_ref().unwrap();
        for (key, expected) in [("synchronous", 1), ("cache_size", -32000),
            ("journal_size_limit", 16777216), ("temp_store", 2)] {
            assert_eq!(db.pragma_query_value(None, key, |r| r.get::<_, i64>(0)).unwrap(), expected);
        }
        let replay_window_table: i64 = db.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='runtime_dsh_replay_window'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(replay_window_table, 1, "old databases gain the replay-window table on open");
        for (sql, index, args) in [
            (RECENT_HISTORY_SQL, "runtime_events_history", vec![1, 0, 3]),
            (INCREMENTAL_HISTORY_SQL, "runtime_events_history", vec![1, 2, 3]),
            (ACTIVITY_TURNS_SQL, "runtime_events_session_kind_ts", vec![1]),
        ] {
            let mut stmt = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let plan: Vec<String> = stmt.query_map(rusqlite::params_from_iter(args), |row| row.get(3)).unwrap()
                .map(|row| row.unwrap()).collect();
            assert!(plan.iter().any(|line| line.contains(index)), "{plan:?}");
            assert!(plan.iter().all(|line| !line.contains("TEMP B-TREE") && !line.contains("SCAN runtime_events")), "{plan:?}");
        }
    }

    #[test]
    fn legacy_history_markers_migrate_once_and_never_count_as_live_turns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runtime.sqlite");
        Connection::open(&path).unwrap().execute_batch(r#"
            CREATE TABLE runtime_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL,
                payload TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(session_id,event_key));
            CREATE TABLE runtime_dsh_history_only(cursor INTEGER PRIMARY KEY);
            INSERT INTO runtime_events VALUES(1,1,'a','message','{"role":"user"}',9),
                (2,1,'b','message','{"role":"user"}',10);
            INSERT INTO runtime_dsh_history_only VALUES(1);
        "#).unwrap();
        for _ in 0..2 {
            let registry = Registry::default();
            registry.open(&path).unwrap();
            assert_eq!(registry.history(1, 0, 10).unwrap().len(), 2);
            assert_eq!(registry.events_after(0, 10).unwrap().len(), 1);
            assert_eq!(registry.activity(&[1])[&1].recent_turn_floor, Some(10));
        }
    }

    #[tokio::test]
    async fn dense_cold_replay_pages_in_order_without_delivering_backfill() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let message = |n| json!({"key":format!("log:{n}"), "kind":"message", "payload":{"role":"user","seq":n}});
        let replay = uuid::Uuid::new_v4().to_string();
        let start = json!({"status":"idle","dsh_history_replay":{
            "id":replay,"start":true,"finish":false,"cold":true}});
        let staged = ctx.runtimes.publish(&ctx, projection("dsh", "boot", "dense", start, vec![])).unwrap();
        let id = staged["sessions"][0]["id"].as_u64().unwrap();
        assert_eq!(ctx.runtimes.snapshot(id).unwrap()["liveness"], "backfill");
        assert!(!SessionLiveness::Backfill.holds_checkout());
        let dto = json!({"status":"idle","dsh_history_replay":{
            "id":replay,"start":false,"finish":true,"cold":true}});
        let result = ctx.runtimes.publish(&ctx, projection("dsh", "boot", "dense", dto, (0..256).map(message).collect())).unwrap();
        let id = result["sessions"][0]["id"].as_u64().unwrap();
        ctx.runtimes.publish(&ctx, projection("dsh", "boot", "dense", json!({"status":"busy"}),
            (256..260).map(message).collect())).unwrap();
        let mut from = 1;
        for n in 0..260 {
            let page = ctx.runtimes.history(id, from, 1).unwrap();
            assert_eq!(page[0].payload["seq"], n);
            from = page[0].ts + 1;
        }
        let live = ctx.runtimes.events_after(0, 300).unwrap();
        assert_eq!(live.len(), 4);
        assert_eq!(live[0].payload["seq"], 256);
    }

    #[test]
    fn upgraded_runtime_history_pages_using_persisted_millisecond_cursors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runtime.sqlite");
        let start = 1_765_000_000_000_u64;
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch("CREATE TABLE runtime_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL,
                payload TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(session_id,event_key));
                CREATE INDEX runtime_events_ts ON runtime_events(ts);").unwrap();
            let tx = db.unchecked_transaction().unwrap();
            for (offset, session, text) in [
                (0, 1, "before"), (1, 2, "other one"), (2, 1, "first"),
                (3, 1, "second"), (4, 2, "other two"), (5, 1, "third"), (6, 1, "fourth"),
            ] {
                tx.execute("INSERT INTO runtime_events(session_id,event_key,kind,payload,ts) VALUES(?1,?2,'message',?3,?4)",
                    params![session, text, json!({"role":"assistant","text":text}).to_string(), start + offset]).unwrap();
            }
            tx.commit().unwrap();
        }

        let registry = Registry::default();
        registry.open(&path).unwrap();
        let timestamps = |events: &[EventEnvelope]| events.iter().map(|event| event.ts).collect::<Vec<_>>();
        let first = registry.history(1, start + 2, 2).unwrap();
        assert_eq!(timestamps(&first), [start + 2, start + 3]);
        assert_eq!(first[0].payload["text"], "first");
        let next = registry.history(1, first.last().unwrap().ts + 1, 2).unwrap();
        assert_eq!(timestamps(&next), [start + 5, start + 6]);
        assert_eq!(next[0].payload["text"], "third");
        assert!(registry.history(1, next.last().unwrap().ts + 1, 2).unwrap().is_empty());
        assert_eq!(timestamps(&registry.history(1, 0, 2).unwrap()), timestamps(&next));

        let global = registry.events_after(first.last().unwrap().ts, 2).unwrap();
        assert_eq!(timestamps(&global), [start + 4, next[0].ts]);
        assert_eq!(global[0].session_id, 2);
        assert_eq!(global[1].session_id, 1);
        let remainder = registry.events_after(global.last().unwrap().ts, 2).unwrap();
        assert_eq!(timestamps(&remainder), [next[1].ts]);
        assert_eq!(remainder[0].session_id, 1);
        assert!(registry.events_after(remainder[0].ts, 2).unwrap().is_empty());
    }

    #[test]
    fn activity_finds_each_sessions_turns_and_deduplicates_session_ids() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::default();
        registry.open(&dir.path().join("runtime.sqlite")).unwrap();
        let at = crate::now_ms().saturating_sub(5_000);
        {
            let mut guard = registry.db.lock();
            let tx = guard.as_mut().unwrap().transaction().unwrap();
            tx.execute("INSERT INTO runtime_events(session_id,event_key,kind,payload,ts) VALUES
                (1,'old','message','{\"role\":\"user\"}',?1),
                (1,'new','message','{\"role\":\"user\"}',?2)", params![at, at + 4_001]).unwrap();
            tx.execute("WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n<4001)
                INSERT INTO runtime_events(session_id,event_key,kind,payload,ts)
                SELECT 2,n,'message','{\"role\":\"assistant\"}',?1+n FROM sequence", [at]).unwrap();
            tx.commit().unwrap();
        }
        assert_eq!(registry.activity(&[1, 1])[&1].recent_turn_floor, Some(at));
        let activity = registry.activity(&[1, 2, 1]);
        assert_eq!(activity[&1].started_at, at);
        assert_eq!(activity[&1].last_active_at, at + 4_001);
        assert_eq!(activity[&1].recent_turn_floor, Some(at));
        assert_eq!(activity[&2].recent_turn_floor, None);
    }

    fn projection(runtime: &str, boot: &str, session: &str, dto: Value, events: Vec<Value>) -> Publication {
        serde_json::from_value(json!({"runtime":runtime,"boot_id":boot,"sessions":[{"session_id":session,"dto":dto,"events":events}]})).unwrap()
    }

    /// dsh publishes blank `create_session` reservations as `exited`, with the
    /// runtime's own `session_uuid` and a fresh `exited_at`. With the GUI
    /// heartbeat online, the migration heuristic must not send their first
    /// prompt looking for a successor that will never appear.
    #[tokio::test]
    async fn blank_dsh_reservation_accepts_first_input_with_gui_online() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let heartbeat: Publication =
            serde_json::from_value(json!({"runtime":"gui","boot_id":"gui-boot","sessions":[]})).unwrap();
        ctx.runtimes.publish(&ctx, heartbeat).unwrap();
        let draft = projection(
            "dsh",
            "dsh-boot",
            "mobile-abc",
            json!({"status":"exited","session_uuid":"mobile-abc","native_thread_id":"thread-1","cwd":"/tmp","backend_key":"cursor"}),
            vec![],
        );
        let id = ctx.runtimes.publish(&ctx, draft).unwrap()["sessions"][0]["id"]
            .as_u64()
            .unwrap();
        let started = std::time::Instant::now();
        assert_eq!(ctx.runtimes.resolve_command_target(id, "input").await.unwrap(), id);
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "a reservation must not wait for a migration successor"
        );
        let dispatch = tokio::spawn({
            let ctx = ctx.clone();
            async move {
                ctx.runtimes
                    .command_direct(id, "input", json!({"text":"brief"}), "first-input")
                    .await
            }
        });
        let commands = loop {
            let commands = ctx.runtimes.claim("dsh", "dsh-boot").unwrap();
            if !commands["commands"].as_array().unwrap().is_empty() {
                break commands;
            };
            tokio::task::yield_now().await
        };
        assert_eq!(commands["commands"][0]["session_id"], "mobile-abc");
        ctx.runtimes
            .settle("dsh", "dsh-boot", "first-input", json!({"value":{"accepted":true}}))
            .unwrap();
        assert_eq!(dispatch.await.unwrap().unwrap()["accepted"], true);
    }

    /// A real mode switch has a transcript; its commands still follow the live
    /// successor instead of being sent to the retired runtime.
    #[tokio::test]
    async fn exited_dsh_session_with_history_still_follows_migration() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let heartbeat: Publication =
            serde_json::from_value(json!({"runtime":"gui","boot_id":"gui-boot","sessions":[]})).unwrap();
        ctx.runtimes.publish(&ctx, heartbeat).unwrap();
        let dto = json!({"status":"idle","session_uuid":"uuid-1","native_thread_id":"thread-1","cwd":"/tmp"});
        let events = vec![json!({"key":"m1","kind":"message","payload":{"id":"m1","role":"user","text":"hello","source_kind":"user"}})];
        let id = ctx.runtimes
            .publish(&ctx, projection("dsh", "dsh-boot", "session-1", dto.clone(), events))
            .unwrap()["sessions"][0]["id"]
            .as_u64()
            .unwrap();
        let mut retired = dto;
        retired["status"] = json!("exited");
        ctx.runtimes
            .publish(&ctx, projection("dsh", "dsh-boot", "session-1", retired, vec![]))
            .unwrap();
        let successor = tokio::spawn({
            let ctx = ctx.clone();
            async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                let live = projection(
                    "gui",
                    "gui-boot",
                    "gui:1:1",
                    json!({"status":"idle","session_uuid":"uuid-1","native_thread_id":"thread-1","native_process_id":std::process::id(),"cwd":"/tmp"}),
                    vec![],
                );
                ctx.runtimes.publish(&ctx, live).unwrap()["sessions"][0]["id"]
                    .as_u64()
                    .unwrap()
            }
        });
        let target = tokio::time::timeout(
            Duration::from_secs(5),
            ctx.runtimes.resolve_command_target(id, "input"),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(target, successor.await.unwrap());
    }

    /// Mode changes are emitted on every Claude tool call; rejecting them
    /// failed every publication and left mobile commands unclaimed.
    #[tokio::test]
    async fn publication_accepts_every_forwarded_event_kind() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let events: Vec<_> = EVENT_KINDS
            .iter()
            .enumerate()
            .map(|(i, kind)| json!({"key":format!("k:{i}"),"kind":kind,"payload":{"mode":"bypassPermissions"}}))
            .collect();
        let publication: Publication = serde_json::from_value(json!({"runtime":"gui","boot_id":"gui-1","sessions":[{"session_id":"gui:1:1","dto":{"status":"idle","backend_key":"claude"},"events":events}]})).unwrap();
        ctx.runtimes.publish(&ctx, publication).unwrap();
        let rejected: Publication = serde_json::from_value(json!({"runtime":"gui","boot_id":"gui-1","sessions":[{"session_id":"gui:1:1","dto":{},"events":[{"key":"x","kind":"pty_bytes","payload":{}}]}]})).unwrap();
        assert!(ctx.runtimes.publish(&ctx, rejected).is_err());
    }

    #[tokio::test]
    async fn durable_identity_history_and_receipts_survive_runtime_and_backend_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runtime.sqlite");
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&path).unwrap();
        let mut bus = ctx.bus.subscribe();
        let first = ctx.runtimes.publish(&ctx, publication("boot-1")).unwrap();
        let id = first["sessions"][0]["id"].as_u64().unwrap();
        assert!(id > FIRST_RUNTIME_ID);
        assert_eq!(bus.try_recv().unwrap().r#type, "session.created");
        assert_eq!(bus.try_recv().unwrap().payload["text"], "hello");
        ctx.runtimes.publish(&ctx, publication("boot-1")).unwrap();
        assert!(bus.try_recv().is_err());
        let request_ctx = ctx.clone();
        let request = tokio::spawn(async move {
            request_ctx
                .runtimes
                .command(id, "input", json!({"text":"from phone"}), "command-1")
                .await
        });
        let commands = loop {
            let commands = ctx.runtimes.claim("dsh", "boot-1").unwrap();
            if !commands["commands"].as_array().unwrap().is_empty() {
                break commands;
            };
            tokio::task::yield_now().await
        };
        assert_eq!(commands["commands"][0]["session_id"], "session-1");
        assert!(ctx.runtimes.claim("dsh", "boot-1").unwrap()["commands"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(ctx
            .runtimes
            .settle("other", "boot-1", "command-1", json!({"value":true}))
            .is_err());
        ctx.runtimes
            .settle(
                "dsh",
                "boot-1",
                "command-1",
                json!({"value":{"accepted":true}}),
            )
            .unwrap();
        assert_eq!(request.await.unwrap().unwrap()["accepted"], true);
        ctx.runtimes.release("dsh", "boot-1").unwrap();
        assert_eq!(
            ctx.runtimes
                .command(id, "input", json!({"text":"from phone"}), "command-1")
                .await
                .unwrap()["accepted"],
            true
        );
        ctx.runtimes.publish(&ctx, publication("boot-1")).unwrap();
        assert!(ctx
            .runtimes
            .publish(&ctx, publication("competing-owner"))
            .is_err());
        assert!(ctx
            .runtimes
            .command(id, "input", json!({"text":"different"}), "command-1")
            .await
            .is_err());
        let history = ctx.runtimes.history(id, 0, 100).unwrap();
        assert_eq!(history.len(), 1);
        let timestamp = history[0].ts;
        drop(ctx);
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&path).unwrap();
        assert_eq!(
            ctx.runtimes.publish(&ctx, publication("boot-2")).unwrap()["sessions"][0]["id"],
            id
        );
        assert_eq!(ctx.runtimes.history(id, 0, 100).unwrap()[0].ts, timestamp);
        assert_eq!(
            ctx.runtimes
                .command(id, "input", json!({"text":"from phone"}), "command-1")
                .await
                .unwrap()["accepted"],
            true
        );
        assert!(ctx.runtimes.claim("dsh", "boot-1").is_err());
    }

    #[tokio::test]
    async fn only_failed_dsh_creation_can_recover_after_a_new_host_boot() {
        for kind in ["create_session", "input"] {
            let root = tempfile::tempdir().unwrap();
            let ctx = crate::build_test_ctx(Default::default(), "test".into());
            ctx.runtimes.open(&root.path().join("runtime.sqlite")).unwrap();
            ctx.runtimes.publish(&ctx, publication("old")).unwrap();
            let first_ctx = ctx.clone();
            let first = tokio::spawn(async move { first_ctx.runtimes.request("dsh", None, kind, json!({}), "recover-request").await });
            loop {
                if !ctx.runtimes.claim("dsh", "old").unwrap()["commands"].as_array().unwrap().is_empty() { break; }
                tokio::task::yield_now().await;
            }
            ctx.runtimes.settle("dsh", "old", "recover-request", json!({"error":"fixture creation failed"})).unwrap();
            assert!(first.await.unwrap().is_err());
            assert!(ctx.runtimes.request("dsh", None, kind, json!({}), "recover-request").await.is_err());
            ctx.runtimes.release("dsh", "old").unwrap();
            ctx.runtimes.publish(&ctx, publication("new")).unwrap();
            if kind == "input" {
                assert!(ctx.runtimes.request("dsh", None, kind, json!({}), "recover-request").await.is_err());
                assert!(ctx.runtimes.claim("dsh", "new").unwrap()["commands"].as_array().unwrap().is_empty());
                continue;
            }
            let retry_ctx = ctx.clone();
            let retry = tokio::spawn(async move { retry_ctx.runtimes.request("dsh", None, kind, json!({}), "recover-request").await });
            loop {
                if !ctx.runtimes.claim("dsh", "new").unwrap()["commands"].as_array().unwrap().is_empty() { break; }
                tokio::task::yield_now().await;
            }
            ctx.runtimes.settle("dsh", "new", "recover-request", json!({"value":{"id":42,"runtime_session_id":"same-session"}})).unwrap();
            assert_eq!(retry.await.unwrap().unwrap()["runtime_session_id"], "same-session");
            assert_eq!(ctx.runtimes.request("dsh", None, kind, json!({}), "recover-request").await.unwrap()["runtime_session_id"], "same-session");
        }
    }

    #[tokio::test]
    async fn dispatch_create_recovers_published_identity_when_runtime_settle_was_lost() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runtime.sqlite");
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&path).unwrap();
        let boot = "test-boot";
        ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": boot, "sessions": [],
        })).unwrap()).unwrap();
        let key = "dispatch-runtime-fixture";
        let payload = json!({"backend_key": "codex", "cwd": dir.path(), "publish_empty_session": true});
        let native_id = format!("mobile-open-{:x}", Sha256::digest(key.as_bytes()));
        let request = {
            let ctx = ctx.clone();
            let payload = payload.clone();
            tokio::spawn(async move { ctx.runtimes.request("dsh", None, "create_session", payload, key).await })
        };
        let claimed = ctx.runtimes.claim_wait("dsh", boot, Duration::from_secs(5)).await.unwrap();
        assert_eq!(claimed["commands"][0]["id"], key);
        let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": boot, "sessions": [{
                "session_id": native_id,
                "dto": {"runtime_backend_key": "dsh:codex-profile", "cwd": dir.path()},
                "events": [],
            }],
        })).unwrap()).unwrap();
        request.abort();
        let _ = request.await;
        drop(ctx);

        let restarted = crate::build_test_ctx(Default::default(), "test".into());
        restarted.runtimes.open(&path).unwrap();
        let receipt = restarted.runtimes.request("dsh", None, "create_session", payload, key).await.unwrap();
        assert_eq!(receipt["runtime_session_id"], native_id);
        assert_eq!(receipt["id"], published["sessions"][0]["id"]);
        assert_eq!(restarted.runtimes.claim("dsh", boot).unwrap()["commands"], json!([]));
    }

    #[tokio::test]
    async fn malformed_dsh_creation_receipts_recover_only_on_a_new_boot() {
        for receipt in [json!({}), json!({"value":null}), json!({"value":{}}), json!({"value":{"id":42}})] {
            let root = tempfile::tempdir().unwrap();
            let ctx = crate::build_test_ctx(Default::default(), "test".into());
            ctx.runtimes.open(&root.path().join("runtime.sqlite")).unwrap();
            ctx.runtimes.publish(&ctx, publication("old")).unwrap();
            let first_ctx = ctx.clone();
            let first = tokio::spawn(async move { first_ctx.runtimes.request("dsh", None, "create_session", json!({}), "same-create").await });
            loop {
                if !ctx.runtimes.claim("dsh", "old").unwrap()["commands"].as_array().unwrap().is_empty() { break }
                tokio::task::yield_now().await;
            }
            ctx.runtimes.settle("dsh", "old", "same-create", receipt).unwrap();
            assert!(first.await.unwrap().is_err());
            assert!(ctx.runtimes.request("dsh", None, "create_session", json!({}), "same-create").await.is_err());
            assert!(ctx.runtimes.claim("dsh", "old").unwrap()["commands"].as_array().unwrap().is_empty());
            ctx.runtimes.release("dsh", "old").unwrap();
            ctx.runtimes.publish(&ctx, publication("new")).unwrap();
            let retry_ctx = ctx.clone();
            let retry = tokio::spawn(async move { retry_ctx.runtimes.request("dsh", None, "create_session", json!({}), "same-create").await });
            loop {
                let commands = ctx.runtimes.claim("dsh", "new").unwrap();
                if !commands["commands"].as_array().unwrap().is_empty() {
                    assert_eq!(commands["commands"][0]["id"], "same-create"); break
                }
                tokio::task::yield_now().await;
            }
            let value = json!({"id":42,"runtime_session_id":"same-native-session"});
            ctx.runtimes.settle("dsh", "new", "same-create", json!({"value":value})).unwrap();
            assert_eq!(retry.await.unwrap().unwrap(), value);
            assert_eq!(ctx.runtimes.request("dsh", None, "create_session", json!({}), "same-create").await.unwrap(), value);
            assert!(ctx.runtimes.claim("dsh", "new").unwrap()["commands"].as_array().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn queued_commands_expire_without_being_claimed_or_replayed() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes
            .open(&root.path().join("runtime.sqlite"))
            .unwrap();
        let published = ctx.runtimes.publish(&ctx, publication("owner")).unwrap();
        let id = published["sessions"][0]["id"].as_u64().unwrap();
        let requester = ctx.clone();
        let request = tokio::spawn(async move {
            requester
                .runtimes
                .command(id, "input", json!({"text":"expired"}), "expired-command")
                .await
        });
        loop {
            let found=ctx.runtimes.db.lock().as_ref().unwrap().execute("UPDATE runtime_commands SET body=json_set(body,'$.expires_at',0) WHERE id='expired-command'",[]).unwrap();
            if found > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(ctx.runtimes.claim("dsh", "owner").unwrap()["commands"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(request
            .await
            .unwrap()
            .unwrap_err()
            .to_string()
            .contains("expired"));
        assert!(ctx.runtimes.claim("dsh", "owner").unwrap()["commands"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn a_new_host_boot_settles_what_the_previous_host_left_claimed() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes
            .open(&root.path().join("runtime.sqlite"))
            .unwrap();
        let id = ctx.runtimes.publish(&ctx, publication("old")).unwrap()["sessions"][0]["id"]
            .as_u64()
            .unwrap();
        let requester = ctx.clone();
        let pending = tokio::spawn(async move {
            requester
                .runtimes
                .command(id, "input", json!({"text":"typed before the restart"}), "claimed-input")
                .await
        });
        let claimed = ctx.runtimes.claim_wait("dsh", "old", Duration::from_secs(5)).await.unwrap();
        assert_eq!(claimed["commands"][0]["id"], "claimed-input");
        ctx.runtimes.release("dsh", "old").unwrap();
        ctx.runtimes.publish(&ctx, publication("new")).unwrap();

        // The requester is released at once with the unknown outcome, not
        // after its own timeout, and nothing is left for the new Host to claim.
        let error = pending.await.unwrap().unwrap_err().to_string();
        assert!(error.contains(CLAIMED_UNCONFIRMED), "{error}");
        assert!(ctx.runtimes.claim("dsh", "new").unwrap()["commands"].as_array().unwrap().is_empty());
        // The same identity reads that receipt: an input may already have run, so it is never replayed.
        let retry = ctx
            .runtimes
            .command(id, "input", json!({"text":"typed before the restart"}), "claimed-input")
            .await
            .unwrap_err()
            .to_string();
        assert!(retry.contains(CLAIMED_UNCONFIRMED), "{retry}");
        assert!(ctx.runtimes.claim("dsh", "new").unwrap()["commands"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn invalid_publication_rolls_back_metadata_and_events() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes
            .open(&dir.path().join("runtime.sqlite"))
            .unwrap();
        let mut input = publication("boot");
        input.sessions[0].events[0].kind = "pty_bytes".into();
        assert!(ctx.runtimes.publish(&ctx, input).is_err());
        assert!(ctx.runtimes.snapshots().is_empty());
    }

    #[tokio::test]
    async fn session_liveness_classifies_failed_dsh_rows_without_affecting_active_or_non_dsh() {
        for status in ["idle", "failed", "error"] {
            assert_eq!(
                SessionLiveness::classify(
                    &json!({"runtime": "dsh", "status": status, "cold_stamp": "stamp-1"}),
                    false,
                ),
                SessionLiveness::Cold,
                "dsh {status} with cold_stamp must be Cold",
            );
            assert_eq!(
                SessionLiveness::classify(&json!({"runtime": "dsh", "status": status}), false),
                SessionLiveness::Parked,
                "dsh {status} without cold_stamp must be Parked",
            );
            assert_eq!(
                SessionLiveness::classify(
                    &json!({"runtime": "dsh", "status": status, "cold_stamp": "stamp-1"}),
                    true,
                ),
                SessionLiveness::Backfill,
                "dsh {status} during cold replay must be Backfill",
            );
        }
        assert!(!SessionLiveness::Cold.holds_checkout());
        assert!(!SessionLiveness::Backfill.holds_checkout());
        assert!(SessionLiveness::Parked.holds_checkout());
        assert!(SessionLiveness::Live.holds_checkout());

        for status in ["busy", "running", "waiting", "awaiting", "starting"] {
            for backfill in [false, true] {
                assert_eq!(
                    SessionLiveness::classify(
                        &json!({"runtime": "dsh", "status": status, "cold_stamp": "stale-stamp"}),
                        backfill,
                    ),
                    SessionLiveness::Live,
                    "active dsh status {status} (backfill={backfill}) must stay Live",
                );
            }
        }
        assert_eq!(
            SessionLiveness::classify(&json!({"runtime": "dsh", "status": "exited"}), false),
            SessionLiveness::Cold,
        );

        for runtime in ["gui", "headless"] {
            for status in ["idle", "failed", "error", "busy", "running", "waiting", "starting"] {
                for backfill in [false, true] {
                    assert_eq!(
                        SessionLiveness::classify(
                            &json!({"runtime": runtime, "status": status, "cold_stamp": "stamp-1"}),
                            backfill,
                        ),
                        SessionLiveness::Live,
                        "non-dsh ({runtime}) status {status} must stay Live",
                    );
                }
            }
            assert_eq!(
                SessionLiveness::classify(&json!({"runtime": runtime, "status": "exited"}), false),
                SessionLiveness::Cold,
            );
        }

        // End-to-end publication and persisted legacy SQLite row healing.
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();

        let replay = uuid::Uuid::new_v4().to_string();
        let published = ctx
            .runtimes
            .publish(
                &ctx,
                serde_json::from_value(json!({
                    "runtime": "dsh",
                    "boot_id": "boot-liveness",
                    "sessions": [
                        {
                            "session_id": "failed-cold",
                            "dto": {"title": "Failed cold", "status": "failed", "cold_stamp": "s-1"},
                            "events": [],
                        },
                        {
                            "session_id": "failed-parked",
                            "dto": {"title": "Failed parked", "status": "failed"},
                            "events": [],
                        },
                        {
                            "session_id": "failed-backfill",
                            "dto": {
                                "title": "Failed backfill",
                                "status": "failed",
                                "dsh_history_replay": {"id": replay, "start": true, "finish": false, "cold": true},
                            },
                            "events": [],
                        },
                    ],
                }))
                .unwrap(),
            )
            .unwrap();
        let ids: Vec<u64> = published["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_u64().unwrap())
            .collect();
        assert_eq!(ctx.runtimes.snapshot(ids[0]).unwrap()["liveness"], "cold");
        assert_eq!(ctx.runtimes.snapshot(ids[1]).unwrap()["liveness"], "parked");
        assert_eq!(ctx.runtimes.snapshot(ids[2]).unwrap()["liveness"], "backfill");

        // Simulate a historical persisted row written before this fix with stale `"liveness": "live"`
        // that DSH skips republishing on restart because `cold_stamp` is unchanged.
        {
            let guard = ctx.runtimes.db.lock();
            guard
                .as_ref()
                .unwrap()
                .execute(
                    "UPDATE runtime_sessions SET dto=?2 WHERE id=?1",
                    params![
                        ids[0],
                        json!({
                            "id": ids[0],
                            "runtime": "dsh",
                            "runtime_session_id": "failed-cold",
                            "title": "Failed cold",
                            "status": "failed",
                            "cold_stamp": "s-1",
                            "liveness": "live",
                        })
                        .to_string(),
                    ],
                )
                .unwrap();
        }
        ctx.runtimes.invalidate_session_cache();
        assert_eq!(ctx.runtimes.snapshot(ids[0]).unwrap()["liveness"], "cold");
        let rows = ctx.runtimes.published_rows();
        let (_, cold_dto) = rows.iter().find(|(id, _)| *id == ids[0]).unwrap();
        assert_eq!(cold_dto["liveness"], "cold");
        let (_, backfill_dto) = rows.iter().find(|(id, _)| *id == ids[2]).unwrap();
        assert_eq!(backfill_dto["liveness"], "backfill");
    }
}
