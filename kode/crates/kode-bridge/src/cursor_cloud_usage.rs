//! Opportunistic Cursor account sync. Usage reads never wait for credentials or network I/O.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use fs2::FileExt;
use kode_core::session::cursor_usage::{self, CloudUsageEvent, CLOUD_FILE};
use serde::{de::IgnoredAny, Deserialize, Serialize};
use serde_json::json;

const ORIGIN: &str = "https://api2.cursor.sh";
const EXCHANGE: &str = "/auth/exchange_user_api_key";
const FILTERED_USAGE: &str = "/aiserver.v1.DashboardService/GetFilteredUsageEvents";
const PAGE_SIZE: u32 = 1_000;
const MAX_PAGES: u32 = 40;
const REFRESH_INTERVAL: Duration = Duration::from_secs(600);
const DAY_MS: i64 = 86_400_000;
const INITIAL_WINDOW_MS: i64 = 30 * DAY_MS;
const OVERLAP_MS: i64 = 2 * DAY_MS;
const CHECKPOINT_FILE: &str = "cursor-cloud-checkpoint.json";

#[derive(Default)]
struct RefreshGate {
    running: bool,
    last_attempt: Option<Instant>,
}

static REFRESH: Mutex<RefreshGate> = Mutex::new(RefreshGate {
    running: false,
    last_attempt: None,
});

struct Refresh;
impl Refresh {
    fn claim() -> Option<Self> {
        let mut state = REFRESH.lock().unwrap_or_else(|err| err.into_inner());
        if state.running
            || state
                .last_attempt
                .is_some_and(|at| at.elapsed() < REFRESH_INTERVAL)
        {
            return None;
        }
        state.running = true;
        Some(Self)
    }
}

impl Drop for Refresh {
    fn drop(&mut self) {
        let mut state = REFRESH.lock().unwrap_or_else(|err| err.into_inner());
        state.running = false;
        state.last_attempt = Some(Instant::now());
    }
}

pub(crate) fn refresh_if_due(home: &Path) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let Some(refresh) = Refresh::claim() else {
        return;
    };
    let home = home.to_owned();
    runtime.spawn(async move {
        let _refresh = refresh;
        let now = chrono::Utc::now().timestamp_millis();
        let Some(plan) = tokio::task::spawn_blocking(move || {
            load_credentials(&home)
                .and_then(|credentials| SyncPlan::open(&home, credentials, now).ok().flatten())
        })
        .await
        .ok()
        .flatten() else {
            return;
        };
        let Ok(Ok(rows)) =
            tokio::time::timeout(Duration::from_secs(75), fetch(&plan, ORIGIN, PAGE_SIZE)).await
        else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || plan.persist(rows)).await;
    });
}

enum Credential {
    ApiKey(String),
    AccessToken(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthFile {
    api_key: Option<String>,
    access_token: Option<String>,
    #[serde(default)]
    signed_out: bool,
}

fn nonempty(value: String) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn load_credentials(home: &Path) -> Option<Credential> {
    if let Some(value) = std::env::var("CURSOR_AUTH_TOKEN").ok().and_then(nonempty) {
        return Some(Credential::AccessToken(value));
    }
    if let Some(value) = std::env::var("CURSOR_API_KEY").ok().and_then(nonempty) {
        return Some(Credential::ApiKey(value));
    }
    let home_file = home.join(".cursor/auth.json");
    if !cfg!(target_os = "macos") {
        let name = if cfg!(windows) { "Cursor" } else { "cursor" };
        if let Some(credential) =
            dirs::config_dir().and_then(|dir| read_auth(&dir.join(name).join("auth.json")))
        {
            return Some(credential);
        }
    }
    read_auth(&home_file)
}

fn read_auth(path: &Path) -> Option<Credential> {
    if !cursor_usage::regular_file(path) {
        return None;
    }
    // Never invoke the CLI, consult Keychain, or refresh/write Cursor's login state.
    let auth: AuthFile = serde_json::from_reader(File::open(path).ok()?.take(64 * 1024)).ok()?;
    if auth.signed_out {
        return None;
    }
    auth.api_key
        .and_then(nonempty)
        .map(Credential::ApiKey)
        .or_else(|| {
            auth.access_token
                .and_then(nonempty)
                .map(Credential::AccessToken)
        })
}

struct SyncPlan {
    credential: Credential,
    root: PathBuf,
    start: i64,
    end: i64,
    _lock: File,
}

#[derive(Deserialize, Serialize)]
struct Checkpoint {
    synced_until_ms: i64,
}

impl SyncPlan {
    fn open(home: &Path, credential: Credential, end: i64) -> Result<Option<Self>> {
        let root = home.join(".kode/usage");
        fs::create_dir_all(&root)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join(".cursor-cloud.lock"))?;
        if FileExt::try_lock_exclusive(&lock).is_err() {
            return Ok(None);
        }
        let checkpoint = fs::read(root.join(CHECKPOINT_FILE))
            .ok()
            .and_then(|data| serde_json::from_slice::<Checkpoint>(&data).ok())
            .map(|state| state.synced_until_ms)
            .filter(|&at| {
                at > 0 && at <= end && cursor_usage::regular_file(&root.join(CLOUD_FILE))
            });
        if checkpoint.is_some_and(|last| (end - last) < REFRESH_INTERVAL.as_millis() as i64) {
            return Ok(None);
        }
        let first = (end - INITIAL_WINDOW_MS).max(0);
        let start = checkpoint.map_or(first, |last| first.max(last - OVERLAP_MS));
        Ok(Some(Self {
            credential,
            root,
            start,
            end,
            _lock: lock,
        }))
    }

    fn persist(&self, rows: Vec<CloudUsageEvent>) -> Result<()> {
        let ledger = self.root.join(CLOUD_FILE);
        let existing: Vec<CloudUsageEvent> = match fs::symlink_metadata(&ledger) {
            Ok(meta) if meta.is_file() => BufReader::new(File::open(&ledger)?)
                .lines()
                .map(|line| Ok(serde_json::from_str(&line?)?))
                .collect::<Result<_>>()?,
            Ok(_) => bail!("Cursor usage ledger is not a regular file"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        let mut keys: HashSet<_> = existing.iter().map(CloudUsageEvent::key).collect();
        let add: Vec<_> = rows.iter().filter(|row| keys.insert(row.key())).collect();
        if !add.is_empty() || !cursor_usage::regular_file(&ledger) {
            let mut file = tempfile::NamedTempFile::new_in(&self.root)?;
            for event in existing.iter().chain(add) {
                serde_json::to_writer(&mut file, event)?;
                file.write_all(b"\n")?;
            }
            file.as_file().sync_all()?;
            file.persist(&ledger)?;
        }
        // Never move the watermark before the complete page set is saved.
        let mut file = tempfile::NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(
            &mut file,
            &Checkpoint {
                synced_until_ms: self.end,
            },
        )?;
        file.persist(self.root.join(CHECKPOINT_FILE))?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsagePage {
    usage_events_display: Option<Vec<WireEvent>>,
    total_usage_events_count: Option<usize>,
    #[serde(default)]
    usage_events: Vec<IgnoredAny>,
    #[serde(flatten)]
    other: HashMap<String, IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireEvent {
    timestamp: Option<WireTimestamp>,
    model: Option<String>,
    conversation_id: Option<String>,
    usage_event_id: Option<String>,
    token_usage: Option<TokenUsage>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WireTimestamp {
    Millis(i64),
    Text(String),
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct TokenUsage {
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
}

impl WireEvent {
    fn into_row(self, start: i64, end: i64) -> Result<Option<CloudUsageEvent>> {
        let Some(usage) = self.token_usage else {
            return Ok(None);
        };
        if [
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
            usage.cache_write_tokens,
        ] == [0; 4]
        {
            return Ok(None);
        }
        let timestamp_ms = match self.timestamp.context("missing Cursor usage timestamp")? {
            WireTimestamp::Millis(value) => value,
            WireTimestamp::Text(value) => value.parse()?,
        };
        if !(start..=end).contains(&timestamp_ms) {
            return Ok(None);
        }
        let model = self
            .model
            .and_then(nonempty)
            .context("missing Cursor usage model")?;
        Ok(Some(CloudUsageEvent {
            event_id: self.usage_event_id.and_then(nonempty),
            timestamp_ms,
            model,
            conversation_id: self.conversation_id.and_then(nonempty),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_write_tokens: usage.cache_write_tokens,
        }))
    }
}

async fn fetch(plan: &SyncPlan, origin: &str, page_size: u32) -> Result<Vec<CloudUsageEvent>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let access_token = match &plan.credential {
        Credential::AccessToken(token) => token.clone(),
        Credential::ApiKey(api_key) => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Exchange {
                access_token: String,
            }
            let response = client
                .post(format!("{origin}{EXCHANGE}"))
                .bearer_auth(api_key)
                .json(&json!({}))
                .send()
                .await?;
            if !response.status().is_success() {
                bail!("Cursor API key exchange failed");
            }
            nonempty(response.json::<Exchange>().await?.access_token)
                .context("missing Cursor access token")?
        }
    };
    let mut rows = Vec::new();
    let mut raw_count = 0;
    let mut total = None;
    for page in 1..=MAX_PAGES {
        let response = client
            .post(format!("{origin}{FILTERED_USAGE}"))
            .bearer_auth(&access_token)
            .header("connect-protocol-version", "1")
            .json(&json!({
                "startDate": plan.start.to_string(),
                "endDate": plan.end.to_string(),
                "page": page,
                "pageSize": page_size,
            }))
            .send()
            .await?;
        if !response.status().is_success() {
            bail!("Cursor usage request failed");
        }
        let reply = response.json::<UsagePage>().await?;
        if ["error", "message", "code"]
            .iter()
            .any(|&key| reply.other.contains_key(key))
        {
            bail!("Cursor usage error response");
        }
        if let Some(count) = reply.total_usage_events_count {
            if total.replace(count).is_some_and(|prior| prior != count) {
                bail!("Cursor usage pagination changed");
            }
        }
        let page_rows = match reply.usage_events_display {
            Some(rows) => rows,
            None if reply.usage_events.is_empty() && reply.other.is_empty() => Vec::new(),
            None => bail!("Cursor usage response has no display events"),
        };
        let len = page_rows.len();
        if len > page_size as usize {
            bail!("invalid Cursor usage page size");
        }
        raw_count += len;
        for row in page_rows {
            if let Some(row) = row.into_row(plan.start, plan.end)? {
                rows.push(row);
            }
        }
        if len < page_size as usize || total == Some(raw_count) {
            if total.is_some_and(|count| raw_count < count) {
                bail!("incomplete Cursor usage pages");
            }
            return Ok(rows);
        }
    }
    bail!("Cursor usage page limit exceeded")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use axum::{
        extract::State,
        http::{HeaderMap, StatusCode},
        routing::post,
        Json, Router,
    };
    use serde_json::Value;

    use super::*;

    #[test]
    fn reads_plain_cursor_credentials_without_using_the_secret_store() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("auth.json");
        assert!(read_auth(&path).is_none());
        for data in [
            r#"{"storedIn":"os-secret-store"}"#,
            r#"{"accessToken":"example","signedOut":true}"#,
            r#"{"refreshToken":"example"}"#,
            r#"{"accessToken":" "}"#,
            "{ broken",
        ] {
            fs::write(&path, data).unwrap();
            assert!(read_auth(&path).is_none());
        }
        fs::write(&path, r#"{"accessToken":"example","apiKey":" key "}"#).unwrap();
        assert!(matches!(read_auth(&path), Some(Credential::ApiKey(key)) if key == "key"));
        fs::write(&path, r#"{"accessToken":"example"}"#).unwrap();
        assert!(
            matches!(read_auth(&path), Some(Credential::AccessToken(token)) if token == "example")
        );
    }

    #[test]
    fn successful_sync_reopens_a_bounded_overlap_and_coalesces_other_processes() {
        let home = tempfile::tempdir().unwrap();
        let plan =
            |at| SyncPlan::open(home.path(), Credential::AccessToken("fake".into()), at).unwrap();
        let end = 1_797_000_000_000;
        let initial = plan(end).unwrap();
        assert_eq!(initial.start, end - INITIAL_WINDOW_MS);
        assert!(plan(end).is_none(), "the ledger may only have one writer");
        initial.persist(vec![]).unwrap();
        drop(initial);
        assert!(
            plan(end + 1_000).is_none(),
            "recent checkpoints suppress duplicate syncs"
        );
        let next = plan(end + 3_600_000).unwrap();
        assert_eq!(next.start, end - OVERLAP_MS);
        drop(next);
        let later = plan(end + 100 * DAY_MS).unwrap();
        assert_eq!(later.start, end + 100 * DAY_MS - INITIAL_WINDOW_MS);
    }

    #[tokio::test]
    async fn fetch_paginates_and_a_failed_refresh_retries_without_losing_or_duplication() {
        #[derive(Default)]
        struct Fixture {
            fail_second_page: AtomicBool,
            requests: Mutex<Vec<Value>>,
        }
        let at = 1_797_000_000_000_i64;
        let fixture = Arc::new(Fixture::default());
        let app = Router::new()
            .route(
                EXCHANGE,
                post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer fake-key");
                    assert_eq!(body, json!({}));
                    Json(json!({"accessToken": "fake-access"}))
                }),
            )
            .route(
                FILTERED_USAGE,
                post(move |State(state): State<Arc<Fixture>>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer fake-access");
                    assert_eq!(headers["connect-protocol-version"], "1");
                    let page = body["page"].as_u64().unwrap();
                    state.requests.lock().unwrap().push(body);
                    if page == 2 && state.fail_second_page.load(Ordering::Relaxed) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"code":"unauthenticated"})));
                    }
                    let row = |id: Option<&str>, timestamp: Value| json!({
                        "usageEventId": id, "timestamp": timestamp, "model": "grok-4",
                        "conversationId": "thread",
                        "tokenUsage": {"inputTokens": 12, "outputTokens": 3, "cacheReadTokens": 4, "cacheWriteTokens": 1},
                    });
                    let rows = if page == 1 {
                        vec![row(Some("id-1"), json!(at.to_string())), row(None, json!(at))]
                    } else {
                        vec![row(Some("id-2"), json!(at))]
                    };
                    (StatusCode::OK, Json(json!({
                        "totalUsageEventsCount": 3, "usageEventsDisplay": rows,
                    })))
                }),
            )
            .with_state(fixture.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let home = tempfile::tempdir().unwrap();
        let plan = |end| {
            SyncPlan::open(home.path(), Credential::ApiKey("fake-key".into()), end)
                .unwrap()
                .unwrap()
        };
        let first = plan(at + 1_000);
        let records = fetch(&first, &origin, 2).await.unwrap();
        assert_eq!(records.len(), 3);
        assert_eq!(records[0].cache_write_tokens, 1);
        first.persist(records).unwrap();
        let checkpoint = first.root.join(CHECKPOINT_FILE);
        let ledger = first.root.join(CLOUD_FILE);
        let before = fs::read_to_string(&checkpoint).unwrap();
        drop(first);

        let next = plan(at + 4_000_000);
        fixture.fail_second_page.store(true, Ordering::Relaxed);
        assert!(fetch(&next, &origin, 2).await.is_err());
        assert_eq!(fs::read_to_string(&checkpoint).unwrap(), before);
        assert_eq!(fs::read_to_string(&ledger).unwrap().lines().count(), 3);
        drop(next);

        fixture.fail_second_page.store(false, Ordering::Relaxed);
        let retry = plan(at + 4_000_000);
        retry
            .persist(fetch(&retry, &origin, 2).await.unwrap())
            .unwrap();
        assert_eq!(fs::read_to_string(ledger).unwrap().lines().count(), 3);
        assert_ne!(fs::read_to_string(checkpoint).unwrap(), before);
        let requests = fixture.requests.lock().unwrap();
        assert_eq!(requests.len(), 6);
        assert_eq!(requests[0]["page"], 1);
        assert_eq!(requests[1]["page"], 2);
        assert_eq!(requests[0]["pageSize"], 2);
        assert_eq!(
            requests[2]["startDate"],
            (at + 1_000 - OVERLAP_MS).to_string()
        );
        assert_eq!(requests[2]["startDate"], requests[4]["startDate"]);
        server.abort();
    }
}
