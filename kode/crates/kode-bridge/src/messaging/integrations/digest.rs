//! Only the host can select the separate digest account. Never accept tool
//! names, author, scope, replacement IDs or force flags from model output.
//!
//! Both model paths share the same host-side evidence check.
use super::{memory_vault, settings};
use crate::messaging::{bots, ext::session_tools, memory_routing::Routing, Hub};

use anyhow::Result;
use kode_memory::{
    mcp_server::{agent_propose, agent_tool, AgentIdentity},
    runtime_context::AutoDigest,
    signals,
    store::Signal,
    Trigger,
};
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
    // Compaction also notifies PA when no sample is due.
    norm_flush: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    quote: Option<String>,
    kind: Option<String>,
    title: Option<String>,
    rule: Option<String>,
    why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    how: Option<String>,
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
    // Every sampled proposal counts once, whether it waits for review or not.
    let mut samples: Vec<i64> = Vec::new();
    let mut released = 0;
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
            Some("stage" | "auto_commit") if recent => samples.push(ts),
            Some("propose") if recent => {
                samples.push(ts);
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
                released += usize::from(removed);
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
    let waiting = legacy.len() + pending.len();
    let slots = || legacy.iter().chain(pending.values());
    let session_used = slots().filter(|(_, same_session)| *same_session).count();
    // A review gives the sample's slot back; an observation keeps its own for
    // the day because nobody will review it.
    let used = samples.len().saturating_sub(released);
    Ok(if cooldown {
        Some(json!({"reason":"cooldown", "used":waiting}))
    } else if used >= max {
        // When the cap was lowered, several samples may need to expire.
        let mut timestamps = samples.clone();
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

fn human(event: &crate::EventEnvelope) -> Option<&str> {
    let p = &event.payload;
    if !matches!(p["source"]["kind"].as_str(), None | Some("human" | "user"))
        || event.r#type != "message"
        || p["role"] != "user"
        || !matches!(p["source_kind"].as_str(), None | Some("human" | "user"))
        || !matches!(p["source"].as_str(), None | Some("human" | "user"))
        || p.get("relay").is_some()
        || p.get("source_report_kind").is_some()
        || p["source"]["form"] == "relay"
        || p["source_form"] == "relay"
        || [
            "system",
            "injected",
            "reflection",
            "is_system",
            "is_injected",
            "system_injected",
            "pa_reflection",
        ]
        .iter()
        .any(|key| !p[*key].is_null() && p[*key] != false)
    {
        return None;
    }
    p["text"].as_str()
}

fn verified(hub: &Hub, routing: &Routing, source: &str, quote: &str) -> bool {
    let Some(ctx) = hub.ctx.upgrade() else {
        return false;
    };
    let matches = |events: &[crate::EventEnvelope]| {
        events
            .iter()
            .rev()
            .filter_map(human)
            .take(12)
            .any(|text| signals::verifies(text, quote))
    };
    if let Some(id) = routing.local_session_id(source) {
        return ctx
            .runtimes
            .history_before(id, 0, None, 256)
            .is_ok_and(|rows| matches(&rows));
    }
    // CLI sessions keep their semantic messages on the bridge bus.
    let id = ctx.sessions.lock().iter().find_map(|(id, session)| {
        (session.session_id.as_deref() == Some(source) || id.to_string() == source).then_some(*id)
    });
    id.is_some_and(|id| ctx.bus.with_history(id, matches))
}

pub(super) async fn submit(
    hub: &Hub,
    source: &str,
    identity: &AgentIdentity,
    args: &Value,
    mut signal: Signal,
) -> Result<Value> {
    let memory = memory_vault(hub)?;
    if signal.trigger != Trigger::ChildReport {
        if let Some(quote) = args["quote"].as_str().filter(|q| q.len() <= 4000) {
            let routing = Routing::new(hub, &memory.root);
            let topic = signals::topic_key(quote);
            if !topic.is_empty()
                && !super::super::pa_local::private_host_session(
                    hub,
                    &routing.session_aliases(source),
                    routing.session_workspace(source).unwrap_or(""),
                )
                && verified(hub, &routing, source, quote)
            {
                signal.trigger = Trigger::ExplicitNorm;
                signal.quote = Some(quote.into());
                signal.topic_key = Some(topic);
            }
        }
    }
    let verified = signal.quote.clone();
    let result = agent_propose(&memory.store, &memory.budget, identity, args, signal).await?;
    if let (Some(quote), Some(id), Some("auto_committed")) =
        (verified, result["id"].as_str(), result["status"].as_str())
    {
        super::super::pa_local::learn(hub, source, &quote, id).await;
    }
    Ok(result)
}

pub async fn run(hub: &Hub, input: Request) -> Result<Value> {
    if super::super::pa_local::is_incognito(&input.session) {
        return Ok(json!({"reason":"pa_private"}));
    }
    let compact =
        (input.norm_flush.as_deref() == Some("compact_boundary")).then(|| input.session.clone());
    static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _writer = WRITER.lock().await;
    let result = run_with_config(hub, input, AutoDigest::load()).await;
    if let (Some(session), Some(ctx)) = (compact, hub.ctx.upgrade()) {
        let routing = Routing::new(hub, &crate::resolve_memory_root());
        if let Some(id) = routing
            .session_aliases(&session)
            .iter()
            .find_map(|s| s.parse::<u64>().ok())
        {
            ctx.bus.emit(crate::EventEnvelope::new(
                id,
                "compact_boundary",
                json!({"settled":true}),
            ));
        }
    }
    result
}

async fn run_with_config(hub: &Hub, input: Request, config: AutoDigest) -> Result<Value> {
    if input.backend.trim().is_empty() {
        return Ok(json!({"reason":"invalid_backend"}));
    }
    if !config.enabled
        || (!config.on_child_report
            && (!input.report_sources.is_empty() || input.report_task.is_some()))
    {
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
        sources.push(
            if routing.digest_allowed(&input.session, std::slice::from_ref(&qualified)) {
                qualified.clone()
            } else {
                session
            },
        );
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
    let workspace = routing
        .session_workspace(&input.session)
        .and_then(|cwd| std::fs::canonicalize(cwd).ok());
    // A private PA session is excluded before any sampling or Tier 1 norm
    // admission. DSH also drops the request client-side, so private text
    // never leaves the conversation. Workspace-scoped privacy is covered too.
    let aliases = routing.session_aliases(&input.session);
    if crate::messaging::pa_local::private_host_session(
        hub,
        &aliases,
        workspace
            .as_deref()
            .and_then(|path| path.to_str())
            .unwrap_or(""),
    ) {
        return Ok(json!({"reason":"pa_private"}));
    }
    let mut identity = routing.identity(&input.session, bot);
    identity.author = format!("auto_digest:{}", identity.author);
    identity.record_usage = false;
    if input.norm_flush.is_some() {
        return Ok(json!({"reason":"boundary"}));
    }
    // Attribute proposal metrics to the validated child when present. Review
    // cooldown and the rolling quota still follow the digest author.
    identity.session =
        remote_task_quota.unwrap_or_else(|| routing.digest_quota_session(&input.session, &sources));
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
            "content_locale": config.content_locale(),
            "quota_bucket": identity.author,
            "local_node_id": hub.node_id(),
            "local_report_session": (input.report_task.is_none() && remote_node.is_none() && sources.len() == 1).then_some(&identity.session),
        }));
    };
    let (Some(rule), Some(why)) = (
        draft.rule.as_deref().filter(|text| !text.trim().is_empty()),
        draft.why.as_deref().filter(|text| !text.trim().is_empty()),
    ) else {
        tracing::warn!("Skipping auto_digest draft with missing or blank rule or why");
        return Ok(json!({"reason":"invalid_schema"}));
    };
    if let Err(error) =
        kode_memory::mcp_server::validate_structured_memory_fields(rule, why, draft.how.as_deref())
    {
        tracing::warn!(%error, "Skipping auto_digest draft with invalid structured markdown");
        return Ok(json!({"reason":"invalid_schema"}));
    }
    if !(0.8..=1.0).contains(&draft.confidence)
        || draft.evidence.is_empty()
        || draft.evidence.iter().any(|e| e.trim().is_empty())
    {
        return Ok(json!({"reason":"low_confidence"}));
    }
    // Preload is read-only. OR retrieval finds related vocabulary, not
    // duplicates. The vault checks text_overlap and paths under its lock.
    agent_tool(
        "memory_search",
        &json!({"query":rule,"top_k":5,"preload":true}),
        &memory.store,
        &memory.budget,
        &identity,
    )
    .await?;
    if draft.applies_to.len() > 8
        || draft.applies_to.iter().any(|path| {
            path.starts_with('/')
                || path.split('/').any(|p| matches!(p, "" | "." | ".."))
                || path.contains([':', '\\', '*', '?', '[', ']', '{', '}'])
        })
    {
        return Ok(json!({"reason":"invalid_path"}));
    }
    // Inferred knowledge: the vault observes it before it joins the pool.
    let mut args = serde_json::to_value(&draft)?;
    args["tags"] = json!(["auto_digest"]);
    let result = submit(
        hub,
        &input.session,
        &identity,
        &args,
        Signal {
            trigger: if input.report_task.is_some() || !input.report_sources.is_empty() {
                Trigger::ChildReport
            } else {
                Trigger::AutoDigest
            },
            workspace: workspace.clone(),
            duplicate_scopes: identity.scopes(),
            ..Default::default()
        },
    )
    .await?;
    if result["error"] == "out_of_energy" {
        return Ok(
            json!({"reason":"out_of_energy", "current":result["current"],
            "needed":result["needed"], "next_refill_at":result["next_refill_at"]}),
        );
    }
    let reason = match result["status"].as_str() {
        Some("pending_review") => "submitted",
        Some("staged") => "staged",
        Some("auto_committed" | "promoted") => "auto_committed",
        Some("merged") => "merged",
        _ => match result["error"].as_str() {
            Some("duplicate") => "duplicate",
            Some("excluded") => "excluded",
            Some(error) => error,
            None => "error",
        },
    };
    Ok(json!({"reason":reason, "exclusion":result["reason"],
        "quota_bucket": identity.author}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    fn link_child(hub: &Hub, parent: &str, child: &str, node: Option<&str>) {
        crate::messaging::session_tree::link(
            &hub.store,
            crate::messaging::session_tree::Link {
                child,
                child_id: None,
                child_node_id: node,
                parent,
                parent_id: None,
                kind: "subtask",
                title: "Digest fixture",
                agent: None,
                model: None,
            },
        );
    }

    #[tokio::test]
    async fn isolated_vault_review() {
        use crate::messaging::Config;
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
            norm_flush: None,
            draft: Some(Draft {
                quote: None,
                kind: None,
                title: None,
                rule: Some(
                    concat!(
                    "For concurrent JSON settings writers, lock the complete read-modify-write ",
                    "cycle including the rename; atomic rename alone lets two writers read the ",
                    "same snapshot and lose updates."
                )
                    .into(),
                ),
                why: Some("Interleaved writers can lose updates.".into()),
                how: Some("1. Lock the file.\n2. Write and rename.".into()),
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
        for invalid in [
            json!({"why":"Missing rule", "evidence":["fixture"], "confidence":0.95}),
            json!({"rule":"Missing why", "evidence":["fixture"], "confidence":0.95}),
            json!({"rule":"Valid rule", "why":"   ", "evidence":["fixture"], "confidence":0.95}),
            json!({"rule":"Line one\n**Why:** nested heading", "why":"Valid why", "evidence":["fixture"], "confidence":0.95}),
            json!({"rule":"Valid rule", "why":"Unclosed\n```sh\necho 1", "evidence":["fixture"], "confidence":0.95}),
        ] {
            let mut input = request();
            input.draft = Some(serde_json::from_value(invalid).unwrap());
            assert_eq!(
                run_with_config(&hub, input, config.clone()).await.unwrap()["reason"],
                "invalid_schema"
            );
        }
        assert!(mem.store.lock().await.list_pending().unwrap().is_empty());
        let query = request().draft.unwrap().rule.unwrap();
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
        let digest_author = "auto_digest:test-session";
        let capacity = kode_memory::budget::MAX_ENERGY;
        mem.budget
            .lock()
            .await
            .add(digest_author, -capacity)
            .unwrap();
        let blocked = run_with_config(&hub, request(), config.clone())
            .await
            .unwrap();
        assert_eq!(blocked["reason"], "out_of_energy");
        assert!(blocked["current"].as_f64().unwrap() < 1.0);
        mem.budget
            .lock()
            .await
            .add(digest_author, capacity)
            .unwrap();
        // This conversation belongs to no project and no partner. Nothing
        // automatic is written to the shared pool, so the digest waits for review.
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "submitted"
        );
        let pending = mem.store.lock().await.list_pending().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(
            pending[0].body,
            format!("**Rule:**\n{query}\n\n**Why:**\nInterleaved writers can lose updates.\n\n**How:**\n1. Lock the file.\n2. Write and rename.")
        );
        assert!(pending[0]
            .meta
            .title
            .as_deref()
            .unwrap()
            .starts_with("For concurrent JSON"));
        assert_eq!(pending[0].meta.author, digest_author);
        assert_eq!(
            pending[0].meta.trigger_source.as_deref(),
            Some("auto_digest")
        );
        assert!(mem.store.lock().await.list_staged().unwrap().is_empty());
        assert_eq!(mem.budget.lock().await.peek_energy("test-session"), 15.0);
        // A draft waiting for review costs the review price, not the sample price.
        assert!(
            (capacity
                - mem.budget.lock().await.peek_energy(digest_author)
                - kode_memory::budget::COST_REVIEW)
                .abs()
                < 1e-3
        );
        super::super::route_memory(&hub, &mem).await.unwrap();
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "duplicate"
        );
        mem.store
            .lock()
            .await
            .review(&pending[0].meta.id, kode_memory::store::Verdict::Approve)
            .unwrap();
        // The approved note now states the rule: a repeat only adds evidence.
        assert_eq!(
            run_with_config(&hub, request(), config.clone())
                .await
                .unwrap()["reason"],
            "merged"
        );
        assert_eq!(mem.store.lock().await.count().unwrap(), 2);
        let mut scoped = request();
        let draft = scoped.draft.as_mut().unwrap();
        draft.rule =
            Some("Preserve the original file mode on replacement of managed preferences.".into());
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
            link_child(&hub, "test-session", child, node);
            let child_request = |body: &str| {
                let mut input = request();
                input.report_sources = vec![child.rsplit(':').next().unwrap().into()];
                input.report_node = node.map(str::to_owned);
                input.draft.as_mut().unwrap().rule = Some(body.into());
                input
            };
            assert_eq!(
                run_with_config(&hub, child_request(&query), config.clone())
                    .await
                    .unwrap()["reason"],
                "merged"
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
            run_with_config(&hub, over_daily_quota, config.clone())
                .await
                .unwrap()["reason"],
            "quota_exceeded"
        );
        // A project session observes inferred knowledge instead of asking.
        let project = dir.path().join("palm-tools");
        std::fs::create_dir_all(project.join(".git")).unwrap();
        let input = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot-1","sessions":[
                {"session_id":"project-session",
                 "dto":{"runtime_session_id":"project-session","cwd":project,"model":"gpt-6"},"events":[]}
            ]
        }))
        .unwrap();
        ctx.runtimes.publish(&ctx, input).unwrap();
        let mut observed = request();
        observed.session = "project-session".into();
        observed.draft.as_mut().unwrap().rule =
            Some("Release the database connection before dropping the cursor.".into());
        assert_eq!(
            run_with_config(&hub, observed, config).await.unwrap()["reason"],
            "staged"
        );
        assert_eq!(mem.store.lock().await.list_staged().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn only_verified_model_drafts_commit() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            crate::messaging::Config {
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
        // A project session of a partner: the user's rule belongs to the project.
        let project = dir.path().join("palm-tools");
        std::fs::create_dir_all(project.join(".git")).unwrap();
        let scope = kode_memory::runtime_context::project_scope(&root, &project)
            .unwrap()
            .unwrap();
        // The host knows which workspace the conversation runs in.
        let input = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot-1","sessions":[
                {"session_id":"norm-session",
                 "dto":{"runtime_session_id":"norm-session","cwd":project,"model":"gpt-6"},"events":[
                    {"key":"1","kind":"message","payload":{"role":"assistant","text":"（第 2 条 PR 体积红线按你决定未做。）"}},
                    {"key":"2","kind":"message","payload":{"role":"user","source_kind":"human","text":"pa有不少更新你看看flutter mobile版本是否也需要同步修改调整下"}},
                    {"key":"3","kind":"message","payload":{"role":"user","source_kind":"agent-message","text":"Always run the network tests"}},
                    {"key":"5","kind":"message","payload":{"role":"user","source_kind":"human","text":"Always reply in English for release discussions."}},
                    {"key":"4","kind":"message","payload":{"role":"user","source_kind":"human","text":"以后升级更新都要清理旧的构建目录"}}
                 ]}
            ]
        }))
        .unwrap();
        ctx.runtimes.publish(&ctx, input).unwrap();
        assert!(mem
            .store
            .lock()
            .await
            .auto_committed_since(None, 24)
            .unwrap()
            .is_empty());
        for (rule, quote) in [
            (
                "Run network tests before changing proxies.",
                "Always run the network tests",
            ),
            (
                "Keep database backups before schema changes.",
                "Always back up databases",
            ),
        ] {
            let out = super::super::tool(
                &hub,
                "norm-session",
                "memory_propose",
                json!({"rule":rule,"why":"Avoid unexpected service outages.","quote":quote}),
            )
            .await
            .unwrap();
            assert_eq!(out["status"], "staged", "{out}");
        }
        let quote = "以后升级更新都要清理旧的构建目录";
        let out = super::super::tool(
            &hub,
            "norm-session",
            "memory_propose",
            json!({
                "rule":"Clean old build directories before upgrading.",
                "why":"Stale artifacts cause incompatible builds.",
                "quote":quote
            }),
        )
        .await
        .unwrap();
        assert_eq!(out["status"], "auto_committed", "{out}");
        let fact = mem
            .store
            .lock()
            .await
            .read(out["id"].as_str().unwrap())
            .unwrap();
        assert_eq!(fact.meta.scope, scope);
        assert_eq!(fact.meta.quote.as_deref(), Some(quote));
        assert_eq!(fact.meta.trigger_source.as_deref(), Some("user_norm"));
        let quote = "Always reply in English for release discussions.";
        hub.store
            .save_document("pa-local", 0, json!({"pa_main_session_id":"norm-session"}))
            .unwrap();
        let config = AutoDigest {
            enabled: true,
            on_child_report: true,
            ..Default::default()
        };
        let request = |sources: Vec<&str>, rule: &str, why: &str| {
            serde_json::from_value(json!({
            "session":"norm-session","backend":"claude","report_sources":sources,
            "draft":{"quote":quote,"kind":"preference","rule":rule,"why":why,"confidence":0.95,"evidence":["Release discussion"]}
        })).unwrap()
        };
        link_child(&hub, "norm-session", "reporter", None);
        let child = run_with_config(
            &hub,
            request(
                vec!["reporter"],
                "Check migration ordering before opening a database.",
                "Older schemas may lack required columns.",
            ),
            config.clone(),
        )
        .await
        .unwrap();
        assert_eq!(child["reason"], "staged", "{child}");
        let digest = run_with_config(
            &hub,
            request(
                vec![],
                "Use English when discussing releases.",
                "Keep release discussions accessible across regions.",
            ),
            config,
        )
        .await
        .unwrap();
        assert_eq!(digest["reason"], "auto_committed", "{digest}");
        let records = mem
            .store
            .lock()
            .await
            .auto_committed_since(None, 24)
            .unwrap();
        assert!(
            records
                .iter()
                .any(|r| r.trigger_source.as_deref() == Some("user_norm") && r.id != fact.meta.id),
            "{records:?}"
        );
        let profile = hub.store.document("pa-local").unwrap();
        assert!(
            profile["value"]["profile"]["taste_slots"]
                .to_string()
                .contains(quote),
            "{profile}"
        );
        let reverted = super::super::memory_revert(&hub, &fact.meta.id, "wrong project")
            .await
            .unwrap();
        assert_eq!(reverted["automatic"], true);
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
            events.extend([
                (approval, 86_401, Some("b")),
                (approval, 86_401, Some("b")),
                (approval, 86_401, None),
                (approval, 86_401, Some("unrelated")),
            ]);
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

        // Observations count toward the daily samples and are never released by a review.
        let staged = [
            ("propose", 100, Some("b")),
            ("stage", 100, Some("c")),
            ("stage", 100, Some("d")),
        ];
        assert!(check(&staged, 101, 4).is_none());
        assert_eq!(check(&staged, 101, 3).unwrap()["reason"], "quota_exceeded");
        assert_eq!(check(&staged, 101, 3).unwrap()["used"], 3);

        let rejects = [
            ("reject", 100, None),
            ("reject", 100, None),
            ("propose", 100, None),
        ];
        assert_eq!(check(&rejects, 86_499, 1).unwrap()["reason"], "cooldown");
        assert!(check(&rejects, 86_500, 1).is_none());
        assert!(check(&[rejects[0], ("approve", 100, None), rejects[1]], 101, 4).is_none());
        assert_eq!(
            check(&[("blacklist", 100, None)], 101, 4).unwrap()["reason"],
            "cooldown"
        );
    }

    #[tokio::test]
    async fn pa_private_session_skips_digest_and_user_norms() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            crate::messaging::Config {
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
        ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot-1","sessions":[
                {"session_id":"private-session","dto":{"runtime_session_id":"private-session","cwd":dir.path()},"events":[]}
            ]
        })).unwrap()).unwrap();
        let local_id = ctx
            .runtimes
            .resolve_any("dsh", "private-session", &[])
            .unwrap()
            .to_string();
        let _ = crate::messaging::pa_local::update_profile(
            axum::extract::Extension(ctx.clone()),
            axum::Json(serde_json::from_value(json!({
                "private_scopes": [{"scope_kind":"session","scope_id":local_id,"pa_private":true}]
            })).unwrap()),
        )
        .await
        .unwrap();
        let aliases = crate::messaging::pa_local::private_session_ids(&hub);
        assert!(aliases.contains(&local_id));
        assert!(aliases.contains(&format!("kode:runtime:gui:{local_id}")));
        assert!(aliases.contains(&"private-session".to_owned()));
        let request = Request {
            session: "private-session".into(),
            backend: "claude".into(),
            report_sources: vec![],
            report_node: None,
            report_task: None,
            draft: None,
            norm_flush: None,
        };
        let config = AutoDigest {
            enabled: true,
            ..Default::default()
        };
        assert_eq!(
            run_with_config(&hub, request, config).await.unwrap()["reason"],
            "pa_private"
        );
        assert!(mem
            .store
            .lock()
            .await
            .auto_committed_since(None, 24)
            .unwrap()
            .is_empty());
    }
}
