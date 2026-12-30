//! Shared, review-gated memory for Kode sessions.
//!
//! Markdown in vault/ is durable. The private SQLite index is rebuilt from
//! notes and local metrics. Each writer takes the vault lock before updating
//! notes, atomically replaces individual files and reconciles after a crash.
//! Session MCP and standalone MCP share one scoped Agent tool implementation.

pub mod budget;
pub mod codebuddy_hook;
pub mod codex_hook;
pub mod cursor_hook;
pub mod fact;
pub mod git_sync;
pub mod hook_setup;
pub mod mcp_server;
pub mod metrics;
pub mod parity;
mod process;
pub mod prompt;
pub mod signals;
pub mod decision_policy;
pub mod runtime_context;
pub mod store;

pub use budget::{BudgetError, BudgetStore};
pub use fact::{Fact, FactMeta, Kind, Scope};
pub use git_sync::{SyncConfig, SyncReport};
pub use metrics::{Aggregate7d, AuthorAcceptRate, EventKind, MetricsEvent, MetricsLog};
pub use fact::{Observation, ReviewMode};
pub use parity::ParityReport;
pub use store::{high_risk, STAGED_TTL_DAYS};
pub use store::{
    AutoCommitRecord, Backlink, Experience, FactHealth, FactWithBacklinks, MemoryStore,
    ProjectExperience, ProposalDetails, RevertReport, RelationSummary, SearchFilter, SearchHit,
    SearchOpts, Signal, StagedRecord, Tier, Trigger,
};
