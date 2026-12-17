//! Only expired, read-only views can reuse status. Small checkouts must
//! prove freshness (including in-place edits); large ones go straight to Git.
use super::*;
use std::time::SystemTime;

#[derive(Default)]
pub(in crate::messaging::worktrees) struct ScanCaches {
    pub(in crate::messaging::worktrees) previous: HashMap<PathBuf, Status>,
}

#[derive(Clone, Debug)]
pub(in crate::messaging::worktrees) struct Status {
    since: SystemTime,
    observed: Instant,
    head: String,
    config: u64,
    paths: Arc<Vec<String>>,
}

pub(in crate::messaging::worktrees) fn status(
    cache: Option<&ScanCaches>,
    repo: &Repo,
    entry: &Listed,
) -> Arc<Vec<String>> {
    let read = || status_paths(&entry.path).map(Arc::new);
    let (Some(cache), Some(config)) = (cache, repo.status_config) else {
        return read().unwrap_or_default();
    };
    if let Some(old) = cache.previous.get(&entry.path) {
        if old.config == config && old.head == entry.head && unchanged(repo, entry, old) {
            // Never advance the watermark on a hit. Only Git establishes it.
            let _ = entry.status.set(old.clone());
            return old.paths.clone();
        }
    }
    let since = SystemTime::now();
    let observed = Instant::now();
    let Ok(paths) = read() else {
        return Arc::default();
    };
    let _ = entry.status.set(Status {
        since,
        observed,
        config,
        head: entry.head.clone(),
        paths: paths.clone(),
    });
    paths
}

#[cfg(not(unix))]
fn unchanged(_: &Repo, _: &Listed, _: &Status) -> bool {
    // No POSIX change time to verify writes that restore mtime.
    false
}

#[cfg(unix)]
const WALK_BUDGET: usize = 256;

#[cfg(unix)]
fn unchanged(repo: &Repo, entry: &Listed, old: &Status) -> bool {
    use std::os::unix::fs::MetadataExt;
    let age = old.observed.elapsed();
    let Ok(wall) = old.since.elapsed() else {
        return false;
    };
    if age > VIEW_TTL * 10 || wall.abs_diff(age) > Duration::from_secs(1) {
        return false;
    }
    let Ok(since) = old.since.duration_since(SystemTime::UNIX_EPOCH) else {
        return false;
    };
    let older = |m: &fs::Metadata| {
        // ctime also covers chmod, atomic replacement and restored mtimes.
        // Whole-second timestamps may come from a coarse filesystem.
        m.ctime_nsec() > 0
            && (m.ctime(), m.ctime_nsec()) < (since.as_secs() as i64, since.subsec_nanos() as i64)
            && m.modified().is_ok_and(|t| t < old.since)
    };
    let admin = if entry.path == repo.primary_path {
        repo.common_dir.clone()
    } else if let Some(admin) = removal::gitdir(&entry.path) {
        PathBuf::from(admin)
    } else {
        return false;
    };
    let common = &repo.common_dir;
    // Size is just a cost hint, never evidence of freshness. Skip even the
    // first read_dir for large tracked trees, and cap ignored/untracked trees.
    if !fs::symlink_metadata(admin.join("index")).is_ok_and(|m| {
        m.is_file() && m.len() <= (WALK_BUDGET * 64) as u64 && older(&m)
    }) {
        return false;
    }
    for path in [admin.join("HEAD"), entry.path.join(".git")] {
        if !fs::symlink_metadata(path).is_ok_and(|m| !m.is_symlink() && older(&m)) {
            return false;
        }
    }
    for path in [
        admin.join("config.worktree"),
        common.join("info/exclude"),
        common.join("info/attributes"),
        admin.join("info/sparse-checkout"),
    ] {
        match fs::symlink_metadata(&path) {
            Ok(m) if m.is_file() && older(&m) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Deleting an optional input changes its parent directory.
                // A linked admin directory usually has no info/ at all.
                let parent =
                    path.ancestors()
                        .skip(1)
                        .find_map(|dir| match fs::symlink_metadata(dir) {
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                            result => Some(result),
                        });
                if !parent.is_some_and(|m| m.is_ok_and(|m| m.is_dir() && older(&m))) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    let mut stack = vec![entry.path.clone()];
    let mut budget = WALK_BUDGET;
    while let Some(dir) = stack.pop() {
        if !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir() && older(&m)) {
            return false;
        }
        let Ok(children) = fs::read_dir(&dir) else {
            return false;
        };
        for child in children {
            if budget == 0 {
                return false;
            }
            budget -= 1;
            let Ok(child) = child else { return false };
            if child.file_name() == ".git" {
                if dir != entry.path {
                    return false; // submodule or embedded repository
                }
                continue;
            }
            let Ok(m) = child.metadata() else {
                return false;
            };
            if m.is_dir() {
                stack.push(child.path());
            } else if !older(&m) {
                return false;
            }
        }
    }
    true
}
