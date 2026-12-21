//! Only the host can select the separate digest account. Never accept tool
//! names, author, scope, replacement IDs or force flags from model output.
use super::{memory_vault, settings};
use crate::messaging::{bots, ext::session_tools, memory_routing::Routing, Hub};
use anyhow::Result;
use kode_memory::{mcp_server::agent_tool, runtime_context::AutoDigest};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, io::BufRead};

const WINDOW_SECONDS: i64 = 86_400;
const SESSION_MAX: usize = 2;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    session: String,
    backend: String,
    #[serde(default)]
    report_sources: Vec<String>,
    report_node: Option<String>,
    report_task: Option<String>,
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
) -> Result<Option<Value>> {
    let mut pending = HashMap::new();
    let mut legacy = Vec::new();
    let (mut refunded, mut rejects) = (0, 0);
    let mut cooldown = false;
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
        let Some(ts) = row["ts"].as_i64().filter(|&ts| ts <= now) else {
            continue;
        };
        let recent = now.saturating_sub(ts) < WINDOW_SECONDS;
        let fact_id = row["fact_id"].as_str().filter(|id| !id.is_empty());
        match row["kind"].as_str() {
            Some("propose") if recent => {
                let same_session = row["session_id"] == session;
                if let Some(id) = fact_id {
                    pending.insert(id.to_owned(), (ts, same_session));
                } else {
                    // Legacy proposals occupy a slot until expiry. Without an ID
                    // a review cannot establish which proposal it approved.
                    legacy.push((ts, same_session));
                }
            }
            Some(kind @ ("approve" | "edit_then_approve" | "reject" | "blacklist")) => {
                let removed = fact_id.is_some_and(|id| pending.remove(id).is_some());
                match kind {
                    "reject" => {
                        rejects += 1;
                        cooldown |= recent && rejects >= 2;
                    }
                    "blacklist" => cooldown |= recent,
                    _ => {
                        rejects = 0;
                        refunded += usize::from(removed);
                    }
                }
            }
            _ => {}
        }
    }
    let used = legacy.len() + pending.len();
    let slots = || legacy.iter().chain(pending.values());
    let session_used = slots().filter(|(_, same_session)| *same_session).count();
    Ok(if cooldown {
        Some(json!({"reason":"cooldown", "used":used}))
    } else if used >= max {
        // When the cap was lowered, several slots may need to expire.
        let mut timestamps: Vec<_> = slots().map(|&(ts, _)| ts).collect();
        let (_, expiry, _) = timestamps.select_nth_unstable(used - max);
        Some(json!({
            "reason":"quota_exceeded", "used":used, "max":max, "approved_refunded":refunded,
            "quota_bucket":author, "quota_checked_at":now,
            "quota_expires_at":expiry.saturating_add(WINDOW_SECONDS),
        }))
    } else if session_used >= SESSION_MAX {
        Some(json!({
            "reason":"session_quota_exceeded", "quota_bucket":author,
            "session_used":session_used, "session_max":SESSION_MAX,
        }))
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
    if input.backend.trim().is_empty() {
        return Ok(json!({"reason":"invalid_backend"}));
    }
    if !config.enabled || (!config.on_child_report && (!input.report_sources.is_empty() || input.report_task.is_some())) {
        return Ok(json!({"reason":"policy_off"}));
    }
    let owner = session_tools::session_owner(hub, &input.session)?;
    let memory = memory_vault(hub)?;
    let routing = Routing::new(hub, &memory.root);
    let bot = owner
        .as_ref()
        .or_else(|| routing.session_bot(&input.session));
    let remote_node = input
        .report_node
        .as_deref()
        .filter(|node| *node != hub.node_id());
    let mut sources: Vec<_> = input
        .report_sources
        .iter()
        .map(|source| match remote_node {
            Some(node) => format!("{node}:{source}"),
            None => source.clone(),
        })
        .collect();
    let mut remote_task_quota = None;
    if let Some(task) = input.report_task.as_deref() {
        if !sources.is_empty() || input.report_node.as_deref() != Some(hub.node_id()) {
            return Ok(json!({"reason":"not_child_report"}));
        }
        let Some((node, session)) = crate::messaging::ext::tasks::remote_digest_source(hub, task)
        else {
            return Ok(json!({"reason":"not_child_report"}));
        };
        let qualified = format!("{node}:{session}");
        // Older task links were stored under the bare session ID.
        sources.push(if routing.digest_allowed(&input.session, std::slice::from_ref(&qualified)) {
            qualified.clone()
        } else {
            session
        });
        remote_task_quota = Some(qualified);
    }
    if !routing.digest_allowed(&input.session, &sources) {
        return Ok(json!({"reason":"not_child_report"}));
    }
    if !config.allows(bot.map(|b| b.id.as_str()), &input.backend) {
        return Ok(json!({"reason":"bot_disabled"}));
    }
    if !bots::memory_policy(bot, settings(hub)?.memory_enabled).enabled {
        return Ok(json!({"reason":"memory_disabled"}));
    }
    let mut identity = routing.identity(&input.session, bot);
    identity.author = format!("auto_digest:{}", identity.author);
    identity.record_usage = false;
    // Attribute proposal metrics to the validated child when present. Review
    // cooldown and the rolling quota still follow the digest author.
    identity.session = remote_task_quota
        .unwrap_or_else(|| routing.digest_quota_session(&input.session, &sources));
    let path = memory.root.join(".kode/metrics.jsonl");
    let author = identity.author.clone();
    let session = identity.session.clone();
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
        return Ok(reason);
    }
    let Some(draft) = input.draft else {
        return Ok(json!({
            "reason": "ready",
            "quota_bucket": identity.author,
            "local_node_id": hub.node_id(),
            "local_report_session": (input.report_task.is_none() && remote_node.is_none() && sources.len() == 1).then_some(&identity.session),
        }));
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
    if result["error"] == "out_of_energy" {
        return Ok(json!({"reason":"out_of_energy", "current":result["current"],
            "needed":result["needed"], "next_refill_at":result["next_refill_at"]}));
    }
    Ok(
        json!({"reason":if result["status"] == "pending_review" { "submitted" }
        else if result["error"] == "duplicate" { "duplicate" } else { "error" },
        "quota_bucket": identity.author}),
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
            max_daily_proposals: 3,
            ..Default::default()
        };
        let request = || Request {
            session: "test-session".into(),
            backend: "antigravity".into(),
            report_sources: vec![],
            report_node: None,
            report_task: None,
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
            "policy_off"
        );
        assert!(mem.store.lock().await.list_pending().unwrap().is_empty());
        let mut delegated = request();
        delegated.report_sources = vec!["unrelated".into()];
        assert_eq!(
            run_with_config(&hub, delegated, config.clone())
                .await
                .unwrap()["reason"],
            "not_child_report"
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
            assert!(
                !store
                    .search(&query, Some("shared"), 5, false)
                    .unwrap()
                    .is_empty()
            );
        }
        let digest_author = "auto_digest:test-session";
        let capacity = kode_memory::budget::MAX_ENERGY;
        mem.budget.lock().await.add(digest_author, -capacity).unwrap();
        let blocked = run_with_config(&hub, request(), config.clone()).await.unwrap();
        assert_eq!(blocked["reason"], "out_of_energy");
        assert!(blocked["current"].as_f64().unwrap() < 1.0);
        mem.budget.lock().await.add(digest_author, capacity).unwrap();
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "submitted"
        );
        super::super::route_memory(&hub, &mem).await.unwrap();
        let pending = mem.store.lock().await.list_pending().unwrap();
        assert_eq!(pending.len(), 1);
        assert!(
            pending[0]
                .meta
                .title
                .as_deref()
                .unwrap()
                .starts_with("For concurrent JSON")
        );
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
            run_with_config(&hub, scoped, config.clone()).await.unwrap()["reason"],
            "submitted"
        );
        assert_eq!(
            mem.store.lock().await.list_pending().unwrap()[0]
                .meta
                .applies_to,
            ["src/settings.rs"]
        );

        // The approved parent proposal released its slot.
        for (child, node, body) in [
            (
                "child-one",
                None,
                "Validate the schema version before deserializing cached configuration.",
            ),
            (
                "node-b:child-two",
                Some("node-b"),
                "Close the database connection before removing temporary fixtures on Windows.",
            ),
        ] {
            crate::messaging::session_tree::link(
                &hub.store,
                crate::messaging::session_tree::Link {
                    child,
                    child_id: None,
                    child_node_id: node,
                    parent: "test-session",
                    parent_id: None,
                    kind: "subtask",
                    title: "Digest fixture",
                    agent: None,
                    model: None,
                },
            );
            let child_request = |body: &str| {
                let mut input = request();
                input.report_sources = vec![child.rsplit(':').next().unwrap().into()];
                input.report_node = node.map(str::to_owned);
                input.draft.as_mut().unwrap().body = body.into();
                input
            };
            assert_eq!(
                run_with_config(&hub, child_request(&query), config.clone())
                    .await
                    .unwrap()["reason"],
                "duplicate"
            );
            let mut submission = child_request(body);
            if let Some(node) = node {
                hub.ext.store.save_task(&serde_json::from_value(json!({
                    "id": "task-remote", "bot": "test", "kind": "task",
                    "title": "Remote fixture", "detail": "", "status": "in_progress", "reason": "",
                    "session_uuid": "child-two", "payload": {"session_node_id": node},
                    "nudged": 0, "last_activity": 0, "created": 0, "updated": 0,
                })).unwrap()).unwrap();
                submission.report_sources.clear();
                submission.report_task = Some("task-remote".into());
                submission.report_node = Some(hub.node_id().into());
            }
            assert_eq!(
                run_with_config(&hub, submission, config.clone())
                    .await
                    .unwrap()["reason"],
                "submitted"
            );
        }
        let mut over_daily_quota = request();
        over_daily_quota.report_sources = vec!["child-one".into()];
        over_daily_quota.draft = None;
        assert_eq!(
            run_with_config(&hub, over_daily_quota, config)
                .await
                .unwrap()["reason"],
            "quota_exceeded"
        );
    }

    #[test]
    fn review_window_and_quota() {
        let check = |events: &[(&str, i64, Option<&str>)], now, max| {
            let rows = events.iter().map(|(kind, ts, fact_id)| {
                json!({"kind":kind,"ts":ts,"fact_id":fact_id,"author":"auto_digest:a","session_id":"s"})
                    .to_string()
            }).collect::<Vec<_>>().join("\n");
            limit(rows.as_bytes(), "auto_digest:a", "s", now, max).unwrap()
        };
        let proposals = [("propose", 86_399, None), ("propose", 86_400, Some("b"))];
        let quota = check(&proposals, 86_400, 12).unwrap();
        assert_eq!(quota["reason"], "session_quota_exceeded");
        assert_eq!(quota["session_used"], 2);
        let quota = check(&proposals, 86_400, 1).unwrap();
        assert_eq!(quota["reason"], "quota_exceeded");
        assert_eq!(quota["quota_expires_at"], 172_800);
        assert!(check(&proposals, 172_799, 12).is_none());
        assert!(check(&proposals, 86_398, 1).is_none());

        for approval in ["approve", "edit_then_approve"] {
            let mut events = proposals.to_vec();
            events.extend([(approval, 86_401, Some("b")), (approval, 86_401, Some("b")),
                (approval, 86_401, None), (approval, 86_401, Some("unrelated"))]);
            assert!(check(&events, 86_401, 2).is_none());
            let quota = check(&events, 86_401, 1).unwrap();
            assert_eq!(quota["used"], 1);
            assert_eq!(quota["approved_refunded"], 1);
        }

        let reviewed = |kind| [("propose", 100, Some("b")), (kind, 101, Some("b"))];
        assert!(check(&reviewed("reject"), 101, 1).is_none());
        let blacklist = check(&reviewed("blacklist"), 101, 1).unwrap();
        assert_eq!(blacklist["reason"], "cooldown");
        assert_eq!(blacklist["used"], 0);

        let rejects = [("reject", 100, None), ("reject", 100, None), ("propose", 100, None)];
        assert_eq!(check(&rejects, 86_499, 1).unwrap()["reason"], "cooldown");
        assert!(check(&rejects, 86_500, 1).is_none());
        assert!(check(&[rejects[0], ("approve", 100, None), rejects[1]], 101, 4).is_none());
        assert_eq!(check(&[("blacklist", 100, None)], 101, 4).unwrap()["reason"], "cooldown");
    }
}
