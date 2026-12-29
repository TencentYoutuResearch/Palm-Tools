//! Automatic retention for `runtime_events`.
//!
//! Every published runtime event stays queryable for the configured retention
//! window. Older rows are copied into a dated archive (full payload, plus the
//! session-id mapping) before anything is deleted, and the archived row count
//! is verified inside the same transaction as the DELETE. A failed pass leaves
//! the online database untouched and records the error for the next pass.
//!
//! This runs on a slow background interval, never on the startup path: the
//! archive/delete is done on a separate connection with a busy timeout so a
//! loaded workbench is never blocked by our mutexes.

#[path = "runtime_archive.rs"]
mod archive;
pub use archive::archive_reader;

use anyhow::{bail, Context, Result};
use chrono::Local;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}, sync::Arc, time::Duration};

/// First pass after start, then the steady interval. Both are outside startup.
pub const MAINTENANCE_DELAY: Duration = Duration::from_secs(5 * 60);
pub const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(15 * 60);
const ARCHIVE_BATCH_ROWS: i64 = 4096;
const MAINTENANCE_BUSY_TIMEOUT: Duration = Duration::from_millis(50);
const CHECKPOINT_MIN_BYTES: u64 = 64 * 1024 * 1024;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const VACUUM_MIN_RECLAIM_PERCENT: u64 = 15;
const VACUUM_MIN_INTERVAL_MS: u64 = 7 * DAY_MS;
const ARCHIVE_GENERATOR: &str = "kode-bridge/runtime_retention";
const STATE_FILE: &str = "runtime-retention-state.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Policy {
    pub enabled: bool,
    pub retention_days: u64,
    pub archive_max_bytes: u64,
    pub archive_total_cap_bytes: u64,
    pub archive_prune_enabled: bool,
}
impl Policy {
    pub fn from_settings(s: &crate::messaging::IntegrationSettings) -> Self {
        Self {
            enabled: s.runtime_events_retention_enabled,
            retention_days: s.runtime_events_retention_days,
            archive_max_bytes: s.runtime_events_archive_max_bytes,
            archive_total_cap_bytes: s.runtime_events_archive_total_cap_bytes,
            archive_prune_enabled: s.runtime_events_archive_prune_enabled,
        }
    }
    pub fn validate(&self) -> Result<()> {
        if !(1..=3650).contains(&self.retention_days) {
            bail!("runtime_events_retention_days must be between 1 and 3650");
        }
        if !(64 * 1024 * 1024..=8 * 1024 * 1024 * 1024).contains(&self.archive_max_bytes) {
            bail!("runtime_events_archive_max_bytes must be between 64MiB and 8GiB");
        }
        if self.archive_total_cap_bytes != 0 && self.archive_total_cap_bytes < self.archive_max_bytes {
            bail!("runtime_events_archive_total_cap_bytes must be 0 (unlimited) or at least archive_max_bytes");
        }
        Ok(())
    }
    pub fn cutoff(&self, now_ms: u64) -> u64 {
        now_ms.saturating_sub(self.retention_days.saturating_mul(DAY_MS))
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub last_vacuum_ms: u64,
    #[serde(default)]
    pub last_success_ms: u64,
    #[serde(default)]
    pub last_error: Option<String>,
}
impl State {
    fn load(dir: &Path) -> Self {
        fs::read(dir.join(STATE_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }
    fn save(&self, dir: &Path) -> Result<()> {
        fs::create_dir_all(dir)?;
        let tmp = dir.join(format!("{}.{}.tmp", STATE_FILE, std::process::id()));
        fs::write(&tmp, serde_json::to_vec(self)?)?;
        fs::rename(tmp, dir.join(STATE_FILE))?;
        Ok(())
    }
}

fn data_dir() -> PathBuf {
    dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("kode")
}
fn archive_dir() -> PathBuf { data_dir().join("archives") }
fn sql_quote(value: &str) -> String { format!("'{}'", value.replace('\'', "''")) }

fn open_source(path: &Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(MAINTENANCE_BUSY_TIMEOUT)?;
    Ok(db)
}

/// Archive an age-ordered batch of expired events, verify the copy, then delete exactly the
/// verified rows. A full batch or a day-old backlog triggers archival.
pub fn archive_expired(db: &mut Connection, dir: &Path, policy: &Policy, now_ms: u64) -> Result<Value> {
    let cutoff = policy.cutoff(now_ms);
    let (count, oldest): (i64, i64) = db.query_row(
        "SELECT count(*), COALESCE(min(ts), 0) FROM (SELECT ts FROM runtime_events WHERE ts < ?1 ORDER BY ts LIMIT ?2)",
        params![cutoff as i64, ARCHIVE_BATCH_ROWS], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    // Flush small backlogs once a day past the retention boundary.
    if count == 0 || (count < ARCHIVE_BATCH_ROWS && oldest >= cutoff.saturating_sub(DAY_MS) as i64) {
        return Ok(json!({"cutoff_ms": cutoff, "expired": count, "archived": 0, "deleted": 0, "archive": null}));
    }
    fs::create_dir_all(dir)?;
    let staged = tempfile::Builder::new().prefix(".runtime-events-").suffix(".sqlite").tempfile_in(dir)?;
    let name = staged.path().file_stem().unwrap().to_string_lossy();
    let path = dir.join(format!("workbench.runtime-events-{}-{}.sqlite", Local::now().format("%Y%m%d"), name.trim_start_matches(".runtime-events-")));
    db.execute_batch(&format!("ATTACH DATABASE {} AS archive", sql_quote(&staged.path().to_string_lossy())))?;
    let result = archive_and_delete(db, &staged, &path, cutoff);
    let detach = db.execute_batch("DETACH DATABASE archive");
    let report = result?;
    detach?;
    Ok(report)
}

fn archive_and_delete(db: &mut Connection, staged: &tempfile::NamedTempFile, path: &Path, cutoff: u64) -> Result<Value> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS archive.runtime_events(cursor INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS archive.runtime_sessions(id INTEGER PRIMARY KEY, runtime TEXT NOT NULL, native_id TEXT NOT NULL, dto TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS archive.runtime_events_ts ON runtime_events(ts);",
    )?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO archive.runtime_events(cursor, session_id, event_key, kind, payload, ts)
         SELECT cursor, session_id, event_key, kind, payload, ts FROM main.runtime_events WHERE ts < ?1 ORDER BY ts, cursor LIMIT ?2",
        params![cutoff as i64, ARCHIVE_BATCH_ROWS],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO archive.runtime_sessions(id, runtime, native_id, dto)
         SELECT id, runtime, native_id, dto FROM main.runtime_sessions
         WHERE id IN (SELECT DISTINCT session_id FROM archive.runtime_events)", [],
    )?;
    verify_archive(&tx, cutoff, inserted)?;
    tx.commit()?;
    staged.as_file().sync_all()?;
    // Keep a durable archive before deleting online rows. Revalidate after
    // reacquiring the writer lock because another writer may have changed them.
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    verify_archive(&tx, cutoff, inserted)?;
    let (min_ts, max_ts): (i64, i64) = tx.query_row(
        "SELECT COALESCE(min(ts),0), COALESCE(max(ts),0) FROM archive.runtime_events", [], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let manifest = json!({
        "generator": ARCHIVE_GENERATOR,
        "rows_missing": 0,
        "expired": inserted,
        "inserted": inserted,
        "ts_min": min_ts,
        "ts_max": max_ts,
        "cutoff_ms": cutoff,
        "source": "workbench.runtime.sqlite",
        "archive": path.to_string_lossy(),
    });
    let manifest_file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    serde_json::to_writer_pretty(manifest_file.as_file(), &manifest)?;
    manifest_file.as_file().sync_all()?;
    let deleted = tx.execute(
        "DELETE FROM main.runtime_events WHERE cursor IN (SELECT cursor FROM archive.runtime_events)",
        [],
    )?;
    anyhow::ensure!(deleted == inserted, "archive/delete count mismatch");
    // Publish the verified archive before committing the online deletion.
    // A publication failure rolls back the deletion and drops the staging file.
    fs::hard_link(staged.path(), path)?;
    if let Err(error) = manifest_file.persist_noclobber(path.with_extension("json")) {
        let _ = fs::remove_file(path);
        return Err(error.into());
    }
    #[cfg(unix)]
    let commit = fs::File::open(path.parent().unwrap()).and_then(|dir| dir.sync_all())
        .map_err(anyhow::Error::from).and_then(|()| tx.commit().map_err(Into::into));
    #[cfg(not(unix))]
    let commit = tx.commit().map_err(anyhow::Error::from);
    if let Err(error) = commit {
        let _ = fs::remove_file(path.with_extension("json"));
        let _ = fs::remove_file(path);
        return Err(error);
    }
    let bytes = fs::metadata(path)?.len();
    Ok(json!({"cutoff_ms": cutoff, "expired": inserted, "archived": inserted, "deleted": deleted, "archive": path.to_string_lossy(), "archive_bytes": bytes}))
}

fn verify_archive(db: &Connection, cutoff: u64, expected: usize) -> Result<()> {
    let (archived, matching): (usize, usize) = db.query_row(
        "WITH selected AS (
           SELECT * FROM main.runtime_events WHERE ts < ?1 ORDER BY ts, cursor LIMIT ?2
         )
         SELECT count(*), count(a.cursor) FROM selected e
         LEFT JOIN archive.runtime_events a ON e.cursor = a.cursor AND e.ts = a.ts
           AND e.session_id = a.session_id AND e.event_key = a.event_key
           AND e.kind = a.kind AND e.payload = a.payload",
        params![cutoff as i64, ARCHIVE_BATCH_ROWS], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    anyhow::ensure!(archived == expected && matching == expected, "archive verification failed");
    Ok(())
}

// Try once per maintenance pass. Readers or writers can defer truncation
// without making the maintenance connection wait on their locks.
fn checkpoint_wal(db: &Connection) -> Result<bool> {
    db.busy_timeout(Duration::ZERO)?;
    let result = db.query_row("PRAGMA main.wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0));
    db.busy_timeout(MAINTENANCE_BUSY_TIMEOUT)?;
    Ok(result? == 0)
}

/// VACUUM only when at least 15% of the file is a free list and a week has
/// passed since the last one; it is never on the startup path.
pub fn maybe_vacuum(db: &Connection, path: &Path, state: &mut State, now_ms: u64) -> Result<bool> {
    if now_ms.saturating_sub(state.last_vacuum_ms) < VACUUM_MIN_INTERVAL_MS {
        return Ok(false);
    }
    let freelist: i64 = db.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
    let page_size: i64 = db.query_row("PRAGMA page_size", [], |r| r.get(0))?;
    let size = fs::metadata(path)?.len() as i64;
    if size == 0 || (freelist * page_size) as u64 * 100 < size as u64 * VACUUM_MIN_RECLAIM_PERCENT {
        return Ok(false);
    }
    db.execute_batch("VACUUM")?;
    state.last_vacuum_ms = now_ms;
    Ok(true)
}

/// Total size of archives we generated. Over the cap we only warn unless the
/// explicit prune switch is on; the switch never touches manual archives.
fn manifest_path(path: &Path) -> PathBuf {
    if path.extension().is_some_and(|e| e == "zst") {
        path.with_extension("").with_extension("json")
    } else { path.with_extension("json") }
}

fn enforce_archive_cap(dir: &Path, policy: &Policy) -> Result<u64> {
    let mut cache = ARCHIVE_INDEX.lock().unwrap_or_else(|error| error.into_inner());
    let stamp = fs::metadata(dir)?.modified()?;
    if cache.as_ref().is_none_or(|(path, time, _)| path != dir || *time != stamp) {
        *cache = Some((dir.to_owned(), stamp, scan_archives(dir)?));
    }
    let files = &mut cache.as_mut().unwrap().2;
    let mut total = files.iter().map(|file| file.bytes).sum::<u64>();
    let cutoff = std::time::SystemTime::now() - Duration::from_secs(90 * 86400);
    let mut count = files.len();
    let over_bytes = |bytes| policy.archive_total_cap_bytes != 0 && bytes > policy.archive_total_cap_bytes;
    if policy.archive_prune_enabled {
        files.sort_by_key(|file| file.modified);
        files.retain(|file| {
            if file.modified >= cutoff && count <= 256 && !over_bytes(total) { return true; }
            if fs::remove_file(&file.path).is_err() { return true; }
            let _ = fs::remove_file(manifest_path(&file.path));
            total -= file.bytes;
            count -= 1;
            false
        });
    }
    if over_bytes(total) || count > 256 || files.iter().any(|file| file.modified < cutoff) {
        tracing::warn!(total, count, "runtime event archives exceed retention limits");
    }
    Ok(total)
}

struct ArchiveEntry {
    path: PathBuf,
    bytes: u64,
    modified: std::time::SystemTime,
}

type ArchiveIndex = (PathBuf, std::time::SystemTime, Vec<ArchiveEntry>);
static ARCHIVE_INDEX: std::sync::Mutex<Option<ArchiveIndex>> = std::sync::Mutex::new(None);

fn scan_archives(dir: &Path) -> Result<Vec<ArchiveEntry>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir)?.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !name.starts_with("workbench.runtime-events-") || !(name.ends_with(".sqlite") || name.ends_with(".sqlite.zst")) || !entry.file_type()?.is_file() { continue }
        let manifest = manifest_path(&path);
        if manifest.is_symlink() { continue }
        let ours = fs::read(&manifest)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|value| value["generator"] == ARCHIVE_GENERATOR);
        if !ours { continue }
        let info = entry.metadata()?;
        files.push(ArchiveEntry { path, bytes: info.len(), modified: info.modified()? });
    }
    Ok(files)
}

// Preserve explicit legacy overrides, including unlimited and disabled pruning.
fn effective_policy(settings: &crate::messaging::IntegrationSettings, raw: &Value) -> Policy {
    let mut policy = Policy::from_settings(settings);
    if raw.get("runtime_events_retention_days").is_none() { policy.retention_days = 14; }
    if raw.get("runtime_events_archive_total_cap_bytes").is_none() {
        policy.archive_total_cap_bytes = policy.archive_max_bytes.max(512 * 1024 * 1024);
    }
    if raw.get("runtime_events_archive_prune_enabled").is_none() { policy.archive_prune_enabled = true; }
    policy
}

/// One background pass. Returns a small JSON report for tracing.
pub fn maintain(hub: &Arc<crate::messaging::Hub>, db_path: &Path) -> Result<Value> {
    let settings = crate::messaging::integration_settings(hub)?;
    if db_path == data_dir().join("workbench.runtime.sqlite") && db_path.is_absolute() {
        crate::disk_maintenance::maintain(&crate::messaging::worktrees::effective_root_dir(&settings));
    }
    let raw = hub.store.document("integrations")?;
    let snapshot = if raw["value"].is_null() { Default::default() }
        else { serde_json::from_value(raw["value"].clone())? };
    let policy = effective_policy(&snapshot, &raw["value"]);
    policy.validate()?;
    if !policy.enabled {
        return Ok(json!({"skipped": "disabled"}));
    }
    let dir = archive_dir();
    fs::create_dir_all(&dir)?;
    anyhow::ensure!(!dir.is_symlink(), "unexpected archive symlink");
    let lock = fs::OpenOptions::new().create(true).append(true).open(dir.join(".maintenance.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let mut state = State::load(&dir);
    let now = crate::now_ms();
    let mut db = open_source(db_path).context("runtime event database unavailable")?;
    let mut report = archive_expired(&mut db, &dir, &policy, now)
        .or_else(|error| {
            state.last_error = Some(error.to_string());
            let _ = state.save(&dir);
            Err(error)
        })?;
    if let Some(path) = report["archive"].as_str().map(PathBuf::from) {
        match archive::compress(&path) {
            Ok(dest) => {
                report["archive_bytes"] = json!(fs::metadata(&dest)?.len());
                report["archive"] = json!(dest);
                let manifest = manifest_path(&dest);
                let mut value: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
                value["archive"] = json!(dest);
                let tmp = tempfile::NamedTempFile::new_in(&dir)?;
                serde_json::to_writer_pretty(tmp.as_file(), &value)?;
                tmp.persist(manifest)?;
            }
            Err(error) => tracing::warn!(%error, "runtime archive compression failed"),
        }
    }
    // Defer the full rewrite when there is an archive backlog.
    let deleted = report["deleted"].as_i64().unwrap_or_default();
    let vacuumed = deleted != ARCHIVE_BATCH_ROWS && maybe_vacuum(&db, db_path, &mut state, now)?;
    report["vacuumed"] = json!(vacuumed);
    let mut wal = db_path.as_os_str().to_os_string();
    wal.push("-wal");
    let large_wal = fs::metadata(Path::new(&wal)).is_ok_and(|info| info.len() >= CHECKPOINT_MIN_BYTES);
    if large_wal || deleted > 0 || vacuumed {
        report["wal_truncated"] = json!(checkpoint_wal(&db)?);
    }
    report["archive_total_bytes"] = json!(enforce_archive_cap(&dir, &policy)?);
    state.last_success_ms = now;
    state.last_error = None;
    state.save(&dir)?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn missing_settings_get_new_defaults_but_explicit_overrides_win() {
        let settings = crate::messaging::IntegrationSettings::default();
        let defaults = effective_policy(&settings, &Value::Null);
        assert_eq!(defaults.retention_days, 14);
        assert_eq!(defaults.archive_total_cap_bytes, 512 << 20);
        assert!(defaults.archive_prune_enabled);
        let explicit = effective_policy(&settings, &serde_json::to_value(&settings).unwrap());
        assert_eq!(explicit, Policy::from_settings(&settings));
    }

    #[test]
    fn cap_prunes_oldest_owned_archive_across_formats() {
        let dir = tempfile::tempdir().unwrap();
        let mut policy = policy();
        policy.archive_prune_enabled = true;
        policy.archive_total_cap_bytes = 4;
        for (index, suffix) in ["sqlite.zst", "sqlite"].iter().enumerate() {
            let path = dir.path().join(format!("workbench.runtime-events-{index}.{suffix}"));
            fs::write(&path, b"data").unwrap();
            // Windows requires write access to update file timestamps.
            fs::OpenOptions::new().write(true).open(&path).unwrap()
                .set_modified(std::time::SystemTime::now() - Duration::from_secs(10 - index as u64)).unwrap();
            fs::write(manifest_path(&path), json!({"generator":ARCHIVE_GENERATOR}).to_string()).unwrap();
        }
        let unknown = dir.path().join("workbench.runtime-events-other.sqlite");
        fs::write(&unknown, b"keep").unwrap();
        assert_eq!(enforce_archive_cap(dir.path(), &policy).unwrap(), 4);
        assert!(!dir.path().join("workbench.runtime-events-0.sqlite.zst").exists());
        assert!(unknown.exists());
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workbench.runtime.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE runtime_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(session_id,event_key));
             CREATE INDEX runtime_events_ts ON runtime_events(ts);
             CREATE TABLE runtime_sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, runtime TEXT NOT NULL, native_id TEXT NOT NULL, dto TEXT NOT NULL);
             INSERT INTO runtime_sessions VALUES(1,'dsh','native-1','{}');",
        ).unwrap();
        (dir, path, db)
    }
    fn add(db: &Connection, cursor: i64, ts: i64) {
        db.execute("INSERT INTO runtime_events(cursor, session_id, event_key, kind, payload, ts) VALUES(?1, 1, ?2, 'message', '{}', ?3)",
            params![cursor, format!("k{}", cursor), ts]).unwrap();
    }
    fn policy() -> Policy {
        Policy { enabled: true, retention_days: 30, archive_max_bytes: 64 * 1024 * 1024, archive_total_cap_bytes: 0, archive_prune_enabled: false }
    }
    fn count(db: &Connection) -> i64 {
        db.query_row("SELECT count(*) FROM runtime_events", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn archive_count_must_match_delete_count() {
        let (dir, _, mut db) = fixture();
        let now = 100 * DAY_MS;
        let cutoff = policy().cutoff(now);
        add(&db, 1, (cutoff - DAY_MS - 1000) as i64);
        add(&db, 2, (cutoff - DAY_MS - 500) as i64);
        add(&db, 3, (cutoff + 1) as i64);
        let report = archive_expired(&mut db, &dir.path().join("archives"), &policy(), now).unwrap();
        assert_eq!(report["expired"], 2);
        assert_eq!(report["deleted"], 2);
        assert_eq!(count(&db), 1, "only expired rows are deleted");
        let archive = PathBuf::from(report["archive"].as_str().unwrap());
        let copy = Connection::open(&archive).unwrap();
        assert_eq!(copy.query_row("SELECT count(*) FROM runtime_events", [], |r| r.get::<_, i64>(0)).unwrap(), 2);
        assert_eq!(copy.query_row("SELECT count(*) FROM runtime_sessions", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert!(archive.with_extension("json").exists(), "manifest written before DELETE");
    }

    #[test]
    fn a_failed_archive_leaves_the_online_database_intact() {
        let (dir, _, mut db) = fixture();
        let now = 100 * DAY_MS;
        add(&db, 1, (policy().cutoff(now) - DAY_MS - 10) as i64);
        // An unwritable archive location makes ATTACH fail.
        let blocked = dir.path().join("missing-parent-is-a-file");
        fs::write(&blocked, b"not a directory").unwrap();
        let result = archive_expired(&mut db, &blocked.join("archives"), &policy(), now);
        assert!(result.is_err());
        assert_eq!(count(&db), 1, "no rows deleted on failure");
    }

    #[test]
    fn retention_boundary_is_strict_and_repeated_passes_are_idempotent() {
        let (dir, _, mut db) = fixture();
        let now = 100 * DAY_MS;
        let cutoff = policy().cutoff(now);
        add(&db, 1, cutoff as i64);      // exactly at the boundary is retained
        add(&db, 2, (cutoff - DAY_MS - 1) as i64);
        let archives = dir.path().join("archives");
        let first = archive_expired(&mut db, &archives, &policy(), now).unwrap();
        assert_eq!(first["expired"], 1);
        let second = archive_expired(&mut db, &archives, &policy(), now).unwrap();
        assert_eq!(second["expired"], 0);
        assert_eq!(count(&db), 1);
        let archive = PathBuf::from(first["archive"].as_str().unwrap());
        let copy = Connection::open(&archive).unwrap();
        assert_eq!(copy.query_row("SELECT count(*) FROM runtime_events", [], |r| r.get::<_, i64>(0)).unwrap(), 1, "no duplicate archive rows");
    }

    #[test]
    fn retention_batches_expired_events_and_preserves_recent_history() {
        let (dir, _, mut db) = fixture();
        let now = 100 * DAY_MS;
        let cutoff = policy().cutoff(now) as i64;
        let tx = db.transaction().unwrap();
        for cursor in 1..=ARCHIVE_BATCH_ROWS + 1 {
            add(&tx, cursor, cutoff - DAY_MS as i64 - 1);
        }
        add(&tx, ARCHIVE_BATCH_ROWS + 2, cutoff);
        tx.commit().unwrap();
        let archives = dir.path().join("archives");
        let first = archive_expired(&mut db, &archives, &policy(), now).unwrap();
        assert_eq!(first["deleted"], ARCHIVE_BATCH_ROWS);
        assert_eq!(count(&db), 2);
        let second = archive_expired(&mut db, &archives, &policy(), now).unwrap();
        assert_eq!(second["deleted"], 1);
        assert_eq!(db.query_row("SELECT ts FROM runtime_events", [], |row| row.get::<_, i64>(0)).unwrap(), cutoff);
    }

    #[test]
    fn small_recent_backlog_waits_and_failed_delete_leaves_no_archive() {
        let (dir, _, mut db) = fixture();
        let now = 100 * DAY_MS;
        let cutoff = policy().cutoff(now);
        let archives = dir.path().join("archives");
        add(&db, 1, (cutoff - 1) as i64);
        assert_eq!(archive_expired(&mut db, &archives, &policy(), now).unwrap()["deleted"], 0);
        assert!(!archives.exists());
        db.execute_batch("CREATE TRIGGER fail_delete BEFORE DELETE ON runtime_events BEGIN SELECT RAISE(ABORT, 'fixture'); END;").unwrap();
        assert!(archive_expired(&mut db, &archives, &policy(), now + DAY_MS).is_err());
        assert_eq!(count(&db), 1);
        assert_eq!(fs::read_dir(archives).unwrap().count(), 0);
    }

    #[test]
    fn wal_truncation_defers_to_a_reader_and_retries() {
        let (_dir, path, db) = fixture();
        let reader = Connection::open(&path).unwrap();
        reader.execute_batch("BEGIN").unwrap();
        assert_eq!(count(&reader), 0);
        add(&db, 1, 1);
        assert!(!checkpoint_wal(&db).unwrap());
        reader.execute_batch("COMMIT").unwrap();
        assert!(checkpoint_wal(&db).unwrap());
        assert_eq!(fs::metadata(path.with_extension("sqlite-wal")).unwrap().len(), 0);
        assert_eq!(count(&db), 1);
    }

    #[test]
    fn vacuum_requires_both_reclaim_and_cooldown() {
        let (_dir, path, db) = fixture();
        for cursor in 1..500 { add(&db, cursor, 1) }
        db.execute("DELETE FROM runtime_events", []).unwrap();
        let mut state = State { last_vacuum_ms: 100 * DAY_MS - VACUUM_MIN_INTERVAL_MS + 1, ..Default::default() };
        assert!(!maybe_vacuum(&db, &path, &mut state, 100 * DAY_MS).unwrap(), "inside the 7 day cooldown");
        state.last_vacuum_ms = 100 * DAY_MS - VACUUM_MIN_INTERVAL_MS;
        assert!(maybe_vacuum(&db, &path, &mut state, 100 * DAY_MS).unwrap(), "large free list crosses 15%");
        assert_eq!(state.last_vacuum_ms, 100 * DAY_MS);
        let (_dir2, path2, db2) = fixture();
        add(&db2, 1, 1);
        let mut state2 = State::default();
        assert!(!maybe_vacuum(&db2, &path2, &mut state2, 100 * DAY_MS).unwrap(), "small free list stays below 15%");
    }

    #[test]
    fn settings_validation_rejects_unreasonable_retention() {
        assert!(policy().validate().is_ok());
        let mut p = policy();
        p.retention_days = 0;
        assert!(p.validate().is_err());
        let mut p = policy();
        p.archive_max_bytes = 1024;
        assert!(p.validate().is_err());
        assert_eq!(policy().cutoff(100 * DAY_MS), 70 * DAY_MS);
    }
}
