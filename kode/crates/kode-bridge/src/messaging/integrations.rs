//! Shared feature policy. Agent credentials may use enabled tools, while only
//! the owner can change policy or review proposals.
use super::Hub;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) const DEFAULT_DELEGATION_TRIGGER_PROMPT: &str = concat!(
    "When a direct user task clearly matches an enabled delegation role, delegate the matching work before doing it yourself, even when the user does not ask for a new session. ",
    "For example, “分析这个 Bug” (analyze this bug) or “修复这个 Bug” (fix this bug) should go to the bug analysis and repair role.\n\n",
    "Read the enabled delegationRoles with kode_sessions_list and use kode_sessions_create with the matching role_id, context, and expected result. ",
    "Do not duplicate work you already delegated. Follow up and summarize the result for the user; delivery alone does not mean completion.\n\n",
    "When the user assigns part of the work to a suitable Agent, such as independent feature verification, use a Kode session for that part. Prepare any requested tests, reproduction steps, or impact assessment before handing it over. ",
    "Handle brief questions and clarifications yourself. Respect the user's explicit choices about delegation. ",
    "If no role fits or dispatch fails, report it and continue with work the user has not reserved for another Agent."
);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub messaging_enabled: bool,
    pub memory_enabled: bool,
    #[serde(default = "enabled_by_default")]
    pub auto_resume_interrupted: bool,
    #[serde(default)]
    pub auto_archive_delegated_sessions: bool,
    #[serde(default)]
    pub session_naming_prompt: String,
    #[serde(default)]
    pub delegation_trigger_prompt: String,
    #[serde(default)]
    pub worktree_root_dir: String,
    #[serde(default = "enabled_by_default")]
    pub worktree_auto_cleanup: bool,
    #[serde(default = "default_worktree_cleanup_ttl_hours")]
    pub worktree_cleanup_ttl_hours: u64,
    #[serde(default = "enabled_by_default")]
    pub worktree_auto_prune: bool,
    /// Session lifecycle master switch. Disabling it stops every automatic
    /// release/archive/queue decision while keeping the read-only tree.
    #[serde(default = "enabled_by_default")]
    pub session_lifecycle_enabled: bool,
    #[serde(default = "default_idle_minutes")]
    pub session_idle_minutes: u64,
    #[serde(default = "default_archive_retention_days")]
    pub session_archive_retention_days: u64,
    #[serde(default = "default_max_children")]
    pub session_max_children: u64,
    #[serde(default = "default_recent_days")]
    pub session_recent_days: u64,
    /// Link same-account devices through the cloud relay (`peer.link.v1`) when
    /// no direct or SSH peer is configured for them.
    #[serde(default = "enabled_by_default")]
    pub cloud_peers_enabled: bool,
    /// Automatic `runtime_events` retention: export expired rows to a dated
    /// archive before deleting them, from the background maintenance pass.
    #[serde(default = "enabled_by_default")]
    pub runtime_events_retention_enabled: bool,
    #[serde(default = "default_archive_retention_days")]
    pub runtime_events_retention_days: u64,
    #[serde(default = "default_runtime_events_archive_max_bytes")]
    pub runtime_events_archive_max_bytes: u64,
    /// 0 = unlimited; only a warning is emitted when the cap is exceeded.
    #[serde(default)]
    pub runtime_events_archive_total_cap_bytes: u64,
    /// Explicit opt-in to delete the oldest generated archives over the cap.
    #[serde(default)]
    pub runtime_events_archive_prune_enabled: bool,
}
fn enabled_by_default() -> bool {
    true
}
fn default_worktree_cleanup_ttl_hours() -> u64 {
    72
}
fn default_idle_minutes() -> u64 { 24 * 60 }
fn default_archive_retention_days() -> u64 { 30 }
fn default_max_children() -> u64 { 10 }
fn default_recent_days() -> u64 { 7 }
fn default_runtime_events_archive_max_bytes() -> u64 { 512 * 1024 * 1024 }
impl Default for Settings {
    fn default() -> Self {
        Self {
            messaging_enabled: true,
            memory_enabled: true,
            auto_resume_interrupted: true,
            auto_archive_delegated_sessions: false,
            session_naming_prompt: String::new(),
            delegation_trigger_prompt: String::new(),
            worktree_root_dir: String::new(),
            worktree_auto_cleanup: true,
            worktree_cleanup_ttl_hours: default_worktree_cleanup_ttl_hours(),
            worktree_auto_prune: true,
            session_lifecycle_enabled: true,
            session_idle_minutes: default_idle_minutes(),
            session_archive_retention_days: default_archive_retention_days(),
            session_max_children: default_max_children(),
            session_recent_days: default_recent_days(),
            cloud_peers_enabled: true,
            runtime_events_retention_enabled: true,
            runtime_events_retention_days: default_archive_retention_days(),
            runtime_events_archive_max_bytes: default_runtime_events_archive_max_bytes(),
            runtime_events_archive_total_cap_bytes: 0,
            runtime_events_archive_prune_enabled: false,
        }
    }
}

impl Settings {
    pub(super) async fn delegation_policy(&self, hub: &Arc<Hub>) -> Result<(String, String)> {
        let Some(controller) = super::agent_authority::node(hub)? else {
            return Ok((self.delegation_trigger_prompt.clone(), DEFAULT_DELEGATION_TRIGGER_PROMPT.into()));
        };
        let response = super::agent_authority::request_delegation(hub, &controller, None, None).await?;
        let prompt = response["prompt"].as_str().context("invalid delegation policy")?;
        let default = response["default_prompt"].as_str().filter(|s| !s.is_empty()).context("invalid default delegation policy")?;
        Ok((prompt.into(), default.into()))
    }

    pub(super) async fn delegation_trigger(&self, hub: &Arc<Hub>) -> Result<String> {
        let (prompt, default) = self.delegation_policy(hub).await?;
        Ok(if prompt.trim().is_empty() { default } else { prompt })
    }
}

pub fn validate_worktree_root_dir(raw: &str) -> Result<String> {
    let dir = raw.trim();
    if dir.contains('\0') || dir.len() > 1024 || dir.chars().count() > 1024 {
        bail!("worktree_root_dir must not contain null bytes and must be at most 1024 characters");
    }
    if !dir.is_empty() {
        let is_tilde = dir.starts_with("~/") || (cfg!(windows) && dir.starts_with("~\\"));
        if !is_tilde && !std::path::Path::new(dir).is_absolute() {
            bail!("worktree_root_dir must be an absolute path or start with ~/");
        }
    }
    Ok(dir.to_owned())
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub messaging_enabled: Option<bool>,
    pub memory_enabled: Option<bool>,
    pub auto_resume_interrupted: Option<bool>,
    pub auto_archive_delegated_sessions: Option<bool>,
    pub session_naming_prompt: Option<String>,
    pub delegation_trigger_prompt: Option<String>,
    pub worktree_root_dir: Option<String>,
    pub worktree_auto_cleanup: Option<bool>,
    pub worktree_cleanup_ttl_hours: Option<u64>,
    pub worktree_auto_prune: Option<bool>,
    pub session_lifecycle_enabled: Option<bool>,
    pub session_idle_minutes: Option<u64>,
    pub session_archive_retention_days: Option<u64>,
    pub session_max_children: Option<u64>,
    pub session_recent_days: Option<u64>,
    pub cloud_peers_enabled: Option<bool>,
    pub runtime_events_retention_enabled: Option<bool>,
    pub runtime_events_retention_days: Option<u64>,
    pub runtime_events_archive_max_bytes: Option<u64>,
    pub runtime_events_archive_total_cap_bytes: Option<u64>,
    pub runtime_events_archive_prune_enabled: Option<bool>,
}
pub fn change(hub: &Hub, patch: Change) -> Result<Settings> {
    let _gate = hub.gate.lock();
    let mut value = settings(hub)?;
    if let Some(enabled) = patch.messaging_enabled {
        value.messaging_enabled = enabled;
    }
    if let Some(enabled) = patch.memory_enabled {
        value.memory_enabled = enabled;
    }
    if let Some(enabled) = patch.cloud_peers_enabled {
        value.cloud_peers_enabled = enabled;
    }
    if let Some(enabled) = patch.auto_resume_interrupted {
        value.auto_resume_interrupted = enabled;
    }
    if let Some(enabled) = patch.auto_archive_delegated_sessions {
        value.auto_archive_delegated_sessions = enabled;
    }
    if let Some(prompt) = patch.session_naming_prompt {
        let prompt = prompt.trim();
        if prompt.contains('\0') || prompt.chars().count() > 2000 {
            bail!("会话命名提示词须在 2000 字以内");
        }
        value.session_naming_prompt = prompt.to_owned();
    }
    if let Some(prompt) = patch.delegation_trigger_prompt {
        super::agent_authority::require_local_owner(hub)?;
        let prompt = prompt.trim();
        if prompt.contains('\0') || prompt.chars().count() > 2000 {
            bail!("委派触发规则不能包含空字符，且须在 2000 字以内");
        }
        value.delegation_trigger_prompt = prompt.to_owned();
    }
    if let Some(root_dir) = patch.worktree_root_dir {
        value.worktree_root_dir = validate_worktree_root_dir(&root_dir)?;
    }
    if let Some(enabled) = patch.worktree_auto_cleanup {
        value.worktree_auto_cleanup = enabled;
    }
    if let Some(ttl) = patch.worktree_cleanup_ttl_hours {
        if !(1..=720).contains(&ttl) {
            bail!("worktree_cleanup_ttl_hours must be between 1 and 720");
        }
        value.worktree_cleanup_ttl_hours = ttl;
    }
    if let Some(enabled) = patch.worktree_auto_prune {
        value.worktree_auto_prune = enabled;
    }
    if let Some(enabled) = patch.session_lifecycle_enabled {
        value.session_lifecycle_enabled = enabled;
    }
    if let Some(minutes) = patch.session_idle_minutes {
        value.session_idle_minutes = minutes;
    }
    if let Some(days) = patch.session_archive_retention_days {
        value.session_archive_retention_days = days;
    }
    if let Some(limit) = patch.session_max_children {
        value.session_max_children = limit;
    }
    if let Some(days) = patch.session_recent_days {
        value.session_recent_days = days;
    }
    if let Some(enabled) = patch.runtime_events_retention_enabled { value.runtime_events_retention_enabled = enabled; }
    if let Some(days) = patch.runtime_events_retention_days { value.runtime_events_retention_days = days; }
    if let Some(bytes) = patch.runtime_events_archive_max_bytes { value.runtime_events_archive_max_bytes = bytes; }
    if let Some(bytes) = patch.runtime_events_archive_total_cap_bytes { value.runtime_events_archive_total_cap_bytes = bytes; }
    if let Some(enabled) = patch.runtime_events_archive_prune_enabled { value.runtime_events_archive_prune_enabled = enabled; }
    crate::messaging::session_lifecycle::Policy::from_settings(&value).validate()?;
    crate::runtime_retention::Policy::from_settings(&value).validate()?;
    let row = hub.store.document("integrations")?;
    hub.store.save_document(
        "integrations",
        row["revision"].as_u64().unwrap_or(0),
        serde_json::to_value(&value)?,
    )?;
    Ok(value)
}
pub fn settings(hub: &Hub) -> Result<Settings> {
    let row = hub.store.document("integrations")?;
    if row["value"].is_null() {
        Ok(Settings::default())
    } else {
        Ok(serde_json::from_value(row["value"].clone())?)
    }
}
pub fn configure(hub: &Hub, value: Settings) -> Result<Settings> {
    let _gate = hub.gate.lock();
    let row = hub.store.document("integrations")?;
    hub.store.save_document(
        "integrations",
        row["revision"].as_u64().unwrap_or(0),
        serde_json::to_value(&value)?,
    )?;
    Ok(value)
}
fn memory_vault(hub: &Hub) -> Result<Arc<crate::MemoryHandle>> {
    let mut memory = hub.memory.lock();
    if memory.is_none() {
        *memory = crate::MemoryHandle::open();
    }
    memory
        .clone()
        .context("Kode memory vault could not open; check the backend log")
}

fn memory(hub: &Hub) -> Result<Arc<crate::MemoryHandle>> {
    if !settings(hub)?.memory_enabled {
        bail!("Shared memory is disabled in Kode settings")
    }
    memory_vault(hub)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReviewVerdict {
    Approve,
    EditThenApprove {
        body: Option<String>,
        tags: Option<Vec<String>>,
        scope: Option<String>,
        confidence: Option<f32>,
        #[serde(default)]
        related: Option<Vec<String>>,
        #[serde(default)]
        contradicts: Option<Vec<String>>,
        #[serde(default)]
        title: Option<String>,
    },
    Reject {
        reason: String,
    },
    Blacklist {
        reason: String,
    },
}

impl ReviewVerdict {
    fn into_verdict(self) -> Result<kode_memory::store::Verdict> {
        Ok(match self {
            Self::Approve => kode_memory::store::Verdict::Approve,
            Self::EditThenApprove {
                body,
                tags,
                scope,
                confidence,
                related,
                contradicts,
                title,
            } => kode_memory::store::Verdict::EditThenApprove {
                body,
                tags,
                scope: scope
                    .as_deref()
                    .map(kode_memory::Scope::parse)
                    .transpose()?,
                confidence,
                related,
                contradicts,
                title: title
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            },
            Self::Reject { reason } => kode_memory::store::Verdict::Reject { reason },
            Self::Blacklist { reason } => kode_memory::store::Verdict::Blacklist { reason },
        })
    }
}

async fn route_memory(
    hub: &Hub,
    memory: &crate::MemoryHandle,
) -> Result<super::memory_routing::Routing> {
    let routing = super::memory_routing::Routing::new(hub);
    let mut budget = memory.budget.lock().await;
    let mut store = memory.store.lock().await;
    store.route_ownership(|author, session, scope| routing.rewrite(author, session, scope))?;
    budget.route_authors(|author| routing.resolve(author).0)?;
    Ok(routing)
}

/// Owner-only pending queue + stats + author energy snapshot (shared by dsh and remote frontends).
pub async fn memory_pending(hub: &Hub) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let routing = route_memory(hub, &mem).await?;
    let (mut pending, facts_count) = {
        let store = mem.store.lock().await;
        (store.list_pending()?, store.count()?)
    };
    pending.sort_by(|a, b| b.meta.created.cmp(&a.meta.created));
    let max_energy = kode_memory::budget::MAX_ENERGY;
    let (items, energy_by_author) = {
        let mut budget = mem.budget.lock().await;
        let items: Vec<Value> = pending
            .into_iter()
            .map(|p| {
                let energy = budget.current_energy(&p.meta.author);
                json!({
                    "id": p.meta.id,
                    "title": p.meta.title,
                    "author": p.meta.author,
                    "subject": routing.presentation(&p.meta.author),
                    "scope_subject": routing.presentation(&p.meta.scope),
                    "session": p.meta.session,
                    "scope": p.meta.scope,
                    "created": p.meta.created,
                    "confidence": p.meta.confidence,
                    "tags": p.meta.tags,
                    "kind": p.meta.kind.as_str(),
                    "subsystem": p.meta.subsystem,
                    "supersedes": p.meta.supersedes,
                    "related": p.meta.related,
                    "contradicts": p.meta.contradicts,
                    "body": p.body,
                    "rationale": p.rationale,
                    "author_energy": energy,
                    "max_energy": max_energy,
                })
            })
            .collect();
        let energy_by_author: Vec<Value> = budget
            .iter_authors()
            .into_iter()
            .map(|(author, energy)| json!({"author": author, "energy": energy, "max": max_energy, "subject": routing.presentation(&author)}))
            .collect();
        (items, energy_by_author)
    };
    Ok(json!({
        "pending": items,
        "stats": {
            "pending": items.len(),
            "facts": facts_count,
            "root": mem.root.display().to_string(),
        },
        "max_energy": max_energy,
        "energy_by_author": energy_by_author,
    }))
}

/// Owner-only review action; updates author budget and triggers best-effort git sync on approve.
pub async fn memory_review(hub: &Hub, id: &str, verdict: ReviewVerdict) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let verdict = verdict.into_verdict()?;
    route_memory(hub, &mem).await?;
    let (outcome, author) = {
        let mut store = mem.store.lock().await;
        let pending = store.read_pending(id)?;
        let author = pending.meta.author.clone();
        let outcome = store.review(id, verdict)?;
        (outcome, author)
    };
    let max_energy = kode_memory::budget::MAX_ENERGY;
    let energy = {
        let mut budget = mem.budget.lock().await;
        match outcome {
            kode_memory::store::ReviewOutcome::Approved => {
                let _ = budget.add(&author, kode_memory::budget::REWARD_APPROVE);
            }
            kode_memory::store::ReviewOutcome::Rejected => {
                let _ = budget.penalize(&author, kode_memory::budget::PENALTY_REJECT);
            }
            kode_memory::store::ReviewOutcome::Blacklisted => {
                let _ = budget.penalize(&author, kode_memory::budget::PENALTY_BLACKLIST);
            }
        }
        budget.current_energy(&author)
    };
    let remaining_pending = mem.store.lock().await.count_pending()?;
    if matches!(outcome, kode_memory::store::ReviewOutcome::Approved) {
        let root = mem.root.clone();
        let id2 = id.to_owned();
        tokio::spawn(async move {
            if kode_memory::git_sync::is_enabled(&root) {
                let _ = kode_memory::git_sync::commit_and_push(
                    &root,
                    &format!("kode-memory: approve {id2}"),
                );
            }
        });
    }
    Ok(json!({
        "outcome": match outcome {
            kode_memory::store::ReviewOutcome::Approved => "approved",
            kode_memory::store::ReviewOutcome::Rejected => "rejected",
            kode_memory::store::ReviewOutcome::Blacklisted => "blacklisted",
        },
        "author": author,
        "author_energy": energy,
        "max_energy": max_energy,
        "remaining_pending": remaining_pending,
    }))
}

/// Owner-only approved facts browse/search endpoint.
pub async fn memory_facts(
    hub: &Hub,
    query: Option<&str>,
    scope: Option<&str>,
    limit: usize,
) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let routing = route_memory(hub, &mem).await?;
    let store = mem.store.lock().await;
    let limit = limit.clamp(1, 100);
    let q = query.map(str::trim).filter(|s| !s.is_empty());
    let scope = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|scope| routing.scope(scope));
    let scope = scope.as_deref();
    let hits = if let Some(q) = q {
        store.search_with_opts(&kode_memory::store::SearchOpts {
            query: q,
            top_k: limit,
            scope,
            kinds: vec![],
            subsystem: None,
            include_deprecated: false,
            current_path: None,
        })?
    } else {
        let mut rows = store.list_recent(scope, 24 * 365)?;
        rows.truncate(limit);
        rows
    };
    let facts = hits
        .into_iter()
        .map(|hit| {
            let mut row = serde_json::to_value(&hit)?;
            row["subject"] = routing.presentation(&hit.author);
            row["scope_subject"] = routing.presentation(&hit.scope);
            Ok(row)
        })
        .collect::<Result<Vec<_>>>()?;
    let scopes = store.distinct_scopes()?;
    let scope_subjects: std::collections::BTreeMap<_, _> = scopes
        .iter()
        .map(|scope| (scope, routing.presentation(scope)))
        .collect();
    let total = store.count()?;
    Ok(json!({
        "facts": facts,
        "scope_subjects": scope_subjects,
        "scopes": scopes,
        "total": total,
    }))
}

/// Owner-only soft deprecation of an approved fact.
pub async fn memory_deprecate(hub: &Hub, id: &str, reason: &str) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let reason = if reason.trim().is_empty() {
        "(deprecated by owner)"
    } else {
        reason.trim()
    };
    let mut store = mem.store.lock().await;
    store.deprecate(id, reason)?;
    Ok(json!({ "ok": true }))
}

/// 会话启动时的 `memory_search(query=scope, scope=scope, top_k=20)` 预加载
/// (`kode/integrations/dsh/src/memory-prompt.js`)会把前 20 条无差别加分,
/// 不能算真实召回。新提示词显式带 `preload`,旧提示词按形状保守兜底。
fn is_startup_preload(args: &Value) -> bool {
    if args["preload"].as_bool() == Some(true) {
        return true;
    }
    let query = args["query"].as_str().unwrap_or("");
    let scope = args["scope"].as_str().unwrap_or("");
    args["top_k"].as_u64() == Some(20) && !query.is_empty() && query == scope
}

pub async fn tool(hub: &Hub, source: &str, name: &str, args: Value) -> Result<Value> {
    let memory = memory(hub)?;
    let routing = route_memory(hub, &memory).await?;
    let (owner, default_scope) = routing.resolve(source);
    let normalize_scope = |scope: &str| routing.rewrite(source, Some(source), scope).1;
    let scoped = args["scope"].as_str().map(normalize_scope);
    let required = |key: &str| {
        args[key]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("{key} is required"))
    };
    match name {
        "memory_search" => {
            let query = required("query")?;
            let top_k = args["top_k"].as_u64().unwrap_or(10).clamp(1, 100) as usize;
            let mut store = memory.store.lock().await;
            let hits = store.search(query, scoped.as_deref(), top_k, false)?;
            // 只在 Agent MCP 入口计数:owner 设置页自搜走 `memory_facts`,
            //  admin 直接调 tool() 时 source == "owner",都不计入召回。
            if source != "owner" && !is_startup_preload(&args) {
                let ids: Vec<String> = hits.iter().map(|hit| hit.id.clone()).collect();
                store.record_recall(source, &ids, Some(query), scoped.as_deref())?;
            }
            Ok(json!({"hits":hits}))
        }
        "memory_read" => {
            let id = required("id")?;
            let mut store = memory.store.lock().await;
            let fact = serde_json::to_value(store.read_with_backlinks(id)?)?;
            if source != "owner" {
                store.record_recall(source, &[id.to_string()], None, None)?;
            }
            Ok(fact)
        }
        "memory_list_recent" => {
            let store = memory.store.lock().await;
            let mut hits = store.list_recent(
                scoped.as_deref(),
                args["since_hours"]
                    .as_u64()
                    .unwrap_or(24 * 30)
                    .min(24 * 365),
            )?;
            hits.truncate(args["limit"].as_u64().unwrap_or(20).clamp(1, 100) as usize);
            Ok(json!({"hits":hits}))
        }
        "memory_budget_status" => {
            let budget = memory.budget.lock().await;
            Ok(json!({
                "author": owner,
                "scope": default_scope,
                "subject": routing.presentation(&owner),
                "energy": budget.peek_energy(&owner),
                "max": kode_memory::budget::MAX_ENERGY,
            }))
        }
        "memory_propose" => {
            let scope = kode_memory::Scope::parse(&normalize_scope(required("scope")?))?;
            let body = required("body")?;
            if body.len() > 6000 {
                bail!("Memory proposal is too long (maximum 6000 bytes)")
            }
            let tags: Vec<String> =
                serde_json::from_value(args.get("tags").cloned().unwrap_or(json!([])))?;
            if tags.len() > 50 {
                bail!("Too many memory tags")
            }
            let kind = args["kind"]
                .as_str()
                .map(kode_memory::Kind::parse)
                .transpose()?;
            let mut budget = memory.budget.lock().await;
            let remaining = budget
                .try_charge(&owner, kode_memory::budget::COST_PROPOSE)
                .map_err(|e| anyhow::anyhow!("Memory proposal budget exhausted: {e}"))?;
            let mut store = memory.store.lock().await;
            let outcome = match store.propose(
                &owner,
                Some(source),
                scope,
                body,
                tags,
                args["supersedes"].as_str().map(Into::into),
                args["confidence"].as_f64().map(|v| v as f32),
                args["rationale"].as_str().map(Into::into),
                args["force"].as_bool().unwrap_or(false),
                kind,
                args["title"].as_str().map(Into::into),
            ) {
                Ok(outcome) => outcome,
                Err(err) => {
                    let _ = budget.add(&owner, kode_memory::budget::COST_PROPOSE);
                    return Err(err);
                }
            };
            Ok(match outcome {
                kode_memory::store::ProposeResult::Accepted { id } => {
                    json!({"ok":true,"id":id,"energy_remaining":remaining,"status":"pending_review"})
                }
                kode_memory::store::ProposeResult::Duplicate(info) => {
                    let _ = budget.add(&owner, kode_memory::budget::COST_PROPOSE);
                    json!({"error":"duplicate","existing_id":info.existing_id,"candidates":info.candidates})
                }
                kode_memory::store::ProposeResult::BodyTooLong { len, max } => {
                    let _ = budget.add(&owner, kode_memory::budget::COST_PROPOSE);
                    json!({"error":"body_too_long","len":len,"max":max})
                }
            })
        }
        _ => bail!("Unknown Agent memory tool; review operations are owner-only"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn memory_uses_backend_vault_binds_author_and_requires_review() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "memory-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let root = dir.path().join("memory");
        *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
            root: root.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&root).unwrap()),
        }));
        let proposed=tool(&hub,"session-author","memory_propose",json!({"scope":"shared","body":"Restart the device after changing the serial baud rate.","author":"forged-author"})).await.unwrap();
        assert_eq!(proposed["status"], "pending_review");
        let found = tool(&hub, "reader", "memory_search", json!({"query":"baud"}))
            .await
            .unwrap();
        assert!(found["hits"].as_array().unwrap().is_empty());
        let memory = hub.memory.lock().clone().unwrap();
        let pending = memory
            .store
            .lock()
            .await
            .read_pending(proposed["id"].as_str().unwrap())
            .unwrap();
        assert_eq!(pending.meta.author, "session-author");
        assert!(tool(
            &hub,
            "session-author",
            "memory_review",
            json!({"id":proposed["id"]})
        )
        .await
        .is_err());
        configure(
            &hub,
            Settings {
                memory_enabled: false,
                ..Settings::default()
            },
        )
        .unwrap();
        assert!(
            tool(&hub, "reader", "memory_search", json!({"query":"baud"}))
                .await
                .unwrap_err()
                .to_string()
                .contains("disabled")
        );
        drop(hub);
        let reopened = Hub::open(
            super::super::Config {
                node_id: "memory-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        assert!(!settings(&reopened).unwrap().memory_enabled);
        let patched = change(
            &reopened,
            Change {
                messaging_enabled: Some(false),
                auto_resume_interrupted: Some(false),
                ..Change::default()
            },
        )
        .unwrap();
        assert!(!patched.messaging_enabled);
        assert!(!patched.memory_enabled);
        assert!(!patched.auto_resume_interrupted);
        let patched = change(
            &reopened,
            Change {
                memory_enabled: Some(true),
                ..Change::default()
            },
        )
        .unwrap();
        assert!(!patched.messaging_enabled);
        assert!(patched.memory_enabled);
    }

    #[tokio::test]
    async fn agent_recall_counts_once_per_session_and_reaches_facts_endpoint() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-secret".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "memory-recall-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let root = dir.path().join("memory");
        *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
            root: root.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&root).unwrap()),
        }));
        let memory = hub.memory.lock().clone().unwrap();
        let id = memory
            .store
            .lock()
            .await
            .write_for_test(
                "author",
                None,
                kode_memory::Scope::Shared,
                "PTY kill must use clone_killer in the shared host",
                vec![],
                Some(0.8),
            )
            .unwrap();

        let query = json!({"query": "clone_killer", "top_k": 10});
        let first = tool(&hub, "agent-a", "memory_search", query.clone()).await.unwrap();
        assert_eq!(first["hits"].as_array().unwrap().len(), 1);
        // 命中当下 +1;再次查询展示列反映出来,同一 session 不再加分。
        let again = tool(&hub, "agent-a", "memory_search", query.clone()).await.unwrap();
        assert_eq!(again["hits"][0]["recall_count"], 1);
        let facts = memory_facts(&hub, None, None, 50).await.unwrap();
        assert_eq!(facts["facts"][0]["recall_count"], 1);

        // 另一个 session 是新的去重维度
        tool(&hub, "agent-b", "memory_search", query.clone()).await.unwrap();
        let facts = memory_facts(&hub, None, None, 50).await.unwrap();
        assert_eq!(facts["facts"][0]["recall_count"], 2);

        // 启动预加载(显式 preload / 旧提示词形状)、owner 自搜都不计
        tool(
            &hub,
            "preload-session",
            "memory_search",
            json!({"query": "shared", "scope": "shared", "top_k": 20, "preload": true}),
        )
        .await
        .unwrap();
        tool(
            &hub,
            "legacy-preload",
            "memory_search",
            json!({"query": "shared", "scope": "shared", "top_k": 20}),
        )
        .await
        .unwrap();
        tool(&hub, "owner", "memory_search", query.clone()).await.unwrap();
        memory_facts(&hub, Some("clone_killer"), None, 50).await.unwrap();
        let facts = memory_facts(&hub, None, None, 50).await.unwrap();
        assert_eq!(facts["facts"][0]["recall_count"], 2);

        // memory_read 同样计一次
        tool(&hub, "agent-c", "memory_read", json!({"id": id})).await.unwrap();
        let facts = memory_facts(&hub, None, None, 50).await.unwrap();
        assert_eq!(facts["facts"][0]["recall_count"], 3);
    }

    #[tokio::test]
    async fn owner_memory_review_and_facts_workflow() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-secret".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "memory-review-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let root = dir.path().join("memory");
        *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
            root: root.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&root).unwrap()),
        }));

        // Propose two items as an agent session
        let p1 = tool(
            &hub,
            "session-a",
            "memory_propose",
            json!({
                "scope": "shared",
                "title": "Use serial reset",
                "body": "Always cycle power after changing UART baud rate.",
                "tags": ["uart", "hardware"],
                "rationale": "Verified on device M4"
            }),
        )
        .await
        .unwrap();
        let id1 = p1["id"].as_str().unwrap().to_string();

        // A pre-existing proposal and charge follow the newly discovered root.
        let roster = hub.store.document("bots").unwrap();
        hub.store.save_document("bots", roster["revision"].as_u64().unwrap(), json!({
            "bots": [{"id": "bot_example", "name": "Example", "backend_key": "codex", "avatar": "example-art"}],
            "adopted": {"session-root": "bot_example"}
        })).unwrap();
        for (child, parent, kind) in [
            ("session-a", "session-helper", "subtask"),
            ("session-helper", "session-root", "helper"),
        ] {
            super::super::session_tree::link(&hub.store, super::super::session_tree::Link {
                child, parent, kind, title: "", child_id: None, parent_id: None, child_node_id: None,
                agent: None, model: None,
            });
        }
        let budget = tool(&hub, "session-a", "memory_budget_status", json!({})).await.unwrap();
        assert_eq!(budget["author"], "bot:bot_example");
        assert_eq!(budget["scope"], "bot:bot_example");
        assert!((budget["energy"].as_f64().unwrap() - 14.0).abs() < 0.05);

        let p2 = tool(
            &hub,
            "session-a",
            "memory_propose",
            json!({
                "scope": "shared",
                "body": "Temporary debug note that should be rejected.",
                "tags": ["tmp"]
            }),
        )
        .await
        .unwrap();
        let id2 = p2["id"].as_str().unwrap().to_string();

        // Pending list includes both items and energy snapshot
        let pending = memory_pending(&hub).await.unwrap();
        assert_eq!(pending["stats"]["pending"], 2);
        assert_eq!(pending["max_energy"], kode_memory::budget::MAX_ENERGY);
        assert_eq!(pending["pending"].as_array().unwrap().len(), 2);
        assert_eq!(pending["energy_by_author"].as_array().unwrap().len(), 1);
        assert_eq!(pending["energy_by_author"][0]["subject"]["bot_avatar"], "example-art");
        assert_eq!(pending["energy_by_author"][0]["subject"]["bot_agent_type"], "codex");
        for item in pending["pending"].as_array().unwrap() {
            assert_eq!(item["author"], "bot:bot_example");
        }


        // Edit & Approve p1: refunds full COST_PROPOSE (REWARD_APPROVE == 1.0)
        let approved = memory_review(
            &hub,
            &id1,
            ReviewVerdict::EditThenApprove {
                title: Some("Cycle UART power".into()),
                body: Some("Always cycle power after changing UART baud rate on M4.".into()),
                tags: Some(vec!["uart".into(), "m4".into()]),
                scope: None,
                confidence: Some(0.9),
                related: None,
                contradicts: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(approved["outcome"], "approved");
        assert_eq!(approved["remaining_pending"], 1);
        let expected_after_approve = kode_memory::budget::MAX_ENERGY
            - 2.0 * kode_memory::budget::COST_PROPOSE
            + kode_memory::budget::REWARD_APPROVE;
        assert!(
            (approved["author_energy"].as_f64().unwrap() as f32 - expected_after_approve).abs()
                < 0.05
        );

        // Reject p2: penalizes PENALTY_REJECT
        let rejected = memory_review(
            &hub,
            &id2,
            ReviewVerdict::Reject {
                reason: "Too ephemeral".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(rejected["outcome"], "rejected");
        assert_eq!(rejected["remaining_pending"], 0);
        let expected_after_reject = expected_after_approve - kode_memory::budget::PENALTY_REJECT;
        assert!(
            (rejected["author_energy"].as_f64().unwrap() as f32 - expected_after_reject).abs()
                < 0.05
        );

        // Approved fact is searchable & listed via memory_facts, then deprecable
        let facts = memory_facts(&hub, Some("UART"), None, 20).await.unwrap();
        assert_eq!(facts["facts"].as_array().unwrap().len(), 1);
        assert_eq!(facts["facts"][0]["id"], id1);

        memory_deprecate(&hub, &id1, "Superseded by auto-baud")
            .await
            .unwrap();
        let after_dep = memory_facts(&hub, Some("UART"), None, 20).await.unwrap();
        assert!(after_dep["facts"].as_array().unwrap().is_empty());

        // HTTP routes reject unauthenticated and session-only tokens, allow admin token
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = hub.router();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let http = reqwest::Client::new();
        let base = format!("http://{addr}");

        let unauth = http
            .get(format!("{base}/api/v1/messaging/memory/pending"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        let reg = http
            .post(format!("{base}/api/v1/messaging/sessions"))
            .bearer_auth("admin-secret")
            .json(&json!({"session_id": "agent-1", "title": "Agent", "runtime": "dsh"}))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let session_token = reg["owner_token"].as_str().unwrap();

        let forbidden = http
            .get(format!("{base}/api/v1/messaging/memory/pending"))
            .bearer_auth(session_token)
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), reqwest::StatusCode::FORBIDDEN);

        let admin_ok = http
            .get(format!("{base}/api/v1/messaging/memory/pending"))
            .bearer_auth("admin-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(admin_ok.status(), reqwest::StatusCode::OK);
        server.abort();
    }

    #[tokio::test]
    async fn lifecycle_settings_defaults_are_editable_and_validated() {
        let def = Settings::default();
        let policy = crate::messaging::session_lifecycle::Policy::from_settings(&def);
        assert_eq!(
            (
                policy.enabled,
                policy.idle_minutes,
                policy.archive_retention_days,
                policy.max_children,
                policy.recent_days
            ),
            (true, 1440, 30, 10, 7)
        );
        let legacy: Settings = serde_json::from_value(json!({
            "messaging_enabled": true, "memory_enabled": false
        }))
        .unwrap();
        assert_eq!(
            crate::messaging::session_lifecycle::Policy::from_settings(&legacy),
            policy
        );

        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "lifecycle-settings-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let patched = change(
            &hub,
            Change {
                session_lifecycle_enabled: Some(false),
                session_idle_minutes: Some(45),
                session_archive_retention_days: Some(14),
                session_max_children: Some(3),
                session_recent_days: Some(10),
                ..Change::default()
            },
        )
        .unwrap();
        let updated = crate::messaging::session_lifecycle::Policy::from_settings(&patched);
        assert_eq!(
            (
                updated.enabled,
                updated.idle_minutes,
                updated.archive_retention_days,
                updated.max_children,
                updated.recent_days
            ),
            (false, 45, 14, 3, 10)
        );
        assert_eq!(settings(&hub).unwrap(), patched);
        assert!(change(
            &hub,
            Change {
                session_idle_minutes: Some(0),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                session_max_children: Some(0),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                session_archive_retention_days: Some(4000),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                runtime_events_retention_days: Some(4000),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                runtime_events_archive_max_bytes: Some(1),
                ..Change::default()
            }
        )
        .is_err());
        assert_eq!(
            crate::runtime_retention::Policy::from_settings(&def).retention_days,
            30
        );
        assert_eq!(
            settings(&hub).unwrap(),
            patched,
            "rejected patches must not write"
        );
    }

    #[tokio::test]
    async fn worktree_settings_defaults_legacy_deserialization_and_validation() {
        let def = Settings::default();
        assert_eq!(def.worktree_root_dir, "");
        assert!(def.worktree_auto_cleanup);
        assert_eq!(def.worktree_cleanup_ttl_hours, 72);
        assert!(def.worktree_auto_prune);

        // Legacy stored JSON without worktree fields deserializes cleanly.
        let legacy: Settings = serde_json::from_value(json!({
            "messaging_enabled": true,
            "memory_enabled": false
        }))
        .unwrap();
        assert_eq!(legacy.worktree_root_dir, "");
        assert!(legacy.worktree_auto_cleanup);
        assert_eq!(legacy.worktree_cleanup_ttl_hours, 72);
        assert!(legacy.worktree_auto_prune);

        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "wt-settings-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();

        // Save raw legacy document directly in SQLite and verify settings() reads it.
        hub.store
            .save_document(
                "integrations",
                0,
                json!({"messaging_enabled": true, "memory_enabled": true}),
            )
            .unwrap();
        let loaded = settings(&hub).unwrap();
        assert!(loaded.worktree_auto_cleanup);
        assert!(loaded.worktree_auto_prune);
        assert_eq!(loaded.worktree_cleanup_ttl_hours, 72);
        assert_eq!(loaded.worktree_root_dir, "");

        // Reject relative paths, null bytes, >1024 chars, and out-of-range TTL.
        assert!(change(
            &hub,
            Change {
                worktree_root_dir: Some("relative/worktrees".into()),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                worktree_root_dir: Some("./worktrees".into()),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                worktree_root_dir: Some("/abs/bad\0path".into()),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                worktree_root_dir: Some(format!("/{}", "a".repeat(1025))),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                worktree_cleanup_ttl_hours: Some(0),
                ..Change::default()
            }
        )
        .is_err());
        assert!(change(
            &hub,
            Change {
                worktree_cleanup_ttl_hours: Some(721),
                ..Change::default()
            }
        )
        .is_err());

        // Accept ~/..., absolute path, empty reset, and valid TTL bounds.
        let updated = change(
            &hub,
            Change {
                worktree_root_dir: Some("~/custom/worktrees".into()),
                worktree_auto_cleanup: Some(false),
                worktree_cleanup_ttl_hours: Some(24),
                worktree_auto_prune: Some(false),
                ..Change::default()
            },
        )
        .unwrap();
        assert_eq!(updated.worktree_root_dir, "~/custom/worktrees");
        assert!(!updated.worktree_auto_cleanup);
        assert_eq!(updated.worktree_cleanup_ttl_hours, 24);
        assert!(!updated.worktree_auto_prune);

        let reset = change(
            &hub,
            Change {
                worktree_root_dir: Some("  ".into()),
                worktree_cleanup_ttl_hours: Some(720),
                ..Change::default()
            },
        )
        .unwrap();
        assert_eq!(reset.worktree_root_dir, "");
        assert_eq!(reset.worktree_cleanup_ttl_hours, 720);
    }
}
