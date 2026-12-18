//! Previewable, idempotent maintenance for historical scope splits and facts
//! missing provenance/path metadata. Both repairs work on any vault passed with
//! `--root`; nothing here knows about a particular machine or repository path.
//!
//! Scope aliases are derived from the private `projects.sqlite` registry:
//! worktree-layout bindings and legacy in-repository bindings are mapped to the
//! Git common root's scope. Markdown is the source of truth, so every rewrite
//! goes through the store's atomic write + index update paths.

use super::*;
use crate::runtime_context::project_identity::{
    alias_target, managed_name, read_registry, registry_rows, worktree_group,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Serialize)]
pub struct ScopeAlias {
    pub from_scope: String,
    pub to_scope: String,
    pub reason: String,
    pub facts: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct MetadataBackfill {
    pub id: String,
    pub applies_to: Vec<String>,
    pub subsystem: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct MigrationReport {
    pub aliases: Vec<ScopeAlias>,
    pub registry_removals: Vec<String>,
    pub conflicts: Vec<String>,
    /// Orphan worktree scopes whose repository cannot be proven unambiguously.
    pub ambiguous_scopes: Vec<String>,
    pub metadata: Vec<MetadataBackfill>,
    pub facts_moved: usize,
    pub pending_moved: usize,
    pub facts_deprecated: usize,
    pub dry_run: bool,
}

impl MigrationReport {
    pub fn changes(&self) -> usize {
        self.facts_moved
            + self.pending_moved
            + self.facts_deprecated
            + self.registry_removals.len()
            + self.metadata.len()
    }
}

/// Plan directly from Markdown. Opening a store here could reconcile notes,
/// retire a superseded fact, remove a pending file or create a private index.
fn snapshot(root: &Path) -> Result<Vec<Fact>> {
    let notes = persistence::read_notes(root, None)?;
    let retired: HashSet<_> = notes
        .values()
        .filter_map(|(_, fact)| fact.meta.supersedes.clone())
        .collect();
    Ok(notes
        .into_values()
        .map(|(_, mut fact)| {
            fact.meta.deprecated |= retired.contains(&fact.meta.id);
            fact
        })
        .collect())
}

fn normalize_paths(fact: &Fact) -> Vec<String> {
    if fact.meta.paths_inferred {
        return Vec::new();
    }
    let mut patterns = fact.meta.applies_to.clone();
    for pattern in &mut patterns {
        *pattern = pattern.trim().replace('\\', "/");
    }
    patterns.sort_unstable();
    patterns.dedup();
    patterns
}

fn is_project(s: &str) -> bool {
    s.strip_prefix("project:")
        .is_some_and(|slug| !slug.trim().is_empty())
}

/// Resolve overrides before rendering either the report or registry removals.
/// A hex suffix is not evidence that two repositories are related.
fn alias_plan(
    rows: &[(String, String)],
    facts_by_scope: &HashMap<String, usize>,
    explicit: &[(String, String)],
    report: &mut MigrationReport,
) -> Result<HashMap<String, String>> {
    let mut aliases = HashMap::new();
    let mut ambiguous = HashSet::new();
    for (path, from) in rows {
        if !is_project(from) {
            continue;
        }
        let path = Path::new(path);
        if let Some(to) = alias_target(rows, path, true) {
            if from != to && is_project(to) {
                aliases.insert(from.clone(), to.to_owned());
            }
        } else if worktree_group(path).is_some() && !path.join(".git").exists() {
            ambiguous.insert(from.clone());
        }
    }
    for scope in facts_by_scope.keys() {
        if scope
            .strip_prefix("project:")
            .is_some_and(|s| managed_name(s) || s.contains("-worktrees-"))
            && !rows.iter().any(|(_, registered)| registered == scope)
        {
            ambiguous.insert(scope.clone());
        }
    }
    let mut overrides = HashMap::new();
    for (from, to) in explicit {
        anyhow::ensure!(
            is_project(from) && is_project(to) && from != to,
            "aliases must name two distinct project scopes"
        );
        if let Some(prev) = overrides.insert(from, to) {
            anyhow::ensure!(prev == to, "conflicting aliases for {from}");
        }
        if facts_by_scope.contains_key(from) || rows.iter().any(|(_, s)| s == from) {
            aliases.insert(from.clone(), to.clone());
            ambiguous.remove(from);
        }
    }
    for (from, to) in &aliases {
        anyhow::ensure!(
            !aliases.contains_key(to),
            "chained or cyclic scope alias at {to}"
        );
        report.aliases.push(ScopeAlias {
            from_scope: from.clone(),
            to_scope: to.clone(),
            reason: if overrides.contains_key(from) {
                "explicit --alias"
            } else {
                "checkout registry"
            }
            .into(),
            facts: facts_by_scope.get(from).copied().unwrap_or_default(),
        });
    }
    report
        .aliases
        .sort_by(|a, b| a.from_scope.cmp(&b.from_scope));
    for (path, scope) in rows {
        if let Some(to) = aliases.get(scope) {
            report
                .registry_removals
                .push(format!("{path} ({scope} → {to})"));
        }
    }
    report.ambiguous_scopes = ambiguous.into_iter().collect();
    report.ambiguous_scopes.sort();
    Ok(aliases)
}

/// Only retire equivalent copies. Age, TTL, verification, provenance and
/// relations can make identical text useful in different ways.
fn conflicts(
    root: &Path,
    rows: &[Fact],
    aliases: &HashMap<String, String>,
) -> Result<Vec<(String, String)>> {
    let mut seen = HashMap::new();
    let mut out = Vec::new();
    for moving in [false, true] {
        for fact in rows
            .iter()
            .filter(|f| !f.meta.deprecated && aliases.contains_key(&f.meta.scope) == moving)
        {
            let mut meta = fact.meta.clone();
            let id = std::mem::take(&mut meta.id);
            if let Some(target) = aliases.get(&meta.scope) {
                meta.scope.clone_from(target);
            }
            meta.applies_to = normalize_paths(fact);
            meta.paths_inferred = false;
            let key = (serde_json::to_string(&meta)?, fact.body.trim());
            if let Some(existing) = seen.get(&key) {
                if moving {
                    out.push((id, String::clone(existing)));
                }
            } else {
                seen.insert(key, id);
            }
        }
    }
    // Feedback is local. A disputed destination must not replace a known
    // good copy. Replay its durable events without opening the derived index.
    let log = private_dir(root).join("metrics.jsonl");
    if !out.is_empty() && log.try_exists()? {
        use std::io::{BufRead, BufReader};
        let mut disputed = HashSet::new();
        for line in BufReader::new(std::fs::File::open(log)?).lines() {
            let Ok(ev) = serde_json::from_str::<MetricsEvent>(&line?) else {
                continue;
            };
            let Some(id) = ev.fact_id else { continue };
            match ev.kind {
                EventKind::Disputed => {
                    disputed.insert(id);
                }
                EventKind::Verified => {
                    disputed.remove(&id);
                }
                _ => {}
            }
        }
        out.retain(|(from, to)| !disputed.contains(to) && !disputed.contains(from));
    }
    Ok(out)
}

struct ScopePlan {
    rows: Vec<(String, String)>,
    aliases: HashMap<String, String>,
    duplicates: Vec<(String, String)>,
    report: MigrationReport,
}

fn scope_plan(
    root: &Path,
    with_metadata: bool,
    explicit: &[(String, String)],
) -> Result<ScopePlan> {
    let rows = read_registry(root)?;
    let facts = snapshot(root)?;
    let mut facts_by_scope = HashMap::new();
    for fact in &facts {
        *facts_by_scope.entry(fact.meta.scope.clone()).or_default() += 1;
    }
    let pending_dir = if vault_dir(root).try_exists()? {
        pending_dir(root)
    } else {
        root.join("pending")
    };
    let mut pending = Vec::new();
    if pending_dir.try_exists()? {
        let approved: HashSet<_> = facts.iter().map(|f| f.meta.id.as_str()).collect();
        for draft in MemoryStore::pending_in(&pending_dir)? {
            if approved.contains(draft.meta.id.as_str())
                || archive_rejected_dir(root)
                    .join(format!("{}.md", draft.meta.id))
                    .is_file()
            {
                continue;
            }
            facts_by_scope.entry(draft.meta.scope.clone()).or_default();
            pending.push(draft.meta.scope);
        }
    }
    let mut report = MigrationReport::default();
    let aliases = alias_plan(&rows, &facts_by_scope, explicit, &mut report)?;
    report.pending_moved = pending.iter().filter(|s| aliases.contains_key(*s)).count();
    let duplicates = conflicts(root, &facts, &aliases)?;
    report.conflicts = duplicates
        .iter()
        .map(|(id, existing)| format!("{id} duplicates {existing}"))
        .collect();
    report.facts_moved = report.aliases.iter().map(|a| a.facts).sum::<usize>() - duplicates.len();
    report.facts_deprecated = duplicates.len();
    if with_metadata {
        report.metadata = backfill_plan(&facts);
        report
            .metadata
            .retain(|m| !duplicates.iter().any(|(id, _)| id == &m.id));
    }
    Ok(ScopePlan {
        rows,
        aliases,
        duplicates,
        report,
    })
}

/// Plan without side effects. During application, hold the store lock across
/// reconciliation, final planning, rewrites and private registry cleanup.
pub fn migrate_scopes(
    root: &Path,
    dry_run: bool,
    with_metadata: bool,
    explicit: &[(String, String)],
) -> Result<MigrationReport> {
    let mut preview = scope_plan(root, with_metadata, explicit)?.report;
    if dry_run || preview.changes() == 0 {
        preview.dry_run = dry_run;
        return Ok(preview);
    }
    let mut store = MemoryStore::open_writer(root)?;
    let _lock = store.lock_vault()?;
    store.reconcile_locked()?;
    let ScopePlan {
        rows,
        aliases,
        duplicates,
        report,
    } = scope_plan(root, with_metadata, explicit)?;
    let mut registry = if !report.registry_removals.is_empty() {
        Some(Connection::open_with_flags(
            private_dir(root).join("projects.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?)
    } else {
        None
    };
    let tx = registry
        .as_mut()
        .map(|db| db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate))
        .transpose()?;
    if let Some(tx) = &tx {
        anyhow::ensure!(
            registry_rows(tx)? == rows,
            "project bindings changed during migration, retry"
        );
    }
    for (id, existing) in &duplicates {
        store.deprecate_locked(id, &format!("duplicate of {existing} after scope merge"))?;
    }
    if !aliases.is_empty() {
        store.route_ownership_locked(|author, _session, scope| {
            (
                author.to_owned(),
                aliases
                    .get(scope)
                    .cloned()
                    .unwrap_or_else(|| scope.to_owned()),
            )
        })?;
    }
    apply_metadata_locked(&mut store, &report.metadata)?;
    if let Some(tx) = tx {
        for (path, scope) in &rows {
            if aliases.contains_key(scope) {
                tx.execute(
                    "DELETE FROM projects WHERE path = ?1 AND scope = ?2",
                    params![path, scope],
                )?;
            }
        }
        tx.commit()?;
    }
    Ok(report)
}

// ─── Metadata backfill ────────────────────────────────────────────────────

const PATH_EXTENSIONS: &[&str] = &[
    ".rs", ".js", ".jsx", ".ts", ".tsx", ".svelte", ".vue", ".css", ".html", ".json", ".toml",
    ".yaml", ".yml", ".md", ".py", ".go", ".java", ".kt", ".swift", ".dart", ".sh", ".sql", ".c",
    ".cc", ".cpp", ".h", ".hpp", ".ps1", ".cmd", ".ipynb",
];
const STRUCTURAL_DIRS: &[&str] = &[
    "crates",
    "apps",
    "packages",
    "integrations",
    "src",
    "tests",
    "docs",
    "deploy",
    "scripts",
];

fn clean_path(raw: &str) -> Option<String> {
    let mut path = raw
        .trim()
        .trim_matches(|c| c == '`' || c == '\'' || c == '"')
        .trim()
        .to_owned();
    if path.is_empty() || path.len() > 512 || path.chars().any(char::is_control) {
        return None;
    }
    if path.contains("://") || path.starts_with('$') || path.contains(['{', '}', '<', '>']) {
        return None;
    }
    while let Some(index) = path.rfind(':') {
        let suffix = &path[index + 1..];
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        path.truncate(index);
    }
    path = path.replace('\\', "/");
    while let Some(rest) = path.strip_prefix("./") {
        path = rest.to_owned();
    }
    if path.starts_with('/') || path.starts_with("../") || path.contains("/../") {
        return None;
    }
    path = path.trim_end_matches('/').to_owned();
    let looks_like_file = PATH_EXTENSIONS
        .iter()
        .any(|ext| path.to_lowercase().ends_with(ext));
    if !path
        .chars()
        .all(|c| c.is_alphanumeric() || "/._-@+".contains(c))
        || (!looks_like_file
            && !(path.contains('/') && STRUCTURAL_DIRS.contains(&path.split('/').next()?)))
    {
        return None;
    }
    if path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    if super::retrieval::checked_glob(&path).is_err() {
        return None;
    }
    Some(path)
}

fn backtick_spans(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find('`') {
        rest = &rest[start + 1..];
        let Some(end) = rest.find('`') else { break };
        out.push(rest[..end].to_owned());
        rest = &rest[end + 1..];
    }
    out
}

/// Extract default `applies_to` globs and a `subsystem` from evidence and
/// backticked paths in prose. Shared with `propose_with_details` so new facts
/// and backfilled old facts follow exactly the same rules.
pub fn derive_path_metadata(body: &str, evidence: &[String]) -> (Vec<String>, Option<String>) {
    let mut paths: Vec<String> = Vec::new();
    let mut collect = |span: &str| {
        if let Some(path) = clean_path(span) {
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    };
    // Evidence references are frequently bare paths or `path:line` strings.
    for item in evidence {
        let mut found = false;
        for span in backtick_spans(item) {
            found = true;
            collect(&span);
        }
        if !found {
            for part in item.split(|c: char| c.is_whitespace() || c == ',') {
                if !part.is_empty() {
                    collect(part);
                }
            }
        }
    }
    for span in backtick_spans(body) {
        collect(&span);
    }
    let mut patterns = Vec::new();
    for path in &paths {
        let file = PATH_EXTENSIONS
            .iter()
            .any(|ext| path.to_lowercase().ends_with(ext));
        let pattern = if file {
            path.clone()
        } else {
            format!("{path}/**")
        };
        if patterns.len() < 16
            && !patterns.contains(&pattern)
            && super::retrieval::checked_glob(&pattern).is_ok()
        {
            patterns.push(pattern);
        }
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    for path in &paths {
        let parts: Vec<&str> = path.split('/').collect();
        if parts.is_empty() {
            continue;
        }
        let depth = if STRUCTURAL_DIRS.contains(&parts[0]) && parts.len() > 2 {
            2
        } else {
            1
        };
        let subsystem = parts[..depth.min(parts.len())].join("/");
        *counts.entry(subsystem).or_default() += 1;
    }
    let subsystem = counts
        .into_iter()
        .max_by(|a, b| {
            a.1.cmp(&b.1)
                .then_with(|| b.0.len().cmp(&a.0.len()))
                .then_with(|| b.0.cmp(&a.0))
        })
        .map(|(name, _)| name.chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    (patterns, subsystem)
}

fn backfill_plan(facts: &[Fact]) -> Vec<MetadataBackfill> {
    let mut out = Vec::new();
    for fact in facts {
        let m = &fact.meta;
        if m.deprecated || (!m.applies_to.is_empty() && m.subsystem.is_some()) {
            continue;
        }
        let (mut applies_to, mut subsystem) = derive_path_metadata(&fact.body, &m.evidence);
        if !m.applies_to.is_empty() {
            applies_to.clear();
        }
        if m.subsystem.is_some() {
            subsystem = None;
        }
        if !applies_to.is_empty() || subsystem.is_some() {
            out.push(MetadataBackfill {
                id: m.id.clone(),
                applies_to,
                subsystem,
            });
        }
    }
    out
}

fn apply_metadata_locked(store: &mut MemoryStore, plans: &[MetadataBackfill]) -> Result<()> {
    for plan in plans {
        let Some(path) = store.resolve_fact_path(&plan.id) else {
            continue;
        };
        let mut fact = Fact::from_markdown(&std::fs::read_to_string(&path)?)?;
        if fact.meta.id != plan.id || fact.meta.deprecated {
            continue;
        }
        if fact.meta.applies_to.is_empty() && !plan.applies_to.is_empty() {
            fact.meta.paths_inferred = true;
            fact.meta.applies_to = plan.applies_to.clone();
        }
        if fact.meta.subsystem.is_none() {
            fact.meta.subsystem.clone_from(&plan.subsystem);
        }
        store.commit_to_facts(&fact)?;
    }
    Ok(())
}

/// Public entry point for the standalone metadata backfill command.
pub fn backfill_metadata(root: &Path, dry_run: bool) -> Result<MigrationReport> {
    let mut metadata = backfill_plan(&snapshot(root)?);
    if !dry_run && !metadata.is_empty() {
        let mut store = MemoryStore::open_writer(root)?;
        let _lock = store.lock_vault()?;
        store.reconcile_locked()?;
        metadata = backfill_plan(&snapshot(root)?);
        apply_metadata_locked(&mut store, &metadata)?;
    }
    Ok(MigrationReport {
        metadata,
        dry_run,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_globs_and_subsystem_from_evidence_and_prose() {
        let (paths, subsystem) = derive_path_metadata(
            "修改 `crates/kode-memory/src/context.rs` 时不要截断中文；见 `apps/gui/src/lib/host_bridge.ts`。",
            &["crates/kode-memory/src/retrieval.rs:42".to_owned()],
        );
        assert!(paths.contains(&"crates/kode-memory/src/context.rs".to_owned()));
        assert!(paths.contains(&"apps/gui/src/lib/host_bridge.ts".to_owned()));
        assert!(paths.contains(&"crates/kode-memory/src/retrieval.rs".to_owned()));
        assert_eq!(subsystem.as_deref(), Some("crates/kode-memory"));
        assert!(derive_path_metadata("纯文本结论，没有路径。", &[])
            .0
            .is_empty());
    }

    #[test]
    fn unbound_names_do_not_establish_project_ownership() {
        let mut report = MigrationReport::default();
        let facts = HashMap::from([
            ("project:demo-0123456789abcdef".into(), 1),
            ("project:kode-fix-1a2b3c".into(), 1),
        ]);
        assert!(alias_plan(&[], &facts, &[], &mut report)
            .unwrap()
            .is_empty());
        assert_eq!(report.ambiguous_scopes, ["project:kode-fix-1a2b3c"]);
    }

    #[test]
    fn path_inference_rejects_command_lines_and_bare_alternatives() {
        for noise in [
            "true/false",
            "x/y",
            "GET /api/items",
            "cat src/main.rs",
            "https://example.com/a.rs",
            "~/.config/kode.json",
            "1/3",
        ] {
            assert_eq!(clean_path(noise), None);
        }
        assert_eq!(
            clean_path("src/main.rs:99:2").as_deref(),
            Some("src/main.rs")
        );
    }
}
