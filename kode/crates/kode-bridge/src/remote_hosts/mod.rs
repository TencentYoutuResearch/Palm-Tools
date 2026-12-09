//! Shared SSH host deployment/connection core. GUI and DSH are only frontends:
//! both talk to the admin API in `api.rs`, which uses these modules exclusively.
pub mod api;
pub mod deploy;
pub mod jobs;
pub mod migration;
pub mod records;
pub mod ssh;
#[cfg(test)]
mod jobs_tests;
