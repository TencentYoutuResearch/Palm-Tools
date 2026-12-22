//! Serialize duplicate detection and creation across all writers in this vault.
use super::*;
use crate::runtime_context::project_identity::read_scopes;
use std::collections::HashSet;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ProposalDetails {
    pub verified_by: Vec<String>,
    pub evidence: Vec<String>,
    pub applies_to: Vec<String>,
    pub subsystem: Option<String>,
    pub ttl_days: Option<u32>,
}

impl MemoryStore {
    /// Existing callers may omit provenance and expiry.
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
        mut details: ProposalDetails,
    ) -> Result<ProposeResult> {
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
        details.validate()?;
        crate::fact::validate_verified_by(&details.verified_by)?;
        let _lock = self.lock_vault()?;
        self.validate_replacement(supersedes.as_deref(), &scope_str)?;
        // Verified aliases only participate in duplicate checks. Replacements,
        // evidence merges and new drafts stay in the authorized write scope.
        let duplicate_scopes = read_scopes(&self.root, std::slice::from_ref(&scope_str));
        let normalized = normalize_body(body);
        let restrictions = explicit_paths(&details.applies_to, paths_inferred);
        for candidate_scope in &duplicate_scopes {
            if let Some(found) =
                self.exact_duplicate(candidate_scope, &normalized, restrictions, None)?
            {
                return Ok(duplicate(found, false));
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
        if supersedes.is_none() && !force {
            let mut candidates = Vec::new();
            let mut alias_hits = Vec::new();
            for alias in duplicate_scopes.iter().filter(|scope| **scope != scope_str) {
                alias_hits.extend(search_scope(alias)?);
            }
            for hit in hits.iter().chain(&alias_hits) {
                let (existing, paths): (String, String) = self.conn.query_row(
                    "SELECT body, CASE WHEN paths_inferred THEN '[]' ELSE applies_to END
                     FROM facts WHERE id=?1",
                    [&hit.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                if !same_paths(&paths, restrictions)? {
                    continue;
                }
                let similarity = text_overlap(&normalized, &normalize_body(&existing));
                if similarity >= DUP_THRESHOLD {
                    candidates.push(DuplicateCandidate {
                        id: hit.id.clone(),
                        similarity,
                        snippet: hit.snippet.clone(),
                        scope: hit.scope.clone(),
                        tags: hit.tags.clone(),
                    });
                }
            }
            candidates.sort_by(|a, b| b.similarity.total_cmp(&a.similarity));
            candidates.truncate(DUP_CANDIDATES_K);
            if let Some(top) = candidates.first() {
                return Ok(ProposeResult::Duplicate(DuplicateInfo {
                    pending: false,
                    existing_id: top.id.clone(),
                    similarity: top.similarity,
                    snippet: top.snippet.clone(),
                    candidates,
                }));
            }
        }
        let auto_related: Vec<String> = select_auto_related(&hits, &tags)
            .into_iter()
            .filter(|id| supersedes.as_deref() != Some(id.as_str()))
            .collect();

        let id = ulid::Ulid::new().to_string();
        let now_secs = now_secs();
        let created = format_rfc3339(now_secs);
        let title = normalize_or_derive_title(title, &tags, kind, body);
        let meta = FactMeta {
            id: id.clone(),
            author: author.to_string(),
            session: session.map(String::from),
            scope: scope.as_str(),
            created,
            confidence: confidence.unwrap_or(0.8),
            tags,
            title,
            supersedes,
            ttl_days: details.ttl_days,
            deprecated: false,
            host_local: false,
            kind: kind.unwrap_or_else(|| suggest_kind(body)),
            subsystem: details.subsystem,
            applies_to: details.applies_to,
            paths_inferred,
            links: vec![],
            related: auto_related,
            contradicts: vec![],
            tried: None,
            failed_because: None,
            use_instead: None,
            evidence: details.evidence,
            contributors: vec![],
            last_verified_at: None,
            verified_by: details.verified_by,
        };
        let pending = PendingFact {
            meta,
            body: body.to_string(),
            rationale,
        };

        let md = pending_to_markdown(&pending)?;
        let tmp = tmp_path(&self.root, &id);
        let final_path = pending_path(&self.root, &id);
        atomic_write(&tmp, &final_path, &md)?;

        // metrics:propose 成功才记 — 路径上面的 dup / too-long 早返回了
        let mut event = MetricsEvent::new(EventKind::Propose)
                .author(author)
                .scope(scope.as_str())
                .fact_id(&id);
        if author.starts_with("auto_digest:") {
            event.session_id = session.map(str::to_owned);
        }
        self.metrics.append(&event);
        if !pending.meta.related.is_empty() {
            self.metrics.append(
                &MetricsEvent::new(EventKind::RelationSuggested)
                    .author(author)
                    .scope(scope.as_str())
                    .fact_id(&id)
                    .reason(format!("{} related candidates", pending.meta.related.len())),
            );
        }

        Ok(ProposeResult::Accepted { id })
    }

    fn validate_replacement(&self, target: Option<&str>, scope: &str) -> Result<()> {
        if let Some(id) = target {
            persistence::check_id(id)?;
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
                id != &m.id && !(m.related.contains(id) && m.contradicts.contains(id)),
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

impl ProposalDetails {
    fn validate(&mut self) -> Result<()> {
        anyhow::ensure!(
            self.evidence.len() <= 12
                && self.applies_to.len() <= 16
                && self.subsystem.as_ref().is_none_or(|s| s.len() <= 128),
            "too many memory references"
        );
        anyhow::ensure!(self.ttl_days != Some(0), "ttl_days must be positive");
        for item in self.evidence.iter_mut().chain(&mut self.applies_to) {
            *item = item.trim().to_owned();
            anyhow::ensure!(
                !item.is_empty() && item.len() <= 512 && !item.chars().any(char::is_control),
                "invalid evidence or path"
            );
        }
        self.applies_to = normalized_paths(&self.applies_to);
        for pattern in &self.applies_to {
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

/// Sørensen–Dice on distinct bigrams. Ranking bonuses must not turn a popular
/// but unrelated rule into a duplicate. Short rules require exact matches.
fn text_overlap(a: &str, b: &str) -> f32 {
    fn pairs(s: &str) -> HashSet<(char, char)> {
        s.chars().zip(s.chars().skip(1)).collect()
    }
    let x = pairs(a);
    let y = pairs(b);
    if x.len().min(y.len()) < 8 {
        return 0.;
    }
    2. * x.intersection(&y).count() as f32 / (x.len() + y.len()) as f32
}
