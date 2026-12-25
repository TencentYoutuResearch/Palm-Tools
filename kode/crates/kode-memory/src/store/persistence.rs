//! One cross-process writer per vault. Markdown is the durable record, so a
//! crash between rename and SQLite commit is repaired on the next reconciliation.
//! No git network operation may hold the vault lock.
use super::*;
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};

/// Always lock a stable sidecar inode, never the file about to be replaced.
pub(crate) fn exclusive_lock(path: &Path) -> Result<File> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .with_context(|| format!("open {}", path.display()))?;
    fs2::FileExt::lock_exclusive(&lock)?;
    Ok(lock)
}

pub(super) fn check_id(id: &str) -> Result<()> {
    anyhow::ensure!(
        !id.is_empty() && id != "." && id != ".." && !id.contains(['/', '\\', ':', '\0']),
        "invalid memory id"
    );
    Ok(())
}

pub(super) fn mark_deprecated(fact: &mut Fact, reason: &str) {
    if !fact.meta.deprecated {
        fact.meta.deprecated = true;
        fact.body
            .push_str(&format!("\n\n<!-- deprecated: {reason} -->"));
    }
}

/// A failed YAML parse must not look like deletion. In particular, Git's
/// union merge can succeed while producing duplicate frontmatter fields.
/// Recognize a new or renamed fact even before a local index exists.
fn looks_like_fact(path: &Path, text: &str) -> bool {
    let prefix = path
        .file_stem()
        .and_then(|name| name.to_str())
        .and_then(|name| name.split('-').next());
    if prefix.is_some_and(|id| ulid::Ulid::from_string(id).is_ok()) {
        return true;
    }
    let mut lines = text.trim_start().lines();
    if lines.next() != Some("---") {
        return false;
    }
    let mut id = false;
    let mut scope = false;
    for line in lines.take_while(|line| *line != "---") {
        id |= line.starts_with("id:");
        scope |= line.starts_with("scope:");
    }
    id && scope
}

/// Read the durable notes without writing them, creating a vault or migrating
/// a legacy layout. A dry run can use this without opening an index. Approved
/// notes win over a staged copy left behind by an interrupted move.
pub(super) fn read_notes(
    root: &Path,
    index: Option<&Connection>,
) -> Result<BTreeMap<String, (PathBuf, Fact)>> {
    let legacy = index.is_none() && !vault_dir(root).try_exists()?;
    let facts = if legacy {
        root.join("facts")
    } else {
        facts_dir(root)
    };
    let mut notes = read_dir_notes(root, index, &facts, legacy)?;
    if !legacy {
        for (id, entry) in read_dir_notes(root, index, &staged_dir(root), false)? {
            notes.entry(id).or_insert(entry);
        }
    }
    Ok(notes)
}

fn read_dir_notes(
    root: &Path,
    index: Option<&Connection>,
    dir: &Path,
    legacy: bool,
) -> Result<BTreeMap<String, (PathBuf, Fact)>> {
    let mut notes = BTreeMap::new();
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if legacy && error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(notes);
        }
        Err(error) if dir == staged_dir(root) && error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(notes);
        }
        Err(error) => return Err(error).with_context(|| format!("read {}", dir.display())),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if !entry.file_type()?.is_file() || path.extension().and_then(|s| s.to_str()) != Some("md")
        {
            continue;
        }
        let text = fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
        let fact = match Fact::from_markdown(&text) {
            Ok(fact) => fact,
            Err(error) => {
                let indexed = match index {
                    Some(db) => db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM facts WHERE source_file = ?1)",
                        [path.file_name().and_then(|name| name.to_str())],
                        |row| row.get::<_, bool>(0),
                    )?,
                    None => false,
                };
                if indexed || looks_like_fact(&path, &text) {
                    return Err(error).with_context(|| {
                        format!(
                            "invalid memory fact {}, repair it before retrying",
                            path.display()
                        )
                    });
                }
                // Unrelated Obsidian notes can coexist with facts.
                continue;
            }
        };
        let id = fact.meta.id.clone();
        check_id(&id).with_context(|| format!("invalid fact ID in {}", path.display()))?;
        anyhow::ensure!(
            notes.insert(id.clone(), (path, fact)).is_none(),
            "duplicate memory id {id}"
        );
    }
    Ok(notes)
}

impl MemoryStore {
    pub(crate) fn lock_vault(&self) -> Result<File> {
        exclusive_lock(&private_dir(&self.root).join("vault.lock"))
    }

    pub fn reconcile(&mut self) -> Result<usize> {
        let _lock = self.lock_vault()?;
        self.reconcile_locked()
    }

    /// Lock held by open(), reconcile() or the local merge step. Parse first
    /// and commit a consistent snapshot of facts, FTS and edges in one transaction.
    pub(crate) fn reconcile_locked(&mut self) -> Result<usize> {
        let mut notes = read_notes(&self.root, Some(&self.conn))?;
        self.drop_stale_staged(&notes)?;
        let superseded: HashSet<_> = notes
            .values()
            .filter_map(|(_, fact)| fact.meta.supersedes.clone())
            .collect();
        for (id, (path, fact)) in &mut notes {
            let migrate = !fact.meta.links.is_empty() && fact.meta.related.is_empty();
            if migrate {
                fact.meta.related = std::mem::take(&mut fact.meta.links);
            }
            // A crash may leave the replacement durable but its predecessor active.
            let retire = superseded.contains(id) && !fact.meta.deprecated;
            if retire {
                mark_deprecated(fact, "superseded");
            }
            if migrate || retire {
                self.write_note(path, fact)?;
            }
        }

        let tx = self.conn.transaction()?;
        // FTS5 cannot ALTER columns. Rebuild the derived table, keeping the
        // private recall counts and session deduplication rows intact.
        let rebuild = tx.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('facts_fts') WHERE name IN ('title','applies_to')",
            [], |row| row.get::<_, i64>(0)
        )? != 2;
        if rebuild {
            tx.execute_batch(
                "DROP TABLE IF EXISTS facts_fts;
                 CREATE VIRTUAL TABLE facts_fts USING fts5(
                    id UNINDEXED, body, tags, title, applies_to, tokenize='trigram'
                 );",
            )?;
        }
        let mut existing = tx
            .prepare("SELECT id FROM facts")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        tx.execute("DELETE FROM links", [])?;
        let mut changes = 0;
        for (id, (path, fact)) in &notes {
            existing.remove(id);
            changes += index_fact(&tx, fact, path, rebuild)?;
        }
        for id in existing {
            tx.execute("DELETE FROM facts WHERE id = ?1", [&id])?;
            tx.execute("DELETE FROM facts_fts WHERE id = ?1", [&id])?;
            changes += 1;
        }
        tx.commit()?;

        // Approval/rejection became durable before pending cleanup. Never
        // allow a second reviewer to apply another verdict to that ID.
        for entry in fs::read_dir(pending_dir(&self.root))? {
            let entry = entry?;
            let path = entry.path();
            if !entry.file_type()?.is_file()
                || path.extension().and_then(|s| s.to_str()) != Some("md")
            {
                continue;
            }
            if let Some(id) = path.file_stem().and_then(|s| s.to_str()) {
                if notes.contains_key(id)
                    || archive_rejected_dir(&self.root)
                        .join(entry.file_name())
                        .is_file()
                {
                    self.remove_pending_file(id)?;
                }
            }
        }
        Ok(changes)
    }

    /// An interrupted move between pools can leave a second copy of a note.
    /// The approved copy is the durable one; the staged leftover is removed.
    fn drop_stale_staged(&self, notes: &BTreeMap<String, (PathBuf, Fact)>) -> Result<()> {
        let staged = staged_dir(&self.root);
        if !staged.try_exists()? {
            return Ok(());
        }
        for entry in fs::read_dir(&staged)? {
            let path = entry?.path();
            let Some(leaf) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(id) = leaf.split('-').next() else {
                continue;
            };
            if notes
                .get(id)
                .is_some_and(|(kept, _)| kept.parent() != Some(staged.as_path()))
            {
                fs::remove_file(&path).with_context(|| format!("remove {}", path.display()))?;
            }
        }
        Ok(())
    }

    pub(super) fn begin_review(&mut self, id: &str) -> Result<File> {
        check_id(id)?;
        let lock = self.lock_vault()?;
        if self.resolve_fact_path(id).is_some()
            || archive_rejected_dir(&self.root)
                .join(format!("{id}.md"))
                .exists()
        {
            self.reconcile_locked()?;
            anyhow::bail!("memory proposal {id} was already reviewed");
        }
        Ok(lock)
    }

    fn write_note(&self, path: &Path, fact: &Fact) -> Result<()> {
        let md = self.fact_markdown(fact)?;
        atomic_write(
            &tmp_path(&self.root, &ulid::Ulid::new().to_string()),
            path,
            &md,
        )
    }

    /// The caller holds the vault lock. Preserve the actual filename on
    /// edits, even if the title/slug changed in Obsidian. A note lives in
    /// `staged/` while it is observed and moves to `facts/` when admitted.
    pub(super) fn commit_to_facts(&mut self, fact: &Fact) -> Result<()> {
        check_id(&fact.meta.id)?;
        let previous = self.resolve_fact_path(&fact.meta.id);
        let staged = fact.meta.review_mode == ReviewMode::Staged;
        let dir = if staged {
            staged_dir(&self.root)
        } else {
            facts_dir(&self.root)
        };
        std::fs::create_dir_all(&dir)?;
        let mut retired = None;
        if previous.is_none() {
            if let Some(old_id) = &fact.meta.supersedes {
                // The target may still be a draft in the review queue.
                if let Ok(mut old) = self.read(old_id) {
                    mark_deprecated(&mut old, "superseded");
                    let original = self
                        .resolve_fact_path(old_id)
                        .context("missing superseded fact")?;
                    retired = Some((original, old));
                }
            }
        }
        let path = match &previous {
            Some(old) if old.parent() == Some(dir.as_path()) => old.clone(),
            Some(old) => dir.join(old.file_name().unwrap_or_default()),
            None => {
                let fresh = fact_path(&self.root, &fact.meta.id, fact.meta.title.as_deref());
                dir.join(fresh.file_name().unwrap_or_default())
            }
        };
        self.write_note(&path, fact)?;
        if let Some((original, old)) = &retired {
            self.write_note(original, old)?;
        }
        let tx = self.conn.transaction()?;
        index_fact(&tx, fact, &path, false)?;
        if let Some((original, old)) = &retired {
            index_fact(&tx, &old, original, false)?;
        }
        tx.commit()?;
        if let Some(old) = previous {
            if old != path {
                // The index already points at the new copy; reconcile cleans up
                // if the process ends before this removal.
                let _ = fs::remove_file(old);
            }
        }
        Ok(())
    }

    pub fn deprecate(&mut self, id: &str, reason: &str) -> Result<()> {
        let _lock = self.lock_vault()?;
        self.deprecate_locked(id, reason)
    }

    pub(super) fn deprecate_locked(&mut self, id: &str, reason: &str) -> Result<()> {
        let mut fact = self.read(id)?;
        if !fact.meta.deprecated {
            mark_deprecated(&mut fact, reason);
            self.commit_to_facts(&fact)?;
            self.metrics.append(
                &MetricsEvent::new(EventKind::Deprecate)
                    .fact_id(id)
                    .reason(reason),
            );
        }
        Ok(())
    }

    pub fn update_scope(&mut self, id: &str, new_scope: Scope) -> Result<()> {
        let _lock = self.lock_vault()?;
        let mut fact = self.read(id)?;
        fact.meta.scope = new_scope.as_str();
        self.commit_to_facts(&fact)
    }
}

/// 把 fact 插入 SQLite + FTS;不动文件。
fn index_fact(tx: &Connection, fact: &Fact, path: &Path, rebuild: bool) -> Result<usize> {
    let tags_json = serde_json::to_string(&fact.meta.tags)?;
    let applies_to_json = serde_json::to_string(&fact.meta.applies_to)?;
    let links_json = serde_json::to_string(&fact.meta.links)?;
    let created_ts = parse_rfc3339_secs(&fact.meta.created).unwrap_or_else(now_secs) as i64;
    // 不能再用 INSERT OR REPLACE:它会把未列出的 recall_count_30d /
    // recall_clicked_count_30d / last_recalled_at 重置成默认值,同 id 重写
    // (reconcile / review 改 title 等)会把召回计数清零。UPSERT 只改
    // 文件里真正存在的字段,索引里的召回反馈列保持原值。
    let changed = tx.prepare_cached(
            "INSERT INTO facts(id, author, session, scope, created, created_ts, confidence, tags, supersedes, ttl_days, deprecated, body, kind, subsystem, applies_to, links, title, last_verified_ts, source_file, evidence, contributors, paths_inferred,
                    review_mode, trigger_source, topic_key, staged_ts, observations, auto_committed_ts)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28)
             ON CONFLICT(id) DO UPDATE SET
               author = excluded.author, session = excluded.session, scope = excluded.scope,
               created = excluded.created, created_ts = excluded.created_ts,
               confidence = excluded.confidence, tags = excluded.tags,
               supersedes = excluded.supersedes, ttl_days = excluded.ttl_days,
               deprecated = excluded.deprecated, body = excluded.body,
               kind = excluded.kind, subsystem = excluded.subsystem,
               applies_to = excluded.applies_to, links = excluded.links,
               paths_inferred = excluded.paths_inferred,
               title = excluded.title, last_verified_ts = excluded.last_verified_ts,
               source_file = excluded.source_file,
               evidence = excluded.evidence, contributors = excluded.contributors,
               review_mode = excluded.review_mode, trigger_source = excluded.trigger_source,
               topic_key = excluded.topic_key, staged_ts = excluded.staged_ts,
               observations = excluded.observations, auto_committed_ts = excluded.auto_committed_ts
              WHERE facts.author IS NOT excluded.author
                 OR facts.session IS NOT excluded.session
                 OR facts.scope IS NOT excluded.scope
                 OR facts.created IS NOT excluded.created
                 OR facts.confidence IS NOT excluded.confidence
                 OR facts.tags IS NOT excluded.tags
                 OR facts.supersedes IS NOT excluded.supersedes
                 OR facts.ttl_days IS NOT excluded.ttl_days
                 OR facts.deprecated IS NOT excluded.deprecated
                 OR facts.body IS NOT excluded.body
                 OR facts.kind IS NOT excluded.kind
                 OR facts.subsystem IS NOT excluded.subsystem
                 OR facts.applies_to IS NOT excluded.applies_to
                 OR facts.paths_inferred IS NOT excluded.paths_inferred
                 OR facts.links IS NOT excluded.links
                 OR facts.title IS NOT excluded.title
                 OR facts.last_verified_ts IS NOT excluded.last_verified_ts
                 OR facts.source_file IS NOT excluded.source_file
                 OR facts.evidence IS NOT excluded.evidence
                 OR facts.contributors IS NOT excluded.contributors
                 OR facts.review_mode IS NOT excluded.review_mode
                 OR facts.trigger_source IS NOT excluded.trigger_source
                 OR facts.topic_key IS NOT excluded.topic_key
                 OR facts.staged_ts IS NOT excluded.staged_ts
                 OR facts.observations IS NOT excluded.observations
                 OR facts.auto_committed_ts IS NOT excluded.auto_committed_ts")?
        .execute(params![
                fact.meta.id,
                fact.meta.author,
                fact.meta.session,
                fact.meta.scope,
                fact.meta.created,
                created_ts,
                fact.meta.confidence,
                tags_json,
                fact.meta.supersedes,
                fact.meta.ttl_days,
                fact.meta.deprecated as i64,
                fact.body,
                fact.meta.kind.as_str(),
                fact.meta.subsystem,
                applies_to_json,
                links_json,
                fact.meta.title,
                fact.meta.last_verified_at.as_deref().and_then(parse_rfc3339_secs).map(|v| v as i64),
                source_name(path, fact),
                serde_json::to_string(&fact.meta.evidence)?,
                serde_json::to_string(&fact.meta.contributors)?,
                fact.meta.paths_inferred,
                fact.meta.review_mode.as_str(),
                fact.meta.trigger_source,
                fact.meta.topic_key,
                fact.meta.staged_at.as_deref().and_then(parse_rfc3339_secs).map(|v| v as i64),
                serde_json::to_string(&fact.meta.observations)?,
                fact.meta.auto_committed_at.as_deref().and_then(parse_rfc3339_secs).map(|v| v as i64),
        ])?;
    if rebuild || changed > 0 {
        if !rebuild {
            tx.execute("DELETE FROM facts_fts WHERE id = ?1", params![fact.meta.id])?;
        }
        tx.execute(
            "INSERT INTO facts_fts(id, body, tags, title, applies_to) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                fact.meta.id,
                fact.body,
                fact.meta.tags.join(" "),
                fact.meta.title,
                fact.meta.applies_to.join(" ")
            ],
        )?;
    }
    write_link_rows(tx, fact)?;
    Ok(changed)
}

/// Staged notes record their directory so both pools share one index.
fn source_name(path: &Path, fact: &Fact) -> String {
    let leaf = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if fact.meta.review_mode == ReviewMode::Staged {
        format!("staged/{leaf}")
    } else {
        leaf.to_owned()
    }
}

fn write_link_rows(tx: &Connection, fact: &Fact) -> Result<()> {
    // 平时(非 reconcile)需要先清自己出度,避免重复积累
    tx.execute("DELETE FROM links WHERE src_id = ?1", params![fact.meta.id])?;
    if let Some(old) = &fact.meta.supersedes {
        tx.execute(
            "INSERT OR IGNORE INTO links(src_id, dst_id, kind) VALUES (?1, ?2, ?3)",
            params![fact.meta.id, old, LINK_SUPERSEDES],
        )?;
    }
    for r in &fact.meta.related {
        tx.execute(
            "INSERT OR IGNORE INTO links(src_id, dst_id, kind) VALUES (?1, ?2, ?3)",
            params![fact.meta.id, r, LINK_RELATED],
        )?;
    }
    for c in &fact.meta.contradicts {
        tx.execute(
            "INSERT OR IGNORE INTO links(src_id, dst_id, kind) VALUES (?1, ?2, ?3)",
            params![fact.meta.id, c, LINK_CONTRADICTS],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn proposal(store: &mut MemoryStore) -> String {
        match store
            .propose(
                "alice",
                Some("session-a"),
                Scope::Shared,
                "Only one owner can accept a draft",
                vec![],
                None,
                None,
                None,
                false,
                None,
                None,
            )
            .unwrap()
        {
            ProposeResult::Accepted { id } => id,
            other => panic!("unexpected proposal: {other:?}"),
        }
    }

    #[test]
    fn one_verdict_across_independent_handles() {
        let tmp = TempDir::new().unwrap();
        let mut first = MemoryStore::open(tmp.path()).unwrap();
        let mut second = MemoryStore::open(tmp.path()).unwrap();
        let id = proposal(&mut first);
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|threads| {
            let one = threads.spawn(|| {
                barrier.wait();
                first.review(&id, Verdict::Approve)
            });
            let two = threads.spawn(|| {
                barrier.wait();
                second.review(
                    &id,
                    Verdict::Reject {
                        reason: "duplicate".into(),
                    },
                )
            });
            [one.join().unwrap(), two.join().unwrap()]
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(first.count_pending().unwrap(), 0);
        assert_ne!(
            first.read(&id).is_ok(),
            archive_rejected_dir(tmp.path())
                .join(format!("{id}.md"))
                .is_file()
        );
    }

    #[test]
    fn durable_verdict_wins_after_interrupted_cleanup() {
        for verdict in [
            Verdict::Approve,
            Verdict::Reject {
                reason: "unhelpful".into(),
            },
        ] {
            let tmp = TempDir::new().unwrap();
            let mut store = MemoryStore::open(tmp.path()).unwrap();
            let id = proposal(&mut store);
            let path = pending_path(tmp.path(), &id);
            let before = fs::read(&path).unwrap();
            store.review(&id, verdict).unwrap();
            // Simulate a crash after durable approval/archive but before cleanup.
            fs::write(path, before).unwrap();
            let reopened = MemoryStore::open(tmp.path()).unwrap();
            assert_eq!(reopened.count_pending().unwrap(), 0);
            assert!(store.review(&id, Verdict::Approve).is_err());
        }
    }

    #[test]
    fn changes_to_existing_markdown_refresh_all_indexes_and_keep_private_counts() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let id = store
            .write_for_test("author", None, Scope::Shared, "obsoletebody", vec![], None)
            .unwrap();
        let other = store
            .write_for_test("author", None, Scope::Shared, "another note", vec![], None)
            .unwrap();
        store
            .record_recall("session-a", std::slice::from_ref(&id), None, None)
            .unwrap();
        let path = store.resolve_fact_path(&id).unwrap();
        let mut fact = store.read(&id).unwrap();
        fact.body = "currentbody".into();
        fact.meta.scope = "project:new".into();
        fact.meta.tags = vec!["updatedtag".into()];
        fact.meta.title = Some("refreshedtitle".into());
        fact.meta.applies_to = vec!["apps/examplepath/*".into()];
        fact.meta.related = vec![other.clone()];
        fact.meta.last_verified_at = Some("2026-05-01T00:00:00Z".into());
        fs::write(&path, fact.to_markdown().unwrap()).unwrap();
        // Also cover an upgrade from the original three-column virtual table.
        store.conn.execute_batch("DROP TABLE facts_fts; CREATE VIRTUAL TABLE facts_fts USING fts5(id UNINDEXED, body, tags, tokenize='trigram');").unwrap();
        assert_eq!(store.reconcile().unwrap(), 1);
        assert_eq!(store.reconcile().unwrap(), 0);
        assert_eq!(store.relations(&other, 5).unwrap()[0].id, id);
        assert_eq!(
            store.fact_health(&id).unwrap().last_verified_at,
            fact.meta.last_verified_at
        );
        for q in ["currentbody", "updatedtag", "refreshedtitle", "examplepath"] {
            let hits = store.search(q, Some("project:new"), 5, false).unwrap();
            assert_eq!(hits[0].id, id, "{q}");
            assert_eq!(hits[0].recall_count, 1);
        }
        assert!(store
            .search("obsoletebody", None, 5, false)
            .unwrap()
            .is_empty());
        assert!(store
            .search("currentbody", Some("shared"), 5, false)
            .unwrap()
            .is_empty());
        fact.meta.deprecated = true;
        fs::write(&path, fact.to_markdown().unwrap()).unwrap();
        store.reconcile().unwrap();
        assert!(store
            .search("currentbody", None, 5, false)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn renamed_markdown_is_read_and_updated_in_place() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let id = store
            .write_for_test("author", None, Scope::Shared, "keepmyname", vec![], None)
            .unwrap();
        let original = store.resolve_fact_path(&id).unwrap();
        let renamed = original.with_file_name("My note.md");
        fs::rename(&original, &renamed).unwrap();
        store.reconcile().unwrap();
        store
            .update_scope(&id, Scope::Project("workspace".into()))
            .unwrap();
        assert_eq!(store.read(&id).unwrap().meta.scope, "project:workspace");
        assert!(renamed.is_file());
        assert!(!original.exists());
    }

    #[test]
    fn failed_atomic_replace_keeps_source_and_index() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let id = store
            .write_for_test(
                "author",
                None,
                Scope::Shared,
                "retainoriginal",
                vec![],
                None,
            )
            .unwrap();
        let path = store.resolve_fact_path(&id).unwrap();
        let before = fs::read(&path).unwrap();
        fs::remove_dir(tmp_dir(tmp.path())).unwrap();
        assert!(store.deprecate(&id, "reason").is_err());
        assert!(store
            .update_scope(&id, Scope::Project("demo".into()))
            .is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(
            store
                .search("retainoriginal", Some("shared"), 1, false)
                .unwrap()[0]
                .id,
            id
        );
    }
}
