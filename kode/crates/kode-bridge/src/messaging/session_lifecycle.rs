//! Shared session lifecycle policy. The decision core is pure so the GUI, dsh
//! and every remote node use the same tree, archive and prune rules; only the
//! owner-side HTTP handlers mutate durable state.
//!
//! Two distinct operations are deliberately kept apart: `ReleaseProcess` stops
//! the agent while keeping the transcript (idle → resumable), whereas `Purge`
//! removes the record after the archive retention period. Archiving only hides
//! a session from the default list; archived sessions remain queryable and can
//! be restored.
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Workbench document holding lifecycle state (revision-CAS via `Store`).
pub const DOCUMENT: &str = "session-lifecycle";
pub const DEFAULT_IDLE_MINUTES: u64 = 30;
pub const MAX_IDLE_MINUTES: u64 = 7 * 24 * 60;
pub const DEFAULT_ARCHIVE_RETENTION_DAYS: u64 = 30;
pub const DEFAULT_MAX_CHILDREN: usize = 10;
pub const DEFAULT_RECENT_DAYS: u64 = 7;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const MINUTE_MS: u64 = 60 * 1000;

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
    pub fn from_settings(settings: &super::integrations::Settings) -> Self {
        Self {
            enabled: settings.session_lifecycle_enabled,
            idle_minutes: settings.session_idle_minutes,
            archive_retention_days: settings.session_archive_retention_days,
            max_children: settings.session_max_children as usize,
            recent_days: settings.session_recent_days,
        }
    }

    fn for_runtime(settings: &super::integrations::Settings) -> Self {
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

fn effective_idle_minutes(configured: u64, env_value: &str) -> u64 {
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

fn action(kind: ActionKind, category: &str, id: &str, reason: &str) -> Action {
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
                if let Some(w) = s.worktree.as_ref().filter(|w| w.merged()) {
                    let mut item = action(ActionKind::CleanupWorktree, "worktree", &s.id, "merged or settled worktree");
                    item.alias_of = Some(w.path.clone());
                    push(&mut actions, &mut counts, item);
                }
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

fn safe_to_close(s: &Session) -> bool {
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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ExecutionState {
    #[default]
    Active,
    Idle,
    Done,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Visibility {
    #[default]
    Visible,
    Archived,
    Purged,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "StoredStateRow", into = "StoredStateRow")]
pub struct StateRow {
    execution: ExecutionState,
    visibility: Visibility,
    pub reactivated_at: Option<u64>,
    pub state_changed_at: u64,
    pub alias_of: Option<String>,
}

// Keep the existing state field as a projection for older document readers.
// For version-one rows it also supplies the initial values for the two axes.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct StoredStateRow {
    state: State,
    execution: Option<ExecutionState>,
    visibility: Option<Visibility>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reactivated_at: Option<u64>,
    state_changed_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    alias_of: Option<String>,
}

impl From<StoredStateRow> for StateRow {
    fn from(row: StoredStateRow) -> Self {
        Self {
            execution: row.execution.unwrap_or(match row.state {
                State::Idle => ExecutionState::Idle,
                State::Done => ExecutionState::Done,
                _ => ExecutionState::Active,
            }),
            visibility: row.visibility.unwrap_or(match row.state {
                State::Archived => Visibility::Archived,
                State::Purged => Visibility::Purged,
                _ => Visibility::Visible,
            }),
            reactivated_at: row.reactivated_at,
            state_changed_at: row.state_changed_at,
            alias_of: row.alias_of,
        }
    }
}

impl From<StateRow> for StoredStateRow {
    fn from(row: StateRow) -> Self {
        Self {
            state: row.state(),
            execution: Some(row.execution),
            visibility: Some(row.visibility),
            reactivated_at: row.reactivated_at,
            state_changed_at: row.state_changed_at,
            alias_of: row.alias_of,
        }
    }
}

impl StateRow {
    pub(super) fn state(&self) -> State {
        match (self.visibility, self.execution) {
            (Visibility::Archived, _) => State::Archived,
            (Visibility::Purged, _) => State::Purged,
            (Visibility::Visible, ExecutionState::Active) => State::Active,
            (Visibility::Visible, ExecutionState::Idle) => State::Idle,
            (Visibility::Visible, ExecutionState::Done) => State::Done,
        }
    }
}

pub fn state_document(value: &Value) -> BTreeMap<String, StateRow> {
    value["sessions"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, row)| serde_json::from_value::<StateRow>(row.clone()).ok().map(|row| (id.clone(), row)))
        .collect()
}
pub fn states_to_value(states: &BTreeMap<String, StateRow>) -> Value {
    json!({"version":2,"sessions":states})
}

fn effective_state(stored: Option<&StateRow>, archived: bool, fallback: State) -> (State, Option<u64>) {
    let state = stored.map_or(fallback, |row| row.state());
    if archived && !matches!(state, State::Purged | State::Archived) {
        // The archive index carries no timestamp for the retention calculation.
        return (State::Archived, None);
    }
    (state, stored.map(|row| row.state_changed_at))
}

fn runtime_busy(dto: &Value) -> bool {
    matches!(dto["status"].as_str(), Some("busy" | "starting"))
}

fn runtime_aliases(dto: &Value) -> impl Iterator<Item = &str> {
    ["runtime_session_id", "session_uuid"]
        .into_iter()
        .filter_map(|key| dto[key].as_str())
        .filter(|id| !id.is_empty())
}

/// Apply the actions of a plan to the lifecycle document. Only archive/release
/// happen by default; `Mode::Purge` is required for record removal. Returns the
/// new document (the caller performs the revision-CAS save).
pub fn apply(
    states: &BTreeMap<String, StateRow>,
    planned: &Plan,
    now: u64,
    mode: Mode,
) -> Result<BTreeMap<String, StateRow>> {
    if !mode.writes() {
        return Ok(states.clone());
    }
    let mut next = states.clone();
    for item in &planned.actions {
        let row = next.get(&item.session_id).cloned().unwrap_or_default();
        let mut updated = row.clone();
        match item.kind {
            ActionKind::ReleaseProcess if row.visibility == Visibility::Visible && row.execution == ExecutionState::Active => {
                updated.execution = ExecutionState::Idle;
            }
            ActionKind::Archive if row.visibility == Visibility::Visible => {
                updated.visibility = Visibility::Archived;
                updated.alias_of.clone_from(&item.alias_of);
            }
            ActionKind::Purge if mode.purges() && row.visibility == Visibility::Archived => {
                updated.visibility = Visibility::Purged;
                updated.alias_of.clone_from(&item.alias_of);
            }
            _ => continue,
        }
        if updated != row {
            updated.state_changed_at = now;
            next.insert(item.session_id.clone(), updated);
        }
    }
    Ok(next)
}

/// Build the input rows from the runtime/messaging directory plus the lifecycle
/// document and the session tree. Kept here so every node sees the same fields.
pub fn sessions_from_directory<'a>(
    runtime_sessions: impl IntoIterator<Item = &'a Value>,
    states: &BTreeMap<String, StateRow>,
    links: &Value,
    archived_ids: &[String],
    now: u64,
) -> Vec<Session> {
    let archived: HashSet<&str> = archived_ids.iter().map(String::as_str).collect();
    let links = &links["links"];
    runtime_sessions
        .into_iter()
        .filter_map(|row| {
            let dto = &row["dto"];
            let id = row["local_id"].as_u64().or_else(|| dto["id"].as_u64())?;
            if id == 0 {
                return None;
            }
            let principal = format!("kode:runtime:gui:{id}");
            let id = id.to_string();
            let link = links.get(&principal).or_else(|| links.get(&id));
            let stored = states.get(&principal).or_else(|| states.get(&id));
            let is_archived = archived.contains(principal.as_str())
                || archived.contains(id.as_str())
                || runtime_aliases(dto).any(|alias| archived.contains(alias));
            let online = dto["owner_alive"] == true && dto["status"] != "exited";
            let fallback = if dto["status"] == "exited" { State::Done } else { State::Active };
            let (state, state_changed_at) = effective_state(stored, is_archived, fallback);
            let updated_at = dto["updated_at"].as_u64().unwrap_or(now);
            Some(Session {
                id: principal.clone(),
                title: dto["title"].as_str().unwrap_or_default().into(),
                runtime: dto["runtime"].as_str().unwrap_or("kode").into(),
                backend: dto["backend_key"].as_str().unwrap_or_default().into(),
                cwd: dto["cwd"].as_str().unwrap_or_default().into(),
                native_id: dto["session_uuid"].as_str()
                    .or_else(|| dto["runtime_session_id"].as_str())
                    .unwrap_or_default().into(),
                online: online && !matches!(state, State::Archived | State::Purged),
                busy: runtime_busy(dto),
                updated_at,
                state,
                state_changed_at: state_changed_at.unwrap_or(if state == State::Done { updated_at } else { now }),
                reactivated_at: stored.and_then(|row| row.reactivated_at),
                parent_id: link.and_then(|l| l["parent"].as_str()).map(str::to_owned),
                child_kind: link.and_then(|l| l["kind"].as_str()).map(str::to_owned),
                ..Default::default()
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session(id: &str) -> Session {
        Session {
            id: id.into(),
            title: "Commit Code".into(),
            runtime: "kode".into(),
            backend: "codex".into(),
            cwd: "/tmp/example".into(),
            native_id: format!("native-{id}"),
            online: true,
            updated_at: 1_000,
            state: State::Active,
            state_changed_at: 1_000,
            ..Default::default()
        }
    }
    fn policy() -> Policy { Policy::default() }

    #[test]
    fn defaults_match_the_requested_policy() {
        let p = policy();
        assert!(p.enabled);
        assert_eq!((p.idle_minutes, p.archive_retention_days, p.max_children, p.recent_days), (30, 30, 10, 7));
        assert_eq!(p.idle_timeout_ms(), 30 * MINUTE_MS);
        assert_eq!(p.archive_retention_ms(), 30 * DAY_MS);
        assert_eq!(p.recent_window_ms(), 7 * DAY_MS);
        p.validate().unwrap();
        assert!(Policy { idle_minutes: 0, ..p.clone() }.validate().is_err());
    }

    #[test]
    fn maintenance_has_a_short_startup_delay_and_a_long_idle_backstop() {
        assert!(MAINTENANCE_DELAY.as_secs() <= 2);
        assert!((900..=1800).contains(&MAINTENANCE_INTERVAL.as_secs()));
    }

    #[tokio::test]
    async fn archive_pair_rolls_back_on_stale_workspace_or_sql_failure() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "archive-test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "archive-test".into(),
            database: dir.path().join("backend.sqlite"),
            peers: vec![],
        }, &ctx).unwrap();
        let workspace = super::super::workspaces::ensure(&hub).unwrap();
        let revision = workspace["revision"].as_u64().unwrap();
        let mut value = workspace["value"].clone();
        value["global"]["archivedSessionIds"] = json!(["child"]);
        let before = hub.store.document(DOCUMENT).unwrap();
        let next = states_to_value(&BTreeMap::from([(
            "child".to_owned(),
            StateRow { visibility: Visibility::Archived, ..Default::default() },
        )]));
        let save = |expected| hub.store.save_documents([
            (DOCUMENT, before["revision"].as_u64().unwrap(), next.clone()),
            ("workspaces", expected, value.clone()),
        ]);
        assert!(save(revision + 1).unwrap_err().to_string().contains("configuration changed"));
        hub.store.db.lock().execute_batch(
            "CREATE TEMP TRIGGER reject_archive BEFORE UPDATE ON workbench_documents
             WHEN NEW.key='workspaces' BEGIN SELECT RAISE(ABORT,'injected archive failure'); END;",
        ).unwrap();
        assert!(save(revision).unwrap_err().to_string().contains("injected archive failure"));
        assert_eq!(hub.store.document(DOCUMENT).unwrap(), before);
        assert_eq!(hub.store.document("workspaces").unwrap(), workspace);
        hub.store.db.lock().execute_batch("DROP TRIGGER reject_archive").unwrap();
        save(revision).unwrap();
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "archived");
        assert_eq!(hub.store.document("workspaces").unwrap()["value"]["global"]["archivedSessionIds"], json!(["child"]));
    }

    #[tokio::test]
    async fn workspace_restore_clears_published_aliases_and_legacy_archive_membership() {
        let dir = tempfile::tempdir().unwrap();
        let config = || super::super::Config {
            node_id: "archive-alias-test".into(),
            database: dir.path().join("backend.sqlite"),
            peers: vec![],
        };
        let ctx = crate::build_test_ctx(Default::default(), "archive-alias-test".into());
        let hub = super::super::Hub::open_with_agent_home(config(), &ctx, dir.path().join("agent-home")).unwrap();
        let publication = serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "fixture",
            "sessions": [{"session_id": "child", "dto": {"native_thread_id": "native-child"}}],
        })).unwrap();
        let published = ctx.runtimes.publish(&ctx, publication).unwrap();
        let principal = format!("kode:runtime:gui:{}", published["sessions"][0]["id"].as_u64().unwrap());
        let start = super::super::workspaces::ensure(&hub).unwrap();
        let mut value = start["value"].clone();
        value["global"]["archivedSessionIds"] = json!(["child"]);
        value["global"]["workspaceIds"].as_array_mut().unwrap().push(json!("legacy"));
        value["tables"]["workspaces"]["legacy"] = json!({
            "path": dir.path(), "title": "Legacy fixture", "sessionIds": ["child"],
            "archivedSessionIds": [principal],
        });
        let archived = save_workspace_archive(&hub, start["revision"].as_u64().unwrap(), value).unwrap();
        let document = hub.store.document(DOCUMENT).unwrap();
        for id in ["child", "native-child", principal.as_str()] {
            assert_eq!(document["value"]["sessions"][id]["visibility"], "archived", "{id}");
        }
        let mut value = archived["value"].clone();
        value["global"]["archivedSessionIds"] = json!([]);
        save_workspace_archive(&hub, archived["revision"].as_u64().unwrap(), value).unwrap();
        drop(hub);
        drop(ctx);

        let ctx = crate::build_test_ctx(Default::default(), "archive-alias-test".into());
        let hub = super::super::Hub::open_with_agent_home(config(), &ctx, dir.path().join("agent-home")).unwrap();
        let workspaces = hub.store.document("workspaces").unwrap();
        assert_eq!(workspaces["value"]["tables"]["workspaces"]["legacy"]["archivedSessionIds"], json!([]));
        let archives = hub.reconcile_archive_visibility().unwrap();
        for id in ["child", "native-child", principal.as_str()] {
            assert!(!archives.ids.contains(id), "{id}");
        }
        let mut result = json!({"sessions":[{"runtime":"dsh","runtime_session_id":"child"}]});
        super::super::session_visibility::filter_archived(&mut result, &archives.ids);
        assert_eq!(result["sessions"].as_array().unwrap().len(), 1);
        drop(archives);

        let mut legacy = workspaces["value"].clone();
        legacy["tables"]["workspaces"]["legacy"]["archivedSessionIds"] = json!([principal]);
        hub.store.save_document("workspaces", workspaces["revision"].as_u64().unwrap(), legacy).unwrap();
        assert!(hub.reconcile_archive_visibility().unwrap().ids.contains(&principal));
        let command = serde_json::from_value(json!({"action":"restore-session","session_id":"child"})).unwrap();
        assert_eq!(super::super::workspaces::local(&hub, command).unwrap()["restored"], true);
        assert!(!hub.reconcile_archive_visibility().unwrap().ids.contains(&principal));
    }

    #[test]
    fn idle_override_preserves_configuration_for_invalid_values() {
        assert_eq!(effective_idle_minutes(45, "10"), 10);
        for invalid in ["", "invalid", "0", "10081"] {
            assert_eq!(effective_idle_minutes(45, invalid), 45);
        }
    }

    #[test]
    fn state_machine_separates_process_release_from_record_removal() {
        assert_eq!(transition(State::Active, State::Idle).unwrap(), State::Idle);
        assert_eq!(transition(State::Idle, State::Active).unwrap(), State::Active);
        assert_eq!(transition(State::Idle, State::Done).unwrap(), State::Done);
        assert_eq!(transition(State::Archived, State::Active).unwrap(), State::Active);
        assert_eq!(transition(State::Archived, State::Purged).unwrap(), State::Purged);
        assert!(transition(State::Active, State::Purged).is_err(), "records are not deleted without archiving");
        assert!(transition(State::Purged, State::Active).is_err());
    }

    #[test]
    fn dry_run_does_not_change_state_and_lists_categories() {
        let now = 1_000_000;
        let mut old = session("old");
        old.updated_at = 10_000;
        let mut new = session("new");
        new.updated_at = 20_000;
        new.native_id = old.native_id.clone();
        old.native_id = new.native_id.clone();
        let sessions = vec![old, new];
        let planned = plan(&sessions, &policy(), now, Mode::DryRun);
        assert!(planned.counts.get("duplicate_gui").is_some());
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::Archive && a.alias_of.as_deref() == Some("new")));
        let empty = BTreeMap::new();
        assert_eq!(apply(&empty, &planned, now, Mode::DryRun).unwrap(), empty);
        let applied = apply(&empty, &planned, now, Mode::Apply).unwrap();
        assert_ne!(applied, empty, "an apply writes the state document");
        assert_eq!(applied["old"].state(), State::Archived);
        assert_eq!(applied["old"].alias_of.as_deref(), Some("new"));
    }

    #[test]
    fn idle_timeout_releases_process_but_keeps_transcript_and_resumes() {
        let sessions = vec![session("a")];
        let now = 1_000 + DEFAULT_IDLE_MINUTES * MINUTE_MS;
        let early = plan(&sessions, &policy(), now - 1, Mode::Apply);
        assert!(!early.actions.iter().any(|a| a.kind == ActionKind::ReleaseProcess));
        let planned = plan(&sessions, &policy(), now, Mode::Apply);
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::ReleaseProcess));
        let states = apply(&BTreeMap::new(), &planned, now, Mode::Apply).unwrap();
        assert_eq!(states["a"].state(), State::Idle);
        let mut resumed = sessions[0].clone();
        resumed.state = State::Idle;
        assert_eq!(transition(resumed.state, State::Active).unwrap(), State::Active);
    }

    #[test]
    fn execution_release_and_visibility_round_trip_independently() {
        let initial = state_document(&json!({
            "version": 1,
            "sessions": {"child": {"state": "active", "reactivated_at": 20}},
        }));
        let mut child = session("child");
        child.updated_at = 20;
        child.reactivated_at = Some(20);
        let now = 20 + DEFAULT_IDLE_MINUTES * MINUTE_MS;
        let planned = plan(&[child], &policy(), now, Mode::Apply);
        let released = apply(&initial, &planned, now, Mode::Apply).unwrap();
        assert_eq!(released["child"].execution, ExecutionState::Idle);
        assert_eq!(released["child"].visibility, Visibility::Visible);
        assert_eq!(released["child"].reactivated_at, Some(20));

        let mut archived = released;
        archived.get_mut("child").unwrap().visibility = Visibility::Archived;
        let document = states_to_value(&archived);
        assert_eq!(document["sessions"]["child"]["state"], "archived");
        assert_eq!(document["sessions"]["child"]["execution"], "idle");
        assert_eq!(state_document(&document), archived);
    }

    #[test]
    fn exceptions_are_reminded_not_closed_or_archived() {
        let now = 1_000 + DEFAULT_IDLE_MINUTES * MINUTE_MS;
        let mut question = session("q");
        question.pending_question = true;
        let mut plan_pending = session("p");
        plan_pending.pending_plan = true;
        let mut dirty = session("d");
        dirty.worktree = Some(Worktree { path: "/tmp/wt".into(), state: WorktreeState::Dirty, dirty: true, unpushed: false });
        let mut unpushed = session("u");
        unpushed.worktree = Some(Worktree { path: "/tmp/wt2".into(), state: WorktreeState::Dirty, dirty: false, unpushed: true });
        let planned = plan(&[question, plan_pending, dirty, unpushed], &policy(), now, Mode::Apply);
        assert_eq!(planned.counts.get("protected"), Some(&4));
        assert!(!planned.actions.iter().any(|a| matches!(a.kind, ActionKind::ReleaseProcess | ActionKind::Archive)));
        assert!(planned.actions.iter().all(|a| a.kind == ActionKind::Remind));
    }

    #[test]
    fn settled_worktree_lifecycles_are_not_treated_as_unmerged() {
        // `synced` (primary checkout has the work) and `clean` (nothing was
        // ever committed here) are the most settled values; the older merged*
        // values describe how the work got back into the base.
        for lifecycle in ["synced", "clean", "merged", "merged_pending_sync", "cleanable"] {
            let row = json!({"path":"/tmp/wt","lifecycle":lifecycle,"dirty":false,"dirty_count":0,"unpushed_count":0});
            let worktree = worktree_from_scan_row(&row);
            assert_eq!(worktree.state, WorktreeState::Merged, "{lifecycle}");
            assert!(worktree.merged(), "{lifecycle}");
            let mut parent = session("parent");
            parent.state = State::Archived;
            let mut child = session("child");
            child.parent_id = Some("parent".into());
            child.worktree = Some(worktree);
            let planned = plan(&[parent, child], &policy(), 1_000, Mode::Apply);
            assert!(planned.actions.iter().any(|a| a.kind == ActionKind::Archive && a.category == "cascade"), "{lifecycle}: {planned:?}");
            assert!(planned.actions.iter().any(|a| a.kind == ActionKind::CleanupWorktree), "{lifecycle}: {planned:?}");
            assert!(!planned.actions.iter().any(|a| a.kind == ActionKind::Remind), "{lifecycle} must not be protected: {planned:?}");
        }
        // Unfinished work and local changes still protect the session.
        for lifecycle in ["active", "pushed", "mr_open"] {
            let row = json!({"path":"/tmp/wt","lifecycle":lifecycle});
            assert_eq!(worktree_from_scan_row(&row).state, WorktreeState::Unmerged, "{lifecycle}");
        }
        for (field, value) in [("dirty", json!(true)), ("dirty_count", json!(2)), ("unpushed_count", json!(3))] {
            let row = json!({"path":"/tmp/wt","lifecycle":"synced", field: value});
            let worktree = worktree_from_scan_row(&row);
            assert_eq!(worktree.state, WorktreeState::Dirty, "{field}");
            assert!(!worktree.merged(), "{field}");
            let mut child = session("child");
            child.parent_id = Some("parent".into());
            child.worktree = Some(worktree);
            let mut parent = session("parent");
            parent.state = State::Archived;
            let planned = plan(&[parent, child], &policy(), 1_000, Mode::Apply);
            assert!(planned.actions.iter().any(|a| a.kind == ActionKind::Remind), "{field}: {planned:?}");
            assert!(!planned.actions.iter().any(|a| matches!(a.kind, ActionKind::Archive | ActionKind::CleanupWorktree)), "{field}: {planned:?}");
        }
    }

    #[test]
    fn only_parent_archive_cascades_with_worktree_cleanup() {
        let mut parent = session("parent");
        parent.task_status = Some("done".into());
        let mut child = session("child");
        child.parent_id = Some("parent".into());
        child.worktree = Some(Worktree { path: "/tmp/merged".into(), state: WorktreeState::Merged, ..Default::default() });
        let mut grandchild = session("grandchild");
        grandchild.parent_id = Some("child".into());
        assert!(!has_work(&plan(&[parent.clone(), child.clone(), grandchild.clone()], &policy(), 1_000, Mode::Apply)));
        parent.state = State::Archived;
        let planned = plan(&[parent, child, grandchild], &policy(), 1_000, Mode::Apply);
        let archived: Vec<_> = planned.actions.iter().filter(|a| a.kind == ActionKind::Archive).collect();
        assert_eq!(archived.len(), 2, "parent archive cascades to nested children");
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::CleanupWorktree));
    }

    #[test]
    fn parent_archive_cascades_children_reactivated_before_the_archive() {
        let mut parent = session("parent");
        parent.state = State::Archived;
        parent.state_changed_at = 2_000;
        let mut before = session("before");
        before.parent_id = Some("parent".into());
        before.reactivated_at = Some(1_500);
        let mut after = session("after");
        after.parent_id = Some("parent".into());
        after.reactivated_at = Some(2_500);
        let mut running = session("running");
        running.parent_id = Some("parent".into());
        running.reactivated_at = Some(1_500);
        running.busy = true;
        let planned = plan(&[parent, before, after, running], &policy(), 5_000, Mode::Apply);
        let cascaded: HashSet<_> = planned.actions.iter()
            .filter(|item| item.kind == ActionKind::Archive && item.category == "cascade")
            .map(|item| item.session_id.as_str())
            .collect();
        assert_eq!(cascaded, HashSet::from(["before"]), "{planned:?}");
        assert!(planned.actions.iter().any(|item| item.kind == ActionKind::Remind && item.session_id == "running"), "{planned:?}");
        assert!(!planned.actions.iter().any(|item| item.session_id == "after" && item.kind == ActionKind::Archive), "{planned:?}");
    }

    #[test]
    fn concurrency_limit_queues_through_the_existing_dispatcher() {
        let parent = "parent";
        let mut sessions = vec![session("parent")];
        for i in 0..DEFAULT_MAX_CHILDREN {
            let mut child = session(&format!("c{i}"));
            child.parent_id = Some(parent.into());
            sessions.push(child);
        }
        assert_eq!(admit(&sessions, parent, &policy()), Admission::Queue);
        let planned = plan(&sessions, &policy(), 1_000, Mode::DryRun);
        assert_eq!(planned.counts.get("queued"), Some(&1));
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::QueueChild));
        sessions.pop();
        assert_eq!(admit(&sessions, parent, &policy()), Admission::Start);
        assert_eq!(admit(&sessions, parent, &Policy { enabled: false, ..policy() }), Admission::Start);
    }

    #[test]
    fn purge_requires_explicit_flag_and_no_incomplete_children() {
        let now = 31 * DAY_MS;
        let mut archived = session("old");
        archived.state = State::Archived;
        archived.state_changed_at = 1_000;
        archived.online = false;
        let dry = plan(&[archived.clone()], &policy(), now, Mode::DryRun);
        assert!(dry.counts.get("purge_eligible").is_some());
        assert!(!dry.actions.iter().any(|a| a.kind == ActionKind::Purge));
        let applied = plan(&[archived.clone()], &policy(), now, Mode::Apply);
        assert!(!applied.actions.iter().any(|a| a.kind == ActionKind::Purge));
        let purged = plan(&[archived.clone()], &policy(), now, Mode::Purge);
        assert!(purged.actions.iter().any(|a| a.kind == ActionKind::Purge));
        let states = apply(&BTreeMap::from([("old".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 1_000, alias_of: None, ..Default::default() })]), &purged, now, Mode::Purge).unwrap();
        assert_eq!(states["old"].state(), State::Purged);
        let mut child = session("child");
        child.parent_id = Some("old".into());
        let blocked = plan(&[archived, child], &policy(), now, Mode::Purge);
        assert!(!blocked.actions.iter().any(|a| a.kind == ActionKind::Purge), "incomplete child protects the record");
    }

    #[test]
    fn stale_finished_sessions_archive_but_never_delete() {
        let now = 40 * DAY_MS;
        let mut stale = session("stale");
        stale.state = State::Done;
        stale.online = false;
        stale.updated_at = 1_000;
        let mut fresh = session("fresh");
        fresh.state = State::Done;
        fresh.online = false;
        fresh.updated_at = now - DAY_MS;
        let planned = plan(&[stale, fresh], &policy(), now, Mode::Apply);
        assert_eq!(planned.counts.get("stale_archive"), Some(&1));
        assert_eq!(planned.actions.iter().filter(|a| a.kind == ActionKind::Archive).count(), 1);
        assert!(!planned.actions.iter().any(|a| a.kind == ActionKind::Purge));
        let states = apply(&BTreeMap::new(), &planned, now, Mode::Apply).unwrap();
        assert_eq!(states["stale"].state(), State::Archived);
        assert!(!states.contains_key("fresh"));
    }

    #[test]
    fn master_switch_disables_all_automatic_actions() {
        let now = 1_000 + 60 * MINUTE_MS;
        let a = session("a");
        let mut b = session("b");
        b.native_id = a.native_id.clone();
        b.updated_at = 2_000;
        let planned = plan(&[a, b], &Policy { enabled: false, ..policy() }, now, Mode::Apply);
        assert!(planned.actions.is_empty());
        assert!(planned.counts.is_empty());
        assert!(apply(&BTreeMap::new(), &planned, now, Mode::Apply).unwrap().is_empty());
    }

    #[test]
    fn tree_folds_children_hides_archived_and_applies_recent_window() {
        let now = 8 * DAY_MS;
        let mut parent = session("parent");
        parent.online = true;
        let mut child = session("child");
        child.parent_id = Some("parent".into());
        let mut old = session("old");
        old.online = false;
        old.updated_at = 1_000;
        let mut archived = session("archived");
        archived.state = State::Archived;
        archived.online = false;
        archived.parent_id = Some("parent".into());
        let view = tree(&[parent, child, old, archived], &policy(), now);
        assert_eq!(view.roots.len(), 1, "only online/recent roots");
        assert_eq!(view.roots[0].children.len(), 1);
        assert_eq!(view.roots[0].children[0].id, "child");
        assert_eq!(view.folded_children, 1);
        assert_eq!(view.archived.len(), 1);
        assert_eq!(view.archived[0].id, "archived");
        assert_eq!(view.total, 4);
    }

    #[tokio::test]
    async fn creation_admission_counts_only_live_children_of_this_parent() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "admission-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let register = |id: &str| hub.store.register(super::super::model::RegisterRequest {
            session_id: id.into(), title: "child".into(), runtime: "kode".into(), owner_token: None,
        });
        let mut links = serde_json::Map::new();
        for i in 0..DEFAULT_MAX_CHILDREN {
            let id = format!("child-{i}");
            register(&id).unwrap();
            links.insert(id, json!({"parent":"parent","kind":"subtask","title":"child"}));
        }
        register("other-parent-child").unwrap();
        links.insert("other-parent-child".into(), json!({"parent":"other","kind":"subtask"}));
        let doc = hub.store.document("session-tree").unwrap();
        hub.store.save_document("session-tree", doc["revision"].as_u64().unwrap(), json!({"version":1,"links":links})).unwrap();
        let (_, admission) = admission_for_parent(&hub, "parent");
        assert_eq!(admission, Admission::Queue, "the eleventh child queues");
        assert_eq!(admission_for_parent(&hub, "other").1, Admission::Start);
        let doc = hub.store.document(DOCUMENT).unwrap();
        hub.store.save_document(DOCUMENT, doc["revision"].as_u64().unwrap(), states_to_value(&BTreeMap::from([
            ("child-0".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 1, alias_of: None, ..Default::default() }),
        ]))).unwrap();
        assert_eq!(admission_for_parent(&hub, "parent").1, Admission::Start, "an archived child frees a slot");
    }

    #[tokio::test]
    async fn background_pass_writes_nothing_without_work() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "maintain-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        assert!(maintain(&hub).unwrap().is_none());
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["revision"], 0);
    }

    #[tokio::test]
    async fn idle_inventory_protects_pending_dsh_sessions_without_gui_registration() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "pending-idle-test".into(),
            database: dir.path().join("backend.sqlite"),
            peers: vec![],
        }, &ctx).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "plan".into(),
            title: "Plan".into(),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();
        ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "fixture",
            "sessions": [
                {"session_id": "question", "dto": {"status": "idle"},
                    "events": [{"key": "q", "kind": "ask_user_question", "payload": {}}]},
                {"session_id": "plan", "dto": {"status": "idle"},
                    "events": [{"key": "p", "kind": "plan_proposed", "payload": {}}]}
            ]
        })).unwrap()).unwrap();
        let now = crate::now_ms() + 30 * MINUTE_MS;
        let snapshot = snapshot(&hub, now).unwrap();
        let registered = snapshot.sessions.iter().find(|row| row.id == "plan").unwrap();
        assert!(registered.pending_plan);
        let runtime_only = snapshot.sessions.iter().find(|row| row.native_id == "question").unwrap();
        assert!(runtime_only.pending_question);
        let planned = plan(&snapshot.sessions, &policy(), now, Mode::Apply);
        assert!(!has_work(&planned), "{planned:?}");
    }

    #[test]
    fn only_archive_and_release_count_as_background_work() {
        let mut planned = plan(&[], &policy(), 1_000, Mode::DryRun);
        assert!(!has_work(&planned));
        planned.actions.push(action(ActionKind::Remind, "protected", "s", "pending"));
        assert!(!has_work(&planned), "a reminder alone writes nothing");
        planned.actions.push(action(ActionKind::Archive, "stale_archive", "s", "old"));
        assert!(has_work(&planned));
    }

    #[test]
    fn directory_rows_are_read_by_the_same_shape_on_every_node() {
        let rows = vec![json!({"local_id":42,"dto":{"runtime":"gui","status":"idle","title":"Commit Code","backend_key":"codex","cwd":"/tmp/example","session_uuid":"uuid-42","owner_alive":true}})];
        let links = json!({"links":{"kode:runtime:gui:42":{"parent":"session-root","kind":"subtask"}}});
        let sessions = sessions_from_directory(&rows, &BTreeMap::new(), &links, &[], 1_000);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "kode:runtime:gui:42");
        assert_eq!(sessions[0].native_id, "uuid-42");
        assert_eq!(sessions[0].parent_id.as_deref(), Some("session-root"));
    }

    #[test]
    fn directory_archive_aliases_take_precedence_over_done() {
        let rows = [json!({"local_id":42,"dto":{
            "runtime":"dsh", "runtime_session_id":"dsh-id", "session_uuid":"uuid",
            "status":"exited", "owner_alive":true
        }})];
        for alias in ["dsh-id", "uuid"] {
            let archived = [alias.to_owned()];
            for (stored, expected) in [(State::Done, State::Archived), (State::Purged, State::Purged)] {
                let states = BTreeMap::from([("kode:runtime:gui:42".into(), StateRow::from(StoredStateRow {
                    state: stored,
                    state_changed_at: 1,
                    ..Default::default()
                }))]);
                let sessions = sessions_from_directory(&rows, &states, &Value::Null, &archived, 100_000);
                assert_eq!(sessions[0].state, expected, "archive alias {alias}");
                assert!(!sessions[0].online);
                if expected == State::Archived {
                    assert_eq!(sessions[0].state_changed_at, 100_000);
                    let restored = sessions_from_directory(&rows, &states, &Value::Null, &[], 100_000);
                    assert_eq!(restored[0].state, State::Done);
                }
            }
        }
    }

    #[tokio::test]
    async fn snapshot_dedupes_runtime_aliases_and_separates_archived_children() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open_with_agent_home(
            super::super::Config {
                node_id: "archive-snapshot-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
            dir.path().join("agent-home"),
        ).unwrap();
        for id in ["parent", "registered-dsh", "registered-uuid", "registered-purged"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        hub.store.save_document(DOCUMENT, 0, states_to_value(&BTreeMap::from([
            ("registered-dsh".into(), StateRow { execution: ExecutionState::Done, ..Default::default() }),
            ("registered-uuid".into(), StateRow { execution: ExecutionState::Done, ..Default::default() }),
            ("registered-purged".into(), StateRow { visibility: Visibility::Purged, ..Default::default() }),
        ]))).unwrap();
        hub.store.save_document("session-tree", 0, json!({"version":1,"links":{
            "registered-dsh":{"parent":"parent","kind":"helper"},
            "registered-uuid":{"parent":"parent","kind":"helper"}
        }})).unwrap();
        let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"fixture","sessions":[
                {"session_id":"registered-dsh","dto":{"status":"exited","session_uuid":"archive-by-uuid"}},
                {"session_id":"archive-by-dsh","dto":{"status":"exited","session_uuid":"registered-uuid"}},
                {"session_id":"only-projection","dto":{"status":"exited","session_uuid":"archive-only"}},
                {"session_id":"ordinary-projection","dto":{"status":"idle"}},
                {"session_id":"aliased-projection","dto":{"status":"idle","session_uuid":"aliased-uuid"}}
            ]
        })).unwrap()).unwrap();
        let projection_id = |index: usize| format!("kode:runtime:gui:{}", published["sessions"][index]["id"]);
        let now = crate::now_ms();
        let workspaces = super::super::workspaces::ensure(&hub).unwrap();
        let mut value = workspaces["value"].clone();
        value["global"]["archivedSessionIds"] = json!([
            "archive-by-uuid", "archive-by-dsh", "archive-only", "registered-purged"
        ]);
        let saved = hub.store.save_document("workspaces", workspaces["revision"].as_u64().unwrap(), value.clone()).unwrap();

        let snapshot = read_snapshot(&hub, now, false).unwrap();
        assert_eq!(snapshot.sessions.len(), 7);
        let session = |id: &str| snapshot.sessions.iter().find(|row| row.id == id).unwrap();
        assert_eq!(session("registered-dsh").state, State::Archived);
        assert_eq!(session("registered-uuid").state, State::Archived);
        assert_eq!(session("registered-purged").state, State::Purged);
        assert!(!session("registered-dsh").online);
        let archived = inventory_tree(&hub, now).unwrap();
        let ids = |rows: &[TreeNode]| rows.iter().map(|row| row.id.clone()).collect::<HashSet<_>>();
        assert_eq!(ids(&archived.roots), HashSet::from(["parent".to_owned(), projection_id(3), projection_id(4)]));
        assert_eq!(ids(&archived.archived), HashSet::from([
            "registered-dsh".to_owned(), "registered-uuid".to_owned(), projection_id(2)
        ]));
        assert!(archived.roots.iter().all(|row| row.children.is_empty()));
        assert_eq!(archived.folded_children, 0);

        value["global"]["archivedSessionIds"] = json!([]);
        hub.store.save_document("workspaces", saved["revision"].as_u64().unwrap(), value).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "aliased-uuid".into(), title: "Aliased".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let restored = inventory_tree(&hub, now).unwrap();
        let parent = restored.roots.iter().find(|row| row.id == "parent").unwrap();
        assert!(restored.archived.is_empty());
        assert_eq!(restored.folded_children, 2);
        assert_eq!(ids(&parent.children), HashSet::from(["registered-dsh".into(), "registered-uuid".into()]));
        assert!(parent.children.iter().all(|row| row.state == State::Done && row.online));
        assert!(restored.roots.iter().any(|row| row.id == "aliased-uuid"));
        assert!(!restored.roots.iter().any(|row| row.id == projection_id(4)));

        let effects = [json!({"kind":"release_process","session_id":"aliased-uuid"})];
        let (released, ()) = tokio::join!(release_processes(&ctx, &effects), async {
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let claimed = ctx.runtimes.claim("dsh", "fixture").unwrap();
                    if let Some(command) = claimed["commands"].as_array().unwrap().first() {
                        assert_eq!(command["session_id"], "aliased-projection");
                        assert_eq!(command["kind"], "release");
                        ctx.runtimes.settle("dsh", "fixture", command["id"].as_str().unwrap(),
                            json!({"value":{"accepted":true}})).unwrap();
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }).await.unwrap();
        });
        assert_eq!(released[0]["released"], true);
    }

    #[test]
    fn bot_main_sessions_are_exempt_from_release_archive_and_purge() {
        let now = 40 * DAY_MS;
        let mut idle_main = session("bot-idle");
        idle_main.bot_main = true;
        idle_main.online = true;
        idle_main.state = State::Active;
        idle_main.updated_at = 1_000;
        let release_at = idle_main.updated_at + 30 * MINUTE_MS;
        let ordinary = session("ordinary");
        let at_timeout = plan(&[idle_main.clone(), ordinary], &policy(), release_at, Mode::Apply);
        assert_eq!(at_timeout.counts.get("idle_release"), Some(&1));
        assert!(at_timeout.actions.iter().all(|action| action.session_id == "ordinary"));

        let mut done_main = session("bot-done");
        done_main.bot_main = true;
        done_main.online = false;
        done_main.state = State::Done;
        done_main.updated_at = 1_000;
        done_main.task_status = Some("done".into());

        let mut dup_main = session("bot-dup");
        dup_main.bot_main = true;
        dup_main.native_id = idle_main.native_id.clone();

        let mut archived_main = session("bot-archived");
        archived_main.bot_main = true;
        archived_main.state = State::Archived;
        archived_main.state_changed_at = 1_000;

        let planned = plan(&[idle_main, done_main, dup_main, archived_main], &policy(), now, Mode::Purge);
        assert!(planned.actions.is_empty(), "bot main sessions must not generate lifecycle actions: {:?}", planned.actions);
    }

    #[tokio::test]
    async fn done_sessions_release_their_process_without_an_idle_timeout() {
        let now = 1_000;
        let mut done = session("done");
        done.state = State::Done;
        let planned = plan(&[done.clone()], &policy(), now, Mode::Apply);
        assert_eq!(planned.counts.get("done_release"), Some(&1), "{planned:?}");
        assert!(planned.actions.iter().any(|a| a.kind == ActionKind::ReleaseProcess));
        let states = BTreeMap::from([("done".into(), StateRow { reactivated_at: None, execution: ExecutionState::Done, state_changed_at: now, alias_of: None, ..Default::default() })]);
        assert_eq!(apply(&states, &planned, now, Mode::Apply).unwrap(), states, "releasing a done session keeps its state");
        assert!(has_work(&planned));
    }

    #[tokio::test]
    async fn mark_done_never_resurrects_archived_records() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "mark-done-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let document = hub.store.document(DOCUMENT).unwrap();
        hub.store.save_document(DOCUMENT, document["revision"].as_u64().unwrap(), states_to_value(&BTreeMap::from([
            ("archived".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 1, alias_of: Some("keeper".into()), ..Default::default() }),
        ]))).unwrap();
        assert!(!mark_done(&hub, &["archived".into()]).unwrap());
        let revision = hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap();
        assert!(!mark_done(&hub, &["archived".into()]).unwrap(), "idempotent for an archived record");
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap(), revision);
        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["archived"].state(), State::Archived, "archived rows must not become active again");
        assert_eq!(states["archived"].alias_of.as_deref(), Some("keeper"));
        assert!(mark_done(&hub, &["active".into()]).unwrap(), "an unfinished session can be marked done");
        assert_eq!(state_document(&hub.store.document(DOCUMENT).unwrap()["value"])["active"].state(), State::Done);
    }

    #[tokio::test]
    async fn reused_child_completion_releases_on_turn_wake_without_retiring() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "completion-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let register = |id: &str| hub.store.register(super::super::model::RegisterRequest {
            session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
        });
        register("parent").unwrap();
        let child_token = register("child").unwrap().owner_token;
        let tree = hub.store.document("session-tree").unwrap();
        hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(),
            json!({"version":1,"links":{"child":{"parent":"parent","kind":"helper","title":"调研","created":1}}})).unwrap();
        save_test_task(&hub, "previous-assignment", "done", crate::now_ms().saturating_sub(1_000));
        assert!(mark_done(&hub, &["child".into()]).unwrap());
        let address = |id: &str| super::super::model::Address { node_id: hub.node_id().into(), session_id: id.into() };
        let assignment = hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None, target: address("child"), content: "请调研".into(), title: None,
            idempotency_key: "assign-1".into(), in_reply_to: None, interrupt: false, ttl_seconds: 86400,
        }).unwrap();
        assert_eq!(hub.claim("child").unwrap().len(), 1);
        hub.settle("child", &assignment.id, super::super::model::Status::Accepted, None).unwrap();
        let wake_at = state_document(&hub.store.document(DOCUMENT).unwrap()["value"])["child"].reactivated_at;
        assert!(wake_at.is_some(), "assignment reactivates the child");
        let publish = |status, key| ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"fixture","sessions":[
                {"session_id":"child","dto":{"status":status},"events":[
                    {"key":key,"kind":"session.status","payload":{"status":status}}
                ]}
            ]
        })).unwrap()).unwrap();
        hub.ext.store.set_state("runtime_cursor", &json!(ctx.runtimes.latest_event())).unwrap();
        publish("busy", "busy");
        let content = "\u{72b6}\u{6001}\u{ff1a}\u{5b8c}\u{6210}\nThe change was merged.";
        assert!(!mark_done_on_completion(&hub, "child", "Status: blocked", Some(&assignment.id)).unwrap());
        assert!(!mark_done_on_completion(&hub, "unknown", content, Some(&assignment.id)).unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/v1/messaging/messages", listener.local_addr().unwrap());
        let router = super::super::api::router(hub.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let reply = json!({
            "target": address("parent"), "content": content, "idempotency_key": "reply-1",
            "in_reply_to": assignment.id, "interrupt": false, "ttl_seconds": 86400
        });
        let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(30)).build().unwrap();
        let send = || client.post(&url).bearer_auth(&child_token).json(&reply).send();
        send().await.unwrap().error_for_status().unwrap();
        let document = hub.store.document(DOCUMENT).unwrap();
        let states = state_document(&document["value"]);
        assert_eq!(states["child"].state(), State::Done);
        assert_eq!(states["child"].reactivated_at, wake_at);
        send().await.unwrap().error_for_status().unwrap();
        assert_eq!(hub.store.document(DOCUMENT).unwrap(), document);
        server.abort();
        let replies = hub.claim("parent").unwrap();
        assert_eq!(replies.len(), 1);
        hub.settle("parent", &replies[0].id, super::super::model::Status::Accepted, None).unwrap();
        let workspace = super::super::workspaces::ensure(&hub).unwrap();
        let mut wake = hub.store.lifecycle_wake.subscribe();
        super::super::ext::spawn_projector(hub.clone());
        let published = publish("idle", "idle");
        tokio::time::timeout(std::time::Duration::from_secs(5), wake.changed())
            .await.expect("terminal turn wakes maintenance").unwrap();
        let id = published["sessions"][0]["id"].as_u64().unwrap();
        assert_eq!(hub.ext.store.last_session_lifecycle(id).unwrap().unwrap().0, "session.turn_completed");
        let result = maintain(&hub).unwrap().unwrap();
        assert_eq!(result["actions"].as_array().unwrap().len(), 1, "{result}");
        assert_eq!(result["actions"][0]["category"], "done_release", "{result}");
        assert_eq!(result["effects"][0]["kind"], "release_process", "{result}");
        assert_eq!(hub.store.document("workspaces").unwrap(), workspace);
        drop(hub.reconcile_archive_visibility().unwrap());
        assert!(ctx.runtimes.events_after(0, 500).unwrap().iter().all(|event| {
            event.session_id != id || event.r#type != "session.exited"
        }));
    }

    #[test]
    fn reused_child_archives_at_the_completion_retention_boundary() {
        let mut child = session("child");
        child.state = State::Done;
        child.online = false;
        child.task_status = Some("done".into());
        child.task_closed_at = Some(child.updated_at);
        child.reactivated_at = Some(child.updated_at + DAY_MS);
        child.state_changed_at = child.updated_at + 2 * DAY_MS;
        let deadline = child.state_changed_at + 30 * DAY_MS;
        assert!(!has_work(&plan(&[child.clone()], &policy(), deadline - 1, Mode::Apply)));
        let planned = plan(&[child], &policy(), deadline, Mode::Apply);
        assert_eq!(planned.actions.len(), 1);
        assert_eq!(planned.actions[0].category, "stale_archive");
    }

    #[tokio::test]
    async fn finished_board_task_releases_its_child_without_archiving() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "task-done-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let bots = hub.store.document("bots").unwrap();
        hub.store.save_document("bots", bots["revision"].as_u64().unwrap(), json!({
            "bots": [{"id":"bot_pm","name":"PM","backend_key":"tclaude","main_session":{"runtime":"dsh","session_id":"parent"}}]
        })).unwrap();
        for id in ["parent", "child"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        let input = serde_json::from_value(json!({
            "bot":"bot_pm","title":"Ship","status":"done",
            "session":{"runtime":"dsh","session_id":"child"}
        })).unwrap();
        assert!(super::super::ext::tasks::apply_change(&hub, super::super::ext::tasks::Change::Upsert { task: input }).is_ok());
        let tree = hub.store.document("session-tree").unwrap();
        assert_eq!(tree["value"]["links"]["child"]["parent"], "parent");
        assert_eq!(tree["value"]["links"]["child"]["kind"], "subtask");
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "done", "the bound session is done at once");
        let result = settle(&hub).unwrap().unwrap();
        assert_eq!(result["counts"], json!({"done_release":1}), "{result}");
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "done");
        assert!(archive_ids(&hub.store.document("workspaces").unwrap()["value"]).is_empty());
    }

    #[tokio::test]
    async fn reactivate_clears_archived_session_ids_and_preserves_wake_on_completion() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "wake-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "child".into(), title: "child".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let index = hub.store.document("session-index").unwrap();
        hub.store.save_document("session-index", index["revision"].as_u64().unwrap(),
            json!({"native_sessions":[{"dsh_session_id":"child","session_id":"child-alias"}]})).unwrap();
        let workspace_dir = dir.path().join("example");
        std::fs::create_dir(&workspace_dir).unwrap();
        let workspace_path = super::super::workspaces::canonical(workspace_dir.to_str().unwrap()).unwrap();
        let value = json!({
            "version": 2,
            "global": {
                "initialized": true,
                "workspaceIds": ["test"],
                "archivedSessionIds": ["child", "child-alias", "other"],
                "pinnedSessionIds": []
            },
            "tables": {"workspaces": {"test": {
                "path": workspace_path, "title": "Example", "sessionIds": [],
                "archivedSessionIds": ["child-alias", "other"]
            }}}
        });
        super::super::workspaces::validate(&value).expect("valid isolated workspace fixture");
        hub.store.save_document("workspaces", 0, value).unwrap();
        save_test_task(&hub, "old", "done", crate::now_ms().saturating_sub(1_000));

        assert!(reactivate(&hub, "child").unwrap());
        let workspace = hub.store.document("workspaces").unwrap();
        assert_eq!(workspace["value"]["global"]["archivedSessionIds"], json!(["other"]));
        assert_eq!(workspace["value"]["tables"]["workspaces"]["test"]["archivedSessionIds"], json!(["other"]));
        let now = crate::now_ms();
        let snapshot = snapshot(&hub, now).unwrap();
        assert_eq!(snapshot.states["child-alias"].state(), State::Active);
        let mut child = snapshot.sessions.into_iter().find(|row| row.id == "child").unwrap();
        assert_eq!(child.state, State::Active);
        let child_wake = child.reactivated_at;
        assert!(child_wake.is_some());
        assert_eq!(child.task_status.as_deref(), Some("done"));
        child.online = true;
        for offset in [0, MAINTENANCE_INTERVAL.as_millis() as u64, 300_000] {
            assert!(!has_work(&plan(&[child.clone()], &policy(), now + offset, Mode::Apply)));
        }
        let idle = plan(&[child], &policy(), now + policy().idle_timeout_ms(), Mode::Apply);
        assert!(idle.actions.iter().any(|item| item.category == "idle_release"));

        assert!(mark_done(&hub, &["child".into(), "child-alias".into()]).unwrap());
        assert!(maintain(&hub).unwrap().is_some());
        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["child"].state(), State::Done);
        assert_eq!(states["child"].reactivated_at, child_wake);
    }

    fn save_test_task(hub: &super::super::Hub, id: &str, status: &str, updated: u64) {
        let task = serde_json::from_value(json!({
            "id": id, "bot": "bot_test", "kind": "task", "title": id, "detail": "",
            "status": status, "reason": "", "payload": null, "session_uuid": "child",
            "nudged": 0, "last_activity": updated, "created": updated, "updated": updated,
            "closed": (status == "done").then_some(updated)
        })).unwrap();
        hub.ext.store.save_task(&task).unwrap();
    }

    #[test]
    fn busy_turn_protects_finished_task_and_idle_release() {
        let mut child = session("child");
        child.busy = true;
        child.task_status = Some("done".into());
        let now = child.updated_at + policy().idle_timeout_ms() + 1;
        assert!(!has_work(&plan(&[child.clone()], &policy(), now, Mode::Apply)));
        child.task_status = None;
        assert!(!has_work(&plan(&[child.clone()], &policy(), now, Mode::Apply)));
        child.busy = false;
        assert!(plan(&[child], &policy(), now, Mode::Apply).actions.iter().any(|item| item.category == "idle_release"));
        assert!(completion_report("  StAtUs: CoMpLeTe\nReport"));
    }

    #[tokio::test]
    async fn queued_child_assignment_protects_finished_task() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "pending-assignment-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        for id in ["parent", "child"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        hub.store.save_document("session-tree", 0,
            json!({"version":1,"links":{"child":{"parent":"parent","kind":"subtask"}}})).unwrap();
        let now = crate::now_ms();
        save_test_task(&hub, "closed", "done", now);
        hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: super::super::model::Address { node_id: hub.node_id().into(), session_id: "child".into() },
            content: "Continue".into(), title: None, idempotency_key: "child-assignment".into(),
            in_reply_to: None, interrupt: false, ttl_seconds: 60,
        }).unwrap();
        assert_eq!(hub.store.pending_count("child").unwrap(), 1);
        let mut child = snapshot(&hub, now).unwrap().sessions.into_iter().find(|row| row.id == "child").unwrap();
        assert!(child.busy);
        child.reactivated_at = None;
        assert!(!has_work(&plan(&[child], &policy(), now, Mode::Apply)));
        let workspace = super::super::workspaces::ensure(&hub).unwrap();
        let revision = workspace["revision"].as_u64().unwrap();
        let mut value = workspace["value"].clone();
        value["global"]["archivedSessionIds"] = json!(["child"]);
        let before = hub.store.document(DOCUMENT).unwrap();
        let mut next = state_document(&before["value"]);
        next.insert("child".into(), StateRow { visibility: Visibility::Archived, ..Default::default() });
        let error = hub.store.save_documents([
            (DOCUMENT, before["revision"].as_u64().unwrap(), states_to_value(&next)),
            ("workspaces", revision, value.clone()),
        ]).unwrap_err();
        assert!(error.to_string().contains("queued input"));
        assert_eq!(hub.store.document(DOCUMENT).unwrap(), before);
        assert_eq!(hub.store.document("workspaces").unwrap(), workspace);

        // Simulate an old Host writing only the workspace index before a restart.
        hub.store.save_document("workspaces", revision, value).unwrap();
        maintain(&hub).unwrap();
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "active");
        let current = hub.store.document("workspaces").unwrap();
        assert_eq!(current["value"]["global"]["archivedSessionIds"], json!([]));
        assert_eq!(hub.ext.store.state("lifecycle_workspace_cursor").unwrap().unwrap()["revision"], current["revision"]);

    }

    #[tokio::test]
    async fn read_inventory_prefers_newest_or_open_task_over_older_done_task() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "task-order-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "child".into(), title: "child".into(), runtime: "dsh".into(), owner_token: None,
        }).unwrap();
        let now = crate::now_ms();
        save_test_task(&hub, "old", "done", now - 2);
        save_test_task(&hub, "new", "done", now);
        let child = || snapshot(&hub, now).unwrap().sessions.into_iter().find(|row| row.id == "child").unwrap();
        assert_eq!(child().task_closed_at, Some(now));
        save_test_task(&hub, "open", "doing", now - 1);
        assert_eq!(child().task_status.as_deref(), Some("doing"));
        assert_eq!(child().task_closed_at, None);
    }

    #[tokio::test]
    async fn archiving_a_parent_marks_its_children_done() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "parent-archive-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let tree = hub.store.document("session-tree").unwrap();
        hub.store.save_document("session-tree", tree["revision"].as_u64().unwrap(), json!({
            "version":1,"links":{"child":{"parent":"parent","kind":"helper","title":"调研","created":1}}
        })).unwrap();
        let spaces = hub.store.document("workspaces").unwrap();
        let mut value = spaces["value"].clone();
        if value.is_null() { value = json!({"version":1,"global":{},"tables":{}}); }
        value["global"]["archivedSessionIds"] = json!(["parent"]);
        hub.store.save_document("workspaces", spaces["revision"].as_u64().unwrap(), value).unwrap();
        assert!(note_archived(&hub).unwrap());
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["value"]["sessions"]["child"]["state"], "done");
        assert!(!note_archived(&hub).unwrap(), "idempotent");
    }

    #[tokio::test]
    async fn archiving_a_parent_marks_reactivated_child_before_archive_done_but_keeps_newer_wake() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "reactivated-child-test".into());
        let hub = super::super::Hub::open(super::super::Config {
            node_id: "reactivated-child-test".into(), database: dir.path().join("backend.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        for id in ["parent", "before", "after"] {
            hub.store.register(super::super::model::RegisterRequest {
                session_id: id.into(), title: id.into(), runtime: "dsh".into(), owner_token: None,
            }).unwrap();
        }
        for child in ["before", "after"] {
            super::super::session_tree::register_child_session(
                &hub,
                super::super::session_tree::Link {
                    child,
                    child_id: None,
                    child_node_id: None,
                    parent: "parent",
                    parent_id: None,
                    kind: "helper",
                    title: child,
                    agent: None,
                    model: None,
                },
                None,
            ).unwrap();
        }
        let now = crate::now_ms();
        let document = hub.store.document(DOCUMENT).unwrap();
        hub.store.save_document(DOCUMENT, document["revision"].as_u64().unwrap(), states_to_value(&BTreeMap::from([
            ("parent".into(), StateRow { visibility: Visibility::Archived, state_changed_at: now - 1_000, ..Default::default() }),
            ("before".into(), StateRow { execution: ExecutionState::Active, reactivated_at: Some(now - 2_000), state_changed_at: now - 2_000, ..Default::default() }),
            ("after".into(), StateRow { execution: ExecutionState::Active, reactivated_at: Some(now), state_changed_at: now, ..Default::default() }),
        ]))).unwrap();
        let spaces = hub.store.document("workspaces").unwrap();
        let mut value = spaces["value"].clone();
        if value.is_null() { value = json!({"version": 1, "global": {}, "tables": {}}); }
        value["global"]["archivedSessionIds"] = json!(["parent"]);
        hub.store.save_document("workspaces", spaces["revision"].as_u64().unwrap(), value).unwrap();

        assert!(note_archived(&hub).unwrap());
        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["before"].state(), State::Done, "reactivation before the parent archive is covered by the cascade");
        assert_eq!(states["after"].state(), State::Active, "new work after the parent archive stays visible");
    }

    #[tokio::test]
    async fn snapshot_marks_bot_main_session_and_native_aliases_as_bot_main() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "bot-main-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        let bots_doc = hub.store.document("bots").unwrap();
        hub.store.save_document(
            "bots",
            bots_doc["revision"].as_u64().unwrap(),
            json!({
                "bots": [{
                    "id": "bot_pm",
                    "name": "PM",
                    "backend_key": "tclaude",
                    "main_session": {"runtime": "dsh", "session_id": "session-bot-pm"}
                }]
            }),
        ).unwrap();
        let idx_doc = hub.store.document("session-index").unwrap();
        hub.store.save_document(
            "session-index",
            idx_doc["revision"].as_u64().unwrap(),
            json!({
                "native_sessions": [{
                    "session_id": "native-pm-thread",
                    "dsh_session_id": "session-bot-pm",
                    "backend_key": "tclaude"
                }]
            }),
        ).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "session-bot-pm".into(),
            title: "PM".into(),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();
        hub.store.register(super::super::model::RegisterRequest {
            session_id: "session-ordinary".into(),
            title: "Ordinary".into(),
            runtime: "dsh".into(),
            owner_token: None,
        }).unwrap();

        let snap = snapshot(&hub, 100 * DAY_MS).unwrap();
        let main = snap.sessions.iter().find(|s| s.id == "session-bot-pm").unwrap();
        let ordinary = snap.sessions.iter().find(|s| s.id == "session-ordinary").unwrap();
        assert!(main.bot_main, "bot main session must be flagged as bot_main");
        assert!(!ordinary.bot_main, "ordinary session must not be flagged as bot_main");
    }

    #[tokio::test]
    async fn local_message_delivery_reactivates_done_and_archived_sessions_safely() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = super::super::Hub::open(
            super::super::Config {
                node_id: "reactivate-test".into(),
                database: dir.path().join("backend.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        for id in ["parent", "done-child", "archived-child", "purged-child", "quiet-archived", "remote-target"] {
            hub.store
                .register(super::super::model::RegisterRequest {
                    session_id: id.into(),
                    title: id.into(),
                    runtime: "dsh".into(),
                    owner_token: None,
                })
                .unwrap();
        }
        let doc = hub.store.document(DOCUMENT).unwrap();
        hub.store
            .save_document(
                DOCUMENT,
                doc["revision"].as_u64().unwrap(),
                states_to_value(&BTreeMap::from([
                    ("done-child".into(), StateRow { reactivated_at: None, execution: ExecutionState::Done, state_changed_at: 10, alias_of: None, ..Default::default() }),
                    ("archived-child".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 10, alias_of: Some("keeper".into()), ..Default::default() }),
                    ("purged-child".into(), StateRow { reactivated_at: None, visibility: Visibility::Purged, state_changed_at: 10, alias_of: None, ..Default::default() }),
                    ("quiet-archived".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 10, alias_of: None, ..Default::default() }),
                    ("remote-target".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: 10, alias_of: None, ..Default::default() }),
                ])),
            )
            .unwrap();
        let rev_before_reads = hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap();

        // Read-only operations and failed deliveries must never change lifecycle state.
        let _ = hub.directory().unwrap();
        assert!(hub.claim("done-child").unwrap().is_empty());
        assert!(hub.claim("archived-child").unwrap().is_empty());
        let addr = |id: &str| super::super::model::Address {
            node_id: hub.node_id().into(),
            session_id: id.into(),
        };
        assert!(hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("archived-child"),
            content: "   ".into(),
            title: None,
            idempotency_key: "bad-empty".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).is_err());
        hub.archiving.lock().insert(addr("archived-child"));
        assert!(hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("archived-child"),
            content: "blocked while archiving".into(),
            title: None,
            idempotency_key: "blocked-archiving".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).is_err());
        hub.archiving.lock().remove(&addr("archived-child"));
        let expired_inbound = super::super::model::Message {
            relation: None,
            id: uuid::Uuid::new_v4().to_string(),
            source: super::super::model::Address { node_id: "peer-node".into(), session_id: "peer-session".into() },
            target: addr("remote-target"),
            content: "already expired".into(),
            images: vec![],
            title: None,
            idempotency_key: "expired-peer".into(),
            in_reply_to: None,
            interrupt: true,
            hop_count: 0,
            delegation_chain: Vec::new(),
            created_at: 1,
            expires_at: 2,
            status: super::super::model::Status::Queued,
            detail: None,
        };
        let expired_saved = hub.receive("peer-node", expired_inbound).unwrap();
        assert_eq!(expired_saved.status, super::super::model::Status::Expired);
        assert_eq!(hub.store.document(DOCUMENT).unwrap()["revision"].as_u64().unwrap(), rev_before_reads);

        // Successful local sends move Done/Archived back to Active while Purged/quiet remain untouched.
        let first_req = super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("archived-child"),
            content: "resume archived child".into(),
            title: None,
            idempotency_key: "wake-archived".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        };
        let sent_archived = hub.send("parent", first_req.clone()).unwrap();
        hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("done-child"),
            content: "resume done child".into(),
            title: None,
            idempotency_key: "wake-done".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).unwrap();
        hub.send("parent", super::super::model::SendRequest {
            relation: None,
            source: None,
            target: addr("purged-child"),
            content: "cannot revive purged".into(),
            title: None,
            idempotency_key: "wake-purged".into(),
            in_reply_to: None,
            interrupt: true,
            ttl_seconds: 60,
        }).unwrap();

        let now = crate::now_ms();
        let live_inbound = super::super::model::Message {
            relation: None,
            id: uuid::Uuid::new_v4().to_string(),
            source: super::super::model::Address { node_id: "peer-node".into(), session_id: "peer-session".into() },
            target: addr("remote-target"),
            content: "wake from peer".into(),
            images: vec![],
            title: None,
            idempotency_key: "wake-peer".into(),
            in_reply_to: None,
            interrupt: true,
            hop_count: 0,
            delegation_chain: Vec::new(),
            created_at: now,
            expires_at: now + 60_000,
            status: super::super::model::Status::Queued,
            detail: None,
        };
        let saved_inbound = hub.receive("peer-node", live_inbound).unwrap();
        assert_eq!(saved_inbound.status, super::super::model::Status::Received);

        let states = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states["done-child"].state(), State::Active);
        assert_eq!(states["archived-child"].state(), State::Active);
        assert_eq!(states["archived-child"].alias_of, None);
        assert_eq!(states["remote-target"].state(), State::Active);
        assert_eq!(states["purged-child"].state(), State::Purged);
        assert_eq!(states["quiet-archived"].state(), State::Archived);

        // Idempotent replay of an already-accepted message after re-archiving must not reactivate it.
        assert_eq!(hub.claim("archived-child").unwrap().len(), 1);
        hub.settle("archived-child", &sent_archived.id, super::super::model::Status::Accepted, None).unwrap();
        let doc = hub.store.document(DOCUMENT).unwrap();
        let mut rearchived = state_document(&doc["value"]);
        rearchived.insert("archived-child".into(), StateRow { reactivated_at: None, visibility: Visibility::Archived, state_changed_at: now + 1, alias_of: None, ..Default::default() });
        hub.store.save_document(DOCUMENT, doc["revision"].as_u64().unwrap(), states_to_value(&rearchived)).unwrap();
        let replay = hub.send("parent", first_req).unwrap();
        assert_eq!(replay.id, sent_archived.id);
        let states_after_replay = state_document(&hub.store.document(DOCUMENT).unwrap()["value"]);
        assert_eq!(states_after_replay["archived-child"].state(), State::Archived);
    }
}

// ---- owner-side snapshot and application ---------------------------------

/// Cheap admission check used on session creation. Reads only the tree links,
/// the lifecycle state document and the messaging registry — no git scans.
pub fn admission_for_parent(hub: &super::Hub, parent: &str) -> (Policy, Admission) {
    let policy = super::integrations::settings(hub)
        .map(|settings| Policy::from_settings(&settings))
        .unwrap_or_default();
    if !policy.enabled {
        return (policy, Admission::Start);
    }
    let links = hub.store.document("session-tree").map(|d| d["value"].clone()).unwrap_or_default();
    let states = state_document(&hub.store.document(DOCUMENT).map(|d| d["value"].clone()).unwrap_or_default());
    let online: HashSet<String> = hub.store.sessions().unwrap_or_default().into_iter()
        .filter(|info| info.online).map(|info| info.address.session_id).collect();
    let active: Vec<Session> = links["links"].as_object().into_iter().flatten()
        .filter(|(_, link)| link["parent"].as_str() == Some(parent))
        .filter(|(id, _)| online.contains(*id))
        .filter(|(id, _)| !states.get(*id).is_some_and(|r| matches!(r.state(), State::Archived | State::Purged | State::Done)))
        .map(|(id, link)| Session {
            id: id.clone(),
            parent_id: Some(parent.into()),
            child_kind: link["kind"].as_str().map(str::to_owned),
            online: true,
            state: states.get(id).map(|r| r.state()).unwrap_or_default(),
            ..Default::default()
        })
        .collect();
    let decision = admit(&active, parent, &policy);
    (policy, decision)
}

/// Everything the decision core needs, read from the same durable sources on
/// every node (messaging registry, runtime projections, tree links, tasks and
/// worktrees). Read-only: used by both the dry-run and the apply endpoints.
pub struct Snapshot {
    pub sessions: Vec<Session>,
    pub states: BTreeMap<String, StateRow>,
    pub policy: Policy,
    pub revision: u64,
    workspaces: Value,
}
pub fn snapshot(hub: &super::Hub, now: u64) -> Result<Snapshot> {
    read_snapshot(hub, now, true)
}

pub(super) fn inventory_tree(hub: &super::Hub, now: u64) -> Result<TreeView> {
    let snapshot = read_snapshot(hub, now, false)?;
    Ok(tree(&snapshot.sessions, &snapshot.policy, now))
}

fn read_snapshot(hub: &super::Hub, now: u64, include_plan_inputs: bool) -> Result<Snapshot> {
    read_inventory(hub, now, if include_plan_inputs { Inventory::Fresh } else { Inventory::Tree })
}

pub(super) fn preview(hub: &std::sync::Arc<super::Hub>, now: u64) -> Result<Snapshot> {
    read_inventory(hub, now, Inventory::Preview(hub))
}

enum Inventory<'a> {
    Tree,
    Preview(&'a std::sync::Arc<super::Hub>),
    Background,
    Fresh,
}

fn read_inventory(hub: &super::Hub, now: u64, inventory: Inventory<'_>) -> Result<Snapshot> {
    let include_plan_inputs = !matches!(inventory, Inventory::Tree);
    let policy = Policy::for_runtime(&super::integrations::settings(hub)?);
    let doc = hub.store.document(DOCUMENT)?;
    let revision = doc["revision"].as_u64().unwrap_or(0);
    let states = state_document(&doc["value"]);
    let links = hub.store.document("session-tree")?["value"].clone();
    let workspaces = super::workspaces::ensure(hub)?;
    let archived_ids: Vec<String> = workspaces["value"]["global"]["archivedSessionIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let archived_set: HashSet<&str> = archived_ids.iter().map(String::as_str).collect();
    let link_rows = links["links"].as_object().cloned().unwrap_or_default();
    let mut tasks = HashMap::new();
    if include_plan_inputs {
        for task in super::ext::tasks::view(hub, None).unwrap_or_default() {
            if let Some(id) = task.session_uuid {
                let closed = matches!(task.status.as_str(), "done" | "cancelled")
                    .then(|| task.closed.unwrap_or(task.updated));
                let entry = tasks.entry(id).or_insert_with(|| (task.status.clone(), closed));
                if entry.1.is_some() && closed.is_none() {
                    *entry = (task.status, closed);
                }
            }
        }
    }
    let ctx = hub.ctx.upgrade();
    // Include cold rows for archive aliases but only probe live owners.
    let historical = ctx.as_ref().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let active = ctx.as_ref().map(|ctx| ctx.runtimes.directory(None, true)).unwrap_or_default();
    let projections: HashMap<String, &Value> = historical.iter()
        .filter(|row| row["dto"]["status"] == "exited").chain(active.iter())
        .filter_map(|row| Some((format!("kode:runtime:gui:{}",row["local_id"].as_u64()?),row)))
        .collect();
    // A messaging registration may use a DSH id while the archive records
    // the UUID or GUI principal of the same runtime projection (or vice versa).
    let archived_aliases: HashSet<_> = projections
        .iter()
        .filter(|(id, row)| {
            archived_set.contains(id.as_str())
                || runtime_aliases(&row["dto"]).any(|alias| archived_set.contains(alias))
        })
        .flat_map(|(id, row)| std::iter::once(id.as_str()).chain(runtime_aliases(&row["dto"])))
        .collect();
    let mut worktrees: HashMap<String, Worktree> = HashMap::new();
    if include_plan_inputs {
        // A scan failure must not hide the inventory. Decisions that can
        // release or archive a session need current worktree state.
        let scan = match inventory {
            Inventory::Preview(hub) => super::worktrees::scan_http(hub, &Default::default(), false),
            Inventory::Background => super::worktrees::scan(hub, &Default::default()),
            Inventory::Fresh => super::worktrees::scan_fresh(hub, &Default::default()),
            Inventory::Tree => unreachable!(),
        };
        if let Ok(scanned) = scan {
            for repo in scanned["repositories"].as_array().into_iter().flatten() {
                for row in repo["worktrees"].as_array().into_iter().flatten() {
                    if let Some(owner) = row["owner_session_id"].as_str() {
                        worktrees.insert(owner.into(), worktree_from_scan_row(row));
                    }
                }
            }
        }
    }
    let mut bot_main_ids: HashSet<String> = HashSet::new();
    if let Some((_, roster)) = include_plan_inputs.then(|| super::bots::roster(hub).ok()).flatten() {
        let mut raw_mains: HashSet<String> = HashSet::new();
        for bot in roster.bots {
            if let Some(main) = bot.main_session {
                raw_mains.insert(main.session_id.clone());
                bot_main_ids.insert(main.session_id.clone());
                if let Some(local_id) = ctx
                    .as_ref()
                    .and_then(|ctx| ctx.runtimes.find(&main.runtime, &main.session_id))
                {
                    bot_main_ids.insert(format!("kode:runtime:gui:{local_id}"));
                }
            }
        }
        if !raw_mains.is_empty() {
            if let Ok(index) = hub.store.document("session-index") {
                if let Some(rows) = index["value"]["native_sessions"].as_array() {
                    for row in rows {
                        let dsh_id = row["dsh_session_id"].as_str().unwrap_or_default();
                        let native_sid = row["session_id"].as_str().unwrap_or_default();
                        if !dsh_id.is_empty() && raw_mains.contains(dsh_id) && !native_sid.is_empty() {
                            bot_main_ids.insert(native_sid.to_owned());
                        }
                    }
                }
            }
        }
    }
    let is_bot_main = |id: &str, native_id: &str, dto: &Value| -> bool {
        bot_main_ids.contains(id)
            || (!native_id.is_empty() && bot_main_ids.contains(native_id))
            || dto["runtime_session_id"]
                .as_str()
                .is_some_and(|r| bot_main_ids.contains(r))
            || dto["session_uuid"]
                .as_str()
                .is_some_and(|u| bot_main_ids.contains(u))
    };
    let pending_for = |id: &str, projection: Option<&Value>| {
        if !include_plan_inputs {
            return None;
        }
        let ctx = ctx.as_ref()?;
        let local_id = id.strip_prefix("kode:runtime:gui:").and_then(|id| id.parse().ok())
            .or_else(|| projection?.get("local_id")?.as_u64())?;
        crate::pending_interaction(ctx, local_id)
    };
    let busy_for = |id: &str, dto: &Value, projection: Option<&Value>| {
        runtime_busy(dto)
            || (include_plan_inputs && (
                hub.store.pending_count(id).is_ok_and(|count| count > 0)
                || projection.and_then(|row| row["local_id"].as_u64().or_else(|| row["dto"]["id"].as_u64()))
                    .or_else(|| id.strip_prefix("kode:runtime:gui:").and_then(|id| id.parse().ok()))
                    .is_some_and(|local_id| hub.ext.store.last_session_lifecycle(local_id)
                        .is_ok_and(|event| event.is_some_and(|(kind, _)| kind == "session.turn_started")))
            ))
    };
    let worktree_for = |id: &str, native_id: &str, dto: &Value| {
        std::iter::once(id).chain(std::iter::once(native_id)).chain(runtime_aliases(dto))
            .filter_map(|key| worktrees.get(key))
            .max_by_key(|worktree| worktree.state == WorktreeState::Dirty)
            .cloned()
    };
    let live_projections_by_alias: HashMap<_, _> = active.iter()
        .flat_map(|row| runtime_aliases(&row["dto"]).map(move |alias| (alias, row)))
        .collect();
    let mut sessions: Vec<Session> = hub
        .store
        .sessions()?
        .into_iter()
        .map(|info| {
            let id = info.address.session_id;
            let projection = projections.get(&id).copied();
            let dto = projection.map(|row| &row["dto"]).unwrap_or(&Value::Null);
            let native_id = dto["session_uuid"]
                .as_str()
                .or_else(|| dto["runtime_session_id"].as_str())
                .unwrap_or_else(|| {
                    id.strip_prefix("native:").unwrap_or("")
                })
                .to_owned();
            let link = link_rows.get(&id);
            let stored = states.get(&id);
            let is_archived = archived_set.contains(id.as_str()) || archived_aliases.contains(id.as_str());
            let fallback = if info.online { State::Active } else { State::Done };
            let (state, state_changed_at) = effective_state(stored, is_archived, fallback);
            let protection_projection = projection.or_else(|| live_projections_by_alias.get(id.as_str()).copied());
            let pending = pending_for(&id, protection_projection);
            let protection_dto = protection_projection.map(|row| &row["dto"]).unwrap_or(dto);
            let task = [tasks.get(&native_id), tasks.get(&id)]
                .into_iter().flatten().min_by_key(|(_, closed)| closed.is_some());
            let bot_main = is_bot_main(&id, &native_id, dto);
            let updated_at = info.updated_at.max(dto["updated_at"].as_u64().unwrap_or(0));
            Session {
                id: id.clone(),
                title: info.title,
                runtime: info.runtime,
                backend: dto["backend_key"].as_str().unwrap_or_default().into(),
                cwd: dto["cwd"].as_str().unwrap_or_default().into(),
                native_id: native_id.clone(),
                online: info.online && !matches!(state, State::Archived | State::Purged),
                busy: busy_for(&id, protection_dto, protection_projection),
                updated_at,
                state,
                state_changed_at: state_changed_at.unwrap_or(if state == State::Done { updated_at } else { now }),
                reactivated_at: stored.and_then(|row| row.reactivated_at),
                parent_id: link.and_then(|l| l["parent"].as_str()).map(str::to_owned),
                child_kind: link.and_then(|l| l["kind"].as_str()).map(str::to_owned),
                task_status: task.map(|(status, _)| status.clone()),
                task_closed_at: task.and_then(|(_, closed)| *closed),
                pending_question: pending.as_ref().is_some_and(|e| e.r#type == "ask_user_question"),
                pending_plan: pending.as_ref().is_some_and(|e| e.r#type == "plan_proposed"),
                bot_main,
                worktree: worktree_for(&id, &native_id, protection_dto),
                alias_of: stored.and_then(|r| r.alias_of.clone()),
            }
        })
        .collect();
    // Keep one inventory entry when a runtime projection also registered for messaging.
    let registered: HashSet<_> = sessions.iter().map(|session| session.id.as_str()).collect();
    let runtime_only = projections.iter().filter_map(|(id, row)| {
        (!registered.contains(id.as_str())
            && !runtime_aliases(&row["dto"]).any(|alias| registered.contains(alias)))
            .then_some(*row)
    });
    let mut runtime_only = sessions_from_directory(runtime_only, &states, &links, &archived_ids, now);
    for row in &mut runtime_only {
        let projection = projections[&row.id];
        let dto = &projection["dto"];
        let pending = pending_for(&row.id, Some(projection));
        row.busy = busy_for(&row.id, dto, Some(projection));
        row.pending_question = pending.as_ref().is_some_and(|e| e.r#type == "ask_user_question");
        row.pending_plan = pending.as_ref().is_some_and(|e| e.r#type == "plan_proposed");
        if let Some((status, closed)) = [tasks.get(&row.native_id), tasks.get(&row.id)]
            .into_iter().flatten().min_by_key(|(_, closed)| closed.is_some())
        {
            row.task_status = Some(status.clone());
            row.task_closed_at = *closed;
        }
        row.bot_main = is_bot_main(&row.id, &row.native_id, dto);
        row.worktree = worktree_for(&row.id, &row.native_id, dto);
    }
    sessions.extend(runtime_only);
    Ok(Snapshot { sessions, states, policy, revision, workspaces })
}

pub(super) fn archive_ids(value: &Value) -> HashSet<&str> {
    value["global"]["archivedSessionIds"].as_array().into_iter().flatten()
        .filter_map(Value::as_str).collect()
}

fn workspace_archive_ids(value: &Value) -> HashSet<&str> {
    let mut archived = archive_ids(value);
    archived.extend(value.pointer("/tables/workspaces").and_then(Value::as_object)
        .into_iter().flatten().flat_map(|(_, row)| {
            row["archivedSessionIds"].as_array().into_iter().flatten().filter_map(Value::as_str)
        }));
    archived
}

fn remove_archive_ids(value: &mut Value, ids: &HashSet<String>) {
    let remove = |row: &mut Value| {
        if let Some(list) = row.get_mut("archivedSessionIds").and_then(Value::as_array_mut) {
            list.retain(|entry| !entry.as_str().is_some_and(|id| ids.contains(id)));
        }
    };
    remove(&mut value["global"]);
    if let Some(workspaces) = value.pointer_mut("/tables/workspaces").and_then(Value::as_object_mut) {
        for row in workspaces.values_mut() {
            remove(row);
        }
    }
}

/// Archive membership for session readers.
pub(super) fn archive_projection(workspaces: &Value, lifecycle: &Value) -> HashSet<String> {
    let mut archived: HashSet<_> = workspace_archive_ids(workspaces).into_iter().map(str::to_owned).collect();
    archived.extend(state_document(lifecycle).into_iter().filter_map(|(id, row)| {
        (row.visibility != Visibility::Visible).then_some(id)
    }));
    archived
}

/// Apply explicit archive transitions to the same identity set used by wake.
pub(super) fn save_workspace_archive(
    hub: &super::Hub,
    expected: u64,
    mut value: Value,
) -> Result<Value> {
    let _guard = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let old = hub.store.document("workspaces")?;
    anyhow::ensure!(old["revision"].as_u64() == Some(expected), "configuration changed; reload before saving");
    let before = workspace_archive_ids(&old["value"]);
    let after = workspace_archive_ids(&value);
    let previous_global = archive_ids(&old["value"]);
    let next_global = archive_ids(&value);
    let added = after.difference(&before).map(|id| (*id).to_owned()).collect::<Vec<_>>();
    let removed = before.difference(&after).chain(previous_global.difference(&next_global))
        .map(|id| (*id).to_owned()).collect::<Vec<_>>();
    if added.is_empty() && removed.is_empty() {
        return hub.store.save_document("workspaces", expected, value);
    }

    let restored: HashSet<_> = expand_ids(hub, &removed).into_iter().collect();
    let archived: HashSet<_> = expand_ids(hub, &added).into_iter()
        .filter(|id| !restored.contains(id)).collect();
    remove_archive_ids(&mut value, &restored);
    let now = crate::now_ms();
    let inventory = read_inventory(hub, now, Inventory::Background)?;
    let mut states = inventory.states;
    anyhow::ensure!(
        !inventory.sessions.iter().any(|session| session.busy &&
            (archived.contains(&session.id) || archived.contains(&session.native_id))),
        "The target session has active work or queued input"
    );
    for (ids, visibility) in [(&archived, Visibility::Archived), (&restored, Visibility::Visible)] {
        for id in ids {
            if visibility == Visibility::Archived {
                anyhow::ensure!(hub.store.pending_count(id)? == 0, "The target session has active work or queued input");
            }
            let row = states.entry(id.clone()).or_default();
            if row.visibility == Visibility::Purged || (visibility == Visibility::Archived && row.visibility == visibility) {
                continue;
            }
            row.visibility = visibility;
            row.state_changed_at = now;
            row.alias_of = None;
            if visibility == Visibility::Visible {
                row.execution = ExecutionState::Active;
                row.reactivated_at = Some(now);
            }
        }
    }
    let mut saved = hub.store.save_documents([
        ("workspaces", expected, value),
        (DOCUMENT, inventory.revision, states_to_value(&states)),
    ])?;
    Ok(saved.remove(0))
}

/// Execute a plan: the state document and existing archive list are written
/// only when `apply` is set; purge needs the explicit `Mode::Purge`. Process
/// release / worktree cleanup are returned as effects for an explicit opt-in,
/// never performed by the default archive-only run.
// Serialize the paired lifecycle and workspace writes for maintenance and wake.
static ARCHIVE_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn execute(hub: &super::Hub, mode: Mode, release: bool, cleanup_worktrees: bool) -> Result<Value> {
    let now = crate::now_ms();
    let archive_write = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let snapshot = snapshot(hub, now)?;
    let planned = plan(&snapshot.sessions, &snapshot.policy, now, mode);
    let mut written = false;
    if mode.writes() {
        let next = apply(&snapshot.states, &planned, now, mode)?;
        let mut edits = Vec::new();
        if next != snapshot.states {
            edits.push((DOCUMENT, snapshot.revision, states_to_value(&next)));
        }
        let archived: Vec<String> = planned
            .actions
            .iter()
            .filter(|a| a.kind == ActionKind::Archive)
            .map(|a| a.session_id.clone())
            .collect();
        if !archived.is_empty() {
            let doc = snapshot.workspaces;
            let mut value = doc["value"].clone();
            let list = value["global"]["archivedSessionIds"].as_array_mut();
            let mut ids: Vec<Value> = if let Some(list) = list {
                list.clone()
            } else {
                value["global"]["archivedSessionIds"] = json!([]);
                value["global"]["archivedSessionIds"].as_array().cloned().unwrap_or_default()
            };
            for id in archived {
                if !ids.iter().any(|v| v.as_str() == Some(id.as_str())) {
                    ids.push(json!(id));
                }
            }
            value["global"]["archivedSessionIds"] = json!(ids);
            super::workspaces::validate(&value)?;
            edits.push(("workspaces", doc["revision"].as_u64().unwrap_or(0), value));
        }
        if !edits.is_empty() {
            hub.store.save_documents(edits)?;
            written = true;
        }
    }
    drop(archive_write);
    let mut effects: Vec<Value> = planned
        .actions
        .iter()
        .filter(|a| {
            (a.kind == ActionKind::ReleaseProcess && release)
                || (a.kind == ActionKind::CleanupWorktree && cleanup_worktrees)
        })
        .map(|a| json!({"kind":a.kind,"session_id":a.session_id,"target":a.alias_of}))
        .collect();
    // Only merged, clean worktrees reach this branch; cleanup goes through the
    // existing Kode worktree cleanup API rather than deleting directories here.
    if cleanup_worktrees && mode.writes() {
        for item in planned.actions.iter().filter(|a| a.kind == ActionKind::CleanupWorktree) {
            let Some(path) = item.alias_of.as_deref() else { continue };
            let outcome = match super::worktrees::cleanup(hub, super::worktrees::CleanupInput {
                worktree_path: Some(path.into()), ..Default::default()
            }) {
                Ok(value) => json!({"kind":"cleanup_worktree","session_id":item.session_id,"target":path,"result":value}),
                Err(error) => json!({"kind":"cleanup_worktree","session_id":item.session_id,"target":path,"error":error.to_string()}),
            };
            effects.push(outcome);
        }
    }
    Ok(json!({
        "mode": planned.mode,
        "written": written,
        "counts": planned.counts,
        "actions": planned.actions,
        "tree": planned.tree,
        "effects": effects,
        "release_requested": release,
        "cleanup_worktrees_requested": cleanup_worktrees,
    }))
}

// ---- completion signals --------------------------------------------------
//
// `Done` is written here, but nothing else is invented: the same `plan`,
// `execute` and `release_processes` chain archives, cascades and stops the
// agent. These helpers only turn an external completion signal into a state
// row keyed the way `snapshot` reads it.

/// Expand ids with the durable aliases the lifecycle snapshot uses: dsh ↔
/// native ids from the session index, and runtime projection ids from the
/// runtime directory. One pass over each source, then closure over the pairs.
pub(super) fn expand_ids(hub: &super::Hub, ids: &[String]) -> Vec<String> {
    let snapshots = hub.ctx.upgrade().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let graph = super::bot_prompt::session_alias_graph(hub, &snapshots);
    let mut pending = ids.to_vec();
    let mut seen = HashSet::new();
    while let Some(id) = pending.pop() {
        if !id.is_empty() && seen.insert(id.clone()) {
            pending.extend(graph.get(&id).into_iter().flatten().cloned());
        }
    }
    let mut ids: Vec<_> = seen.into_iter().collect();
    ids.sort();
    ids
}

/// Wake a finished local session and clear its workspace archive aliases.
pub fn reactivate(hub: &super::Hub, session_id: &str) -> Result<bool> {
    restore_session(hub, session_id, false)
}

pub(super) fn restore_session(hub: &super::Hub, session_id: &str, explicit: bool) -> Result<bool> {
    if session_id.trim().is_empty() {
        return Ok(false);
    }
    let _archive_write = ARCHIVE_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let ids = expand_ids(hub, &[session_id.to_owned()]);
    let now = crate::now_ms();
    for _ in 0..4 {
        let document = hub.store.document(DOCUMENT)?;
        let revision = document["revision"].as_u64().unwrap_or(0);
        let mut states = state_document(&document["value"]);
        if ids.iter().any(|id| states.get(id).is_some_and(|row| row.visibility == Visibility::Purged)) {
            anyhow::ensure!(!explicit, "The session was purged");
            return Ok(false);
        }
        let workspace = super::workspaces::ensure(hub)?;
        let mut value = workspace["value"].clone();
        remove_archive_ids(&mut value, &ids.iter().cloned().collect());
        let unarchive = value != workspace["value"];
        let wake = unarchive || ids.iter().any(|id| {
            states.get(id).is_some_and(|row| matches!(row.state(), State::Idle | State::Done | State::Archived))
        });
        if !wake {
            return Ok(false);
        }
        for id in &ids {
            states.insert(id.clone(), StateRow {
                execution: ExecutionState::Active, state_changed_at: now, alias_of: None, reactivated_at: Some(now), ..Default::default() });
        }
        let mut edits = vec![(DOCUMENT, revision, states_to_value(&states))];
        if unarchive {
            super::workspaces::validate(&value)?;
            edits.push(("workspaces", workspace["revision"].as_u64().unwrap_or(0), value));
        }
        match hub.store.save_documents(edits) {
            Ok(_) => return Ok(true),
            Err(error) if error.to_string().contains("configuration changed") => {
                tracing::debug!(%error, "session lifecycle reactivate retry");
            }
            Err(error) => return Err(error),
        }
    }
    anyhow::bail!("session lifecycle wake could not commit after retries")
}

/// Write `Done` for these ids through the same revision-CAS document as
/// `execute`. Archived/purged records are never resurrected.
pub fn mark_done(hub: &super::Hub, ids: &[String]) -> Result<bool> {
    mark_done_inner(hub, ids)
}

fn mark_done_inner(hub: &super::Hub, ids: &[String]) -> Result<bool> {
    let now = crate::now_ms();
    for _ in 0..4 {
        let document = hub.store.document(DOCUMENT)?;
        let revision = document["revision"].as_u64().unwrap_or(0);
        let mut states = state_document(&document["value"]);
        let before = states.clone();
        for id in ids.iter().filter(|id| !id.is_empty()) {
            let prior = states.get(id.as_str());
            if prior.is_some_and(|row| {
                row.visibility != Visibility::Visible
                    || row.execution == ExecutionState::Done
            }) {
                continue;
            }
            let row = states.entry(id.clone()).or_default();
            row.execution = ExecutionState::Done;
            row.state_changed_at = now;
        }
        if states == before {
            return Ok(false);
        }
        match hub.store.save_document(DOCUMENT, revision, states_to_value(&states)) {
            Ok(_) => return Ok(true),
            Err(error) => tracing::debug!(%error, "session lifecycle mark_done retry"),
        }
    }
    anyhow::bail!("session lifecycle completion could not commit after retries")
}

fn completion_report(content: &str) -> bool {
    let first = content.lines().next().unwrap_or_default().trim_start();
    first.starts_with("状态：完成") || first.starts_with("状态:完成")
        || first.get(.."status: complete".len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case("status: complete"))
}

/// A child session that reports "状态：完成" back to the conversation that
/// created it is done even while its process stays up. The tree link is the
/// only authority for the relation; no existence check (a link may be written
/// before the child registers).
pub fn mark_done_on_completion(
    hub: &super::Hub,
    source: &str,
    content: &str,
    reply_to: Option<&str>,
) -> Result<bool> {
    let Some(reply) = reply_to.filter(|r| !r.is_empty()) else { return Ok(false) };
    if !completion_report(content) {
        return Ok(false);
    }
    let parent = hub.store.get(reply)?.map(|m| m.source.session_id).unwrap_or_default();
    if parent.is_empty() {
        return Ok(false);
    }
    let tree = hub.store.document(super::session_tree::DOCUMENT)?;
    let links = &tree["value"]["links"];
    let ids = expand_ids(hub, &[source.to_owned(), format!("kode:runtime:gui:{source}")]);
    let parents = expand_ids(hub, &[parent]);
    if !ids.iter().filter_map(|id| super::session_tree::local_parent(links, id))
        .any(|link_parent| parents.iter().any(|parent| parent == link_parent))
    {
        return Ok(false);
    }
    mark_done(hub, &ids)
}

/// A closed board task finishes the conversation bound to it.
pub fn note_task_finished(hub: &super::Hub, session_uuid: Option<&str>, session_id: Option<u64>) -> Result<bool> {
    let Some(id) = session_uuid.filter(|s| !s.is_empty()) else { return Ok(false) };
    let mut ids = vec![id.to_owned()];
    if let Some(local) = session_id {
        ids.push(format!("kode:runtime:gui:{local}"));
    }
    mark_done(hub, &expand_ids(hub, &ids))
}

/// Terminal lifecycle states never belong in startup auto-resume. Return the
/// strongest reason so the Host can drop stale restart intent and discovery
/// entries before it tries to inspect a transcript.
pub fn terminal_recovery_reason(hub: &super::Hub, seeds: &[String]) -> Result<Option<&'static str>> {
    let ids = expand_ids(hub, seeds);
    if ids.is_empty() {
        return Ok(None);
    }
    let document = hub.store.document(DOCUMENT)?;
    let states = state_document(&document["value"]);
    if ids.iter().any(|id| states.get(id).is_some_and(|row| row.state() == State::Purged)) {
        return Ok(Some("lifecycle_purged"));
    }
    if ids.iter().any(|id| states.get(id).is_some_and(|row| row.state() == State::Archived)) {
        return Ok(Some("lifecycle_archived"));
    }
    if ids.iter().any(|id| states.get(id).is_some_and(|row| row.state() == State::Done)) {
        return Ok(Some("lifecycle_done"));
    }
    Ok(None)
}

/// A closed board task no longer owns startup recovery. Tell its live DSH
/// Host to drop the durable intent now; the next boot still filters terminal
/// tasks/lifecycle state if the Host was offline when this was sent.
pub fn forget_restart_intent(
    hub: &super::Hub,
    session_uuid: Option<&str>,
    session_id: Option<u64>,
    request_id: &str,
) {
    let Some(ctx) = hub.ctx.upgrade() else { return };
    let local = session_id
        .filter(|id| ctx.runtimes.snapshot(*id).is_some_and(|dto| dto["runtime"] == "dsh"))
        .or_else(|| {
            session_uuid
                .filter(|id| !id.is_empty())
                .and_then(|id| {
                    ctx.runtimes
                        .find("dsh", id)
                        .or_else(|| {
                            let aliases = ctx.runtimes.expand_aliases(id, &[]);
                            ctx.runtimes.resolve_any("dsh", id, &aliases)
                        })
                        .filter(|local| {
                            ctx.runtimes
                                .snapshot(*local)
                                .is_some_and(|dto| dto["runtime"] == "dsh")
                        })
                })
        });
    let Some(local) = local else { return };
    let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
    let request_id = request_id.to_owned();
    handle.spawn(async move {
        if let Err(error) = ctx
            .runtimes
            .command_direct(local, "forget_restart", json!({}), &request_id)
            .await
        {
            tracing::debug!(%error, session_id = local, "restart intent cleanup command skipped");
        }
    });
}

/// Children of an archived parent are done too, so they do not wait for the
/// idle timeout; the existing cascade archives them on the same pass.
pub fn note_archived(hub: &super::Hub) -> Result<bool> {
    let document = hub.store.document("workspaces")?;
    let lifecycle = hub.store.document(DOCUMENT)?;
    let archived: Vec<_> = archive_projection(&document["value"], &lifecycle["value"]).into_iter().collect();
    if archived.is_empty() {
        return Ok(false);
    }
    let archived: HashSet<String> = expand_ids(hub, &archived).into_iter().collect();
    let tree = hub.store.document(super::session_tree::DOCUMENT)?;
    let now = crate::now_ms();
    let inventory = read_inventory(hub, now, Inventory::Tree)?;
    let session_by_key: HashMap<&str, &Session> = inventory
        .sessions
        .iter()
        .flat_map(|session| {
            std::iter::once((session.id.as_str(), session))
                .chain(std::iter::once((session.native_id.as_str(), session)))
        })
        .filter(|(key, _)| !key.is_empty())
        .collect();
    let archived_at = |parent: &str| {
        inventory
            .sessions
            .iter()
            .filter(|session| session.state == State::Archived)
            .filter(|session| session.id == parent || session.native_id == parent)
            .map(|session| session.state_changed_at)
            .max()
            .unwrap_or(now)
    };
    let mut children = Vec::new();
    if let Some(links) = tree["value"]["links"].as_object() {
        for (child, row) in links {
            let Some(parent) = row["parent"].as_str().filter(|parent| archived.contains(*parent)) else {
                continue;
            };
            if let Some(session) = session_by_key.get(child.as_str()) {
                // A busy child keeps running; the archive cascade leaves it visible
                // instead of marking an active turn done.
                if !safe_to_close(session) {
                    continue;
                }
                // New work started after the parent archive outranks the cascade.
                if session.state == State::Active
                    && session.reactivated_at.is_some_and(|at| at >= archived_at(parent))
                {
                    continue;
                }
            }
            children.push(child.clone());
        }
    }
    if children.is_empty() {
        return Ok(false);
    }
    mark_done_inner(hub, &expand_ids(hub, &children))
}

/// One synchronous pass after a completion signal: archive-driven marks, then
/// the same background plan/apply that every other node runs.
pub fn settle(hub: &super::Hub) -> Result<Option<Value>> {
    if let Err(error) = note_archived(hub) {
        tracing::debug!(%error, "archive completion marks skipped");
    }
    maintain(hub)
}

/// Run `settle` off the HTTP thread and consume its release effects through
/// the existing runtime command mailbox.
pub async fn settle_after_completion(hub: &std::sync::Arc<super::Hub>) -> Option<Value> {
    let worker = hub.clone();
    let mut result = tokio::task::spawn_blocking(move || settle(&worker)).await.ok().and_then(|r| r.ok()).flatten()?;
    if let Some(ctx) = hub.ctx.upgrade() {
        let effects = result["effects"].as_array().cloned().unwrap_or_default();
        result["released"] = json!(release_processes(&ctx, &effects).await);
    }
    Some(result)
}

/// Backfill the state rows for workspaces written before the paired transaction
/// existed. The visible workspace membership is authoritative for old data.
fn repair_archive_membership(hub: &super::Hub, snapshot: &Snapshot, now: u64) -> Result<bool> {
    let archive: Vec<_> = workspace_archive_ids(&snapshot.workspaces["value"])
        .into_iter().map(str::to_owned).collect();
    let archive: HashSet<_> = expand_ids(hub, &archive).into_iter().collect();
    let mut states = snapshot.states.clone();
    for (id, row) in &mut states {
        if row.visibility == Visibility::Archived && !archive.contains(id.as_str()) {
            *row = StateRow { state_changed_at: now, reactivated_at: Some(now), ..Default::default() };
        }
    }
    for id in archive {
        let row = states.entry(id).or_default();
        if !matches!(row.state(), State::Archived | State::Purged) {
            row.visibility = Visibility::Archived;
            row.state_changed_at = now;
        }
    }
    if states == snapshot.states {
        return Ok(false);
    }
    hub.store.save_documents([
        (DOCUMENT, snapshot.revision, states_to_value(&states)),
        ("workspaces", snapshot.workspaces["revision"].as_u64().unwrap_or_default(), snapshot.workspaces["value"].clone()),
    ])?;
    Ok(true)
}

/// First background pass after start, then the steady interval.
pub const MAINTENANCE_DELAY: std::time::Duration = std::time::Duration::from_secs(1);
pub const MAINTENANCE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(900);

/// Background pass, as the lifecycle settings allow: archive and release idle
/// processes like `prune --apply --release`. Never purges records or removes
/// worktrees (those stay explicit) and writes nothing when there is no work.
pub fn maintain(hub: &super::Hub) -> Result<Option<Value>> {
    #[cfg(test)]
    hub.maintenance_calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let now = crate::now_ms();
    // A process can stop after accepting input and before applying the wake.
    // The durable queue and projected runtime state recover those wakes.
    let mut snapshot = read_inventory(hub, now, Inventory::Background)?;
    let cursor = hub.ext.store.state("lifecycle_workspace_cursor")?.unwrap_or(Value::Null);
    // A legacy workspace-only write can race an already accepted assignment.
    // Only durable queued input can reverse that stale archive membership.
    let mut reactivated = false;
    for session in snapshot.sessions.iter().filter(|row| row.busy && row.state == State::Archived) {
        if hub.store.pending_count(&session.id)? > 0 {
            reactivated |= reactivate(hub, &session.id)?;
        }
    }
    if reactivated {
        snapshot = read_inventory(hub, now, Inventory::Background)?;
    }

    if cursor.is_null() && repair_archive_membership(hub, &snapshot, now)? {
        snapshot = read_inventory(hub, now, Inventory::Background)?;
    }
    // The workspace revision is durable. Keep the applied membership as well,
    // so a pin-only or layout edit does not replay old parent completions.
    let previous: HashSet<_> = cursor["archived"].as_array().into_iter().flatten()
        .filter_map(Value::as_str).collect();
    if !workspace_archive_ids(&snapshot.workspaces["value"]).is_subset(&previous) && note_archived(hub)? {
        snapshot = read_inventory(hub, now, Inventory::Background)?;
    }
    let planned = plan(&snapshot.sessions, &snapshot.policy, now, Mode::DryRun);
    let result = if has_work(&planned) {
        Some(execute(hub, Mode::Apply, true, false)?)
    } else {
        None
    };
    let archived = workspace_archive_ids(&snapshot.workspaces["value"]);
    if cursor["revision"] != snapshot.workspaces["revision"] || archived != previous {
        let mut archived: Vec<_> = archived.into_iter().collect();
        archived.sort_unstable();
        hub.ext.store.set_state("lifecycle_workspace_cursor", &json!({
            "revision": snapshot.workspaces["revision"],
            "archived": archived,
        }))?;
    }
    Ok(result)
}

fn has_work(planned: &Plan) -> bool {
    planned
        .actions
        .iter()
        .any(|a| matches!(a.kind, ActionKind::Archive | ActionKind::ReleaseProcess))
}

/// Explicitly release idle agent processes through the runtime command mailbox,
/// keeping the transcript and the lifecycle record (resumable).
pub async fn release_processes(ctx: &std::sync::Arc<crate::Ctx>, effects: &[Value]) -> Vec<Value> {
    let mut results = Vec::new();
    for effect in effects.iter().filter(|e| e["kind"] == "release_process") {
        let Some(session_id) = effect["session_id"].as_str() else { continue };
        // A DSH projection in the plan may now be represented by its
        // messaging registration. Resolve the owner before sending release.
        let id = session_id
            .strip_prefix("kode:runtime:gui:")
            .and_then(|n| n.parse::<u64>().ok())
            .or_else(|| ctx.runtimes.resolve_live("dsh", session_id, &[]));
        let Some(id) = id else { continue };
        let request_id = format!("lifecycle.release.{id}");
        // The reason travels through the runtime command mailbox so the exit
        // event can be told apart from a user closing a session.
        let result = ctx.runtimes.command_direct(id, "release", json!({"reason": "lifecycle"}), &request_id).await;
        results.push(match result {
            Ok(value) => json!({"session_id":effect["session_id"],"released":true,"result":value}),
            Err(error) => json!({"session_id":effect["session_id"],"released":false,"error":error.to_string()}),
        });
    }
    results
}
