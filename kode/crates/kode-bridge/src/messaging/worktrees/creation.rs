//! Transactional creation (§4 of `docs/arch/worktree-lifecycle.md`).
//!
//! The ledger gets a `creating` row before Git is touched. Every failure after
//! that undoes the checkout, the branch this call made and the row; if even the
//! undo fails the row stays as `create_failed` for the next `maintain` pass.
use super::*;

static CREATION_GATE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
#[cfg(test)]
thread_local! {
    pub(super) static FAIL_AFTER_ADD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateInput {
    pub repo_path: String,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub merge_policy: Option<String>,
    pub owner_session_id: Option<String>,
    pub task_id: Option<String>,
    pub purpose: Option<String>,
    pub request_id: Option<String>,
    /// Parent checkout path; `"none"` means no lineage. Omitted = primary.
    pub parent_path: Option<String>,
    pub source: Option<String>,
}

pub(super) fn check_policy(policy: &Option<String>) -> Result<Option<String>> {
    match trimmed(policy) {
        Some(policy) if !MERGE_POLICIES.contains(&policy.as_str()) => {
            bail!("merge_policy must be sync_primary or mr_only")
        }
        policy => Ok(policy),
    }
}

fn created(view: &View, path: &Path) -> Result<Value> {
    let worktree = view.find(path).context("worktree is not listed by git")?;
    Ok(json!({
        "worktree": worktree,
        "path": worktree.path,
        "branch": worktree.branch,
        "base_branch": worktree.base_branch,
        "base_commit": worktree.base_commit,
        "repository": view.json(),
    }))
}

/// `POST /api/v1/messaging/worktrees/create`.
pub fn create(hub: &Hub, input: CreateInput) -> Result<Value> {
    let _creation = CREATION_GATE.lock();
    let merge_policy = check_policy(&input.merge_policy)?.unwrap_or_else(|| "sync_primary".into());
    let request_id = trimmed(&input.request_id);
    let owner = trimmed(&input.owner_session_id);
    if request_id.as_deref().is_some_and(|id| !valid_id(id))
        || owner.as_deref().is_some_and(|id| !valid_id(id))
    {
        bail!("request_id and owner_session_id must be valid ids");
    }
    let repo_path = PathBuf::from(input.repo_path.trim());
    if !repo_path.is_absolute() || !repo_path.is_dir() {
        bail!("repo_path must be an existing absolute directory");
    }
    if let Some(id) = &request_id {
        let (_, ledger) = read_ledger(hub)?;
        if let Some(record) = ledger["requests"].get(id) {
            if let Some(path) = record["path"]
                .as_str()
                .map(PathBuf::from)
                .filter(|p| p.is_dir())
            {
                let expected = record["instance_id"].as_str();
                let disk = read_config(&path, has_worktree_config(&path)).instance_id;
                if expected.is_none() || disk.as_deref() == expected {
                    return created(&view_of(hub, &path)?, &path);
                }
                // The path was reused: this request belongs to an old checkout.
                update_ledger(hub, |ledger| {
                    if let Some(requests) = ledger["requests"].as_object_mut() {
                        requests.remove(id);
                    }
                })?;
            }
        }
    }
    let repo = Repo::open(&repo_path)
        .map_err(|error| anyhow::anyhow!("repository '{}': {error:#}", repo_path.display()))?;
    let dir = repo.dir().to_path_buf();
    let primary_branch = repo.listed.first().and_then(|l| l.branch.clone());
    let fallback_branch = primary_branch
        .clone()
        .unwrap_or_else(|| default_branch(&dir, None));
    let base_ref = trimmed(&input.base_ref).unwrap_or_else(|| fallback_branch.clone());
    let base_commit = resolve(&dir, &base_ref)
        .with_context(|| format!("base_ref '{base_ref}' does not name a commit"))?;
    let base_name = base_ref.strip_prefix("refs/heads/").unwrap_or(&base_ref);
    let base_branch = if resolve(&dir, &format!("refs/heads/{base_name}")).is_some() {
        base_name.to_owned()
    } else if let Some(remote) = base_ref
        .strip_prefix("origin/")
        .or_else(|| {
            base_ref
                .strip_prefix("refs/remotes/")
                .and_then(|rest| rest.split_once('/').map(|(_, branch)| branch))
        })
        .filter(|b| !b.is_empty() && *b != "HEAD")
    {
        remote.to_owned()
    } else {
        fallback_branch
    };
    let branch = match trimmed(&input.branch) {
        Some(branch) => branch,
        None => {
            let topic = trimmed(&input.purpose)
                .or_else(|| trimmed(&input.task_id))
                .unwrap_or_else(|| "worktree".into());
            let suffix = uuid::Uuid::new_v4().simple().to_string();
            format!(
                "kode/{}-{}",
                slug(&topic.to_ascii_lowercase(), "worktree")
                    .chars()
                    .take(40)
                    .collect::<String>(),
                &suffix[..6]
            )
        }
    };
    valid_branch(&dir, &branch)?;
    if repo
        .listed
        .iter()
        .any(|l| l.branch.as_deref() == Some(branch.as_str()))
    {
        bail!("branch '{branch}' is already checked out in another worktree");
    }

    let source = trimmed(&input.source);
    if source.as_deref().is_some_and(|s| !lineage::SOURCES.contains(&s)) {
        bail!("source must be one of {}", lineage::SOURCES.join(", "));
    }
    let (parent_path, parent_instance_id) = lineage::resolve_parent(hub, &repo, input.parent_path.as_deref())?;
    let settings = integrations::settings(hub)?;
    let parent = effective_root_dir(&settings).join(slug(
        &repo
            .primary_path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy(),
        "repo",
    ));
    std::fs::create_dir_all(&parent)
        .with_context(|| format!("cannot create {}", parent.display()))?;
    // Real paths, so git, the ledger and later scans agree on the spelling.
    let parent = normal(&parent);
    let reserved = removal::reserved_paths(hub)?;
    let leaf = slug(&branch.replace('/', "-"), "worktree");
    let path = (1..1000)
        .map(|n| {
            if n == 1 {
                parent.join(&leaf)
            } else {
                parent.join(format!("{leaf}-{n}"))
            }
        })
        .find(|p| !p.exists() && !reserved.contains(&key(p)))
        .context("no free worktree directory")?;
    let path_text = path.to_string_lossy().into_owned();
    let existing = resolve(&dir, &format!("refs/heads/{branch}"));
    let branch_created = existing.is_none();
    let instance_id = uuid::Uuid::new_v4().to_string();
    let created_at = now();
    let meta = |commit: String| Meta {
        base_branch: Some(base_branch.clone()),
        base_commit: Some(commit),
        owner_session_id: owner.clone(),
        task_id: trimmed(&input.task_id),
        purpose: trimmed(&input.purpose),
        merge_policy: Some(merge_policy.clone()),
        created_at: Some(created_at),
        instance_id: Some(instance_id.clone()),
        parent_path: parent_path.clone(),
        parent_instance_id: parent_instance_id.clone(),
        source: source.clone(),
        preserve_branch: Some(!branch_created),
        ..Default::default()
    };
    let path_key = key(&path);
    let common = key(&repo.common_dir);
    let primary = key(&repo.primary_path);
    // Step 3: the intent row goes to disk before Git is touched.
    let intent = Row {
        meta: meta(base_commit.clone()),
        common_dir: Some(common.clone()),
        primary_path: Some(primary.clone()),
        branch: Some(branch.clone()),
        state: Some("creating".into()),
        branch_created: Some(branch_created),
        ..Default::default()
    };
    update_ledger(hub, |ledger| put_row(ledger, &path_key, &intent))?;
    let result = (|| -> Result<()> {
        match &existing {
            Some(_) => git(&dir, &["worktree", "add", &path_text, &branch])?,
            None => git(
                &dir,
                &["worktree", "add", "-b", &branch, &path_text, &base_commit],
            )?,
        };
        #[cfg(test)]
        if FAIL_AFTER_ADD.replace(false) {
            bail!("injected failure after git worktree add");
        }
        let commit = match &existing {
            Some(tip) => git_opt(&dir, &["merge-base", tip, &base_commit])
                .unwrap_or_else(|| base_commit.clone()),
            None => base_commit.clone(),
        };
        write_config(&path, &meta(commit.clone()))?;
        if let Some(owner) = &owner {
            lock_for(&dir, &path, owner)?;
        }
        update_ledger(hub, |ledger| {
            let row = Row {
                meta: meta(commit),
                common_dir: Some(common.clone()),
                primary_path: Some(primary.clone()),
                branch: Some(branch.clone()),
                updated_at: Some(created_at),
                branch_created: Some(branch_created),
                ..Default::default()
            };
            put_row(ledger, &path_key, &row);
            ledger["repos"][&common]["primary_path"] = json!(primary);
            if let Some(id) = &request_id {
                ledger["requests"][id] =
                    json!({"path": path_key, "instance_id": instance_id, "at": now()});
                if let Some(requests) = ledger["requests"]
                    .as_object_mut()
                    .filter(|r| r.len() > MAX_REQUESTS)
                {
                    let mut ages: Vec<(u64, String)> = requests
                        .iter()
                        .map(|(k, v)| (v["at"].as_u64().unwrap_or(0), k.clone()))
                        .collect();
                    ages.sort();
                    for (_, id) in ages.into_iter().take(requests.len() - MAX_REQUESTS) {
                        requests.remove(&id);
                    }
                }
            }
        })?;
        Ok(())
    })();
    if let Err(error) = result {
        return Err(rollback_create(
            hub,
            &repo,
            &path,
            &branch,
            branch_created,
            &path_key,
            &error.to_string(),
        )
        .unwrap_err());
    }
    let mut response = created(&view_of(hub, &path)?, &path)?;
    response["materialize"] = if repo.primary_error.is_some() {
        json!({"copied": [], "linked": [], "skipped": [{"path": repo.primary_path, "reason": "primary_unavailable"}]})
    } else {
        materialize::materialize(&repo.primary_path, &path)
    };
    Ok(response)
}

/// Undo a creation. Returns `Err` with the original cause plus any leftover
/// problem; the intent row is only dropped once Git is back to its old state.
fn rollback_create(
    hub: &Hub,
    repo: &Repo,
    path: &Path,
    branch: &str,
    branch_created: bool,
    path_key: &str,
    cause: &str,
) -> Result<()> {
    let path_text = path.to_string_lossy().into_owned();
    let mut problems = vec![];
    // The interrupted checkout may itself be the only usable discovery path.
    let admin = |args: &[&str]| {
        if repo.primary_error.is_some() {
            store_git(&repo.common_dir, args)
        } else {
            git(repo.dir(), args)
        }
    };
    let listed = parse_list(
        &admin(&["worktree", "list", "--porcelain"])
            .with_context(|| format!("{cause}; cannot verify checkout for rollback"))?,
    );
    if listed.iter().any(|entry| key(&entry.path) == path_key) {
        let _ = admin(&["worktree", "unlock", &path_text]);
        if let Err(error) = admin(&["worktree", "remove", "--force", &path_text]) {
            problems.push(format!("worktree remove: {error}"));
        }
    }
    if path.exists() {
        // A half-created directory without a Git registration is only files.
        if let Err(error) = std::fs::remove_dir_all(path) {
            problems.push(format!("remove {}: {error}", path.display()));
        }
    }
    if branch_created
        && admin(&[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .is_ok()
        && !listed
            .iter()
            .any(|l| l.path.as_path() != path && l.branch.as_deref() == Some(branch))
    {
        if admin(&["branch", "-D", branch]).is_err() {
            problems.push(format!("branch -D {branch}"));
        }
    }
    let leftover = problems.join("; ");
    if leftover.is_empty() {
        let _ = update_ledger(hub, |ledger| {
            if let Some(rows) = ledger["worktrees"].as_object_mut() {
                rows.remove(path_key);
            }
        });
        bail!("{cause}")
    }
    tracing::warn!(path = %path_key, %leftover, "worktree creation rollback incomplete");
    let _ = update_ledger(hub, |ledger| {
        if let Some(value) = ledger["worktrees"].get_mut(path_key) {
            value["state"] = json!("create_failed");
            value["failure"] = json!(leftover);
        }
    });
    bail!("{cause}; rollback incomplete: {leftover}")
}

/// `maintain` recovery: every leftover creation intent is rolled back.
pub(super) fn recover_creations(hub: &Hub) -> Result<Value> {
    let Some(_creation) = CREATION_GATE.try_lock() else {
        return Ok(json!({"attempted": []}));
    };
    let (_, ledger) = read_ledger(hub)?;
    let pending: Vec<(String, Row)> = ledger["worktrees"]
        .as_object()
        .into_iter()
        .flat_map(|table| table.iter())
        .filter(|(_, value)| matches!(value["state"].as_str(), Some("creating" | "create_failed")))
        .filter_map(|(path, value)| {
            serde_json::from_value::<Row>(value.clone())
                .ok()
                .map(|row| (path.clone(), row))
        })
        .collect();
    let mut attempted = vec![];
    for (path_key, row) in pending {
        let repo = row
            .primary_path
            .iter()
            .chain(&row.common_dir)
            .filter_map(|dir| Repo::open(Path::new(dir)).ok())
            .find(|repo| {
                row.common_dir
                    .as_deref()
                    .is_none_or(|dir| repo.common_dir == Path::new(dir))
            });
        let Some(repo) = repo else { continue };
        let branch = row.branch.clone().unwrap_or_default();
        let branch_created = row.branch_created.unwrap_or(false);
        let path = PathBuf::from(&path_key);
        let _ = rollback_create(
            hub,
            &repo,
            &path,
            &branch,
            branch_created,
            &path_key,
            "interrupted creation",
        );
        attempted.push(path_key);
    }
    Ok(json!({"attempted": attempted}))
}
