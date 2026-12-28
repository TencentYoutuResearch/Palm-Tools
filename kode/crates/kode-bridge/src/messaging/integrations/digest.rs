//! Only the host can select the separate digest account. Never accept tool
//! names, author, scope, replacement IDs or force flags from model output.
//!
//! Two kinds of memory come out of a conversation. Knowledge that an agent
//! inferred is sampled by a model from finished turns and enters the
//! observation pool. A rule the user stated is read from the user's own
//! message by [`kode_memory::signals`] and admitted at once; no model sits
//! between the user's words and the vault.
use super::{memory_vault, settings};
use crate::messaging::{bots, ext::session_tools, memory_routing::Routing, Hub};
use crate::MemoryHandle;
use anyhow::Result;
use kode_memory::{
    mcp_server::{agent_propose, agent_tool, propose_host_observation, AgentIdentity},
    runtime_context::AutoDigest,
    signals::{self, NormTracker, Slot},
    store::Signal,
    Trigger,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::BufRead,
    path::PathBuf,
    sync::{Arc, LazyLock},
};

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
    /// One finished turn, for the rules the user stated in it.
    norm: Option<signals::Window>,
    /// Hold on a conversation event (idle, close, compaction): settle the
    /// statements still waiting for their subject to calm down.
    norm_flush: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Draft {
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
            Some("stage") if recent => samples.push(ts),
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

/// One slot per conversation for the statements still under discussion.
static NORMS: LazyLock<std::sync::Mutex<NormTracker>> =
    LazyLock::new(|| std::sync::Mutex::new(NormTracker::new()));

fn with_norms<T>(update: impl FnOnce(&mut NormTracker) -> T) -> T {
    update(&mut NORMS.lock().unwrap_or_else(|error| error.into_inner()))
}

pub(in crate::messaging) fn forget_sessions(aliases: &[String]) {
    with_norms(|tracker| {
        for alias in aliases {
            tracker.forget(alias);
        }
    });
}

pub(in crate::messaging) async fn flush(hub: &Hub, session: &str) -> Result<Value> {
    run_with_config(hub, serde_json::from_value(json!({"session":session,"backend":"pa","norm_flush":"compact_boundary"}))?, AutoDigest::load()).await
}

pub async fn run(hub: &Hub, input: Request) -> Result<Value> {
    if super::super::pa_local::is_incognito(&input.session) {
        return Ok(json!({"reason":"pa_private"}));
    }
    let compact = (input.norm_flush.as_deref() == Some("compact_boundary")).then(|| input.session.clone());
    static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _writer = WRITER.lock().await;
    let result = run_with_config(hub, input, AutoDigest::load()).await;
    if let (Some(session), Some(ctx)) = (compact, hub.ctx.upgrade()) {
        let routing = Routing::new(hub, &crate::resolve_memory_root());
        if let Some(id) = routing.session_aliases(&session).iter().find_map(|s| s.parse::<u64>().ok()) {
            ctx.bus.emit(crate::EventEnvelope::new(id, "compact_boundary", json!({"settled":true})));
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
        workspace.as_deref().and_then(|path| path.to_str()).unwrap_or(""),
    ) {
        // Drop any draft statements still held for this conversation.
        forget_sessions(&aliases);
        return Ok(json!({"reason":"pa_private"}));
    }
    let mut identity = routing.identity(&input.session, bot);
    identity.author = format!("auto_digest:{}", identity.author);
    identity.record_usage = false;
    if input.norm.is_some() || input.norm_flush.is_some() {
        // The user's words need no sampling and no sample quota. Energy still
        // applies, and the vault decides the tier from the scope and subject.
        identity.session = input.session.clone();
        let settled = if let Some(window) = &input.norm {
            with_norms(|tracker| tracker.ingest(&input.session, window))
        } else {
            with_norms(|tracker| tracker.release(&input.session))
        };
        if input.norm_flush.as_deref() == Some("close") {
            with_norms(|tracker| tracker.forget(&input.session));
        }
        let outcomes = commit_norms(hub, &memory, &identity, &input.session, &workspace, settled).await;
        let held = with_norms(|tracker| tracker.held(&input.session));
        return Ok(json!({
            "reason": if outcomes.is_empty() { "norm_held" } else { "norm_committed" },
            "held": held,
            "outcomes": outcomes,
        }));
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
    if let Err(error) = kode_memory::mcp_server::validate_structured_memory_fields(
        rule,
        why,
        draft.how.as_deref(),
    ) {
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
    let result = agent_propose(
        &memory.store,
        &memory.budget,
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

/// Admit the user's settled statements. Each becomes one note whose body keeps
/// the user's words and whose evidence names the conversation and messages.
async fn commit_norms(
    hub: &Hub,
    memory: &Arc<MemoryHandle>,
    identity: &AgentIdentity,
    session: &str,
    workspace: &Option<PathBuf>,
    settled: Vec<Slot>,
) -> Vec<Value> {
    let mut outcomes = Vec::new();
    for slot in settled {
        let composed = signals::compose(&slot);
        let scope = identity.scopes().first().cloned().unwrap_or_default();
        let mut signal = signals::signal(&slot);
        signal.duplicate_scopes = identity.scopes();
        signal.workspace = workspace.clone();
        let args = json!({
            "title": composed.title, "kind": composed.kind.as_str(),
            "tags": ["user_norm"], "confidence": 0.9,
            "evidence": signals::evidence(session, &slot, &scope),
        });
        let result = propose_host_observation(&memory.store, &memory.budget, identity, &args, &composed.body, signal).await;
        if let Ok(value) = &result {
            if value["status"] == "auto_committed" {
                super::super::pa_local::learn(hub, session, &slot.quote, value["id"].as_str().unwrap_or("")).await;
            }
        }
        outcomes.push(match result {
            Ok(ref value) => json!({
                "trigger": slot.trigger.as_str(), "flips": slot.flips,
                "reason": value["status"].as_str().or(value["error"].as_str()).unwrap_or("error"),
                "id": value["id"], "exclusion": value["reason"],
            }),
            Err(error) => json!({"trigger": slot.trigger.as_str(), "reason": "error", "error": error.to_string()}),
        });
    }
    outcomes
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
            norm: None,
            norm_flush: None,
            draft: Some(Draft {
                title: None,
                rule: Some(concat!(
                    "For concurrent JSON settings writers, lock the complete read-modify-write ",
                    "cycle including the rename; atomic rename alone lets two writers read the ",
                    "same snapshot and lose updates."
                )
                .into()),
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
            assert_eq!(run_with_config(&hub, input, config.clone()).await.unwrap()["reason"], "invalid_schema");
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
        draft.rule = Some("Preserve the original file mode on replacement of managed preferences.".into());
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
        observed.draft.as_mut().unwrap().rule = Some("Release the database connection before dropping the cursor.".into());
        assert_eq!(
            run_with_config(&hub, observed, config).await.unwrap()["reason"],
            "staged"
        );
        assert_eq!(mem.store.lock().await.list_staged().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn user_statements_are_admitted_without_a_model() {
        use kode_memory::signals::{Question, UserText, Window};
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
                 "dto":{"runtime_session_id":"norm-session","cwd":project,"model":"gpt-6"},"events":[]}
            ]
        }))
        .unwrap();
        ctx.runtimes.publish(&ctx, input).unwrap();
        let config = AutoDigest {
            enabled: true,
            ..Default::default()
        };
        let norm = |window: Window| Request {
            session: "norm-session".into(),
            backend: "claude".into(),
            report_sources: vec![],
            report_node: None,
            report_task: None,
            draft: None,
            norm: Some(window),
            norm_flush: None,
        };
        let flush = |trigger: &str| Request {
            session: "norm-session".into(),
            backend: "claude".into(),
            report_sources: vec![],
            report_node: None,
            report_task: None,
            draft: None,
            norm: None,
            norm_flush: Some(trigger.into()),
        };
        // A window with only a relayed report is not the user speaking.
        let notice = Window {
            user: vec![UserText {
                id: "n1".into(),
                text: "Kode session message abc: 用户决定以后都走方案 B".into(),
            }],
            ..Default::default()
        };
        assert_eq!(
            run_with_config(&hub, norm(notice), config.clone())
                .await
                .unwrap()["reason"],
            "norm_held"
        );
        // The partner asks, the user decides, and nothing is written until it settles.
        let ask = Window {
            assistant: vec!["方案 A 是冻结旧索引，方案 B 是保持双写。请选择 A 还是 B？".into()],
            ..Default::default()
        };
        assert_eq!(
            run_with_config(&hub, norm(ask), config.clone())
                .await
                .unwrap()["reason"],
            "norm_held"
        );
        let answer = Window {
            user: vec![UserText {
                id: "a1".into(),
                text: "选方案 B，能自动就自动".into(),
            }],
            ..Default::default()
        };
        let held = run_with_config(&hub, norm(answer), config.clone())
            .await
            .unwrap();
        assert_eq!(held["reason"], "norm_held");
        assert_eq!(held["held"], 1);
        assert!(mem
            .store
            .lock()
            .await
            .auto_committed_since(Some(&scope), 24)
            .unwrap()
            .is_empty());
        // Carrying out the plan settles the subject.
        let landed = Window {
            landed: true,
            ..Default::default()
        };
        let settled = run_with_config(&hub, norm(landed), config.clone())
            .await
            .unwrap();
        assert_eq!(settled["reason"], "norm_committed");
        assert_eq!(settled["outcomes"][0]["reason"], "auto_committed");
        assert_eq!(settled["outcomes"][0]["trigger"], "decision");
        let admitted = mem
            .store
            .lock()
            .await
            .auto_committed_since(Some(&scope), 24)
            .unwrap();
        assert_eq!(admitted.len(), 1);
        let fact = mem.store.lock().await.read(&admitted[0].id).unwrap();
        assert_eq!(
            fact.body,
            "**Rule:**\n选方案 B\n\n**Why:**\n能自动就自动\n\n**How:**\n再遇到「方案 A 是冻结旧索引，方案 B 是保持双写。请选择 A 还是 B？」时按此结论执行，除非用户明确改口。"
        );
        assert!(!fact.body.contains("**决策：**") && !fact.body.contains("**How to apply:**"));
        assert_eq!(fact.meta.scope, scope);
        assert_eq!(fact.meta.evidence[0], "session:norm-session");
        assert_eq!(fact.meta.evidence[1], "message:a1");
        // Idle releases what is still held, and closing forgets the conversation.
        let rule = Window {
            user: vec![UserText {
                id: "r1".into(),
                text: "记住：发布说明一律用英文".into(),
            }],
            ..Default::default()
        };
        run_with_config(&hub, norm(rule), config.clone())
            .await
            .unwrap();
        let released = run_with_config(&hub, flush("idle"), config.clone())
            .await
            .unwrap();
        assert_eq!(released["outcomes"][0]["trigger"], "user_norm");
        assert_eq!(released["held"], 0);
        // Approving a memory proposal is never learned as a preference.
        let review = Window {
            user: vec![UserText {
                id: "v1".into(),
                text: "approve".into(),
            }],
            questions: vec![Question {
                tool: "mcp__kode__memory_review".into(),
                text: "{}".into(),
            }],
            review_action: true,
            ..Default::default()
        };
        let outcome = run_with_config(&hub, norm(review), config.clone())
            .await
            .unwrap();
        assert_eq!(outcome["reason"], "norm_held");
        assert_eq!(outcome["held"], 0);
        run_with_config(&hub, flush("close"), config.clone())
            .await
            .unwrap();
        assert_eq!(
            mem.store
                .lock()
                .await
                .auto_committed_since(None, 24)
                .unwrap()
                .len(),
            2
        );
        assert!(mem.store.lock().await.list_pending().unwrap().is_empty());
        // A revert below pauses the shared digest account, so the partner
        // scenario runs first.
        // A partner's main conversation runs in the partner's home and has no
        // project. The user's decisions there are admitted the same way.
        let roster = hub.store.document("bots").unwrap();
        hub.store
            .save_document(
                "bots",
                roster["revision"].as_u64().unwrap(),
                json!({
                    // The roster root is what tells routing that the directory is a
                    // partner's home rather than a project.
                    "root": dir.path().join("bots"),
                    "bots": [{"id": "bot_demo", "name": "Demo", "backend_key": "codex",
                              "main_session": {"runtime": "dsh", "session_id": "bot-session"}}]
                }),
            )
            .unwrap();
        let home = dir.path().join("bots").join("bot_demo");
        std::fs::create_dir_all(&home).unwrap();
        let input = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot-1","sessions":[
                {"session_id":"bot-session",
                 "dto":{"runtime_session_id":"bot-session","cwd":home,"model":"gpt-6"},"events":[]}
            ]
        }))
        .unwrap();
        ctx.runtimes.publish(&ctx, input).unwrap();
        let bot_norm = |window: Window| Request {
            session: "bot-session".into(),
            backend: "codex".into(),
            report_sources: vec![],
            report_node: None,
            report_task: None,
            draft: None,
            norm: Some(window),
            norm_flush: None,
        };
        let ask = Window {
            assistant: vec!["发布说明用中文还是英文？请选择".into()],
            ..Default::default()
        };
        assert_eq!(
            run_with_config(&hub, bot_norm(ask), config.clone())
                .await
                .unwrap()["reason"],
            "norm_held"
        );
        let answer = Window {
            user: vec![UserText {
                id: "b1".into(),
                text: "以后都用英文写".into(),
            }],
            ..Default::default()
        };
        assert_eq!(
            run_with_config(&hub, bot_norm(answer), config.clone())
                .await
                .unwrap()["held"],
            1
        );
        let landed = run_with_config(
            &hub,
            bot_norm(Window {
                landed: true,
                ..Default::default()
            }),
            config.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            landed["outcomes"][0]["reason"], "auto_committed",
            "{landed}"
        );
        {
            let store = mem.store.lock().await;
            let partner_admitted = store
                .auto_committed_since(Some("bot:bot_demo"), 24)
                .unwrap();
            assert_eq!(partner_admitted.len(), 1);
            assert!(
                matches!(
                    partner_admitted[0].trigger_source.as_deref(),
                    Some("decision" | "user_norm" | "correction")
                ),
                "{partner_admitted:?}"
            );
            assert!(store.list_staged().unwrap().is_empty());
            assert!(store.list_pending().unwrap().is_empty());
        }
        // The owner can take an admission back; the partner's budget pauses.
        let reverted = super::super::memory_revert(&hub, &admitted[0].id, "wrong choice")
            .await
            .unwrap();
        assert_eq!(reverted["automatic"], true);
        let trail = mem
            .store
            .lock()
            .await
            .auto_committed_since(None, 24)
            .unwrap();
        assert!(
            trail
                .iter()
                .find(|r| r.id == admitted[0].id)
                .unwrap()
                .reverted
        );
        assert!(
            trail
                .iter()
                .find(|r| r.id != admitted[0].id)
                .unwrap()
                .reverted
                == false
        );
        let author = &fact.meta.author;
        let energy = mem.budget.lock().await.peek_energy(author);
        assert!(
            (kode_memory::budget::MAX_ENERGY
                - energy
                // Three admissions share the digest account: two in the
                // project and one in the partner's scope.
                - kode_memory::budget::COST_AUTO_COMMIT * 3.0
                - kode_memory::budget::PENALTY_REVERT)
                .abs()
                < 1e-3
        );
        assert!(matches!(
            mem.budget.lock().await.try_charge(author, 1.0).unwrap_err(),
            kode_memory::budget::BudgetError::Suspended { .. }
        ));
        let audit = super::super::memory_auto_committed(&hub, 24 * 7, None)
            .await
            .unwrap();
        assert_eq!(audit["counts"]["auto_committed"], 2);
        assert_eq!(audit["counts"]["reverted"], 1);
        assert_eq!(audit["auto_committed"][0]["revert_id"], admitted[0].id);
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
        use kode_memory::signals::{UserText, Window};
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
        let local_id = ctx.runtimes.resolve_any("dsh", "private-session", &[]).unwrap().to_string();
        with_norms(|tracker| {
            tracker.ingest("private-session", &Window {
                user: vec![UserText { id: "before".into(), text: "以后都从 github 远端推送代码".into() }],
                ..Default::default()
            });
            assert_eq!(tracker.held("private-session"), 1);
        });
        let _ = crate::messaging::pa_local::update_profile(
            axum::extract::Extension(ctx.clone()),
            axum::Json(serde_json::from_value(json!({
                "private_scopes": [{"scope_kind":"session","scope_id":local_id,"pa_private":true}]
            })).unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(with_norms(|tracker| tracker.held("private-session")), 0);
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
            norm: Some(Window {
                user: vec![UserText { id: "m1".into(), text: "记住以后都用方案 B".into() }],
                ..Default::default()
            }),
            norm_flush: None,
        };
        let config = AutoDigest { enabled: true, ..Default::default() };
        assert_eq!(
            run_with_config(&hub, request, config).await.unwrap()["reason"],
            "pa_private"
        );
        assert!(mem.store.lock().await.auto_committed_since(None, 24).unwrap().is_empty());
        assert_eq!(with_norms(|tracker| tracker.held("private-session")), 0);
    }
}
