use super::*;
use crate::model_usage::{self, ModelUsageSnapshot};
use kode_core::session::backend;
use std::time::UNIX_EPOCH;

fn ms(rfc3339: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(rfc3339)
        .unwrap()
        .timestamp_millis()
}

fn usage(id: &str, model: &str, at_ms: i64, total: u64) -> String {
    serde_json::json!({
        "generation_id": id, "model": model, "backend": "Codex", "timestamp": at_ms,
        "input_tokens": total - 1, "output_tokens": 1, "total_tokens": total,
    })
    .to_string()
}

fn token_count(at_ms: i64, total: u64, last: u64) -> String {
    serde_json::json!({
        "timestamp": at_ms, "type": "event_msg",
        "payload": {"type": "token_count", "info": {"total_token_usage": {"total_tokens": total}, "last_token_usage": {"total_tokens": last}}},
    })
    .to_string()
}

struct Fixture {
    _dir: tempfile::TempDir,
    home: PathBuf,
    ledger: Ledger,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Ledger::at(dir.path().join("ledger"));
        Self {
            home: dir.path().join("home"),
            ledger,
            _dir: dir,
        }
    }

    fn source(&self, key: &str) -> &'static dyn UsageSource {
        backend::usage_sources()
            .iter()
            .copied()
            .find(|source| source.usage_key() == key)
            .unwrap()
    }

    fn write(&self, relative: &str, lines: &[String]) -> PathBuf {
        // `relative` keeps its `/` on Windows, so a written path and the
        // inventory's `\` path are two spellings of one file.
        let path = self.home.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text = lines
            .iter()
            .map(|line| format!("{line}\n"))
            .collect::<String>();
        fs::write(&path, text).unwrap();
        path
    }

    fn pass_file(&self, key: &str, path: &Path) -> PassFile {
        let meta = fs::metadata(path).unwrap();
        PassFile {
            path: path.to_owned(),
            source: self.source(key),
            len: meta.len(),
            mtime_ms: meta
                .modified()
                .ok()
                .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
                .map(|at| at.as_millis() as i64),
        }
    }

    fn pass(&self, now: i64, files: &[(&str, PathBuf)]) -> PassReport {
        let files: Vec<PassFile> = files
            .iter()
            .map(|(key, path)| self.pass_file(key, path))
            .collect();
        self.ledger.run_pass(now as u64, &files, true).unwrap()
    }

    fn scan(
        &self,
        key: &str,
        period: &'static str,
        since: Option<i64>,
        until: Option<i64>,
        offset: Option<i32>,
    ) -> ModelUsageSnapshot {
        model_usage::scan(
            &model_usage::UsageCache::new(Duration::ZERO),
            &self.home,
            &[self.source(key)],
            period,
            since,
            until,
            offset,
            Some(&self.ledger),
        )
        .unwrap()
    }

    fn year_rows(&self, year: i32, table: &str) -> Vec<(String, String, u64)> {
        let path = self.ledger.dir().join(format!("ledger-{year}.sqlite"));
        if !path.exists() {
            return Vec::new();
        }
        let db = Connection::open(&path).unwrap();
        let key = if table == "hour_usage" {
            "CAST(hour_ms AS TEXT)"
        } else {
            "day"
        };
        let mut query = db
            .prepare(&format!(
                "SELECT {key}, backend, model, total FROM {table} ORDER BY 1"
            ))
            .unwrap();
        query
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(3)? as u64,
                ))
            })
            .unwrap()
            .flatten()
            .collect()
    }

    fn sources(&self) -> usize {
        let db = Connection::open(self.ledger.dir().join(STATE_FILE)).unwrap();
        db.query_row("SELECT count(*) FROM sources", [], |row| row.get(0))
            .unwrap()
    }

    fn state(&self, key: &str) -> Option<SourceState> {
        self.ledger.view().sources.get(key).cloned()
    }
}

#[test]
fn bot_runtime_usage_is_visible_before_and_after_a_ledger_pass() {
    let f = Fixture::new();
    let now = chrono::Utc::now().timestamp_millis();
    let at = now - HOUR_MS;
    let base = ".kode/bots-runtime/bot_fixture";
    let transcript = |tokens| {
        serde_json::json!({
            "timestamp": at, "model": "gemini-fixture",
            "input_tokens": tokens, "output_tokens": 5
        })
        .to_string()
    };
    let main = f.write(
        &format!("{base}/main/antigravity/.gemini/antigravity-cli/brain/conversation/.system_generated/logs/transcript.jsonl"),
        &[transcript(15)],
    );
    let child = f.write(
        &format!("{base}/child/antigravity/.gemini/antigravity/brain/conversation/.system_generated/logs/transcript.jsonl"),
        &[transcript(25)],
    );
    let rollout = f.write(
        &format!("{base}/child/tcodex/archived_sessions/rollout-2026-12-01T09-00-00-01a08a9b-3843-7142-92df-d5e216af043b.jsonl"),
        &[token_count(at, 100, 100)],
    );
    let index = f.home.join(base).join("child/tcodex/state_5.sqlite");
    let db = Connection::open(&index).unwrap();
    db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model TEXT, tokens_used INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_at_ms INTEGER)").unwrap();
    db.execute(
        "INSERT INTO threads VALUES ('gone', ?1, 'gpt-fixture', 200, 1, ?2)",
        params![f.home.join("missing.jsonl").to_string_lossy(), at],
    )
    .unwrap();
    drop(db);

    let (files, complete) = model_usage::pass_files(&f.home);
    let overlay = f.home.join(base);
    let files: Vec<_> = files
        .into_iter()
        .filter(|file| file.path.starts_with(&overlay))
        .collect();
    let actual: HashSet<_> = files
        .iter()
        .map(|file| (file.source.usage_key(), backend::usage_path_id(&file.path)))
        .collect();
    let expected = HashSet::from([
        ("antigravity", backend::usage_path_id(&main)),
        ("antigravity", backend::usage_path_id(&child)),
        ("tcodex", backend::usage_path_id(&rollout)),
        ("tcodex", backend::usage_path_id(&index)),
    ]);
    assert_eq!(actual, expected);
    assert!(complete);

    let snapshot = || {
        model_usage::scan(
            &model_usage::UsageCache::new(Duration::ZERO),
            &f.home,
            &[f.source("antigravity"), f.source("tcodex")],
            "today",
            Some(at - HOUR_MS),
            Some(now),
            Some(0),
            Some(&f.ledger),
        )
        .unwrap()
    };
    assert_eq!(snapshot().totals.total_tokens, 350);
    f.ledger.run_pass(now as u64, &files, complete).unwrap();
    for (key, path) in [
        ("antigravity", &main),
        ("antigravity", &child),
        ("tcodex", &rollout),
        ("tcodex", &index),
    ] {
        assert!(f.state(&source_key(f.source(key), path)).is_some());
    }
    assert_eq!(snapshot().totals.total_tokens, 350);
    f.ledger.run_pass(now as u64, &files, complete).unwrap();
    assert_eq!(snapshot().totals.total_tokens, 350);
}

#[test]
fn new_records_are_booked_once_and_appends_only_book_the_tail() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("g1", "gpt-5.6", now - 3 * HOUR_MS, 100),
            usage("g2", "gpt-5.6", now - 2 * HOUR_MS, 50),
        ],
    );
    let first = f.pass(now, &[("kode-ledger", path.clone())]);
    assert_eq!((first.scanned, first.hour_rows, first.day_rows), (1, 2, 0));
    let again = f.pass(now + HOUR_MS, &[("kode-ledger", path.clone())]);
    assert_eq!(
        (again.scanned, again.hour_rows),
        (0, 0),
        "an unchanged file is not read again"
    );
    f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("g1", "gpt-5.6", now - 3 * HOUR_MS, 100),
            usage("g2", "gpt-5.6", now - 2 * HOUR_MS, 50),
            usage("g3", "gpt-5.6", now - HOUR_MS, 25),
            usage("g4", "gpt-5.6", ms("2026-11-01T12:00:00Z"), 70),
        ],
    );
    let third = f.pass(now + HOUR_MS, &[("kode-ledger", path)]);
    assert_eq!(
        (third.scanned, third.hour_rows, third.day_rows),
        (1, 1, 1),
        "only appended records are booked"
    );
    let all = f.scan("kode-ledger", "all", None, Some(now + HOUR_MS), Some(0));
    assert_eq!(
        all.totals.total_tokens, 245,
        "ledger history and the booked live file add up once"
    );
    let months: HashMap<String, u64> = all
        .timeline
        .iter()
        .map(|bucket| {
            (
                bucket.date.clone(),
                bucket.rows.iter().map(|row| row.total_tokens).sum(),
            )
        })
        .collect();
    assert_eq!(
        months,
        HashMap::from([("2026-11".to_string(), 70), ("2026-12".to_string(), 175)])
    );
}

// Windows reaches a file under `\` and `/` spellings; both must share one
// watermark, or the request path books the live file on top of the ledger.
#[cfg(windows)]
#[test]
fn windows_path_spellings_share_one_watermark() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let slashed = f.write(
        ".kode/usage/a.jsonl",
        &[usage("g1", "gpt-5.6", now - HOUR_MS, 100)],
    );
    f.pass(now, &[("kode-ledger", slashed.clone())]);
    let backslashed = PathBuf::from(slashed.to_string_lossy().replace('/', "\\"));
    let again = f.pass(now + HOUR_MS, &[("kode-ledger", backslashed)]);
    assert_eq!(
        (again.scanned, again.hour_rows),
        (0, 0),
        "the other spelling is the same booked file"
    );
    assert_eq!(
        f.scan("kode-ledger", "all", None, Some(now + HOUR_MS), Some(0))
            .totals
            .total_tokens,
        100
    );
}

#[test]
fn snapshot_never_counts_booked_records_twice() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("g1", "gpt-5.6", now - 3 * HOUR_MS, 100),
            usage("g2", "gpt-5.6", now - 2 * HOUR_MS, 50),
        ],
    );
    f.pass(now, &[("kode-ledger", path.clone())]);
    let range = (Some(now - DAY_MS), Some(now + HOUR_MS));
    let booked = f.scan("kode-ledger", "month", range.0, range.1, Some(0));
    assert_eq!(booked.totals.total_tokens, 150);
    assert_eq!(
        booked.scanned_files, 1,
        "a booked file still counts as scanned"
    );
    f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("g1", "gpt-5.6", now - 3 * HOUR_MS, 100),
            usage("g2", "gpt-5.6", now - 2 * HOUR_MS, 50),
            usage("g3", "gpt-5.6", now - HOUR_MS, 25),
        ],
    );
    let tail = f.scan("kode-ledger", "month", range.0, range.1, Some(0));
    assert_eq!(
        tail.totals.total_tokens, 175,
        "the ledger rows plus the unbooked tail"
    );
    f.pass(now + MINUTE, &[("kode-ledger", path)]);
    let after = f.scan("kode-ledger", "month", range.0, range.1, Some(0));
    assert_eq!(
        after.totals.total_tokens, 175,
        "booking the tail moves it into the ledger, not on top of it"
    );
}

#[test]
fn rewritten_file_books_only_what_its_totals_grew_by() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("g1", "gpt-5.6", now - 3 * HOUR_MS, 100),
            usage("g2", "gpt-5.6", now - 2 * HOUR_MS, 50),
        ],
    );
    f.pass(now, &[("kode-ledger", path.clone())]);
    let range = (Some(now - DAY_MS), Some(now + 3 * HOUR_MS));
    f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("gX", "gpt-5.6", now - 3 * HOUR_MS, 100),
            usage("g2", "gpt-5.6", now - 2 * HOUR_MS, 50),
            usage("g3", "gpt-5.6", now - HOUR_MS, 30),
        ],
    );
    let grown = f.pass(now + HOUR_MS, &[("kode-ledger", path.clone())]);
    assert_eq!(grown.hour_rows, 1);
    assert_eq!(
        f.scan("kode-ledger", "month", range.0, range.1, Some(0))
            .totals
            .total_tokens,
        180
    );
    f.write(
        ".kode/usage/a.jsonl",
        &[usage("gY", "gpt-5.6", now - 3 * HOUR_MS, 40)],
    );
    let shrunk = f.pass(now + 2 * HOUR_MS, &[("kode-ledger", path)]);
    assert_eq!(shrunk.hour_rows, 0, "a shrink is never booked");
    assert_eq!(
        f.scan("kode-ledger", "month", range.0, range.1, Some(0))
            .totals
            .total_tokens,
        180
    );
}

#[test]
fn hour_rows_merge_into_day_rows_after_thirty_days() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("old", "gpt-5.6", now - 31 * DAY_MS, 70),
            usage("recent", "gpt-5.6", now - 29 * DAY_MS, 40),
            usage("today", "gpt-5.6", now - HOUR_MS, 10),
        ],
    );
    let first = f.pass(now, &[("kode-ledger", path.clone())]);
    assert_eq!(
        (first.hour_rows, first.day_rows),
        (2, 1),
        "records older than a month go straight to day rows"
    );
    let later = f.pass(now + 2 * DAY_MS, &[("kode-ledger", path.clone())]);
    assert_eq!(later.merged_hours, 1);
    assert_eq!(f.year_rows(2026, "hour_usage").len(), 1);
    assert_eq!(f.year_rows(2026, "day_usage").len(), 2);
    let again = f.pass(now + 3 * DAY_MS, &[("kode-ledger", path)]);
    assert_eq!(again.merged_hours, 0, "a merged hour is never merged twice");
    let all = f.scan("kode-ledger", "all", None, Some(now + 3 * DAY_MS), Some(0));
    assert_eq!(all.totals.total_tokens, 120);
}

#[test]
fn rows_go_to_their_own_year_file() {
    let f = Fixture::new();
    let now = ms("2027-01-05T12:00:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("feb", "gpt-5.6", ms("2026-02-10T12:00:00Z"), 11),
            usage("dec", "gpt-5.6", ms("2026-12-30T12:00:00Z"), 22),
            usage("jan", "gpt-5.6", ms("2027-01-03T12:00:00Z"), 33),
        ],
    );
    f.pass(now, &[("kode-ledger", path.clone())]);
    assert!(
        f.ledger.dir().join("ledger-2026.sqlite").is_file()
            && f.ledger.dir().join("ledger-2027.sqlite").is_file()
    );
    assert_eq!(
        (
            f.year_rows(2026, "hour_usage").len(),
            f.year_rows(2026, "day_usage").len()
        ),
        (1, 1)
    );
    assert_eq!(f.year_rows(2027, "hour_usage").len(), 1);
    let merged = f.pass(now + 40 * DAY_MS, &[("kode-ledger", path)]);
    assert_eq!(
        merged.merged_hours, 2,
        "each year file merges its own expired hours"
    );
    assert_eq!(
        (
            f.year_rows(2026, "hour_usage").len(),
            f.year_rows(2026, "day_usage").len()
        ),
        (0, 2)
    );
    assert_eq!(
        (
            f.year_rows(2027, "hour_usage").len(),
            f.year_rows(2027, "day_usage").len()
        ),
        (0, 1)
    );
    let all = f.scan("kode-ledger", "all", None, Some(now + 40 * DAY_MS), Some(0));
    let months: HashMap<String, u64> = all
        .timeline
        .iter()
        .map(|bucket| {
            (
                bucket.date.clone(),
                bucket.rows.iter().map(|row| row.total_tokens).sum(),
            )
        })
        .collect();
    assert_eq!(
        months,
        HashMap::from([
            ("2026-02".to_string(), 11),
            ("2026-12".to_string(), 22),
            ("2027-01".to_string(), 33)
        ])
    );
}

#[test]
fn ledger_answers_for_history_after_the_transcripts_are_gone() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("old", "gpt-5.6", now - 40 * DAY_MS, 70),
            usage("new", "gpt-5.6", now - 2 * HOUR_MS, 40),
        ],
    );
    f.pass(now, &[("kode-ledger", path.clone())]);
    fs::remove_file(&path).unwrap();
    let live = f.scan("kode-ledger", "all", None, Some(now), Some(0));
    assert_eq!(live.scanned_files, 0);
    assert_eq!(live.totals.total_tokens, 110);
    assert_eq!(live.rows.len(), 1);
    assert_eq!(live.rows[0].requests, 2);
    let month = f.scan(
        "kode-ledger",
        "month",
        Some(now - 60 * DAY_MS),
        Some(now),
        Some(0),
    );
    assert_eq!(
        month.daily.iter().map(|day| day.total_tokens).sum::<u64>(),
        110
    );
}

#[test]
fn compressed_rollouts_are_booked_by_the_pass_and_never_decoded_on_a_request() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let id = "01a08a9b-3843-7142-92df-d5e216af043b";
    let plain = f.write(
        &format!(".codex/sessions/2026/12/01/rollout-2026-12-01T09-00-00-{id}.jsonl"),
        &[token_count(now - 2 * HOUR_MS, 300, 300)],
    );
    let first = f.pass(now, &[("codex", plain.clone())]);
    assert_eq!(first.hour_rows, 1);
    let key = format!("codex:{id}");
    assert_eq!(f.state(&key).map(|state| state.path), Some(plain.clone()));
    // Codex compresses idle rollouts in place; the thread keeps its ledger key.
    let lines = vec![
        token_count(now - 2 * HOUR_MS, 300, 300),
        token_count(now - HOUR_MS, 400, 100),
    ];
    let compressed = f
        .home
        .join(".codex/sessions/2026/12/01")
        .join(format!("rollout-2026-12-01T09-00-00-{id}.jsonl.zst"));
    fs::write(
        &compressed,
        ruzstd::encoding::compress_to_vec(
            lines.join("\n").as_bytes(),
            ruzstd::encoding::CompressionLevel::Fastest,
        ),
    )
    .unwrap();
    fs::remove_file(&plain).unwrap();
    let before_pass = f.scan("codex", "all", None, Some(now), Some(0));
    assert_eq!(
        before_pass.totals.total_tokens, 300,
        "a compressed rollout waits for the pass instead of being decoded on the request"
    );
    let migrated = f.pass(now + MINUTE, &[("codex", compressed)]);
    assert_eq!(
        migrated.hour_rows, 1,
        "compression is not a new source: only the appended record is booked"
    );
    assert_eq!(
        f.state(&key).map(|state| state.bytes),
        Some(lines.join("\n").len() as u64),
        "the watermark counts decompressed bytes"
    );
    assert_eq!(
        f.scan("codex", "all", None, Some(now), Some(0))
            .totals
            .total_tokens,
        400
    );
}

#[test]
fn codex_thread_index_covers_only_threads_without_a_rollout() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let kept = "01a08a9b-3843-7142-92df-d5e216af043b";
    let gone = "01a08a9b-3843-7142-92df-d5e216af043c";
    let rollout = f.write(
        &format!(".codex/sessions/2026/12/01/rollout-2026-12-01T09-00-00-{kept}.jsonl"),
        &[token_count(now - 2 * HOUR_MS, 300, 300)],
    );
    let db = Connection::open(f.home.join(".codex/state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model TEXT, tokens_used INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_at_ms INTEGER)").unwrap();
    for (id, path, tokens) in [
        (kept, rollout.to_string_lossy().to_string(), 300),
        (
            gone,
            f.home.join("missing.jsonl").to_string_lossy().to_string(),
            500,
        ),
    ] {
        db.execute(
            "INSERT INTO threads VALUES (?1, ?2, 'gpt-5.6-sol', ?3, 1, ?4)",
            params![id, path, tokens, now],
        )
        .unwrap();
    }
    drop(db);
    let index = f.home.join(".codex/state_5.sqlite");
    let report = f.pass(now, &[("codex", rollout.clone()), ("codex", index.clone())]);
    assert_eq!((report.scanned, report.hour_rows), (2, 2));
    assert_eq!(
        f.scan("codex", "all", None, Some(now), Some(0))
            .totals
            .total_tokens,
        800
    );
    // The rollout disappears later: the thread was booked from it, so the
    // index row must not count it again.
    fs::remove_file(&rollout).unwrap();
    let later = f.pass(now + HOUR_MS, &[("codex", index)]);
    assert_eq!(later.hour_rows, 0);
    assert_eq!(
        f.scan("codex", "all", None, Some(now), Some(0))
            .totals
            .total_tokens,
        800
    );
}

#[test]
fn snapshot_sources_book_the_growth_of_their_totals() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    let message = |id: &str, at: i64, total: u64| {
        serde_json::json!({"id": id, "model": "gemini-x", "timestamp": at, "tokens": {"input": total - 1, "output": 1, "total": total}}).to_string()
    };
    let chat = |messages: &[String]| {
        serde_json::json!({ "messages": messages.iter().map(|m| serde_json::from_str::<serde_json::Value>(m).unwrap()).collect::<Vec<_>>() }).to_string()
    };
    let path = f.home.join(".gemini/tmp/project/chats/session-1.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        chat(&[
            message("m1", now - 3 * HOUR_MS, 15),
            message("m2", now - 2 * HOUR_MS, 20),
        ]),
    )
    .unwrap();
    let first = f.pass(now, &[("gemini", path.clone())]);
    assert_eq!(first.hour_rows, 2);
    assert!(
        f.state(&source_key(f.source("gemini"), &path))
            .unwrap()
            .snapshot
    );
    let grown = vec![
        message("m1", now - 3 * HOUR_MS, 15),
        message("m2", now - 2 * HOUR_MS, 20),
        message("m3", now - HOUR_MS, 7),
    ];
    fs::write(&path, chat(&grown)).unwrap();
    let second = f.pass(now + MINUTE, &[("gemini", path.clone())]);
    assert_eq!(second.hour_rows, 1);
    assert_eq!(
        f.scan("gemini", "all", None, Some(now), Some(0))
            .totals
            .total_tokens,
        42
    );
    fs::write(&path, chat(&[message("m1", now - 3 * HOUR_MS, 15)])).unwrap();
    assert_eq!(
        f.pass(now + 2 * MINUTE, &[("gemini", path.clone())])
            .hour_rows,
        0
    );
    assert_eq!(
        f.scan("gemini", "all", None, Some(now), Some(0))
            .totals
            .total_tokens,
        42
    );
}

#[test]
fn a_second_writer_waits_for_the_lock() {
    let f = Fixture::new();
    fs::create_dir_all(f.ledger.dir()).unwrap();
    let lock = File::create(f.ledger.dir().join(LOCK_FILE)).unwrap();
    FileExt::lock_exclusive(&lock).unwrap();
    let report = f.ledger.run_pass(0, &[], true).unwrap();
    assert_eq!(report.skipped, Some("busy"));
}

#[test]
fn watermarks_of_long_missing_files_are_pruned_only_after_a_complete_walk() {
    let f = Fixture::new();
    let now = ms("2026-12-15T12:00:00Z");
    // Pruning checks both the last sighting and the file's modification time.
    // Use the simulated clock for both, regardless of the day this test runs.
    let book = |path: PathBuf| {
        let mut file = f.pass_file("kode-ledger", &path);
        file.mtime_ms = Some(now);
        f.ledger.run_pass(now as u64, &[file], true).unwrap();
    };
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[usage("g1", "gpt-5.6", now - HOUR_MS, 100)],
    );
    book(path);
    assert_eq!(f.sources(), 1);
    let complete = f
        .ledger
        .run_pass((now + 61 * DAY_MS) as u64, &[], true)
        .unwrap();
    assert_eq!((complete.pruned_sources, complete.merged_hours), (1, 1));
    assert_eq!(f.sources(), 0);
    let path = f.write(
        ".kode/usage/b.jsonl",
        &[usage("g2", "gpt-5.6", now - HOUR_MS, 100)],
    );
    book(path);
    let truncated = f
        .ledger
        .run_pass((now + 61 * DAY_MS) as u64, &[], false)
        .unwrap();
    assert_eq!(
        truncated.pruned_sources, 0,
        "a cut listing proves nothing about missing files"
    );
    assert_eq!(f.sources(), 1);
}

#[test]
fn ledger_rows_follow_the_viewer_zone() {
    let f = Fixture::new();
    let now = ms("2026-12-15T18:00:00Z");
    let at = ms("2026-12-15T17:30:00Z");
    let path = f.write(
        ".kode/usage/a.jsonl",
        &[
            usage("g1", "gpt-5.6", at, 40),
            usage("g2", "gpt-5.6", ms("2026-11-01T12:00:00Z"), 60),
        ],
    );
    f.pass(now, &[("kode-ledger", path)]);
    let shanghai = f.scan(
        "kode-ledger",
        "today",
        Some(ms("2026-12-15T16:00:00Z")),
        Some(now),
        Some(480),
    );
    assert_eq!(
        shanghai
            .timeline
            .iter()
            .map(|bucket| bucket.date.clone())
            .collect::<Vec<_>>(),
        vec![model_usage::bucket_key(hour_start_ms(at), "today", Some(480)).unwrap()]
    );
    let utc = f.scan(
        "kode-ledger",
        "today",
        Some(ms("2026-12-15T16:00:00Z")),
        Some(now),
        Some(0),
    );
    assert_eq!(
        utc.timeline[0].date,
        model_usage::bucket_key(hour_start_ms(at), "today", Some(0)).unwrap()
    );
    assert_eq!(utc.totals.total_tokens, 40);
    // Day rows answer a day-bucketed request by their calendar day, and an
    // hourly request by the first hour of that day.
    let month = f.scan(
        "kode-ledger",
        "month",
        Some(ms("2026-10-01T00:00:00Z")),
        Some(now),
        Some(0),
    );
    let day = month
        .daily
        .iter()
        .find(|day| day.total_tokens == 60)
        .unwrap();
    assert_eq!(
        month
            .timeline
            .iter()
            .find(|bucket| bucket.date == day.date)
            .map(|bucket| bucket.rows[0].total_tokens),
        Some(60)
    );
    let hourly = f.scan(
        "kode-ledger",
        "today",
        Some(ms("2026-11-01T00:00:00Z")),
        Some(ms("2026-11-02T00:00:00Z")),
        Some(0),
    );
    assert_eq!(
        hourly
            .timeline
            .iter()
            .map(|bucket| bucket.date.clone())
            .collect::<Vec<_>>(),
        vec![format!("{}T00:00", day_key(ms("2026-11-01T12:00:00Z")))]
    );
}

const MINUTE: i64 = 60_000;

#[test]
#[ignore = "reads this device's real CLI transcripts into a temporary ledger; run it explicitly for measurements"]
fn real_device_probe() {
    let dir = tempfile::tempdir().unwrap();
    let ledger = Ledger::at(dir.path().join("usage"));
    let home = dirs::home_dir().unwrap();
    let (files, complete) = model_usage::pass_files(&home);
    let mut by_source: HashMap<&'static str, usize> = HashMap::new();
    for file in &files {
        *by_source.entry(file.source.usage_key()).or_default() += 1;
    }
    let started = std::time::Instant::now();
    let first = ledger.run_pass(crate::now_ms(), &files, complete).unwrap();
    eprintln!("files {complete:?} complete by source {by_source:?}");
    eprintln!(
        "first pass {first:?} in {:?} (state {} bytes)",
        started.elapsed(),
        fs::metadata(ledger.dir().join(STATE_FILE)).unwrap().len()
    );
    let started = std::time::Instant::now();
    let second = ledger.run_pass(crate::now_ms(), &files, complete).unwrap();
    eprintln!("second pass {second:?} in {:?}", started.elapsed());
    for entry in fs::read_dir(ledger.dir()).unwrap().flatten() {
        eprintln!(
            "  {} {} bytes",
            entry.file_name().to_string_lossy(),
            entry.metadata().unwrap().len()
        );
    }
    let started = std::time::Instant::now();
    let walk = model_usage::pass_files(&home);
    eprintln!(
        "inventory walk {:?} for {} files",
        started.elapsed(),
        walk.0.len()
    );
    let started = std::time::Instant::now();
    let view = ledger.view();
    eprintln!(
        "view load {:?} for {} sources",
        started.elapsed(),
        view.sources.len()
    );
    let started = std::time::Instant::now();
    let all = model_usage::scan(
        &model_usage::UsageCache::new(Duration::ZERO),
        &home,
        backend::usage_sources(),
        "all",
        None,
        None,
        None,
        Some(&ledger),
    )
    .unwrap();
    eprintln!(
        "period=all scan in {:?}: {:?} scanned {} timeline {} daily {}",
        started.elapsed(),
        all.totals,
        all.scanned_files,
        all.timeline.len(),
        all.daily.len()
    );
    let started = std::time::Instant::now();
    let today = model_usage::scan(
        &model_usage::UsageCache::new(Duration::ZERO),
        &home,
        backend::usage_sources(),
        "today",
        None,
        None,
        None,
        Some(&ledger),
    )
    .unwrap();
    eprintln!(
        "period=today scan in {:?}: total {} scanned {} timeline {}",
        started.elapsed(),
        today.totals.total_tokens,
        today.scanned_files,
        today.timeline.len()
    );
    let mut backend_totals: HashMap<String, (u64, u64)> = HashMap::new();
    for row in &all.rows {
        let entry = backend_totals.entry(row.backend.clone()).or_default();
        *entry = (entry.0 + row.total_tokens, entry.1 + row.requests);
    }
    let mut sorted: Vec<_> = backend_totals.into_iter().collect();
    sorted.sort_by(|a, b| b.1 .0.cmp(&a.1 .0));
    eprintln!("rows by backend (tokens, requests): {sorted:?}");
    let codex: BTreeMap<String, u64> = all
        .timeline
        .iter()
        .filter_map(|bucket| {
            let total: u64 = bucket
                .rows
                .iter()
                .filter(|row| row.backend == "codex")
                .map(|row| row.total_tokens)
                .sum();
            (total > 0).then(|| (bucket.date.clone(), total))
        })
        .collect();
    eprintln!("codex by month: {codex:?}");
    let started = std::time::Instant::now();
    let live = model_usage::scan(
        &model_usage::UsageCache::new(Duration::ZERO),
        &home,
        backend::usage_sources(),
        "all",
        None,
        None,
        None,
        None,
    )
    .unwrap();
    eprintln!(
        "live-only (no ledger) period=all scan in {:?}: total {} scanned {}",
        started.elapsed(),
        live.totals.total_tokens,
        live.scanned_files
    );
}
