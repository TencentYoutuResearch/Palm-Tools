//! Owner-only fact browser. The ranked page and its induced graph share a
//! SQLite read snapshot, including when a second process reviews a proposal.
use super::*;
use std::collections::HashMap;

#[derive(Debug, Serialize)]
pub struct FactPage {
    pub facts: Vec<OwnerFact>,
    pub edges: Vec<FactEdge>,
    pub scopes: Vec<String>,
    /// Same vault-wide count as the pending queue. Use truncated for this page.
    pub total: i64,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct OwnerFact {
    #[serde(flatten)]
    pub hit: SearchHit,
    pub health: FactHealth,
    pub body: String,
    pub evidence: Vec<String>,
    pub contributors: Vec<String>,
    pub applies_to: Vec<String>,
    pub ttl_days: Option<u32>,
}

#[derive(Debug, Serialize, Eq, PartialEq)]
pub struct FactEdge {
    pub source: String,
    pub target: String,
    pub kind: String,
}

impl MemoryStore {
    /// Includes expired facts so the owner can renew them. Session access must
    /// continue to go through the scoped context APIs, never this browser.
    pub fn browse_facts(
        &self,
        query: Option<&str>,
        scope: Option<&str>,
        limit: usize,
    ) -> Result<FactPage> {
        let limit = limit.clamp(1, 1000);
        let query = query.map(str::trim).filter(|q| !q.is_empty());
        let snapshot = self.conn.unchecked_transaction()?;
        let mut hits = if let Some(query) = query {
            self.ranked_hits(
                &SearchOpts {
                    query,
                    scope,
                    top_k: limit + 1,
                    exclude_pa_mirrors: true,
                    ..Default::default()
                },
                false,
            )?
        } else {
            self.recent(scope, u64::MAX, false, true, limit + 1)?
        };
        let truncated = hits.len() > limit;
        hits.truncate(limit);
        // One binding even on hosts whose SQLite variable limit is 999.
        let ids = serde_json::to_string(&hits.iter().map(|h| &h.id).collect::<Vec<_>>())?;
        let edges = self.visible_edges(&ids)?;
        let mut facts = self.owner_details(hits, &ids)?;
        let scopes = self.browse_scopes()?;
        let total = self.browse_total()?;
        snapshot.commit()?;
        if query.is_some() {
            add_search_summaries(&mut facts, &edges);
            self.record_search(scope, facts.len());
        }
        Ok(FactPage {
            facts,
            edges,
            scopes,
            total,
            truncated,
        })
    }

    /// The owner's page never counts the hidden PA profile mirrors. Older
    /// vaults keep those rows read-only; they can still be reached by ID.
    fn browse_scopes(&self) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare_cached(&format!(
            "SELECT DISTINCT scope FROM facts f WHERE deprecated = 0
             AND review_mode <> 'staged' {PA_MIRROR_EXCLUSION} ORDER BY scope"
        ))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    fn browse_total(&self) -> Result<i64> {
        Ok(self.conn.query_row(
            &format!("SELECT COUNT(*) FROM facts f WHERE 1 = 1 {PA_MIRROR_EXCLUSION}"),
            [],
            |row| row.get(0),
        )?)
    }

    fn owner_details(&self, hits: Vec<SearchHit>, ids: &str) -> Result<Vec<OwnerFact>> {
        // Aggregate only matching feedback first, so long fact bodies never
        // get duplicated per session. json_each.key preserves search order.
        let mut stmt = self.conn.prepare_cached(
            "WITH feedback AS (
                SELECT fact_id,
                       COUNT(*) FILTER (WHERE useful=1) AS useful_count,
                       COUNT(*) FILTER (WHERE useful=0) AS invalid_count,
                       MAX(ts) FILTER (WHERE useful=1) AS last_use,
                       MAX(ts) FILTER (WHERE useful=0 AND resolved=0) AS last_dispute
                  FROM usage_feedback
                 WHERE fact_id IN (SELECT value FROM json_each(?1))
                 GROUP BY fact_id
             )
             SELECT f.id, f.kind, f.created_ts, f.last_verified_ts, f.ttl_days,
                    coalesce(u.useful_count, 0), coalesce(u.invalid_count, 0),
                    u.last_use, u.last_dispute, f.review_mode,
                    f.body, f.evidence, f.contributors, f.applies_to
             FROM json_each(?1) page
             JOIN facts f ON f.id=page.value
             LEFT JOIN feedback u ON u.fact_id=f.id
             ORDER BY page.key",
        )?;
        let now = now_secs();
        let mut rows = stmt.query([ids])?;
        let mut facts = Vec::with_capacity(hits.len());
        for hit in hits {
            let row = rows.next()?.context("fact missing from owner snapshot")?;
            anyhow::ensure!(
                row.get_ref(0)?.as_str()? == hit.id,
                "inconsistent fact order"
            );
            facts.push(OwnerFact {
                hit,
                health: FactHealth::from_row(row, now)?,
                ttl_days: row.get(4)?,
                body: row.get(10)?,
                evidence: serde_json::from_str(row.get_ref(11)?.as_str()?)?,
                contributors: serde_json::from_str(row.get_ref(12)?.as_str()?)?,
                applies_to: serde_json::from_str(row.get_ref(13)?.as_str()?)?,
            });
        }
        Ok(facts)
    }

    fn visible_edges(&self, ids: &str) -> Result<Vec<FactEdge>> {
        // The IDs already exclude deprecated and pending notes. Check BOTH
        // endpoints, including for supersedes (whose predecessor often retired).
        // SQLite's unary + on dst_id keeps the primary-key lookup on src_id
        // only. Otherwise it probes every possible pair in a sparse graph.
        let mut stmt = self.conn.prepare_cached(
            "WITH visible(id) AS (SELECT value FROM json_each(?1))
             SELECT DISTINCT
                CASE WHEN kind='supersedes' THEN src_id ELSE min(src_id, dst_id) END AS source,
                CASE WHEN kind='supersedes' THEN dst_id ELSE max(src_id, dst_id) END AS target,
                kind
             FROM links
             WHERE src_id IN visible AND +dst_id IN visible AND src_id <> dst_id
               AND kind IN ('related','contradicts','supersedes')
             ORDER BY CASE kind WHEN 'contradicts' THEN 0 WHEN 'supersedes' THEN 1 ELSE 2 END,
                      source DESC, target DESC",
        )?;
        let rows = stmt.query_map([ids], |r| {
            Ok(FactEdge {
                source: r.get(0)?,
                target: r.get(1)?,
                kind: r.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

// Keep the pre-existing small per-hit summaries for searches. Never use their
// two-neighbor limit to build the graph or include out-of-page peers.
fn add_search_summaries(facts: &mut [OwnerFact], edges: &[FactEdge]) {
    let index: HashMap<_, _> = facts
        .iter()
        .enumerate()
        .map(|(i, fact)| (fact.hit.id.clone(), i))
        .collect();
    for edge in edges {
        let a = index[&edge.source];
        let b = index[&edge.target];
        for (i, j, direction) in [(a, b, "outgoing"), (b, a, "incoming")] {
            if facts[i].hit.relations.len() >= 2 {
                continue;
            }
            let peer = &facts[j];
            let summary = RelationSummary {
                id: peer.hit.id.clone(),
                kind: edge.kind.clone(),
                direction: if edge.kind == LINK_SUPERSEDES {
                    direction
                } else {
                    "symmetric"
                }
                .into(),
                title: peer.hit.title.clone(),
                snippet: peer.body.chars().take(160).collect(),
            };
            facts[i].hit.relations.push(summary);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed(store: &mut MemoryStore, body: &str) -> String {
        store
            .write_for_test("owner", None, Scope::Shared, body, vec![], None)
            .unwrap()
    }

    fn seed_mirror(
        store: &mut MemoryStore,
        body: &str,
        subsystem: Option<&str>,
    ) -> String {
        store
            .write_for_test_full(
                "pa-profile",
                None,
                Scope::Shared,
                body,
                vec![],
                None,
                Kind::Preference,
                subsystem.map(str::to_owned),
                vec![],
                vec![],
            )
            .unwrap()
    }

    #[test]
    fn owner_page_hides_legacy_pa_profile_mirrors() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut store = MemoryStore::open(dir.path())?;
        let visible = seed(&mut store, "Reply in a concise tone");
        let mirror = seed_mirror(&mut store, "Use a pale blue background", Some("pa_taste:ui_visual"));
        seed_mirror(&mut store, "{\"id\":\"dod\",\"rule\":\"verify\"}", Some("pa_dod"));
        seed_mirror(&mut store, "Legacy mirror without a subsystem", None);
        for query in [None, Some("background")] {
            let page = store.browse_facts(query, None, 100)?;
            assert_eq!(page.facts.len(), if query.is_some() { 0 } else { 1 });
            assert_eq!(page.total, 1);
            assert_eq!(page.scopes, vec!["shared".to_owned()]);
            assert!(page.edges.is_empty());
            if query.is_none() {
                assert_eq!(page.facts[0].hit.id, visible);
            }
        }
        let scopes = ["shared".to_owned()];
        assert!(store.scoped_hits(&scopes, "background", None, 10)?.is_empty());
        assert_eq!(store.agent_recent(&scopes, 24, 10)?.len(), 1);
        assert_eq!(store.list_recent(None, 24)?.len(), 1);
        assert_eq!(store.memory_context(&scopes, None, None, 8)?.len(), 1);
        assert_eq!(store.read(&mirror)?.body, "Use a pale blue background");
        // The row is still readable by ID; nothing in the vault was rewritten.
        assert!(!store.read(&visible)?.body.is_empty());
        assert_eq!(store.count()?, 4);
        Ok(())
    }

    #[test]
    fn graph_uses_all_visible_links_and_deduplicates_symmetric_edges() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut store = MemoryStore::open(dir.path())?;
        let center = seed(&mut store, "Orchard overview");
        let peers = [
            "Orchard pruning",
            "Orchard grafting",
            "Orchard planting",
            "Orchard care",
        ]
        .map(|body| seed(&mut store, body));
        let excluded = seed(&mut store, "Vegetable garden");
        let retired = seed(&mut store, "Orchard retired");
        let private = seed(&mut store, "Orchard project");
        store.update_scope(&private, Scope::Project("fruit".into()))?;
        store.deprecate(&retired, "no longer valid")?;
        let ProposeResult::Accepted { id: pending } = store.propose(
            "owner",
            None,
            Scope::Shared,
            "Orchard draft",
            vec![],
            None,
            None,
            None,
            true,
            None,
            None,
        )?
        else {
            panic!("expected pending draft")
        };
        // Simulate imported Obsidian links, including reciprocal and dangling records.
        let mut fact = store.read(&center)?;
        fact.meta.related = peers[..3].to_vec();
        fact.meta.related.extend([
            center.clone(),
            pending,
            retired,
            private,
            excluded,
            "missing".into(),
        ]);
        fact.meta.contradicts = vec![peers[3].clone()];
        store.commit_to_facts(&fact)?;
        for (i, id) in peers.iter().enumerate() {
            let mut peer = store.read(id)?;
            if i == 3 {
                peer.meta.contradicts = vec![center.clone()];
            } else {
                peer.meta.related = vec![center.clone()];
            }
            store.commit_to_facts(&peer)?;
        }
        store.reconcile()?;
        let page = store.browse_facts(Some("orchard"), Some("shared"), 5)?;
        assert_eq!(page.facts.len(), 5);
        assert!(!page.truncated);
        assert_eq!(page.edges.len(), 4);
        for (i, id) in peers.iter().enumerate() {
            assert!(page.edges.contains(&FactEdge {
                source: (&center).min(id).clone(),
                target: (&center).max(id).clone(),
                kind: if i == 3 {
                    LINK_CONTRADICTS
                } else {
                    LINK_RELATED
                }
                .into(),
            }));
        }
        let hit = &page.facts.iter().find(|f| f.hit.id == center).unwrap().hit;
        assert_eq!(hit.relations.len(), 2);
        assert!(hit.relations.iter().all(|r| peers.contains(&r.id)));
        let all = store.browse_facts(None, None, 100)?;
        assert_eq!(all.facts.len(), 7);
        assert_eq!(all.edges.len(), 6);
        let only_one = store.browse_facts(None, None, 1)?;
        assert!(only_one.truncated);
        assert!(only_one.edges.is_empty());
        Ok(())
    }

    #[test]
    fn owner_page_backfills_legacy_details_and_matches_individual_health() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut store = MemoryStore::open(dir.path())?;
        let id = seed(&mut store, "Check the release guide");
        let mut fact = store.read(&id)?;
        fact.meta.applies_to = vec!["docs/**".into()];
        fact.meta.evidence = vec!["docs/guide.md".into()];
        fact.meta.contributors = vec!["author".into()];
        fact.meta.ttl_days = Some(7);
        store.commit_to_facts(&fact)?;
        store.record_feedback(&["shared".into()], &id, "first", true)?;
        store.record_feedback(&["shared".into()], &id, "second", false)?;
        store.conn.execute_batch(
            "ALTER TABLE facts DROP COLUMN evidence;
                                  ALTER TABLE facts DROP COLUMN contributors;",
        )?;
        drop(store);
        let store = MemoryStore::open(dir.path())?;
        // A page read must not open individual Markdown files.
        std::fs::rename(facts_dir(dir.path()), dir.path().join("offline"))?;
        let page = store.browse_facts(None, None, 100)?;
        let row = &page.facts[0];
        assert_eq!(row.evidence, fact.meta.evidence);
        assert_eq!(row.contributors, fact.meta.contributors);
        assert_eq!(row.applies_to, fact.meta.applies_to);
        assert_eq!(row.ttl_days, Some(7));
        assert_eq!(row.health.useful_count, 1);
        assert_eq!(row.health.invalid_count, 1);
        assert!(row.health.needs_review);
        assert_eq!(
            serde_json::to_value(&row.health)?,
            serde_json::to_value(store.fact_health(&id)?)?
        );
        Ok(())
    }

    #[test]
    fn graph_limit_and_directed_edges_preserve_the_agent_recent_cap() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = MemoryStore::open(dir.path())?;
        // Seed a large synthetic index, including a legacy supersedes edge
        // between two still-visible rows. Approval normally retires the target.
        store.conn.execute_batch(
            "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1001)
             INSERT INTO facts(id, author, scope, created, created_ts, confidence, tags, body)
             SELECT printf('%04d', n), 'owner', 'shared', '2026-01-01T00:00:00Z', 1767225600,
                    0.8, '[]', 'orchard tree' FROM seq;
             INSERT INTO facts_fts(id, body, tags, title, applies_to)
             SELECT id, body, '', '', '' FROM facts;
             INSERT INTO links VALUES ('1001','1000','supersedes'), ('1001','0001','related');",
        )?;
        assert_eq!(store.list_recent(None, u64::MAX)?.len(), 100);
        for query in [None, Some("orchard")] {
            let page = store.browse_facts(query, None, usize::MAX)?;
            assert_eq!(page.facts.len(), 1000);
            assert!(page.truncated);
            assert_eq!(
                page.edges,
                vec![FactEdge {
                    source: "1001".into(),
                    target: "1000".into(),
                    kind: LINK_SUPERSEDES.into(),
                }]
            );
        }
        Ok(())
    }
}
