use super::*;

/// Workbench document holding lifecycle state (revision-CAS via `Store`).
pub const DOCUMENT: &str = "session-lifecycle";
pub const DEFAULT_IDLE_MINUTES: u64 = 30;
pub const MAX_IDLE_MINUTES: u64 = 7 * 24 * 60;
pub const DEFAULT_ARCHIVE_RETENTION_DAYS: u64 = 30;
pub const DEFAULT_MAX_CHILDREN: usize = 10;
pub const DEFAULT_RECENT_DAYS: u64 = 7;
pub(super) const DAY_MS: u64 = 24 * 60 * 60 * 1000;
pub(super) const MINUTE_MS: u64 = 60 * 1000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    /// Master switch: when false no automatic recycling happens at all.
    pub enabled: bool,
    pub idle_minutes: u64,
    pub archive_retention_days: u64,
    pub max_children: usize,
    pub recent_days: u64,
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            enabled: true,
            idle_minutes: DEFAULT_IDLE_MINUTES,
            archive_retention_days: DEFAULT_ARCHIVE_RETENTION_DAYS,
            max_children: DEFAULT_MAX_CHILDREN,
            recent_days: DEFAULT_RECENT_DAYS,
        }
    }
}
impl Policy {
    pub fn from_settings(settings: &super::super::integrations::Settings) -> Self {
        Self {
            enabled: settings.session_lifecycle_enabled,
            idle_minutes: settings.session_idle_minutes,
            archive_retention_days: settings.session_archive_retention_days,
            max_children: settings.session_max_children as usize,
            recent_days: settings.session_recent_days,
        }
    }

    pub(super) fn for_runtime(settings: &super::super::integrations::Settings) -> Self {
        let mut policy = Self::from_settings(settings);
        if let Ok(value) = std::env::var("KODE_SESSION_IDLE_MINUTES") {
            policy.idle_minutes = effective_idle_minutes(policy.idle_minutes, &value);
        }
        policy
    }
    pub fn idle_timeout_ms(&self) -> u64 {
        self.idle_minutes.saturating_mul(MINUTE_MS)
    }
    pub fn archive_retention_ms(&self) -> u64 {
        self.archive_retention_days.saturating_mul(DAY_MS)
    }
    pub fn recent_window_ms(&self) -> u64 {
        self.recent_days.saturating_mul(DAY_MS)
    }
    pub fn validate(&self) -> Result<()> {
        if !(1..=MAX_IDLE_MINUTES).contains(&self.idle_minutes) {
            bail!("session_idle_minutes must be between 1 and {MAX_IDLE_MINUTES}");
        }
        if !(1..=3650).contains(&self.archive_retention_days) {
            bail!("session_archive_retention_days must be between 1 and 3650");
        }
        if !(1..=64).contains(&self.max_children) {
            bail!("session_max_children must be between 1 and 64");
        }
        if !(1..=3650).contains(&self.recent_days) {
            bail!("session_recent_days must be between 1 and 3650");
        }
        Ok(())
    }
}

pub(super) fn effective_idle_minutes(configured: u64, env_value: &str) -> u64 {
    env_value
        .parse()
        .ok()
        .filter(|minutes| (1..=MAX_IDLE_MINUTES).contains(minutes))
        .unwrap_or(configured)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Active,
    Idle,
    Done,
    Archived,
    Purged,
}
impl Default for State {
    fn default() -> Self {
        Self::Active
    }
}
/// `active → idle → done → archived → purged`, with resumable/restore edges.
pub fn transition(from: State, to: State) -> Result<State> {
    let allowed = match (from, to) {
        (State::Purged, _) => false,
        (a, b) if a == b => true,
        (State::Active, State::Idle | State::Done | State::Archived) => true,
        (State::Idle, State::Active | State::Done | State::Archived) => true,
        (State::Done, State::Archived | State::Active) => true,
        (State::Archived, State::Active | State::Purged) => true,
        _ => false,
    };
    if !allowed {
        bail!("invalid lifecycle transition {from:?} → {to:?}")
    }
    Ok(to)
}

/// Where a session's worktree stands. "Uncommitted/unpushed work" and
/// "already merged" are distinct states: one bool cannot tell an unmerged
/// checkout from a merged one (or a merged one that still has local edits).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeState {
    /// Work only exists here; the session must not be closed.
    #[default]
    Unmerged,
    /// Local uncommitted or unpushed work: never close, only remind.
    Dirty,
    /// `synced` / `clean` / `merged*` / `cleanable`: the work reached the base,
    /// so closing the session and cleaning up the checkout is safe.
    Merged,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Worktree {
    pub path: String,
    pub state: WorktreeState,
    /// Evidence behind `WorktreeState::Dirty`, kept for the decision trace.
    pub dirty: bool,
    pub unpushed: bool,
}
impl Worktree {
    pub fn merged(&self) -> bool {
        self.state == WorktreeState::Merged && !self.dirty && !self.unpushed
    }
}

/// Map one `worktrees::scan` row onto the lifecycle decision core. Every
/// lifecycle value that means "its work lives on in the base" counts as merged,
/// including the most settled `synced` and `clean` (see
/// `docs/arch/worktree-lifecycle.md`). Local changes always win over that.
pub fn worktree_from_scan_row(row: &Value) -> Worktree {
    let dirty = row["dirty"] == true || row["dirty_count"].as_u64().unwrap_or(0) > 0;
    let unpushed = row["unpushed_count"].as_u64().unwrap_or(0) > 0;
    let merged = matches!(
        row["lifecycle"].as_str(),
        Some("merged" | "merged_pending_sync" | "cleanable" | "synced" | "clean")
    );
    Worktree {
        path: row["path"].as_str().unwrap_or_default().into(),
        state: if dirty || unpushed {
            WorktreeState::Dirty
        } else if merged {
            WorktreeState::Merged
        } else {
            WorktreeState::Unmerged
        },
        dirty,
        unpushed,
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub runtime: String,
    pub backend: String,
    pub cwd: String,
    /// CLI thread uuid / stable native id, used for duplicate detection.
    pub native_id: String,
    pub online: bool,
    #[serde(default)]
    pub busy: bool,
    pub updated_at: u64,
    pub state: State,
    pub state_changed_at: u64,
    pub parent_id: Option<String>,
    pub child_kind: Option<String>,
    /// Bound bot task status (`done` / `cancelled` / …).
    pub task_status: Option<String>,
    #[serde(default)]
    pub task_closed_at: Option<u64>,
    #[serde(default)]
    pub reactivated_at: Option<u64>,
    pub pending_question: bool,
    pub pending_plan: bool,
    /// Long-lived main conversation of a Kode bot ("伙伴"): never automatically
    /// archived, released, or purged by lifecycle policies.
    pub bot_main: bool,
    pub worktree: Option<Worktree>,
    pub alias_of: Option<String>,
}
impl Session {
    /// Sessions with unanswered questions, unapproved plans or unpushed work
    /// must never be closed or archived automatically: only a reminder.
    pub fn protected(&self) -> bool {
        self.busy
            || self.pending_question
            || self.pending_plan
            || self.worktree.as_ref().is_some_and(|w| w.dirty || w.unpushed || w.state == WorktreeState::Dirty)
    }
    pub fn duplicate_key(&self) -> (String, String, String, String) {
        (
            self.title.trim().to_owned(),
            self.backend.trim().to_owned(),
            self.cwd.trim().to_owned(),
            self.native_id.trim().to_owned(),
        )
    }
    pub fn incomplete(&self) -> bool {
        !matches!(self.state, State::Archived | State::Purged | State::Done)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    ReleaseProcess,
    Archive,
    Purge,
    QueueChild,
    CleanupWorktree,
    Remind,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Action {
    pub kind: ActionKind,
    pub category: String,
    pub session_id: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias_of: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeNode {
    pub id: String,
    pub title: String,
    pub state: State,
    pub online: bool,
    pub updated_at: u64,
    pub children: Vec<TreeNode>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeView {
    /// Online sessions and the recent window, children folded under parents.
    pub roots: Vec<TreeNode>,
    /// Archived sessions live in their own column and stay queryable.
    pub archived: Vec<TreeNode>,
    pub folded_children: usize,
    pub total: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    DryRun,
    /// Default execution: release processes and archive, never delete.
    Apply,
    /// Explicit `--purge`: also remove records past the retention period.
    Purge,
}
impl Mode {
    pub fn writes(&self) -> bool {
        !matches!(self, Mode::DryRun)
    }
    pub fn purges(&self) -> bool {
        matches!(self, Mode::Purge)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    pub mode: String,
    pub actions: Vec<Action>,
    /// Category → number of affected sessions, for the dry-run inventory.
    pub counts: BTreeMap<String, usize>,
    pub tree: TreeView,
}

/// Admission decision for a new child session. `Queue` hands the request to the
/// existing `kode_dispatch_task` queue rather than creating a second scheduler.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Admission {
    Start,
    Queue,
}
pub fn admit(sessions: &[Session], parent: &str, policy: &Policy) -> Admission {
    if !policy.enabled {
        return Admission::Start;
    }
    let active = sessions
        .iter()
        .filter(|s| s.parent_id.as_deref() == Some(parent))
        .filter(|s| s.online && matches!(s.state, State::Active | State::Idle))
        .count();
    if active >= policy.max_children {
        Admission::Queue
    } else {
        Admission::Start
    }
}

pub(super) fn action(kind: ActionKind, category: &str, id: &str, reason: &str) -> Action {
    Action {
        kind,
        category: category.into(),
        session_id: id.into(),
        reason: reason.into(),
        alias_of: None,
    }
}
fn push(actions: &mut Vec<Action>, counts: &mut BTreeMap<String, usize>, item: Action) {
    *counts.entry(item.category.clone()).or_default() += 1;
    actions.push(item);
}

/// The single decision core used by GUI, dsh and remote nodes. `plan` never
/// touches the store: a dry-run is exactly the same list of actions that an
/// apply would perform, minus the state-document write.
pub fn plan(sessions: &[Session], policy: &Policy, now: u64, mode: Mode) -> Plan {
    let mut actions = Vec::new();
    let mut counts = BTreeMap::new();
    let mut chosen: HashMap<String, String> = HashMap::new();
    if policy.enabled && policy.validate().is_ok() {
        duplicate_aliases(sessions, &mut actions, &mut counts, &mut chosen);
        let mut archived: HashSet<String> = sessions
            .iter()
            .filter(|s| s.state == State::Archived)
            .map(|s| s.id.clone())
            .collect();
        let mut archived_at: HashMap<String, u64> = sessions
            .iter()
            .filter(|s| s.state == State::Archived)
            .map(|s| (s.id.clone(), s.state_changed_at))
            .collect();
        // Cascade follows the tree. Repeat until stable for nested children.
        loop {
            let mut changed = false;
            for s in sessions {
                if s.bot_main || s.state == State::Archived || s.state == State::Purged || archived.contains(&s.id) {
                    continue;
                }
                // Task closure completes work. Only an archived parent starts an archive cascade.
                let Some(parent_archived_at) = s.parent_id.as_deref().and_then(|id| archived_at.get(id).copied()) else {
                    continue;
                };
                // A child reactivated after its parent was archived is new work and stays
                // visible; a child reactivated before the archive is covered by it.
                let reactivated_after_archive = s.state == State::Active
                    && s.reactivated_at.is_some_and(|at| at >= parent_archived_at);
                if reactivated_after_archive {
                    continue;
                }
                if !safe_to_close(s) {
                    push(&mut actions, &mut counts, action(ActionKind::Remind, "protected", &s.id, "busy turn, pending question/plan or unmerged worktree"));
                    continue;
                }
                archived.insert(s.id.clone());
                archived_at.insert(s.id.clone(), now);
                push(&mut actions, &mut counts, action(ActionKind::Archive, "cascade", &s.id, "parent archived"));
                changed = true;
            }
            if !changed {
                break;
            }
        }
        for s in sessions {
            if s.bot_main || s.state == State::Archived || s.state == State::Purged || archived.contains(&s.id) {
                continue;
            }
            if s.protected() {
                if s.incomplete() {
                    push(&mut actions, &mut counts, action(ActionKind::Remind, "protected", &s.id, "busy turn, pending question/plan or unmerged worktree"));
                }
                continue;
            }
            // A session that reported completion is done even while its
            // process is still up; reuse the release path instead of waiting
            // a full idle timeout (or forever, since `Done` is not `Active`).
            let finished = s.state == State::Done;
            if s.online
                && (finished || (matches!(s.state, State::Active) && now.saturating_sub(s.updated_at.max(s.reactivated_at.unwrap_or(0))) >= policy.idle_timeout_ms()))
            {
                let (category, reason) = if finished {
                    ("done_release", "session finished: stop the agent process, keep the transcript")
                } else {
                    ("idle_release", "idle timeout: stop the agent process, keep the transcript")
                };
                push(&mut actions, &mut counts, action(ActionKind::ReleaseProcess, category, &s.id, reason));
            }
        }
        // Stale finished sessions are archived (never deleted) after the
        // retention window. This is the history-cleanup half of the tool.
        for s in sessions.iter().filter(|s| s.state == State::Done) {
            if s.bot_main || archived.contains(&s.id) || s.protected() || s.alias_of.is_some() {
                continue;
            }
            if now.saturating_sub(s.updated_at.max(s.state_changed_at)) < policy.archive_retention_ms() {
                continue;
            }
            let open_child = sessions.iter().any(|child| {
                child.parent_id.as_deref() == Some(s.id.as_str()) && child.incomplete()
            });
            if open_child {
                push(&mut actions, &mut counts, action(ActionKind::Remind, "protected", &s.id, "incomplete child session"));
                continue;
            }
            archived.insert(s.id.clone());
            push(&mut actions, &mut counts, action(ActionKind::Archive, "stale_archive", &s.id, "finished session past the retention window"));
        }
        // Include direct archives as well as children archived in this pass.
        for s in sessions.iter().filter(|s| archived.contains(&s.id) && !s.bot_main && safe_to_close(s)) {
            if let Some(w) = s.worktree.as_ref().filter(|w| w.merged()) {
                let mut item = action(ActionKind::CleanupWorktree, "worktree", &s.id, "merged or settled worktree");
                item.alias_of = Some(w.path.clone());
                push(&mut actions, &mut counts, item);
            }
        }
        // Archiving is the default; purging needs an explicit flag and an
        // archived session with no incomplete descendants.
        for s in sessions.iter().filter(|s| s.state == State::Archived) {
            if s.bot_main {
                continue;
            }
            let open_child = sessions.iter().any(|child| {
                child.parent_id.as_deref() == Some(s.id.as_str()) && child.incomplete()
            });
            if open_child || now.saturating_sub(s.state_changed_at) < policy.archive_retention_ms() {
                continue;
            }
            push(
                &mut actions,
                &mut counts,
                action(
                    if mode.purges() { ActionKind::Purge } else { ActionKind::Remind },
                    if mode.purges() { "purge" } else { "purge_eligible" },
                    &s.id,
                    "archive retention elapsed",
                ),
            );
        }
        for (parent, count) in over_limit_children(sessions, policy) {
            if count >= policy.max_children {
                push(&mut actions, &mut counts, action(ActionKind::QueueChild, "queued", &parent, "at the concurrent child limit; use kode_dispatch_task queue"));
            }
        }
    }
    Plan {
        mode: match mode {
            Mode::DryRun => "dry_run",
            Mode::Apply => "apply",
            Mode::Purge => "purge",
        }
        .into(),
        actions,
        counts,
        tree: tree(sessions, policy, now),
    }
}

pub(super) fn safe_to_close(s: &Session) -> bool {
    !s.protected()
        && s.worktree
            .as_ref()
            .is_none_or(|w| w.merged())
}

/// Keep the newest GUI registration of (title, backend, cwd, native id);
/// archive the rest and remember their alias so transcripts stay reachable.
fn duplicate_aliases(
    sessions: &[Session],
    actions: &mut Vec<Action>,
    counts: &mut BTreeMap<String, usize>,
    chosen: &mut HashMap<String, String>,
) {
    let mut groups: BTreeMap<(String, String, String, String), Vec<&Session>> = BTreeMap::new();
    for s in sessions.iter().filter(|s| s.runtime == "kode" || s.runtime == "gui") {
        // A missing native id is not enough evidence to merge two sessions.
        if s.bot_main || s.native_id.trim().is_empty() || s.protected() || s.state == State::Archived {
            continue;
        }
        groups.entry(s.duplicate_key()).or_default().push(s);
    }
    for group in groups.values() {
        if group.len() < 2 {
            continue;
        }
        let keeper = group
            .iter()
            .max_by_key(|s| (s.updated_at, s.online))
            .map(|s| s.id.as_str())
            .unwrap_or_default();
        for s in group.iter().filter(|s| s.id != keeper) {
            let mut item = action(ActionKind::Archive, "duplicate_gui", &s.id, "duplicate GUI registration");
            item.alias_of = Some(keeper.into());
            chosen.insert(s.id.clone(), keeper.into());
            push(actions, counts, item);
        }
    }
}

fn over_limit_children(sessions: &[Session], policy: &Policy) -> BTreeMap<String, usize> {
    let mut active: BTreeMap<String, usize> = BTreeMap::new();
    for s in sessions {
        if let Some(parent) = s.parent_id.as_deref() {
            if s.online && matches!(s.state, State::Active | State::Idle) {
                *active.entry(parent.into()).or_default() += 1;
            }
        }
    }
    active.retain(|_, count| *count >= policy.max_children);
    active
}

/// Default list: online + recent sessions, children folded under their parent,
/// archived sessions in their own column. Remote nodes call the same function.
pub fn tree(sessions: &[Session], policy: &Policy, now: u64) -> TreeView {
    let recent_after = now.saturating_sub(policy.recent_window_ms());
    let mut nodes: BTreeMap<String, TreeNode> = BTreeMap::new();
    for s in sessions.iter().filter(|s| s.state != State::Purged) {
        nodes.insert(
            s.id.clone(),
            TreeNode {
                id: s.id.clone(),
                title: s.title.clone(),
                state: s.state,
                online: s.online,
                updated_at: s.updated_at,
                children: Vec::new(),
            },
        );
    }
    let mut folded = 0;
    for s in sessions.iter().filter(|s| !matches!(s.state, State::Archived | State::Purged)) {
        let Some(parent) = s.parent_id.as_deref() else { continue };
        if parent == s.id || !nodes.contains_key(parent) {
            continue;
        }
        let Some(node) = nodes.remove(&s.id) else { continue };
        if let Some(p) = nodes.get_mut(parent) {
            p.children.push(node);
            folded += 1;
        }
    }
    let archived: Vec<_> = sessions
        .iter()
        .filter(|s| s.state == State::Archived)
        .filter_map(|s| nodes.get(&s.id).cloned())
        .collect();
    let roots: Vec<_> = nodes
        .into_values()
        .filter(|node| node.state != State::Archived)
        .filter(|node| node.online || node.updated_at >= recent_after)
        .collect();
    TreeView {
        roots,
        archived,
        folded_children: folded,
        total: sessions.len(),
    }
}
