//! Private, per-vault binding from workspace locations to readable project scopes.
//! Existing names belong to the first checkout seen. A different checkout with
//! the same basename gets a stable suffix, even if the first one is now closed.
//! The registry is independent from the rebuildable search index and never synced.
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};

/// Map a linked checkout to the same relative location in its primary repo.
/// Stop at the first Git boundary so nested repos do not inherit a parent's
/// identity. No shell or network access is needed for this resolution.
fn checkout_location(cwd: &Path) -> (PathBuf, Option<PathBuf>) {
    let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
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

fn linked_primary(checkout: &Path, dotgit: &Path) -> Option<PathBuf> {
    let pointer = std::fs::read_to_string(dotgit).ok()?;
    let admin = checkout.join(pointer.trim().strip_prefix("gitdir:")?.trim());
    let common = std::fs::read_to_string(admin.join("commondir")).ok()?;
    let common = admin.join(common.trim()).canonicalize().ok()?;
    if common.file_name()? != ".git"
        || admin.canonicalize().ok()?.parent()? != common.join("worktrees")
    {
        return None;
    }
    common.parent().map(Path::to_owned)
}

fn workspace_boundary(path: &Path) -> bool {
    path.join(".specops/specs").is_dir()
        || path.join("go.work").is_file()
        || std::fs::read_to_string(path.join("Cargo.toml"))
            .is_ok_and(|text| text.lines().any(|line| line.trim() == "[workspace]"))
}

/// Fail closed to shared-only memory if no workspace can be identified. Do not
/// infer a project from a tool argument or from the memory server's own path.
pub fn project_scope(memory_root: &Path, cwd: &Path) -> Result<Option<String>> {
    if !cwd.is_absolute() || cwd.file_name().is_none() {
        return Ok(None);
    }
    let (location, primary) = checkout_location(cwd);
    let private = memory_root.join(".kode");
    std::fs::create_dir_all(&private)?;
    let db = Connection::open(private.join("projects.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects (
             path TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE
         )",
    )?;
    let lookup = |key: &str| {
        db.query_row("SELECT scope FROM projects WHERE path = ?1", [key], |row| {
            row.get::<_, String>(0)
        })
        .optional()
    };
    // A repository can contain multiple Kode workspaces. Follow the nearest
    // existing binding, stopping at a nested Git or workspace boundary. Without
    // a binding a regular checkout retains the historical cwd basename.
    let mut path = primary.as_deref().unwrap_or(&location);
    let repository = location.ancestors().find(|a| a.join(".git").exists());
    for ancestor in location.ancestors() {
        if let Some(scope) = lookup(ancestor.to_str().context("non-UTF8 project path")?)? {
            return Ok(Some(scope));
        }
        if workspace_boundary(ancestor) {
            path = ancestor;
            break;
        }
        if repository.is_none_or(|root| root == ancestor) {
            break;
        }
    }
    let Some(slug) = path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(None);
    };
    let key = path.to_str().context("non-UTF8 project path")?;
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
        if let Some(scope) = lookup(key)? {
            return Ok(Some(scope));
        }
    }
    anyhow::bail!("Unable to bind a unique project scope")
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
    fn nearest_workspace_wins_and_nested_repo_stops_inheritance() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vault-root");
        let mono = tmp.path().join("mono");
        let workspace = mono.join("kode");
        let module = workspace.join("crates/memory");
        let nested = module.join("other");
        std::fs::create_dir_all(mono.join(".git")).unwrap();
        std::fs::create_dir_all(nested.join(".git")).unwrap();
        std::fs::write(workspace.join("Cargo.toml"), "[workspace]\n").unwrap();
        assert_eq!(
            project_scope(&root, &mono).unwrap().as_deref(),
            Some("project:mono")
        );
        assert_eq!(
            project_scope(&root, &module).unwrap().as_deref(),
            Some("project:kode")
        );
        assert_eq!(
            project_scope(&root, &nested).unwrap().as_deref(),
            Some("project:other")
        );
        std::fs::remove_file(workspace.join("Cargo.toml")).unwrap();
        assert_eq!(
            project_scope(&root, &module).unwrap().as_deref(),
            Some("project:kode")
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
}
