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
    #[serde(default)]
    report_sources: Vec<String>,
    draft: Option<Draft>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    body: String,
    evidence: Vec<String>,
    confidence: f64,
    #[serde(default)]
    applies_to: Vec<String>,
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
    if !routing.digest_allowed(&input.session, &input.report_sources)
        || !config.allows(bot.map(|b| b.id.as_str()), &input.backend)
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
    // Preload is read-only. OR retrieval finds related vocabulary, not
    // duplicates. The vault checks text_overlap and paths under its lock.
    agent_tool(
        "memory_search",
        &json!({"query":draft.body,"top_k":5,"preload":true}),
        &memory.store,
        &memory.budget,
        &identity,
    )
    .await?;
    let title: String = draft
        .body
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect();
    if draft.applies_to.len() > 8
        || draft.applies_to.iter().any(|path| {
            path.starts_with('/')
                || path.split('/').any(|p| matches!(p, "" | "." | ".."))
                || path.contains([':', '\\', '*', '?', '[', ']', '{', '}'])
        })
    {
        return Ok(json!({"reason":"invalid_path"}));
    }
    let result = agent_tool(
        "memory_propose",
        &json!({"body":draft.body,"tags":["auto_digest"],"title":title,"applies_to":draft.applies_to,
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
        // Optional local regression: copy only reviewed Markdown files. Never
        // open the source database or write to the source directory.
        if let Some(source) = std::env::var_os("DIGEST_EVAL_FACTS") {
            let dest = root.join("vault/facts");
            std::fs::create_dir_all(&dest).unwrap();
            let mut count = 0;
            for entry in std::fs::read_dir(source).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_file()
                    && entry.path().extension().is_some_and(|e| e == "md")
                {
                    std::fs::copy(entry.path(), dest.join(entry.file_name())).unwrap();
                    count += 1;
                }
            }
            assert!(count > 0);
            eprintln!("Reviewed files copied into private test vault: {count}");
        }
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
            report_sources: vec![],
            draft: Some(Draft {
                body: concat!(
                    "For concurrent JSON settings writers, lock the complete read-modify-write ",
                    "cycle including the rename; atomic rename alone lets two writers read the ",
                    "same snapshot and lose updates."
                )
                .into(),
                evidence: vec!["Concurrent writer fixture passed".into()],
                applies_to: vec![],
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
        let mut delegated = request();
        delegated.report_sources = vec!["unrelated".into()];
        assert_eq!(
            run_with_config(&hub, delegated, config.clone())
                .await
                .unwrap()["reason"],
            "disabled"
        );
        let query = request().draft.unwrap().body;
        {
            let mut store = mem.store.lock().await;
            let hits = store.search(&query, Some("shared"), 5, false).unwrap();
            eprintln!("Pre-existing shared matches: {}", hits.len());
            if std::env::var_os("DIGEST_EVAL_FACTS").is_none() {
                store
                    .write_for_test(
                        "seed",
                        None,
                        kode_memory::Scope::Shared,
                        "JSON translation files use the same locale identifier as the interface.",
                        vec![],
                        None,
                    )
                    .unwrap();
            }
            assert!(!store
                .search(&query, Some("shared"), 5, false)
                .unwrap()
                .is_empty());
        }
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "submitted"
        );
        super::super::route_memory(&hub, &mem).await.unwrap();
        let pending = mem.store.lock().await.list_pending().unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0]
            .meta
            .title
            .as_deref()
            .unwrap()
            .starts_with("For concurrent JSON"));
        assert_eq!(pending[0].meta.author, "auto_digest:test-session");
        assert_eq!(mem.budget.lock().await.peek_energy("test-session"), 15.0);
        mem.store
            .lock()
            .await
            .review(&pending[0].meta.id, kode_memory::store::Verdict::Approve)
            .unwrap();
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "duplicate"
        );
        let mut scoped = request();
        let draft = scoped.draft.as_mut().unwrap();
        draft.body =
            "Preserve the original file mode on replacement of managed preferences.".into();
        draft.applies_to = vec!["src/settings.rs".into()];
        assert_eq!(
            run_with_config(&hub, scoped, config).await.unwrap()["reason"],
            "submitted"
        );
        assert_eq!(
            mem.store.lock().await.list_pending().unwrap()[0]
                .meta
                .applies_to,
            ["src/settings.rs"]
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
