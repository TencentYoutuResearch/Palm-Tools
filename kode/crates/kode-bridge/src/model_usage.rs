//! Aggregate CLI/model token history on the machine running this bridge.
//!
//! 扫描哪些目录、怎么解析 usage,由 `kode_core::session::backend::BackendProfile`
//! 决定。这里做缓存、时间窗过滤和聚合,并把账本(`usage_ledger`)里的历史
//! 与尚未入账的尾部合并成一份快照,互不重复。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::scan_cache::ScanCache;
use crate::usage_ledger;
use chrono::{Datelike, Duration as ChronoDuration, Local, TimeZone};
use kode_core::session::backend::{self, UsageBucket, UsageEvent};
use kode_core::session::cursor_usage::{self, CLOUD_FILE, HOOK_FILE};
use serde::{Deserialize, Serialize};
const MAX_HISTORY_FILES: usize = 50_000;
const SNAPSHOT_TTL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModelUsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageRow {
    #[serde(default)]
    pub source: String,
    pub backend: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: f64,
    pub requests: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelUsageDevice {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageSnapshot {
    pub period: String,
    #[serde(default)]
    pub until_ms: Option<i64>,
    pub scanned_files: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<ModelUsageDevice>,
    pub rows: Vec<ModelUsageRow>,
    pub totals: ModelUsageTotals,
    pub daily: Vec<ModelUsageDay>,
    /// Period-aligned buckets with model/Agent attribution for client filtering.
    #[serde(default)]
    pub timeline: Vec<ModelUsageTimeBucket>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageTimeBucket {
    pub date: String,
    pub rows: Vec<ModelUsageRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageDay {
    pub date: String,
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub by_backend: HashMap<String, u64>,
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq)]
struct FileFingerprint {
    len: u64,
    modified_ns: Option<u128>,
    companion: Option<(u64, Option<u128>)>,
}

impl FileFingerprint {
    fn modified_ms(self) -> Option<i64> {
        self.modified_ns.max(self.companion.and_then(|(_, modified)| modified))
            .map(|value| (value / 1_000_000).min(i64::MAX as u128) as i64)
    }
}

#[derive(Debug)]
struct CachedHistoryFile {
    backend: String,
    fingerprint: FileFingerprint,
    events: Vec<UsageEvent>,
}

#[derive(Debug, Default)]
pub(crate) struct HistoryCache {
    files: HashMap<PathBuf, CachedHistoryFile>,
}

type UsageMap = HashMap<(String, String), UsageBucket>;
type DailyMap = HashMap<String, u64>;

fn history_cache() -> &'static Mutex<HistoryCache> {
    static CACHE: OnceLock<Mutex<HistoryCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HistoryCache::default()))
}

#[derive(Debug, Deserialize)]
pub struct ModelUsageQuery {
    pub period: String,
    pub since_ms: Option<i64>,
    pub until_ms: Option<i64>,
    pub timezone_offset_minutes: Option<i32>,
}

pub fn normalize_period(period: &str) -> Result<&'static str, String> {
    match period {
        "today" => Ok("today"),
        "month" => Ok("month"),
        "all" => Ok("all"),
        _ => Err(format!("unsupported model usage period: {period}")),
    }
}

pub fn period_start_ms(period: &str) -> Option<i64> {
    let now = Local::now();
    let date = now.date_naive();
    let start = match period {
        "today" => date.and_hms_opt(0, 0, 0)?,
        "month" => date.with_day(1)?.and_hms_opt(0, 0, 0)?,
        _ => return None,
    };
    Local
        .from_local_datetime(&start)
        .earliest()
        .map(|value| value.timestamp_millis())
}

fn display_today(offset_minutes: Option<i32>) -> chrono::NaiveDate {
    offset_minutes
        .and_then(|minutes| chrono::FixedOffset::east_opt(minutes * 60))
        .map(|offset| chrono::Utc::now().with_timezone(&offset).date_naive())
        .unwrap_or_else(|| Local::now().date_naive())
}

pub(crate) fn bucket_key(timestamp: i64, period: &str, offset: Option<i32>) -> Option<String> {
    let zone = chrono::FixedOffset::east_opt(
        offset.unwrap_or_else(|| Local::now().offset().local_minus_utc() / 60) * 60,
    )?;
    let at = zone.timestamp_millis_opt(timestamp).single()?;
    Some(
        at.format(match period {
            "today" => "%Y-%m-%dT%H:00",
            "all" => "%Y-%m",
            _ => "%Y-%m-%d",
        })
        .to_string(),
    )
}

/// Snapshot of a period: ledger history plus what the ledger has not booked yet.
pub fn collect_snapshot(
    period: &str,
    since_override: Option<i64>,
    until_override: Option<i64>,
    timezone_offset_minutes: Option<i32>,
) -> Result<ModelUsageSnapshot, String> {
    let period = normalize_period(period)?;
    let home = dirs::home_dir().ok_or_else(|| "home directory is unavailable".to_string())?;
    crate::cursor_cloud_usage::refresh_if_due(&home);
    collect_snapshot_with(
        &home,
        backend::usage_sources(),
        period,
        since_override,
        until_override,
        timezone_offset_minutes,
        crate::usage_ledger::Ledger::global(),
    )
}

/// Live scan only, for fixture directories.
#[cfg(test)]
fn collect_snapshot_at(
    home: &Path,
    sources: &[&dyn backend::UsageSource],
    period: &'static str,
    since_override: Option<i64>,
    until_override: Option<i64>,
    timezone_offset_minutes: Option<i32>,
) -> Result<ModelUsageSnapshot, String> {
    collect_snapshot_with(home, sources, period, since_override, until_override, timezone_offset_minutes, None)
}

fn collect_snapshot_with(
    home: &Path,
    sources: &[&dyn backend::UsageSource],
    period: &'static str,
    since_override: Option<i64>,
    until_override: Option<i64>,
    timezone_offset_minutes: Option<i32>,
    ledger: Option<&usage_ledger::Ledger>,
) -> Result<ModelUsageSnapshot, String> {
    static CACHE: OnceLock<UsageCache> = OnceLock::new();
    let cache = CACHE.get_or_init(|| UsageCache::new(SNAPSHOT_TTL));
    // A pass may commit while this scan runs. Its rows and the watermarks that
    // select the live tail must come from one commit, so re-read when the
    // ledger moved in between.
    let mut snapshot = None;
    for _ in 0..3 {
        let stamp = ledger.map(|ledger| ledger.stamp()).unwrap_or(0);
        let current = scan(cache, home, sources, period, since_override, until_override, timezone_offset_minutes, ledger)?;
        let settled = ledger.is_none_or(|ledger| ledger.stamp() == stamp);
        snapshot = Some(current);
        if settled {
            break;
        }
    }
    snapshot.ok_or_else(|| "usage snapshot is unavailable".to_string())
}

/// One scan through `cache`: ledger rows plus the unbooked tail of each file.
pub(crate) fn scan(
    cache: &UsageCache,
    home: &Path,
    sources: &[&dyn backend::UsageSource],
    period: &'static str,
    since_override: Option<i64>,
    until_override: Option<i64>,
    timezone_offset_minutes: Option<i32>,
    ledger: Option<&usage_ledger::Ledger>,
) -> Result<ModelUsageSnapshot, String> {
    let since_ms = since_override.or_else(|| period_start_ms(period));
    let timezone_offset_minutes = timezone_offset_minutes.or_else(|| Some(Local::now().offset().local_minus_utc() / 60));
    let range = UsageRange { period, since_ms, until_ms: until_override, timezone_offset_minutes };
    let roots: UsageRoots = sources.iter().map(|source| (source.usage_key(), source.usage_roots(home))).collect();
    Ok((*cache.collect(roots, range, history_cache(), ledger)).clone())
}

/// The files a ledger pass books, with whether the listing is complete.
pub(crate) fn pass_files(home: &Path) -> (Vec<usage_ledger::PassFile>, bool) {
    let roots: UsageRoots = backend::usage_sources()
        .iter()
        .map(|source| (source.usage_key(), source.usage_roots(home)))
        .collect();
    let inventory = UsageInventory::read(roots);
    let complete = inventory.complete;
    let files = inventory
        .files
        .into_iter()
        .map(|file| usage_ledger::PassFile {
            path: file.path,
            source: file.source,
            len: file.fingerprint.map(|fingerprint| fingerprint.len).unwrap_or(0),
            mtime_ms: file.fingerprint.and_then(|fingerprint| fingerprint.modified_ms()),
        })
        .collect();
    (files, complete)
}

pub(crate) type UsageRoots = Vec<(&'static str, Vec<PathBuf>)>;

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub(crate) struct UsageRange {
    period: &'static str,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
    timezone_offset_minutes: Option<i32>,
}

struct UsageFile {
    path: PathBuf,
    source: &'static dyn backend::UsageSource,
    fingerprint: Option<FileFingerprint>,
}

struct UsageInventory {
    files: Vec<UsageFile>,
    cursor_file: Option<usize>,
    /// An incomplete walk must not authorize ledger pruning.
    complete: bool,
    snapshots: ScanCache<(UsageRange, Option<String>, Option<FileFingerprint>, u64), ModelUsageSnapshot>,
}

pub(crate) struct UsageCache {
    inventories: ScanCache<UsageRoots, UsageInventory>,
}

impl UsageCache {
    pub(crate) fn new(ttl: Duration) -> Self {
        Self { inventories: ScanCache::new(ttl, 4) }
    }

    pub(crate) fn collect(
        &self,
        roots: UsageRoots,
        range: UsageRange,
        history: &Mutex<HistoryCache>,
        ledger: Option<&usage_ledger::Ledger>,
    ) -> std::sync::Arc<ModelUsageSnapshot> {
        // Explicit end times stay exact. Different end times can still share
        // the same directory walk and file fingerprints for this interval.
        let inventory = self.inventories.get_or_init(roots.clone(), || UsageInventory::read(roots));
        let until_ms = range.until_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let day = if range.until_ms.is_none() {
            bucket_key(until_ms, "month", range.timezone_offset_minutes)
        } else {
            None
        };
        // Cursor can synchronize its cloud ledger while the inventory is warm.
        // Refresh this fingerprint, including the hook ledger, on each read.
        let cursor_fingerprint = inventory.cursor_file.and_then(|index| {
            let path = &inventory.files[index].path;
            cursor_usage::regular_file(path).then(|| file_fingerprint(path)).flatten()
        });
        // A ledger commit moves the watermarks; snapshots computed before it are
        // keyed by the old stamp and never served again.
        let stamp = ledger.map(|ledger| ledger.stamp()).unwrap_or(0);
        inventory.snapshots.get_or_init(
            (range, day, cursor_fingerprint, stamp),
            || aggregate_snapshot(range, until_ms, &inventory, cursor_fingerprint, history, ledger),
        )
    }
}

impl UsageInventory {
    fn read(roots: UsageRoots) -> Self {
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor_file = None;
        let mut complete = true;
        'sources: for (key, roots) in roots {
            let Some(&source) = backend::usage_sources().iter().find(|source| source.usage_key() == key) else { continue };
            for root in roots {
                if key == "cursor" {
                    // The Cursor source supplies a single explicit ledger path.
                    if seen.insert(root.clone()) {
                        cursor_file = Some(files.len());
                        files.push(UsageFile { path: root, source, fingerprint: None });
                    }
                    if files.len() >= MAX_HISTORY_FILES {
                        complete = false;
                        break 'sources;
                    }
                    continue;
                }
                let mut paths = Vec::new();
                complete &= collect_usage_files(&root, 0, &mut paths, source);
                for path in paths {
                    if seen.insert(path.clone()) {
                        let Some(fingerprint) = file_fingerprint(&path) else {
                            // A cached name may have disappeared or become a symlink.
                            complete = false;
                            continue;
                        };
                        files.push(UsageFile { path, source, fingerprint: Some(fingerprint) });
                        if files.len() >= MAX_HISTORY_FILES {
                            complete = false;
                            break 'sources;
                        }
                    }
                }
            }
        }
        // Snapshots are scoped to this inventory and expire with it.
        Self { files, cursor_file, complete, snapshots: ScanCache::new(Duration::MAX, 24) }
    }
}

/// What a usage file still contributes on top of the ledger.
enum Portion<'a> {
    /// Booked whole at the last pass.
    Booked,
    /// A compressed rollout; only a pass reads those, never a request.
    Deferred,
    All(&'a [UsageEvent]),
    Tail(Vec<UsageEvent>),
}

fn compressed(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()) == Some("zst")
}

/// Decide before parsing: files the ledger already answers for cost nothing,
/// and a compressed rollout is left to the next pass instead of decoding on a request.
fn bookable(file: &UsageFile, key: &str, fingerprint: FileFingerprint, view: Option<&usage_ledger::LedgerView>) -> Option<Portion<'static>> {
    let view = view?;
    if let Some(state) = view.sources.get(key) {
        if backend::usage_path_id(&state.path) == backend::usage_path_id(&file.path)
            && state.len == fingerprint.len
            && Some(state.mtime_ms) == fingerprint.modified_ms()
        {
            return Some(Portion::Booked);
        }
    }
    compressed(&file.path).then_some(Portion::Deferred)
}

/// Records of a parsed file that the ledger has not booked yet.
fn unbooked<'a>(
    events: &'a [UsageEvent],
    source: &'static dyn backend::UsageSource,
    path: &Path,
    view: Option<&usage_ledger::LedgerView>,
) -> Portion<'a> {
    let (Some(view), Some(state)) = (view, view.and_then(|view| view.sources.get(&usage_ledger::source_key(source, path)))) else {
        return Portion::All(events);
    };
    if source.usage_mode(path) == backend::UsageMode::Append {
        return if events.iter().any(|event| event.offset <= state.bytes) {
            Portion::Tail(events.iter().filter(|event| event.offset > state.bytes).cloned().collect())
        } else {
            Portion::All(events)
        };
    };
    // Snapshot sources: whatever the booked totals have grown by, taken from
    // the newest records. Fallback rows of a rollout booked elsewhere skip.
    let scoped: Vec<UsageEvent> = events
        .iter()
        .filter(|event| !usage_ledger::fallback_is_booked(event, &view.sources))
        .cloned()
        .collect();
    Portion::Tail(usage_ledger::snapshot_delta(&scoped, &state.totals))
}

/// One live record or ledger row, folded the same way either way. `bucket` is
/// the period bucket, `day` the calendar day for the daily breakdown.
fn merge_record(
    backend: &str,
    model: &str,
    usage: &UsageBucket,
    at_ms: Option<i64>,
    bucket: Option<String>,
    day: Option<String>,
    timezone_offset_minutes: Option<i32>,
    usage_map: &mut UsageMap,
    daily: &mut DailyMap,
    daily_backend: &mut HashMap<String, HashMap<String, u64>>,
    timeline: &mut HashMap<String, UsageMap>,
) {
    if let Some(day) = day.as_deref() {
        let count = daily_backend.entry(day.to_string()).or_default().entry(backend.to_string()).or_default();
        *count = count.saturating_add(usage.total);
    }
    if let Some(key) = bucket {
        add_usage(timeline.entry(key).or_default(), backend, model, usage.clone());
    }
    // Callers already decided the record is in range (live events by timestamp,
    // ledger rows by their hour or calendar day).
    add_usage(usage_map, backend, model, usage.clone());
    if let Some(at) = at_ms {
        add_daily(daily, at, usage.total, timezone_offset_minutes);
    } else if let Some(day) = day.as_deref() {
        let entry = daily.entry(day.to_string()).or_default();
        *entry = entry.saturating_add(usage.total);
    }
}

/// Ledger rows: an hour row is in range when its hour overlaps the request, a
/// day row when its calendar day does.
fn merge_ledger_row(
    row: usage_ledger::LedgerRow<'_>,
    period: &str,
    timezone_offset_minutes: Option<i32>,
    usage: &mut UsageMap,
    daily: &mut DailyMap,
    daily_backend: &mut HashMap<String, HashMap<String, u64>>,
    timeline: &mut HashMap<String, UsageMap>,
) {
    match row {
        usage_ledger::LedgerRow::Hour { at_ms, backend, model, usage: bucket } => merge_record(
            backend, model, bucket, Some(at_ms), bucket_key(at_ms, period, timezone_offset_minutes),
            bucket_key(at_ms, "month", timezone_offset_minutes), timezone_offset_minutes,
            usage, daily, daily_backend, timeline,
        ),
        usage_ledger::LedgerRow::Day { day, backend, model, usage: bucket } => merge_record(
            backend, model, bucket, None,
            Some(match period {
                "today" => format!("{day}T00:00"),
                "all" => day[..7.min(day.len())].to_string(),
                _ => day.to_string(),
            }),
            Some(day.to_string()), timezone_offset_minutes, usage, daily, daily_backend, timeline,
        ),
    }
}

fn aggregate_snapshot(
    range: UsageRange,
    until_ms: i64,
    inventory: &UsageInventory,
    cursor_fingerprint: Option<FileFingerprint>,
    history: &Mutex<HistoryCache>,
    ledger: Option<&usage_ledger::Ledger>,
) -> ModelUsageSnapshot {
    let view = ledger.map(|ledger| ledger.view());
    let view = view.as_deref();
    let UsageRange { period, since_ms, timezone_offset_minutes, .. } = range;
    let history_since_ms = since_ms.unwrap_or(i64::MIN);
    let mut timeline: HashMap<String, UsageMap> = HashMap::new();
    let mut daily_backend: HashMap<String, HashMap<String, u64>> = HashMap::new();
    let file_since_ms = since_ms.map(|since| since.min(history_since_ms));
    let mut usage = UsageMap::new();
    let mut daily = DailyMap::new();
    let mut scanned_files = 0usize;
    let mut history = history
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let seen_paths: HashSet<_> = inventory.files.iter().map(|file| file.path.as_path()).collect();
    for (index, file) in inventory.files.iter().enumerate() {
        let fingerprint = if Some(index) == inventory.cursor_file { cursor_fingerprint } else { file.fingerprint };
        let Some(fingerprint) = fingerprint else { continue };
        if !file_can_overlap(fingerprint, file_since_ms) {
            continue;
        }
        if let Some(view) = view {
            match bookable(file, &usage_ledger::source_key(file.source, &file.path), fingerprint, Some(view)) {
                Some(Portion::Booked) => {
                    // Answered from the ledger; the pass booked it whole.
                    scanned_files += 1;
                    continue;
                }
                Some(Portion::Deferred) => continue,
                _ => {}
            }
        }
        scanned_files += 1;
        refresh_history_file(&mut history, &file.path, file.source, fingerprint);
        let events = &history.files[&file.path].events;
        let portion = unbooked(events, file.source, &file.path, view);
        let rows: &[UsageEvent] = match &portion {
            Portion::All(rows) => rows,
            Portion::Tail(rows) => rows,
            _ => continue,
        };
        for event in rows {
            if !event_in_range(event.timestamp_ms, since_ms, until_ms) {
                continue;
            }
            merge_record(
                &event.backend,
                &event.model,
                &event.usage,
                event.timestamp_ms,
                event.timestamp_ms.and_then(|at| bucket_key(at, period, timezone_offset_minutes)),
                event.timestamp_ms.and_then(|at| bucket_key(at, "month", timezone_offset_minutes)),
                timezone_offset_minutes,
                &mut usage, &mut daily, &mut daily_backend, &mut timeline,
            );
        }
    }
    history.files.retain(|path, _| seen_paths.contains(path.as_path()));
    drop(history);

    if let Some(ledger) = ledger {
        ledger.add_usage(since_ms, until_ms, timezone_offset_minutes, |row| {
            merge_ledger_row(row, period, timezone_offset_minutes, &mut usage, &mut daily, &mut daily_backend, &mut timeline)
        });
    }

    let mut snapshot =
        finish_snapshot(period, scanned_files, usage, daily.clone(), timezone_offset_minutes);
    // Daily compatibility output follows the same explicit interval as timeline.
    if let Some(end) = bucket_key(until_ms, "month", timezone_offset_minutes)
        .and_then(|key| chrono::NaiveDate::parse_from_str(&key, "%Y-%m-%d").ok())
    {
        let start = since_ms
            .and_then(|at| bucket_key(at, "month", timezone_offset_minutes))
            .or_else(|| daily.keys().min().cloned())
            .and_then(|key| chrono::NaiveDate::parse_from_str(&key, "%Y-%m-%d").ok())
            .unwrap_or(end);
        snapshot.daily = (0..=(end - start).num_days().max(0)).map(|offset| {
            let date = (start + ChronoDuration::days(offset)).format("%Y-%m-%d").to_string();
            let total_tokens = daily.get(&date).copied().unwrap_or(0);
            ModelUsageDay { by_backend: daily_backend.remove(&date).unwrap_or_default(), date, total_tokens }
        }).collect();
    }
    snapshot.until_ms = Some(until_ms);
    snapshot.timeline = timeline
        .into_iter()
        .map(|(date, usage)| ModelUsageTimeBucket {
            date,
            rows: usage_rows(usage).0,
        })
        .collect();
    snapshot.timeline.sort_by(|a, b| a.date.cmp(&b.date));
    snapshot
}

// Share directory *names* between ledger passes and desktop/bridge snapshots.
// Every child directory is revalidated separately (new nested sessions don't
// touch the root), and appends still get a fresh fingerprint on every pass.
struct Listing {
    entries: Vec<(std::ffi::OsString, bool)>,
    complete: bool,
}

fn usage_listing(root: &Path, source: &dyn backend::UsageSource, modified: SystemTime)
    -> std::io::Result<Arc<Listing>>
{
    type Key = (&'static str, PathBuf, SystemTime);
    static LISTINGS: LazyLock<ScanCache<Key, Listing>> =
        LazyLock::new(|| ScanCache::new(Duration::from_secs(90), 16_384));
    let key = source.usage_key();
    LISTINGS.get_or_try_init((key, root.to_owned(), modified), || {
        let mut entries = Vec::new();
        let mut complete = true;
        for entry in fs::read_dir(root)? {
            let Ok(entry) = entry else { complete = false; continue };
            let Ok(kind) = entry.file_type() else { complete = false; continue };
            let name = entry.file_name();
            if kind.is_dir() {
                // Keep .system_generated/logs and older transcript layouts.
                // A Claude/Codex project named "scratch" is valid history.
                if key == "antigravity" && matches!(name.to_str(), Some("steps" | "scratch")) {
                    continue;
                }
            } else if !kind.is_file() || !source.usage_file_matches(&entry.path()) {
                continue;
            }
            entries.push((name, kind.is_dir()));
        }
        Ok(Listing { entries, complete })
    })
}

fn collect_usage_files(root: &Path, depth: usize, out: &mut Vec<PathBuf>, source: &dyn backend::UsageSource) -> bool {
    if depth > 8 { return true; }
    if out.len() >= MAX_HISTORY_FILES { return false; }
    let meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(e) => return depth == 0 && e.kind() == std::io::ErrorKind::NotFound,
    };
    if !meta.is_dir() {
        if meta.is_file() && source.usage_file_matches(root) {
            out.push(root.to_owned());
        }
        return true;
    }
    let Ok(listing) = usage_listing(root, source, meta.modified().unwrap_or_else(|_| SystemTime::now())) else {
        return false;
    };
    let mut complete = listing.complete;
    for (name, directory) in &listing.entries {
        let path = root.join(name);
        if *directory {
            complete &= collect_usage_files(&path, depth + 1, out, source);
        } else {
            out.push(path);
        }
        if out.len() >= MAX_HISTORY_FILES { return false; }
    }
    complete
}

fn file_can_overlap(fingerprint: FileFingerprint, since_ms: Option<i64>) -> bool {
    let Some(since) = since_ms else {
        return true;
    };
    fingerprint
        .modified_ms()
        .is_none_or(|modified| modified >= since)
}

fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    let metadata = path.symlink_metadata().ok()?;
    if !metadata.is_file() { return None; }
    let companion = if matches!(path.extension().and_then(|s| s.to_str()), Some("db" | "sqlite" | "sqlite3")) {
        let mut wal = path.as_os_str().to_os_string();
        wal.push("-wal");
        Some(PathBuf::from(wal))
    } else if path.file_name().and_then(|s| s.to_str()) == Some(CLOUD_FILE) {
        Some(path.with_file_name(HOOK_FILE)).filter(|path| cursor_usage::regular_file(path))
    } else {
        None
    };
    let modified = |metadata: &fs::Metadata| {
        metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|at| at.as_nanos())
    };
    Some(FileFingerprint {
        len: metadata.len(),
        modified_ns: modified(&metadata),
        companion: companion.and_then(|path| fs::metadata(path).ok()).map(|meta| (meta.len(), modified(&meta))),
    })
}

fn refresh_history_file(
    history: &mut HistoryCache,
    path: &Path,
    source: &dyn backend::UsageSource,
    fingerprint: FileFingerprint,
) -> bool {
    let backend = source.usage_key();
    let unchanged = history
        .files
        .get(path)
        .is_some_and(|cached| cached.backend == backend && cached.fingerprint == fingerprint);
    if unchanged {
        return false;
    }

    let events = source.parse_usage_file(path, fingerprint.modified_ms());
    history.files.insert(
        path.to_path_buf(),
        CachedHistoryFile {
            backend: backend.to_string(),
            fingerprint,
            events,
        },
    );
    true
}

// Explicit ranges exclude undated records because they cannot be attributed to the interval.
fn event_in_range(timestamp: Option<i64>, since: Option<i64>, until: i64) -> bool {
    timestamp.map_or(since.is_none(), |at| {
        at <= until && since.is_none_or(|start| at >= start)
    })
}

#[cfg(test)]
fn aggregate_event(
    event: &UsageEvent,
    since_ms: Option<i64>,
    history_since_ms: i64,
    timezone_offset_minutes: Option<i32>,
    usage: &mut UsageMap,
    daily: &mut DailyMap,
) {
    if since_ms.is_none_or(|since| {
        event
            .timestamp_ms
            .is_some_and(|timestamp| timestamp >= since)
    }) {
        add_usage(usage, &event.backend, &event.model, event.usage.clone());
    }
    if event
        .timestamp_ms
        .is_some_and(|timestamp| timestamp >= history_since_ms)
    {
        add_daily(
            daily,
            event.timestamp_ms.unwrap_or_default(),
            event.usage.total,
            timezone_offset_minutes,
        );
    }
}

fn add_usage(usage: &mut UsageMap, backend: &str, model: &str, add: UsageBucket) {
    let bucket = usage
        .entry((backend.to_string(), model.to_string()))
        .or_default();
    bucket.input = bucket.input.saturating_add(add.input);
    bucket.output = bucket.output.saturating_add(add.output);
    bucket.cached = bucket.cached.saturating_add(add.cached);
    bucket.total = bucket.total.saturating_add(add.total);
    bucket.requests = bucket.requests.saturating_add(add.requests);
}

fn add_daily(daily: &mut DailyMap, timestamp_ms: i64, tokens: u64, offset_minutes: Option<i32>) {
    let offset = offset_minutes.and_then(|minutes| chrono::FixedOffset::east_opt(minutes * 60));
    let Some(at) = offset
        .and_then(|zone| {
            zone.timestamp_millis_opt(timestamp_ms)
                .single()
                .map(|time| time.format("%Y-%m-%d").to_string())
        })
        .or_else(|| {
            Local
                .timestamp_millis_opt(timestamp_ms)
                .single()
                .map(|time| time.format("%Y-%m-%d").to_string())
        })
    else {
        return;
    };
    let entry = daily.entry(at).or_default();
    *entry = entry.saturating_add(tokens);
}

fn usage_rows(usage: UsageMap) -> (Vec<ModelUsageRow>, ModelUsageTotals) {
    let mut rows = Vec::with_capacity(usage.len());
    let mut totals = ModelUsageTotals::default();
    for ((backend, model), bucket) in usage {
        let cost = kode_core::cost::cost_usd(&model, bucket.input, bucket.output, bucket.cached)
            .unwrap_or(0.0);
        totals.input_tokens = totals.input_tokens.saturating_add(bucket.input);
        totals.output_tokens = totals.output_tokens.saturating_add(bucket.output);
        totals.cached_tokens = totals.cached_tokens.saturating_add(bucket.cached);
        totals.total_tokens = totals.total_tokens.saturating_add(bucket.total);
        totals.cost_usd += cost;
        rows.push(ModelUsageRow {
            source: "local".into(),
            backend,
            model,
            input_tokens: bucket.input,
            output_tokens: bucket.output,
            cached_tokens: bucket.cached,
            total_tokens: bucket.total,
            cost_usd: cost,
            requests: bucket.requests,
        });
    }
    rows.sort_by(|left, right| {
        right
            .total_tokens
            .cmp(&left.total_tokens)
            .then_with(|| left.backend.cmp(&right.backend))
            .then_with(|| left.model.cmp(&right.model))
    });
    totals.cost_usd = (totals.cost_usd * 1_000_000.0).round() / 1_000_000.0;
    for row in &mut rows {
        row.cost_usd = (row.cost_usd * 1_000_000.0).round() / 1_000_000.0;
    }
    (rows, totals)
}

fn finish_snapshot(
    period: &str,
    scanned_files: usize,
    usage: UsageMap,
    daily_usage: DailyMap,
    timezone_offset_minutes: Option<i32>,
) -> ModelUsageSnapshot {
    let (rows, totals) = usage_rows(usage);
    let today = display_today(timezone_offset_minutes);
    let first = match period {
        "today" => today,
        "month" => today.with_day(1).unwrap(),
        _ => daily_usage
            .keys()
            .filter_map(|key| chrono::NaiveDate::parse_from_str(key, "%Y-%m-%d").ok())
            .min()
            .unwrap_or(today),
    };
    let daily = (0..=(today - first).num_days().max(0))
        .rev()
        .map(|offset| {
            let date = today - ChronoDuration::days(offset);
            let key = date.format("%Y-%m-%d").to_string();
            ModelUsageDay {
                total_tokens: daily_usage.get(&key).copied().unwrap_or(0),
                date: key,
                by_backend: HashMap::new(),
            }
        })
        .collect();
    ModelUsageSnapshot {
        period: period.to_string(),
        until_ms: None,
        scanned_files,
        devices: Vec::new(),
        rows,
        totals,
        daily,
        timeline: Vec::new(),
        warnings: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn wal_changes_invalidate_file_fingerprint() {
        let dir=tempfile::tempdir().unwrap();
        let db=dir.path().join("opencode.db");
        let wal=dir.path().join("opencode.db-wal");
        std::fs::write(&db,b"db").unwrap();
        let before=file_fingerprint(&db).unwrap();
        std::fs::write(&wal,b"new").unwrap();
        let after=file_fingerprint(&db).unwrap();
        assert_ne!(before,after);
        std::fs::write(&wal,b"newer").unwrap();
        assert_ne!(after,file_fingerprint(&db).unwrap());
    }

    use super::*;

    #[test]
    fn cursor_cloud_and_hooks_are_reconciled_without_losing_local_only_usage() {
        use serde_json::json;

        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".kode/usage");
        fs::create_dir_all(&dir).unwrap();
        let hook = dir.join(HOOK_FILE);
        let cloud = dir.join(CLOUD_FILE);
        let at = chrono::Utc::now().timestamp_millis().div_euclid(3_600_000) * 3_600_000 - 1_800_000;
        let hook_row = |generation: &str, conversation: &str, input, output, cached| {
            json!({
                "generation_id": generation, "conversation_id": conversation,
                "timestamp": at, "model": "grok-4",
                "input_tokens": input, "output_tokens": output, "cache_read_tokens": cached,
            })
        };
        let matched = hook_row("generation", "tui", 30, 8, 4);
        let only_local = hook_row("keep-local", "tui-other", 10, 2, 0);
        fs::write(&hook, format!("{matched}\n{matched}\n{only_local}\n")).unwrap();
        let sources: Vec<_> = backend::usage_sources().iter().copied()
            .filter(|source| source.usage_key() == "cursor").collect();
        let ledger = backend::usage_sources().iter().find(|source| source.usage_key() == "kode-ledger").unwrap();
        assert!(!ledger.usage_file_matches(&hook));
        assert!(!ledger.usage_file_matches(&cloud));
        let snapshot = || {
            collect_snapshot_at(home.path(), &sources, "today", Some(at - 60_000), Some(at + 60_000), Some(0)).unwrap()
        };
        let first = snapshot();
        assert_eq!(first.rows.len(), 1);
        assert_eq!(first.rows[0].requests, 2);
        assert_eq!(first.totals.total_tokens, 50);

        let event = |id: &str, conversation: &str, input, output, cached, write| {
            json!({
                "event_id": id, "conversation_id": conversation,
                "timestamp": at - 50, "model": "grok-4",
                "input_tokens": input, "output_tokens": output,
                "cache_read_tokens": cached, "cache_write_tokens": write,
            })
        };
        let call1 = event("call-1", "tui", 10, 3, 1, 2);
        let call2 = event("call-2", "tui", 20, 5, 3, 1);
        let acp = event("acp", "acp", 10, 2, 0, 0);
        fs::write(&cloud, format!("{call1}\n{call1}\n{call2}\n{acp}\n")).unwrap();
        let merged = snapshot();
        assert_eq!(merged.scanned_files, 1);
        assert_eq!(merged.rows[0].backend, "cursor");
        assert_eq!(merged.rows[0].requests, 4);
        assert_eq!(merged.totals.total_tokens, 69);
        assert_eq!(merged.totals.cached_tokens, 4);
        assert_eq!(merged.timeline[0].rows[0].total_tokens, 69);

        let later = hook_row("late-local", "tui", 1, 1, 0);
        fs::write(&hook, format!("{matched}\n{only_local}\n{later}\n")).unwrap();
        assert_eq!(snapshot().totals.total_tokens, 71, "hook appends invalidate the joined snapshot");
        fs::remove_file(cloud).unwrap();
        assert_eq!(snapshot().totals.total_tokens, 52);
    }

    #[test]
    fn usage_cache_coalesces_snapshots_and_keeps_explicit_end_times_exact() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.jsonl");
        let second = dir.path().join("second.jsonl");
        let roots = vec![("kode-ledger", vec![first.clone(), second.clone()])];
        let at = chrono::Utc::now().timestamp_millis() - 1000;
        let event = |timestamp, tokens| serde_json::json!({
            "timestamp":timestamp, "backend":"codex", "model":"fixture", "total_tokens":tokens
        }).to_string();
        fs::write(first, format!("{}\n{}\n", event(at, 10), event(at + 1, 20))).unwrap();
        let history = Mutex::new(HistoryCache::default());
        let cache = UsageCache::new(SNAPSHOT_TTL);
        let range = UsageRange { period: "all", since_ms: Some(at), until_ms: Some(at), timezone_offset_minutes: Some(0) };
        let read = || cache.collect(roots.clone(), range, &history, None);
        let ready = std::sync::Barrier::new(4);
        let snapshots = std::thread::scope(|scope| {
            (0..4).map(|_| scope.spawn(|| {
                ready.wait();
                read()
            })).collect::<Vec<_>>().into_iter().map(|worker| worker.join().unwrap()).collect::<Vec<_>>()
        });
        assert!(snapshots.iter().all(|snapshot| std::sync::Arc::ptr_eq(snapshot, &snapshots[0])));
        assert_eq!(snapshots[0].totals.total_tokens, 10);
        fs::write(second, format!("{}\n", event(at + 1, 40))).unwrap();
        let later = UsageRange { until_ms: Some(at + 1), ..range };
        let cached = cache.collect(roots.clone(), later, &history, None);
        assert_eq!(cached.until_ms, later.until_ms);
        assert_eq!(cached.totals.total_tokens, 30);
        let fresh = UsageCache::new(Duration::ZERO).collect(roots, later, &history, None);
        assert_eq!(fresh.totals.total_tokens, 70);
    }

    #[test]
    fn usage_inventory_expires_between_requests() {
        let dir = tempfile::tempdir().unwrap();
        // Use a file root so the directory listing cache cannot mask inventory
        // expiry when file creation leaves the directory mtime unchanged.
        let file = dir.path().join("fixture.jsonl");
        let roots = vec![("kode-ledger", vec![file.clone()])];
        let at = chrono::Utc::now().timestamp_millis();
        let history = Mutex::new(HistoryCache::default());
        let cache = UsageCache::new(Duration::ZERO);
        let range = UsageRange { period: "all", since_ms: None, until_ms: Some(at), timezone_offset_minutes: Some(0) };
        assert_eq!(cache.collect(roots.clone(), range, &history, None).scanned_files, 0);
        fs::write(file, "").unwrap();
        assert_eq!(cache.collect(roots, range, &history, None).scanned_files, 1);
    }

    #[test]
    fn bounded_ranges_include_endpoints_and_exclude_later_or_undated_records() {
        assert!(event_in_range(Some(100), Some(100), 200));
        assert!(event_in_range(Some(200), Some(100), 200));
        assert!(!event_in_range(Some(99), Some(100), 200));
        assert!(!event_in_range(Some(201), Some(100), 200));
        assert!(!event_in_range(None, Some(100), 200));
        assert!(event_in_range(None, None, 200));
    }

    #[test]
    fn snapshot_days_match_selected_period() {
        let snapshot = finish_snapshot("today", 0, UsageMap::new(), DailyMap::new(), None);
        assert_eq!(snapshot.daily.len(), 1);
        let month = finish_snapshot("month", 0, UsageMap::new(), DailyMap::new(), Some(480));
        assert_eq!(month.daily.len(), display_today(Some(480)).day() as usize);
        assert!(snapshot.daily.iter().all(|day| day.total_tokens == 0));
    }

    #[test]
    fn timeline_buckets_follow_viewer_timezone_and_period() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-10-31T17:20:00Z")
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            bucket_key(at, "today", Some(480)).as_deref(),
            Some("2026-11-01T01:00")
        );
        assert_eq!(
            bucket_key(at, "month", Some(480)).as_deref(),
            Some("2026-11-01")
        );
        assert_eq!(bucket_key(at, "all", Some(480)).as_deref(), Some("2026-11"));
        let mut usage = UsageMap::new();
        for (agent, model, tokens) in [
            ("codex", "shared", 10),
            ("claude", "shared", 20),
            ("claude", "other", 30),
        ] {
            add_usage(
                &mut usage,
                agent,
                model,
                UsageBucket {
                    total: tokens,
                    ..UsageBucket::default()
                },
            );
        }
        let (rows, totals) = usage_rows(usage);
        assert_eq!(rows.len(), 3);
        assert_eq!(totals.total_tokens, 60);
        let date = display_today(Some(480)) - ChronoDuration::days(100);
        let snapshot = finish_snapshot(
            "all",
            0,
            UsageMap::new(),
            HashMap::from([(date.to_string(), 1)]),
            Some(480),
        );
        assert_eq!(snapshot.daily.len(), 101);
    }

    #[test]
    fn unchanged_history_file_reuses_cached_events() {
        let unique = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "kode-model-usage-cache-{}-{unique}.jsonl",
            std::process::id()
        ));
        let first_line = serde_json::json!({
            "timestamp": "2026-07-21T12:00:00Z",
            "providerData": {
                "requestModelId": "claude-opus-4.7",
                "usage": {"totalTokens": 120, "inputTokens": 100, "outputTokens": 20}
            }
        });
        fs::write(&path, format!("{first_line}\n")).unwrap();

        let mut history = HistoryCache::default();
        let first_fingerprint = file_fingerprint(&path).unwrap();
        let profile = *backend::usage_sources()
            .iter()
            .find(|s| s.usage_key() == "codebuddy")
            .unwrap();
        assert!(refresh_history_file(
            &mut history,
            &path,
            profile,
            first_fingerprint
        ));
        assert_eq!(history.files[&path].events.len(), 1);
        assert!(!refresh_history_file(
            &mut history,
            &path,
            profile,
            first_fingerprint
        ));

        fs::write(&path, format!("{first_line}\n{first_line}\n")).unwrap();
        let second_fingerprint = file_fingerprint(&path).unwrap();
        assert_ne!(first_fingerprint, second_fingerprint);
        assert!(refresh_history_file(
            &mut history,
            &path,
            profile,
            second_fingerprint
        ));
        assert_eq!(history.files[&path].events.len(), 2);

        fs::remove_file(path).unwrap();
    }

    #[test]
    fn cached_events_are_filtered_when_building_a_period_snapshot() {
        let mut usage = UsageMap::new();
        let mut daily = DailyMap::new();
        let event = UsageEvent {
            backend: "codex".to_string(),
            model: "gpt-5.6".to_string(),
            timestamp_ms: Some(1_000),
            usage: UsageBucket {
                input: 90,
                output: 10,
                total: 100,
                requests: 1,
                ..UsageBucket::default()
            },
            offset: 0,
            session_id: None,
        };

        aggregate_event(&event, Some(2_000), 0, None, &mut usage, &mut daily);
        assert!(usage.is_empty());
        assert_eq!(daily.values().copied().sum::<u64>(), 100);

        aggregate_event(&event, None, 0, None, &mut usage, &mut daily);
        assert_eq!(
            usage[&("codex".to_string(), "gpt-5.6".to_string())].total,
            100
        );
    }

    #[test]
    fn client_timezone_groups_events_at_its_midnight() {
        let mut usage = UsageMap::new();
        let mut daily = DailyMap::new();
        let event = UsageEvent {
            backend: "tclaude".into(),
            model: "test-model".into(),
            timestamp_ms: Some(
                chrono::DateTime::parse_from_rfc3339("2026-10-20T17:00:00Z")
                    .unwrap()
                    .timestamp_millis(),
            ),
            usage: UsageBucket {
                total: 7,
                ..UsageBucket::default()
            },
            offset: 0,
            session_id: None,
        };
        aggregate_event(
            &event,
            Some(event.timestamp_ms.unwrap()),
            0,
            Some(480),
            &mut usage,
            &mut daily,
        );
        assert_eq!(daily.get("2026-10-21"), Some(&7));
        assert_eq!(usage[&("tclaude".into(), "test-model".into())].total, 7);
        assert!(normalize_period("yesterday").is_err());
    }

    #[test]
    fn incremental_listings_prune_only_antigravity_artifacts_and_notice_nested_changes() {
        let dir = tempfile::tempdir().unwrap();
        let brain = dir.path().join("brain");
        let generated = brain.join("conversation/.system_generated");
        for sub in ["steps/one", "scratch", "logs"] {
            let folder = generated.join(sub);
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("transcript.jsonl"), "{}").unwrap();
        }
        let source = *backend::usage_sources().iter().find(|s| s.usage_key() == "antigravity").unwrap();
        let listing = || usage_listing(&brain, source, brain.metadata().unwrap().modified().unwrap()).unwrap();
        let first = listing();
        let inventory = || UsageInventory::read(vec![("antigravity", vec![brain.clone()])]);
        let before = inventory();
        assert_eq!(before.files.len(), 1);
        let transcript = generated.join("logs/transcript.jsonl");
        assert_eq!(before.files[0].path, transcript);
        fs::write(&transcript, "more data").unwrap();
        let logs = generated.join("logs");
        let before_update = logs.metadata().unwrap().modified().unwrap();
        let other = logs.join("second");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("transcript.jsonl"), "{}").unwrap();
        // Make the nested listing's cache key change even on filesystems that
        // coalesce consecutive directory mtime updates.
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
            options.access_mode(FILE_WRITE_ATTRIBUTES).custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        options.open(logs).unwrap().set_modified(before_update + Duration::from_secs(2)).unwrap();
        assert!(Arc::ptr_eq(&first, &listing()));
        let after = inventory();
        assert_eq!(after.files.len(), 2);
        let current = after.files.iter().find(|f| f.path == transcript).unwrap();
        assert_eq!(current.fingerprint.unwrap().len, 9);
        let claude = UsageInventory::read(vec![("claude", vec![brain])]);
        assert_eq!(claude.files.len(), 4);
    }

    #[test]
    fn antigravity_usage_source_scans_transcript_and_ignores_full_log() {
        let unique = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "kode-model-usage-agy-{}-{unique}",
            std::process::id()
        ));
        let logs = root.join("brain/conv-1/.system_generated/logs");
        fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        let full = logs.join("transcript_full.jsonl");
        fs::write(
            &transcript,
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-12-06T12:17:31Z","model":"gemini-4-hydrogen-high","input_tokens":200,"cache_read_tokens":50,"output_tokens":30}"#,
        )
        .unwrap();
        fs::write(&full, "{}").unwrap();

        let source = *backend::usage_sources()
            .iter()
            .find(|s| s.usage_key() == "antigravity")
            .expect("antigravity usage source");
        assert!(source.usage_file_matches(&transcript));
        assert!(!source.usage_file_matches(&full));

        let mut history = HistoryCache::default();
        let fp = file_fingerprint(&transcript).unwrap();
        assert!(refresh_history_file(&mut history, &transcript, source, fp));
        assert_eq!(history.files[&transcript].events.len(), 1);
        assert_eq!(history.files[&transcript].events[0].usage.total, 280);
        let _ = fs::remove_dir_all(&root);
    }
}
