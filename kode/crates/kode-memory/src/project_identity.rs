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
use std::path::{Component, Path, PathBuf};

/// Opt-in marker for an explicitly isolated subproject inside a repository.
pub const SCOPE_MARKER: &str = ".kode-memory-scope";

/// Kode-managed and conventional `git worktree` layouts keep every linked
/// checkout below `<base>/worktrees/<repo>/<worktree>`.
const WORKTREE_GROUP: &str = "worktrees";

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_owned())
}

/// Resolve the shared `.git` admin directory from a `gitdir:` pointer file.
/// Returns the primary checkout root, which is the parent of the common dir.
/// Pure file reads: no shell, no network, no `git` binary required.
fn linked_primary(checkout: &Path, dotgit: &Path) -> Option<PathBuf> {
    let pointer = std::fs::read_to_string(dotgit).ok()?;
    let admin = checkout.join(pointer.trim().strip_prefix("gitdir:")?.trim());
    let admin = canonical(&admin);
    let common = std::fs::read_to_string(admin.join("commondir"))
        .ok()
        .map(|text| admin.join(text.trim()))
        // A worktree admin dir without commondir still lives in <common>/worktrees.
        .or_else(|| admin.parent().and_then(Path::parent).map(Path::to_owned))
        .unwrap_or_else(|| admin.clone());
    let common = canonical(&common);
    if common.file_name()? != ".git"
        && !admin
            .parent()
            .is_some_and(|worktrees| worktrees == common.join("worktrees"))
    {
        return None;
    }
    common.parent().map(Path::to_owned)
}

/// Nearest Git common root (the primary checkout) for `cwd`. The first `.git`
/// boundary wins so nested repositories never inherit a parent's identity.
pub fn git_common_root(cwd: &Path) -> Option<PathBuf> {
    for ancestor in canonical(cwd).ancestors() {
        let dotgit = ancestor.join(".git");
        if dotgit.is_file() {
            return linked_primary(ancestor, &dotgit);
        }
        if dotgit.is_dir() {
            return Some(ancestor.to_owned());
        }
    }
    None
}

/// Map a linked checkout to the same relative location in its primary repo.
/// Stop at the first Git boundary so nested repos do not inherit a parent's
/// identity. No shell or network access is needed for this resolution.
fn checkout_location(cwd: &Path) -> (PathBuf, Option<PathBuf>) {
    let cwd = canonical(cwd);
    for ancestor in cwd.ancestors() {
        let dotgit = ancestor.join(".git");
        if !dotgit.exists() {
            continue;
        }
        if dotgit.is_file() {
            if let Some(primary) = linked_primary(ancestor, &dotgit) {
                let path = primary.join(cwd.strip_prefix(ancestor).expect("ancestor"));
                return (path, Some(primary));
            }
        }
        break;
    }
    (cwd, None)
}

/// Detect `<base>/worktrees/<repo>/<worktree>[/...]` even when the `.git` file
/// was removed by a worktree lifecycle (Kode-managed worktrees) or is stale.
/// Returns the stable group path and the repository slug.
pub fn worktree_group(cwd: &Path) -> Option<(PathBuf, String)> {
    let absolute = canonical(cwd);
    let components: Vec<Component<'_>> = absolute.components().collect();
    for (i, component) in components.iter().enumerate() {
        if component.as_os_str() != WORKTREE_GROUP || i + 2 >= components.len() {
            continue;
        }
        let repo = components[i + 1].as_os_str().to_str()?.to_owned();
        if repo.is_empty() {
            continue;
        }
        let mut group = PathBuf::new();
        for part in &components[..=i + 1] {
            group.push(part.as_os_str());
        }
        return Some((group, repo));
    }
    None
}

pub fn path_has_worktree_group(path: &Path) -> bool {
    path.components()
        .any(|component| component.as_os_str() == WORKTREE_GROUP)
}

/// Nearest ancestor with an explicit isolation marker, bounded by the Git root.
fn explicit_scope_root(location: &Path, git_root: Option<&Path>) -> Option<PathBuf> {
    for ancestor in location.ancestors() {
        if ancestor.join(SCOPE_MARKER).is_file() {
            return Some(ancestor.to_owned());
        }
        if Some(ancestor) == git_root {
            break;
        }
    }
    None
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

fn registry_rows(db: &Connection) -> Result<Vec<(String, String)>> {
    let mut stmt = db.prepare("SELECT path, scope FROM projects")?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Canonical scope already bound to a regular checkout of `repo`.
fn canonical_scope_for_repo(db: &Connection, repo: &str) -> Result<Option<String>> {
    let wanted = format!("project:{repo}");
    let mut best: Option<(bool, usize, String)> = None;
    for (path, scope) in registry_rows(db)? {
        let p = Path::new(&path);
        if path_has_worktree_group(p)
            || p.file_name().and_then(|s| s.to_str()) != Some(repo)
        {
            continue;
        }
        let candidate = (scope == wanted, path.len(), scope);
        if best
            .as_ref()
            .is_none_or(|(exact, len, _)| candidate.0 > *exact || (candidate.0 == *exact && candidate.1 < *len))
        {
            best = Some(candidate);
        }
    }
    Ok(best.map(|(_, _, scope)| scope))
}

/// Scope bound to a worktree *group* path (one stable row for all worktrees).
fn worktree_group_scope_for_repo(db: &Connection, repo: &str) -> Result<Option<String>> {
    let wanted = format!("project:{repo}");
    for (path, scope) in registry_rows(db)? {
        if !path_has_worktree_group(Path::new(&path)) {
            continue;
        }
        if let Some((_, slug)) = worktree_group(Path::new(&path).parent().unwrap_or(Path::new(""))) {
            if slug == repo && scope == wanted {
                return Ok(Some(scope));
            }
        }
        let p = Path::new(&path);
        if p.file_name().and_then(|s| s.to_str()) == Some(repo) && scope == wanted {
            return Ok(Some(scope));
        }
    }
    Ok(None)
}

/// Legacy inner bindings (from the old Cargo workspace split) and per-worktree
/// bindings must never win over the Git common root. Only a marker-backed
/// subproject, the root itself, or a non-Git cwd may short-circuit.
fn existing_binding(
    db: &Connection,
    location: &Path,
    git_root: Option<&Path>,
    anchor: &Path,
) -> Result<Option<String>> {
    for ancestor in location.ancestors() {
        let key = ancestor.to_str().context("non-UTF8 project path")?;
        if let Some(scope) = lookup(db, key)? {
            if ancestor == anchor
                || ancestor.join(SCOPE_MARKER).is_file()
                || (git_root.is_none() && ancestor == location)
            {
                return Ok(Some(scope));
            }
        }
        if Some(ancestor) == git_root || (git_root.is_none() && ancestor == location) {
            break;
        }
    }
    Ok(None)
}

fn bind(db: &Connection, path: &Path, slug: &str) -> Result<String> {
    let key = path.to_str().context("non-UTF8 project path")?;
    if let Some(scope) = lookup(db, key)? {
        return Ok(scope);
    }
    if let Some(scope) = worktree_group_scope_for_repo(db, slug)? {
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
    let (location, primary) = checkout_location(cwd);
    let git_root = primary.or_else(|| git_common_root(&location));
    let group = worktree_group(cwd);
    let private = memory_root.join(".kode");
    std::fs::create_dir_all(&private)?;
    let db = Connection::open(private.join("projects.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects (
             path TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE
         )",
    )?;

    let marker = explicit_scope_root(&location, git_root.as_deref());
    let anchor = marker
        .as_deref()
        .or(git_root.as_deref())
        .unwrap_or(&location)
        .to_owned();
    if let Some(scope) = existing_binding(&db, &location, git_root.as_deref(), &anchor)? {
        return Ok(Some(scope));
    }

    // A worktree whose `.git` file was cleaned still belongs to its primary
    // repository. Prefer the canonical checkout's scope and never create a
    // per-worktree scope row.
    if let Some((group_path, repo)) = &group {
        if let Some(scope) = canonical_scope_for_repo(&db, repo)? {
            return Ok(Some(scope));
        }
        if let Some(root) = git_root.as_deref() {
            if let Some(scope) = lookup(&db, root.to_str().context("non-UTF8 project path")?)? {
                return Ok(Some(scope));
            }
        }
        return Ok(Some(bind(&db, group_path, repo)?));
    }

    let slug = marker
        .as_deref()
        .and_then(marker_slug)
        .or_else(|| {
            anchor
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
        })
        .context("no project name")?;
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
        let worktree = tmp
            .path()
            .join("cache/kode/worktrees/mono/kode-old-ffeedd");
        std::fs::create_dir_all(primary.join(".git")).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        assert_eq!(
            project_scope(&root, &primary).unwrap().as_deref(),
            Some("project:mono")
        );
        let db = Connection::open(root.join(".kode/projects.sqlite")).unwrap();
        db.execute(
            "INSERT INTO projects(path, scope) VALUES (?1, ?2)",
            params![
                worktree.to_str().unwrap(),
                "project:kode-old-ffeedd"
            ],
        )
        .unwrap();
        assert_eq!(
            project_scope(&root, &worktree).unwrap().as_deref(),
            Some("project:mono")
        );
    }
}
