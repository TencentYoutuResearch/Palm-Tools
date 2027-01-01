//! Token usage ledger (账本): durable `设备 × CLI × 模型` token totals, per hour
//! for the most recent 30 days and per day before that, one SQLite file per
//! calendar year, so usage history survives the CLIs' own transcript cleanup.
//!
//! Layout under `<data_dir>/kode/usage/`:
//! - `ledger-<year>.sqlite`: `hour_usage` and `day_usage` rows of that year.
//! - `ledger-state.sqlite`: `sources`, one watermark row per usage file, and `meta`.
//!
//! Ingest is idempotent. Every usage file keeps a watermark (how many bytes
//! were booked and a hash of those bytes). A later scan books only what was
//! appended after it; a rewritten file falls back to the growth of its totals
//! per Agent and model. Usage requests return the ledger rows plus the tail of
//! each file that is not booked yet, so nothing is counted twice.
//!
//! A pass runs off the startup path on the retention cadence. One exclusive
//! file lock and one `BEGIN IMMEDIATE` transaction cover the whole pass, which
//! keeps commits atomic across every attached year file.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::{Datelike, Local, TimeZone, Timelike};
use fs2::FileExt;
use kode_core::session::backend::{UsageBucket, UsageEvent, UsageMode, UsageSource};
use rusqlite::types::Value;
use rusqlite::{params, Connection, OpenFlags, Transaction, TransactionBehavior};
use serde::Serialize;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const HOUR_MS: i64 = 3_600_000;
/// Hour rows older than this are merged into day rows.
pub const HOUR_RETENTION_MS: i64 = 30 * DAY_MS;
/// First pass after start, then the steady interval; both are off the startup path.
pub const MAINTENANCE_DELAY: Duration = Duration::from_secs(60);
pub const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// Watermarks of files that stayed missing this long, and stopped changing 60
/// days before that, are dropped; a file that returns is booked again as new.
const PRUNE_AFTER_MS: u64 = 30 * DAY_MS as u64;
const PRUNE_MTIME_MS: i64 = 60 * DAY_MS;
const STATE_FILE: &str = "ledger-state.sqlite";
const LOCK_FILE: &str = "ledger.lock";
const DEVICE: &str = "local";
const SCHEMA_VERSION: i64 = 1;
const ROW_COLUMNS: [&str; 5] = ["input", "output", "cached", "total", "requests"];
const STATE_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS sources(
    key TEXT PRIMARY KEY, path TEXT NOT NULL, len INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
    bytes INTEGER NOT NULL, hash INTEGER NOT NULL, snapshot INTEGER NOT NULL, totals TEXT NOT NULL,
    seen_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)";

/// One usage file found by the directory walk that feeds a pass.
pub struct PassFile {
    pub path: PathBuf,
    pub source: &'static dyn UsageSource,
    pub len: u64,
    pub mtime_ms: Option<i64>,
}

/// What a pass did, for tracing and the `meta` table.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PassReport {
    pub files: usize,
    pub scanned: usize,
    pub booked_sources: usize,
    pub hour_rows: usize,
    pub day_rows: usize,
    pub merged_hours: usize,
    pub pruned_sources: usize,
    pub undated: usize,
    pub skipped: Option<&'static str>,
}

/// Ledger rows of one source file, as the usage request path sees them.
#[derive(Debug, Clone)]
pub struct SourceState {
    pub path: PathBuf,
    pub len: u64,
    pub mtime_ms: i64,
    /// Bytes of the file that are booked.
    pub bytes: u64,
    /// Hash of the first `bytes` bytes.
    pub hash: u64,
    /// Snapshot sources are compared by totals instead of by bytes.
    pub snapshot: bool,
    /// Everything booked from this file, per Agent and model.
    pub totals: HashMap<(String, String), UsageBucket>,
    pub seen_ms: u64,
}

#[derive(Debug, Default)]
pub struct LedgerView {
    pub sources: HashMap<String, SourceState>,
}

/// A ledger row handed to the usage snapshot.
#[derive(Debug, Clone, Copy)]
pub enum LedgerRow<'a> {
    Hour {
        at_ms: i64,
        backend: &'a str,
        model: &'a str,
        usage: &'a UsageBucket,
    },
    Day {
        day: &'a str,
        backend: &'a str,
        model: &'a str,
        usage: &'a UsageBucket,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Bucket {
    Hour(i64),
    Day(String),
}

/// Stable ledger key of a usage file; survives a rollout being compressed.
pub fn source_key(source: &dyn UsageSource, path: &Path) -> String {
    format!("{}:{}", source.usage_key(), source.usage_source_id(path))
}

fn local_time(timestamp_ms: i64) -> Option<chrono::DateTime<Local>> {
    let valid = Local.timestamp_millis_opt(timestamp_ms);
    valid.single().or_else(|| valid.earliest())
}

/// Local hour start of a timestamp, in epoch milliseconds.
pub fn hour_start_ms(timestamp_ms: i64) -> i64 {
    local_time(timestamp_ms)
        .and_then(|at| at.with_minute(0)?.with_second(0)?.with_nanosecond(0))
        .map(|at| at.timestamp_millis())
        .unwrap_or_else(|| timestamp_ms.div_euclid(HOUR_MS) * HOUR_MS)
}

/// Local calendar day of a timestamp, `YYYY-MM-DD`.
pub fn day_key(timestamp_ms: i64) -> String {
    local_time(timestamp_ms)
        .map(|at| at.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn year_of(timestamp_ms: i64) -> i32 {
    local_time(timestamp_ms).map(|at| at.year()).unwrap_or(1970)
}

fn year_path(dir: &Path, year: i32) -> PathBuf {
    dir.join(format!("ledger-{year}.sqlite"))
}

fn alias(year: i32) -> String {
    format!("y{year}")
}

fn ledger_years(dir: &Path) -> Vec<i32> {
    let mut years: Vec<i32> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path
                .file_name()?
                .to_str()?
                .strip_prefix("ledger-")?
                .strip_suffix(".sqlite")?;
            name.parse().ok()
        })
        .collect();
    years.sort_unstable();
    years.dedup();
    years
}

/// A stamp that changes whenever a pass commits.
fn file_stamp(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .map(|meta| {
            let modified = meta
                .modified()
                .ok()
                .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|at| at.as_nanos())
                .unwrap_or(0);
            (meta.len() as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (modified as u64)
        })
        .unwrap_or(0)
}

fn encode_totals(totals: &HashMap<(String, String), UsageBucket>) -> String {
    let mut map = serde_json::Map::with_capacity(totals.len());
    for ((backend, model), bucket) in totals {
        map.insert(
            format!("{backend}\u{1f}{model}"),
            serde_json::json!([
                bucket.input,
                bucket.output,
                bucket.cached,
                bucket.total,
                bucket.requests
            ]),
        );
    }
    serde_json::Value::Object(map).to_string()
}

fn decode_totals(text: &str) -> HashMap<(String, String), UsageBucket> {
    let mut totals = HashMap::new();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return totals;
    };
    for (key, numbers) in value.as_object().into_iter().flatten() {
        let Some((backend, model)) = key.split_once('\u{1f}') else {
            continue;
        };
        let number = |index: usize| numbers.get(index).and_then(|n| n.as_u64()).unwrap_or(0);
        totals.insert(
            (backend.to_string(), model.to_string()),
            UsageBucket {
                input: number(0),
                output: number(1),
                cached: number(2),
                total: number(3),
                requests: number(4),
            },
        );
    }
    totals
}

fn add_bucket(total: &mut UsageBucket, add: &UsageBucket) {
    total.input = total.input.saturating_add(add.input);
    total.output = total.output.saturating_add(add.output);
    total.cached = total.cached.saturating_add(add.cached);
    total.total = total.total.saturating_add(add.total);
    total.requests = total.requests.saturating_add(add.requests);
}

fn totals_of(events: &[UsageEvent]) -> HashMap<(String, String), UsageBucket> {
    let mut totals: HashMap<(String, String), UsageBucket> = HashMap::new();
    for event in events {
        add_bucket(
            totals
                .entry((event.backend.clone(), event.model.clone()))
                .or_default(),
            &event.usage,
        );
    }
    totals
}

/// The events of a snapshot source whose tokens are not booked yet, newest
/// first. A lifetime counter yields a slice of its total at the event's time;
/// additive rows come out whole.
/// A fallback row (Codex thread index) whose session was booked from its own
/// rollout must not be counted again.
pub(crate) fn fallback_is_booked(
    event: &UsageEvent,
    sources: &HashMap<String, SourceState>,
) -> bool {
    event
        .session_id
        .as_ref()
        .is_some_and(|id| sources.contains_key(&format!("{}:{id}", event.backend)))
}

pub(crate) fn snapshot_delta(
    events: &[UsageEvent],
    booked: &HashMap<(String, String), UsageBucket>,
) -> Vec<UsageEvent> {
    let mut need: HashMap<(String, String), u64> = HashMap::new();
    for ((backend, model), bucket) in totals_of(events) {
        let outstanding = bucket.total.saturating_sub(
            booked
                .get(&(backend.clone(), model.clone()))
                .map(|b| b.total)
                .unwrap_or(0),
        );
        if outstanding > 0 {
            need.insert((backend, model), outstanding);
        }
    }
    let mut order: Vec<usize> = (0..events.len()).collect();
    order.sort_by_key(|index| (events[*index].timestamp_ms.unwrap_or(i64::MIN), *index));
    let mut selected = Vec::new();
    for index in order.into_iter().rev() {
        let event = &events[index];
        let key = (event.backend.clone(), event.model.clone());
        let Some(outstanding) = need.get_mut(&key) else {
            continue;
        };
        let take = (*outstanding).min(event.usage.total);
        let whole = take == event.usage.total;
        let scale = |value: u64| {
            if whole {
                value
            } else {
                (value as u128 * take as u128 / event.usage.total as u128) as u64
            }
        };
        let mut selected_event = event.clone();
        selected_event.usage = UsageBucket {
            input: scale(event.usage.input),
            output: scale(event.usage.output),
            cached: scale(event.usage.cached),
            total: take,
            requests: if whole { event.usage.requests } else { 0 },
        };
        selected.push(selected_event);
        *outstanding -= take;
        if *outstanding == 0 {
            need.remove(&key);
        }
    }
    selected
}

#[derive(Debug, Default)]
struct Pending {
    /// `(year, bucket, backend, model)` of rows to add.
    rows: HashMap<(i32, Bucket, String, String), UsageBucket>,
    states: Vec<(String, SourceState)>,
    seen: Vec<(String, u64)>,
    /// Records with a timestamp no CLI can have produced (before 2000 or after
    /// next year); they would only create junk year files.
    undated: usize,
}

/// Ledger years a record may belong to.
fn sane_year(year: i32, now_ms: u64) -> bool {
    (2000..=year_of(now_ms as i64) + 1).contains(&year)
}

impl Pending {
    fn book(
        &mut self,
        backend: &str,
        model: &str,
        usage: &UsageBucket,
        at_ms: i64,
        horizon_ms: i64,
        now_ms: u64,
    ) {
        let year = year_of(at_ms);
        if !sane_year(year, now_ms) {
            self.undated += 1;
            return;
        }
        let bucket = if at_ms < horizon_ms {
            Bucket::Day(day_key(at_ms))
        } else {
            Bucket::Hour(hour_start_ms(at_ms))
        };
        add_bucket(
            self.rows
                .entry((year, bucket, backend.to_string(), model.to_string()))
                .or_default(),
            usage,
        );
    }
}

fn open_state(dir: &Path) -> Result<Connection> {
    fs::create_dir_all(dir)?;
    let db = Connection::open(dir.join(STATE_FILE))?;
    db.busy_timeout(Duration::from_secs(2))?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        bail!("usage ledger state schema {version} is newer than this build understands");
    }
    // Rollback journals keep a multi-file commit atomic; WAL would not.
    db.execute_batch("PRAGMA journal_mode=DELETE")?;
    db.execute_batch(STATE_SCHEMA)?;
    db.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(db)
}

fn year_schema(alias: &str) -> String {
    format!(
        "CREATE TABLE IF NOT EXISTS {alias}.hour_usage(hour_ms INTEGER NOT NULL, device TEXT NOT NULL, backend TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL, total INTEGER NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY(hour_ms, device, backend, model)) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS {alias}.day_usage(day TEXT NOT NULL, device TEXT NOT NULL, backend TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL, total INTEGER NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY(day, device, backend, model)) WITHOUT ROWID"
    )
}

fn open_year(dir: &Path, year: i32) -> Option<Connection> {
    let path = year_path(dir, year);
    if !path.is_file() {
        return None;
    }
    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let _ = db.busy_timeout(Duration::from_millis(250));
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    (version <= SCHEMA_VERSION && version >= 1).then_some(db)
}

fn load_sources(db: &Connection) -> Result<HashMap<String, SourceState>> {
    let mut query = db.prepare(
        "SELECT key, path, len, mtime_ms, bytes, hash, snapshot, totals, seen_ms FROM sources",
    )?;
    let rows = query.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, i64>(8)?,
        ))
    })?;
    let mut sources = HashMap::new();
    for row in rows.flatten() {
        let (key, path, len, mtime_ms, bytes, hash, snapshot, totals, seen_ms) = row;
        sources.insert(
            key.clone(),
            SourceState {
                // Most sources are named by their path; an empty column means "as in the key".
                path: if path.is_empty() {
                    PathBuf::from(key.split_once(':').map(|(_, id)| id).unwrap_or_default())
                } else {
                    PathBuf::from(path)
                },
                len: len as u64,
                mtime_ms,
                bytes: bytes as u64,
                hash: hash as u64,
                snapshot: snapshot != 0,
                totals: decode_totals(&totals),
                seen_ms: seen_ms as u64,
            },
        );
    }
    Ok(sources)
}

fn load_view(dir: &Path) -> LedgerView {
    let view = LedgerView::default();
    let Ok(db) =
        Connection::open_with_flags(dir.join(STATE_FILE), OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return view;
    };
    match load_sources(&db) {
        Ok(sources) => LedgerView { sources },
        Err(_) => view,
    }
}

fn read_hour_rows(
    db: &Connection,
    since_ms: i64,
    until_ms: i64,
) -> Result<Vec<(i64, String, String, UsageBucket)>> {
    let mut query = db.prepare(&format!(
        "SELECT hour_ms, backend, model, {} FROM hour_usage WHERE hour_ms + {HOUR_MS} > ?1 AND hour_ms <= ?2",
        ROW_COLUMNS.join(", ")
    ))?;
    let rows = query.query_map(params![since_ms, until_ms], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, read_bucket(row)?))
    })?;
    Ok(rows.flatten().collect())
}

fn read_day_rows(
    db: &Connection,
    first_day: &str,
    last_day: &str,
) -> Result<Vec<(String, String, String, UsageBucket)>> {
    let mut query = db.prepare(&format!(
        "SELECT day, backend, model, {} FROM day_usage WHERE day >= ?1 AND day <= ?2",
        ROW_COLUMNS.join(", ")
    ))?;
    let rows = query.query_map(params![first_day, last_day], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, read_bucket(row)?))
    })?;
    Ok(rows.flatten().collect())
}

fn read_bucket(row: &rusqlite::Row<'_>) -> rusqlite::Result<UsageBucket> {
    Ok(UsageBucket {
        input: row.get::<_, i64>(3)? as u64,
        output: row.get::<_, i64>(4)? as u64,
        cached: row.get::<_, i64>(5)? as u64,
        total: row.get::<_, i64>(6)? as u64,
        requests: row.get::<_, i64>(7)? as u64,
    })
}

/// `(table, key column)` of an attached year file.
fn target(hour: bool) -> (&'static str, &'static str) {
    if hour {
        ("hour_usage", "hour_ms")
    } else {
        ("day_usage", "day")
    }
}

/// Insert or add a row in `hour_usage`/`day_usage` of an attached year file.
fn upsert(
    db: &Connection,
    alias: &str,
    hour: bool,
    first: Value,
    backend: &str,
    model: &str,
    bucket: &UsageBucket,
) -> Result<usize> {
    let (table, column) = target(hour);
    let sql = format!(
        "INSERT INTO {alias}.{table}({column}, device, backend, model, {}) VALUES (?1, '{DEVICE}', ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT({column}, device, backend, model) DO UPDATE SET input = input + excluded.input, output = output + excluded.output, cached = cached + excluded.cached, total = total + excluded.total, requests = requests + excluded.requests",
        ROW_COLUMNS.join(", ")
    );
    Ok(db.execute(
        &sql,
        params![
            first,
            backend,
            model,
            bucket.input as i64,
            bucket.output as i64,
            bucket.cached as i64,
            bucket.total as i64,
            bucket.requests as i64
        ],
    )?)
}

/// Move every expired hour row into the day rows of the same year file and
/// delete it in the same transaction, so a crash never doubles a day.
fn rollup_year(tx: &Transaction<'_>, alias: &str, cutoff_ms: i64) -> Result<usize> {
    let mut expired: Vec<(i64, String, String, UsageBucket)> = Vec::new();
    {
        let mut query = tx.prepare(&format!(
            "SELECT hour_ms, backend, model, {} FROM {alias}.hour_usage WHERE hour_ms < ?1",
            ROW_COLUMNS.join(", ")
        ))?;
        let rows = query.query_map([cutoff_ms], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, read_bucket(row)?))
        })?;
        expired.extend(rows.flatten());
    }
    let mut days: BTreeMap<(String, String, String), UsageBucket> = BTreeMap::new();
    for (hour_ms, backend, model, bucket) in &expired {
        add_bucket(
            days.entry((day_key(*hour_ms), backend.clone(), model.clone()))
                .or_default(),
            bucket,
        );
    }
    for ((day, backend, model), bucket) in days {
        upsert(tx, alias, false, day.into(), &backend, &model, &bucket)?;
    }
    let deleted = tx.execute(
        &format!("DELETE FROM {alias}.hour_usage WHERE hour_ms < ?1"),
        [cutoff_ms],
    )?;
    if deleted != expired.len() {
        bail!(
            "hour rollup deleted {deleted} rows but merged {}",
            expired.len()
        );
    }
    Ok(deleted)
}

/// Merge expired hour rows in every attached year file.
fn rollup_all(tx: &Transaction<'_>, years: &[i32], now_ms: u64) -> Result<usize> {
    let mut merged = 0usize;
    for year in years {
        merged += rollup_year(tx, &alias(*year), now_ms as i64 - HOUR_RETENTION_MS)?;
    }
    Ok(merged)
}

/// Drop watermarks of files that have been gone long enough. Never while the
/// walk was cut short: a file missing from a truncated listing still exists.
fn prune(
    tx: &Transaction<'_>,
    sources: &HashMap<String, SourceState>,
    present: &HashSet<String>,
    complete: bool,
    now_ms: u64,
) -> Result<usize> {
    if !complete {
        return Ok(0);
    }
    let gone: Vec<&String> = sources
        .iter()
        .filter(|(key, state)| {
            !present.contains(*key)
                && now_ms.saturating_sub(state.seen_ms) >= PRUNE_AFTER_MS
                && now_ms as i64 - state.mtime_ms >= PRUNE_MTIME_MS
        })
        .map(|(key, _)| key)
        .collect();
    let mut pruned = 0usize;
    for key in &gone {
        pruned += tx.execute("DELETE FROM sources WHERE key = ?1", [key])?;
    }
    Ok(pruned)
}

fn bump_generation(tx: &Transaction<'_>, now_ms: u64, report: &PassReport) -> Result<()> {
    let generation: i64 = tx
        .query_row(
            "SELECT value FROM meta WHERE key = 'generation'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    for (key, value) in [
        ("generation", (generation + 1).to_string()),
        ("last_pass_ms", now_ms.to_string()),
        ("last_report", serde_json::to_string(report)?),
    ] {
        tx.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
    }
    Ok(())
}

/// Calendar day of a timestamp in the viewer's zone.
fn viewer_day(at_ms: i64, timezone_offset_minutes: Option<i32>) -> String {
    crate::model_usage::bucket_key(at_ms, "month", timezone_offset_minutes).unwrap_or_default()
}

pub struct Ledger {
    dir: PathBuf,
    view: Mutex<Option<(u64, Arc<LedgerView>)>>,
    running: AtomicBool,
}

impl Ledger {
    /// A ledger rooted at `dir` (tests pass a temporary directory).
    pub fn at(dir: PathBuf) -> Self {
        Self {
            dir,
            view: Mutex::new(None),
            running: AtomicBool::new(false),
        }
    }

    /// The ledger of this device, unless `KODE_USAGE_LEDGER=0` disables it or
    /// `KODE_USAGE_LEDGER_DIR` moves it.
    pub fn global() -> Option<&'static Ledger> {
        static LEDGER: OnceLock<Option<Ledger>> = OnceLock::new();
        LEDGER
            .get_or_init(|| {
                if std::env::var_os("KODE_USAGE_LEDGER").is_some_and(|value| value == "0") {
                    return None;
                }
                let dir = std::env::var_os("KODE_USAGE_LEDGER_DIR")
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from)
                    .or_else(|| dirs::data_dir().map(|dir| dir.join("kode").join("usage")))?;
                Some(Ledger::at(dir))
            })
            .as_ref()
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Changes whenever a pass commits; usage caches key on it.
    pub fn stamp(&self) -> u64 {
        file_stamp(&self.dir.join(STATE_FILE))
    }

    /// Watermarks of every known source, reloaded after each commit.
    pub fn view(&self) -> Arc<LedgerView> {
        let mut cached = self.view.lock().unwrap_or_else(|err| err.into_inner());
        let stamp = self.stamp();
        if let Some((seen, view)) = cached.as_ref() {
            if *seen == stamp {
                return view.clone();
            }
        }
        let view = Arc::new(load_view(&self.dir));
        *cached = Some((stamp, view.clone()));
        view
    }

    /// Ledger rows of `[since_ms, until_ms]`, folded into a usage snapshot
    /// through `merge`. Day rows take their calendar day in the viewer zone.
    pub fn add_usage(
        &self,
        since_ms: Option<i64>,
        until_ms: i64,
        timezone_offset_minutes: Option<i32>,
        mut merge: impl FnMut(LedgerRow<'_>),
    ) -> usize {
        let mut rows = 0usize;
        let first_year = since_ms.map(year_of).unwrap_or(i32::MIN);
        let last_year = year_of(until_ms);
        let first_day = since_ms
            .map(|at| viewer_day(at, timezone_offset_minutes))
            .unwrap_or_default();
        let last_day = viewer_day(until_ms, timezone_offset_minutes);
        for year in ledger_years(&self.dir) {
            if year < first_year || year > last_year {
                continue;
            }
            let Some(db) = open_year(&self.dir, year) else {
                continue;
            };
            // A request never waits for a damaged ledger file: it answers with
            // what it could read and logs the rest.
            match read_hour_rows(&db, since_ms.unwrap_or(i64::MIN), until_ms) {
                Ok(hours) => {
                    for (at_ms, backend, model, usage) in hours {
                        merge(LedgerRow::Hour {
                            at_ms,
                            backend: &backend,
                            model: &model,
                            usage: &usage,
                        });
                        rows += 1;
                    }
                }
                Err(error) => tracing::debug!(%year, %error, "usage ledger hour rows unreadable"),
            }
            match read_day_rows(&db, &first_day, &last_day) {
                Ok(days) => {
                    for (day, backend, model, usage) in days {
                        merge(LedgerRow::Day {
                            day: &day,
                            backend: &backend,
                            model: &model,
                            usage: &usage,
                        });
                        rows += 1;
                    }
                }
                Err(error) => tracing::debug!(%year, %error, "usage ledger day rows unreadable"),
            }
        }
        rows
    }

    /// Book every new usage record into the ledger and merge expired hour rows.
    pub fn run_pass(&self, now_ms: u64, files: &[PassFile], complete: bool) -> Result<PassReport> {
        let dir = &self.dir;
        fs::create_dir_all(dir)?;
        // One writer at a time across processes; another holder means its pass
        // is already booking the same files.
        let lock = File::create(dir.join(LOCK_FILE))?;
        if FileExt::try_lock_exclusive(&lock).is_err() {
            return Ok(PassReport {
                skipped: Some("busy"),
                ..Default::default()
            });
        }
        let horizon_ms = now_ms as i64 - HOUR_RETENTION_MS;
        let mut db = open_state(dir)?;
        let mut sources = load_sources(&db)?;
        let mut pending = Pending::default();
        let mut present: HashSet<String> = HashSet::new();
        let mut report = PassReport {
            files: files.len(),
            ..Default::default()
        };
        for file in files {
            let key = source_key(file.source, &file.path);
            let mtime_ms = file.mtime_ms.unwrap_or(0);
            if let Some(state) = sources.get_mut(&key) {
                if state.len == file.len && state.mtime_ms == mtime_ms && state.path == file.path {
                    // Unchanged since it was booked.
                    if now_ms.saturating_sub(state.seen_ms) >= DAY_MS as u64 {
                        state.seen_ms = now_ms;
                        pending.seen.push((key.clone(), now_ms));
                    }
                    present.insert(key);
                    continue;
                }
            }
            let before = sources.get(&key).cloned();
            let checkpoint = before
                .as_ref()
                .filter(|state| !state.snapshot)
                .map(|state| state.bytes);
            let mut events = Vec::new();
            let scan = match file.source.scan_usage_file(
                &file.path,
                file.mtime_ms,
                checkpoint,
                &mut |event| events.push(event),
            ) {
                Ok(scan) => scan,
                Err(error) => {
                    // Unreadable right now; nothing is booked and nothing changes.
                    tracing::debug!(path = %file.path.display(), %error, "usage ledger could not read a file");
                    present.insert(key);
                    continue;
                }
            };
            let snapshot = file.source.usage_mode(&file.path) == UsageMode::Snapshot;
            if snapshot {
                // A fallback row must not count a rollout that is booked separately.
                events.retain(|event| !fallback_is_booked(event, &sources));
            }
            report.scanned += 1;
            let mut state = before.unwrap_or_else(|| SourceState {
                path: PathBuf::new(),
                len: 0,
                mtime_ms: 0,
                bytes: 0,
                hash: 0,
                snapshot,
                totals: HashMap::new(),
                seen_ms: now_ms,
            });
            // The booked prefix is intact: only records appended after the
            // watermark are new. Anything else is a rewrite, measured by the
            // growth of the file's totals per Agent and model.
            let appended = !state.snapshot
                && state.bytes <= scan.bytes
                && (state.bytes == 0 || scan.checkpoint_hash == Some(state.hash));
            let mut fresh: Vec<UsageEvent> = Vec::new();
            if appended {
                fresh.extend(
                    events
                        .iter()
                        .filter(|event| event.offset > state.bytes)
                        .cloned(),
                );
            } else {
                fresh.extend(snapshot_delta(&events, &state.totals));
            }
            for event in &fresh {
                let at_ms = event
                    .timestamp_ms
                    .or(file.mtime_ms)
                    .unwrap_or(now_ms as i64);
                pending.book(
                    &event.backend,
                    &event.model,
                    &event.usage,
                    at_ms,
                    horizon_ms,
                    now_ms,
                );
                add_bucket(
                    state
                        .totals
                        .entry((event.backend.clone(), event.model.clone()))
                        .or_default(),
                    &event.usage,
                );
            }
            if !appended {
                state.totals = totals_of(&events);
            }
            // Most sources are named by their path; skip storing it twice.
            state.path = if Path::new(&file.source.usage_source_id(&file.path)) == file.path {
                PathBuf::new()
            } else {
                file.path.clone()
            };
            state.len = file.len;
            state.mtime_ms = mtime_ms;
            state.bytes = scan.bytes;
            state.hash = scan.hash;
            state.seen_ms = now_ms;
            pending.states.push((key.clone(), state.clone()));
            sources.insert(key.clone(), state);
            present.insert(key);
        }
        report.booked_sources = pending.states.len();
        let touched: HashSet<i32> = pending.rows.keys().map(|(year, ..)| *year).collect();
        let mut years = ledger_years(dir);
        for year in &touched {
            if !years.contains(year) {
                years.push(*year);
            }
        }
        years.sort_unstable();
        for year in &years {
            let alias = alias(*year);
            // The path may contain quotes (a project directory named `it's`).
            let quoted = year_path(dir, *year).to_string_lossy().replace('\'', "''");
            db.execute_batch(&format!("ATTACH DATABASE '{quoted}' AS {alias}"))?;
            let version: i64 =
                db.query_row(&format!("PRAGMA {alias}.user_version"), [], |row| {
                    row.get(0)
                })?;
            if version > SCHEMA_VERSION {
                bail!("usage ledger {year} uses a newer schema than this build understands");
            }
            if touched.contains(year) {
                db.execute_batch(&year_schema(&alias))?;
            }
            if version == 0 {
                db.execute_batch(&format!("PRAGMA {alias}.user_version = {SCHEMA_VERSION}"))?;
            }
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut hour_rows = 0usize;
        let mut day_rows = 0usize;
        for ((year, bucket, backend, model), usage) in &pending.rows {
            match bucket {
                Bucket::Hour(at_ms) => {
                    upsert(
                        &tx,
                        &alias(*year),
                        true,
                        (*at_ms).into(),
                        backend,
                        model,
                        usage,
                    )?;
                    hour_rows += 1;
                }
                Bucket::Day(day) => {
                    upsert(
                        &tx,
                        &alias(*year),
                        false,
                        day.clone().into(),
                        backend,
                        model,
                        usage,
                    )?;
                    day_rows += 1;
                }
            }
        }
        for (key, state) in &pending.states {
            tx.execute(
                "INSERT OR REPLACE INTO sources(key, path, len, mtime_ms, bytes, hash, snapshot, totals, seen_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    key,
                    state.path.to_string_lossy(),
                    state.len as i64,
                    state.mtime_ms,
                    state.bytes as i64,
                    state.hash as i64,
                    state.snapshot as i64,
                    encode_totals(&state.totals),
                    state.seen_ms as i64
                ],
            )?;
        }
        for (key, seen_ms) in &pending.seen {
            tx.execute(
                "UPDATE sources SET seen_ms = ?1 WHERE key = ?2",
                params![seen_ms, key],
            )?;
        }
        report.merged_hours = rollup_all(&tx, &years, now_ms)?;
        report.pruned_sources = prune(&tx, &sources, &present, complete, now_ms)?;
        report.undated = pending.undated;
        bump_generation(&tx, now_ms, &report)?;
        tx.commit()?;
        for year in years {
            let _ = db.execute_batch(&format!("DETACH DATABASE {}", alias(year)));
        }
        report.hour_rows = hour_rows;
        report.day_rows = day_rows;
        report.undated = pending.undated;
        FileExt::unlock(&lock)?;
        Ok(report)
    }

    /// One pass over this device's usage files.
    pub fn run_scheduled_pass(&'static self) -> Result<PassReport> {
        if self.running.swap(true, Ordering::AcqRel) {
            return Ok(PassReport {
                skipped: Some("running"),
                ..Default::default()
            });
        }
        struct Running<'a>(&'a AtomicBool);
        impl Drop for Running<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let _running = Running(&self.running);
        let home = dirs::home_dir().context("home directory is unavailable")?;
        let (files, complete) = crate::model_usage::pass_files(&home);
        self.run_pass(crate::now_ms(), &files, complete)
    }
}

/// Session-attributed usage read from the same `.jsonl` files the ledger
/// ingests. ACP and DSH usage rows carry `session_id` plus a unique
/// `generation_id`, so a finished turn can be attached to the PA evaluation
/// ledger without adding a session column to the hourly/daily totals.
#[derive(Debug, Default, Clone)]
pub struct SessionTurnUsage {
    pub usage: UsageBucket,
    pub generations: Vec<String>,
}

/// Root of the `.jsonl` usage files (the `KodeUsageLedger` source).
pub fn usage_source_dir() -> Option<PathBuf> {
    std::env::var_os("KODE_USAGE_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".kode/usage")))
}

fn session_usage_row(
    row: &serde_json::Value,
    session_id: &str,
    since_ms: i64,
    booked: &HashSet<String>,
    out: &mut SessionTurnUsage,
) {
    if (row["session_id"].as_str() != Some(session_id) && !row["local_id"].as_u64().is_some_and(|id| id.to_string() == session_id))
        || row["timestamp"].as_i64().is_none_or(|at| at < since_ms)
    {
        return;
    }
    let generation = row["generation_id"].as_str().unwrap_or_default().to_owned();
    if generation.is_empty() || booked.contains(&generation) || out.generations.contains(&generation) {
        return;
    }
    let number = |key: &str| row[key].as_u64().unwrap_or(0);
    let cached = number("cached_tokens");
    let input = number("input_tokens").max(cached);
    let output = number("output_tokens");
    let total = number("total_tokens").max(input.saturating_add(output));
    if total == 0 {
        return;
    }
    out.usage.input = out.usage.input.saturating_add(input);
    out.usage.output = out.usage.output.saturating_add(output);
    out.usage.cached = out.usage.cached.saturating_add(cached);
    out.usage.total = out.usage.total.saturating_add(total);
    out.usage.requests = out.usage.requests.saturating_add(1);
    out.generations.push(generation);
}

/// Accumulate the unbooked usage rows of one session since `since_ms`. Bounded
/// tail reads keep the turn-end hook off the CLI's hot path.
pub fn session_turn_usage(session_id: &str, since_ms: i64, booked: &HashSet<String>) -> SessionTurnUsage {
    let mut out = SessionTurnUsage::default();
    let Some(dir) = usage_source_dir() else { return out };
    let Ok(entries) = fs::read_dir(&dir) else { return out };
    const TAIL_BYTES: u64 = 256 * 1024;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else { continue };
        let start = meta.len().saturating_sub(TAIL_BYTES);
        let Ok(file) = File::open(&path) else { continue };
        use std::io::{Read, Seek, SeekFrom};
        let mut reader = std::io::BufReader::new(file);
        if start > 0 && reader.seek(SeekFrom::Start(start)).is_err() {
            continue;
        }
        let mut bytes = Vec::new();
        if reader.read_to_end(&mut bytes).is_err() { continue; }
        for line in bytes.split(|b| *b == b'\n').skip(usize::from(start > 0)) {
            if let Ok(row) = serde_json::from_slice::<serde_json::Value>(line) {
                session_usage_row(&row, session_id, since_ms, booked, &mut out);
            }
        }
    }
    out
}

/// Tests that override `KODE_USAGE_DIR` serialize on this lock.
#[cfg(test)]
pub(crate) static USAGE_DIR_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod session_usage_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn session_rows_are_scoped_deduplicated_and_cached_aware() {
        let row = |session: &str, generation: &str, at: i64| json!({
            "session_id": session, "generation_id": generation, "timestamp": at,
            "input_tokens": 100, "output_tokens": 20, "cached_tokens": 40, "total_tokens": 120,
        });
        let mut out = SessionTurnUsage::default();
        let booked: HashSet<String> = ["old".into()].into_iter().collect();
        session_usage_row(&row("s1", "gen1", 100), "s1", 50, &booked, &mut out);
        session_usage_row(&row("s2", "gen2", 100), "s1", 50, &booked, &mut out);
        session_usage_row(&row("s1", "old", 100), "s1", 50, &booked, &mut out);
        session_usage_row(&row("s1", "gen1", 100), "s1", 50, &booked, &mut out);
        session_usage_row(&row("s1", "stale", 10), "s1", 50, &booked, &mut out);
        assert_eq!(out.generations, vec!["gen1"]);
        assert_eq!(out.usage.input, 100);
        assert_eq!(out.usage.cached, 40);
        assert_eq!(out.usage.output, 20);
        assert_eq!(out.usage.requests, 1);
    }

    #[test]
    fn session_turn_usage_reads_jsonl_tail() {
        use std::io::Write;
        let _guard = USAGE_DIR_TEST_LOCK.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("KODE_USAGE_DIR");
        std::env::set_var("KODE_USAGE_DIR", dir.path());
        let mut file = fs::File::create(dir.path().join("dsh.jsonl")).unwrap();
        writeln!(file, "{}", json!({"session_id":"session-1","generation_id":"g1","timestamp":crate::now_ms(),
            "input_tokens":100,"output_tokens":30,"cached_tokens":20,"total_tokens":130})).unwrap();
        writeln!(file, "{}", json!({"session_id":"other","generation_id":"g2","timestamp":crate::now_ms(),
            "input_tokens":9,"output_tokens":9,"total_tokens":18})).unwrap();
        drop(file);
        let tail = format!("{}\n", json!({"session_id":"native","local_id":987,"generation_id":"acp","timestamp":crate::now_ms(),"input_tokens":42}));
        let mut bytes = "中".as_bytes().to_vec();
        bytes.resize(256 * 1024 - tail.len(), b'x');
        bytes.push(b'\n');
        bytes.extend_from_slice(tail.as_bytes());
        fs::write(dir.path().join("acp.jsonl"), bytes).unwrap();
        assert_eq!(session_turn_usage("987", 0, &HashSet::new()).usage.total, 42);
        let out = session_turn_usage("session-1", 0, &HashSet::new());
        assert_eq!(out.generations, vec!["g1"]);
        assert_eq!(out.usage.input, 100);
        assert!(session_turn_usage("session-1", 0, &out.generations.iter().cloned().collect()).generations.is_empty());
        match previous {
            Some(value) => std::env::set_var("KODE_USAGE_DIR", value),
            None => std::env::remove_var("KODE_USAGE_DIR"),
        }
    }
}

#[cfg(test)]
#[path = "usage_ledger_tests.rs"]
mod tests;
