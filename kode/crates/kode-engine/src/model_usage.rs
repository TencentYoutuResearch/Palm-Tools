//! Desktop usage & quota snapshots unified with DSH (`@kode/dsh`).
//!
//! 1. When `kode.new-ui` (`dsh` extension runtime) is online, delegates `/api/kode/model-usage?scope=devices`
//!    directly to it so Kode and DSH share 100% identical multi-device totals (including `dsh_web`-only SSH
//!    hosts in `unified-hosts.json`, such as `wechat-server` and `paradix-cvm`).
//! 2. Before `kode.new-ui` starts (or when disabled), reads recent entries from `~/.config/kode/dsh-model-usage-cache.json`
//!    for preset periods or collects local + connected bridge snapshots, tagging local rows as `local` (`此计算机`).
//! 3. Quota and custom CLI avatar mappings read from the shared Kode workbench service (`workbench_state::connection`),
//!    matching DSH's `session-index.value.presentation.agentAvatars` and `/api/v1/messaging/model-quota`.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use kode_bridge::model_usage::{
    self, ModelUsageDevice, ModelUsageRow, ModelUsageSnapshot, ModelUsageTotals,
};
use serde_json::Value;
use crate::host::AppHandle;

use crate::state::AppState;

/// Cached `(running_url, origin, cookie_header)` for loopback `kode.new-ui` (`dsh web`).
static DSH_SESSION_COOKIE: LazyLock<Mutex<Option<(String, String, String)>>> =
    LazyLock::new(|| Mutex::new(None));

async fn dsh_extension_get(app: &AppHandle, path_and_query: &str) -> Option<Value> {
    let host = app.try_state::<crate::extensions::ExtensionHost>()?;
    let running = host.backend_status("kode.new-ui")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;

    let cached = DSH_SESSION_COOKIE
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .filter(|(url, _, _)| *url == running.url);

    let (origin, cookie) = if let Some((_, origin, cookie)) = cached {
        (origin, cookie)
    } else {
        let parsed = reqwest::Url::parse(&running.url).ok()?;
        if !matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")) {
            return None;
        }
        let port = parsed.port_or_known_default()?;
        let origin = format!("{}://{}:{port}", parsed.scheme(), parsed.host_str()?);
        let login = client.get(&running.url).send().await.ok()?;
        let cookies: Vec<String> = login
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|val| val.to_str().ok())
            .filter_map(|raw| raw.split(';').next())
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(str::to_owned)
            .collect();
        if cookies.is_empty() {
            return None;
        }
        let joined = cookies.join("; ");
        if let Ok(mut guard) = DSH_SESSION_COOKIE.lock() {
            *guard = Some((running.url.clone(), origin.clone(), joined.clone()));
        }
        (origin, joined)
    };

    let url = format!("{origin}{path_and_query}");
    let resp = client
        .get(&url)
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .ok()?;
    if resp.status() == reqwest::StatusCode::UNAUTHORIZED
        || resp.status() == reqwest::StatusCode::FORBIDDEN
    {
        if let Ok(mut guard) = DSH_SESSION_COOKIE.lock() {
            *guard = None;
        }
        return None;
    }
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<Value>().await.ok()
}

fn read_dsh_usage_disk_cache(period: &str, offset_minutes: i32) -> Option<ModelUsageSnapshot> {
    let path = dirs::home_dir()?.join(".config/kode/dsh-model-usage-cache.json");
    let bytes = std::fs::read(path).ok()?;
    let data: Value = serde_json::from_slice(&bytes).ok()?;
    if data["version"].as_u64() != Some(1) {
        return None;
    }
    let entries = data["entries"].as_object()?;
    let prefix = format!("true:{period}:{offset_minutes}:");
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut best: Option<(i64, ModelUsageSnapshot)> = None;
    for (key, row) in entries {
        if !key.starts_with(&prefix) || !key.ends_with(':') {
            continue;
        }
        let saved_at = row["savedAt"].as_i64()?;
        // Use disk cache as warm fallback up to 15 minutes when kode.new-ui is offline/starting.
        if now_ms.saturating_sub(saved_at) > 15 * 60_000 {
            continue;
        }
        let snapshot: ModelUsageSnapshot = serde_json::from_value(row["value"].clone()).ok()?;
        if snapshot.period == period && best.as_ref().is_none_or(|(prev, _)| saved_at > *prev) {
            best = Some((saved_at, snapshot));
        }
    }
    best.map(|(_, snap)| snap)
}

fn tag_local_source(snapshot: &mut ModelUsageSnapshot) {
    if snapshot.devices.is_empty() {
        snapshot.devices.push(ModelUsageDevice {
            id: "local".into(),
            name: "此计算机".into(),
        });
    }
    for row in &mut snapshot.rows {
        if row.source.is_empty() {
            row.source = "local".into();
        }
    }
    for bucket in &mut snapshot.timeline {
        for row in &mut bucket.rows {
            if row.source.is_empty() {
                row.source = "local".into();
            }
        }
    }
}

pub async fn model_usage_snapshot(
    app: &AppHandle,
    period: String,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
) -> Result<ModelUsageSnapshot, String> {
    let period = model_usage::normalize_period(&period)?;
    let now = chrono::Utc::now().timestamp_millis();
    let offset = chrono::Local::now().offset().local_minus_utc() / 60;

    // 1. Primary: query `kode.new-ui` (`@kode/dsh`) so SSH hosts in `unified-hosts.json`
    //    (both `kode` bridge endpoints and `dsh_web` tunnels) match DSH 100%.
    let mut dsh_query = format!(
        "/api/kode/model-usage?scope=devices&period={period}&timezone_offset_minutes={offset}"
    );
    if let Some(s) = since_ms {
        dsh_query.push_str(&format!("&since_ms={s}"));
    }
    if let Some(u) = until_ms {
        dsh_query.push_str(&format!("&until_ms={u}"));
    }
    if let Some(value) = dsh_extension_get(app, &dsh_query).await {
        if let Ok(snapshot) = serde_json::from_value::<ModelUsageSnapshot>(value) {
            return Ok(snapshot);
        }
    }

    // 2. Warm disk-cache fallback for preset periods while `kode.new-ui` is starting or disabled.
    if since_ms.is_none() && until_ms.is_none() {
        if let Some(cached) = read_dsh_usage_disk_cache(period, offset) {
            return Ok(cached);
        }
    }

    // 3. Direct Rust collector fallback (local + connected GUI remote transports).
    let since = since_ms.or_else(|| model_usage::period_start_ms(period));
    if until_ms.is_some_and(|at| at < 0 || at > now)
        || since.is_some_and(|at| at < 0 || at > until_ms.unwrap_or(now))
    {
        return Err("Invalid usage time range".into());
    }
    // Use the bridge collector directly: its directory listings are shared
    // with ledger passes, independent of period and explicit time bounds.
    let mut combined = crate::runtime::spawn_blocking(move || {
        model_usage::collect_snapshot(period, since, until_ms, Some(offset))
    })
    .await
    .map_err(|error| format!("model usage task failed: {error}"))??;
    tag_local_source(&mut combined);

    let state = app.require::<AppState>()?;
    let mut remotes: Vec<_> = state
        .remote_transports
        .lock()
        .iter()
        .map(|(id, transport)| (id.clone(), transport.clone()))
        .collect();
    remotes.sort_by(|a, b| a.0.cmp(&b.0));
    let mut seen_servers = HashSet::new();
    for (id, transport) in remotes {
        let host_key = transport.usage_host_key();
        if seen_servers.contains(&host_key) {
            continue;
        }
        let offset_string = offset.to_string();
        let since_string = since.map(|value| value.to_string());
        let until_string = until_ms.map(|value| value.to_string());
        let mut query = vec![
            ("period", period),
            ("timezone_offset_minutes", offset_string.as_str()),
        ];
        if let Some(value) = since_string.as_deref() {
            query.push(("since_ms", value));
        }
        if let Some(value) = until_string.as_deref() {
            query.push(("until_ms", value));
        }
        match tokio::time::timeout(
            Duration::from_secs(12),
            transport.rest_get("/api/v1/model-usage", &query),
        )
        .await
        {
            Err(_) => combined
                .warnings
                .push(format!("{id}: usage request timed out")),
            Ok(Ok(payload)) => match serde_json::from_value::<ModelUsageSnapshot>(payload) {
                Ok(snapshot)
                    if snapshot.period == period
                        && (until_ms.is_none() || snapshot.until_ms == until_ms) =>
                {
                    seen_servers.insert(host_key);
                    merge_remote(&mut combined, snapshot, &id);
                }
                Ok(_) => combined
                    .warnings
                    .push(format!("{id}: unsupported usage range")),
                Err(error) => combined
                    .warnings
                    .push(format!("{id}: invalid usage response: {error}")),
            },
            Ok(Err(error)) if error.status == Some(404) => combined
                .warnings
                .push(format!("{id}: update the remote bridge to view usage")),
            Ok(Err(error)) => combined.warnings.push(format!("{id}: {error}")),
        }
    }
    Ok(combined)
}

fn merge_remote(combined: &mut ModelUsageSnapshot, remote: ModelUsageSnapshot, source: &str) {
    tag_local_source(combined);
    if !combined.devices.iter().any(|d| d.id == source) {
        combined.devices.push(ModelUsageDevice {
            id: source.into(),
            name: source.into(),
        });
    }
    combined.scanned_files += remote.scanned_files;
    combined.warnings.extend(
        remote
            .warnings
            .into_iter()
            .map(|warning| format!("{source}: {warning}")),
    );
    let mut days: HashMap<_, _> = combined
        .daily
        .drain(..)
        .map(|day| (day.date.clone(), day))
        .collect();
    for day in remote.daily {
        let entry = days
            .entry(day.date.clone())
            .or_insert_with(|| model_usage::ModelUsageDay {
                date: day.date.clone(),
                total_tokens: 0,
                by_backend: HashMap::new(),
            });
        entry.total_tokens = entry.total_tokens.saturating_add(day.total_tokens);
        for (backend, count) in day.by_backend {
            let total = entry.by_backend.entry(backend).or_default();
            *total = total.saturating_add(count);
        }
    }
    combined.daily = days.into_values().collect();
    combined.daily.sort_by(|a, b| a.date.cmp(&b.date));
    let mut timeline: HashMap<_, _> = combined
        .timeline
        .drain(..)
        .map(|bucket| (bucket.date.clone(), bucket))
        .collect();
    for mut bucket in remote.timeline {
        for row in &mut bucket.rows {
            row.source = source.into();
        }
        timeline
            .entry(bucket.date.clone())
            .or_insert_with(|| model_usage::ModelUsageTimeBucket {
                date: bucket.date.clone(),
                rows: Vec::new(),
            })
            .rows
            .extend(bucket.rows);
    }
    combined.timeline = timeline.into_values().collect();
    combined.timeline.sort_by(|a, b| a.date.cmp(&b.date));
    for mut row in remote.rows {
        row.source = source.into();
        combined.rows.push(row);
    }
    recalculate(&mut combined.rows, &mut combined.totals);
}

fn recalculate(rows: &mut [ModelUsageRow], totals: &mut ModelUsageTotals) {
    *totals = ModelUsageTotals::default();
    for row in rows.iter() {
        totals.input_tokens = totals.input_tokens.saturating_add(row.input_tokens);
        totals.output_tokens = totals.output_tokens.saturating_add(row.output_tokens);
        totals.cached_tokens = totals.cached_tokens.saturating_add(row.cached_tokens);
        totals.total_tokens = totals.total_tokens.saturating_add(row.total_tokens);
        totals.cost_usd += row.cost_usd;
    }
    rows.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| a.backend.cmp(&b.backend))
            .then_with(|| a.model.cmp(&b.model))
    });
    totals.cost_usd = (totals.cost_usd * 1_000_000.0).round() / 1_000_000.0;
}

fn canonical_avatar_backend_key(profile_id: &str) -> Option<&'static str> {
    let lower = profile_id.trim().to_ascii_lowercase();
    let stripped = lower
        .strip_prefix("builtin-")
        .or_else(|| lower.strip_prefix("kode-"))
        .unwrap_or(&lower);
    match stripped {
        "antigravity" | "agy" => Some("antigravity"),
        "codex" => Some("codex"),
        "tcodex" => Some("tcodex"),
        "claude" => Some("claude"),
        "tclaude" => Some("tclaude"),
        "claude-internal" => Some("claude-internal"),
        "codebuddy" => Some("codebuddy"),
        "cursor" => Some("cursor"),
        "dsh" | "kode" => Some("dsh"),
        _ => None,
    }
}

pub async fn model_usage_agent_avatars() -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok((client, document_url, token)) = crate::workbench_state::connection().await else {
        return out;
    };
    let Ok(resp) = client
        .get(&document_url)
        .bearer_auth(token.trim())
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return out;
    };
    let Ok(doc) = resp.json::<Value>().await else {
        return out;
    };
    let Some(map) = doc
        .pointer("/value/presentation/agentAvatars")
        .and_then(Value::as_object)
    else {
        return out;
    };
    for (profile_id, val) in map {
        let Some(avatar_id) = val.as_str().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let Some(backend_key) = canonical_avatar_backend_key(profile_id) else {
            continue;
        };
        // Prefer explicit `kode-*` / `builtin-*` non-empty entries consistently.
        let prefer = !out.contains_key(backend_key) || profile_id.starts_with("kode-");
        if prefer {
            out.insert(backend_key.to_string(), avatar_id.to_string());
        }
    }
    out
}

pub async fn model_quota_snapshot(
    app: &AppHandle,
    force: Option<bool>,
) -> Result<kode_bridge::quota_usage::BackendQuotaSnapshot, String> {
    let force_bool = force.unwrap_or(false);
    let force_flag = if force_bool { "1" } else { "0" };

    // 1. Prefer `kode.new-ui`'s warm cached quota endpoint when running.
    if let Some(value) =
        dsh_extension_get(app, &format!("/api/kode/model-quota?force={force_flag}")).await
    {
        if let Ok(snapshot) =
            serde_json::from_value::<kode_bridge::quota_usage::BackendQuotaSnapshot>(value)
        {
            return Ok(snapshot);
        }
    }

    // 2. Otherwise query the shared Kode workbench backend (`/api/v1/messaging/model-quota`)
    //    so Kode and DSH share one quota collector and cache.
    if let Ok((client, document_url, token)) = crate::workbench_state::connection().await {
        let base = document_url.trim_end_matches("/workbench/documents/session-index");
        let url = format!("{base}/model-quota?force={force_flag}");
        if let Ok(resp) = client
            .get(&url)
            .bearer_auth(token.trim())
            .timeout(Duration::from_secs(12))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(snapshot) =
                    resp.json::<kode_bridge::quota_usage::BackendQuotaSnapshot>().await
                {
                    return Ok(snapshot);
                }
            }
        }
    }

    // 3. Local in-process fallback.
    Ok(kode_bridge::quota_usage::collect(force_bool).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_avatar_backend_mapping_matches_dsh_profiles() {
        assert_eq!(
            canonical_avatar_backend_key("builtin-antigravity"),
            Some("antigravity")
        );
        assert_eq!(canonical_avatar_backend_key("kode-codex"), Some("codex"));
        assert_eq!(canonical_avatar_backend_key("kode-tcodex"), Some("tcodex"));
        assert_eq!(
            canonical_avatar_backend_key("kode-tclaude"),
            Some("tclaude")
        );
        assert_eq!(
            canonical_avatar_backend_key("kode-codebuddy"),
            Some("codebuddy")
        );
        assert_eq!(
            canonical_avatar_backend_key("builtin-cursor"),
            Some("cursor")
        );
        assert_eq!(canonical_avatar_backend_key("builtin-dsh"), Some("dsh"));
        assert_eq!(
            canonical_avatar_backend_key("kode-gateway-codex"),
            None
        );
    }

    #[test]
    fn merging_remote_preserves_source_devices_and_daily_counts() {
        let mut local = ModelUsageSnapshot {
            period: "today".into(),
            until_ms: None,
            timeline: Vec::new(),
            scanned_files: 1,
            devices: Vec::new(),
            rows: Vec::new(),
            totals: Default::default(),
            daily: vec![kode_bridge::model_usage::ModelUsageDay {
                date: "2026-10-21".into(),
                total_tokens: 4,
                by_backend: HashMap::from([("tcodex".into(), 4)]),
            }],
            warnings: Vec::new(),
        };
        let mut remote = local.clone();
        remote.scanned_files = 2;
        remote.rows.push(ModelUsageRow {
            source: String::new(),
            backend: "tcodex".into(),
            model: "test".into(),
            input_tokens: 3,
            output_tokens: 2,
            cached_tokens: 0,
            total_tokens: 5,
            cost_usd: 0.,
            requests: 1,
        });
        remote.daily[0].total_tokens = 5;
        remote.daily[0].by_backend.insert("tcodex".into(), 5);
        remote.daily.push(model_usage::ModelUsageDay {
            date: "2026-10-20".into(),
            total_tokens: 2,
            by_backend: HashMap::from([("codex".into(), 2)]),
        });
        remote.timeline.push(model_usage::ModelUsageTimeBucket {
            date: "2026-10-21T01:00".into(),
            rows: remote.rows.clone(),
        });
        merge_remote(&mut local, remote, "server");
        assert_eq!(local.totals.total_tokens, 5);
        assert_eq!(local.rows[0].source, "server");
        assert_eq!(local.devices.len(), 2);
        assert_eq!(local.devices[0].id, "local");
        assert_eq!(local.devices[0].name, "此计算机");
        assert_eq!(local.devices[1].id, "server");
        assert_eq!(local.daily[0].date, "2026-10-20");
        assert_eq!(local.daily[1].total_tokens, 9);
        assert_eq!(local.daily[1].by_backend["tcodex"], 9);
        assert_eq!(local.timeline[0].rows[0].source, "server");
        assert_eq!(local.scanned_files, 3);
    }
}
