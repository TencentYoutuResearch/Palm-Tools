//! Private, per-vault binding from Git common roots to readable project scopes.
//!
//! A checkout, every one of its linked worktrees and all of their subdirectories
//! share one project scope. Cargo/Go workspace markers inside a repository are
//! deliberately *not* boundaries: they used to split one repository into two
//! mutually invisible memory pools. A subdirectory only becomes its own project
//! when it carries an explicit `.kode-memory-scope` marker file.
//!
//! Existing names belong to the first checkout seen. A different checkout with
//! the same basename gets a stable suffix. The registry is independent from the
//! rebuildable search index and never synced.
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};

/// Opt-in marker for an explicitly isolated subproject inside a repository.
pub const SCOPE_MARKER: &str = ".kode-memory-scope";

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_owned())
}

/// Resolve the shared `.git` admin directory from a `gitdir:` pointer file.
/// Returns the primary checkout root, which is the parent of the common dir.
/// Pure file reads: no shell, no network, no `git` binary required.
fn linked_primary(checkout: &Path, dotgit: &Path) -> Option<PathBuf> {
    let pointer = std::fs::read_to_string(dotgit).ok()?;
    let admin = checkout.join(pointer.trim().strip_prefix("gitdir:")?.trim());
    let admin = admin.canonicalize().ok()?;
    let common = admin
        .join(
            std::fs::read_to_string(admin.join("commondir"))
                .ok()?
                .trim(),
        )
        .canonicalize()
        .ok()?;
    if common.file_name()? != ".git" || admin.parent()? != common.join("worktrees") {
        return None;
    }
    // A copied .git file must not silently join a different checkout.
    if let Ok(backlink) = std::fs::read_to_string(admin.join("gitdir")) {
        if admin.join(backlink.trim()).canonicalize().ok()? != dotgit {
            return None;
        }
    }
    common.parent().map(Path::to_owned)
}

fn checkout(cwd: &Path) -> Option<(&Path, PathBuf)> {
    for dir in cwd.ancestors() {
        let dotgit = dir.join(".git");
        if dotgit.symlink_metadata().is_ok() {
            // A submodule or a broken gitfile is still an isolation boundary.
            let primary = if dotgit.is_file() {
                linked_primary(dir, &dotgit)
            } else {
                None
            };
            return Some((dir, primary.unwrap_or_else(|| dir.to_owned())));
        }
    }
    None
}

pub fn git_common_root(cwd: &Path) -> Option<PathBuf> {
    checkout(&canonical(cwd)).map(|(_, root)| root)
}

/// Resolve the nearest boundary in either checkout. A worktree-only marker
/// stays local until a corresponding marker exists in the primary checkout.
fn scope_anchor(location: &Path) -> Option<PathBuf> {
    let git = checkout(location);
    for dir in location.ancestors() {
        if let Some((root, primary)) = &git {
            let mapped = if dir == *root {
                primary.clone()
            } else {
                primary.join(dir.strip_prefix(root).ok()?)
            };
            if mapped.join(SCOPE_MARKER).is_file() {
                return Some(mapped);
            }
            if dir == *root && !dir.join(SCOPE_MARKER).is_file() {
                return Some(primary.clone());
            }
        }
        if dir.join(SCOPE_MARKER).is_file() {
            return Some(dir.to_owned());
        }
    }
    None
}

/// Only recognize the Kode-managed layout for a checkout missing its gitfile.
/// Codex worktrees use an opaque ID in the parent directory.
pub fn worktree_group(cwd: &Path) -> Option<(PathBuf, String)> {
    for dir in cwd.ancestors() {
        let group = dir.parent()?;
        let Some(base) = group.parent() else { continue };
        if base.ends_with("kode/worktrees") && managed_name(dir.file_name()?.to_str()?) {
            return Some((group.to_owned(), group.file_name()?.to_str()?.to_owned()));
        }
    }
    None
}

pub fn path_has_worktree_group(path: &Path) -> bool {
    worktree_group(path).is_some()
}

pub(crate) fn managed_name(name: &str) -> bool {
    name.rsplit_once('-').is_some_and(|(purpose, hash)| {
        purpose.starts_with("kode-")
            && hash.len() >= 6
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

/// Optional slug inside the marker file; otherwise the directory basename is used.
fn marker_slug(path: &Path) -> Option<String> {
    std::fs::read_to_string(path.join(SCOPE_MARKER))
        .ok()
        .and_then(|text| {
            text.lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !line.starts_with('#'))
                .map(|line| {
                    line.chars()
                        .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
                        .collect::<String>()
                })
        })
        .filter(|slug| !slug.is_empty())
}

fn lookup(db: &Connection, key: &str) -> Result<Option<String>> {
    db.query_row("SELECT scope FROM projects WHERE path = ?1", [key], |row| {
        row.get::<_, String>(0)
    })
    .optional()
    .map_err(Into::into)
}

pub(crate) fn registry_rows(db: &Connection) -> Result<Vec<(String, String)>> {
    let mut stmt = db.prepare("SELECT path, scope FROM projects ORDER BY path")?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub(crate) fn read_registry(root: &Path) -> Result<Vec<(String, String)>> {
    let path = root.join(".kode/projects.sqlite");
    if !path.try_exists()? {
        return Ok(Vec::new());
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(Vec::new());
    }
    registry_rows(&db)
}

fn managed_target<'a>(rows: &'a [(String, String)], repo: &str) -> Option<&'a str> {
    let mut candidates = rows.iter().filter(|(path, scope)| {
        let p = Path::new(path);
        scope.starts_with("project:")
            && p.file_name().is_some_and(|s| s == repo)
            && p.join(".git").is_dir()
    });
    let (_, scope) = candidates.next()?;
    candidates.next().is_none().then_some(scope.as_str())
}

/// A legacy binding can follow an existing Git checkout, never a name match.
/// Only owner maintenance may also consider a cleaned Kode-managed worktree.
pub(crate) fn alias_target<'a>(
    rows: &'a [(String, String)],
    path: &Path,
    allow_cleaned: bool,
) -> Option<&'a str> {
    if !path.is_absolute() || !path.is_dir() || path.canonicalize().ok()? != path {
        return None;
    }
    if let Some(anchor) = scope_anchor(path) {
        if anchor == path || !anchor.join(".git").is_dir() || anchor.join(SCOPE_MARKER).is_file() {
            return None;
        }
        return rows
            .iter()
            .find(|(key, scope)| Path::new(key) == anchor && scope.starts_with("project:"))
            .map(|(_, scope)| scope.as_str());
    }
    if allow_cleaned {
        let (_, repo) = worktree_group(path)?;
        return managed_target(rows, &repo);
    }
    None
}

/// The bridge may know a checkout name from session metadata or its worktree
/// ledger. Only the private path binding can establish ownership of its facts.
pub fn verified_project_aliases(root: &Path) -> Result<Vec<(String, String)>> {
    let rows = read_registry(root)?;
    let mut aliases = Vec::new();
    for (path, alias) in &rows {
        if alias.starts_with("project:") {
            if let Some(target) = alias_target(&rows, Path::new(path), false) {
                if alias != target {
                    aliases.push((alias.clone(), target.to_owned()));
                }
            }
        }
    }
    Ok(aliases)
}

/// Include legacy subdirectory facts for read access until an owner migrates.
/// Never expand shared/bot scopes or infer aliases from the public fact text.
pub(crate) fn read_scopes(root: &Path, scopes: &[String]) -> Vec<String> {
    if !scopes.iter().any(|s| s.starts_with("project:")) {
        return scopes.to_owned();
    }
    let mut visible = Vec::new();
    let aliases = verified_project_aliases(root).unwrap_or_default();
    for scope in scopes {
        visible.push(scope.clone());
        for (alias, target) in &aliases {
            if target == scope && !scopes.contains(alias) {
                visible.push(alias.clone());
            }
        }
    }
    visible
}

fn project_slug(anchor: &Path) -> Option<String> {
    marker_slug(anchor)
        .or_else(|| anchor.file_name()?.to_str().map(str::to_owned))
        .filter(|s| !s.trim().is_empty())
}

/// Look up a concrete registered boundary without guessing from a worktree name.
pub fn registered_boundary(root: &Path, cwd: &Path) -> Result<Option<(PathBuf, String)>> {
    let location = canonical(cwd);
    let anchor = scope_anchor(&location).unwrap_or(location);
    Ok(read_registry(root)?.into_iter()
        .find(|(path, _)| Path::new(path) == anchor)
        .map(|(_, scope)| (anchor, scope)))
}

/// Shadow comparisons only consult existing bindings and never claim a slug.
pub fn registered_scope(root: &Path, cwd: &Path) -> Result<Option<String>> {
    let location = canonical(cwd);
    let rows = read_registry(root)?;
    let anchor = match scope_anchor(&location) {
        Some(anchor) => anchor,
        None => {
            if let Some((_, repo)) = worktree_group(&location) {
                return Ok(managed_target(&rows, &repo).map(str::to_owned));
            }
            location
        }
    };
    Ok(rows.into_iter().find(|(path, _)| Path::new(path) == anchor).map(|(_, scope)| scope))
}

/// Read-only display hint. Rendering a prompt should not itself claim a name.
pub(crate) fn project_hint(memory_root: &Path, cwd: &Path) -> Option<String> {
    cwd.file_name()?;
    let location = canonical(cwd);
    let rows = read_registry(memory_root).unwrap_or_default();
    let anchor = match scope_anchor(&location) {
        Some(anchor) => anchor,
        None => {
            if let Some((_, repo)) = worktree_group(&location) {
                return managed_target(&rows, &repo).map(str::to_owned);
            }
            location
        }
    };
    if let Some((_, scope)) = rows.iter().find(|(path, _)| Path::new(path) == anchor) {
        return Some(scope.clone());
    }
    Some(format!("project:{}", project_slug(&anchor)?))
}

fn bind(db: &Connection, path: &Path, slug: &str) -> Result<String> {
    let key = path.to_str().context("non-UTF8 project path")?;
    if let Some(scope) = lookup(db, key)? {
        return Ok(scope);
    }
    // The UNIQUE constraint, not the suffix, arbitrates concurrent claims.
    // Never expose an absolute project path in a synced fact's scope.
    let suffix = key.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    for scope in [
        format!("project:{slug}"),
        format!("project:{slug}-{suffix:016x}"),
    ] {
        db.execute(
            "INSERT OR IGNORE INTO projects(path, scope) VALUES (?1, ?2)",
            params![key, scope],
        )?;
        if let Some(scope) = lookup(db, key)? {
            return Ok(scope);
        }
    }
    anyhow::bail!("Unable to bind a unique project scope")
}

/// Fail closed to shared-only memory if no workspace can be identified. Do not
/// infer a project from a tool argument or from the memory server's own path.
pub fn project_scope(memory_root: &Path, cwd: &Path) -> Result<Option<String>> {
    if !cwd.is_absolute() || cwd.file_name().is_none() {
        return Ok(None);
    }
    let location = canonical(cwd);
    let private = memory_root.join(".kode");
    std::fs::create_dir_all(&private)?;
    let db = Connection::open(private.join("projects.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects (
             path TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE
         )",
    )?;

    let anchor = match scope_anchor(&location) {
        Some(anchor) => anchor,
        None => {
            if let Some((_, repo)) = worktree_group(&location) {
                return Ok(managed_target(&registry_rows(&db)?, &repo).map(str::to_owned));
            }
            location
        }
    };
    let slug = project_slug(&anchor).context("no project name")?;
    Ok(Some(bind(&db, &anchor, &slug)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_survive_reopen_and_distinguish_same_named_checkouts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let a = tmp.path().join("team-a/demo");
        let b = tmp.path().join("team-b/demo");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let first = project_scope(&root, &a).unwrap().unwrap();
        let second = project_scope(&root, &b).unwrap().unwrap();
        assert_eq!(first, "project:demo");
        assert_ne!(first, second);
        assert_eq!(project_scope(&root, &b).unwrap(), Some(second));
        assert_eq!(project_scope(&root, &a).unwrap(), Some(first));
        assert_eq!(project_scope(&root, Path::new("")).unwrap(), None);
    }

    #[test]
    fn git_common_root_wins_over_cargo_workspace_and_nested_repo_stops_inheritance() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let mono = tmp.path().join("mono");
        let workspace = mono.join("kode");
        let module = workspace.join("crates/memory");
        let nested = module.join("other");
        std::fs::create_dir_all(mono.join(".git")).unwrap();
        std::fs::create_dir_all(nested.join(".git")).unwrap();
        std::fs::create_dir_all(&module).unwrap();
        std::fs::write(workspace.join("Cargo.toml"), "[workspace]\n").unwrap();
        for path in [&mono, &workspace, &module] {
            assert_eq!(
                project_scope(&root, path).unwrap().as_deref(),
                Some("project:mono"),
                "{path:?}"
            );
        }
        assert_eq!(
            project_scope(&root, &nested).unwrap().as_deref(),
            Some("project:other")
        );
    }

    #[test]
    fn explicit_marker_is_the_only_subproject_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let mono = tmp.path().join("mono");
        let sub = mono.join("crates/kernel");
        std::fs::create_dir_all(mono.join(".git")).unwrap();
        std::fs::create_dir_all(sub.join("src")).unwrap();
        assert_eq!(
            project_scope(&root, &sub).unwrap().as_deref(),
            Some("project:mono")
        );
        std::fs::write(sub.join(SCOPE_MARKER), "kernel\n").unwrap();
        assert_eq!(
            project_scope(&root, &sub.join("src")).unwrap().as_deref(),
            Some("project:kernel")
        );
        assert_eq!(
            project_scope(&root, &mono).unwrap().as_deref(),
            Some("project:mono")
        );
    }

    #[test]
    fn nested_worktree_uses_primary_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let primary = tmp.path().join("primary");
        let linked = tmp.path().join("checkout");
        let admin = primary.join(".git/worktrees/checkout");
        std::fs::create_dir_all(&admin).unwrap();
        std::fs::create_dir_all(linked.join("src")).unwrap();
        std::fs::write(admin.join("commondir"), "../..\n").unwrap();
        std::fs::write(
            linked.join(".git"),
            "gitdir: ../primary/.git/worktrees/checkout\n",
        )
        .unwrap();
        assert_eq!(
            project_scope(&root, &linked.join("src"))
                .unwrap()
                .as_deref(),
            Some("project:primary")
        );
        assert_eq!(
            project_scope(&root, &primary).unwrap().as_deref(),
            Some("project:primary")
        );
    }

    #[test]
    fn kode_managed_worktree_without_git_file_normalizes_to_primary() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let primary = tmp.path().join("repo/mono");
        let group = tmp.path().join("cache/kode/worktrees/mono");
        let worktree = group.join("kode-fix-recall-1a2b3c");
        let nested = worktree.join("crates/memory");
        std::fs::create_dir_all(primary.join(".git")).unwrap();
        std::fs::create_dir_all(&nested).unwrap();
        assert_eq!(
            project_scope(&root, &primary).unwrap().as_deref(),
            Some("project:mono")
        );
        for path in [&worktree, &nested] {
            assert_eq!(registered_boundary(&root, path).unwrap(), None);
            assert_eq!(
                project_scope(&root, path).unwrap().as_deref(),
                Some("project:mono"),
                "{path:?}"
            );
        }
        let db = Connection::open(root.join(".kode/projects.sqlite")).unwrap();
        let rows = registry_rows(&db).unwrap();
        assert_eq!(rows.len(), 1, "no orphan worktree scope: {rows:?}");
    }

    #[test]
    fn stale_worktree_binding_never_leaks_an_orphan_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let primary = tmp.path().join("repo/mono");
        let worktree = tmp.path().join("cache/kode/worktrees/mono/kode-old-ffeedd");
        std::fs::create_dir_all(primary.join(".git")).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        assert_eq!(
            project_scope(&root, &primary).unwrap().as_deref(),
            Some("project:mono")
        );
        let db = Connection::open(root.join(".kode/projects.sqlite")).unwrap();
        db.execute(
            "INSERT INTO projects(path, scope) VALUES (?1, ?2)",
            params![worktree.to_str().unwrap(), "project:kode-old-ffeedd"],
        )
        .unwrap();
        assert_eq!(
            project_scope(&root, &worktree).unwrap().as_deref(),
            Some("project:mono")
        );
    }
}
