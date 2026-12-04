//! A log that outlives the app, and a single-file report of it for an issue.
//!
//! Kode's own events, the extensions' process output and the frontend's
//! diagnostic events all end up in one file. Launched from Finder or the
//! Dock the app has no terminal to print to, so without the file a failure
//! such as a switch to the dsh view that never completes leaves nothing to
//! look at afterwards.

use std::{
    fmt::Write as _,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use tauri::{AppHandle, Manager};
use tracing_subscriber::fmt::writer::MakeWriterExt;

/// One log file per day; older ones are dropped.
const KEEP_LOG_FILES: usize = 7;
/// Newest lines taken from the app log, so a report stays small enough to attach.
const REPORT_LOG_LINES: usize = 4000;
/// Newest lines taken from each extension backend's output.
const REPORT_EXTENSION_LINES: usize = 400;
/// The most a report reads from any single source before trimming to lines.
const REPORT_READ_BYTES: u64 = 2 * 1024 * 1024;
/// A report never grows past this; the app log is cut first.
const REPORT_MAX_BYTES: usize = 3 * 1024 * 1024;
/// Keys whose value is a credential wherever a log line carries one.
const SECRET_KEYS: &[&str] = &[
    "token",
    "secret",
    "password",
    "passwd",
    "authorization",
    "api_key",
    "api-key",
    "apikey",
    "private_key",
    "access_key",
];
/// Shorter values under a secret key are ids and counts, not credentials.
const SECRET_MIN_LEN: usize = 8;

/// Keeps the log file's writer thread alive until the app exits; dropping it
/// lets the thread write what is left.
pub struct LogGuard {
    #[allow(dead_code)]
    _thread: Mutex<Option<tracing_appender::non_blocking::WorkerGuard>>,
}

/// Where this app keeps its logs, created on demand.
pub fn log_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|error| format!("log directory is not available: {error}"))?;
    fs::create_dir_all(&dir)
        .map_err(|error| format!("create log directory {}: {error}", dir.display()))?;
    Ok(dir)
}

/// Write the log to a daily file as well as the terminal. The extension
/// backends' output goes in too: a dsh host that never reports ready is the
/// case this file exists for. The returned guard must outlive the app.
pub fn init_logging(dir: &Path) -> Result<LogGuard, String> {
    let file = tracing_appender::rolling::RollingFileAppender::builder()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("kode.log")
        .max_log_files(KEEP_LOG_FILES)
        .build(dir)
        .map_err(|error| format!("open log file in {}: {error}", dir.display()))?;
    let (file, guard) = tracing_appender::non_blocking(file);
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        tracing_subscriber::EnvFilter::new("info,kode_gui=debug,kode_core=debug,extension=debug")
    });
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        // Plain text: the file is read by people and by the report.
        .with_ansi(false)
        .with_writer(file.and(std::io::stdout))
        .try_init()
        .map_err(|error| format!("logging is already initialised: {error}"))?;
    Ok(LogGuard {
        _thread: Mutex::new(Some(guard)),
    })
}

/// Frontend events, written into the same log so both sides line up in time.
#[tauri::command]
pub fn diag_log(lines: Vec<String>) {
    for line in lines {
        tracing::info!(target: "frontend", "{line}");
    }
}

/// Write a report for an issue to `path`; returns its size in bytes.
/// `context` is the frontend's state as JSON.
#[tauri::command]
pub async fn export_diagnostics(
    app: AppHandle,
    path: String,
    context: String,
) -> Result<usize, String> {
    let runtime_info = match tokio::time::timeout(
        std::time::Duration::from_secs(2),
        collect_runtime_diagnostics(),
    )
    .await
    {
        Ok(text) => text,
        Err(_) => "workbench probe timed out after 2s\n".to_string(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let report = build_report_with_runtime(&app, &context, Some(&runtime_info))?;
        fs::write(&path, &report).map_err(|error| format!("write {}: {error}", path))?;
        Ok(report.len())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Read-only probe of the shared workbench service and runtime snapshot.
/// Never spawns a new service so exporting diagnostics stays side-effect free.
async fn collect_runtime_diagnostics() -> String {
    let mut out = String::new();
    let Ok(conn_path) = crate::workbench_state::connection_path() else {
        let _ = writeln!(out, "workbench connection path unavailable");
        return out;
    };
    let _ = writeln!(
        out,
        "connection_file: {} (exists={})",
        conn_path.display(),
        conn_path.exists()
    );
    let Ok(bytes) = tokio::fs::read(&conn_path).await else {
        let _ = writeln!(out, "workbench connection file unreadable or missing");
        return out;
    };
    let Ok(conn) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        let _ = writeln!(out, "workbench connection file is invalid JSON");
        return out;
    };
    let url = conn["url"].as_str().unwrap_or("").trim_end_matches('/');
    let _ = writeln!(
        out,
        "url: {url} server_command: {} server_args: {}",
        conn["server_command"].as_str().unwrap_or("-"),
        conn["server_args"]
    );
    let Some(token_path) = conn["token_file"].as_str() else {
        return out;
    };
    let Ok(token) = tokio::fs::read_to_string(token_path).await else {
        let _ = writeln!(out, "token_file unreadable: {token_path}");
        return out;
    };
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_millis(1200))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return out;
    };
    let node_url = format!("{url}/api/v1/messaging/node");
    match client.get(&node_url).bearer_auth(token.trim()).send().await {
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let _ = writeln!(out, "node_health: HTTP {status} {body}");
        }
        Err(error) => {
            let _ = writeln!(out, "node_health: error ({error})");
        }
    }
    let sessions_url = format!("{url}/api/v1/messaging/runtime/sessions");
    match client
        .get(&sessions_url)
        .bearer_auth(token.trim())
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status();
            if status.is_success() {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    let runtimes = &json["runtimes"];
                    let count = json["sessions"].as_array().map_or(0, Vec::len);
                    let mut by_runtime: std::collections::BTreeMap<String, usize> =
                        Default::default();
                    for row in json["sessions"].as_array().into_iter().flatten() {
                        let key = format!(
                            "{}:{}",
                            row["runtime"].as_str().unwrap_or("?"),
                            row["status"].as_str().unwrap_or("?")
                        );
                        *by_runtime.entry(key).or_default() += 1;
                    }
                    let _ = writeln!(
                        out,
                        "runtimes: {runtimes} sessions_total={count} breakdown={by_runtime:?}"
                    );
                }
            } else {
                let _ = writeln!(out, "runtime_sessions: HTTP {status}");
            }
        }
        Err(error) => {
            let _ = writeln!(out, "runtime_sessions: error ({error})");
        }
    }
    out
}

/// Newest log files first.
fn log_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("kode.log."))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files.reverse();
    files
}

/// The last `max_bytes` of a file, cut to whole lines.
fn tail(path: &Path, max_bytes: u64) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let start = size.saturating_sub(max_bytes);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if start > 0 {
        // The first line is probably cut in half.
        text = text
            .split_once('\n')
            .map(|(_, rest)| rest.to_owned())
            .unwrap_or_default();
    }
    let lines: Vec<&str> = text.lines().collect();
    let keep = lines.len().saturating_sub(REPORT_LOG_LINES);
    lines[keep..].join("\n")
}

fn extension_data_markers(data_dir: &Path) -> String {
    let mut parts = Vec::new();
    for (label, rel) in [
        ("node_runtime", "node-runtime"),
        ("legacy_node", "node-24"),
        ("install_complete", "runtime/install.complete"),
        ("plugin_stamp", "plugin.stamp"),
        ("cordis_yml", "dsh-home/profiles/kode/cordis.yml"),
        ("profile_lock", "dsh-home/profiles/kode/package.json.lock"),
        ("install_lock", "install.lock"),
        ("install_sqlite", "install.sqlite"),
    ] {
        let path = data_dir.join(rel);
        if path.exists() {
            if label == "install_complete" {
                let version = fs::read_to_string(&path)
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                parts.push(if version.is_empty() {
                    label.to_string()
                } else {
                    format!("{label}={version}")
                });
            } else {
                parts.push(label.to_string());
            }
        }
    }
    parts.join(" ")
}

fn newest(lines: Vec<String>) -> Vec<String> {
    let keep = lines.len().saturating_sub(REPORT_EXTENSION_LINES);
    lines[keep..].to_vec()
}

/// `2026-12-04T05:48:33Z`, the same clock the log lines carry.
fn utc_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|passed| passed.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        secs % 86_400 / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// Days since 1970-01-01 to a calendar date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if month <= 2 { year + 1 } else { year },
        month as u32,
        day as u32,
    )
}

/// The report: what is installed and running, then the newest lines of every
/// log, with credentials masked.
#[allow(dead_code)]
pub fn build_report(app: &AppHandle, context: &str) -> Result<String, String> {
    build_report_with_runtime(app, context, None)
}

pub fn build_report_with_runtime(
    app: &AppHandle,
    context: &str,
    runtime_info: Option<&str>,
) -> Result<String, String> {
    let started = Instant::now();
    // The log's writer thread puts each line in the file as it comes, so the
    // file is read as it is.
    let dir = log_dir(app)?;
    let mut out = String::new();
    let _ = writeln!(out, "Kode diagnostics");
    let _ = writeln!(out, "Generated: {}", utc_now());
    let _ = writeln!(
        out,
        "App: {} on {} {}",
        app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    let _ = writeln!(out, "Log directory: {}", dir.display());
    let persisted = crate::persistence::load();
    let runtime_tabs = persisted
        .tabs
        .iter()
        .filter(|tab| tab.transport_kind.as_deref() == Some("runtime"))
        .count();
    let _ = writeln!(out, "\n== Persisted state ==");
    let _ = writeln!(
        out,
        "session_view={} tabs_total={} runtime_tabs={runtime_tabs}",
        persisted.session_view.as_deref().unwrap_or("unset (tui)"),
        persisted.tabs.len()
    );
    if let Some(info) = runtime_info {
        let _ = writeln!(out, "\n== Workbench & Runtime ==");
        out.push_str(info);
    }
    let _ = writeln!(out, "\n== Frontend state ==");
    match serde_json::from_str::<serde_json::Value>(context) {
        Ok(value) => {
            let _ = writeln!(
                out,
                "{}",
                redact(&serde_json::to_string_pretty(&value).unwrap_or_default())
            );
        }
        Err(_) => {
            let _ = writeln!(out, "{}", redact(context));
        }
    }
    let _ = writeln!(out, "\n== Extensions ==");
    if let Some(host) = app.try_state::<super::extensions::ExtensionHost>() {
        let version = app.package_info().version.to_string();
        let extensions = host.list(&version).unwrap_or_default();
        for info in &extensions {
            let manifest = info.manifest.as_ref();
            let name = manifest
                .map(|manifest| manifest.name.as_str())
                .unwrap_or("");
            let version = manifest
                .map(|manifest| manifest.version.as_str())
                .unwrap_or("");
            let _ = writeln!(
                out,
                "{} {} {} enabled={} linked={} compatible={} running={}",
                info.id,
                name,
                version,
                info.enabled,
                info.linked,
                info.compatible,
                info.running
                    .as_ref()
                    .map(|running| format!("pid {} at {}", running.pid, running.url))
                    .as_deref()
                    .unwrap_or("no")
            );
            if let Some(error) = &info.error {
                let _ = writeln!(out, "  error: {}", redact(error));
            }
            let data_dir = host.data_dir(&info.id);
            if data_dir.exists() {
                let markers = extension_data_markers(&data_dir);
                if !markers.is_empty() {
                    let _ = writeln!(out, "  data: {markers}");
                }
            }
        }
        for info in &extensions {
            let lines = host.backend_logs(&info.id);
            if lines.is_empty() {
                continue;
            }
            let _ = writeln!(out, "\n== Extension output: {} (newest last) ==", info.id);
            for line in newest(lines) {
                let _ = writeln!(out, "{}", redact(&line));
            }
        }
    } else {
        let _ = writeln!(out, "extension host unavailable");
    }
    let files = log_files(&dir);
    let mut budget = REPORT_MAX_BYTES;
    for path in files.iter().take(2) {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        let tail = redact(&tail(path, REPORT_READ_BYTES));
        if tail.is_empty() {
            continue;
        }
        let header = format!("\n== App log: {name} (newest last) ==\n");
        let kept: String = if tail.len() > budget {
            let mut start = tail.len() - budget;
            while start < tail.len() && !tail.is_char_boundary(start) {
                start += 1;
            }
            tail[start..].to_owned()
        } else {
            tail
        };
        budget = budget.saturating_sub(kept.len());
        let _ = writeln!(out, "{header}{kept}");
        if budget == 0 {
            break;
        }
    }
    let _ = writeln!(
        out,
        "\n== End of report ({} ms) ==",
        started.elapsed().as_millis()
    );
    Ok(redact(&out))
}

/// Mask the value of every credential a log line may carry, in JSON, query
/// strings and `key: value` prose alike. Ids and counts under such keys are
/// too short to be masked and stay readable.
pub fn redact(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < text.len() {
        let hit = SECRET_KEYS
            .iter()
            .filter_map(|key| lower[index..].find(key).map(|at| at + key.len()))
            .min();
        let Some(key_end) = hit else {
            out.push_str(&text[index..]);
            break;
        };
        let value_start = index + key_end;
        out.push_str(&text[index..value_start]);
        match secret_value(&text[value_start..]) {
            Some((skipped, value)) if value.len() >= SECRET_MIN_LEN => {
                out.push_str(&text[value_start..value_start + skipped]);
                out.push_str("***");
                index = value_start + skipped + value.len();
            }
            // Not a credential after all (`tokens used`, `password=1`): keep
            // looking past this key.
            _ => {
                let step = text[value_start..].chars().next().map_or(0, char::len_utf8);
                out.push_str(&text[value_start..value_start + step]);
                index = value_start + step;
            }
        }
    }
    out
}

/// After a secret key: the separator, then the value. Returns how many bytes
/// the separator takes and the value itself.
fn secret_value(rest: &str) -> Option<(usize, &str)> {
    let bytes = rest.as_bytes();
    let mut position = 0;
    // `"key":"value"` closes the key's quote before the separator.
    if bytes.first() == Some(&b'"') {
        position += 1;
    }
    position += rest[position..]
        .chars()
        .take_while(char::is_ascii_whitespace)
        .map(char::len_utf8)
        .sum::<usize>();
    if !matches!(bytes.get(position), Some(b':') | Some(b'=')) {
        return None;
    }
    position += 1;
    position += rest[position..]
        .chars()
        .take_while(char::is_ascii_whitespace)
        .map(char::len_utf8)
        .sum::<usize>();
    for quote in [b'"', b'\''] {
        if bytes.get(position) == Some(&quote) {
            let value = &rest[position + 1..];
            let end = value.find(quote as char).unwrap_or(value.len());
            return Some((position + 1, &value[..end]));
        }
    }
    // `Bearer <credential>`: the scheme is not the credential.
    if rest[position..]
        .get(..7)
        .is_some_and(|head| head.eq_ignore_ascii_case("Bearer "))
    {
        position += 7;
    }
    let value = &rest[position..];
    let end = value
        .char_indices()
        .find(|(_, character)| !matches!(character, 'A'..='Z' | 'a'..='z' | '0'..='9' | '_' | '.' | '/' | '+' | '=' | '-' | '~' | ':'))
        .map_or(value.len(), |(at, _)| at);
    Some((position, &value[..end]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_masked_wherever_a_key_precedes_them() {
        let cases = [
            ("token=abcdefghijklmnop&other=1", "token=***&other=1"),
            (
                "{\"refresh_token\":\"eyJhbGciOiJIUzI1NiJ9.abc\"}",
                "{\"refresh_token\":\"***\"}",
            ),
            (
                "Authorization: Bearer sk-live-0123456789",
                "Authorization: Bearer ***",
            ),
            (
                "kode://pair?host=x&secret=0123456789abcdef",
                "kode://pair?host=x&secret=***",
            ),
            (
                "client_secret: 'ZmFrZXNlY3JldDEyMzQ1Njc4'",
                "client_secret: '***'",
            ),
            (
                "api_key = AIzaSyA1234567890abcdefghijklmnop",
                "api_key = ***",
            ),
            ("password=hunter2", "password=hunter2"),
        ];
        for (input, expected) in cases {
            assert_eq!(redact(input), expected, "{input}");
        }
    }

    #[test]
    fn counts_ids_and_plain_words_under_secret_keys_stay_readable() {
        let text = "tokens used: 12345, input_tokens=3210, \"total_tokens\": {\"input\": 12}, token_count=40000";
        assert_eq!(redact(text), text);
        let text = "no credentials here, only the words secret and authorization";
        assert_eq!(redact(text), text);
    }

    #[test]
    fn the_report_lists_the_log_files_newest_last_and_masks_them() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("kode.log.2026-12-03"), "old\n").unwrap();
        fs::write(
            dir.path().join("kode.log.2026-12-04"),
            "2026-12-04T05:48:33Z  INFO token=abcdefghijklmnop1234\nlatest\n",
        )
        .unwrap();
        fs::write(dir.path().join("unrelated.txt"), "skip\n").unwrap();
        let files = log_files(dir.path());
        assert_eq!(files.len(), 2, "{files:?}");
        assert!(files[0].to_string_lossy().ends_with("2026-12-04"));
        let tail = tail(&files[0], REPORT_READ_BYTES);
        assert!(tail.ends_with("latest"), "{tail}");
        assert!(
            redact(&tail).contains("token=***"),
            "the log is masked on the way out"
        );
    }

    #[test]
    fn a_cut_first_line_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kode.log.2026-12-04");
        fs::write(
            &path,
            "first line is long enough to be cut\nsecond\nthird\n",
        )
        .unwrap();
        // 49 bytes in all; the last 18 start inside " be cut".
        let tail = tail(&path, 18);
        assert_eq!(tail, "second\nthird", "{tail}");
    }

    #[test]
    fn dates_match_the_calendar() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(19_000), (2022, 1, 8));
        assert_eq!(civil_from_days(20_791), (2026, 12, 4));
        assert!(utc_now().starts_with("20") && utc_now().ends_with('Z'));
    }

    #[test]
    fn the_log_reaches_a_daily_file_through_the_same_subscriber() {
        let dir = tempfile::tempdir().unwrap();
        let file = tracing_appender::rolling::RollingFileAppender::builder()
            .rotation(tracing_appender::rolling::Rotation::DAILY)
            .filename_prefix("kode.log")
            .max_log_files(KEEP_LOG_FILES)
            .build(dir.path())
            .unwrap();
        let (file, guard) = tracing_appender::non_blocking(file);
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(file.and(std::io::sink))
            .finish();
        tracing::subscriber::with_default(
            subscriber,
            || tracing::info!(target: "frontend", "switch to view started"),
        );
        // Dropping the guard ends the writer thread once it has written everything.
        drop(guard);
        let files = log_files(dir.path());
        assert_eq!(files.len(), 1, "{files:?}");
        let text = fs::read_to_string(&files[0]).unwrap();
        assert!(text.contains("switch to view started"), "{text}");
        assert!(text.contains("INFO frontend"), "{text}");
    }

    #[test]
    fn newest_lines_are_kept_when_trimming() {
        let lines: Vec<String> = (0..REPORT_EXTENSION_LINES + 5)
            .map(|number| number.to_string())
            .collect();
        let kept = newest(lines);
        assert_eq!(kept.len(), REPORT_EXTENSION_LINES);
        assert_eq!(kept.last().map(String::as_str), Some("404"));
    }

    #[test]
    fn extension_data_markers_report_install_state_and_locks() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("runtime")).unwrap();
        fs::write(dir.path().join("runtime/install.complete"), "0.9.1\n").unwrap();
        fs::write(dir.path().join("install.lock"), "{}").unwrap();
        let markers = extension_data_markers(dir.path());
        assert!(markers.contains("install_complete=0.9.1"), "{markers}");
        assert!(markers.contains("install_lock"), "{markers}");
        assert!(!markers.contains("profile_lock"), "{markers}");
    }
}
