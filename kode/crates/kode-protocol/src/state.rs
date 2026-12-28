//! L2: Pure, IO-free state machines and cursor ledger.
//!
//! All state transitions are deterministic pure functions (`current + evidence -> outcome`),
//! consolidating rules that previously lived across store, hub, delivery, and peer link code.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Canonical cross-runtime session lifecycle vocabulary.
///
/// Unifies GUI (`status`), dsh (`running`/`waiting`), relay, mobile, and
/// extension projections so new extensions do not invent a fifth status set.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionLifecycle {
    Starting,
    Idle,
    Busy,
    Awaiting,
    Failed,
    Exited,
}

impl SessionLifecycle {
    /// Normalizes legacy/runtime-specific status strings into the canonical enum.
    pub fn normalize(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "starting" | "booting" | "initializing" => Some(Self::Starting),
            "idle" | "ready" => Some(Self::Idle),
            "busy" | "running" | "working" | "streaming" => Some(Self::Busy),
            "awaiting" | "waiting" | "attention" | "needs_user" => Some(Self::Awaiting),
            "failed" | "error" => Some(Self::Failed),
            "exited" | "closed" | "stopped" | "archived" => Some(Self::Exited),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Exited)
    }
}

/// Durable message lifecycle status.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Queued,
    Received,
    Delivering,
    Accepted,
    Uncertain,
    Rejected,
    Expired,
}

impl Status {
    pub fn terminal(&self) -> bool {
        matches!(
            self,
            Self::Accepted | Self::Uncertain | Self::Rejected | Self::Expired
        )
    }

    /// Monotonic progress rank used by receipt reconciliation.
    pub fn rank(&self) -> u8 {
        match self {
            Self::Queued => 0,
            Self::Received => 1,
            Self::Delivering => 2,
            Self::Accepted | Self::Uncertain | Self::Rejected | Self::Expired => 3,
        }
    }
}

/// Runtime input observation phase (distinct from message transport and task completion).
#[derive(
    Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryPhase {
    Prepared,
    Queued,
    Consumed,
}

impl DeliveryPhase {
    pub fn rank(self) -> i64 {
        match self {
            Self::Prepared => 0,
            Self::Queued => 1,
            Self::Consumed => 2,
        }
    }
}

/// Durable input-scoped cancellation state.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CancellationState {
    Requested,
    QueuedRemoved,
    CancelUnconfirmed,
}

/// Authoritative evidence inputs to [`transition_message`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionEvidence {
    /// Message arrived at the receiving node.
    InboundReceived { expired: bool },
    /// Receiving runtime claimed the message for submission.
    Claimed,
    /// Target runtime or peer lacks a required capability (e.g. non-interrupting or images).
    UnsupportedFeature { reason: String },
    /// Local runtime explicitly settled a claimed message.
    Settled {
        status: Status,
        detail: Option<String>,
    },
    /// Remote peer sent a receipt frame.
    PeerReceipt {
        status: Status,
        detail: Option<String>,
    },
    /// Target runtime durably observed the injected input (`Queued` or `Consumed`).
    RuntimeDeliveryObserved { phase: DeliveryPhase },
    /// Receiving runtime owner lease expired while message was `Delivering`.
    OwnerLeaseExpired,
    /// Bridge process restarted while message was `Delivering`.
    BridgeRestarted,
    /// Message TTL deadline elapsed during periodic sweep.
    DeadlineElapsed {
        local_target: bool,
        local_source: bool,
    },
}

/// Deterministic decision returned by [`transition_message`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionOutcome {
    Changed {
        from: Status,
        to: Status,
        detail: Option<String>,
        became_terminal: bool,
        resolved_uncertainty: bool,
    },
    Noop,
    Invalid {
        reason: &'static str,
    },
}

/// Single pure decision point for every durable message status transition.
///
/// Guarantees:
/// - Progress is monotonic (`Queued < Received < Delivering < terminal`).
/// - Terminal states never regress, with one explicit exception: an `Uncertain`
///   message may be upgraded by a later authoritative terminal receipt (`Accepted`,
///   `Rejected`, `Expired`) or durable runtime delivery observation (`Accepted`).
/// - Crash / lease expiry during `Delivering` always yields `Uncertain`, never
///   an automatic replay into an external runtime.
pub fn transition_message(current: &Status, evidence: TransitionEvidence) -> TransitionOutcome {
    let changed = |to: Status, detail: Option<String>| TransitionOutcome::Changed {
        from: current.clone(),
        became_terminal: !current.terminal() && to.terminal(),
        resolved_uncertainty: *current == Status::Uncertain && to.terminal() && to != Status::Uncertain,
        to,
        detail,
    };

    match evidence {
        TransitionEvidence::InboundReceived { expired } => {
            let to = if expired {
                Status::Expired
            } else {
                Status::Received
            };
            if *current == to {
                TransitionOutcome::Noop
            } else {
                changed(to, None)
            }
        }
        TransitionEvidence::Claimed => match current {
            Status::Received => changed(Status::Delivering, None),
            _ => TransitionOutcome::Invalid {
                reason: "only received messages can be claimed",
            },
        },
        TransitionEvidence::UnsupportedFeature { reason } => {
            if current.terminal() {
                return TransitionOutcome::Noop;
            }
            changed(Status::Rejected, Some(reason))
        }
        TransitionEvidence::Settled { status, detail } => {
            if !matches!(
                status,
                Status::Accepted | Status::Uncertain | Status::Rejected
            ) {
                return TransitionOutcome::Invalid {
                    reason: "invalid settlement",
                };
            }
            if *current == status {
                return TransitionOutcome::Noop;
            }
            if *current != Status::Delivering {
                return TransitionOutcome::Invalid {
                    reason: "message is not claimed",
                };
            }
            changed(status, detail)
        }
        TransitionEvidence::PeerReceipt { status, detail } => {
            if current.terminal()
                && !(*current == Status::Uncertain
                    && status.terminal()
                    && status != Status::Uncertain)
            {
                return TransitionOutcome::Noop;
            }
            if status.rank() < current.rank() || *current == status {
                return TransitionOutcome::Noop;
            }
            changed(status, detail)
        }
        TransitionEvidence::RuntimeDeliveryObserved { phase } => {
            if phase == DeliveryPhase::Prepared || *current == Status::Accepted {
                return TransitionOutcome::Noop;
            }
            if !matches!(current, Status::Delivering | Status::Uncertain) {
                return TransitionOutcome::Invalid {
                    reason: "message is not claimed",
                };
            }
            changed(
                Status::Accepted,
                Some("runtime input durably observed; task completion is not confirmed".into()),
            )
        }
        TransitionEvidence::OwnerLeaseExpired => match current {
            Status::Delivering => changed(
                Status::Uncertain,
                Some("runtime owner lease expired during submission".into()),
            ),
            _ => TransitionOutcome::Noop,
        },
        TransitionEvidence::BridgeRestarted => match current {
            Status::Delivering => changed(
                Status::Uncertain,
                Some("bridge restarted during runtime submission".into()),
            ),
            _ => TransitionOutcome::Noop,
        },
        TransitionEvidence::DeadlineElapsed {
            local_target,
            local_source,
        } => {
            if local_target && *current == Status::Received {
                changed(Status::Expired, None)
            } else if local_source && !local_target && *current == Status::Queued {
                changed(
                    Status::Uncertain,
                    Some(
                        "deadline elapsed without a target receipt; delivery may have occurred"
                            .into(),
                    ),
                )
            } else {
                TransitionOutcome::Noop
            }
        }
    }
}

/// Bot task board status (`bot_task_update` and the workbench task view).
///
/// Shared with the extension API so Rust, TypeScript and Dart consumers do not
/// invent their own spellings of the same six states.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BotTaskStatus {
    Planned,
    InProgress,
    Waiting,
    NeedsUser,
    Done,
    Cancelled,
}

impl BotTaskStatus {
    pub const ALL: [Self; 6] = [
        Self::Planned,
        Self::InProgress,
        Self::Waiting,
        Self::NeedsUser,
        Self::Done,
        Self::Cancelled,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::InProgress => "in_progress",
            Self::Waiting => "waiting",
            Self::NeedsUser => "needs_user",
            Self::Done => "done",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn from_str(raw: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|status| status.as_str() == raw)
    }
}

/// What a bot task is tracking: work, a plan awaiting approval, or a drafted
/// outbound message awaiting the user.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BotTaskKind {
    Task,
    Plan,
    Outbound,
    Proposal,
}

impl BotTaskKind {
    pub const ALL: [Self; 4] = [Self::Task, Self::Plan, Self::Outbound, Self::Proposal];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Task => "task",
            Self::Plan => "plan",
            Self::Outbound => "outbound",
            Self::Proposal => "proposal",
        }
    }

    pub fn from_str(raw: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|kind| kind.as_str() == raw)
    }
}

/// Lifecycle of one bot watch run, as shown in the workbench run feed.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BotWatchRunStatus {
    Starting,
    Running,
    NeedsUser,
    Completed,
    Failed,
}

impl BotWatchRunStatus {
    pub const ALL: [Self; 5] = [
        Self::Starting,
        Self::Running,
        Self::NeedsUser,
        Self::Completed,
        Self::Failed,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::NeedsUser => "needs_user",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }

    pub fn from_str(raw: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|status| status.as_str() == raw)
    }
}

/// Capability matrix of one Backend CLI (or an ACP-configured backend).
///
/// Published by `GET /api/v1/nodes/:node/backends` and `worker_inventory`; the
/// declarative scheduler uses it to reject impossible dispatch requests before
/// they reach a node. Every field is additive/defaulted so older nodes that omit
/// the whole object are treated as "capability unknown, do not assume".
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct BackendCapabilities {
    #[serde(default)]
    pub structured_acp: bool,
    #[serde(default)]
    pub headless: bool,
    #[serde(default)]
    pub ask_user_question: bool,
    #[serde(default)]
    pub plan_approval: bool,
    #[serde(default)]
    pub model_switch: bool,
    #[serde(default)]
    pub permission_switch: bool,
    #[serde(default)]
    pub resume: bool,
    #[serde(default)]
    pub worktree: bool,
    #[serde(default)]
    pub semantic_stream: bool,
    #[serde(default)]
    pub control_mode: bool,
}

impl BackendCapabilities {
    pub const FIELDS: [&'static str; 10] = [
        "structured_acp",
        "headless",
        "ask_user_question",
        "plan_approval",
        "model_switch",
        "permission_switch",
        "resume",
        "worktree",
        "semantic_stream",
        "control_mode",
    ];

    pub fn get(&self, field: &str) -> bool {
        match field {
            "structured_acp" => self.structured_acp,
            "headless" => self.headless,
            "ask_user_question" => self.ask_user_question,
            "plan_approval" => self.plan_approval,
            "model_switch" => self.model_switch,
            "permission_switch" => self.permission_switch,
            "resume" => self.resume,
            "worktree" => self.worktree,
            "semantic_stream" => self.semantic_stream,
            "control_mode" => self.control_mode,
            _ => false,
        }
    }
}

/// Where a task's session actually lives. `node_id == None` means the local
/// node; `runtime` is the hosting runtime (`gui` / `dsh` / `headless` / ...).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct TaskSessionTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub runtime: String,
    pub session_id: String,
}

/// Declarative node-selection constraints for `kode_dispatch_task`.
///
/// All fields are optional: an empty constraint set means "any online node".
/// The scheduler scores candidates against these plus inventory/quota/load.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, JsonSchema)]
pub struct DispatchConstraints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_adb: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_load_1m: Option<f64>,
}

/// Dispatch state of a bot task, shared by the scheduler, DAG gate, and the
/// workbench/mobile task board so no consumer invents its own spelling.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskDispatchState {
    Immediate,
    Queued,
    Dispatched,
    Blocked,
}

impl TaskDispatchState {
    pub const ALL: [Self; 4] = [Self::Immediate, Self::Queued, Self::Dispatched, Self::Blocked];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Immediate => "immediate",
            Self::Queued => "queued",
            Self::Dispatched => "dispatched",
            Self::Blocked => "blocked",
        }
    }

    pub fn from_str(raw: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|state| state.as_str() == raw)
    }
}

/// Per-device × per-repository policy rule attached to a Bot.
///
/// Rules only ever *tighten* permissions: `permission_ceiling` is clamped by
/// both the bot's global ceiling and the caller's ceiling by the evaluator.
/// `node_pattern` / `workspace_pattern` use simple glob (`*`, `?`) matching.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct DevicePolicyRule {
    #[serde(default)]
    pub node_pattern: String,
    #[serde(default)]
    pub workspace_pattern: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_ceiling: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub require_approval_ops: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_up: Option<String>,
}

impl DevicePolicyRule {
    /// Glob match with `*` (any run) and `?` (one char); empty pattern matches all.
    pub fn matches(pattern: &str, value: &str) -> bool {
        if pattern.is_empty() || pattern == "*" {
            return true;
        }
        let p: Vec<char> = pattern.chars().collect();
        let v: Vec<char> = value.chars().collect();
        let mut memo = vec![vec![None; v.len() + 1]; p.len() + 1];
        fn go(
            p: &[char],
            v: &[char],
            i: usize,
            j: usize,
            memo: &mut Vec<Vec<Option<bool>>>,
        ) -> bool {
            if let Some(cached) = memo[i][j] {
                return cached;
            }
            let answer = if i == p.len() {
                j == v.len()
            } else if p[i] == '*' {
                go(p, v, i + 1, j, memo) || (j < v.len() && go(p, v, i, j + 1, memo))
            } else if j < v.len() && (p[i] == '?' || p[i] == v[j]) {
                go(p, v, i + 1, j + 1, memo)
            } else {
                false
            };
            memo[i][j] = Some(answer);
            answer
        }
        go(&p, &v, 0, 0, &mut memo)
    }

    pub fn applies_to(&self, node_id: &str, workspace: &str) -> bool {
        Self::matches(&self.node_pattern, node_id)
            && Self::matches(&self.workspace_pattern, workspace)
    }

    pub fn requires_approval(&self, op: &str) -> bool {
        self.require_approval_ops.iter().any(|o| o == op)
    }
}

/// End-to-end trace identity carried through task → session → handoff → progress.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct TraceMeta {
    #[serde(default)]
    pub trace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
}

/// Three-cursor notification and retention ledger per `(node_id, session_id)`.
///
/// Modeled on `news / seen / noted` monotonic sequence arithmetic:
/// - `news`: highest event sequence relevant to this session.
/// - `seen`: highest event sequence acknowledged/viewed by a human or UI viewer.
/// - `noted`: highest event sequence consumed/acted upon by an agent or parent orchestrator.
///
/// Unread/unnoted counts are pure subtraction (`news - seen`, `news - noted`)
/// with no separate boolean unread flags that can drift out of sync, and
/// `retention_floor = min(seen, noted)` provides a safe lower bound for history compaction.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct CursorState {
    pub node_id: String,
    pub session_id: String,
    pub news: u64,
    pub seen: u64,
    pub noted: u64,
    pub unread: u64,
    pub unnoted: u64,
    pub retention_floor: u64,
}

impl CursorState {
    pub fn new(
        node_id: impl Into<String>,
        session_id: impl Into<String>,
        news: u64,
        seen: u64,
        noted: u64,
    ) -> Self {
        let mut state = Self {
            node_id: node_id.into(),
            session_id: session_id.into(),
            news,
            seen,
            noted,
            unread: 0,
            unnoted: 0,
            retention_floor: 0,
        };
        state.recompute();
        state
    }

    pub fn advance_seen(&mut self, seq: u64) {
        self.seen = self.seen.max(seq);
        self.recompute();
    }

    pub fn advance_noted(&mut self, seq: u64) {
        self.noted = self.noted.max(seq);
        self.recompute();
    }

    fn recompute(&mut self) {
        self.unread = self.news.saturating_sub(self.seen);
        self.unnoted = self.news.saturating_sub(self.noted);
        self.retention_floor = self.seen.min(self.noted);
    }
}

/// Computes the global safe compaction sequence across tracked session cursors.
///
/// Returns `0` when no cursors are registered or any active session still has
/// unread/unnoted events at seq `0`, ensuring unconsumed history is never purged.
pub fn retention_cutoff(cursors: &[CursorState], global_latest: u64) -> u64 {
    cursors
        .iter()
        .map(|c| c.retention_floor)
        .min()
        .unwrap_or(0)
        .min(global_latest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_authoritative_receipt_resolves_uncertainty_but_terminal_never_regresses() {
        assert_eq!(
            transition_message(
                &Status::Uncertain,
                TransitionEvidence::PeerReceipt {
                    status: Status::Accepted,
                    detail: Some("confirmed".into()),
                }
            ),
            TransitionOutcome::Changed {
                from: Status::Uncertain,
                to: Status::Accepted,
                detail: Some("confirmed".into()),
                became_terminal: false,
                resolved_uncertainty: true,
            }
        );

        assert_eq!(
            transition_message(
                &Status::Accepted,
                TransitionEvidence::PeerReceipt {
                    status: Status::Delivering,
                    detail: None,
                }
            ),
            TransitionOutcome::Noop
        );

        assert_eq!(
            transition_message(
                &Status::Accepted,
                TransitionEvidence::PeerReceipt {
                    status: Status::Rejected,
                    detail: None,
                }
            ),
            TransitionOutcome::Noop
        );
    }

    #[test]
    fn runtime_delivery_upgrades_delivering_and_uncertain_to_accepted() {
        assert_eq!(
            transition_message(
                &Status::Delivering,
                TransitionEvidence::RuntimeDeliveryObserved {
                    phase: DeliveryPhase::Prepared,
                }
            ),
            TransitionOutcome::Noop
        );
        match transition_message(
            &Status::Uncertain,
            TransitionEvidence::RuntimeDeliveryObserved {
                phase: DeliveryPhase::Queued,
            },
        ) {
            TransitionOutcome::Changed {
                to: Status::Accepted,
                resolved_uncertainty: true,
                ..
            } => {}
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    #[test]
    fn restart_and_lease_expiry_only_affect_delivering() {
        for ev in [
            TransitionEvidence::BridgeRestarted,
            TransitionEvidence::OwnerLeaseExpired,
        ] {
            assert!(matches!(
                transition_message(&Status::Delivering, ev.clone()),
                TransitionOutcome::Changed {
                    to: Status::Uncertain,
                    became_terminal: true,
                    ..
                }
            ));
            assert_eq!(
                transition_message(&Status::Received, ev),
                TransitionOutcome::Noop
            );
        }
    }

    #[test]
    fn cursor_ledger_is_monotonic_and_bounds_retention() {
        let mut a = CursorState::new("local", "s1", 10, 4, 2);
        assert_eq!(a.unread, 6);
        assert_eq!(a.unnoted, 8);
        assert_eq!(a.retention_floor, 2);

        a.advance_seen(1); // regression ignored
        assert_eq!(a.seen, 4);
        a.advance_noted(7);
        assert_eq!(a.noted, 7);
        assert_eq!(a.retention_floor, 4);

        let b = CursorState::new("local", "s2", 10, 9, 8);
        assert_eq!(retention_cutoff(&[a, b], 10), 4);
        assert_eq!(retention_cutoff(&[], 10), 0);
    }

    #[test]
    fn bot_domain_enums_round_trip_their_wire_strings() {
        use crate::state::{BotTaskKind, BotTaskStatus, BotWatchRunStatus};
        assert_eq!(
            BotTaskStatus::ALL.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
            ["planned", "in_progress", "waiting", "needs_user", "done", "cancelled"]
        );
        assert_eq!(
            BotTaskKind::ALL.iter().map(|k| k.as_str()).collect::<Vec<_>>(),
            ["task", "plan", "outbound", "proposal"]
        );
        assert_eq!(
            BotWatchRunStatus::ALL.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
            ["starting", "running", "needs_user", "completed", "failed"]
        );
        for status in BotTaskStatus::ALL {
            assert_eq!(BotTaskStatus::from_str(status.as_str()), Some(status));
            assert_eq!(serde_json::to_value(status).unwrap(), serde_json::json!(status.as_str()));
            assert_eq!(serde_json::from_value::<BotTaskStatus>(serde_json::json!(status.as_str())).unwrap(), status);
        }
        for kind in BotTaskKind::ALL {
            assert_eq!(BotTaskKind::from_str(kind.as_str()), Some(kind));
        }
        for status in BotWatchRunStatus::ALL {
            assert_eq!(BotWatchRunStatus::from_str(status.as_str()), Some(status));
        }
        assert_eq!(BotTaskStatus::from_str("unknown"), None);
    }

    #[test]
    fn orchestration_contracts_are_additive_and_round_trip() {
        assert_eq!(
            TaskDispatchState::ALL
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>(),
            ["immediate", "queued", "dispatched", "blocked"]
        );
        for state in TaskDispatchState::ALL {
            assert_eq!(TaskDispatchState::from_str(state.as_str()), Some(state));
            assert_eq!(
                serde_json::to_value(state).unwrap(),
                serde_json::json!(state.as_str())
            );
        }
        assert_eq!(TaskDispatchState::from_str("unknown"), None);

        // Old producers omit every new field; defaulted deserialization must work.
        let caps: BackendCapabilities = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(caps, BackendCapabilities::default());
        let caps: BackendCapabilities =
            serde_json::from_value(serde_json::json!({"headless": true, "resume": true})).unwrap();
        assert!(caps.get("headless") && caps.get("resume") && !caps.get("worktree"));
        assert_eq!(BackendCapabilities::FIELDS.len(), 10);

        let constraints: DispatchConstraints =
            serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(constraints, DispatchConstraints::default());
        let target: TaskSessionTarget =
            serde_json::from_value(serde_json::json!({"runtime": "gui", "session_id": "7"}))
                .unwrap();
        assert_eq!(target.node_id, None);
        assert_eq!(target.session_id, "7");
        let trace: TraceMeta = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(trace, TraceMeta::default());
    }

    #[test]
    fn policy_rules_match_globs_and_never_widen_scope() {
        let rule = DevicePolicyRule {
            node_pattern: "dev-*".into(),
            workspace_pattern: "*/kode*".into(),
            permission_ceiling: Some("plan".into()),
            require_approval_ops: vec!["kode_handoff".into()],
            step_up: Some("palmx".into()),
        };
        assert!(rule.applies_to("dev-box", "/work/kode-bridge"));
        assert!(!rule.applies_to("prod-box", "/work/kode-bridge"));
        assert!(!rule.applies_to("dev-box", "/work/other"));
        assert!(rule.requires_approval("kode_handoff"));
        assert!(!rule.requires_approval("kode_sessions_create"));
        assert!(DevicePolicyRule::matches("", "anything"));
        assert!(DevicePolicyRule::matches("*.example", "a.example"));
        assert!(!DevicePolicyRule::matches("*.example", "a.test"));
        assert!(DevicePolicyRule::matches("s?-1", "sx-1"));
        assert_eq!(rule.step_up.as_deref(), Some("palmx"));
    }

    #[test]
    fn session_lifecycle_normalization() {
        assert_eq!(
            SessionLifecycle::normalize("running"),
            Some(SessionLifecycle::Busy)
        );
        assert_eq!(
            SessionLifecycle::normalize("waiting"),
            Some(SessionLifecycle::Awaiting)
        );
        assert_eq!(
            SessionLifecycle::normalize("error"),
            Some(SessionLifecycle::Failed)
        );
        assert_eq!(SessionLifecycle::normalize("unknown"), None);
    }
}
