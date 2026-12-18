//! Only the host can select the separate digest account. Never accept tool
//! names, author, scope, replacement IDs or force flags from model output.
use super::{memory_vault, settings};
use crate::messaging::{bots, ext::session_tools, memory_routing::Routing, Hub};
use anyhow::Result;
use kode_memory::{mcp_server::agent_tool, runtime_context::AutoDigest};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::BufRead;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    session: String,
    backend: String,
    draft: Option<Draft>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    body: String,
    evidence: Vec<String>,
    confidence: f64,
}

fn limit(
    rows: impl BufRead,
    author: &str,
    session: &str,
    now: i64,
    max: usize,
) -> Result<Option<&'static str>> {
    let (mut daily, mut total, mut rejects, mut until) = (0, 0, 0, 0);
    for line in rows.lines() {
        let line = line?;
        if !line.contains("auto_digest:") {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if row["author"] != author {
            continue;
        }
        let ts = row["ts"].as_i64().unwrap_or_default();
        match row["kind"].as_str() {
            Some("propose") => {
                daily += usize::from(ts / 86400 == now / 86400);
                total += usize::from(row["session_id"] == session);
            }
            Some("approve" | "edit_then_approve") => rejects = 0,
            Some("reject") => {
                rejects += 1;
                if rejects >= 2 {
                    until = ts + 86400
                }
            }
            Some("blacklist") => until = ts + 86400,
            _ => {}
        }
    }
    Ok(if until > now {
        Some("cooldown")
    } else if daily >= max || total >= 2 {
        Some("quota_exceeded")
    } else {
        None
    })
}

pub async fn run(hub: &Hub, input: Request) -> Result<Value> {
    static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _writer = WRITER.lock().await;
    run_with_config(hub, input, AutoDigest::load()).await
}

async fn run_with_config(hub: &Hub, input: Request, config: AutoDigest) -> Result<Value> {
    let owner = session_tools::session_owner(hub, &input.session)?;
    let memory = memory_vault(hub)?;
    let routing = Routing::new(hub, &memory.root);
    let bot = owner
        .as_ref()
        .or_else(|| routing.session_bot(&input.session));
    if !config.allows(bot.map(|b| b.id.as_str()), &input.backend)
        || !bots::memory_policy(bot, settings(hub)?.memory_enabled).enabled
    {
        return Ok(json!({"reason":"disabled"}));
    }
    let mut identity = routing.identity(&input.session, bot);
    identity.author = format!("auto_digest:{}", identity.author);
    identity.record_usage = false;
    let path = memory.root.join(".kode/metrics.jsonl");
    let author = identity.author.clone();
    let session = input.session;
    let reason = tokio::task::spawn_blocking(move || {
        let rows = std::io::BufReader::new(std::fs::File::open(path)?);
        limit(
            rows,
            &author,
            &session,
            chrono::Utc::now().timestamp(),
            config.max_daily_proposals as usize,
        )
    })
    .await??;
    if let Some(reason) = reason {
        return Ok(json!({"reason":reason}));
    }
    let Some(draft) = input.draft else {
        return Ok(json!({"reason":"ready"}));
    };
    if !(0.8..=1.0).contains(&draft.confidence)
        || draft.body.trim().is_empty()
        || draft.evidence.is_empty()
        || draft.evidence.iter().any(|e| e.trim().is_empty())
    {
        return Ok(json!({"reason":"low_confidence"}));
    }
    let hits = agent_tool(
        "memory_search",
        &json!({"query":draft.body,"top_k":5,"compact":true}),
        &memory.store,
        &memory.budget,
        &identity,
    )
    .await?;
    if hits["hits"].as_array().is_some_and(|hits| !hits.is_empty()) {
        return Ok(json!({"reason":"duplicate"}));
    }
    let result = agent_tool(
        "memory_propose",
        &json!({"body":draft.body,"tags":["auto_digest"],
        "confidence":draft.confidence,"evidence":draft.evidence}),
        &memory.store,
        &memory.budget,
        &identity,
    )
    .await?;
    Ok(
        json!({"reason":if result["status"] == "pending_review" { "submitted" }
        else if result["error"] == "out_of_energy" { "quota_exceeded" }
        else if result["error"] == "duplicate" { "duplicate" } else { "error" }}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn isolated_vault_review() {
        use crate::messaging::Config;
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            Config {
                node_id: "test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let root = dir.path().join("memory");
        let mem = Arc::new(crate::MemoryHandle {
            root: root.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&root).unwrap()),
        });
        *hub.memory.lock() = Some(mem.clone());
        let config = AutoDigest {
            enabled: true,
            backends: vec!["claude".into()],
            ..Default::default()
        };
        let request = || Request {
            session: "test-session".into(),
            backend: "claude".into(),
            draft: Some(Draft {
                body: "Restart the device after changing the serial baud rate.".into(),
                evidence: vec!["Serial fixture passed after restart".into()],
                confidence: 0.95,
            }),
        };
        assert_eq!(
            run_with_config(&hub, request(), AutoDigest::default())
                .await
                .unwrap()["reason"],
            "disabled"
        );
        assert!(mem.store.lock().await.list_pending().unwrap().is_empty());
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "submitted"
        );
        super::super::route_memory(&hub, &mem).await.unwrap();
        let pending = mem.store.lock().await.list_pending().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].meta.author, "auto_digest:test-session");
        assert_eq!(mem.budget.lock().await.peek_energy("test-session"), 15.0);
        mem.store
            .lock()
            .await
            .review(&pending[0].meta.id, kode_memory::store::Verdict::Approve)
            .unwrap();
        assert_eq!(
            run_with_config(&hub, request(), config).await.unwrap()["reason"],
            "duplicate"
        );
    }

    #[test]
    fn review_window_and_quota() {
        let check = |events: &[&str], now| {
            let rows = events
                .iter()
                .map(|kind| {
                    json!({"kind":kind,"ts":100,"author":"auto_digest:a","session_id":"s"})
                        .to_string()
                })
                .collect::<Vec<_>>()
                .join("\n");
            limit(rows.as_bytes(), "auto_digest:a", "s", now, 4).unwrap()
        };
        assert_eq!(check(&["reject", "reject"], 86499), Some("cooldown"));
        assert_eq!(check(&["reject", "reject"], 86500), None);
        assert_eq!(check(&["reject", "approve", "reject"], 101), None);
        assert_eq!(check(&["blacklist"], 101), Some("cooldown"));
        assert_eq!(
            check(&["propose", "propose"], 90000),
            Some("quota_exceeded")
        );
    }
}
