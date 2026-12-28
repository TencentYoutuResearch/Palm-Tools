//! Serialize duplicate detection and creation across all writers in this vault.
//! `propose_with_signal` is the only entry: validation, Tier 0, duplicate
//! detection and tier routing all happen under the vault lock, in that order.
use super::similarity;
use super::*;
use crate::runtime_context::project_identity::read_scopes;
use crate::store::admission::{route, Signal, Tier, Trigger};
use std::collections::HashSet;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ProposalDetails {
    pub verified_by: Vec<String>,
    pub evidence: Vec<String>,
    pub applies_to: Vec<String>,
    pub subsystem: Option<String>,
    pub ttl_days: Option<u32>,
    pub related: Vec<String>,
    pub contradicts: Vec<String>,
}

impl MemoryStore {
    /// Existing callers may omit provenance and expiry.
    #[allow(clippy::too_many_arguments)]
    pub fn propose(
        &mut self,
        author: &str,
        session: Option<&str>,
        scope: Scope,
        body: &str,
        tags: Vec<String>,
        supersedes: Option<String>,
        confidence: Option<f32>,
        rationale: Option<String>,
        force: bool,
        kind: Option<Kind>,
        title: Option<String>,
    ) -> Result<ProposeResult> {
        self.propose_with_details(
            author,
            session,
            scope,
            body,
            tags,
            supersedes,
            confidence,
            rationale,
            force,
            kind,
            title,
            ProposalDetails::default(),
        )
    }

    /// A draft the caller wants the owner to review.
    #[allow(clippy::too_many_arguments)]
    pub fn propose_with_details(
        &mut self,
        author: &str,
        session: Option<&str>,
        scope: Scope,
        body: &str,
        tags: Vec<String>,
        supersedes: Option<String>,
        confidence: Option<f32>,
        rationale: Option<String>,
        force: bool,
        kind: Option<Kind>,
        title: Option<String>,
        details: ProposalDetails,
    ) -> Result<ProposeResult> {
        self.propose_with_signal(
            author,
            session,
            scope,
            body,
            tags,
            supersedes,
            confidence,
            rationale,
            force,
            kind,
            title,
            details,
            Signal::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn propose_with_signal(
        &mut self,
        author: &str,
        session: Option<&str>,
        scope: Scope,
        body: &str,
        tags: Vec<String>,
        supersedes: Option<String>,
        confidence: Option<f32>,
        rationale: Option<String>,
        force: bool,
        kind: Option<Kind>,
        title: Option<String>,
        mut details: ProposalDetails,
        signal: Signal,
    ) -> Result<ProposeResult> {
        signal.validate()?;
        let length = body.chars().count();
        if length > MAX_BODY_LEN {
            return Ok(ProposeResult::BodyTooLong {
                len: length,
                max: MAX_BODY_LEN,
            });
        }
        let scope_str = scope.as_str();
        validate_content(body, confidence.unwrap_or(0.8), &tags)?;
        // A path cited as evidence may describe where a rule was discovered.
        // Only explicitly supplied patterns can restrict its applicability.
        let mut paths_inferred = false;
        if details.applies_to.is_empty() || details.subsystem.is_none() {
            let (patterns, subsystem) = crate::store::derive_path_metadata(body, &details.evidence);
            if details.applies_to.is_empty() {
                paths_inferred = !patterns.is_empty();
                details.applies_to = patterns;
            }
            if details.subsystem.is_none() {
                details.subsystem = subsystem;
            }
        }
        details.validate(signal.workspace.as_deref())?;
        crate::fact::validate_verified_by(&details.verified_by)?;
        if let Some(target) = supersedes.as_deref() {
            anyhow::ensure!(
                !details.related.iter().any(|peer| peer == target)
                    && !details.contradicts.iter().any(|peer| peer == target),
                "related or contradicts cannot reference the supersedes target {target}"
            );
        }
        // Tier 0 comes first: excluded text is never written anywhere.
        if let Some(excluded) = exclusion::exclude(
            body,
            title.as_deref(),
            rationale.as_deref(),
            &details.evidence,
            signal.trigger.automatic(),
        ) {
            self.metrics.append(
                &MetricsEvent::new(EventKind::Excluded)
                    .author(author)
                    .scope(&scope_str)
                    .trigger_source(signal.trigger.as_str())
                    .reason(excluded.reason()),
            );
            return Ok(ProposeResult::Excluded {
                reason: excluded.reason().to_owned(),
            });
        }
        let _lock = self.lock_vault()?;
        for peer in details.related.iter().chain(&details.contradicts) {
            anyhow::ensure!(
                self.replacement_target(peer, &scope_str)?.is_some(),
                "relation target {peer} must be an active fact in the proposal scope"
            );
        }
        self.validate_replacement(supersedes.as_deref(), &scope_str)?;
        // Verified aliases only participate in duplicate checks. Replacements,
        // evidence merges and new drafts stay in the authorized write scope.
        let duplicate_scopes = if signal.duplicate_scopes.is_empty() {
            read_scopes(&self.root, std::slice::from_ref(&scope_str))
        } else {
            signal.duplicate_scopes.clone()
        };
        let normalized = normalize_body(body);
        let restrictions = explicit_paths(&details.applies_to, paths_inferred);
        for candidate_scope in &duplicate_scopes {
            if let Some(found) =
                self.exact_duplicate(candidate_scope, &normalized, &restrictions, None)?
            {
                return if matches!(signal.trigger, Trigger::Review | Trigger::Agent) {
                    Ok(duplicate(found, false))
                } else {
                    self.absorb(&found.id, author, session, &details)
                };
            }
        }
        // Do not expose an unreviewed body to another session. Preserve the first
        // proposal's wording, scope, replacement target, budget owner and rationale.
        let mut pending = self.list_pending()?;
        if duplicate_scopes.len() > 1 {
            pending.sort_by_key(|p| p.meta.scope != scope_str);
        }
        for mut p in pending {
            if !duplicate_scopes.contains(&p.meta.scope)
                || normalize_body(&p.body) != normalized
                || normalized_paths(explicit_paths(&p.meta.applies_to, p.meta.paths_inferred))
                    != restrictions
            {
                continue;
            }
            let id = &p.meta.id;
            if p.meta.scope == scope_str && p.meta.supersedes == supersedes {
                if author != p.meta.author
                    && p.meta.contributors.len() < 16
                    && !p.meta.contributors.iter().any(|s| s == author)
                {
                    p.meta.contributors.push(author.to_owned());
                }
                for item in &details.evidence {
                    if p.meta.evidence.len() < 12 && !p.meta.evidence.contains(item) {
                        p.meta.evidence.push(item.clone());
                    }
                }
                for item in &details.verified_by {
                    if p.meta.verified_by.len() < 16 && !p.meta.verified_by.contains(item) {
                        p.meta.verified_by.push(item.clone());
                    }
                }
                if restrictions.is_empty() {
                    let (patterns, subsystem) = derive_path_metadata(&p.body, &p.meta.evidence);
                    p.meta.paths_inferred = !patterns.is_empty();
                    p.meta.applies_to = normalized_paths(&patterns);
                    p.meta.subsystem = p.meta.subsystem.or(subsystem);
                }
                atomic_write(
                    &tmp_path(&self.root, id),
                    &pending_path(&self.root, id),
                    &pending_to_markdown(&p)?,
                )?;
            }
            return Ok(duplicate(
                DuplicateCandidate {
                    id: id.clone(),
                    similarity: 1.,
                    snippet: String::new(),
                    scope: p.meta.scope,
                    tags: vec![],
                    staged: false,
                },
                true,
            ));
        }
        let search_scope = |scope: &str| {
            self.search_active_unlogged(&SearchOpts {
                query: body,
                scope: Some(scope),
                top_k: DUP_CANDIDATES_K,
                ..Default::default()
            })
        };
        let hits = search_scope(&scope_str)?;
        let mut supersedes = supersedes;
        let mut related = details.related.clone();
        let mut dispute = !details.contradicts.is_empty();
        let mut replaces_approved_core = false;
        let mut top_dup_similarity = None;
        if supersedes.is_none() && !force {
            let near = self.near_duplicates(&duplicate_scopes, body, &normalized, &restrictions)?;
            top_dup_similarity = near.first().map(|candidate| candidate.similarity);
            // Two reviewed notes already disagree on this subject. The new text
            // picks a side, which is the owner's choice to make.
            dispute |= self.disputed(&near)?;
            if let (false, Some(top)) = (dispute, near.first().cloned()) {
                let same_rule = top.similarity >= DUP_THRESHOLD;
                if same_rule && matches!(signal.trigger, Trigger::Review | Trigger::Agent) {
                    // An agent is told and decides; an automatic writer merges.
                    return Ok(ProposeResult::Duplicate(DuplicateInfo {
                        pending: false,
                        existing_id: top.id.clone(),
                        similarity: top.similarity,
                        snippet: top.snippet.clone(),
                        candidates: near,
                    }));
                }
                if signal.trigger == Trigger::Correction {
                    // A correction replaces the rule the user just overruled,
                    // unless the owner approved that rule as a core invariant.
                    if let Some(core) = self.replacement_target(&top.id, &scope_str)? {
                        replaces_approved_core = core;
                        related.retain(|peer| peer != &top.id);
                        supersedes = Some(top.id.clone());
                    }
                } else if same_rule {
                    return self.absorb(&top.id, author, session, &details);
                } else if !related.contains(&top.id) {
                    related.push(top.id.clone());
                }
            }
        }
        if let Some(id) = supersedes.as_deref() {
            replaces_approved_core |= self.replacement_target(id, &scope_str)?.unwrap_or(false);
        }
        let auto_related: Vec<String> = select_auto_related(&hits, &tags)
            .into_iter()
            .filter(|id| {
                supersedes.as_deref() != Some(id.as_str())
                    && !related.contains(id)
                    && !details.contradicts.contains(id)
            })
            .collect();
        related.extend(auto_related);

        let text = format!("{body}\n{}", title.as_deref().unwrap_or_default());
        let tier = route(&scope_str, &signal, &text, dispute, replaces_approved_core);
        let id = ulid::Ulid::new().to_string();
        let now_secs = now_secs();
        let created = format_rfc3339(now_secs);
        let title = normalize_or_derive_title(title, &tags, kind, body);
        let observations = |session: Option<&str>| {
            vec![crate::fact::Observation {
                session: session.unwrap_or(author).to_owned(),
                at: now_secs,
            }]
        };
        let mut meta = FactMeta {
            id: id.clone(),
            author: author.to_string(),
            session: session.map(String::from),
            scope: scope.as_str(),
            created,
            confidence: confidence.unwrap_or(0.8),
            tags,
            title,
            supersedes: supersedes.clone(),
            ttl_days: details.ttl_days,
            deprecated: false,
            host_local: false,
            kind: kind.unwrap_or_else(|| suggest_kind(body)),
            subsystem: details.subsystem,
            applies_to: details.applies_to,
            paths_inferred,
            links: vec![],
            related,
            contradicts: details.contradicts,
            tried: None,
            failed_because: None,
            use_instead: None,
            evidence: details.evidence,
            contributors: vec![],
            last_verified_at: None,
            verified_by: details.verified_by,
            review_mode: match tier {
                Tier::AutoCommit => ReviewMode::AutoCommitted,
                Tier::Staged => ReviewMode::Staged,
                _ => ReviewMode::Reviewed,
            },
            trigger_source: (signal.trigger != Trigger::Review)
                .then(|| signal.trigger.as_str().to_owned()),
            topic_key: signal.topic_key.clone(),
            quote: signal
                .quote
                .clone()
                .filter(|_| signal.trigger.user_sourced()),
            observations: match tier {
                Tier::AutoCommit | Tier::Staged => observations(session),
                _ => vec![],
            },
            staged_at: (tier == Tier::Staged).then(|| format_rfc3339(now_secs)),
            auto_committed_at: (tier == Tier::AutoCommit).then(|| format_rfc3339(now_secs)),
        };

        // Every tier records the same decision fields; only a draft that waits
        // for the owner is a "propose" event, which the rolling quota counts.
        let (confidence, fact_kind) = (meta.confidence, meta.kind.as_str().to_owned());
        let event = |kind: EventKind| {
            let mut event = MetricsEvent::new(kind)
                .author(author)
                .scope(scope.as_str())
                .tier(tier.as_u8())
                .trigger_source(signal.trigger.as_str())
                .confidence(confidence)
                .fact_kind(fact_kind.as_str());
            if let Some(similarity) = top_dup_similarity {
                event = event.top_dup_similarity(similarity);
            }
            if author.starts_with("auto_digest:") {
                event.session_id = session.map(str::to_owned);
            }
            event
        };
        match tier {
            Tier::AutoCommit => {
                let fact = Fact {
                    meta,
                    body: body.to_string(),
                };
                self.validate_approval(&fact)?;
                self.commit_to_facts(&fact)?;
                self.record_accepted_relations(&fact);
                self.metrics
                    .append(&event(EventKind::AutoCommit).fact_id(&id));
                Ok(ProposeResult::AutoCommitted { id })
            }
            Tier::Staged => {
                // One conversation repeating a subject updates its own draft.
                if let Some(key) = signal.topic_key.as_deref() {
                    if let Some(previous) =
                        self.staged_with_topic(session.unwrap_or(author), key)?
                    {
                        meta.id = previous.meta.id.clone();
                        meta.created = previous.meta.created.clone();
                        meta.observations = previous.meta.observations.clone();
                        meta.staged_at = previous.meta.staged_at.clone();
                    }
                }
                let fact = Fact {
                    meta,
                    body: body.to_string(),
                };
                self.validate_approval(&fact)?;
                self.commit_to_facts(&fact)?;
                self.record_accepted_relations(&fact);
                self.metrics
                    .append(&event(EventKind::Stage).fact_id(&fact.meta.id));
                Ok(ProposeResult::Staged { id: fact.meta.id })
            }
            Tier::Excluded | Tier::Review => {
                // One conversation repeating a subject replaces its own draft
                // instead of adding a second item to the owner's queue.
                if let Some(key) = signal.topic_key.as_deref() {
                    if let Some(previous) = self.list_pending()?.into_iter().find(|p| {
                        p.meta.session.as_deref() == session
                            && p.meta.topic_key.as_deref() == Some(key)
                    }) {
                        meta.id = previous.meta.id.clone();
                        meta.author = previous.meta.author.clone();
                        meta.created = previous.meta.created.clone();
                    }
                }
                let pending = PendingFact {
                    meta,
                    body: body.to_string(),
                    rationale,
                };
                let md = pending_to_markdown(&pending)?;
                let tmp = tmp_path(&self.root, &pending.meta.id);
                let final_path = pending_path(&self.root, &pending.meta.id);
                atomic_write(&tmp, &final_path, &md)?;

                // metrics:propose 成功才记 — 路径上面的 dup / too-long 早返回了
                self.metrics
                    .append(&event(EventKind::Propose).fact_id(&pending.meta.id));
                if !pending.meta.related.is_empty() {
                    self.metrics.append(
                        &MetricsEvent::new(EventKind::RelationSuggested)
                            .author(author)
                            .scope(scope.as_str())
                            .fact_id(&pending.meta.id)
                            .reason(format!("{} related candidates", pending.meta.related.len())),
                    );
                }
                Ok(ProposeResult::Accepted {
                    id: pending.meta.id,
                })
            }
        }
    }

    /// Fold a repeated rule into the note that already states it. A staged note
    /// seen again from another conversation has earned its place in `facts/`.
    fn absorb(
        &mut self,
        id: &str,
        author: &str,
        session: Option<&str>,
        details: &ProposalDetails,
    ) -> Result<ProposeResult> {
        let mut fact = self.read(id)?;
        let staged = fact.meta.review_mode == ReviewMode::Staged;
        if let Some(session) = session.filter(|s| !s.is_empty()) {
            if !fact.meta.observations.iter().any(|o| o.session == session) {
                fact.meta.observations.push(crate::fact::Observation {
                    session: session.to_owned(),
                    at: now_secs(),
                });
            }
        }
        if author != fact.meta.author
            && fact.meta.contributors.len() < 16
            && !fact.meta.contributors.iter().any(|s| s == author)
        {
            fact.meta.contributors.push(author.to_owned());
        }
        for item in &details.evidence {
            if fact.meta.evidence.len() < 12 && !fact.meta.evidence.contains(item) {
                fact.meta.evidence.push(item.clone());
            }
        }
        for item in &details.verified_by {
            if fact.meta.verified_by.len() < 16 && !fact.meta.verified_by.contains(item) {
                fact.meta.verified_by.push(item.clone());
            }
        }
        let conversations = fact
            .meta
            .observations
            .iter()
            .map(|o| o.session.as_str())
            .collect::<HashSet<_>>()
            .len();
        self.metrics.append(
            &MetricsEvent::new(EventKind::Merge)
                .author(author)
                .scope(&fact.meta.scope)
                .fact_id(id),
        );
        if staged && conversations >= 2 {
            self.promote_locked(&mut fact, "second sighting")?;
            return Ok(ProposeResult::Promoted { id: id.to_owned() });
        }
        self.commit_to_facts(&fact)?;
        Ok(ProposeResult::Merged { id: id.to_owned() })
    }

    /// Notes in the visible scopes that state a similar rule, most similar first.
    fn near_duplicates(
        &self,
        scopes: &[String],
        body: &str,
        normalized: &str,
        restrictions: &[String],
    ) -> Result<Vec<DuplicateCandidate>> {
        let mut seen = HashSet::new();
        let mut candidates = Vec::new();
        for scope in scopes {
            let query = format!("{body} {}", similarity::concept_words(body).join(" "));
            let hits = self.search_active_unlogged(&SearchOpts {
                query: &query,
                scope: Some(scope),
                top_k: DUP_CANDIDATES_K,
                include_staged: true,
                ..Default::default()
            })?;
            for hit in hits {
                if !seen.insert(hit.id.clone()) {
                    continue;
                }
                let (existing, paths, staged): (String, String, bool) = self.conn.query_row(
                    "SELECT body, CASE WHEN paths_inferred THEN '[]' ELSE applies_to END,
                            review_mode = 'staged'
                     FROM facts WHERE id=?1",
                    [&hit.id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                if !same_paths(&paths, restrictions)? {
                    continue;
                }
                let similarity =
                    similarity::similarity(normalized, &normalize_body(&existing)).hybrid;
                if similarity >= GRAY_THRESHOLD {
                    candidates.push(DuplicateCandidate {
                        id: hit.id.clone(),
                        similarity,
                        snippet: hit.snippet.clone(),
                        scope: hit.scope.clone(),
                        tags: hit.tags.clone(),
                        staged,
                    });
                }
            }
        }
        candidates.sort_by(|a, b| {
            b.similarity
                .total_cmp(&a.similarity)
                .then_with(|| a.staged.cmp(&b.staged))
                .then_with(|| a.id.cmp(&b.id))
        });
        candidates.truncate(DUP_CANDIDATES_K);
        Ok(candidates)
    }

    /// Whether the closest candidates already contradict each other.
    fn disputed(&self, candidates: &[DuplicateCandidate]) -> Result<bool> {
        for pair in candidates
            .iter()
            .take(3)
            .zip(candidates.iter().skip(1).take(3))
        {
            let linked: bool = self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM links WHERE kind = 'contradicts'
                    AND ((src_id = ?1 AND dst_id = ?2) OR (src_id = ?2 AND dst_id = ?1)))",
                params![pair.0.id, pair.1.id],
                |row| row.get(0),
            )?;
            if linked {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether `id` may be replaced by a note in `scope`, and whether the
    /// owner approved it as a core rule.
    fn replacement_target(&self, id: &str, scope: &str) -> Result<Option<bool>> {
        let Ok(fact) = self.read(id) else {
            return Ok(None);
        };
        if fact.meta.scope != scope || fact.meta.deprecated {
            return Ok(None);
        }
        Ok(Some(
            fact.meta.review_mode == ReviewMode::Reviewed
                && matches!(fact.meta.kind, Kind::Invariant | Kind::Preference),
        ))
    }

    fn staged_with_topic(&self, session: &str, key: &str) -> Result<Option<Fact>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id FROM facts WHERE review_mode = 'staged' AND deprecated = 0 AND session = ?1
                AND json_extract(topic_key, '$') = ?2 ORDER BY staged_ts DESC LIMIT 1",
        )?;
        let id: Option<String> = stmt.query_row(params![session, key], |row| row.get(0)).ok();
        id.map(|id| self.read(&id)).transpose()
    }

    fn validate_replacement(&self, target: Option<&str>, scope: &str) -> Result<()> {
        if let Some(id) = target {
            persistence::check_id(id)?;
            // A new version may replace a draft that is still waiting.
            if let Ok(draft) = self.read_pending(id) {
                anyhow::ensure!(
                    draft.meta.scope == scope,
                    "replacement requires a proposal in the same scope"
                );
                return Ok(());
            }
            let old = self.read(id).context("replacement target unavailable")?;
            anyhow::ensure!(
                old.meta.id == id && old.meta.scope == scope && !old.meta.deprecated,
                "replacement requires an active fact in the same scope"
            );
        }
        Ok(())
    }

    pub(super) fn validate_approval(&self, f: &Fact) -> Result<()> {
        let m = &f.meta;
        validate_content(&f.body, m.confidence, &m.tags)?;
        self.validate_replacement(m.supersedes.as_deref(), &m.scope)?;
        let normalized = normalize_body(&f.body);
        let restrictions = normalized_paths(explicit_paths(&m.applies_to, m.paths_inferred));
        for scope in read_scopes(&self.root, std::slice::from_ref(&m.scope)) {
            if let Some(found) =
                self.exact_duplicate(&scope, &normalized, &restrictions, Some(&m.id))?
            {
                anyhow::bail!(
                    "Already approved as {}. Reject or edit this proposal.",
                    found.id
                );
            }
        }
        for id in m.related.iter().chain(&m.contradicts) {
            anyhow::ensure!(
                id != &m.id
                    && m.supersedes.as_deref() != Some(id.as_str())
                    && !(m.related.contains(id) && m.contradicts.contains(id)),
                "invalid or conflicting memory relation"
            );
            self.read(id).context("missing relation target")?;
        }
        Ok(())
    }

    fn exact_duplicate(
        &self,
        scope: &str,
        normalized: &str,
        paths: &[String],
        except: Option<&str>,
    ) -> Result<Option<DuplicateCandidate>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id,body,CASE WHEN paths_inferred THEN '[]' ELSE applies_to END
             FROM facts WHERE scope=?1 AND deprecated=0",
        )?;
        let mut rows = stmt.query([scope])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let body: String = row.get(1)?;
            if except != Some(id.as_str())
                && normalize_body(&body) == normalized
                && same_paths(row.get_ref(2)?.as_str()?, paths)?
            {
                let snippet = if self.fact_health(&id)?.expired {
                    String::new()
                } else {
                    snippet_of(&body, "", MEMORY_SNIPPET_BYTES)
                };
                return Ok(Some(DuplicateCandidate {
                    id,
                    similarity: 1.,
                    snippet,
                    scope: scope.to_owned(),
                    tags: vec![],
                    staged: false,
                }));
            }
        }
        Ok(None)
    }
}

fn explicit_paths(paths: &[String], inferred: bool) -> &[String] {
    if inferred {
        &[]
    } else {
        paths
    }
}

// A rule may legitimately repeat in different parts of a project. Compare the
// set of globs, including legacy notes saved with backslashes or in another order.
// An empty set means unrestricted, distinct from every explicit path restriction.
fn normalized_paths(paths: &[String]) -> Vec<String> {
    let mut patterns: Vec<_> = paths.iter().map(|p| p.trim().replace('\\', "/")).collect();
    patterns.sort_unstable();
    patterns.dedup();
    patterns
}

fn same_paths(raw: &str, normalized: &[String]) -> Result<bool> {
    if raw == "[]" {
        return Ok(normalized.is_empty());
    }
    Ok(normalized_paths(&serde_json::from_str::<Vec<String>>(raw)?) == normalized)
}

fn duplicate(item: DuplicateCandidate, pending: bool) -> ProposeResult {
    ProposeResult::Duplicate(DuplicateInfo {
        pending,
        existing_id: item.id.clone(),
        similarity: item.similarity,
        snippet: item.snippet.clone(),
        candidates: vec![item],
    })
}

fn validate_content(body: &str, confidence: f32, tags: &[String]) -> Result<()> {
    anyhow::ensure!(
        !body.trim().is_empty() && body.chars().count() <= MAX_BODY_LEN,
        "invalid memory length"
    );
    anyhow::ensure!((0.0..=1.0).contains(&confidence), "confidence outside 0..1");
    anyhow::ensure!(
        tags.len() <= 50 && tags.iter().all(|t| t.len() <= 256),
        "invalid memory tags"
    );
    Ok(())
}

/// Whether a value starts like an absolute path on this or any platform.
fn absolute_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with(['/', '\\', '~'])
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
        || path.starts_with("\\\\")
}

/// Keep paths relative to the workspace. A path inside the workspace the
/// proposal was made from is rewritten; any other absolute path is refused,
/// because it would only make sense on the machine that wrote it.
fn relative_to_workspace(path: &str, workspace: Option<&Path>) -> Result<String> {
    if !absolute_prefix(path) {
        return Ok(path.to_owned());
    }
    let unified = path.replace('\\', "/");
    let root = workspace
        .filter(|root| !root.as_os_str().is_empty())
        .map(|root| {
            root.to_string_lossy()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_owned()
        });
    let Some(root) = root.filter(|root| !root.is_empty()) else {
        anyhow::bail!("absolute paths are not allowed; use a path relative to the workspace");
    };
    // Only a drive letter is case-insensitive; POSIX paths keep their case.
    let same_root = |prefix: &str| {
        if root.ends_with(':') || root.get(..2).is_some_and(|drive| drive.ends_with(':')) {
            prefix.eq_ignore_ascii_case(&root)
        } else {
            prefix == root
        }
    };
    let inside =
        unified.get(..root.len()).is_some_and(same_root) && unified[root.len()..].starts_with('/');
    let rest = unified[root.len()..].trim_start_matches('/');
    anyhow::ensure!(
        inside && !rest.is_empty(),
        "absolute paths are not allowed; use a path relative to the workspace"
    );
    Ok(rest.to_owned())
}

impl ProposalDetails {
    fn validate(&mut self, workspace: Option<&Path>) -> Result<()> {
        anyhow::ensure!(
            self.evidence.len() <= 12
                && self.applies_to.len() <= 16
                && self.subsystem.as_ref().is_none_or(|s| s.len() <= 128),
            "too many memory references"
        );
        anyhow::ensure!(
            self.related.len() <= 16 && self.contradicts.len() <= 16,
            "too many memory relations"
        );
        for peers in [&mut self.related, &mut self.contradicts] {
            for peer in peers.iter() {
                persistence::check_id(peer)?;
            }
            peers.sort();
            peers.dedup();
        }
        anyhow::ensure!(
            self.related.iter().all(|peer| !self.contradicts.contains(peer)),
            "a fact cannot be both related and contradicting"
        );
        anyhow::ensure!(self.ttl_days != Some(0), "ttl_days must be positive");
        for item in self.evidence.iter_mut().chain(&mut self.applies_to) {
            *item = item.trim().to_owned();
            anyhow::ensure!(
                !item.is_empty() && item.len() <= 512 && !item.chars().any(char::is_control),
                "invalid evidence or path"
            );
            let value = std::mem::take(item);
            *item = relative_to_workspace(&value, workspace)?;
        }
        self.applies_to = normalized_paths(&self.applies_to);
        for pattern in &self.applies_to {
            anyhow::ensure!(
                !pattern
                    .split('/')
                    .any(|part| matches!(part, "" | "." | "..")),
                "invalid applies_to glob"
            );
            super::retrieval::checked_glob(pattern).context("invalid applies_to glob")?;
        }
        Ok(())
    }
}

fn suggest_kind(body: &str) -> Kind {
    let lower = body.to_lowercase();
    for (tokens, kind) in [
        (
            &["试过", "行不通", "failed because", "dead end"][..],
            Kind::DeadEnd,
        ),
        (
            &["必须", "严禁", "不得", "must ", "never "][..],
            Kind::Invariant,
        ),
        (
            &["我喜欢", "偏好", "我希望", "i prefer "][..],
            Kind::Preference,
        ),
        (&["步骤", "依次", "how to "][..], Kind::Recipe),
    ] {
        if tokens.iter().any(|t| lower.contains(t)) {
            return kind;
        }
    }
    Kind::Gotcha
}
