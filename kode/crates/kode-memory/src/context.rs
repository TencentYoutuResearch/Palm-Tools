//! Shared read policy for session MCP, legacy MCP and host-provided snapshots.
//! The caller resolves the allowed scopes from the session, in precedence order.
//! Owner browse stays unfiltered so expired items can be reviewed and renewed.
use super::*;
use crate::runtime_context::project_identity::read_scopes;
use std::collections::{HashMap, HashSet};

/// Host startup snapshot byte budget (IDs, scope and kind reserved per row).
pub const STARTUP_CONTEXT_BUDGET_BYTES: usize = 1600;
/// One row must not consume the whole budget.
const MAX_SNIPPET_BYTES: usize = 240;
use std::io::{BufRead, BufReader};

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct FactHealth {
    pub last_verified_at: Option<String>,
    pub last_used_at: Option<String>,
    pub useful_count: u32,
    pub invalid_count: u32,
    pub expired: bool,
    pub needs_review: bool,
    #[serde(skip)]
    pub(super) unresolved_dispute: bool,
    /// Still in the observation pool, in column 9.
    #[serde(skip)]
    pub(super) staged: bool,
}

impl FactHealth {
    // Both eligibility and the owner page project kind, created/verified timestamps,
    // TTL, useful/invalid counts, last use and last unresolved dispute in columns 1..=8,
    // and the review mode in column 9.
    pub(super) fn from_row(r: &rusqlite::Row<'_>, now: u64) -> rusqlite::Result<Self> {
        let verified: Option<u64> = r.get(3)?;
        let since = verified.unwrap_or(r.get(2)?);
        let age_days = now.saturating_sub(since) / 86400;
        let ttl: Option<u32> = r.get(4)?;
        let expired = ttl.is_some_and(|days| age_days >= u64::from(days));
        let disputed: Option<u64> = r.get(8)?;
        let kind: String = r.get(1)?;
        // A default review date is only a reminder. Only explicit TTL
        // suppresses automated use. An owner can always inspect the source.
        let review_due = match kind.as_str() {
            "recipe" => age_days >= 90,
            "dead_end" => age_days >= 60,
            "gotcha" => age_days >= 180,
            _ => false,
        };
        let unresolved_dispute = disputed.is_some_and(|v| verified.is_none_or(|t| v >= t));
        Ok(Self {
            last_verified_at: verified.map(format_rfc3339),
            last_used_at: r.get::<_, Option<u64>>(7)?.map(format_rfc3339),
            useful_count: r.get(5)?,
            invalid_count: r.get(6)?,
            expired,
            unresolved_dispute,
            staged: r.get::<_, String>(9)?.as_str() == "staged",
            needs_review: expired || review_due || unresolved_dispute,
        })
    }
}

struct Eligibility {
    scope: String,
    health: FactHealth,
}

impl MemoryStore {
    // Feedback is local telemetry. Rebuild it if the private index was lost.
    pub(super) fn init_feedback(&mut self) -> Result<()> {
        let initialized = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('usage_feedback') WHERE name='resolved')",
            [], |r| r.get::<_, bool>(0),
        )?;
        if initialized {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        tx.execute_batch(
            "DROP TABLE IF EXISTS usage_feedback;
             CREATE TABLE usage_feedback(
               fact_id TEXT NOT NULL, session TEXT NOT NULL, useful INTEGER NOT NULL, ts INTEGER NOT NULL,
               resolved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(fact_id,session)
             ) WITHOUT ROWID;",
        )?;
        let reader = BufReader::new(std::fs::File::open(self.metrics.path())?);
        for line in reader.lines() {
            let Ok(line) = line else { continue };
            let Ok(ev) = serde_json::from_str::<MetricsEvent>(&line) else {
                continue;
            };
            if ev.kind == EventKind::Verified {
                if let Some(id) = ev.fact_id {
                    acknowledge_disputes(&tx, &id)?;
                }
                continue;
            }
            if !matches!(ev.kind, EventKind::Useful | EventKind::Disputed) {
                continue;
            }
            if let (Some(id), Some(session)) = (ev.fact_id, ev.session_id) {
                tx.execute(
                    "INSERT OR IGNORE INTO usage_feedback(fact_id,session,useful,ts) VALUES (?1,?2,?3,?4)",
                    params![id, session, ev.kind == EventKind::Useful, ev.ts],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    fn eligibility(&self, id: &str) -> Result<Option<Eligibility>> {
        use rusqlite::OptionalExtension;
        let mut stmt = self.conn.prepare_cached(
            "SELECT f.scope,f.kind,f.created_ts,f.last_verified_ts,f.ttl_days,
                (SELECT COUNT(*) FROM usage_feedback WHERE fact_id=f.id AND useful=1),
                (SELECT COUNT(*) FROM usage_feedback WHERE fact_id=f.id AND useful=0),
                (SELECT MAX(ts) FROM usage_feedback WHERE fact_id=f.id AND useful=1),
                (SELECT MAX(ts) FROM usage_feedback WHERE fact_id=f.id AND useful=0 AND resolved=0),
                f.review_mode
             FROM facts f WHERE f.id=?1 AND f.deprecated=0",
        )?;
        let now = now_secs();
        stmt.query_row([id], |r| {
            Ok(Eligibility {
                scope: r.get(0)?,
                health: FactHealth::from_row(r, now)?,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn fact_health(&self, id: &str) -> Result<FactHealth> {
        Ok(self.eligibility(id)?.map(|v| v.health).unwrap_or_default())
    }

    /// Owner action only. Renewal restarts an explicit TTL and clears the
    /// reminder without discarding past usage or modifying the creation date.
    pub fn verify_fact(&mut self, id: &str) -> Result<FactHealth> {
        let _lock = self.lock_vault()?;
        let mut fact = self.read(id)?;
        anyhow::ensure!(fact.meta.id == id && !fact.meta.deprecated, "inactive fact");
        fact.meta.last_verified_at = Some(format_rfc3339(now_secs()));
        self.commit_to_facts(&fact)?;
        acknowledge_disputes(&self.conn, id)?;
        self.metrics
            .append(&MetricsEvent::new(EventKind::Verified).fact_id(id));
        self.fact_health(id)
    }

    /// Usage feedback is also the observation pool's verdict: a staged note
    /// that helped is admitted, one that did not is removed at once. An
    /// admitted note that is disputed stops feeding startup snapshots and
    /// drops in rank until the owner looks at it.
    pub fn record_feedback(
        &mut self,
        scopes: &[String],
        id: &str,
        session_id: &str,
        useful: bool,
    ) -> Result<bool> {
        anyhow::ensure!(!session_id.trim().is_empty(), "missing memory session");
        let _lock = self.lock_vault()?;
        let scopes = &read_scopes(&self.root, scopes);
        let health = self.allowed(scopes, id)?.context("memory unavailable")?;
        let event = if useful {
            EventKind::Useful
        } else {
            EventKind::Disputed
        };
        let ev = MetricsEvent::new(event).fact_id(id).session_id(session_id);
        let written = self.conn.execute(
            "INSERT OR IGNORE INTO usage_feedback(fact_id,session,useful,ts) VALUES (?1,?2,?3,?4)",
            params![id, session_id, useful, ev.ts],
        )? == 1;
        if written {
            self.metrics.append(&ev);
        }
        if health.staged {
            if useful {
                let mut fact = self.read(id)?;
                self.promote_locked(&mut fact, "usage feedback")?;
            } else {
                self.evict_staged_locked(id, "disputed by an agent")?;
            }
        }
        Ok(written)
    }

    fn allowed(&self, scopes: &[String], id: &str) -> Result<Option<FactHealth>> {
        Ok(self
            .eligibility(id)?
            .filter(|row| !row.health.expired && scopes.contains(&row.scope))
            .map(|row| row.health))
    }

    pub fn agent_read(&self, scopes: &[String], id: &str) -> Result<FactWithBacklinks> {
        let scopes = &read_scopes(&self.root, scopes);
        self.allowed(scopes, id)?.context("memory unavailable")?;
        let mut detail = self.read_with_backlinks(id)?;
        let m = &mut detail.fact.meta;
        anyhow::ensure!(
            m.id == id && scopes.contains(&m.scope) && !m.deprecated,
            "memory unavailable"
        );
        let visible = |key: &String| self.allowed(scopes, key).ok().flatten().is_some();
        detail.relations.retain(|r| visible(&r.id));
        detail.backlinks.retain(|r| visible(&r.id));
        m.links.retain(visible);
        m.related.retain(visible);
        m.contradicts.retain(visible);
        m.supersedes = m.supersedes.take().filter(visible);
        Ok(detail)
    }

    /// Shared path and review gate for automatic use. Explicit search remains
    /// available for inspection, including disputed or path-specific facts.
    pub(crate) fn auto_applicable(&self, id: &str, current_path: Option<&str>) -> Result<bool> {
        let Some(row) = self.eligibility(id)? else {
            return Ok(false);
        };
        if row.health.unresolved_dispute || row.health.expired || row.health.staged {
            return Ok(false);
        }
        self.matches_explicit_path(id, current_path)
    }

    pub(crate) fn matches_explicit_path(
        &self,
        id: &str,
        current_path: Option<&str>,
    ) -> Result<bool> {
        let (patterns, inferred): (String, bool) = self.conn.query_row(
            "SELECT applies_to, paths_inferred FROM facts WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let path = current_path.and_then(super::retrieval::normalize_project_path);
        Ok(inferred || matches_path(&patterns, path.as_deref())?)
    }

    pub(crate) fn scoped_hits(
        &self,
        scopes: &[String],
        query: &str,
        path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        self.rank_visible(&read_scopes(&self.root, scopes), query, path, limit, false)
    }

    pub(crate) fn preload_hits(
        &self,
        scopes: &[String],
        query: &str,
        path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        self.rank_visible(&read_scopes(&self.root, scopes), query, path, limit, true)
    }

    fn rank_visible(
        &self,
        scopes: &[String],
        query: &str,
        path: Option<&str>,
        limit: usize,
        preload: bool,
    ) -> Result<Vec<SearchHit>> {
        let mut results = vec![];
        let rows = self.ranked_in_scopes(
            &SearchOpts {
                query,
                current_path: path,
                // Startup candidates must be admitted already. A search may
                // surface an observation so the agent can confirm it.
                include_staged: !preload,
                exclude_pa_mirrors: true,
                kinds: if preload {
                    vec![Kind::Gotcha, Kind::Invariant]
                } else {
                    vec![]
                },
                top_k: (limit * 2).max(12),
                ..Default::default()
            },
            true,
            Some(scopes),
            preload,
        )?;
        for mut row in rows {
            let Some(health) = self.allowed(scopes, &row.id)? else {
                continue;
            };
            if preload
                && (row.confidence < super::auto_recall::AUTO_RECALL_MIN_CONFIDENCE
                    || health.unresolved_dispute
                    || health.staged
                    || !self.matches_explicit_path(&row.id, path)?)
            {
                continue;
            }
            row.score += health.useful_count.min(3) as f32 * 0.012;
            if health.unresolved_dispute {
                row.score *= 0.5;
            } else if health.needs_review {
                row.score *= 0.70;
            }
            results.push(row);
        }
        results.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.created.cmp(&a.created))
                .then_with(|| a.id.cmp(&b.id))
        });
        results.truncate(limit);
        if preload {
            return Ok(results);
        }
        for row in &mut results {
            row.relations = self.relations(&row.id, 2)?;
            row.relations
                .retain(|r| self.allowed(scopes, &r.id).ok().flatten().is_some());
        }
        Ok(results)
    }

    pub fn agent_search(
        &self,
        scopes: &[String],
        query: &str,
        current_path: Option<&str>,
        top_k: usize,
    ) -> Result<Vec<SearchHit>> {
        let rows = self.scoped_hits(scopes, query, current_path, top_k.clamp(1, 100))?;
        let mut ev = MetricsEvent::new(EventKind::Search).top_k(rows.len());
        if let Some(primary) = scopes.first() {
            ev = ev.scope(primary);
        }
        self.metrics.append(&ev);
        Ok(rows)
    }

    pub fn agent_recent(
        &self,
        scopes: &[String],
        hours: u64,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        let scopes = &read_scopes(&self.root, scopes);
        let mut hits = vec![];
        let mut seen = HashSet::new();
        for scope in scopes {
            for hit in self.list_active_recent(Some(scope), hours.min(24 * 365 * 100))? {
                if seen.insert(hit.id.clone()) && self.allowed(scopes, &hit.id)?.is_some() {
                    hits.push(hit);
                }
            }
        }
        hits.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| b.id.cmp(&a.id)));
        hits.truncate(limit.min(100));
        Ok(hits)
    }

    /// Bootstrap from scope and kind, not a full-text query for the scope name.
    /// Task hits come first. Long-lived rules survive the recent-history cutoff.
    pub fn memory_context(
        &self,
        scopes: &[String],
        query: Option<&str>,
        current_path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        let limit = limit.clamp(1, 8);
        let scopes = &read_scopes(&self.root, scopes);
        let mut hits = HashMap::new();
        let mut relevant = HashSet::new();
        let query = query.filter(|s| !s.trim().is_empty());
        let path = current_path.and_then(super::retrieval::normalize_project_path);
        if let Some(q) = query {
            for mut h in
                self.rank_visible(scopes, q, path.as_deref(), (limit * 4).max(12), false)?
            {
                if !self.auto_applicable(&h.id, path.as_deref())? {
                    continue;
                }
                relevant.insert(h.id.clone());
                h.score += 2.;
                hits.insert(h.id.clone(), h);
            }
        }
        // Keep separate pools for general and file-specific rules. Limit the
        // number of eligible rows, so unrelated globs or disputed rules never
        // displace useful startup context before filtering.
        let mut stmt = self.conn.prepare_cached(
            &format!("SELECT id,author,scope,created,confidence,tags,body,kind,subsystem,title,recall_count_30d,applies_to
             FROM facts f WHERE 1=1 {PA_MIRROR_EXCLUSION} AND scope IN (SELECT value FROM json_each(?1)) AND deprecated=0
                AND (ttl_days IS NULL OR coalesce(last_verified_ts,created_ts)+ttl_days*86400>unixepoch())
                AND review_mode <> 'staged'
                AND ((?2 AND applies_to <> '[]') OR (NOT ?2 AND (applies_to = '[]' OR paths_inferred)))
                AND (kind = 'invariant') = ?3
             ORDER BY CASE kind WHEN 'invariant' THEN 0 WHEN 'preference' THEN 1 ELSE 2 END,
                confidence DESC,created_ts DESC,id DESC"),
        )?;
        let domain = serde_json::to_string(scopes)?;
        let priorities: HashMap<_, _> = scopes
            .iter()
            .enumerate()
            .map(|(i, s)| (s.as_str(), i))
            .collect();
        for (matched, core) in [(true, true), (true, false), (false, true), (false, false)] {
            if matched && path.is_none() {
                continue;
            }
            let mut rows = stmt.query(params![domain, matched, core])?;
            let mut eligible = vec![0; scopes.len()];
            while let Some(row) = rows.next()? {
                let priority = priorities[row.get_ref(2)?.as_str()?];
                if eligible[priority] >= 48 {
                    continue;
                }
                let id: String = row.get(0)?;
                if hits.contains_key(&id) {
                    continue;
                }
                let kind: String = row.get(7)?;
                let patterns: String = row.get(11)?;
                if matched && !matches_path(&patterns, path.as_deref())? {
                    continue;
                }
                let health = self.fact_health(&id)?;
                if health.expired || health.unresolved_dispute {
                    continue;
                }
                let confidence: f32 = row.get(4)?;
                let subsystem: Option<String> = row.get(8)?;
                // Backfilled subsystem metadata now participates in
                // startup selection when the active path belongs to it.
                let subsystem_bonus = path
                    .as_deref()
                    .zip(subsystem.as_deref())
                    .filter(|(p, sub)| {
                        !sub.is_empty()
                            && (*p == *sub
                                || p.starts_with(&format!("{sub}/"))
                                || p.contains(&format!("/{sub}/")))
                    })
                    .map(|_| 0.35_f32)
                    .unwrap_or(0.0);
                if matched || subsystem_bonus > 0. {
                    relevant.insert(id.clone());
                }
                let weight = match kind.as_str() {
                    "invariant" => 0.65,
                    "preference" => 0.55,
                    _ => 0.20,
                };
                let score = weight
                    + if matched { 0.75 } else { 0.0 }
                    + confidence * 0.1
                    + 0.08 / (priority + 1) as f32
                    + subsystem_bonus
                    + health.useful_count.min(3) as f32 * 0.03;
                let score = if health.needs_review {
                    score * 0.70
                } else {
                    score
                };
                let body: String = row.get(6)?;
                let hit_title: Option<String> = row.get(9)?;
                hits.insert(
                    id.clone(),
                    SearchHit {
                        id,
                        author: row.get(1)?,
                        scope: row.get(2)?,
                        created: row.get(3)?,
                        confidence,
                        tags: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                        snippet: context_snippet(&body, hit_title.as_deref()),
                        score,
                        kind,
                        subsystem: row.get(8)?,
                        title: hit_title.clone(),
                        recall_count: row.get(10)?,
                        relations: vec![],
                        staged: false,
                    },
                );
                eligible[priority] += 1;
            }
        }
        let mut rows: Vec<_> = hits.into_values().collect();
        rows.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| b.id.cmp(&a.id)));
        rows = diversify_context(rows, limit, query.is_none() && path.is_none(), &relevant);
        // Reserve space for IDs, scope and kind in the compact host rendering.
        // A UTF-8 byte cap also bounds CJK without shipping a model tokenizer.
        let mut remaining: usize = STARTUP_CONTEXT_BUDGET_BYTES;
        for hit in &mut rows {
            hit.relations.clear();
            let mut budget = remaining
                .saturating_sub(64 + hit.scope.len())
                .min(hit.snippet.len())
                .min(MAX_SNIPPET_BYTES);
            // Never cut a CJK sentence in half: prefer the last punctuation.
            if budget < hit.snippet.len() {
                if let Some(boundary) = sentence_boundary(&hit.snippet, budget) {
                    budget = boundary;
                }
            }
            hit.snippet = snippet_of(&hit.snippet, "", budget);
            remaining = remaining.saturating_sub(64 + hit.scope.len() + hit.snippet.len());
        }
        rows.retain(|h| !h.snippet.is_empty());
        Ok(rows)
    }
}

/// Quota-diverse selection: a few core invariants and the rest task/path
/// related gotcha/recipe/preference rules. Without a query, rotate the task pool
/// by day so startup snapshots do not always lock onto the same few rows.
fn diversify_context(
    rows: Vec<SearchHit>,
    limit: usize,
    startup: bool,
    relevant: &HashSet<String>,
) -> Vec<SearchHit> {
    // Preserve ranked task and file hits, then diversify only the filler.
    let mut out = Vec::new();
    let core_quota = (limit / 3).max(1).min(2).min(limit);
    let mut core = Vec::new();
    let mut tasks = Vec::new();
    let mut extra_invariants = Vec::new();
    for hit in rows {
        if relevant.contains(&hit.id) {
            out.push(hit);
            if out.len() == limit {
                return out;
            }
        } else if hit.kind == "invariant" {
            if core.len() < core_quota {
                core.push(hit);
            } else {
                extra_invariants.push(hit);
            }
        } else {
            tasks.push(hit);
        }
    }
    // Guarantee the task/path pool even when a vault has far more long-lived
    // invariants than gotchas: the invariant tail must not displace it.
    if startup && !tasks.is_empty() {
        // Daily rotation is deterministic (no state) but breaks the "always
        // same homogeneous rules" lock-in on repeated launches.
        let offset = (now_secs() / 86400) as usize % tasks.len();
        tasks.rotate_left(offset);
    }
    out.extend(core);
    out.extend(tasks);
    out.extend(extra_invariants);
    out.truncate(limit);
    out
}

/// Complete title + complete first sentence / key conclusion, instead of a
/// 160-byte truncation that can cut a Chinese sentence in half.
fn context_snippet(body: &str, title: Option<&str>) -> String {
    let body = body.trim();
    let end = body
        .char_indices()
        .find(|(i, c)| {
            *i > 0 && matches!(c, '\n' | '。' | '！' | '？' | ';' | '；')
                || (*i > 0 && *c == '.' && body[*i + c.len_utf8()..].starts_with(' '))
        })
        .map(|(i, c)| i + c.len_utf8())
        .unwrap_or_else(|| floor_char_boundary(body, MAX_SNIPPET_BYTES));
    let sentence = snippet_of(body, "", end.min(MAX_SNIPPET_BYTES));
    let title = title.map(str::trim).filter(|t| !t.is_empty());
    match title {
        Some(title) if !sentence.starts_with(title) => format!("{} — {sentence}", super::short_memory_title(title)),
        _ => sentence,
    }
}

fn sentence_boundary(text: &str, budget: usize) -> Option<usize> {
    let floor = budget.saturating_sub(80);
    text[..floor_char_boundary(text, budget)]
        .char_indices()
        .filter(|(_, c)| matches!(c, '。' | '！' | '？' | '\n' | ';'))
        .map(|(i, c)| i + c.len_utf8())
        .filter(|end| *end >= floor)
        .last()
}

// Metrics have one-second precision. Retain the relative order of owner
// verification and new reports within that second, including during replay.
fn acknowledge_disputes(conn: &Connection, id: &str) -> Result<()> {
    conn.execute(
        "UPDATE usage_feedback SET resolved=1 WHERE fact_id=?1 AND useful=0 AND resolved=0",
        [id],
    )?;
    Ok(())
}

fn matches_path(raw: &str, path: Option<&str>) -> Result<bool> {
    if raw == "[]" {
        return Ok(true);
    }
    let patterns: Vec<String> = serde_json::from_str(raw)?;
    Ok(patterns.is_empty()
        || path.is_some_and(|p| {
            patterns
                .iter()
                .any(|g| super::retrieval::path_matches(g, p))
        }))
}
