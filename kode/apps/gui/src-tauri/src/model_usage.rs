//! Desktop usage from local histories and registered remote bridges.

use std::collections::{HashMap, HashSet};

use kode_bridge::model_usage::{self, ModelUsageRow, ModelUsageSnapshot, ModelUsageTotals};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub async fn model_usage_snapshot(
    period: String,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
    state: State<'_, AppState>,
) -> Result<ModelUsageSnapshot, String> {
    let period = model_usage::normalize_period(&period)?.to_string();
    let since = since_ms.or_else(|| model_usage::period_start_ms(&period));
    let now = chrono::Utc::now().timestamp_millis();
    if until_ms.is_some_and(|at| at < 0 || at > now)
        || since.is_some_and(|at| at < 0 || at > until_ms.unwrap_or(now))
    {
        return Err("Invalid usage time range".into());
    }
    let offset = chrono::Local::now().offset().local_minus_utc() / 60;
    let local_period = period.clone();
    let mut combined = tauri::async_runtime::spawn_blocking(move || {
        model_usage::collect_snapshot(&local_period, since, until_ms, Some(offset))
    })
    .await
    .map_err(|error| format!("model usage task failed: {error}"))??;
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
            ("period", period.as_str()),
            ("timezone_offset_minutes", offset_string.as_str()),
        ];
        if let Some(value) = since_string.as_deref() {
            query.push(("since_ms", value));
        }
        if let Some(value) = until_string.as_deref() {
            query.push(("until_ms", value));
        }
        match tokio::time::timeout(
            std::time::Duration::from_secs(12),
            transport.rest_get("/api/v1/model-usage", &query),
        )
        .await
        {
            Err(_) => combined
                .warnings
                .push(format!("{id}: usage request timed out")),
            Ok(Ok(payload)) => match serde_json::from_value::<ModelUsageSnapshot>(payload) {
                Ok(snapshot) if snapshot.period == period && (until_ms.is_none() || snapshot.until_ms == until_ms) => {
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
    combined.scanned_files += remote.scanned_files;
    combined.warnings.extend(
        remote
            .warnings
            .into_iter()
            .map(|warning| format!("{source}: {warning}")),
    );
    let mut days: HashMap<_, _> = combined.daily.drain(..).map(|day| (day.date.clone(), day)).collect();
    for day in remote.daily {
        let entry = days.entry(day.date.clone()).or_insert_with(|| model_usage::ModelUsageDay {
            date: day.date.clone(), total_tokens: 0, by_backend: HashMap::new(),
        });
        entry.total_tokens = entry.total_tokens.saturating_add(day.total_tokens);
        for (backend, count) in day.by_backend {
            let total = entry.by_backend.entry(backend).or_default();
            *total = total.saturating_add(count);
        }
    }
    combined.daily = days.into_values().collect();
    combined.daily.sort_by(|a,b| a.date.cmp(&b.date));
    let mut timeline: HashMap<_, _> = combined.timeline.drain(..).map(|bucket| (bucket.date.clone(), bucket)).collect();
    for mut bucket in remote.timeline {
        for row in &mut bucket.rows { row.source = source.into(); }
        timeline.entry(bucket.date.clone()).or_insert_with(|| model_usage::ModelUsageTimeBucket {
            date: bucket.date.clone(), rows: Vec::new(),
        }).rows.extend(bucket.rows);
    }
    combined.timeline = timeline.into_values().collect();
    combined.timeline.sort_by(|a,b| a.date.cmp(&b.date));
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn merging_remote_preserves_source_and_daily_counts() {
        let mut local = ModelUsageSnapshot {
            period: "today".into(),
            until_ms: None,
            timeline: Vec::new(),
            scanned_files: 1,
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
        remote.daily.push(model_usage::ModelUsageDay { date: "2026-10-20".into(), total_tokens: 2, by_backend: HashMap::from([("codex".into(), 2)]) });
        remote.timeline.push(model_usage::ModelUsageTimeBucket { date: "2026-10-21T01:00".into(), rows: remote.rows.clone() });
        merge_remote(&mut local, remote, "server");
        assert_eq!(local.totals.total_tokens, 5);
        assert_eq!(local.rows[0].source, "server");
        assert_eq!(local.daily[0].date, "2026-10-20");
        assert_eq!(local.daily[1].total_tokens, 9);
        assert_eq!(local.daily[1].by_backend["tcodex"], 9);
        assert_eq!(local.timeline[0].rows[0].source, "server");
        assert_eq!(local.scanned_files, 3);
    }
}


#[tauri::command]
pub async fn model_quota_snapshot(force: Option<bool>, state: State<'_, AppState>) -> Result<kode_bridge::quota_usage::BackendQuotaSnapshot, String> {
    let force = force.unwrap_or(false);
    let mut combined = kode_bridge::quota_usage::collect(force).await;
    let remotes: Vec<_> = state.remote_transports.lock().iter().map(|(id,t)|(id.clone(),t.clone())).collect();
    let mut seen = HashSet::new();
    for (id, transport) in remotes {
        if !seen.insert(transport.usage_host_key()) {continue;}
        if let Ok(Ok(value)) = tokio::time::timeout(std::time::Duration::from_secs(10), transport.rest_get("/api/v1/model-quota", &[("force", if force {"1"}else{"0"})])).await {
            if let Ok(snapshot) = serde_json::from_value::<kode_bridge::quota_usage::BackendQuotaSnapshot>(value) {
                combined.backends.extend(snapshot.backends.into_iter().map(|mut q| {q.source=id.clone();q}));
            }
        }
    }
    Ok(combined)
}
