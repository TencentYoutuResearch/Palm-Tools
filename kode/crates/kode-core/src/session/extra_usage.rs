//! Additional persisted usage formats.
use super::*;
use crate::session::usage_scan::{self, LineScan};
use rusqlite::{Connection, OpenFlags};
use std::io;

pub(super) fn roots(default: PathBuf, env: &str, suffix: &str) -> Vec<PathBuf> {
    let mut roots = vec![default];
    if let Some(path) = std::env::var_os(env).filter(|v| !v.is_empty()) {
        let path = PathBuf::from(path).join(suffix);
        if !roots.contains(&path) {
            roots.push(path);
        }
    }
    roots
}

fn event(
    backend: &str,
    model: &str,
    timestamp_ms: Option<i64>,
    offset: u64,
    input: u64,
    output: u64,
    cached: u64,
    total: u64,
) -> Option<UsageEvent> {
    let input = input.max(cached);
    let total = total.max(input.saturating_add(output));
    (total > 0).then(|| UsageEvent {
        backend: backend.into(),
        model: clean_model(model),
        timestamp_ms,
        usage: UsageBucket {
            input,
            output,
            cached,
            total,
            requests: 1,
        },
        offset,
        session_id: None,
    })
}

/// Whole-file formats: events with their record index, no line checkpoint.
fn whole_file_scan(events: Vec<UsageEvent>, sink: &mut dyn FnMut(UsageEvent)) -> LineScan {
    for event in events {
        sink(event);
    }
    LineScan { bytes: 0, hash: 0, checkpoint_hash: None }
}

fn path_id(path: &Path) -> String {
    crate::session::backend::usage_path_id(path)
}

pub(super) struct GeminiUsage;
impl UsageSource for GeminiUsage {
    fn usage_key(&self) -> &'static str {
        "gemini"
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        roots(home.join(".gemini/tmp"), "GEMINI_CLI_HOME", "tmp")
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        path.parent()
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
            == Some("chats")
            && path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with("session-") && s.ends_with(".json"))
    }
    fn parse_usage_file(&self, path: &Path, fallback: Option<i64>) -> Vec<UsageEvent> {
        let Some(doc) = File::open(path)
            .ok()
            .and_then(|f| serde_json::from_reader::<_, Value>(BufReader::new(f)).ok())
        else {
            return vec![];
        };
        let mut model = "gemini";
        doc["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(index, m)| {
                if let Some(name) = m["model"].as_str().filter(|s| !s.trim().is_empty()) {
                    model = name;
                }
                let t = &m["tokens"];
                event(
                    "gemini",
                    model,
                    event_timestamp_ms(m).or(fallback),
                    index as u64 + 1,
                    json_u64(t, "input"),
                    json_u64(t, "output")
                        .saturating_add(json_u64(t, "thoughts"))
                        .saturating_add(json_u64(t, "tool")),
                    json_u64(t, "cached"),
                    json_u64(t, "total"),
                )
            })
            .collect()
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        _checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        Ok(whole_file_scan(self.parse_usage_file(path, fallback_ms), sink))
    }
    fn usage_source_id(&self, path: &Path) -> String {
        path_id(path)
    }
    // The chat file is rewritten whole as its message list grows.
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Snapshot
    }
}

pub(super) struct PiUsage;
pub(super) struct DroidUsage;
pub(super) struct KodeUsageLedger;
fn jsonl(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()) == Some("jsonl")
}
impl UsageSource for PiUsage {
    fn usage_key(&self) -> &'static str {
        "pi"
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        roots(
            home.join(".pi/agent/sessions"),
            "PI_CODING_AGENT_DIR",
            "sessions",
        )
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        jsonl(path)
    }
    fn parse_usage_file(&self, path: &Path, fallback: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| self.scan_usage_file(path, fallback, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        let mut seen = HashSet::new();
        usage_scan::feed_json_lines(usage_scan::open(path)?, checkpoint, &mut |v, offset| {
            let m = &v["message"];
            if v["type"] != "message" || m["role"] != "assistant" {
                return;
            }
            let Some(model) = m["model"].as_str() else {
                return;
            };
            let model = match m["provider"]
                .as_str()
                .filter(|s| !s.is_empty() && !model.contains('/'))
            {
                Some(provider) => format!("{provider}/{model}"),
                None => model.to_owned(),
            };
            let t = &m["usage"];
            let cached = json_u64(t, "cacheRead").saturating_add(json_u64(t, "cacheWrite"));
            let input = json_u64(t, "input");
            let output = json_u64(t, "output");
            let total = json_u64(t, "totalTokens");
            let input = if total > 0 && total == input.saturating_add(output) {
                input
            } else {
                input.saturating_add(cached)
            };
            if let Some(e) = event(
                "pi",
                &model,
                event_timestamp_ms(v)
                    .or_else(|| event_timestamp_ms(m))
                    .or(fallback),
                offset,
                input,
                output,
                cached,
                total,
            ) {
                if v["id"].as_str().is_none_or(|id| seen.insert(id.to_owned())) {
                    sink(e);
                }
            }
        })
    }
    fn usage_source_id(&self, path: &Path) -> String {
        path_id(path)
    }
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Append
    }
}
impl UsageSource for DroidUsage {
    fn usage_key(&self) -> &'static str {
        "droid"
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        vec![home.join(".factory/sessions")]
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        jsonl(path)
    }
    fn parse_usage_file(&self, path: &Path, fallback: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| self.scan_usage_file(path, fallback, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        let mut seen = HashSet::new();
        usage_scan::feed_json_lines(usage_scan::open(path)?, checkpoint, &mut |v, offset| {
            let m = v.get("message").unwrap_or(v);
            let Some(model) = m["model"].as_str() else {
                return;
            };
            let Some(t) = m.get("usage").or_else(|| m.get("tokenUsage")) else {
                return;
            };
            let n = |a, b| json_u64(t, a).max(json_u64(t, b));
            if let Some(e) = event(
                "droid",
                model,
                event_timestamp_ms(v)
                    .or_else(|| event_timestamp_ms(m))
                    .or(fallback),
                offset,
                n("input_tokens", "inputTokens"),
                n("output_tokens", "outputTokens"),
                n("cached_tokens", "cachedTokens"),
                n("total_tokens", "totalTokens"),
            ) {
                if m["id"].as_str().is_none_or(|id| seen.insert(id.to_owned())) {
                    sink(e);
                }
            }
        })
    }
    fn usage_source_id(&self, path: &Path) -> String {
        path_id(path)
    }
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Append
    }
}
impl UsageSource for KodeUsageLedger {
    fn usage_key(&self) -> &'static str {
        "kode-ledger"
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        roots(home.join(".kode/usage"), "KODE_USAGE_DIR", "")
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        jsonl(path)
            && !matches!(
                path.file_name().and_then(|s| s.to_str()),
                Some(cursor_usage::HOOK_FILE | cursor_usage::CLOUD_FILE)
            )
    }
    fn parse_usage_file(&self, path: &Path, fallback: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| self.scan_usage_file(path, fallback, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        let mut seen = HashSet::new();
        usage_scan::feed_json_lines(usage_scan::open(path)?, checkpoint, &mut |v, offset| {
            let Some(model) = v["model"].as_str() else {
                return;
            };
            let backend = v["backend"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| path.file_stem().and_then(|s| s.to_str()))
                .unwrap_or("unknown")
                .to_lowercase();
            if let Some(e) = event(
                &backend,
                model,
                event_timestamp_ms(v).or(fallback),
                offset,
                json_u64(v, "input_tokens"),
                json_u64(v, "output_tokens"),
                json_u64(v, "cached_tokens"),
                json_u64(v, "total_tokens"),
            ) {
                if v["generation_id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .is_none_or(|id| seen.insert(id.to_owned()))
                {
                    sink(e);
                }
            }
        })
    }
    fn usage_source_id(&self, path: &Path) -> String {
        path_id(path)
    }
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Append
    }
}

pub(super) fn opencode(path: &Path, fallback: Option<i64>) -> Vec<UsageEvent> {
    let Ok(db) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return vec![];
    };
    let _ = db.busy_timeout(std::time::Duration::from_millis(200));
    let mut events = vec![];
    if let Ok(mut stmt) = db.prepare("SELECT data FROM message") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            // Snapshot mode compares totals; offsets are unused and stay zero.
            for raw in rows.flatten().enumerate() {
                let Ok(v) = serde_json::from_str::<Value>(&raw.1) else {
                    continue;
                };
                if v["role"] != "assistant" {
                    continue;
                }
                let t = &v["tokens"];
                let cached =
                    json_u64(&t["cache"], "read").saturating_add(json_u64(&t["cache"], "write"));
                let model = v["modelID"].as_str().unwrap_or("opencode");
                let model = match v["providerID"].as_str() {
                    Some(p) if !p.is_empty() => format!("{p}/{model}"),
                    _ => model.into(),
                };
                if let Some(e) = event(
                    "opencode",
                    &model,
                    v["time"]["created"].as_i64().or(fallback),
                    raw.0 as u64 + 1,
                    json_u64(t, "input").saturating_add(cached),
                    json_u64(t, "output").saturating_add(json_u64(t, "reasoning")),
                    cached,
                    0,
                ) {
                    events.push(e);
                }
            }
        }
    }
    if !events.is_empty() {
        return events;
    }
    if let Ok(mut stmt) = db.prepare("SELECT model, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_updated, time_created FROM session WHERE parent_id IS NULL") {
        let mut index = 0u64;
        if let Ok(rows) = stmt.query_map([], |r| {
            let raw = r.get::<_, Option<String>>(0)?.unwrap_or_default();
            let model = serde_json::from_str::<Value>(&raw).ok().and_then(|v| v["id"].as_str().map(|id| match v["providerID"].as_str() { Some(p) => format!("{p}/{id}"), None => id.into() })).unwrap_or(raw);
            let n = |i| r.get::<_, Option<i64>>(i).ok().flatten().unwrap_or(0).max(0) as u64;
            let cached = n(4).saturating_add(n(5));
            index += 1;
            Ok(event("opencode", &model, r.get::<_, Option<i64>>(6)?.or(r.get(7)?).or(fallback), index, n(1).saturating_add(cached), n(2).saturating_add(n(3)), cached, 0))
        }) { events.extend(rows.flatten().flatten()); }
    }
    events
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(name: &str, data: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("kode-usage-{}-{name}", uuid::Uuid::new_v4()));
        fs::write(&path, data).unwrap();
        path
    }
    #[test]
    fn ledger_and_pi_dedupe_bad_lines() {
        let line = r#"{"backend":" DSH ","model":"example","generation_id":"a","timestamp":"2026-12-06T01:00:00+08:00","input_tokens":5,"cached_tokens":8,"output_tokens":2}"#;
        let path = fixture("ledger.jsonl", &format!("{line}\ninvalid\n{line}\n"));
        let e = KodeUsageLedger.parse_usage_file(&path, None);
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].backend, "dsh");
        assert_eq!(e[0].usage.total, 10);
        assert_eq!(e[0].timestamp_ms, Some(1796490000000));
        fs::remove_file(path).unwrap();
        let line = r#"{"id":"x","type":"message","message":{"role":"assistant","model":"test","usage":{"input":10,"output":2,"cacheRead":5,"totalTokens":17}}}"#;
        let path = fixture("pi.jsonl", &format!("{line}\nbad\n{line}"));
        let e = PiUsage.parse_usage_file(&path, Some(123));
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].usage.total, 17);
        assert_eq!(e[0].timestamp_ms, Some(123));
        fs::remove_file(path).unwrap();
    }
    #[test]
    fn gemini_and_droid() {
        let path = fixture(
            "gemini.json",
            r#"{"messages":[{"model":"test","tokens":{"input":5,"cached":8,"output":1,"thoughts":2,"tool":3}},{"type":"user"},{"tokens":{"total":10}}]}"#,
        );
        let e = GeminiUsage.parse_usage_file(&path, None);
        assert_eq!(e.len(), 2);
        assert_eq!(e[0].usage.total, 14);
        assert_eq!(e[1].model, "test");
        fs::remove_file(path).unwrap();
        let path = fixture(
            "droid.jsonl",
            "bad\n{\"model\":\"test\",\"tokenUsage\":{\"inputTokens\":5,\"outputTokens\":2}}",
        );
        let e = DroidUsage.parse_usage_file(&path, None);
        assert_eq!(e[0].usage.total, 7);
        fs::remove_file(path).unwrap();
    }
    #[test]
    fn opencode_message_precedence() {
        let path = fixture("opencode.db", "");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE message(data TEXT); CREATE TABLE session(parent_id TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER, time_created INTEGER); INSERT INTO session VALUES(NULL,'test',10,2,3,4,5,123,100);").unwrap();
        assert_eq!(opencode(&path, None)[0].usage.total, 24);
        db.execute("INSERT INTO message VALUES (?)",[r#"{"role":"assistant","modelID":"test","tokens":{"input":2,"output":1,"cache":{"read":3}},"time":{"created":123}}"#]).unwrap();
        let e = opencode(&path, None);
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].usage.total, 6);
        drop(db);
        fs::remove_file(path).unwrap();
    }
}
