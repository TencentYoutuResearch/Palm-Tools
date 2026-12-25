//! Tiered admission. Every proposal that is not a duplicate is routed before
//! anything is written:
//!
//! | Tier | Destination | Content |
//! |---|---|---|
//! | 0 | nothing | credentials, relayed envelopes, one-off details, change summaries |
//! | 1 | `facts/`, revertible | the user's own statement of a rule, a correction or a decision |
//! | 2 | `staged/`, 14 days | knowledge inferred by an agent or a host digest |
//! | 3 | `pending/` | shared rules, high-risk actions, disputes, replacements of owner-approved rules |
//!
//! A staged note is promoted by a second sighting from another conversation or
//! by positive usage feedback, and evicted at once by negative feedback.
use super::persistence::mark_deprecated;
use super::*;
use std::collections::BTreeMap;

/// How long a note without a second sighting waits in the observation pool.
pub const STAGED_TTL_DAYS: u64 = 14;
/// Staged notes are searchable so an agent can confirm them, but rank below
/// reviewed notes and never enter a startup snapshot or automatic recall.
pub const STAGED_RANK_FACTOR: f32 = 0.65;

/// What asked for the memory. Populated by the trusted host, never by a model.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    /// No host signal: an explicit request for owner review (CLI, settings page).
    #[default]
    Review,
    /// An agent's own `memory_propose` call.
    Agent,
    /// Host digest of a finished turn.
    AutoDigest,
    /// Host digest of a completed child report.
    ChildReport,
    /// The user stated a rule in a real user message.
    ExplicitNorm,
    /// The user rejected what the agent did and chose something else.
    Correction,
    /// The user's final answer to a decision a partner raised.
    Decision,
}

impl Trigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Review => "review",
            Self::Agent => "agent",
            Self::AutoDigest => "auto_digest",
            Self::ChildReport => "child_report",
            Self::ExplicitNorm => "user_norm",
            Self::Correction => "correction",
            Self::Decision => "decision",
        }
    }

    /// The user's own words are the confirmation; nothing else has to review them.
    pub fn user_sourced(self) -> bool {
        matches!(self, Self::ExplicitNorm | Self::Correction | Self::Decision)
    }

    /// Everything except an explicit request for review arrives without the
    /// owner asking for a draft.
    pub fn automatic(self) -> bool {
        !matches!(self, Self::Review)
    }
}

/// Where a proposal ends up.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tier {
    Excluded = 0,
    AutoCommit = 1,
    Staged = 2,
    Review = 3,
}

impl Tier {
    pub fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Trusted context for one proposal. The host fills it in; MCP arguments are
/// never consulted for it, because model output must not be able to claim the
/// user said something.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Signal {
    pub trigger: Trigger,
    /// Subject of a user statement. Two statements in one conversation with
    /// the same key are one rule.
    pub topic_key: Option<String>,
    /// The user's verbatim words, already verified by the host against the
    /// conversation.
    pub quote: Option<String>,
    /// Workspace the proposal was made from. Absolute paths inside it are
    /// stored relative to it.
    pub workspace: Option<PathBuf>,
    /// Scopes whose notes count as duplicates of this proposal, in precedence
    /// order. Empty means the aliases of the write scope only.
    pub duplicate_scopes: Vec<String>,
}

impl Signal {
    pub(crate) fn validate(&self) -> Result<()> {
        if self.trigger.user_sourced() {
            anyhow::ensure!(
                self.quote.as_deref().is_some_and(|q| !q.trim().is_empty()),
                "a user signal requires the user's words"
            );
            anyhow::ensure!(
                self.topic_key
                    .as_deref()
                    .is_some_and(|k| !k.trim().is_empty()),
                "a user signal requires a topic"
            );
        }
        for key in [&self.topic_key, &self.quote].into_iter().flatten() {
            anyhow::ensure!(
                key.chars().count() <= 1000 && !key.chars().any(char::is_control),
                "invalid memory signal"
            );
        }
        Ok(())
    }
}

/// Actions whose consequences reach beyond the conversation that decided them.
/// A rule about one of them always waits for the owner, whoever stated it.
const HIGH_RISK: &[(&str, &[&str])] = &[
    (
        "remote_host",
        &[
            "远端主机",
            "远程主机",
            "远程执行",
            "远端执行",
            "remote host",
            "ssh ",
            "ssh到",
            "scp ",
            "rsync ",
        ],
    ),
    (
        "data_loss",
        &[
            "删数据",
            "删除数据",
            "清空数据库",
            "清库",
            "删除备份",
            "删除用户数据",
            "rm -rf",
            "drop table",
            "drop database",
            "truncate ",
            "delete from",
        ],
    ),
    (
        "unattended_release",
        &[
            "免审",
            "自动合入",
            "自动合并到 main",
            "自动发版",
            "自动发布",
            "直接合入 main",
            "auto-merge",
            "auto merge",
            "auto-release",
            "auto release",
            "without review",
        ],
    ),
    (
        "mass_message",
        &[
            "对外群发",
            "群发",
            "批量发送",
            "@all",
            "@所有人",
            "全员",
            "mass send",
            "bulk message",
            "broadcast",
        ],
    ),
    (
        "permission_widening",
        &[
            "权限放开",
            "放开权限",
            "免审批",
            "关闭审批",
            "无审核",
            "bypasspermissions",
            "bypass permissions",
            "skip approval",
            "danger-full-access",
            "chmod 777",
            "sudo ",
        ],
    ),
    (
        "certificate_key",
        &[
            "证书密钥",
            "证书轮换",
            "密钥轮换",
            "私钥",
            "签名证书",
            "private key",
            "key rotation",
            "rotate the key",
            "codesign",
            "notariz",
        ],
    ),
];

/// The first high-risk subject named in `text`, if any.
pub fn high_risk(text: &str) -> Option<&'static str> {
    let lower: String = text.chars().flat_map(char::to_lowercase).collect();
    HIGH_RISK
        .iter()
        .find(|(_, needles)| needles.iter().any(|needle| lower.contains(needle)))
        .map(|(category, _)| *category)
}

/// One automatically admitted note in the owner's audit trail.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AutoCommitRecord {
    pub id: String,
    pub title: Option<String>,
    pub kind: String,
    pub scope: String,
    pub author: String,
    pub trigger_source: Option<String>,
    pub created: String,
    /// RFC3339 time the note entered `facts/` without a review click.
    pub committed_at: String,
    pub snippet: String,
    pub supersedes: Option<String>,
    /// Set once the owner reverted the note.
    pub reverted: bool,
}

/// A note waiting in the observation pool.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedRecord {
    #[serde(flatten)]
    pub hit: SearchHit,
    pub staged_at: String,
    /// Days left before the note is archived without a second sighting.
    pub days_left: u64,
    /// Conversations that have produced this note so far.
    pub observations: usize,
    pub trigger_source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevertReport {
    pub id: String,
    /// Notes this one had retired; they are active again.
    pub restored: Vec<String>,
    /// The note entered `facts/` without a review, so the revert also pauses
    /// automatic admission for its author.
    pub automatic: bool,
}

/// One piece of experience recorded for a project.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Experience {
    pub id: String,
    pub kind: String,
    pub title: Option<String>,
    pub snippet: String,
    pub evidence: Vec<String>,
    pub tags: Vec<String>,
    pub trigger_source: Option<String>,
    pub review_mode: String,
    pub created: String,
}

/// Everything a project has learned, newest first within each kind.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectExperience {
    pub scope: String,
    pub slug: String,
    pub counts: BTreeMap<String, usize>,
    pub items: Vec<Experience>,
}

const EXPERIENCE_KINDS: &[&str] = &["recipe", "gotcha", "invariant", "dead_end", "preference"];

impl MemoryStore {
    /// Notes that entered `facts/` without a review click, newest first.
    /// Includes notes the owner later reverted, so the trail stays complete.
    pub fn auto_committed_since(
        &self,
        scope: Option<&str>,
        since_hours: u64,
    ) -> Result<Vec<AutoCommitRecord>> {
        let cutoff = now_secs().saturating_sub(since_hours.saturating_mul(3600));
        // A promoted note keeps its first sighting as `created`, so the SQL
        // window reaches back by the pool's lifetime and the commit time decides.
        let mut sql = String::from(
            "SELECT id, title, kind, scope, author, trigger_source, created, body, supersedes,
                    deprecated, auto_committed_ts, created_ts
             FROM facts WHERE review_mode = 'auto_committed'
               AND created_ts + ?1 * 86400 >= ?2",
        );
        let mut args = vec![
            rusqlite::types::Value::Integer(STAGED_TTL_DAYS as i64),
            rusqlite::types::Value::Integer(cutoff as i64),
        ];
        if let Some(scope) = scope {
            sql.push_str(" AND scope = ?3");
            args.push(scope.to_owned().into());
        }
        sql.push_str(" ORDER BY created_ts DESC, id DESC LIMIT 500");
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |row| {
            let created: String = row.get(6)?;
            let committed_ts = row
                .get::<_, Option<i64>>(10)?
                .or(Some(row.get(11)?))
                .unwrap_or(0)
                .max(0) as u64;
            Ok((
                AutoCommitRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    kind: row.get(2)?,
                    scope: row.get(3)?,
                    author: row.get(4)?,
                    trigger_source: row.get(5)?,
                    created: created.clone(),
                    committed_at: format_rfc3339(committed_ts),
                    snippet: snippet_of(&row.get::<_, String>(7)?, "", MEMORY_SNIPPET_BYTES),
                    supersedes: row.get(8)?,
                    reverted: row.get(9)?,
                },
                committed_ts,
            ))
        })?;
        let mut records: Vec<(AutoCommitRecord, u64)> = rows.collect::<rusqlite::Result<_>>()?;
        records.retain(|(_, ts)| *ts >= cutoff);
        records.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.id.cmp(&b.0.id)));
        Ok(records.into_iter().map(|(record, _)| record).collect())
    }

    /// Notes in the observation pool, oldest first.
    pub fn list_staged(&self) -> Result<Vec<StagedRecord>> {
        let now = now_secs();
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, author, scope, created, confidence, tags, body, kind, subsystem, title,
                    staged_ts, trigger_source
             FROM facts WHERE review_mode = 'staged' AND deprecated = 0
             ORDER BY staged_ts, id",
        )?;
        let rows = stmt.query_map([], |row| {
            let staged_ts: i64 = row.get(10)?;
            Ok(StagedRecord {
                hit: SearchHit {
                    id: row.get(0)?,
                    author: row.get(1)?,
                    scope: row.get(2)?,
                    created: row.get(3)?,
                    confidence: row.get(4)?,
                    tags: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                    snippet: snippet_of(&row.get::<_, String>(6)?, "", MEMORY_SNIPPET_BYTES),
                    score: 1.0,
                    kind: row.get(7)?,
                    subsystem: row.get(8)?,
                    title: row.get(9)?,
                    recall_count: 0,
                    relations: vec![],
                    staged: true,
                },
                staged_at: format_rfc3339(staged_ts.max(0) as u64),
                days_left: STAGED_TTL_DAYS
                    .saturating_sub(now.saturating_sub(staged_ts.max(0) as u64) / 86400),
                trigger_source: row.get(11)?,
                observations: 0,
            })
        })?;
        Ok(rows
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(|mut record| {
                record.observations = self.observations(&record.hit.id);
                record
            })
            .collect())
    }

    /// How many conversations have produced a note.
    fn observations(&self, id: &str) -> usize {
        self.read(id)
            .map(|fact| {
                fact.meta
                    .observations
                    .iter()
                    .map(|o| o.session.clone())
                    .collect::<std::collections::HashSet<_>>()
                    .len()
            })
            .unwrap_or(1)
    }

    /// Undo an automatic admission. The note stays on disk, marked reverted,
    /// and anything it had retired becomes active again.
    pub fn revert(&mut self, id: &str, reason: &str) -> Result<RevertReport> {
        let _lock = self.lock_vault()?;
        self.revert_locked(id, reason)
    }

    pub(super) fn revert_locked(&mut self, id: &str, reason: &str) -> Result<RevertReport> {
        persistence::check_id(id)?;
        let mut fact = self.read(id)?;
        anyhow::ensure!(
            fact.meta.review_mode != ReviewMode::Staged,
            "an observation is evicted with feedback, not reverted"
        );
        anyhow::ensure!(
            !fact.meta.deprecated || fact.body.contains("reverted:"),
            "inactive fact"
        );
        let automatic = fact.meta.review_mode == ReviewMode::AutoCommitted;
        let mut restored = Vec::new();
        if !fact.meta.deprecated {
            if let Some(old_id) = fact.meta.supersedes.take() {
                if let Some(old_id) = self.restore_superseded(&old_id)? {
                    restored.push(old_id);
                }
            }
            mark_deprecated(&mut fact, &format!("reverted: {reason}"));
            self.commit_to_facts(&fact)?;
            self.metrics.append(
                &MetricsEvent::new(EventKind::Revert)
                    .author(&fact.meta.author)
                    .scope(&fact.meta.scope)
                    .fact_id(id)
                    .reason(reason),
            );
        }
        Ok(RevertReport {
            id: id.to_owned(),
            restored,
            automatic,
        })
    }

    /// Bring back a note that `id` retired, if it is still retired for that reason.
    fn restore_superseded(&mut self, id: &str) -> Result<Option<String>> {
        let Ok(mut old) = self.read(id) else {
            return Ok(None);
        };
        const MARKER: &str = "\n\n<!-- deprecated: superseded -->";
        if !old.meta.deprecated || !old.body.ends_with(MARKER) {
            return Ok(None);
        }
        old.body.truncate(old.body.len() - MARKER.len());
        old.meta.deprecated = false;
        self.commit_to_facts(&old)?;
        Ok(Some(id.to_owned()))
    }

    /// Move a staged note into `facts/`. The caller holds the vault lock.
    pub(super) fn promote_locked(&mut self, fact: &mut Fact, cause: &str) -> Result<()> {
        anyhow::ensure!(fact.meta.review_mode == ReviewMode::Staged, "not staged");
        fact.meta.review_mode = ReviewMode::AutoCommitted;
        fact.meta.auto_committed_at = Some(format_rfc3339(now_secs()));
        self.commit_to_facts(fact)?;
        self.metrics.append(
            &MetricsEvent::new(EventKind::Promote)
                .author(&fact.meta.author)
                .scope(&fact.meta.scope)
                .fact_id(&fact.meta.id)
                .reason(cause),
        );
        Ok(())
    }

    /// Take a staged note out of the pool. The file is kept under
    /// `.kode/archive/staged/` with the reason; the index forgets it.
    fn archive_staged(&mut self, id: &str, reason: &str) -> Result<()> {
        let Some(path) = self.resolve_fact_path(id) else {
            return Ok(());
        };
        anyhow::ensure!(
            path.parent() == Some(staged_dir(&self.root).as_path()),
            "not staged"
        );
        let mut text = std::fs::read_to_string(&path)?;
        if let Ok(mut pending) = pending_from_markdown(&text) {
            pending.rationale = Some(format!(
                "{}\n[{reason}]",
                pending.rationale.unwrap_or_default()
            ));
            text = pending_to_markdown(&pending)?;
        }
        let dir = archive_staged_dir(&self.root);
        std::fs::create_dir_all(&dir)?;
        atomic_write(
            &tmp_path(&self.root, id),
            &dir.join(path.file_name().unwrap_or_default()),
            &text,
        )?;
        std::fs::remove_file(&path)?;
        self.conn.execute("DELETE FROM facts WHERE id = ?1", [id])?;
        self.conn
            .execute("DELETE FROM facts_fts WHERE id = ?1", [id])?;
        self.conn
            .execute("DELETE FROM links WHERE src_id = ?1", [id])?;
        Ok(())
    }

    pub(super) fn evict_staged_locked(&mut self, id: &str, reason: &str) -> Result<()> {
        self.archive_staged(id, reason)?;
        self.metrics.append(
            &MetricsEvent::new(EventKind::Evict)
                .fact_id(id)
                .reason(reason),
        );
        Ok(())
    }

    /// Archive staged notes that nobody saw again within the pool's lifetime.
    pub fn sweep_staged(&mut self) -> Result<usize> {
        let _lock = self.lock_vault()?;
        self.sweep_staged_locked()
    }

    pub(super) fn sweep_staged_locked(&mut self) -> Result<usize> {
        let ids: Vec<String> = {
            let mut stmt = self.conn.prepare_cached(
                "SELECT id FROM facts WHERE review_mode = 'staged' AND deprecated = 0
                   AND staged_ts + ?1 * 86400 < ?2 ORDER BY staged_ts, id",
            )?;
            let rows = stmt
                .query_map(params![STAGED_TTL_DAYS as i64, now_secs() as i64], |row| {
                    row.get(0)
                })?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let mut swept = 0;
        for id in ids {
            let single = self
                .read(&id)?
                .meta
                .observations
                .iter()
                .map(|o| o.session.as_str())
                .collect::<std::collections::HashSet<_>>()
                .len()
                <= 1;
            if single {
                self.archive_staged(&id, "expired without a second sighting")?;
                self.metrics
                    .append(&MetricsEvent::new(EventKind::StageExpired).fact_id(&id));
                swept += 1;
            }
        }
        Ok(swept)
    }

    /// Rules (invariants and preferences) an agent should also keep in its own
    /// memory index, for the dual-write parity check.
    pub(crate) fn norm_notes(&self, scopes: &[String]) -> Result<Vec<SearchHit>> {
        let mut sql = String::from(
            "SELECT id, author, scope, created, confidence, tags, body, kind, subsystem, title, recall_count_30d
             FROM facts WHERE deprecated = 0 AND review_mode <> 'staged' AND kind IN ('invariant', 'preference')",
        );
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        if !scopes.is_empty() {
            sql.push_str(" AND scope IN (SELECT value FROM json_each(?1))");
            args.push(serde_json::to_string(scopes)?.into());
        }
        sql.push_str(" ORDER BY created_ts DESC, id DESC");
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |row| {
            Ok(SearchHit {
                id: row.get(0)?,
                author: row.get(1)?,
                scope: row.get(2)?,
                created: row.get(3)?,
                confidence: row.get(4)?,
                tags: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                snippet: row.get(6)?,
                score: 1.0,
                kind: row.get(7)?,
                subsystem: row.get(8)?,
                title: row.get(9)?,
                recall_count: row.get(10)?,
                relations: vec![],
                staged: false,
            })
        })?;
        rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
    }

    /// Experience recorded for projects. With a scope, answer "what has been
    /// learned here"; without one, answer "in which projects has anything
    /// been learned", busiest project first.
    pub fn experiences(&self, scope: Option<&str>) -> Result<Vec<ProjectExperience>> {
        let mut sql = String::from(
            "SELECT id, scope, kind, title, body, evidence, tags, trigger_source, review_mode, created
             FROM facts WHERE deprecated = 0 AND review_mode <> 'staged' AND scope LIKE 'project:%'",
        );
        let mut args: Vec<rusqlite::types::Value> = vec![];
        if let Some(scope) = scope {
            sql.push_str(" AND scope = ?1");
            args.push(scope.to_owned().into());
        }
        sql.push_str(" ORDER BY created_ts DESC, id DESC");
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |row| {
            Ok((
                row.get::<_, String>(1)?,
                Experience {
                    id: row.get(0)?,
                    kind: row.get(2)?,
                    title: row.get(3)?,
                    snippet: snippet_of(&row.get::<_, String>(4)?, "", MEMORY_SNIPPET_BYTES),
                    evidence: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                    tags: serde_json::from_str(&row.get::<_, String>(6)?).unwrap_or_default(),
                    trigger_source: row.get(7)?,
                    review_mode: row.get(8)?,
                    created: row.get(9)?,
                },
            ))
        })?;
        let rows: Vec<(String, Experience)> = rows.collect::<rusqlite::Result<_>>()?;
        let mut projects: BTreeMap<String, ProjectExperience> = BTreeMap::new();
        for (scope, item) in rows {
            let project = projects.entry(scope.clone()).or_insert_with(|| {
                let slug = scope
                    .strip_prefix("project:")
                    .unwrap_or_default()
                    .to_owned();
                ProjectExperience {
                    slug,
                    scope: scope.clone(),
                    counts: BTreeMap::new(),
                    items: Vec::new(),
                }
            });
            if project.items.len() >= 50 {
                continue;
            }
            *project.counts.entry(item.kind.clone()).or_default() += 1;
            project.items.push(item);
        }
        let mut projects: Vec<_> = projects.into_values().collect();
        projects.sort_by(|a, b| {
            b.items
                .len()
                .cmp(&a.items.len())
                .then_with(|| a.scope.cmp(&b.scope))
        });
        for project in &mut projects {
            project.items.sort_by(|a, b| {
                let rank = |kind: &str| {
                    EXPERIENCE_KINDS
                        .iter()
                        .position(|k| *k == kind)
                        .unwrap_or(9)
                };
                rank(&a.kind)
                    .cmp(&rank(&b.kind))
                    .then_with(|| b.created.cmp(&a.created))
            });
        }
        Ok(projects)
    }
}

/// Decide where a proposal goes. Subject and scope come before provenance:
/// a shared rule or a high-risk action always waits for the owner, whoever
/// stated it. A rule the user stated is admitted at once in a project or in
/// a partner's scope; a partner's main conversation has no project and is
/// where most of its rules are stated. Everything else automatic lands in
/// the observation pool of the project or, when no project can be determined,
/// of the partner. Nothing automatic is ever written to the shared pool.
pub(super) fn route(
    scope: &str,
    signal: &Signal,
    text: &str,
    dispute: bool,
    replaces_approved_core: bool,
) -> Tier {
    if scope == "shared" || dispute || high_risk(text).is_some() {
        return Tier::Review;
    }
    // Retiring a rule the owner approved is the owner's decision, even when
    // the user's correction is what asks for it.
    if replaces_approved_core {
        return Tier::Review;
    }
    if !signal.trigger.automatic() {
        return Tier::Review;
    }
    match (Scope::branch(scope), signal.trigger.user_sourced()) {
        (Some("project" | "bot"), true) => Tier::AutoCommit,
        (Some("project" | "bot"), _) => Tier::Staged,
        _ => Tier::Review,
    }
}
