//! Deletion with an intent table and rename-aside (§5 of
//! `docs/arch/worktree-lifecycle.md`).
//!
//! Before Git is touched a `removals` ledger row records the checkout's
//! gitdir and HEAD. The directory is then renamed to `.kode-trash-<uuid>` on
//! the same volume, Git's registration is pruned, and only that recorded trash
//! directory is deleted. A crash at any point leaves the row behind; the next
//! `maintain` pass finishes the part where the directory was already moved.
use super::*;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct RemovalFailure {
    message: String,
    failed_at: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RemovalState {
    pub instance_id: Option<String>,
    pub failed: bool,
    pub failure: Option<String>,
    pub trash_path: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Removal {
    instance_id: Option<String>,
    path: String,
    repo_dir: String,
    use_store: bool,
    branch: Option<String>,
    head: Option<String>,
    gitdir: Option<String>,
    trash_path: Option<String>,
    force: bool,
    requested_at: u64,
    failure: Option<RemovalFailure>,
    attempts: u32,
}

impl Removal {
    fn git(&self, args: &[&str]) -> std::result::Result<String, String> {
        let admin = if self.use_store { store_git } else { git };
        admin(Path::new(&self.repo_dir), args).map_err(|error| error.to_string())
    }
}

/// How much a removal may throw away beyond the committed work.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Force {
    /// What git's plain `worktree remove` accepts: no uncommitted or ignored file.
    None,
    /// Ignored files too; uncommitted and unpushed work still keeps the worktree.
    Ignored,
    /// Everything in it.
    All,
}

fn record(ledger: &Value, path: &str) -> Option<Removal> {
    serde_json::from_value(ledger["removals"][path].clone())
        .ok()
        .filter(|r: &Removal| !r.path.is_empty())
}

fn put(ledger: &mut Value, intent: &Removal) {
    ledger["removals"][&intent.path] = serde_json::to_value(intent).unwrap_or_default();
}

pub(super) fn state_for(ledger: &Value, path: &str) -> Option<RemovalState> {
    let intent = record(ledger, path)?;
    Some(RemovalState {
        instance_id: intent.instance_id,
        failed: intent.failure.is_some(),
        failure: intent.failure.map(|f| f.message),
        trash_path: intent.trash_path,
    })
}

/// Paths a creation must not reuse: a removal still in flight (or its trash).
pub(super) fn reserved_paths(hub: &Hub) -> Result<HashSet<String>> {
    let (_, ledger) = read_ledger(hub)?;
    let mut paths = HashSet::new();
    for value in ledger["removals"]
        .as_object()
        .into_iter()
        .flat_map(|table| table.values())
    {
        paths.extend(value["path"].as_str().map(str::to_owned));
        paths.extend(value["trash_path"].as_str().map(str::to_owned));
    }
    Ok(paths)
}

/// Contents of a linked worktree's `.git` file: its administrative gitdir.
pub(super) fn gitdir(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path.join(".git")).ok()?;
    let raw = text.strip_prefix("gitdir:")?.trim();
    let dir = PathBuf::from(raw);
    let dir = if dir.is_absolute() {
        dir
    } else {
        path.join(dir)
    };
    Some(key(&dir))
}

/// A checkout reappeared at the old path: a new worktree, never to be touched
/// by the old removal's recovery. Git reuses `<common>/worktrees/<leaf>` for
/// the same path, so the gitdir alone is not enough — the immutable
/// `kode.instanceId` is the authoritative check.
fn new_checkout(intent: &Removal) -> bool {
    let path = Path::new(&intent.path);
    let Some(now) = gitdir(path) else {
        return false;
    };
    if intent.gitdir.as_deref().is_some_and(|before| now != before) {
        return true;
    }
    match (
        &intent.instance_id,
        read_config(path, has_worktree_config(path)).instance_id,
    ) {
        (Some(old), disk) => disk.as_deref() != Some(old.as_str()),
        _ => false,
    }
}

fn persist(hub: &Hub, intent: &Removal) -> std::result::Result<(), String> {
    update_ledger(hub, |ledger| put(ledger, intent))
        .map_err(|e| e.to_string())
        .map(|_| ())
}

fn fail(hub: &Hub, intent: &Removal, reason: &str) {
    let mut stored = intent.clone();
    stored.failure = Some(RemovalFailure {
        message: reason.to_owned(),
        failed_at: now(),
    });
    let _ = persist(hub, &stored);
}

/// Steps 5–6 of the removal: prune the Git registration, delete only the
/// recorded trash directory, preserve the branch, then drop
/// both ledger records. Shared by the live call and `maintain` recovery.
fn advance(hub: &Hub, intent: &Removal) -> std::result::Result<Value, String> {
    let dir = PathBuf::from(&intent.repo_dir);
    if !dir.is_dir() {
        return Err(format!("repository '{}' is gone", intent.repo_dir));
    }
    let replaced = new_checkout(intent);
    intent.git(&["worktree", "prune"])?;
    let listed = parse_list(&intent.git(&["worktree", "list", "--porcelain"])?);
    if let Some(entry) = listed.iter().find(|l| key(&l.path) == intent.path) {
        if !replaced {
            return Err(format!("worktree is still listed at {}", intent.path));
        }
        // The new checkout's gitdir differs, so the old registration is gone.
        tracing::debug!(path = %intent.path, head = %entry.head, "old checkout replaced; leaving the new one alone");
    }
    if let Some(trash) = &intent.trash_path {
        if let Err(error) = std::fs::remove_dir_all(trash).or_else(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Ok(())
            } else {
                Err(e)
            }
        }) {
            return Err(format!("cannot delete trash {trash}: {error}"));
        }
    }
    let _ = update_ledger(hub, |ledger| {
        // A new checkout at this path keeps its own (reconciled) ledger row.
        if !replaced {
            if let Some(rows) = ledger["worktrees"].as_object_mut() {
                rows.remove(&intent.path);
            }
        }
        if let Some(rows) = ledger["removals"].as_object_mut() {
            rows.remove(&intent.path);
        }
    });
    Ok(
        json!({"path": intent.path, "branch": intent.branch, "branch_deleted": false, "lifecycle": "removed"}),
    )
}

/// `git worktree unlock`, but only Kode's own locks unless everything is being
/// discarded anyway (the old removal path behaved that way).
fn unlock(
    intent: &Removal,
    locked: bool,
    reason: Option<&str>,
    force: Force,
) -> std::result::Result<(), String> {
    if !locked {
        return Ok(());
    }
    let ours = reason.is_some_and(|r| r.starts_with("kode:"));
    if ours || force == Force::All {
        intent.git(&["worktree", "unlock", &intent.path])?;
    }
    Ok(())
}

/// Remove one worktree. `Err(reason)` leaves it untouched (preconditions), or
/// records a `failure` in the intent table for a partially completed removal.
pub(super) fn remove(
    hub: &Hub,
    view: &View,
    worktree: &Worktree,
    force: Force,
) -> std::result::Result<Value, String> {
    if worktree.is_primary {
        return Err("primary".into());
    }
    if worktree.session_online {
        return Err("session_online".into());
    }
    if !worktree.cleanable && force != Force::All {
        return Err(if worktree.dirty {
            "dirty".into()
        } else if worktree.unpushed_count > 0 {
            "unpushed".into()
        } else {
            format!("not_merged:{}", worktree.lifecycle)
        });
    }
    // Git's own non-forced removal also ignores these paths. Check immediately
    // before the first mutation, including unlocking, and keep the worktree
    // if the check fails. Honor repo, per-worktree and global ignore rules.
    if force == Force::None {
        let ignored = git(
            Path::new(&worktree.path),
            &[
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
                "--no-empty-directory",
                "-z",
            ],
        )
        .map_err(|error| format!("ignored_files_check_failed: {error}"))?;
        if !ignored.is_empty() {
            return Err("ignored_files".into());
        }
    }
    if worktree.locked
        && !worktree
            .lock_reason
            .as_deref()
            .is_some_and(|r| r.starts_with("kode:"))
        && force != Force::All
    {
        return Err("locked".into());
    }
    // The fallback checkout itself may be renamed below (or removed before
    // crash recovery). Persist a stable location for the remaining Git steps.
    let use_store = view.repo.primary_error.is_some();
    let fresh = Removal {
        instance_id: worktree.instance_id.clone(),
        path: worktree.path.clone(),
        repo_dir: key(if use_store {
            &view.repo.common_dir
        } else {
            view.repo.dir()
        }),
        use_store,
        branch: worktree.branch.clone(),
        head: Some(worktree.head.clone()),
        gitdir: gitdir(Path::new(&worktree.path)),
        trash_path: None,
        force: force == Force::All,
        requested_at: now(),
        failure: None,
        attempts: 0,
    };
    // Step 2: intent first. An explicit cleanup retry reuses the old record,
    // which keeps the original gitdir safety check intact.
    let mut intent = update_ledger(hub, |ledger| {
        record(ledger, &fresh.path).unwrap_or_else(|| {
            put(ledger, &fresh);
            fresh.clone()
        })
    })
    .map_err(|e| e.to_string())?;
    let outcome = (|| -> std::result::Result<Value, String> {
        let path = Path::new(&worktree.path);
        if Live::collect(hub).online(worktree.owner_session_id.as_deref(), path) {
            return Err("session_online".into());
        }
        if resolve(path, "HEAD").as_deref() != Some(&worktree.head) {
            return Err("head_changed".into());
        }
        if force != Force::All
            && !git(path, &["status", "--porcelain", "--untracked-files=all"])
                .map_err(|e| e.to_string())?
                .is_empty()
        {
            return Err("dirty".into());
        }
        // Steps 3–4: unlock, then move the checkout aside on the same volume.
        unlock(
            &intent,
            worktree.locked,
            worktree.lock_reason.as_deref(),
            force,
        )?;
        if intent.trash_path.is_none() {
            let parent = Path::new(&intent.path)
                .parent()
                .map(Path::to_path_buf)
                .context("worktree path has no parent")
                .map_err(|e: anyhow::Error| e.to_string())?;
            let trash = parent.join(format!(".kode-trash-{}", uuid::Uuid::new_v4().simple()));
            match std::fs::rename(Path::new(&intent.path), &trash) {
                Ok(()) => {
                    intent.trash_path = Some(key(&trash));
                    persist(hub, &intent)?;
                }
                Err(rename_error) => {
                    // Rename failed (different volume, permission): fall back
                    // to Git's own removal so no intent is left unrecoverable.
                    tracing::debug!(%rename_error, "rename-aside failed; removing in place");
                    let mut args = vec!["worktree", "remove"];
                    // `Force::Ignored` may discard ignored files only; the
                    // preconditions above already proved there is no local
                    // work to lose. Plain git removal refuses ignored files.
                    if force == Force::Ignored || (force == Force::All && worktree.dirty) {
                        args.push("--force");
                    }
                    args.push(&intent.path);
                    intent.git(&args)?;
                }
            }
        }
        #[cfg(test)]
        if FAIL_AFTER_RENAME.replace(false) {
            return Err("injected failure after rename-aside".into());
        }
        advance(hub, &intent)
    })();
    match outcome {
        Ok(done) => Ok(
            json!({"path": done["path"], "branch": done["branch"], "branch_deleted": done["branch_deleted"], "lifecycle": worktree.lifecycle}),
        ),
        Err(reason) => {
            intent.attempts += 1;
            intent.failure = Some(RemovalFailure {
                message: reason.clone(),
                failed_at: now(),
            });
            let _ = persist(hub, &intent);
            Err(format!("removal_failed: {reason}"))
        }
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static FAIL_AFTER_RENAME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Recovery pass: only retry removals whose checkout was already moved aside,
/// and only a bounded number of times. Anything else needs an explicit retry.
pub(super) fn maintain(hub: &Hub, root: &Path) -> Value {
    let (_, ledger) = match read_ledger(hub) {
        Ok(pair) => pair,
        Err(_) => return json!({"finished": [], "failed": []}),
    };
    let records: Vec<Removal> = ledger["removals"]
        .as_object()
        .into_iter()
        .flat_map(|table| table.values())
        .filter_map(|value| serde_json::from_value::<Removal>(value.clone()).ok())
        .collect();
    let claimed: HashSet<String> = records
        .iter()
        .filter_map(|r| r.trash_path.clone())
        .collect();
    let mut finished = vec![];
    let mut failed = vec![];
    for mut intent in records {
        if intent.trash_path.is_none() || intent.attempts >= MAX_REMOVAL_RETRIES {
            continue;
        }
        intent.attempts += 1;
        let _ = persist(hub, &intent);
        match advance(hub, &intent) {
            Ok(done) => finished.push(done),
            Err(reason) => {
                fail(hub, &intent, &reason);
                failed.push(json!({"path": intent.path, "reason": reason}));
            }
        }
    }
    // Trash directories with no intent row are somebody else's to inspect.
    if let Ok(slugs) = std::fs::read_dir(root) {
        for slug in slugs.flatten().filter(|e| e.path().is_dir()) {
            for entry in std::fs::read_dir(slug.path())
                .into_iter()
                .flatten()
                .flatten()
            {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with(".kode-trash-") && !claimed.contains(&key(&entry.path())) {
                    tracing::warn!(path = %entry.path().display(), "unclaimed worktree trash left alone");
                }
            }
        }
    }
    json!({"finished": finished, "failed": failed})
}

// Never recurse into checkouts or remove a nonempty directory. A lost test
// gitfile is the sole exception, provided its temporary admin path is gone.
pub(super) fn sweep_shells(root: &Path, live: &Live) {
    let dirs = |parent: &Path| {
        std::fs::read_dir(parent)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && !e.file_name().to_string_lossy().starts_with('.')
            })
            .map(|e| e.path())
            .collect::<Vec<_>>()
    };
    let temps = temp_roots();
    for group in dirs(root) {
        let mut candidates = if group.join(".git").symlink_metadata().is_ok() {
            vec![]
        } else {
            dirs(&group)
        };
        candidates.push(group);
        for path in candidates {
            if live.online(None, &path) {
                continue;
            }
            let git = path.join(".git");
            if git
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() < 4096)
                && std::fs::read_dir(&path).is_ok_and(|mut it| {
                    it.next().is_some_and(|e| e.is_ok_and(|e| e.path() == git))
                        && it.next().is_none()
                })
            {
                let Ok(text) = std::fs::read_to_string(&git) else {
                    continue;
                };
                let Some(target) = text.trim().strip_prefix("gitdir: ").map(Path::new) else {
                    continue;
                };
                if is_ephemeral(target, &temps)
                    && target
                        .parent()
                        .is_some_and(|p| p.ends_with(".git/worktrees"))
                    && target.file_name() == path.file_name()
                    && target
                        .symlink_metadata()
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    && target.ancestors().any(|p| {
                        p.file_name().is_some_and(|n| {
                            n.to_string_lossy().starts_with(".tmp")
                                || n.to_string_lossy().starts_with("kode-wt-lifecycle-")
                        })
                    })
                {
                    let _ = std::fs::remove_file(git);
                }
            }
            let _ = std::fs::remove_dir(path);
        }
    }
}
