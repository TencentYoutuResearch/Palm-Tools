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
    #[serde(default = "default_runtime_retention_days")]
    pub runtime_events_retention_days: u64,
    #[serde(default = "default_runtime_events_archive_max_bytes")]
    pub runtime_events_archive_max_bytes: u64,
    /// A saved zero keeps archives unlimited.
    #[serde(default = "default_runtime_total_cap")]
    pub runtime_events_archive_total_cap_bytes: u64,
    /// Prune oldest generated archives over the cap unless disabled.
    #[serde(default = "enabled_by_default")]
    pub runtime_events_archive_prune_enabled: bool,
}
fn enabled_by_default() -> bool {
    true
}
fn default_worktree_cleanup_ttl_hours() -> u64 {
    72
}
fn default_idle_minutes() -> u64 {
    super::session_lifecycle::DEFAULT_IDLE_MINUTES
}
fn default_runtime_retention_days() -> u64 { 14 }
fn default_runtime_total_cap() -> u64 { 512 * 1024 * 1024 }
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
            runtime_events_retention_days: default_runtime_retention_days(),
            runtime_events_archive_max_bytes: default_runtime_events_archive_max_bytes(),
            runtime_events_archive_total_cap_bytes: default_runtime_total_cap(),
            runtime_events_archive_prune_enabled: enabled_by_default(),
        }
    }
}

pub(super) const DELEGATION_POLICY_KEY: &str = "delegation-policy";

/// Controls which top-level sessions automatically receive per-turn delegation
/// trigger rules. Stored in its own `"delegation-policy"` document so older
/// binaries that deserialize `"integrations"` with `#[serde(deny_unknown_fields)]`
/// remain rollback-compatible.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationAutoScope {
    /// Never inject automatic delegation trigger rules unless a partner explicitly enables delegation.
    Explicit,
    /// Inject automatic delegation trigger rules only for partner (bot) sessions.
    #[default]
    Partners,
    /// Inject automatic delegation trigger rules for all top-level sessions.
    All,
}

impl DelegationAutoScope {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "explicit" => Some(Self::Explicit),
            "partners" => Some(Self::Partners),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    pub fn auto_triggers_session(self, has_bot: bool, bot_override: Option<bool>) -> bool {
        match bot_override {
            Some(false) => false,
            Some(true) => true,
            None => match self {
                Self::Explicit => false,
                Self::Partners => has_bot,
                Self::All => true,
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct DelegationPolicy {
    pub prompt: String,
    pub default_prompt: String,
    pub auto_scope: DelegationAutoScope,
}

impl DelegationPolicy {
    pub(super) fn effective_prompt(&self) -> String {
        if self.prompt.trim().is_empty() {
            self.default_prompt.clone()
        } else {
            self.prompt.clone()
        }
    }
}

pub fn delegation_auto_scope(hub: &Hub) -> Result<DelegationAutoScope> {
    let row = hub.store.document(DELEGATION_POLICY_KEY)?;
    if row["value"].is_null() {
        return Ok(DelegationAutoScope::default());
    }
    Ok(row["value"]["auto_scope"]
        .as_str()
        .and_then(DelegationAutoScope::parse)
        .unwrap_or_default())
}

impl Settings {
    pub(super) async fn delegation_policy(&self, hub: &Arc<Hub>) -> Result<DelegationPolicy> {
        let Some(controller) = super::agent_authority::node(hub)? else {
            return Ok(DelegationPolicy {
                prompt: self.delegation_trigger_prompt.clone(),
                default_prompt: DEFAULT_DELEGATION_TRIGGER_PROMPT.into(),
                auto_scope: delegation_auto_scope(hub)?,
            });
        };
        let response = super::agent_authority::request_delegation(hub, &controller, None, None).await?;
        let prompt = response["prompt"].as_str().context("invalid delegation policy")?;
        let default = response["default_prompt"].as_str().filter(|s| !s.is_empty()).context("invalid default delegation policy")?;
        let auto_scope = response["auto_scope"]
            .as_str()
            .and_then(DelegationAutoScope::parse)
            .unwrap_or_default();
        Ok(DelegationPolicy {
            prompt: prompt.into(),
            default_prompt: default.into(),
            auto_scope,
        })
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
    pub delegation_auto_scope: Option<DelegationAutoScope>,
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
    let next_auto_scope = if let Some(scope) = patch.delegation_auto_scope {
        super::agent_authority::require_local_owner(hub)?;
        Some(scope)
    } else {
        None
    };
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
    let mut edits = vec![(
        "integrations",
        row["revision"].as_u64().unwrap_or(0),
        serde_json::to_value(&value)?,
    )];
    if let Some(scope) = next_auto_scope {
        let policy_row = hub.store.document(DELEGATION_POLICY_KEY)?;
        edits.push((
            DELEGATION_POLICY_KEY,
            policy_row["revision"].as_u64().unwrap_or(0),
            json!({ "version": 1, "auto_scope": scope }),
        ));
    }
    hub.store.save_documents(edits)?;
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

fn memory_git_snapshot(root: &std::path::Path) -> Result<Value> {
    use kode_memory::git_sync;
    let mut status = serde_json::to_value(git_sync::load_config(root)?)?;
    status["configured"] = json!(git_sync::has_sync_config(root));
    status["initialized"] = json!(git_sync::is_git_repo(root));
    status["last_error"] = json!(git_sync::last_error(root));
    status["last_success"] = json!(git_sync::last_success(root));
    Ok(status)
}

pub async fn memory_git_status(hub: &Hub) -> Result<Value> {
    let root = memory_vault(hub)?.root.clone();
    let mut status =
        tokio::task::spawn_blocking(move || memory_git_snapshot(&root)).await??;
    status["backup_pa"] = json!(super::pa_git_sync::backup_enabled(hub));
    Ok(status)
}

/// The strong `Arc<Hub>` the PA Git worker needs, without changing its API.
fn pa_hub(hub: &Hub) -> Option<Arc<Hub>> {
    hub.ctx.upgrade()?.node_hub.lock().upgrade()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryGitOptions {
    remote: String,
    branch: Option<String>,
    auto_push: bool,
    auto_sync: bool,
    sync_pending: bool,
    /// Owner switch in Shared memory → Git settings: back up PA alter-ego
    /// config and reflections on the `kode-pa` branch.
    backup_pa: Option<bool>,
}

pub async fn memory_git_configure(hub: &Hub, input: MemoryGitOptions) -> Result<Value> {
    let root = memory_vault(hub)?.root.clone();
    let backup_pa = input.backup_pa;
    let (pa_dir, guard) = super::pa_git_sync::lock_target(hub)
        .await.map_err(|error| anyhow::anyhow!("{}", error.1))?;
    let mut status = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let remote = input.remote.trim();
        // Git's helper::address syntax can invoke an external remote helper.
        anyhow::ensure!(
            !remote.starts_with('-')
                && !remote.split_once("::").is_some_and(|(prefix, _)| {
                    !prefix.is_empty() && prefix.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
                })
                && !remote.chars().any(char::is_control),
            "Invalid Git remote"
        );
        let mut proposed = kode_memory::git_sync::load_config(&root)?;
        proposed.remote = (!remote.is_empty()).then(|| remote.to_owned());
        if let Some(branch) = &input.branch {
            proposed.branch.clone_from(branch);
        }
        super::pa_git_sync::check_memory_target(&pa_dir, &proposed)
            .map_err(|error| anyhow::anyhow!("{}", error.1))?;
        kode_memory::git_sync::configure_branch(
            &root,
            Some(remote),
            input.branch.as_deref(),
            Some(input.auto_push),
            Some(input.auto_sync),
            Some(input.sync_pending),
        )?;
        memory_git_snapshot(&root)
    })
    .await??;
    if let Some(backup_pa) = backup_pa {
        if let Some(pa) = pa_hub(hub) {
            // Reuse the existing PA Git API so the switch stays compatible
            // with older hosts; the PA page only shows status and Sync now.
            let result = super::pa_git_sync::request(
                &pa,
                "PUT",
                json!({"backup_pa": backup_pa}),
            )
            .await;
            if let Err(error) = result {
                anyhow::bail!("PA Git backup setting failed: {}", error.1);
            }
        }
    }
    status["backup_pa"] = json!(super::pa_git_sync::backup_enabled(hub));
    Ok(status)
}

pub async fn memory_git_sync(hub: &Hub, pull_only: bool) -> Result<kode_memory::SyncReport> {
    let root = memory_vault(hub)?.root.clone();
    let report = tokio::task::spawn_blocking(move || {
        kode_memory::git_sync::sync_background(
            &root,
            &kode_memory::git_sync::SyncOpts {
                do_pull: true,
                do_push: !pull_only,
                message: Some("kode-memory: manual sync".into()),
            },
            true,
            None,
        )
    })
    .await??;
    // One entry point owns both histories: a push of shared memory also backs
    // up PA's alter-ego documents and reflections on the `kode-pa` branch.
    if !pull_only && super::pa_git_sync::backup_enabled(hub) {
        if let Some(pa) = pa_hub(hub) {
            if let Err(error) = super::pa_git_sync::request(&pa, "POST", json!({})).await {
                tracing::warn!(error = %error.1, "PA Git backup sync failed");
            }
        }
    }
    Ok(report)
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
) -> Result<Arc<super::memory_routing::Routing>> {
    let routing = super::memory_routing::Routing::for_owner(hub, &memory.root);
    let key = routing.migration_key();
    let mut migrated = hub.memory_migration.lock().await;
    if *migrated == Some(key) {
        return Ok(routing);
    }
    let mut budget = memory.budget.lock().await;
    let mut store = memory.store.lock().await;
    store.route_ownership(|author, session, scope| routing.rewrite(author, session, scope))?;
    budget.route_authors(|author| routing.resolve(author).0)?;
    *migrated = Some(key);
    Ok(routing)
}

/// Owner-only pending queue + stats + author energy snapshot (shared by dsh and remote frontends).
pub async fn memory_pending(hub: &Hub, scope: Option<&str>) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let routing = route_memory(hub, &mem).await?;
    let scope = scope.map(str::trim).filter(|s| !s.is_empty()).map(|s| routing.scope(s));
    let (mut pending, (active_facts, facts_count)) = {
        let store = mem.store.lock().await;
        let rows = store.list_pending()?.into_iter()
            .filter(|p| scope.as_ref().is_none_or(|scope| p.meta.scope == *scope))
            .map(|pending| {
                let old_body = pending.meta.supersedes.as_deref().and_then(|id| store.read(id).ok()).map(|f| f.body);
                (pending, old_body)
            }).collect::<Vec<_>>();
        let counts = match scope.as_deref() {
            Some(scope) => store.fact_counts_in_scope(scope)?,
            None => store.fact_counts()?,
        };
        (rows, counts)
    };
    pending.sort_by(|a, b| b.0.meta.created.cmp(&a.0.meta.created));
    let max_energy = kode_memory::budget::MAX_ENERGY;
    let (items, energy_by_author) = {
        let mut budget = mem.budget.lock().await;
        let items: Vec<Value> = pending
            .into_iter()
            .map(|(p, superseded_body)| {
                let energy = budget.peek_energy(&p.meta.author);
                json!({
                    "id": p.meta.id,
                    "title": p.meta.title.as_deref().map(kode_memory::store::short_memory_title),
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
                    "superseded_body": superseded_body,
                    "evidence": p.meta.evidence,
                    "contributors": p.meta.contributors,
                    "applies_to": p.meta.applies_to,
                    "ttl_days": p.meta.ttl_days,
                    "related": p.meta.related,
                    "contradicts": p.meta.contradicts,
                    "body": p.body,
                    "rationale": p.rationale,
                    "author_energy": energy,
                    "max_energy": max_energy,
                })
            })
            .collect();
        let authors = match scope.as_deref().filter(|s| s.starts_with("bot:")) {
            Some(bot) => vec![(bot.to_owned(), budget.peek_energy(bot))],
            None => budget.iter_authors(),
        };
        let mut canonical = std::collections::HashMap::<String, f32>::new();
        for (author, energy) in authors {
            let key = match author.as_str() {
                "auto_digest" | "shared" => author,
                _ if author.starts_with("auto_digest:") => "auto_digest".to_owned(),
                _ => {
                    let resolved = routing.resolve(&author).0;
                    if resolved.starts_with("bot:") || resolved.starts_with("project:") {
                        resolved
                    } else if author.starts_with("bot:") || author.starts_with("project:") {
                        author
                    } else {
                        "shared".to_owned()
                    }
                }
            };
            canonical
                .entry(key)
                .and_modify(|existing| *existing = existing.min(energy))
                .or_insert(energy);
        }
        let rank = |author: &str| match author {
            _ if author.starts_with("bot:") => 0,
            "auto_digest" => 1,
            _ if author.starts_with("project:") => 2,
            _ => 3,
        };
        let mut authors: Vec<_> = canonical.into_iter().collect();
        authors.sort_by(|(a, a_energy), (b, b_energy)| {
            (*a_energy >= max_energy)
                .cmp(&(*b_energy >= max_energy))
                .then_with(|| {
                    if *a_energy < max_energy && *b_energy < max_energy {
                        a_energy.total_cmp(b_energy)
                    } else {
                        std::cmp::Ordering::Equal
                    }
                })
                .then_with(|| rank(a).cmp(&rank(b)))
                .then_with(|| a.cmp(b))
        });
        let energy_by_author: Vec<Value> = authors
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
            "active_facts": active_facts,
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
    let (outcome, author, trigger_source, approved_fact) = {
        let mut store = mem.store.lock().await;
        let pending = store.read_pending(id)?;
        let author = pending.meta.author.clone();
        let trigger_source = pending.meta.trigger_source.clone();
        let outcome = store.review(id, verdict)?;
        (outcome, author, trigger_source, pending)
    };
    let max_energy = kode_memory::budget::MAX_ENERGY;
    let energy = {
        let mut budget = mem.budget.lock().await;
        match outcome {
            kode_memory::store::ReviewOutcome::Approved => {
                let _ = budget.add(&author, kode_memory::budget::approve_refund(trigger_source.as_deref()));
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
        super::pa_home::mind::distill_preference(hub, &approved_fact);
        let root = mem.root.clone();
        let id2 = id.to_owned();
        tokio::task::spawn_blocking(move || {
            if kode_memory::git_sync::is_enabled(&root) {
                let message = format!("kode-memory: approve {id2}");
                if let Err(error) = kode_memory::git_sync::commit_and_push(&root, &message) {
                    tracing::warn!(%error, "memory git sync failed after approval");
                }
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
    let scope = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|scope| routing.scope(scope));
    let page = mem
        .store
        .lock()
        .await
        .browse_facts(query, scope.as_deref(), limit)?;
    // Release the store before serializing a potentially large owner graph.
    let mut result = serde_json::to_value(&page)?;
    let rows = result["facts"].as_array_mut().context("invalid memory fact page")?;
    for (row, fact) in rows.iter_mut().zip(&page.facts) {
        row["subject"] = routing.presentation(&fact.hit.author);
        row["scope_subject"] = routing.presentation(&fact.hit.scope);
    }
    let scope_subjects: std::collections::BTreeMap<_, _> = page
        .scopes
        .iter()
        .map(|scope| (scope, routing.presentation(scope)))
        .collect();
    result["scope_subjects"] = serde_json::to_value(scope_subjects)?;
    Ok(result)
}

pub async fn memory_verify(hub: &Hub, id: &str) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let mut store = mem.store.lock().await;
    Ok(json!({ "health": store.verify_fact(id)? }))
}

/// Owner-only audit trail of automatic admission. The same data feeds the
/// daily summary: each row carries the id that reverts it.
pub async fn memory_auto_committed(
    hub: &Hub,
    hours: u64,
    scope: Option<&str>,
) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let routing = route_memory(hub, &mem).await?;
    let scope = scope.map(|scope| routing.scope(scope));
    let (records, staged) = {
        let store = mem.store.lock().await;
        (
            store.auto_committed_since(scope.as_deref(), hours.clamp(1, 24 * 365))?,
            store.list_staged()?,
        )
    };
    let items: Vec<Value> = records
        .iter()
        .map(|record| {
            json!({
                "id": record.id,
                "revert_id": record.id,
                "revert": format!("/api/v1/messaging/memory/facts/{}/revert", record.id),
                "title": record.title,
                "kind": record.kind,
                "scope": record.scope,
                "scope_subject": routing.presentation(&record.scope),
                "trigger_source": record.trigger_source,
                "committed_at": record.committed_at,
                "snippet": record.snippet,
                "supersedes": record.supersedes,
                "reverted": record.reverted,
            })
        })
        .collect();
    let observations: Vec<Value> = staged
        .iter()
        .map(|note| {
            json!({
                "id": note.hit.id, "kind": note.hit.kind, "scope": note.hit.scope,
                "staged_at": note.staged_at, "days_left": note.days_left,
                "observations": note.observations, "trigger_source": note.trigger_source,
                "snippet": note.hit.snippet,
            })
        })
        .collect();
    Ok(json!({
        "hours": hours,
        "auto_committed": items,
        "staged": observations,
        "counts": {
            "auto_committed": records.iter().filter(|r| !r.reverted).count(),
            "reverted": records.iter().filter(|r| r.reverted).count(),
            "staged": staged.len(),
        },
    }))
}

/// Owner-only way back from an automatic admission. What the note had retired
/// becomes active again, and automatic admission for its author pauses.
pub async fn memory_revert(hub: &Hub, id: &str, reason: &str) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let reason = reason.trim();
    let reason = if reason.is_empty() {
        "reverted by owner"
    } else {
        reason
    };
    let report = {
        let mut store = mem.store.lock().await;
        let author = store.read(id)?.meta.author;
        let report = store.revert(id, reason)?;
        if report.automatic {
            let mut budget = mem.budget.lock().await;
            let _ = budget.penalize(&author, kode_memory::budget::PENALTY_REVERT);
            let until = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
                + kode_memory::budget::SUSPEND_SECS;
            let _ = budget.suspend(&author, until);
        }
        report
    };
    if mem.root.join("vault/.git").is_dir() && kode_memory::git_sync::is_enabled(&mem.root) {
        let root = mem.root.clone();
        let message = format!("kode-memory: revert {id}");
        tokio::task::spawn_blocking(move || {
            if let Err(error) = kode_memory::git_sync::commit_and_push(&root, &message) {
                tracing::warn!(%error, "memory git sync failed after revert");
            }
        });
    }
    Ok(json!({
        "id": report.id, "restored": report.restored, "automatic": report.automatic,
    }))
}

/// Experience recorded for each project.
pub async fn memory_experiences(hub: &Hub, scope: Option<&str>) -> Result<Value> {
    let mem = memory_vault(hub)?;
    let routing = route_memory(hub, &mem).await?;
    let scope = scope.map(|scope| routing.scope(scope));
    let projects = mem.store.lock().await.experiences(scope.as_deref())?;
    Ok(json!({ "projects": projects }))
}

/// Compare the vault with a backend's own `MEMORY.md` index.
pub async fn memory_parity(
    hub: &Hub,
    index: &std::path::Path,
    scope: Option<&str>,
) -> Result<Value> {
    anyhow::ensure!(
        index.file_name().and_then(|n| n.to_str()) == Some("MEMORY.md"),
        "the index must be a MEMORY.md file"
    );
    let text = tokio::fs::read_to_string(index).await?;
    let entries = kode_memory::parity::parse_memory_index(&text);
    let mem = memory_vault(hub)?;
    let routing = route_memory(hub, &mem).await?;
    let scopes: Vec<String> = scope
        .map(|scope| vec![routing.scope(scope)])
        .unwrap_or_default();
    let report = mem.store.lock().await.parity(&entries, &scopes)?;
    Ok(serde_json::to_value(&report)?)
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

/// Resolve the authenticated session on every call, but keep migration of
/// historical facts and pending files out of the Agent read path.
pub async fn tool(hub: &Hub, source: &str, name: &str, mut args: Value) -> Result<Value> {
    let owner = super::ext::session_tools::session_owner(hub, source)?;
    let global = settings(hub)?.memory_enabled;
    if !super::bots::memory_policy(owner.as_ref(), global).enabled {
        bail!("Shared memory is disabled for this session in Kode settings")
    }
    let memory = memory_vault(hub)?;
    let routing = super::memory_routing::Routing::new(hub, &memory.root);
    let bot = owner.as_ref().or_else(|| routing.session_bot(source));
    let policy = super::bots::memory_policy(bot, global);
    if !policy.enabled {
        bail!("Shared memory is disabled for this session in Kode settings")
    }
    if !policy.auto_recall && name == "memory_search" && args["preload"] == true {
        return Ok(json!({"hits":[]}));
    }
    if name == "memory_propose" && routing.is_child(source) {
        bail!("Only the parent session can propose memories")
    }
    let identity = routing.identity(source, bot);
    if let Some(scope) = args["scope"].as_str() {
        args["scope"] = Value::String(routing.request_scope(source, scope));
    }
    if matches!(name, "memory_budget_status" | "memory_propose") {
        // A newly linked child can have spent some energy before it inherited
        // the parent. Account re-routing does not require a vault migration.
        memory.budget.lock().await.route_authors(|author| routing.resolve(author).0)?;
    }
    if name == "memory_propose" {
        return digest::submit(hub, source, &identity, &args, kode_memory::store::Signal {
            trigger: kode_memory::Trigger::Agent,
            workspace: routing.session_workspace(source).map(Into::into),
            ..Default::default()
        }).await;
    }
    let mut output = kode_memory::mcp_server::agent_tool(
        name, &args, &memory.store, &memory.budget, &identity,
    ).await?;
    if name == "memory_budget_status" {
        output["subject"] = routing.presentation(&identity.author);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn partner_main_can_propose_with_a_later_exited_runtime_alias() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&root.join("runtime.sqlite")).unwrap();
        let hub = Hub::open(
            super::super::Config {
                node_id: "memory-test".into(), database: root.join("backend.sqlite"), peers: vec![],
            },
            &ctx,
        ).unwrap();
        let vault = root.join("memory");
        *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
            root: vault.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&vault).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&vault).unwrap()),
        }));
        let home = root.join("bots/bot_builder");
        hub.store.save_document("bots", 0, json!({
            "root":root.join("bots"), "bots":[{
                "id":"bot_builder", "name":"Builder", "backend_key":"builtin-antigravity",
                "main_session":{"runtime":"dsh","session_id":"session-main"}
            }]
        })).unwrap();
        for (runtime, id, dto) in [
            ("dsh", "session-main", json!({
                "status":"idle", "cwd":home, "backend_key":"builtin-antigravity",
                "session_uuid":"session-main", "native_thread_id":"native-thread"
            })),
            ("gui", "gui:antigravity:native-thread", json!({
                "status":"exited", "cwd":home, "backend_key":"antigravity", "session_uuid":"native-thread"
            })),
        ] {
            ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
                "runtime":runtime, "boot_id":"boot-1", "sessions":[{"session_id":id,"dto":dto,"events":[]}]
            })).unwrap()).unwrap();
        }
        hub.store.save_document(super::super::session_tree::DOCUMENT, 0, json!({
            "links":{"session-child":{"parent":"session-main","kind":"subtask"}}
        })).unwrap();

        let args = json!({"scope":"bot:bot_builder","rule": "Record the deployment checklist.", "why": "Verified by the fixture."});
        let routing = super::super::memory_routing::Routing::new(&hub, &vault);
        assert!(!routing.is_child("native-thread"));
        let result = tool(&hub, "session-main", "memory_propose", args.clone()).await.unwrap();
        // The partner has no project here, so its own inference is only observed.
        assert_eq!(result["status"], "staged");
        assert!(result["id"].as_str().is_some());
        let denied = tool(&hub, "session-child", "memory_propose", args).await.unwrap_err();
        assert_eq!(denied.to_string(), "Only the parent session can propose memories");
    }

    #[tokio::test]
    async fn memory_uses_backend_vault_binds_author_and_requires_review() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "memory-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
            dir.path().join("agent-home"),
        )
        .unwrap();
        let root = dir.path().join("memory");
        *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
            root: root.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&root).unwrap()),
        }));
        let proposed=tool(&hub,"session-author","memory_propose",json!({"scope":"shared","rule": "Restart the device after changing the serial baud rate.", "why": "Verified by the fixture.","author":"forged-author"})).await.unwrap();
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
        let reopened = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "memory-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
            dir.path().join("agent-home"),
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
    async fn memory_pending_groups_aliases_and_sorts_depleted_budgets_first() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-secret".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "memory-energy-test".into(),
                database: dir.path().join("budget-test.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let root = dir.path().join("memory");
        let memory = Arc::new(crate::MemoryHandle {
            root: root.clone(),
            store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(&root).unwrap()),
        });
        *hub.memory.lock() = Some(memory.clone());
        let roster = hub.store.document("bots").unwrap();
        hub.store.save_document("bots", roster["revision"].as_u64().unwrap(), json!({
            "bots": [{"id": "bot_example", "name": "Example", "backend_key": "codex"}],
            "adopted": {"session-alias": "bot_example"}
        })).unwrap();
        memory.store.lock().await.propose(
            "bot:untracked", None, kode_memory::Scope::Shared,
            "Check that listing an untracked proposal leaves the budget alone.",
            vec![], None, None, None, false, None, None,
        ).unwrap();
        let pending = memory_pending(&hub, None).await.unwrap();
        assert_eq!(pending["pending"][0]["author_energy"], kode_memory::budget::MAX_ENERGY);
        assert_eq!(pending["energy_by_author"], json!([]));
        let path = root.join(".kode").join("budget.json");
        assert!(!path.exists());

        // Simulate rows written by another process after the routing migration.
        {
            let mut budget = memory.budget.lock().await;
            for author in ["bot:bot_example", "bot:a", "auto_digest", "project:demo", "shared"] {
                budget.add(author, 0.0).unwrap();
            }
            budget.try_charge("session-alias", 2.0).unwrap();
            budget.try_charge("project:depleted", 5.0).unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        let pending = memory_pending(&hub, None).await.unwrap();
        let rows = pending["energy_by_author"].as_array().unwrap();
        let authors: Vec<_> = rows.iter().map(|row| row["author"].as_str().unwrap()).collect();
        assert_eq!(
            authors,
            ["project:depleted", "bot:bot_example", "bot:a", "auto_digest", "project:demo", "shared"]
        );
        assert!(rows[1]["energy"].as_f64().unwrap() < 14.0);
        assert_eq!(std::fs::read(path).unwrap(), before);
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
                "rule": "Always cycle power after changing UART baud rate.", "why": "Verified by the fixture.",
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
        // A shared rule waits for the owner, and a draft waiting for review
        // costs COST_REVIEW rather than the provisional COST_PROPOSE.
        let waiting = kode_memory::budget::MAX_ENERGY - kode_memory::budget::COST_REVIEW;
        assert!((budget["energy"].as_f64().unwrap() as f32 - waiting).abs() < 0.05);

        assert!(tool(&hub, "session-a", "memory_propose", json!({"rule": "child", "why": "Verified by the fixture."}))
            .await.unwrap_err().to_string().contains("parent session"));
        let p2 = tool(
            &hub,
            "session-root",
            "memory_propose",
            json!({
                "scope": "shared",
                "rule": "Temporary debug note that should be rejected.", "why": "Verified by the fixture.",
                "tags": ["tmp"]
            }),
        )
        .await
        .unwrap();
        let id2 = p2["id"].as_str().unwrap().to_string();

        // Pending list includes both items and energy snapshot
        let pending = memory_pending(&hub, None).await.unwrap();
        assert_eq!(pending["stats"]["pending"], 2);
        assert_eq!(pending["max_energy"], kode_memory::budget::MAX_ENERGY);
        assert_eq!(pending["pending"].as_array().unwrap().len(), 2);
        assert_eq!(pending["energy_by_author"].as_array().unwrap().len(), 1);
        assert_eq!(pending["energy_by_author"][0]["subject"]["bot_avatar"], "example-art");
        assert_eq!(pending["energy_by_author"][0]["subject"]["bot_agent_type"], "codex");
        for item in pending["pending"].as_array().unwrap() {
            assert_eq!(item["author"], "bot:bot_example");
        }


        // Edit & Approve p1: refunds exactly what the draft cost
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
            - 2.0 * kode_memory::budget::COST_REVIEW
            + kode_memory::budget::approve_refund(Some("agent"));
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

    #[test]
    fn runtime_retention_defaults_preserve_saved_overrides() {
        let mut data = json!({"messaging_enabled":true,"memory_enabled":true});
        let legacy: Settings = serde_json::from_value(data.clone()).unwrap();
        for settings in [Settings::default(), legacy] {
            assert_eq!(settings.runtime_events_retention_days, 14);
            assert_eq!(settings.runtime_events_archive_total_cap_bytes, 512 * 1024 * 1024);
            assert!(settings.runtime_events_archive_prune_enabled);
            assert_eq!(settings.session_archive_retention_days, 30);
        }
        data["runtime_events_retention_days"] = json!(30);
        data["runtime_events_archive_total_cap_bytes"] = json!(0);
        data["runtime_events_archive_prune_enabled"] = json!(false);
        let saved: Settings = serde_json::from_value(data).unwrap();
        assert_eq!(saved.runtime_events_retention_days, 30);
        assert_eq!(saved.runtime_events_archive_total_cap_bytes, 0);
        assert!(!saved.runtime_events_archive_prune_enabled);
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
            (true, 30, 30, 10, 7)
        );
        let legacy: Settings = serde_json::from_value(json!({
            "messaging_enabled": true, "memory_enabled": false
        }))
        .unwrap();
        assert_eq!(
            crate::messaging::session_lifecycle::Policy::from_settings(&legacy),
            policy
        );
        let explicit: Settings = serde_json::from_value(json!({
            "messaging_enabled": true,
            "memory_enabled": false,
            "session_idle_minutes": 1440
        }))
        .unwrap();
        assert_eq!(explicit.session_idle_minutes, 1440);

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
            14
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
pub(super) mod digest;
