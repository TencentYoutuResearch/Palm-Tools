//! Parent/child lineage, source, checkpoint state and adoption (§7 of
//! `docs/arch/worktree-lifecycle.md`).
//!
//! A child records both its parent's path and the parent's immutable
//! `instance_id`: when the parent path is reused, the stored id no longer
//! matches and the link is treated as broken (no grouping, no cascade).
use super::*;

pub const SOURCES: &[&str] = &["desktop", "dsh", "mcp", "bot", "specops", "adopted"];
pub const STATUSES: &[&str] = &["todo", "in_progress", "in_review", "done"];
const MAX_COMMENT: usize = 500;

/// The parent of a new checkout. `"none"` means no lineage at all.
pub(super) fn resolve_parent(
    hub: &Hub,
    repo: &Repo,
    requested: Option<&str>,
) -> Result<(Option<String>, Option<String>)> {
    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((Some(key(&repo.primary_path)), None));
    };
    if raw == "none" {
        return Ok((None, None));
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() || !path.is_dir() {
        bail!("parent_path must be an existing absolute directory (or 'none')");
    }
    let path_key = key(&path);
    if path_key == key(&repo.primary_path) {
        // The primary checkout has no worktree-scoped config, hence no id.
        return Ok((Some(path_key), None));
    }
    if !repo.listed.iter().any(|l| key(&l.path) == path_key) {
        bail!("parent_path is not a checkout of this repository");
    }
    let (_, ledger) = read_ledger(hub)?;
    let meta = read_config(&path, repo.worktree_config)
        .or(&row(&ledger, &path_key).unwrap_or_default().meta);
    let Some(instance_id) = meta.instance_id else {
        bail!("parent_path has no instance_id; adopt it before using it as a parent");
    };
    Ok((Some(path_key), Some(instance_id)))
}

fn broken(child: &Worktree, parent: &Worktree) -> bool {
    match (&child.parent_instance_id, &parent.instance_id) {
        (Some(expected), actual) => actual.as_deref() != Some(expected.as_str()),
        // A primary checkout has no id; a child claiming one is stale.
        (None, _) => parent.instance_id.is_some(),
    }
}

/// Fill `children` from resolved parent links. A broken link is not grouped.
pub(super) fn compute_children(views: &mut [View]) {
    for view in views.iter_mut() {
        let mut children: HashMap<String, Vec<String>> = HashMap::new();
        for child in &view.worktrees {
            let Some(parent_path) = &child.parent_path else {
                continue;
            };
            let Some(parent) = view.worktrees.iter().find(|w| w.path == *parent_path) else {
                continue;
            };
            if (parent.is_kode_managed || parent.is_primary) && !broken(child, parent) {
                children
                    .entry(parent.path.clone())
                    .or_default()
                    .push(child.path.clone());
            }
        }
        for worktree in &mut view.worktrees {
            worktree.children = children.remove(&worktree.path).unwrap_or_default();
            worktree.children.sort();
        }
    }
}

/// Removal order: children before their parent, with a cycle guard. Candidates
/// without descendants are returned as-is.
pub(super) fn ordered_targets<'a>(
    chosen: Vec<&'a Worktree>,
    all: &'a [Worktree],
    include_descendants: bool,
) -> (Vec<&'a Worktree>, Vec<Value>) {
    let mut ordered = vec![];
    let mut skipped = vec![];
    let mut seen = HashSet::new();
    fn visit<'a>(
        worktree: &'a Worktree,
        all: &'a [Worktree],
        include: bool,
        seen: &mut HashSet<String>,
        ordered: &mut Vec<&'a Worktree>,
        skipped: &mut Vec<Value>,
    ) {
        if !seen.insert(worktree.path.clone()) {
            return;
        }
        if !worktree.children.is_empty() && !include {
            skipped.push(json!({"path": worktree.path, "reason": "has_children"}));
            return;
        }
        for child in &worktree.children {
            if let Some(child) = all.iter().find(|w| w.path == *child) {
                visit(child, all, include, seen, ordered, skipped);
            }
        }
        ordered.push(worktree);
    }
    for worktree in chosen {
        visit(
            worktree,
            all,
            include_descendants,
            &mut seen,
            &mut ordered,
            &mut skipped,
        );
    }
    (ordered, skipped)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetInput {
    pub worktree_path: String,
    pub comment: Option<String>,
    pub status: Option<String>,
    /// `null` clears the parent, `none` also means no parent.
    pub parent_path: Option<Value>,
}

fn response(hub: &Hub, anchor: &Path, path: &Path) -> Result<Value> {
    let view = view_of(hub, anchor)?;
    Ok(json!({"worktree": view.find(path), "repository": view.json()}))
}

/// `POST /api/v1/messaging/worktrees/set`: checkpoint comment/status and
/// optional reparenting, with config + ledger double-write.
pub fn set(hub: &Hub, input: SetInput) -> Result<Value> {
    let path_text = input.worktree_path.trim();
    if path_text.is_empty() {
        bail!("worktree_path is required");
    }
    let path = PathBuf::from(path_text);
    if !path.is_absolute() {
        bail!("worktree_path must be absolute");
    }
    let comment = match &input.comment {
        Some(text) => {
            let text = text.trim();
            if text.chars().count() > MAX_COMMENT || text.chars().any(char::is_control) {
                bail!("comment must be a single line of at most {MAX_COMMENT} characters");
            }
            Some(text.to_owned())
        }
        None => None,
    };
    let status = match trimmed(&input.status) {
        Some(status) if STATUSES.contains(&status.as_str()) => Some(status),
        Some(_) => bail!("status must be one of {}", STATUSES.join(", ")),
        None => None,
    };
    let view = view_of(hub, &path)?;
    let found = view.find(&path).context("worktree is not listed by git")?;
    if found.is_primary {
        bail!("the primary checkout has no checkpoint state");
    }
    let path_key = found.path.clone();
    let repo = Repo::open(&path)?;
    let dir = view.repo.dir().to_path_buf();
    let (_, ledger) = read_ledger(hub)?;
    let mut current = matching_row(&ledger, &path, repo.worktree_config);
    let mut meta = read_config(&path, repo.worktree_config).or(&current.meta);
    if let Some(comment) = comment {
        meta.comment = Some(comment);
    }
    if let Some(status) = status {
        meta.status = Some(status);
    }
    if let Some(value) = &input.parent_path {
        let (parent_path, parent_instance_id) = match value.as_str() {
            None | Some("none") if value.is_null() || value.as_str() == Some("none") => {
                (None, None)
            }
            Some(raw) if !raw.trim().is_empty() => resolve_parent(hub, &repo, Some(raw))?,
            _ => (None, None),
        };
        meta.parent_path = parent_path;
        meta.parent_instance_id = parent_instance_id;
    }
    write_config(&path, &meta)?;
    current.meta = meta;
    current.common_dir = Some(key(&view.repo.common_dir));
    current.primary_path = Some(key(&view.repo.primary_path));
    current.updated_at = Some(now());
    update_ledger(hub, |ledger| put_row(ledger, &path_key, &current))?;
    response(hub, &dir, &path)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdoptInput {
    pub worktree_path: String,
    pub purpose: Option<String>,
    pub merge_policy: Option<String>,
}

/// `POST /api/v1/messaging/worktrees/adopt`: bring an external checkout under
/// Kode's lifecycle (one-way until it is removed).
pub fn adopt(hub: &Hub, input: AdoptInput) -> Result<Value> {
    let path = PathBuf::from(input.worktree_path.trim());
    if !path.is_absolute() || !path.is_dir() {
        bail!("worktree_path must be an existing absolute directory");
    }
    let merge_policy =
        creation::check_policy(&input.merge_policy)?.unwrap_or_else(|| "sync_primary".into());
    let repo = Repo::open(&path)?;
    let view = view_of(hub, &path)?;
    let found = view.find(&path).context("worktree is not listed by git")?;
    if found.is_primary {
        bail!("the primary checkout cannot be adopted");
    }
    if found.instance_id.is_some() {
        bail!("worktree is already Kode-managed");
    }
    let (parent_path, parent_instance_id) = resolve_parent(hub, &repo, None)?;
    let meta = Meta {
        base_branch: found.base_branch.clone(),
        base_commit: found.base_commit.clone(),
        purpose: trimmed(&input.purpose),
        merge_policy: Some(merge_policy),
        created_at: Some(now()),
        instance_id: Some(uuid::Uuid::new_v4().to_string()),
        parent_path,
        parent_instance_id,
        source: Some("adopted".into()),
        // We did not create its branch, so cleanup must never delete it.
        preserve_branch: Some(true),
        ..Default::default()
    };
    write_config(&path, &meta)?;
    let stored = Row {
        meta,
        common_dir: Some(found.common_dir.clone()),
        primary_path: Some(found.primary_path.clone()),
        branch: found.branch.clone(),
        updated_at: Some(now()),
        ..Default::default()
    };
    update_ledger(hub, |ledger| put_row(ledger, &found.path, &stored))?;
    response(hub, view.repo.dir(), &path)
}
