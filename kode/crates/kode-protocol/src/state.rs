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
}

impl BotTaskKind {
    pub const ALL: [Self; 3] = [Self::Task, Self::Plan, Self::Outbound];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Task => "task",
            Self::Plan => "plan",
            Self::Outbound => "outbound",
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
            ["task", "plan", "outbound"]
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
