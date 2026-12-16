//! Previewable, idempotent maintenance for historical scope splits and facts
//! missing provenance/path metadata. Both repairs work on any vault passed with
//! `--root`; nothing here knows about a particular machine or repository path.
//!
//! Scope aliases are derived from the private `projects.sqlite` registry:
//! worktree-layout bindings and legacy in-repository bindings are mapped to the
//! Git common root's scope. Markdown is the source of truth, so every rewrite
//! goes through the store's atomic write + index update paths.

use super::*;
use crate::runtime_context::project_identity::{git_common_root, path_has_worktree_group, SCOPE_MARKER};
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
    pub facts_deprecated: usize,
    pub dry_run: bool,
}

impl MigrationReport {
    pub fn changes(&self) -> usize {
        self.facts_moved + self.facts_deprecated + self.registry_removals.len() + self.metadata.len()
    }
}

fn registry_db(root: &Path) -> Result<Connection> {
    let private = private_dir(root);
    std::fs::create_dir_all(&private)?;
    let db = Connection::open(private.join("projects.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects (
             path TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE
         )",
    )?;
    Ok(db)
}

fn registry_rows(db: &Connection) -> Result<Vec<(String, String)>> {
    let mut stmt = db.prepare("SELECT path, scope FROM projects ORDER BY path")?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// `<base>/worktrees/<repo>/<worktree>` → `<repo>`. Works for group paths too.
fn worktree_repo(path: &Path) -> Option<String> {
    let parts: Vec<_> = path.components().map(|c| c.as_os_str().to_str().unwrap_or("")).collect();
    let index = parts.iter().position(|part| *part == "worktrees")?;
    parts.get(index + 1).filter(|s| !s.is_empty()).map(|s| (*s).to_owned())
}

#[cfg(test)]
fn stable_hash(text: &str) -> String {
    let suffix = text.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    format!("{suffix:016x}")
}

/// A suffixed scope belongs to a genuinely different checkout of the same
/// basename. Never treat it as a worktree/subdirectory alias.
fn is_suffixed_scope(scope: &str, slug: &str) -> bool {
    let Some(rest) = scope.strip_prefix(&format!("project:{slug}-")) else {
        return false;
    };
    rest.len() == 16 && rest.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Clone, Debug)]
struct FactRow {
    id: String,
    scope: String,
    body: String,
    applies_to: String,
    deprecated: bool,
}

fn fact_rows(store: &MemoryStore) -> Result<Vec<FactRow>> {
    let mut stmt = store
        .conn
        .prepare("SELECT id, scope, body, applies_to, deprecated FROM facts ORDER BY id")?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FactRow {
                id: row.get(0)?,
                scope: row.get(1)?,
                body: row.get(2)?,
                applies_to: row.get(3)?,
                deprecated: row.get::<_, i64>(4)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn normalize_paths(raw: &str) -> Vec<String> {
    let mut patterns: Vec<String> = serde_json::from_str(raw).unwrap_or_default();
    for pattern in &mut patterns {
        *pattern = pattern.trim().replace('\\', "/");
    }
    patterns.sort_unstable();
    patterns.dedup();
    patterns
}

fn normalize_text(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Build the alias map from registry layout and existing fact scopes. Pure
/// computation: a `--dry-run` never writes to the index or the vault.
fn alias_plan(
    rows: &[(String, String)],
    fact_scopes: &HashSet<String>,
    facts_by_scope: &HashMap<String, usize>,
    explicit: &[(String, String)],
) -> (HashMap<String, String>, Vec<String>, Vec<ScopeAlias>, Vec<String>) {
    // Canonical (unsuffixed) scopes bound to regular checkouts, keyed by basename.
    let mut canonical: HashMap<String, String> = HashMap::new();
    for (path, scope) in rows {
        if path_has_worktree_group(Path::new(path)) {
            continue;
        }
        let Some(slug) = Path::new(path).file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if *scope != format!("project:{slug}") || is_suffixed_scope(scope, slug) {
            continue;
        }
        canonical
            .entry(slug.to_owned())
            .and_modify(|existing| {
                if path.len() < existing.len() {
                    *existing = scope.clone();
                }
            })
            .or_insert_with(|| scope.clone());
    }
    for scope in fact_scopes {
        let Some(slug) = scope.strip_prefix("project:") else {
            continue;
        };
        if !slug.is_empty() {
            canonical.entry(slug.to_owned()).or_insert_with(|| scope.clone());
        }
    }

    let mut aliases: HashMap<String, String> = HashMap::new();
    let mut removals = Vec::new();
    let mut report: Vec<ScopeAlias> = Vec::new();
    for (path, scope) in rows {
        if !scope.starts_with("project:") {
            continue;
        }
        let p = Path::new(path);
        let slug = scope.strip_prefix("project:").unwrap_or("");
        // A suffixed scope belongs to a genuinely different checkout.
        if is_suffixed_scope(scope, slug) {
            continue;
        }
        let in_worktree_group = path_has_worktree_group(p);
        let repo = if in_worktree_group {
            worktree_repo(p)
        } else if git_common_root(p).is_some_and(|root| root != p)
            && !p.join(SCOPE_MARKER).is_file()
        {
            git_common_root(p).and_then(|root| {
                root.file_name().and_then(|s| s.to_str()).map(str::to_owned)
            })
        } else {
            None
        };
        let Some(repo) = repo else { continue };
        let Some(target) = canonical.get(&repo) else { continue };
        if target == scope {
            continue;
        }
        let reason = if in_worktree_group {
            "worktree → Git common root"
        } else {
            "subdirectory → Git common root"
        };
        if aliases.insert(scope.clone(), target.clone()).is_none() {
            report.push(ScopeAlias {
                from_scope: scope.clone(),
                to_scope: target.clone(),
                reason: format!("{reason} ({repo})"),
                facts: facts_by_scope.get(scope).copied().unwrap_or(0),
            });
        }
        removals.push(format!("{path} ({scope} → {target})"));
    }
    // Orphan worktree scopes may have outlived their registry row. Only remap
    // when the private registry proves this naming scheme belongs to a repo.
    let worktree_named: HashSet<String> = rows
        .iter()
        .filter(|(path, _)| path_has_worktree_group(Path::new(path)))
        .filter_map(|(path, _)| {
            Path::new(path)
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|name| worktree_name_parts(name).is_some())
                .map(|_| worktree_repo(Path::new(path)).unwrap_or_default())
        })
        .filter(|repo| !repo.is_empty())
        .collect();
    let mut scheme_repos: HashMap<String, String> = HashMap::new();
    for (path, _) in rows {
        if !path_has_worktree_group(Path::new(path)) {
            continue;
        }
        let Some(name) = Path::new(path).file_name().and_then(|s| s.to_str()) else { continue };
        if worktree_name_parts(name).is_none() {
            continue;
        }
        if let Some(repo) = worktree_repo(Path::new(path)) {
            if let Some(target) = canonical.get(&repo) {
                scheme_repos.insert(repo, target.clone());
            }
        }
    }
    let _ = worktree_named;
    let mut ambiguous = Vec::new();
    for scope in fact_scopes {
        if aliases.contains_key(scope) {
            continue;
        }
        let Some(slug) = scope.strip_prefix("project:") else { continue };
        if is_suffixed_scope(scope, slug) {
            continue;
        }
        let orphan_repo = slug
            .split_once("-worktrees-")
            .map(|(repo, _)| repo.to_owned())
            .or_else(|| {
                (scheme_repos.len() == 1 && worktree_name_parts(slug).is_some())
                    .then(|| scheme_repos.keys().next().cloned().unwrap_or_default())
            })
            .or_else(|| {
                (scheme_repos.len() > 1 && worktree_name_parts(slug).is_some())
                    .then(String::new)
            });
        let Some(repo) = orphan_repo else { continue };
        if repo.is_empty() {
            ambiguous.push(scope.clone());
            continue;
        }
        let target = canonical.get(&repo).or_else(|| scheme_repos.get(&repo));
        let Some(target) = target else { continue };
        if target == scope {
            continue;
        }
        report.push(ScopeAlias {
            from_scope: scope.clone(),
            to_scope: target.clone(),
            reason: format!("orphan worktree scope → Git common root ({repo})"),
            facts: facts_by_scope.get(scope).copied().unwrap_or(0),
        });
        aliases.insert(scope.clone(), target.clone());
    }
    for (from, to) in explicit {
        if from == to || !fact_scopes.contains(from) {
            continue;
        }
        if aliases.insert(from.clone(), to.clone()).is_none() {
            report.push(ScopeAlias {
                from_scope: from.clone(),
                to_scope: to.clone(),
                reason: "explicit --alias".to_owned(),
                facts: facts_by_scope.get(from).copied().unwrap_or(0),
            });
        }
    }
    report.sort_by(|a, b| a.from_scope.cmp(&b.from_scope));
    report.dedup_by(|a, b| a.from_scope == b.from_scope);
    ambiguous.sort();
    (aliases, removals, report, ambiguous)
}

/// `<purpose>-<hex>` naming used by Kode-managed worktree scopes.
fn worktree_name_parts(name: &str) -> Option<(&str, &str)> {
    let (purpose, hash) = name.rsplit_once('-')?;
    (!purpose.is_empty() && hash.len() >= 6 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some((purpose, hash))
}

/// Exact duplicates inside the destination scope are retired instead of
/// creating two approved copies of the same rule.
fn conflicts(rows: &[FactRow], aliases: &HashMap<String, String>) -> Vec<(String, String)> {
    let mut seen: HashMap<(String, String, String), String> = HashMap::new();
    for row in rows.iter().filter(|r| !r.deprecated && !aliases.contains_key(&r.scope)) {
        let key = (
            row.scope.clone(),
            normalize_text(&row.body),
            normalize_paths(&row.applies_to).join("\u{1f}"),
        );
        seen.entry(key).or_insert_with(|| row.id.clone());
    }
    let mut claimed = seen.clone();
    let mut out = Vec::new();
    for row in rows.iter().filter(|r| !r.deprecated) {
        let Some(target) = aliases.get(&row.scope) else { continue };
        let key = (
            target.clone(),
            normalize_text(&row.body),
            normalize_paths(&row.applies_to).join("\u{1f}"),
        );
        if let Some(existing) = claimed.get(&key) {
            if existing != &row.id {
                out.push((row.id.clone(), existing.clone()));
            }
        } else {
            claimed.insert(key, row.id.clone());
        }
    }
    out
}

/// Public entry point: preview (`--dry-run`) or apply an idempotent scope merge.
pub fn migrate_scopes(
    root: &Path,
    dry_run: bool,
    with_metadata: bool,
    explicit: &[(String, String)],
) -> Result<MigrationReport> {
    let mut store = MemoryStore::open(root)?;
    let registry = registry_db(root)?;
    let rows = registry_rows(&registry)?;
    let facts = fact_rows(&store)?;
    let mut facts_by_scope: HashMap<String, usize> = HashMap::new();
    for fact in &facts {
        *facts_by_scope.entry(fact.scope.clone()).or_default() += 1;
    }
    let fact_scopes: HashSet<String> = facts.iter().map(|f| f.scope.clone()).collect();
    let (aliases, removals, alias_report, ambiguous) =
        alias_plan(&rows, &fact_scopes, &facts_by_scope, explicit);
    let duplicates = conflicts(&facts, &aliases);
    let mut report = MigrationReport {
        aliases: alias_report,
        registry_removals: removals,
        conflicts: duplicates
            .iter()
            .map(|(id, existing)| format!("{id} duplicates {existing}"))
            .collect(),
        ambiguous_scopes: ambiguous,
        dry_run,
        ..Default::default()
    };
    report.facts_moved = facts
        .iter()
        .filter(|f| aliases.contains_key(&f.scope) && !duplicates.iter().any(|(id, _)| id == &f.id))
        .count();
    report.facts_deprecated = duplicates.len();
    if with_metadata {
        report.metadata = backfill_plan(&store);
    }
    if dry_run {
        return Ok(report);
    }
    for (id, existing) in &duplicates {
        store.deprecate(id, &format!("duplicate of {existing} after scope merge"))?;
    }
    if !aliases.is_empty() {
        store.route_ownership(|author, _session, scope| {
            (
                author.to_owned(),
                aliases.get(scope).cloned().unwrap_or_else(|| scope.to_owned()),
            )
        })?;
    }
    for (path, scope) in &rows {
        if aliases.contains_key(scope) {
            registry.execute("DELETE FROM projects WHERE path = ?1 AND scope = ?2", params![path, scope])?;
        }
    }
    if !report.metadata.is_empty() {
        apply_metadata(&mut store, &report.metadata)?;
    }
    Ok(report)
}

// ─── Metadata backfill ────────────────────────────────────────────────────

const PATH_EXTENSIONS: &[&str] = &[
    ".rs", ".js", ".jsx", ".ts", ".tsx", ".svelte", ".vue", ".css", ".html", ".json",
    ".toml", ".yaml", ".yml", ".md", ".py", ".go", ".java", ".kt", ".swift", ".dart",
    ".sh", ".sql", ".c", ".cc", ".cpp", ".h", ".hpp", ".ps1", ".cmd", ".ipynb",
];
const STRUCTURAL_DIRS: &[&str] = &[
    "crates", "apps", "packages", "integrations", "src", "tests", "docs", "deploy", "scripts",
];

fn clean_path(raw: &str) -> Option<String> {
    let mut path = raw.trim().trim_matches(|c| c == '`' || c == '\'' || c == '"').trim().to_owned();
    if path.is_empty() || path.len() > 512 || path.chars().any(char::is_control) {
        return None;
    }
    if path.contains("://") || path.starts_with('$') || path.contains(['{', '}', '<', '>']) {
        return None;
    }
    if let Some(index) = path.rfind(':') {
        let suffix = &path[index + 1..];
        if suffix.bytes().all(|b| b.is_ascii_digit()) {
            path.truncate(index);
        }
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
    if !path.contains('/') && !looks_like_file {
        return None;
    }
    if path.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return None;
    }
    if globset::Glob::new(&path).is_err() {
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
        let file = PATH_EXTENSIONS.iter().any(|ext| path.to_lowercase().ends_with(ext));
        let pattern = if file { path.clone() } else { format!("{path}/**") };
        if patterns.len() < 16 && !patterns.contains(&pattern) && globset::Glob::new(&pattern).is_ok() {
            patterns.push(pattern);
        }
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    for path in &paths {
        let parts: Vec<&str> = path.split('/').collect();
        if parts.is_empty() {
            continue;
        }
        let depth = if STRUCTURAL_DIRS.contains(&parts[0]) && parts.len() > 2 { 2 } else { 1 };
        let subsystem = parts[..depth.min(parts.len())].join("/");
        *counts.entry(subsystem).or_default() += 1;
    }
    let subsystem = counts
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.len().cmp(&a.0.len())))
        .map(|(name, _)| name.chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    (patterns, subsystem)
}

fn backfill_plan(store: &MemoryStore) -> Vec<MetadataBackfill> {
    let mut out = Vec::new();
    let mut stmt = store
        .conn
        .prepare(
            "SELECT id, body, evidence, applies_to, subsystem FROM facts
             WHERE deprecated = 0 AND (applies_to = '[]' OR subsystem IS NULL) ORDER BY id",
        )
        .expect("metadata query");
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .expect("metadata rows")
        .filter_map(Result::ok)
        .collect::<Vec<_>>();
    for (id, body, evidence, applies_to, subsystem) in rows {
        let evidence: Vec<String> = serde_json::from_str(&evidence).unwrap_or_default();
        let (derived, derived_subsystem) = derive_path_metadata(&body, &evidence);
        let current: Vec<String> = serde_json::from_str(&applies_to).unwrap_or_default();
        let new_patterns = if current.is_empty() { derived } else { Vec::new() };
        let new_subsystem = if subsystem.is_none() { derived_subsystem } else { None };
        if new_patterns.is_empty() && new_subsystem.is_none() {
            continue;
        }
        out.push(MetadataBackfill {
            id,
            applies_to: new_patterns,
            subsystem: new_subsystem,
        });
    }
    out
}

fn apply_metadata(store: &mut MemoryStore, plans: &[MetadataBackfill]) -> Result<()> {
    let _lock = store.lock_vault()?;
    for plan in plans {
        let Some(path) = store.resolve_fact_path(&plan.id) else { continue };
        let mut fact = Fact::from_markdown(&std::fs::read_to_string(&path)?)?;
        if fact.meta.id != plan.id {
            continue;
        }
        if !plan.applies_to.is_empty() {
            fact.meta.applies_to = plan.applies_to.clone();
        }
        if let Some(subsystem) = &plan.subsystem {
            fact.meta.subsystem = Some(subsystem.clone());
        }
        store.commit_to_facts(&fact)?;
    }
    Ok(())
}

/// Public entry point for the standalone metadata backfill command.
pub fn backfill_metadata(root: &Path, dry_run: bool) -> Result<MigrationReport> {
    let mut store = MemoryStore::open(root)?;
    let metadata = backfill_plan(&store);
    let report = MigrationReport {
        metadata: metadata.clone(),
        dry_run,
        ..Default::default()
    };
    if !dry_run {
        apply_metadata(&mut store, &metadata)?;
    }
    Ok(report)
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
        assert!(derive_path_metadata("纯文本结论，没有路径。", &[]).0.is_empty());
    }

    #[test]
    fn suffixed_checkout_scopes_are_never_aliases() {
        let hash = stable_hash("/some/checkout");
        assert!(is_suffixed_scope(&format!("project:kode-{hash}"), "kode"));
        assert!(!is_suffixed_scope("project:kode", "kode"));
        assert!(!is_suffixed_scope("project:kode-fix-recall-1a2b3c", "kode"));
    }
}
